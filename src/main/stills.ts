import sharp from 'sharp'

/**
 * 动图 GIF 的首帧静态图（WebP，满尺寸无损），供结果卡片、大图预览与对比视图使用：
 * 压缩后的 GIF 不在界面里自动播放，静态比对也不会被动画干扰。
 * sharp 默认只读第一帧，动图不会整段解码。
 */
export async function writeGifStill(src: string, dest: string): Promise<void> {
  await sharp(src).webp({ lossless: true, effort: 4 }).toFile(dest)
}
