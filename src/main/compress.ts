import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import sharp from 'sharp'
import type { CompressSettings, ImageFormat } from '../shared/types'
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

/**
 * AVIF 编码很慢：无损用 effort 4（实测比 effort 2 再小 0.1%，1MP 图约 0.6 秒），
 * 有损用 effort 2（同质量下体积相当，1MP 图快一个量级）。
 */
const AVIF_LOSSLESS_EFFORT = 4
const AVIF_LOSSY_EFFORT = 2

/**
 * GIF 无损候选：都关掉抖动与帧间误差，区别只在调色板复用方式。
 * 重新生成调色板（reuse: false）通常能通过校验；复用上一帧调色板体积常更小，
 * 但实测会大面积改色，只作为备选。
 */
const GIF_LOSSLESS_CANDIDATES: sharp.GifOptions[] = [
  { effort: 7, dither: 0, reuse: false, interFrameMaxError: 0, interPaletteMaxError: 0 },
  { effort: 7, dither: 0, reuse: true, interFrameMaxError: 0, interPaletteMaxError: 0 }
]

/**
 * GIF 有损：调色板只有 2/4/16/256 四档有效（1/2/4/8 位），按质量落档；
 * 质量越低，帧间与调色板复用允许的误差越大，动图能省得更多。
 * 帧间与调色板误差只在重新生成调色板（reuse: false）时生效，复用上一帧调色板时
 * 输出完全不受这两个参数影响，所以两种复用方式各编一次，取体积更小的。
 */
function gifLossyCandidates(quality: number): sharp.GifOptions[] {
  const colours = quality >= 90 ? 256 : quality >= 60 ? 16 : quality >= 30 ? 4 : 2
  const slack = (100 - quality) / 100
  const options: sharp.GifOptions = {
    effort: 7,
    dither: 0,
    colours,
    interFrameMaxError: Math.round(32 * slack),
    interPaletteMaxError: Math.round(16 * slack)
  }
  return [options, { ...options, reuse: false }]
}

/** 两种调色板复用方式各编一次取更小的：与 JPEG 渐进式 / 基线取小的做法一致 */
async function encodeGifLossy(input: sharp.Sharp, quality: number, tmp: string): Promise<void> {
  const [reuse, regenerate] = gifLossyCandidates(quality)
  const alt = tmp + '.alt'
  try {
    const [a, b] = await Promise.allSettled([
      input.clone().gif(reuse).toFile(tmp),
      input.clone().gif(regenerate).toFile(alt)
    ])
    if (a.status === 'rejected' && b.status === 'rejected') throw a.reason
    if (a.status === 'rejected') {
      await fsp.rename(alt, tmp)
      return
    }
    if (b.status === 'rejected') return
    const [sizeA, sizeB] = await Promise.all([fsp.stat(tmp), fsp.stat(alt)])
    if (sizeB.size < sizeA.size) await fsp.rename(alt, tmp)
  } finally {
    await fsp.unlink(alt).catch(() => {})
  }
}

/** 动图（GIF / 动图 WebP）必须按全部帧读写，否则会被悄悄压成单帧 */
function reader(file: string, animated: boolean): sharp.Sharp {
  return animated ? sharp(file, { animated: true }) : sharp(file)
}

async function rawPixels(
  file: string,
  depth: Depth,
  animated: boolean
): Promise<{ data: Buffer; width: number; height: number }> {
  const input = reader(file, animated)
  // 16 位图必须显式走 16 位颜色空间，否则 sharp 默认管线会把样本降成 8 位
  const image = depth === 'ushort' ? input.toColourspace('rgb16') : input
  const { data, info } = await image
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
async function pixelsIdentical(
  a: string,
  b: string,
  depth: Depth,
  animated: boolean
): Promise<boolean> {
  const ra = await rawPixels(a, depth, animated)
  const rb = await rawPixels(b, depth, animated)
  if (ra.width !== rb.width || ra.height !== rb.height) return false
  if (ra.data.equals(rb.data)) return true

  const step = depth === 'ushort' ? 2 : 1
  const sample = (buf: Buffer, offset: number): number =>
    step === 2 ? buf.readUInt16LE(offset) : buf[offset]
  for (let i = 0; i + 4 * step <= ra.data.length; i += 4 * step) {
    const alphaA = sample(ra.data, i + 3 * step)
    const alphaB = sample(rb.data, i + 3 * step)
    if (alphaA !== alphaB) return false
    if (alphaA === 0) continue
    for (let c = 0; c < 3; c++) {
      if (sample(ra.data, i + c * step) !== sample(rb.data, i + c * step)) return false
    }
  }
  return true
}

/** 动图的帧数、帧高、帧延时与循环次数必须保持一致，否则播放效果就变了 */
async function animationMismatch(a: string, b: string): Promise<string | null> {
  const [ma, mb] = await Promise.all([
    sharp(a, { animated: true }).metadata(),
    sharp(b, { animated: true }).metadata()
  ])
  if ((ma.pages ?? 1) !== (mb.pages ?? 1)) return '帧数不一致'
  if ((ma.pageHeight ?? ma.height) !== (mb.pageHeight ?? mb.height)) return '帧高不一致'
  if ((ma.loop ?? 0) !== (mb.loop ?? 0)) return '循环次数不一致'
  if (JSON.stringify(ma.delay ?? []) !== JSON.stringify(mb.delay ?? [])) return '帧延时不一致'
  return null
}

/** 校验压缩结果是否真正无损：通过返回 null，否则返回不一致的原因 */
async function losslessMismatch(
  src: string,
  tmp: string,
  depth: Depth,
  animated: boolean
): Promise<string | null> {
  if (!(await pixelsIdentical(src, tmp, depth, animated))) return '像素不一致'
  return animated ? animationMismatch(src, tmp) : null
}

async function ensureLossless(
  src: string,
  tmp: string,
  format: ImageFormat,
  depth: Depth,
  animated: boolean
): Promise<void> {
  let reason = await losslessMismatch(src, tmp, depth, animated)
  if (reason === null) return
  // 自研 PNG 编码器理论上逐像素一致；万一校验不过，退回 libvips 保守编码再比一次
  if (format === 'png' && !animated) {
    await encodePngSafe(src, tmp)
    reason = await losslessMismatch(src, tmp, depth, animated)
    if (reason === null) return
  }
  throw new Error(`无损校验未通过：压缩前后${reason}`)
}

/**
 * GIF 无损：候选逐个编码并校验，取第一个通过校验的。
 * 源图用满 256 色又带透明像素时，重新生成的调色板要留一格给透明，少量像素会被并到
 * 邻近色（实测一张 177 帧录屏有 74 个像素偏 1-2 级），所有候选都不过就只能如实报错。
 */
async function encodeGifLossless(
  src: string,
  tmp: string,
  depth: Depth,
  animated: boolean
): Promise<void> {
  for (const options of GIF_LOSSLESS_CANDIDATES) {
    await reader(src, animated).gif(options).toFile(tmp)
    if ((await losslessMismatch(src, tmp, depth, animated)) === null) return
  }
  throw new Error(
    'GIF 无损重编码无法保证逐像素一致（常见于调色板用满 256 色又带透明像素的动图），请改用有损模式'
  )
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
 * 有损重编码：质量 q（10-100）越低体积越小。
 * - PNG：调色板量化，按质量档位选能达到目标误差的最小调色板（照片可缩小数倍）
 * - JPEG：mozjpeg 重编码（同等质量下比常规编码更小）
 * - WebP：有损模式
 * - GIF：减调色板并放宽帧间误差
 * - AVIF：有损模式，中低质量用 4:2:0（同质量下体积约为 4:4:4 的三分之一）
 * rotate() 先把 EXIF 方向烘焙进像素，避免剥离元数据后画面转向；动图没有 EXIF 方向，
 * 且多帧会拼成一条长图，不能转。
 */
async function encodeLossy(
  src: string,
  format: ImageFormat,
  quality: number,
  tmp: string,
  animated: boolean
): Promise<void> {
  if (format === 'png') {
    await encodePngLossy(src, quality, tmp)
    return
  }
  const input = animated ? sharp(src, { animated: true }) : sharp(src).rotate()
  if (format === 'jpeg') {
    await input.jpeg({ quality, mozjpeg: true }).toFile(tmp)
  } else if (format === 'gif') {
    await encodeGifLossy(input, quality, tmp)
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
    const depth: Depth = meta.depth === 'ushort' ? 'ushort' : 'uchar'
    // 动图要整段读写并校验帧数与时序，否则结果会被悄悄压成单帧
    const animated = (meta.pages ?? 1) > 1

    if (settings.mode === 'lossy') {
      const quality = Math.min(100, Math.max(10, Math.round(settings.quality)))
      await encodeLossy(src, format, quality, tmp, animated)
    } else if (format === 'gif') {
      // GIF 无损自带候选与校验，失败时直接抛错，不需要再走通用校验
      await encodeGifLossless(src, tmp, depth, animated)
    } else {
      if (format === 'jpeg') {
        await encodeJpegLossless(jpegtranBin, src, tmp)
      } else if (format === 'png') {
        // 注意：PNG 的 effort/quality/palette 选项会隐式开启有损调色板量化，
        // 无损只能用自研编码器（精确调色板 / 灰度 / 位深缩减）与 libvips 的纯 zlib 编码
        await encodePngLossless(src, tmp)
      } else if (format === 'avif') {
        await sharp(src).avif({ lossless: true, effort: AVIF_LOSSLESS_EFFORT }).toFile(tmp)
      } else {
        await reader(src, animated).webp({ lossless: true, effort: 6 }).toFile(tmp)
      }
      await ensureLossless(src, tmp, format, depth, animated)
    }

    // 校验可能触发回退重编码，体积要在校验之后取
    const originalSize = (await fsp.stat(src)).size
    const newSize = (await fsp.stat(tmp)).size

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
