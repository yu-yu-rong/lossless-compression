import type { ImageFormat } from '@shared/types'

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

/** store 相对路径 → 自定义协议 URL */
export function imgUrl(rel: string): string {
  return `appimg://local/${rel.split('/').map(encodeURIComponent).join('/')}`
}

export function formatLabel(format: ImageFormat): string {
  return format === 'jpeg' ? 'JPEG' : format === 'webp' ? 'WebP' : 'PNG'
}
