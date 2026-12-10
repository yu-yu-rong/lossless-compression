import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import sharp from 'sharp'
import type { CompressSettings, ImageFormat } from '../shared/types'
import { stripGifMetadata } from './gifMetadata'
import { encodePngLossless, encodePngSafe } from './pngLossless'
import { encodePngLossy } from './pngQuantize'

// libvips 操作缓存按文件名为键：重试压缩会复用同一临时路径，
// 命中旧解码缓存会导致无损校验误判，这里必须关闭
sharp.cache(false)

export interface CompressOutcome {
  status: 'done' | 'optimal'
  resultPath?: string
  size?: number
  savedPercent?: number
  durationMs: number
}

type Depth = 'uchar' | 'ushort'
type ImageInput = string | Buffer

/**
 * AVIF 编码很慢：无损用 effort 4（实测比 effort 2 再小 0.1%，1MP 图约 0.6 秒），
 * 有损用 effort 2（同质量下体积相当，1MP 图快一个量级）。
 */
const AVIF_LOSSLESS_EFFORT = 4
const AVIF_LOSSY_EFFORT = 2

/** GIF 无损候选必须关闭抖动及帧间误差，且需要对结果逐帧校验。 */
const GIF_LOSSLESS_CANDIDATES: sharp.GifOptions[] = [
  { effort: 7, dither: 0, reuse: false, interFrameMaxError: 0, interPaletteMaxError: 0 },
  { effort: 7, dither: 0, reuse: true, interFrameMaxError: 0, interPaletteMaxError: 0 }
]

/** GIF 支持 1–8 位调色板，中间档位避免从 256 色直接降到 16 色。 */
function gifPaletteBits(quality: number): number {
  if (quality >= 95) return 8
  if (quality >= 85) return 7
  if (quality >= 70) return 6
  if (quality >= 50) return 5
  if (quality >= 30) return 4
  if (quality >= 20) return 3
  if (quality >= 15) return 2
  return 1
}

async function gifBuffer(
  input: sharp.Sharp,
  options: sharp.GifOptions,
  bits?: number
): Promise<Buffer> {
  const pipeline = input.gif(options)
  if (bits !== undefined) {
    // Sharp 0.33 将 colours 限制为 PNG 的 1/2/4/8 位；libvips 的 GIF 编码器支持 1–8 位。
    const internal = (pipeline as sharp.Sharp & { options?: { gifBitdepth?: number } }).options
    if (typeof internal?.gifBitdepth !== 'number') {
      throw new Error('当前 Sharp 版本不支持 GIF 调色板位深优化')
    }
    internal.gifBitdepth = bits
  }
  // Sharp 0.33 的 toFile 未传递帧间和调色板误差参数，toBuffer 才会生效。
  return pipeline.toBuffer()
}

function gifAlpha(input: Buffer, animated: boolean): Promise<Buffer> {
  return reader(input, animated).ensureAlpha().extractChannel('alpha').raw().toBuffer()
}

/** 从质量档位指定的调色板开始，找到能缩小体积又保留透明度和动画的结果。 */
async function encodeGifLossy(
  original: Buffer,
  meta: sharp.Metadata,
  quality: number,
  animated: boolean
): Promise<Buffer | undefined> {
  const input = reader(original, animated)
  let originalAlpha: Buffer | undefined
  const slack = (100 - quality) / 100
  for (let bits = gifPaletteBits(quality); bits <= 8; bits++) {
    const options: sharp.GifOptions = {
      effort: 7,
      dither: 0,
      colours: 1 << bits,
      interFrameMaxError: Math.round(32 * slack),
      interPaletteMaxError: Math.round(16 * slack)
    }
    const results = await Promise.allSettled([
      gifBuffer(input.clone(), { ...options, reuse: true }, bits),
      gifBuffer(input.clone(), { ...options, reuse: false }, bits)
    ])
    if (results[0].status === 'rejected' && results[1].status === 'rejected') {
      throw results[0].reason
    }
    const candidates = results
      .filter((result): result is PromiseFulfilledResult<Buffer> => result.status === 'fulfilled')
      .map((result) => result.value)
      .sort((a, b) => a.length - b.length)

    for (const candidate of candidates) {
      // 调色板更大不一定使 GIF 更大：量化后的帧差分和 LZW 压缩率也会变化。
      if (candidate.length >= original.length) break
      if (animated && animationMismatch(meta, await sharp(candidate).metadata()) !== null) continue
      originalAlpha ??= await gifAlpha(original, animated)
      if (originalAlpha.equals(await gifAlpha(candidate, animated))) return candidate
    }
  }
}

/** 动图（GIF / 动图 WebP）必须按全部帧读写，否则会被悄悄压成单帧 */
function reader(input: ImageInput, animated: boolean): sharp.Sharp {
  return animated ? sharp(input, { animated: true }) : sharp(input)
}

interface RawPixels {
  data: Buffer
  width: number
  height: number
}

async function rawPixels(input: ImageInput, depth: Depth, animated: boolean): Promise<RawPixels> {
  // 16 位图必须显式走 16 位颜色空间，否则 sharp 默认管线会把样本降成 8 位
  const { data, info } = await reader(input, animated)
    .toColourspace(depth === 'ushort' ? 'rgb16' : 'srgb')
    .ensureAlpha()
    .raw({ depth })
    .toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

/**
 * 逐像素比对压缩前后的解码结果，确保真正无损。
 * 两侧 alpha 都为 0 的像素只比 alpha：全透明像素的 RGB 不可见，
 * 而 WebP 无损编码会改写它们，不能因此判定失败。
 */
function pixelsIdentical(a: RawPixels, b: RawPixels, depth: Depth): boolean {
  if (a.width !== b.width || a.height !== b.height || a.data.length !== b.data.length) return false
  if (a.data.equals(b.data)) return true

  const step = depth === 'ushort' ? 2 : 1
  const sample = (buf: Buffer, offset: number): number =>
    step === 2 ? buf.readUInt16LE(offset) : buf[offset]
  for (let i = 0; i < a.data.length; i += 4 * step) {
    const alphaA = sample(a.data, i + 3 * step)
    const alphaB = sample(b.data, i + 3 * step)
    if (alphaA !== alphaB) return false
    if (alphaA === 0) continue
    for (let c = 0; c < 3; c++) {
      if (sample(a.data, i + c * step) !== sample(b.data, i + c * step)) return false
    }
  }
  return true
}

/** 动图的帧数、帧高、帧延时与循环次数必须保持一致，否则播放效果就变了 */
function animationMismatch(a: sharp.Metadata, b: sharp.Metadata): string | null {
  if ((a.pages ?? 1) !== (b.pages ?? 1)) return '帧数不一致'
  if (a.width !== b.width) return '帧宽不一致'
  if ((a.pageHeight ?? a.height) !== (b.pageHeight ?? b.height)) return '帧高不一致'
  if ((a.loop ?? 0) !== (b.loop ?? 0)) return '循环次数不一致'
  const delaysA = a.delay ?? []
  const delaysB = b.delay ?? []
  if (delaysA.length !== delaysB.length || delaysA.some((delay, i) => delay !== delaysB[i])) {
    return '帧延时不一致'
  }
  return null
}

function losslessValidator(
  source: ImageInput,
  meta: sharp.Metadata,
  animated: boolean,
  decodedSource?: RawPixels
) {
  const depth: Depth = meta.depth === 'ushort' ? 'ushort' : 'uchar'
  let originalPixels = decodedSource
  return async (candidate: ImageInput): Promise<string | null> => {
    if (animated) {
      const reason = animationMismatch(meta, await sharp(candidate).metadata())
      if (reason !== null) return reason
    }
    originalPixels ??= await rawPixels(source, depth, animated)
    const candidatePixels = await rawPixels(candidate, depth, animated)
    return pixelsIdentical(originalPixels, candidatePixels, depth) ? null : '像素不一致'
  }
}

/** 保留原始图像数据作为无损候选，再尝试两种重编码，取通过校验的最小结果。 */
async function encodeGifLossless(
  original: Buffer,
  meta: sharp.Metadata,
  animated: boolean
): Promise<Buffer | undefined> {
  const validate = losslessValidator(original, meta, animated)
  const stripped = stripGifMetadata(original)
  let best = original
  if (stripped.length < original.length) {
    const reason = await validate(stripped)
    if (reason !== null) throw new Error(`GIF 元数据精简后${reason}`)
    best = stripped
  }

  let encoded = false
  let firstError: unknown
  for (const options of GIF_LOSSLESS_CANDIDATES) {
    let candidate: Buffer
    try {
      candidate = await gifBuffer(reader(original, animated), options)
    } catch (error) {
      firstError ??= error
      continue
    }
    encoded = true
    if (candidate.length < best.length && (await validate(candidate)) === null) best = candidate
  }
  if (!encoded && best === original) throw firstError
  return best === original ? undefined : best
}

function runJpegtran(
  jpegtranBin: string,
  src: string,
  dest: string,
  progressive: boolean
): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(jpegtranBin, [
      '-optimize',
      ...(progressive ? ['-progressive'] : []),
      '-copy',
      'none',
      '-outfile',
      dest,
      src
    ])
    let stderr = ''
    proc.stderr.on('data', (d) => {
      stderr += String(d)
    })
    proc.on('error', reject)
    proc.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`jpegtran 退出码 ${code}：${stderr.trim()}`))
    })
  })
}

/** 渐进式与基线各优化一次取更小的：渐进式通常更小，小图基线偶尔更小 */
async function encodeJpegLossless(jpegtranBin: string, src: string, tmp: string): Promise<void> {
  const alt = tmp + '.alt'
  try {
    const [progressive, baseline] = await Promise.allSettled([
      runJpegtran(jpegtranBin, src, tmp, true),
      runJpegtran(jpegtranBin, src, alt, false)
    ])
    if (progressive.status === 'rejected' && baseline.status === 'rejected') {
      throw progressive.reason
    }
    if (progressive.status === 'rejected') {
      await fsp.rename(alt, tmp)
      return
    }
    if (baseline.status === 'rejected') return
    const [a, b] = await Promise.all([fsp.stat(tmp), fsp.stat(alt)])
    if (b.size < a.size) await fsp.rename(alt, tmp)
  } finally {
    await fsp.unlink(alt).catch(() => {})
  }
}

/**
 * 有损重编码：质量 q（10-100）越低通常体积越小。
 * - PNG：少色图用精确调色板；复杂图按质量和局部反差量化，平滑区保留较高精度
 * - JPEG：mozjpeg 重编码（同等质量下比常规编码更小）
 * - WebP：有损模式
 * - AVIF：有损模式，中低质量用 4:2:0（同质量下体积约为 4:4:4 的三分之一）
 * rotate() 先把 EXIF 方向烘焙进像素，避免剥离元数据后画面转向；动图没有 EXIF 方向，
 * 且多帧会拼成一条长图，不能转。
 */
async function encodeLossy(
  src: string,
  format: Exclude<ImageFormat, 'gif'>,
  quality: number,
  tmp: string,
  animated: boolean
): Promise<void> {
  if (format === 'png') {
    await encodePngLossy(src, quality, tmp)
    return
  }
  const input = animated ? reader(src, true) : sharp(src).rotate()
  if (format === 'jpeg') {
    await input.jpeg({ quality, mozjpeg: true }).toFile(tmp)
  } else if (format === 'avif') {
    await input
      .avif({
        quality,
        effort: AVIF_LOSSY_EFFORT,
        chromaSubsampling: quality >= 90 ? '4:4:4' : '4:2:0'
      })
      .toFile(tmp)
  } else {
    await input.webp({ quality, effort: 6 }).toFile(tmp)
  }
}

/**
 * 压缩单个文件：
 * - 无损（默认）：PNG 选最小位深/调色板/滤波方案 / JPEG jpegtran 优化 Huffman 表 /
 *   WebP lossless / GIF cgif 重编码 / AVIF lossless，压缩后逐像素校验，保证像素完全一致
 * - 有损：按质量重编码，像素允许轻微差异，不做逐像素校验
 * 若没有变小则视为「已最优」，不产出结果文件。
 */
export async function compressFile(
  src: string,
  format: ImageFormat,
  outPath: string,
  jpegtranBin: string,
  settings: CompressSettings
): Promise<CompressOutcome> {
  const started = Date.now()
  const tmp = outPath + '.tmp'
  try {
    const meta = await sharp(src).metadata()
    const animated = (meta.pages ?? 1) > 1
    const lossy = settings.mode === 'lossy'
    const quality = Math.min(100, Math.max(10, Math.round(settings.quality)))
    let originalSize: number
    let newSize: number

    if (format === 'gif') {
      const original = await fsp.readFile(src)
      let candidate = lossy ? await encodeGifLossy(original, meta, quality, animated) : undefined
      candidate ??= await encodeGifLossless(original, meta, animated)
      if (!candidate) return { status: 'optimal', durationMs: Date.now() - started }
      await fsp.writeFile(tmp, candidate)
      originalSize = original.length
      newSize = candidate.length
    } else {
      originalSize = (await fsp.stat(src)).size
      let originalPixels: RawPixels | undefined
      if (lossy) {
        await encodeLossy(src, format, quality, tmp, animated)
      } else if (format === 'jpeg') {
        await encodeJpegLossless(jpegtranBin, src, tmp)
      } else if (format === 'png') {
        // Sharp 的 effort/quality/palette 会隐式开启有损调色板量化。
        if (meta.depth === 'uchar' && !animated) {
          originalPixels = await rawPixels(src, 'uchar', false)
          const { width, height, data } = originalPixels
          await encodePngLossless(width, height, data, tmp)
        } else {
          await encodePngSafe(src, tmp, meta)
        }
      } else if (format === 'avif') {
        await sharp(src).avif({ lossless: true, effort: AVIF_LOSSLESS_EFFORT }).toFile(tmp)
      } else {
        await reader(src, animated).webp({ lossless: true, effort: 6 }).toFile(tmp)
      }
      newSize = (await fsp.stat(tmp)).size
      if (!lossy && newSize < originalSize) {
        const validate = losslessValidator(src, meta, animated, originalPixels)
        let reason = await validate(tmp)
        if (reason !== null && format === 'png' && originalPixels) {
          await encodePngSafe(src, tmp, meta)
          newSize = (await fsp.stat(tmp)).size
          reason = newSize < originalSize ? await validate(tmp) : null
        }
        if (reason !== null) throw new Error(`无损校验未通过：压缩前后${reason}`)
      }
    }

    if (newSize >= originalSize) {
      await fsp.unlink(tmp)
      return { status: 'optimal', durationMs: Date.now() - started }
    }

    await fsp.rename(tmp, outPath)
    return {
      status: 'done',
      resultPath: outPath,
      size: newSize,
      savedPercent: (1 - newSize / originalSize) * 100,
      durationMs: Date.now() - started
    }
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {})
    throw err
  }
}
