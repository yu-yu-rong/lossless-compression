import { app, BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { CompressSettings, ImageItem, Project } from '../shared/types'
import { DEFAULT_COMPRESS_SETTINGS } from '../shared/types'

let projects: Project[] = []
let rootDir = ''
let loaded = false

export function storeRoot(): string {
  return rootDir
}

export function projectDir(id: string): string {
  return path.join(rootDir, 'projects', id)
}

export function subDir(projectId: string, kind: 'originals' | 'results' | 'thumbs'): string {
  return path.join(projectDir(projectId), kind)
}

/** 把 store 相对路径解析为绝对路径，并保证不会越出 store 根目录 */
export function resolveRel(rel: string): string {
  const abs = path.normalize(path.join(rootDir, rel))
  if (abs !== rootDir && !abs.startsWith(rootDir + path.sep)) {
    throw new Error('非法路径')
  }
  return abs
}

export function relOf(abs: string): string {
  // 统一正斜杠，保证 Windows 上渲染进程的 appimg:// URL 一致
  return path.relative(rootDir, abs).split(path.sep).join('/')
}

export function loadStore(): void {
  if (loaded) return
  rootDir = path.join(app.getPath('userData'), 'store')
  fs.mkdirSync(path.join(rootDir, 'projects'), { recursive: true })
  const file = path.join(rootDir, 'projects.json')
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
    projects = Array.isArray(parsed) ? parsed : []
  } catch {
    projects = []
  }
  // 旧版本数据没有压缩设置，按默认无损补齐
  for (const p of projects) {
    if (!p.settings) p.settings = { ...DEFAULT_COMPRESS_SETTINGS }
  }
  loaded = true
}

function persist(): void {
  const file = path.join(rootDir, 'projects.json')
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(projects, null, 2))
  fs.renameSync(tmp, file)
}

export function broadcast(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('state', projects)
  }
}

export function commit(): void {
  persist()
  broadcast()
}

export function getProjects(): Project[] {
  return projects
}

export function findProject(id: string): Project | undefined {
  return projects.find((p) => p.id === id)
}

export function findImage(projectId: string, imageId: string): ImageItem | undefined {
  return findProject(projectId)?.images.find((i) => i.id === imageId)
}

export function createProject(name: string): Project {
  const project: Project = {
    id: randomUUID(),
    name: name.trim() || '未命名项目',
    createdAt: Date.now(),
    settings: { ...DEFAULT_COMPRESS_SETTINGS },
    images: []
  }
  projects.unshift(project)
  for (const kind of ['originals', 'results', 'thumbs'] as const) {
    fs.mkdirSync(subDir(project.id, kind), { recursive: true })
  }
  commit()
  return project
}

export function renameProject(id: string, name: string): void {
  const project = findProject(id)
  if (!project) return
  project.name = name.trim() || project.name
  commit()
}

export function projectSettings(id: string): CompressSettings {
  return findProject(id)?.settings ?? { ...DEFAULT_COMPRESS_SETTINGS }
}

export function updateSettings(id: string, settings: CompressSettings): void {
  const project = findProject(id)
  if (!project) return
  project.settings = {
    mode: settings.mode === 'lossy' ? 'lossy' : 'lossless',
    quality: Math.min(100, Math.max(10, Math.round(settings.quality)))
  }
  commit()
}

export async function deleteProject(id: string): Promise<void> {
  projects = projects.filter((p) => p.id !== id)
  await fsp.rm(projectDir(id), { recursive: true, force: true })
  commit()
}

export function addImage(projectId: string, item: ImageItem): void {
  const project = findProject(projectId)
  if (!project) throw new Error('项目不存在')
  project.images.push(item)
  commit()
}

export async function removeImage(projectId: string, imageId: string): Promise<void> {
  await removeImages(projectId, [imageId])
}

export async function removeImages(projectId: string, imageIds: string[]): Promise<void> {
  const project = findProject(projectId)
  if (!project) return
  const ids = new Set(imageIds)
  const removed = project.images.filter((i) => ids.has(i.id))
  if (removed.length === 0) return
  project.images = project.images.filter((i) => !ids.has(i.id))
  const files = removed
    .flatMap((i) => [i.originalPath, i.thumbPath, i.stillPath, i.result?.path, i.result?.previewPath])
    .filter(Boolean) as string[]
  await Promise.all(files.map((rel) => fsp.unlink(resolveRel(rel)).catch(() => {})))
  commit()
}

export function updateImage(
  projectId: string,
  imageId: string,
  patch: Partial<ImageItem>
): void {
  const item = findImage(projectId, imageId)
  if (!item) return
  Object.assign(item, patch)
  commit()
}

/** 只补结果的静态首帧路径：后台补帧可能与重压并发，不能整体覆盖 result */
export function setResultPreview(
  projectId: string,
  imageId: string,
  previewPath: string
): void {
  const item = findImage(projectId, imageId)
  if (!item?.result) return
  item.result.previewPath = previewPath
  commit()
}
