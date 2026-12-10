import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import sharp from 'sharp'
import type { CompressSettings, ImageFormat } from '../shared/types'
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

async function rawPixels(file: string): Promise<{
  data: Buffer
  width: number
  height: number
  channels: number
}> {
  const { data, info } = await sharp(file)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height, channels: info.channels }
}

/** 逐像素比对压缩前后的解码结果，确保真正无损 */
async function pixelsIdentical(a: string, b: string): Promise<boolean> {
  const ra = await rawPixels(a)
  const rb = await rawPixels(b)
  return (
    ra.width === rb.width &&
    ra.height === rb.height &&
    ra.channels === rb.channels &&
    ra.data.equals(rb.data)
  )
}

function runJpegtran(jpegtranBin: string, src: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(jpegtranBin, [
      '-optimize',
      '-progressive',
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

/**
 * 无损 PNG：自适应滤波与固定滤波各有胜场（照片类前者更小，
 * 截图/纯色类后者可能更小），两种都编码一次，保留更小的结果。
 */
async function encodePngLossless(src: string, tmp: string): Promise<void> {
  const alt = tmp + '.alt'
  try {
    await sharp(src).png({ compressionLevel: 9, adaptiveFiltering: true }).toFile(tmp)
    await sharp(src).png({ compressionLevel: 9, adaptiveFiltering: false }).toFile(alt)
    const [a, b] = await Promise.all([fsp.stat(tmp), fsp.stat(alt)])
    if (b.size < a.size) await fsp.rename(alt, tmp)
  } finally {
    await fsp.unlink(alt).catch(() => {})
  }
}

/**
 * 有损重编码：质量 q（10-100）越低体积越小。
 * - PNG：调色板量化，颜色数随质量连续可调（照片可缩小数倍）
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
 * - 无损（默认）：PNG 双滤波策略取更小 / JPEG jpegtran 优化 Huffman 表 / WebP lossless，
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
    if (settings.mode === 'lossy') {
      const quality = Math.min(100, Math.max(10, Math.round(settings.quality)))
      await encodeLossy(src, format, quality, tmp)
    } else if (format === 'jpeg') {
      await runJpegtran(jpegtranBin, src, tmp)
    } else if (format === 'png') {
      // 注意：PNG 的 effort/quality/palette 选项会隐式开启有损调色板量化，
      // 无损只能用 compressionLevel + adaptiveFiltering（纯 zlib 与滤波优化）
      await encodePngLossless(src, tmp)
    } else {
      await sharp(src).webp({ lossless: true, effort: 6 }).toFile(tmp)
    }

    const originalSize = (await fsp.stat(src)).size
    const newSize = (await fsp.stat(tmp)).size

    if (settings.mode === 'lossless' && !(await pixelsIdentical(src, tmp))) {
      throw new Error('无损校验未通过：压缩前后像素不一致')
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
