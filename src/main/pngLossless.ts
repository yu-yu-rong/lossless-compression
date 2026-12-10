import fsp from 'node:fs/promises'
import sharp from 'sharp'
import { encodeIndexedPng, encodePng, packBits } from './pngEncode'

/**
 * 无损 PNG：先分析图像内容，再从若干「像素完全等价」的编码方案里取体积最小的。
 * - 颜色数 ≤ 256：精确调色板 + 最小位深（截图 / 图标 / 纯色图能省一大截）
 * - 纯灰度：灰度颜色类型，值可被 255/(2^d-1) 整除时再降位深（遮罩 / 线稿可降到 1bit）
 * - 全不透明的 alpha 通道直接丢掉（很多 PNG 带着一个恒为 255 的冗余通道）
 * - 8 位索引色的小图也比较一次真彩色：RGB 滤波能保留调色板下标没有的通道规律
 * - 真彩图：libvips 两种滤波各编一次
 * 16 位深度的图走 libvips 的 16 位管线，避免被默认管线降成 8 位。
 */

const MAX_PALETTE = 256
// 索引色已经很紧凑时，额外编码的收益通常难以抵消耗时。
const TRUECOLOR_SEARCH_LIMIT = 1024 * 1024
const MIN_INDEXED_BYTES_PER_PIXEL = 1 / 64

interface Analysis {
  /** 唯一色（RGBA 打包）→ 调色板下标；颜色数超过 256 时为 null */
  paletteIndex: Map<number, number> | null
  /** 所有像素 r = g = b */
  gray: boolean
  hasAlpha: boolean
}

export function analyzePngPixels(rgba: Buffer): Analysis {
  const paletteIndex = new Map<number, number>()
  let tooMany = false
  let gray = true
  let hasAlpha = false
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i]
    const g = rgba[i + 1]
    const b = rgba[i + 2]
    const a = rgba[i + 3]
    if (r !== g || g !== b) gray = false
    if (a !== 255) hasAlpha = true
    if (!tooMany) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0
      if (!paletteIndex.has(key)) {
        if (paletteIndex.size === MAX_PALETTE) tooMany = true
        else paletteIndex.set(key, paletteIndex.size)
      }
    }
  }
  return { paletteIndex: tooMany ? null : paletteIndex, gray, hasAlpha }
}

function unpack(key: number): number[] {
  return [(key >>> 24) & 255, (key >>> 16) & 255, (key >>> 8) & 255, key & 255]
}

function indexedCandidate(
  width: number,
  height: number,
  rgba: Buffer,
  paletteIndex: Map<number, number>
): Buffer {
  const palette = Array.from(paletteIndex.keys(), unpack)
  const indices = new Uint8Array(width * height)
  // 直接映射缓存：颜色数少时避免逐像素查 Map
  const cacheKeys = new Uint32Array(1 << 16)
  const cacheVals = new Int16Array(1 << 16).fill(-1)
  for (let p = 0, i = 0; i < rgba.length; i += 4, p++) {
    const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0
    const slot = (Math.imul(key, 0x9e3779b1) >>> 16) & 0xffff
    let v = cacheVals[slot]
    if (v < 0 || cacheKeys[slot] !== key) {
      v = paletteIndex.get(key)!
      cacheKeys[slot] = key
      cacheVals[slot] = v
    }
    indices[p] = v
  }
  return encodeIndexedPng(width, height, palette, indices)
}

/** 样本值都能被 255/(2^d-1) 整除时可降到 d 位，否则保持 8 位 */
function minSampleDepth(values: Uint8Array): 1 | 2 | 4 | 8 {
  for (const depth of [1, 2, 4] as const) {
    const step = 255 / ((1 << depth) - 1)
    let ok = true
    for (let i = 0; i < values.length; i++) {
      if (values[i] % step !== 0) {
        ok = false
        break
      }
    }
    if (ok) return depth
  }
  return 8
}

function grayCandidate(width: number, height: number, rgba: Buffer, hasAlpha: boolean): Buffer {
  const samples = hasAlpha ? 2 : 1
  const values = new Uint8Array(width * height * samples)
  for (let p = 0, i = 0; i < rgba.length; i += 4, p++) {
    values[p * samples] = rgba[i]
    if (hasAlpha) values[p * samples + 1] = rgba[i + 3]
  }
  // PNG 灰度 + alpha（颜色类型 4）不支持低于 8 位的样本。
  const depth = hasAlpha ? 8 : minSampleDepth(values)
  if (depth < 8) {
    const step = 255 / ((1 << depth) - 1)
    for (let i = 0; i < values.length; i++) values[i] /= step
  }
  return encodePng({
    width,
    height,
    colorType: hasAlpha ? 4 : 0,
    bitDepth: depth,
    data: packBits(values, width, height, depth, samples)
  })
}

function stripAlpha(rgba: Buffer): Buffer {
  const rgb = Buffer.alloc((rgba.length / 4) * 3)
  for (let i = 0, o = 0; i < rgba.length; i += 4, o += 3) {
    rgb[o] = rgba[i]
    rgb[o + 1] = rgba[i + 1]
    rgb[o + 2] = rgba[i + 2]
  }
  return rgb
}

/** sharp 默认管线会把 16 位样本降成 8 位，16 位图必须显式走 16 位颜色空间 */
function depthPipeline(src: string, meta: sharp.Metadata): sharp.Sharp {
  if (meta.depth === 'uchar') return sharp(src)
  return sharp(src).toColourspace((meta.channels ?? 3) <= 2 ? 'grey16' : 'rgb16')
}

/**
 * 保守编码：只用 libvips 的两种滤波策略各编一次取更小。
 * 16 位深度走这里；自研编码结果校验不过时也回退到这里。
 */
export async function encodePngSafe(src: string, tmp: string, meta: sharp.Metadata): Promise<void> {
  const input = depthPipeline(src, meta)
  const alt = tmp + '.alt'
  try {
    await input.clone().png({ compressionLevel: 9, adaptiveFiltering: true }).toFile(tmp)
    await input.clone().png({ compressionLevel: 9, adaptiveFiltering: false }).toFile(alt)
    const [a, b] = await Promise.all([fsp.stat(tmp), fsp.stat(alt)])
    if (b.size < a.size) await fsp.rename(alt, tmp)
  } finally {
    await fsp.unlink(alt).catch(() => {})
  }
}

/** 从已解码的 8 位 RGBA 像素生成最小的 PNG 候选。 */
export async function encodePngLossless(
  width: number,
  height: number,
  rgba: Buffer,
  tmp: string,
  { paletteIndex, gray, hasAlpha } = analyzePngPixels(rgba)
): Promise<void> {
  const candidates: Buffer[] = []

  let tryTruecolor = !paletteIndex
  if (paletteIndex) {
    const indexed = indexedCandidate(width, height, rgba, paletteIndex)
    candidates.push(indexed)
    const pixelCount = width * height
    tryTruecolor =
      paletteIndex.size > 16 &&
      pixelCount <= TRUECOLOR_SEARCH_LIMIT &&
      indexed.length > pixelCount * MIN_INDEXED_BYTES_PER_PIXEL
  }
  if (gray) candidates.push(grayCandidate(width, height, rgba, hasAlpha))
  if (!gray && tryTruecolor) {
    const pixels = hasAlpha ? rgba : stripAlpha(rgba)
    const input = sharp(pixels, { raw: { width, height, channels: hasAlpha ? 4 : 3 } })
    candidates.push(
      await input
        .clone()
        .png({ compressionLevel: paletteIndex ? 6 : 9, adaptiveFiltering: true })
        .toBuffer()
    )
    if (!paletteIndex) {
      candidates.push(await input.png({ compressionLevel: 9, adaptiveFiltering: false }).toBuffer())
    }
  }

  let best = candidates[0]
  for (const candidate of candidates) {
    if (candidate.length < best.length) best = candidate
  }
  await fsp.writeFile(tmp, best)
}
