import fsp from 'node:fs/promises'
import sharp from 'sharp'
import { encodeIndexedPng } from './pngEncode'

/**
 * 有损 PNG：把质量档位换算成目标误差（PSNR），沿调色板大小的阶梯从小到大试，
 * 选「能达到目标误差的最小调色板」，再把每个像素精确映射到最近的调色板项，
 * 最后按调色板大小选最小位深写出索引色 PNG。
 *
 * 这样同一档位在不同图片上表现一致：颜色少的图用很少的颜色就够，照片才会一路
 * 加到该档位允许的最大颜色数（上限仍随质量线性变化，质量越低体积越小）。
 *
 * sharp 内置 libvips 的 palette quality 参数实测不改变输出，colours 也只能映射到
 * 1/2/4/8 bit 四档，无法提供连续的质量档位，因此这里自行量化。
 */

/** 参与统计的像素上限，超出后按步长采样 */
const MAX_SAMPLES = 4_000_000
/** 参与聚类的唯一色上限，超出后改用更稀疏的采样 */
const MAX_UNIQUE = 65_536
/** Lloyd 迭代上限 */
const MAX_LLOYD_ITERATIONS = 6
/** 阶梯上每一档试算误差前先做的 Lloyd 迭代轮数 */
const LADDER_LLOYD_ITERATIONS = 2
/** 调色板大小阶梯；实际还会补上该档位允许的最大颜色数 */
const LADDER = [8, 16, 32, 64, 128, 256]

interface Histogram {
  /** RGBA 打包后的唯一色 */
  colors: Uint32Array
  /** 各颜色出现的次数（采样时为采样命中次数） */
  weights: Float64Array
}

function buildHistogram(data: Buffer, pixelCount: number): Histogram {
  let stride = Math.max(1, Math.ceil(pixelCount / MAX_SAMPLES))
  for (;;) {
    const map = new Map<number, number>()
    let overflow = false
    for (let p = 0; p < pixelCount; p += stride) {
      const o = p * 4
      const key = ((data[o] << 24) | (data[o + 1] << 16) | (data[o + 2] << 8) | data[o + 3]) >>> 0
      const weight = map.get(key)
      if (weight === undefined) {
        if (map.size >= MAX_UNIQUE) {
          overflow = true
          break
        }
        map.set(key, 1)
      } else {
        map.set(key, weight + 1)
      }
    }
    if (!overflow) {
      const colors = new Uint32Array(map.size)
      const weights = new Float64Array(map.size)
      let i = 0
      for (const [key, weight] of map) {
        colors[i] = key
        weights[i] = weight
        i++
      }
      return { colors, weights }
    }
    stride = Math.max(stride + 1, Math.ceil(pixelCount / MAX_UNIQUE))
  }
}

function channelOf(color: number, c: number): number {
  return (color >>> (24 - 8 * c)) & 255
}

/**
 * 最近色查询：把颜色空间切成 4096 个格子，每格把调色板按「到格心的距离」排好序。
 * 查询时顺着扫，一旦某项到格心的距离超过「当前最优 + 格心到格角的最大距离」，
 * 后面都不可能更近，直接终止——结果与全量搜索一致，但通常只看十几项。
 */
class NearestPalette {
  private readonly levels: number
  private readonly slack: number
  private readonly order: Uint16Array
  private readonly centerDist: Float32Array

  constructor(
    private readonly palette: number[][],
    private readonly channels: number
  ) {
    const size = palette.length
    // 3 通道每维 16 格、4 通道每维 8 格，总格数都是 4096
    const levels = channels === 3 ? 16 : 8
    const cells = levels ** channels
    const cellSize = 256 / levels
    const half = cellSize / 2
    this.levels = levels
    this.slack = half * Math.sqrt(channels)
    this.order = new Uint16Array(cells * size)
    this.centerDist = new Float32Array(cells * size)

    const keys = new Float64Array(size)
    const center = new Array<number>(channels)
    for (let cell = 0; cell < cells; cell++) {
      let rest = cell
      for (let c = 0; c < channels; c++) {
        center[c] = (rest % levels) * cellSize + half
        rest = (rest / levels) | 0
      }
      // 距离（整数）乘 1024 再加下标，打包成一个数交给原生排序，省掉比较函数
      for (let i = 0; i < size; i++) {
        let sum = 0
        for (let c = 0; c < channels; c++) {
          const diff = center[c] - palette[i][c]
          sum += diff * diff
        }
        keys[i] = sum * 1024 + i
      }
      keys.sort()
      for (let i = 0; i < size; i++) {
        const idx = keys[i] % 1024
        this.order[cell * size + i] = idx
        this.centerDist[cell * size + i] = (keys[i] - idx) / 1024
      }
    }
  }

  find(color: number): number {
    const { levels, channels, palette } = this
    const size = palette.length
    let cell = 0
    let mul = 1
    for (let c = 0; c < channels; c++) {
      cell += ((channelOf(color, c) * levels) >> 8) * mul
      mul *= levels
    }

    const base = cell * size
    let best = 0
    let bestDist = Infinity
    let limit = Infinity
    for (let i = 0; i < size; i++) {
      if (this.centerDist[base + i] > limit) break
      const entry = palette[this.order[base + i]]
      let sum = 0
      for (let c = 0; c < channels; c++) {
        const diff = channelOf(color, c) - entry[c]
        sum += diff * diff
      }
      if (sum < bestDist) {
        bestDist = sum
        best = this.order[base + i]
        limit = bestDist + 2 * Math.sqrt(bestDist) * this.slack + this.slack * this.slack
      }
    }
    return best
  }
}

interface Box {
  start: number
  end: number
  weight: number
  mins: number[]
  maxs: number[]
}

/**
 * 沿阶梯做中位切分：每次挑颜色范围最大的盒子，沿该通道按权重中位切成两半，
 * 到阶梯的每一档就量一次误差，返回第一个达标（否则最后一个）的调色板。
 * 在唯一色 + 权重上做（而不是等间隔采样），调色板更贴近真实像素分布。
 */
function pickPalette(
  hist: Histogram,
  channels: number,
  steps: number[],
  targetPsnr: number
): number[][] {
  const { colors, weights } = hist
  const order = Int32Array.from({ length: colors.length }, (_, i) => i)
  const boxOf = (start: number, end: number): Box => {
    const mins = new Array<number>(channels).fill(255)
    const maxs = new Array<number>(channels).fill(0)
    let weight = 0
    for (let i = start; i < end; i++) {
      const idx = order[i]
      weight += weights[idx]
      for (let c = 0; c < channels; c++) {
        const v = channelOf(colors[idx], c)
        if (v < mins[c]) mins[c] = v
        if (v > maxs[c]) maxs[c] = v
      }
    }
    return { start, end, weight, mins, maxs }
  }
  const paletteOf = (boxes: Box[]): number[][] =>
    boxes.map((box) => {
      const sums = new Array<number>(channels).fill(0)
      for (let i = box.start; i < box.end; i++) {
        const idx = order[i]
        const weight = weights[idx]
        for (let c = 0; c < channels; c++) sums[c] += channelOf(colors[idx], c) * weight
      }
      return sums.map((s) => Math.round(s / box.weight))
    })

  const boxes = [boxOf(0, colors.length)]
  let palette = paletteOf(boxes)
  for (const step of steps) {
    let splittable = true
    while (boxes.length < step && splittable) {
      let pick = -1
      let pickRange = 0
      let pickChannel = 0
      for (let b = 0; b < boxes.length; b++) {
        const box = boxes[b]
        if (box.end - box.start < 2) continue
        for (let c = 0; c < channels; c++) {
          const range = box.maxs[c] - box.mins[c]
          if (range > pickRange) {
            pickRange = range
            pick = b
            pickChannel = c
          }
        }
      }
      // 已经没有可切分的盒子（唯一色比阶梯还少）
      if (pick < 0) {
        splittable = false
        break
      }

      const box = boxes[pick]
      order
        .subarray(box.start, box.end)
        .sort((a, b) => channelOf(colors[a], pickChannel) - channelOf(colors[b], pickChannel))
      const half = box.weight / 2
      let acc = 0
      let split = box.start + 1
      for (let i = box.start; i < box.end - 1; i++) {
        acc += weights[order[i]]
        split = i + 1
        if (acc >= half) break
      }
      boxes.splice(pick, 1, boxOf(box.start, split), boxOf(split, box.end))
    }
    // 中位切分的结果偏粗，直接量误差会高估、从而选大一号；先做两轮 Lloyd 再量
    palette = refine(paletteOf(boxes), hist, channels, LADDER_LLOYD_ITERATIONS)
    if (palettePsnr(palette, hist, channels) >= targetPsnr) return palette
    // 颜色数已到上限，再往上的阶梯只会得到同一份调色板
    if (!splittable) break
  }
  return palette
}

/** 调色板在直方图上的加权 PSNR（dB），完全无损时为 Infinity */
function palettePsnr(palette: number[][], hist: Histogram, channels: number): number {
  const nearest = new NearestPalette(palette, channels)
  let squaredError = 0
  let samples = 0
  for (let i = 0; i < hist.colors.length; i++) {
    const entry = palette[nearest.find(hist.colors[i])]
    let sum = 0
    for (let c = 0; c < channels; c++) {
      const diff = channelOf(hist.colors[i], c) - entry[c]
      sum += diff * diff
    }
    squaredError += sum * hist.weights[i]
    samples += hist.weights[i] * channels
  }
  if (squaredError === 0) return Infinity
  return 10 * Math.log10((255 * 255) / (squaredError / samples))
}

/** Lloyd 迭代：重新聚类并取加权均值；空簇直接丢弃，不占调色板名额 */
function refine(
  palette: number[][],
  hist: Histogram,
  channels: number,
  maxIterations: number
): number[][] {
  const { colors, weights } = hist
  let current = palette
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    const nearest = new NearestPalette(current, channels)
    const sums = new Float64Array(current.length * channels)
    const counts = new Float64Array(current.length)
    for (let i = 0; i < colors.length; i++) {
      const idx = nearest.find(colors[i])
      const weight = weights[i]
      counts[idx] += weight
      for (let c = 0; c < channels; c++) {
        sums[idx * channels + c] += channelOf(colors[i], c) * weight
      }
    }

    let changed = false
    const next: number[][] = []
    for (let i = 0; i < current.length; i++) {
      if (counts[i] === 0) continue
      const entry = current[i].map((_, c) => Math.round(sums[i * channels + c] / counts[i]))
      if (entry.some((v, c) => v !== current[i][c])) changed = true
      next.push(entry)
    }
    current = next
    if (!changed) break
  }
  return current
}

function mapPixels(
  data: Buffer,
  pixelCount: number,
  palette: number[][],
  channels: number
): Uint8Array {
  const nearest = new NearestPalette(palette, channels)
  const indices = new Uint8Array(pixelCount)
  // 直接映射缓存：重复颜色只查一次
  const cacheKeys = new Uint32Array(1 << 16)
  const cacheVals = new Int16Array(1 << 16).fill(-1)
  for (let p = 0, o = 0; p < pixelCount; p++, o += 4) {
    const key = ((data[o] << 24) | (data[o + 1] << 16) | (data[o + 2] << 8) | data[o + 3]) >>> 0
    const slot = (Math.imul(key, 0x9e3779b1) >>> 16) & 0xffff
    let idx = cacheVals[slot]
    if (idx < 0 || cacheKeys[slot] !== key) {
      idx = nearest.find(key)
      cacheKeys[slot] = key
      cacheVals[slot] = idx
    }
    indices[p] = idx
  }
  return indices
}

/**
 * 质量档位 → 目标 PSNR（dB）。中低档位每档约 +0.11dB，
 * 70 以上加速上升，100 档接近无损。
 */
function targetPsnr(quality: number): number {
  const boost = Math.max(0, (quality - 70) / 30)
  return 26 + 0.11 * quality + 8 * boost * boost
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

  const hist = buildHistogram(data, pixelCount)
  // 该档位允许的最大颜色数：阶梯到它为止，达不到目标误差时也就用它
  const maxColors = Math.max(2, Math.min(256, Math.round((256 * quality) / 100)))
  const steps = [...LADDER.filter((step) => step < maxColors), maxColors]
  const palette = refine(
    pickPalette(hist, channels, steps, targetPsnr(quality)),
    hist,
    channels,
    MAX_LLOYD_ITERATIONS
  )
  const indices = mapPixels(data, pixelCount, palette, channels)

  await fsp.writeFile(tmp, encodeIndexedPng(width, height, palette, indices))
}
