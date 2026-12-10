/** 移除不影响画面的 GIF 注释和 XMP，保留帧、调色板及未知扩展原样。 */
export function stripGifMetadata(data: Buffer): Buffer {
  const signature = data.toString('ascii', 0, 6)
  if (data.length < 13 || (signature !== 'GIF87a' && signature !== 'GIF89a')) return data

  let offset = 13
  if (data[10] & 0x80) offset += 3 * (1 << ((data[10] & 7) + 1))
  if (offset > data.length) return data

  const chunks: Buffer[] = []
  let keptFrom = 0
  let removed = false
  const skipSubBlocks = (): boolean => {
    while (offset < data.length) {
      const size = data[offset++]
      if (size === 0) return true
      if (offset + size > data.length) return false
      offset += size
    }
    return false
  }

  while (offset < data.length) {
    const start = offset
    const block = data[offset++]
    if (block === 0x3b) {
      if (!removed) return data
      chunks.push(data.subarray(keptFrom))
      return Buffer.concat(chunks)
    }
    if (block === 0x21) {
      if (offset >= data.length) return data
      const label = data[offset++]
      const xmp =
        label === 0xff &&
        data[offset] === 11 &&
        data.toString('ascii', offset + 1, offset + 12) === 'XMP DataXMP'
      if (!skipSubBlocks()) return data
      if (label === 0xfe || xmp) {
        chunks.push(data.subarray(keptFrom, start))
        keptFrom = offset
        removed = true
      }
    } else if (block === 0x2c) {
      if (offset + 9 > data.length) return data
      const flags = data[offset + 8]
      offset += 9
      if (flags & 0x80) offset += 3 * (1 << ((flags & 7) + 1))
      if (offset >= data.length) return data
      offset++
      if (!skipSubBlocks()) return data
    } else if (block !== 0) {
      // 结构无法确认时保留原文件，不冒险改动非标准 GIF。
      return data
    }
  }
  return data
}
