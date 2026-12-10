export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif' | 'avif'

export type ImageStatus = 'pending' | 'compressing' | 'done' | 'optimal' | 'error'

export type CompressMode = 'lossless' | 'lossy'

export interface CompressSettings {
  mode: CompressMode
  /** 有损质量 10-100，仅 lossy 模式生效 */
  quality: number
}

export const DEFAULT_COMPRESS_SETTINGS: CompressSettings = { mode: 'lossless', quality: 75 }

/** 判断两份压缩设置是否一致；缺省（旧数据）按默认无损处理 */
export function sameSettings(a: CompressSettings | undefined, b: CompressSettings): boolean {
  const x = a ?? DEFAULT_COMPRESS_SETTINGS
  return x.mode === b.mode && (b.mode === 'lossless' || x.quality === b.quality)
}

export interface CompressResult {
  /** 相对 store 根目录的路径 */
  path: string
  size: number
  savedPercent: number
  durationMs: number
  /** 产出时间戳；结果文件原地覆盖、路径不变，渲染进程用它破坏图片缓存（旧数据缺省） */
  updatedAt?: number
  /** 动图 GIF 的首帧静态图，界面里代替结果文件展示，避免自动播放（旧数据缺省） */
  previewPath?: string
}

export interface ImageItem {
  id: string
  name: string
  format: ImageFormat
  width: number
  height: number
  originalSize: number
  /** 以下路径均相对 store 根目录，渲染进程通过 appimg://local/<rel> 访问 */
  originalPath: string
  thumbPath: string
  /** 动图 GIF 的首帧静态图（满尺寸），结果栏与对比视图用它代替原动图，避免自动播放 */
  stillPath?: string
  status: ImageStatus
  result?: CompressResult
  /** 产出当前结果（或判定已最优）时使用的压缩设置 */
  compressedWith?: CompressSettings
  error?: string
}

export interface Project {
  id: string
  name: string
  createdAt: number
  /** 缺省按默认无损处理（兼容旧数据） */
  settings?: CompressSettings
  images: ImageItem[]
}

export interface ImportReport {
  added: ImageItem[]
  rejected: { path: string; reason: string }[]
}

export interface ExportReport {
  ok: boolean
  canceled?: boolean
  count?: number
  dir?: string
  path?: string
  error?: string
}
