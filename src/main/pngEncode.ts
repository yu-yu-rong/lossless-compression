import zlib from 'node:zlib'

/**
 * 纯 JS 的 PNG 写出器：按图像内容选最小位深 / 颜色类型，
 * 并在「无滤波 / 自适应滤波」之间、以及默认与 Z_FILTERED 压缩策略之间取体积最小的一版。
 * 无损与有损两条链路共用（无损走精确调色板，有损走量化调色板）。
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

/** 颜色类型 → 每像素样本数 */
const SAMPLES: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

/** 原始数据超过这个体积就不再额外尝试 Z_FILTERED 策略（收益约 1%，耗时成倍） */
const STRATEGY_SEARCH_LIMIT = 4 * 1024 * 1024

const DEFLATE_BASE = { level: 9, memLevel: 9 }

export interface PngSpec {
  width: number
  height: number
  /** 0 灰度 / 2 真彩 / 3 索引 / 4 灰度+alpha / 6 真彩+alpha */
  colorType: 0 | 2 | 3 | 4 | 6
  bitDepth: 1 | 2 | 4 | 8
  /** 扫描线数据，不含滤波字节；位深 < 8 时需已按行打包 */
  data: Buffer
  /** 索引色（colorType 3）的调色板，RGB 或 RGBA（缺省不透明） */
  palette?: number[][]
}

export function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

/**
 * 给每行加滤波字节。adaptive 为 true 时按 PNG 惯例逐行取
 * 「绝对值之和最小」的滤波类型；否则全部用 0（不滤波）。
 */
function filterScanlines(
  data: Buffer,
  stride: number,
  bpp: number,
  height: number,
  adaptive: boolean
): Buffer {
  const out = Buffer.alloc((stride + 1) * height)
  if (!adaptive) {
    for (let y = 0; y < height; y++) {
      const o = y * (stride + 1)
      out[o] = 0
      data.copy(out, o + 1, y * stride, (y + 1) * stride)
    }
    return out
  }

  const candidates = [0, 1, 2, 3, 4].map(() => Buffer.alloc(stride))
  for (let y = 0; y < height; y++) {
    const row = y * stride
    const prev = row - stride
    let bestType = 0
    let bestSum = Infinity
    for (let type = 0; type < 5; type++) {
      const buf = candidates[type]
      let sum = 0
      for (let i = 0; i < stride; i++) {
        const x = data[row + i]
        const left = i >= bpp ? data[row + i - bpp] : 0
        const up = y > 0 ? data[prev + i] : 0
        let v: number
        if (type === 0) v = x
        else if (type === 1) v = x - left
        else if (type === 2) v = x - up
        else if (type === 3) v = x - ((left + up) >> 1)
        else {
          const upLeft = y > 0 && i >= bpp ? data[prev + i - bpp] : 0
          v = x - paeth(left, up, upLeft)
        }
        v &= 0xff
        buf[i] = v
        sum += v < 128 ? v : 256 - v
      }
      if (sum < bestSum) {
        bestSum = sum
        bestType = type
      }
    }
    const o = y * (stride + 1)
    out[o] = bestType
    candidates[bestType].copy(out, o + 1)
  }
  return out
}

/**
 * 把样本按位深打包成扫描线（位深 8 时原样返回）。
 * 每行按字节对齐，高位在前。
 */
export function packBits(
  values: Uint8Array,
  width: number,
  height: number,
  bitDepth: number,
  samples = 1
): Buffer {
  if (bitDepth === 8) {
    return Buffer.from(values.buffer, values.byteOffset, values.length)
  }
  const stride = Math.ceil((width * samples * bitDepth) / 8)
  const out = Buffer.alloc(stride * height)
  const perByte = 8 / bitDepth
  const mask = (1 << bitDepth) - 1
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride
    const src = y * width * samples
    for (let x = 0; x < width * samples; x++) {
      const byte = rowStart + ((x / perByte) | 0)
      const shift = 8 - bitDepth * ((x % perByte) + 1)
      out[byte] |= (values[src + x] & mask) << shift
    }
  }
  return out
}

/**
 * 写出 PNG：在无滤波与自适应滤波之间选体积更小的编码，
 * 小图额外试 Z_FILTERED。8 位索引色也可以从滤波获益，例如相邻行有相同的图案。
 */
export function encodePng(spec: PngSpec): Buffer {
  const { width, height, colorType, bitDepth, data, palette } = spec
  const samples = SAMPLES[colorType]
  const stride = Math.ceil((width * samples * bitDepth) / 8)
  if (data.length !== stride * height) {
    throw new Error(`PNG 扫描线长度不符：期望 ${stride * height}，实际 ${data.length}`)
  }
  const bpp = Math.max(1, (samples * bitDepth) >> 3)

  let winnerRaw = filterScanlines(data, stride, bpp, height, false)
  let idat = zlib.deflateSync(winnerRaw, DEFLATE_BASE)
  if (colorType !== 3) {
    const adaptiveRaw = filterScanlines(data, stride, bpp, height, true)
    const adaptive = zlib.deflateSync(adaptiveRaw, DEFLATE_BASE)
    if (adaptive.length < idat.length) {
      idat = adaptive
      winnerRaw = adaptiveRaw
    }
  }
  if (winnerRaw.length <= STRATEGY_SEARCH_LIMIT) {
    const filtered = zlib.deflateSync(winnerRaw, {
      ...DEFLATE_BASE,
      strategy: zlib.constants.Z_FILTERED
    })
    if (filtered.length < idat.length) idat = filtered
    if (colorType === 3 && bitDepth === 8) {
      const adaptiveRaw = filterScanlines(data, stride, bpp, height, true)
      const adaptive = zlib.deflateSync(adaptiveRaw, { ...DEFLATE_BASE, level: 6 })
      if (adaptive.length < idat.length) idat = adaptive
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = bitDepth
  ihdr[9] = colorType
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)]
  if (colorType === 3) {
    if (!palette || palette.length === 0 || palette.length > 1 << bitDepth) {
      throw new Error('索引色 PNG 缺少合法的调色板')
    }
    parts.push(chunk('PLTE', Buffer.from(palette.flatMap((p) => [p[0], p[1], p[2]]))))
    // tRNS 只需写到最后一个非全不透明项，其余默认 255
    const alphas = palette.map((p) => p[3] ?? 255)
    while (alphas.length > 0 && alphas[alphas.length - 1] === 255) alphas.pop()
    if (alphas.length > 0) parts.push(chunk('tRNS', Buffer.from(alphas)))
  }
  parts.push(chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(parts)
}

/**
 * 索引色 PNG：颜色数决定位深（≤2 色 1bit、≤4 色 2bit、≤16 色 4bit），
 * 含透明时把非全不透明项排到调色板前面，缩短 tRNS 块。
 */
export function encodeIndexedPng(
  width: number,
  height: number,
  palette: number[][],
  indices: Uint8Array
): Buffer {
  if (palette.length === 0 || palette.length > 256) {
    throw new Error('调色板颜色数必须在 1-256 之间')
  }
  // 调色板项可以是 RGB（无透明）或 RGBA
  const alphas = palette.map((p) => p[3] ?? 255)
  let pal = palette
  let idx = indices
  if (alphas.some((a) => a < 255)) {
    const order = palette.map((_, i) => i).sort((a, b) => alphas[a] - alphas[b])
    const remap = new Uint8Array(256)
    order.forEach((from, to) => {
      remap[from] = to
    })
    pal = order.map((from) => palette[from])
    idx = new Uint8Array(indices.length)
    for (let i = 0; i < indices.length; i++) idx[i] = remap[indices[i]]
  }
  const bitDepth = pal.length <= 2 ? 1 : pal.length <= 4 ? 2 : pal.length <= 16 ? 4 : 8
  return encodePng({
    width,
    height,
    colorType: 3,
    bitDepth,
    data: packBits(idx, width, height, bitDepth),
    palette: pal
  })
}
