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

async function rawPixels(
  file: string,
  depth: Depth
): Promise<{ data: Buffer; width: number; height: number }> {
  // 16 位图必须显式走 16 位颜色空间，否则 sharp 默认管线会把样本降成 8 位
  const image = depth === 'ushort' ? sharp(file).toColourspace('rgb16') : sharp(file)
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
async function pixelsIdentical(a: string, b: string, depth: Depth): Promise<boolean> {
  const ra = await rawPixels(a, depth)
  const rb = await rawPixels(b, depth)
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

async function ensureLossless(
  src: string,
  tmp: string,
  format: ImageFormat,
  depth: Depth
): Promise<void> {
  if (await pixelsIdentical(src, tmp, depth)) return
  // 自研 PNG 编码器理论上逐像素一致；万一校验不过，退回 libvips 保守编码再比一次
  if (format === 'png') {
    await encodePngSafe(src, tmp)
    if (await pixelsIdentical(src, tmp, depth)) return
  }
  throw new Error('无损校验未通过：压缩前后像素不一致')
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
 * rotate() 先把 EXIF 方向烘焙进像素，避免剥离元数据后画面转向。
 */
async function encodeLossy(
  src: string,
  format: ImageFormat,
  quality: number,
  tmp: string
): Promise<void> {
  if (format === 'png') {
    await encodePngLossy(src, quality, tmp)
  } else if (format === 'jpeg') {
    await sharp(src).rotate().jpeg({ quality, mozjpeg: true }).toFile(tmp)
  } else {
    await sharp(src).rotate().webp({ quality, effort: 6 }).toFile(tmp)
  }
}

/**
 * 压缩单个文件：
 * - 无损（默认）：PNG 选最小位深/调色板/滤波方案 / JPEG jpegtran 优化 Huffman 表 / WebP lossless，
 *   压缩后逐像素校验，保证像素完全一致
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
    const depth: Depth = (await sharp(src).metadata()).depth === 'ushort' ? 'ushort' : 'uchar'

    if (settings.mode === 'lossy') {
      const quality = Math.min(100, Math.max(10, Math.round(settings.quality)))
      await encodeLossy(src, format, quality, tmp)
    } else if (format === 'jpeg') {
      await encodeJpegLossless(jpegtranBin, src, tmp)
    } else if (format === 'png') {
      // 注意：PNG 的 effort/quality/palette 选项会隐式开启有损调色板量化，
      // 无损只能用自研编码器（精确调色板 / 灰度 / 位深缩减）与 libvips 的纯 zlib 编码
      await encodePngLossless(src, tmp)
    } else {
      await sharp(src).webp({ lossless: true, effort: 6 }).toFile(tmp)
    }

    if (settings.mode === 'lossless') await ensureLossless(src, tmp, format, depth)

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
