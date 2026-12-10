import sharp from 'sharp'

/**
 * 动图 GIF 的首帧静态图（WebP，满尺寸无损），供界面静态展示使用。
 * sharp 默认只读第一帧，动图不会整段解码。
 */
export async function writeGifStill(src: string, dest: string): Promise<void> {
  await sharp(src).webp({ lossless: true, effort: 4 }).toFile(dest)
}
