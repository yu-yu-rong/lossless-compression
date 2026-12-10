import fsp from 'node:fs/promises'
import zlib from 'node:zlib'
import sharp from 'sharp'

/**
 * 有损 PNG：中位切分 + Lloyd 迭代生成调色板，再写索引色 PNG。
 * sharp 内置 libvips 的 palette quality 参数实测不改变输出，colours 也只能
 * 映射到 1/2/4/8 bit 四档，无法提供连续的质量档位，因此这里自行量化。
 * 颜色数随质量线性变化（2-256），质量越低体积越小。
 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function dist(a: number[], b: number[], channels: number): number {
  let d = 0
  for (let c = 0; c < channels; c++) {
    const diff = a[c] - b[c]
    d += diff * diff
  }
  return d
}

/** 中位切分：每次挑像素最多且颜色范围非零的盒子，沿范围最大的通道对半切 */
function medianCut(samples: number[][], target: number, channels: number): number[][] {
  let boxes: number[][][] = [samples]
  while (boxes.length < target) {
    let idx = -1
    let bestSize = 1
    let bestCh = 0
    let bestRange = 0
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i]
      if (box.length <= bestSize) continue
      for (let c = 0; c < channels; c++) {
        let min = 255
        let max = 0
        for (const p of box) {
          if (p[c] < min) min = p[c]
          if (p[c] > max) max = p[c]
        }
        if (max - min > bestRange) {
          bestRange = max - min
          bestSize = box.length
          bestCh = c
          idx = i
        }
      }
    }
    if (idx < 0) break
    const box = boxes[idx]
    box.sort((a, b) => a[bestCh] - b[bestCh])
    const mid = box.length >> 1
    boxes.splice(idx, 1, box.slice(0, mid), box.slice(mid))
  }
  return boxes.map((box) => {
    const avg = new Array<number>(channels).fill(0)
    for (const p of box) for (let c = 0; c < channels; c++) avg[c] += p[c]
    return avg.map((s) => Math.round(s / box.length))
  })
}

/** Lloyd 迭代：把采样点重新聚类到最近调色板项，再取均值，改善调色板质量 */
function refine(
  palette: number[][],
  samples: number[][],
  channels: number,
  iterations: number
): number[][] {
  for (let it = 0; it < iterations; it++) {
    const sums = palette.map(() => new Array<number>(channels).fill(0))
    const counts = new Array<number>(palette.length).fill(0)
    for (const p of samples) {
      let bi = 0
      let bd = Infinity
      for (let i = 0; i < palette.length; i++) {
        const d = dist(p, palette[i], channels)
        if (d < bd) {
          bd = d
          bi = i
        }
      }
      counts[bi]++
      for (let c = 0; c < channels; c++) sums[bi][c] += p[c]
    }
    palette = palette.map((p, i) =>
      counts[i] > 0 ? sums[i].map((s) => Math.round(s / counts[i])) : p
    )
  }
  return palette
}

function writeIndexedPng(
  width: number,
  height: number,
  palette: number[][],
  indices: Uint8Array,
  hasAlpha: boolean
): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 3 // 索引色
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('PLTE', Buffer.from(palette.flatMap((p) => [p[0], p[1], p[2]])))
  ]
  if (hasAlpha) {
    // tRNS 只需写到最后一个非全不透明项，其余默认 255
    const alphas = palette.map((p) => p[3])
    while (alphas.length > 0 && alphas[alphas.length - 1] === 255) alphas.pop()
    if (alphas.length > 0) parts.push(chunk('tRNS', Buffer.from(alphas)))
  }
  // 索引色扫描线用滤波 0，zlib 最高压缩级
  const stride = width + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const row = y * stride
    raw[row] = 0
    for (let x = 0; x < width; x++) raw[row + 1 + x] = indices[y * width + x]
  }
  parts.push(chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(parts)
}

export async function encodePngLossy(src: string, quality: number, tmp: string): Promise<void> {
  const { data, info } = await sharp(src)
    .rotate()
    .toColourspace('srgb')
    .ensureAlpha()
    .raw({ depth: 'uchar' })
    .toBuffer({ resolveWithObject: true })
  const { width, height } = info
  const pixelCount = width * height

  let hasAlpha = false
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      hasAlpha = true
      break
    }
  }
  const channels = hasAlpha ? 4 : 3

  // 采样建调色板（上限 32768 点），大图也能快速完成
  const stride = Math.max(1, Math.floor(pixelCount / 32768))
  const samples: number[][] = []
  for (let p = 0; p < pixelCount; p += stride) {
    const o = p * 4
    samples.push(
      hasAlpha
        ? [data[o], data[o + 1], data[o + 2], data[o + 3]]
        : [data[o], data[o + 1], data[o + 2]]
    )
  }
  const target = Math.max(2, Math.min(256, Math.round((256 * quality) / 100)))
  const palette = refine(medianCut(samples, target, channels), samples, channels, 3)

  // 每通道量化到 4bit 做映射缓存，避免逐像素全调色板搜索
  const cache = new Int16Array(hasAlpha ? 65536 : 4096).fill(-1)
  const indices = new Uint8Array(pixelCount)
  for (let p = 0; p < pixelCount; p++) {
    const o = p * 4
    const r = data[o]
    const g = data[o + 1]
    const b = data[o + 2]
    const a = data[o + 3]
    const key = hasAlpha
      ? ((r >> 4) << 12) | ((g >> 4) << 8) | ((b >> 4) << 4) | (a >> 4)
      : ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)
    let idx = cache[key]
    if (idx < 0) {
      let bd = Infinity
      idx = 0
      const px = hasAlpha ? [r, g, b, a] : [r, g, b]
      for (let i = 0; i < palette.length; i++) {
        const d = dist(px, palette[i], channels)
        if (d < bd) {
          bd = d
          idx = i
        }
      }
      cache[key] = idx
    }
    indices[p] = idx
  }

  await fsp.writeFile(tmp, writeIndexedPng(width, height, palette, indices, hasAlpha))
}
