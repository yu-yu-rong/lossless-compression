import sharp from 'sharp'
import { paeth } from './pngEncode'
import { analyzePngPixels, encodePngLossless } from './pngLossless'

const SMOOTH_COLOR_DELTA = 4
const DETAIL_COLOR_DELTA = 14
const GENTLE_EDGE_DELTA = 2
const MAX_ADDED_EDGE_DELTA = 5

function rgbContrast(data: Buffer, a: number, b: number): number {
  return Math.max(
    Math.abs(data[a] - data[b]),
    Math.abs(data[a + 1] - data[b + 1]),
    Math.abs(data[a + 2] - data[b + 2])
  )
}

function quantizeRgb(data: Buffer, width: number, height: number, quality: number): Buffer {
  const strength = (100 - quality) / 90
  // 渐变最多允许 2 级 RGB 误差；更大的步长对齐到同一组残差取值，方便 DEFLATE 压缩。
  const smoothStep = strength < 0.25 ? 1 : strength < 0.75 ? 3 : 4
  const detailStep =
    smoothStep === 1
      ? 1 + 2 * Math.floor((100 - quality) / 10)
      : Math.round((1 + 23 * strength ** 1.15) / smoothStep) * smoothStep
  const mediumStep =
    smoothStep === 1
      ? detailStep
      : Math.round(detailStep / (2 * smoothStep)) * smoothStep
  if (detailStep === 1) return data

  const result = Buffer.from(data)
  const stride = width * 4
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * stride + x * 4
      const hasLeft = x > 0
      const hasUp = y > 0
      const leftOffset = hasLeft ? offset - 4 : offset
      const rightOffset = x < width - 1 ? offset + 4 : offset
      const upOffset = hasUp ? offset - stride : offset
      const downOffset = y < height - 1 ? offset + stride : offset
      // 低档用统一的 RGB 反差压缩纹理，高质量档仍逐通道保留平滑样本。
      const sharedContrast =
        smoothStep === 1
          ? undefined
          : Math.max(
              rgbContrast(data, offset, leftOffset),
              rgbContrast(data, offset, rightOffset),
              rgbContrast(data, offset, upOffset),
              rgbContrast(data, offset, downOffset)
            )
      for (let c = 0; c < 3; c++) {
        const i = offset + c
        const value = data[i]
        const leftDelta = value - data[leftOffset + c]
        const upDelta = value - data[upOffset + c]
        const contrast =
          sharedContrast ??
          Math.max(
            Math.abs(leftDelta),
            Math.abs(value - data[rightOffset + c]),
            Math.abs(upDelta),
            Math.abs(value - data[downOffset + c])
          )
        const step =
          contrast > DETAIL_COLOR_DELTA
            ? detailStep
            : contrast > SMOOTH_COLOR_DELTA
              ? mediumStep
              : smoothStep
        if (step === 1) continue

        const left = hasLeft ? result[i - 4] : 0
        const up = hasUp ? result[i - stride] : 0
        const corner = hasLeft && hasUp ? result[i - stride - 4] : 0
        const prediction = paeth(left, up, corner)
        const residual = value - prediction
        // 正中间的值向预测值舍入，避免正负误差不对称。
        const bias = (step - 1) >> 1
        const rounded = Math.floor((Math.abs(residual) + bias) / step) * step
        let sample = Math.max(0, Math.min(255, prediction + (residual < 0 ? -rounded : rounded)))

        // 该像素和邻居接近时，尽量限制两侧量化误差之差，避免在细节边缘凭空新增色阶。
        const maxError = step >> 1
        let min = Math.max(0, value - maxError)
        let max = Math.min(255, value + maxError)
        if (hasLeft && Math.abs(leftDelta) <= GENTLE_EDGE_DELTA) {
          min = Math.max(min, left + leftDelta - MAX_ADDED_EDGE_DELTA)
          max = Math.min(max, left + leftDelta + MAX_ADDED_EDGE_DELTA)
        }
        if (hasUp && Math.abs(upDelta) <= GENTLE_EDGE_DELTA) {
          min = Math.max(min, up + upDelta - MAX_ADDED_EDGE_DELTA)
          max = Math.min(max, up + upDelta + MAX_ADDED_EDGE_DELTA)
        }
        if (min <= max && (sample < min || sample > max)) {
          // 能满足约束时优先保留基础步长的整数倍残差，以免增加新的符号。
          const lower = prediction + Math.ceil((min - prediction) / smoothStep) * smoothStep
          const upper = prediction + Math.floor((max - prediction) / smoothStep) * smoothStep
          sample = lower <= upper
            ? Math.max(lower, Math.min(upper, sample))
            : Math.max(min, Math.min(max, sample))
        }
        result[i] = sample
      }
    }
  }
  return result
}

export async function encodePngLossy(src: string, quality: number, tmp: string): Promise<void> {
  if (!Number.isFinite(quality) || quality < 10 || quality > 100) {
    throw new RangeError('PNG 有损质量必须在 10–100 之间')
  }
  const { data, info } = await sharp(src)
    .rotate()
    .toColourspace('srgb')
    .ensureAlpha()
    .raw({ depth: 'uchar' })
    .toBuffer({ resolveWithObject: true })
  const { width, height } = info
  const analysis = analyzePngPixels(data)
  const pixels = analysis.paletteIndex ? data : quantizeRgb(data, width, height, quality)
  await encodePngLossless(width, height, pixels, tmp, pixels === data ? analysis : undefined)
}
