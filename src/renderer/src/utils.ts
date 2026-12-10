import type { ImageFormat } from '@shared/types'

/** 缩略图预览尺寸档位，渲染进程本地偏好（localStorage） */
export type ThumbSize = 'small' | 'medium' | 'large'

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

/** store 相对路径 → 自定义协议 URL；v 为结果版本号，重压覆盖同一路径后靠它让图片重新加载 */
export function imgUrl(rel: string, v?: number): string {
  const base = `appimg://local/${rel.split('/').map(encodeURIComponent).join('/')}`
  return v == null ? base : `${base}?v=${v}`
}

const FORMAT_LABELS: Record<ImageFormat, string> = {
  png: 'PNG',
  jpeg: 'JPEG',
  webp: 'WebP',
  gif: 'GIF',
  avif: 'AVIF'
}

export function formatLabel(format: ImageFormat): string {
  return FORMAT_LABELS[format]
}
