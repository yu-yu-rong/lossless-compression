import { app, BrowserWindow, dialog, ipcMain, nativeTheme, net, protocol, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import sharp from 'sharp'
import { jpegtranBinary } from './binaries'
import { compressFile } from './compress'
import * as store from './store'
import type {
  CompressSettings,
  ExportReport,
  ImageFormat,
  ImageItem,
  ImportReport
} from '../shared/types'
import { sameSettings } from '../shared/types'

// 应用已改名「图鸭」，但内部名沿用 LosslessCompress，
// 保证 userData 数据目录不变，升级后既有项目不丢失
app.setName('LosslessCompress')

const SUPPORTED_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const MAX_JOBS = 2

let mainWindow: BrowserWindow | null = null

function extOf(format: ImageFormat): string {
  return format === 'jpeg' ? '.jpg' : format === 'webp' ? '.webp' : '.png'
}

function overlayColors(): { color: string; symbolColor: string } {
  return nativeTheme.shouldUseDarkColors
    ? { color: '#1c1c1e', symbolColor: '#f5f5f7' }
    : { color: '#ffffff', symbolColor: '#1d1d1f' }
}

function createWindow(): void {
  const isMac = process.platform === 'darwin'
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 980,
    minHeight: 620,
    title: '图鸭',
    // macOS 用内嵌红绿灯；Windows 11 用原生标题栏按钮覆盖层
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac ? {} : { titleBarOverlay: { ...overlayColors(), height: 52 } }),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#f5f5f7',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: true
    }
  })
  if (!isMac) {
    nativeTheme.on('updated', () => {
      mainWindow?.setTitleBarOverlay(overlayColors())
    })
  }
  mainWindow.on('ready-to-show', () => mainWindow?.show())
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
}

// ---------- 压缩队列 ----------

const queue: { projectId: string; imageId: string }[] = []
let running = 0

function enqueue(projectId: string, imageId: string): void {
  if (queue.some((j) => j.projectId === projectId && j.imageId === imageId)) return
  const item = store.findImage(projectId, imageId)
  if (!item || item.status === 'compressing') return
  queue.push({ projectId, imageId })
  pump()
}

function pump(): void {
  while (running < MAX_JOBS && queue.length > 0) {
    const job = queue.shift()!
    const item = store.findImage(job.projectId, job.imageId)
    if (!item || item.status === 'compressing') continue
    running++
    store.updateImage(job.projectId, job.imageId, { status: 'compressing', error: undefined })
    runJob(job.projectId, job.imageId).finally(() => {
      running--
      pump()
    })
  }
}

async function runJob(projectId: string, imageId: string): Promise<void> {
  const item = store.findImage(projectId, imageId)
  if (!item) return
  const settings = store.projectSettings(projectId)
  const outAbs = path.join(store.subDir(projectId, 'results'), imageId + extOf(item.format))
  try {
    const outcome = await compressFile(
      store.resolveRel(item.originalPath),
      item.format,
      outAbs,
      jpegtranBinary(),
      settings
    )
    // 压缩期间图片可能已被移除，避免留下孤儿结果文件
    if (!store.findImage(projectId, imageId)) {
      await fsp.unlink(outAbs).catch(() => {})
      return
    }
    if (outcome.status === 'done') {
      store.updateImage(projectId, imageId, {
        status: 'done',
        error: undefined,
        compressedWith: settings,
        result: {
          path: store.relOf(outAbs),
          size: outcome.size!,
          savedPercent: outcome.savedPercent!,
          durationMs: outcome.durationMs,
          updatedAt: Date.now()
        }
      })
    } else {
      store.updateImage(projectId, imageId, {
        status: 'optimal',
        error: undefined,
        compressedWith: settings,
        result: undefined
      })
    }
  } catch (err) {
    store.updateImage(projectId, imageId, {
      status: 'error',
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

// ---------- 导入 ----------

async function importPaths(projectId: string, paths: string[]): Promise<ImportReport> {
  if (!store.findProject(projectId)) throw new Error('项目不存在')
  const added: ImageItem[] = []
  const rejected: { path: string; reason: string }[] = []

  for (const src of paths) {
    try {
      const stat = await fsp.stat(src)
      if (!stat.isFile()) {
        rejected.push({ path: src, reason: '不是文件' })
        continue
      }
      if (!SUPPORTED_EXT.has(path.extname(src).toLowerCase())) {
        rejected.push({ path: src, reason: '不支持的格式（仅 PNG / JPEG / WebP）' })
        continue
      }
      const meta = await sharp(src).metadata()
      if (meta.format !== 'png' && meta.format !== 'jpeg' && meta.format !== 'webp') {
        rejected.push({ path: src, reason: '无法识别的图片内容' })
        continue
      }
      const format: ImageFormat = meta.format
      const id = randomUUID()
      const originalAbs = path.join(store.subDir(projectId, 'originals'), id + extOf(format))
      const thumbAbs = path.join(store.subDir(projectId, 'thumbs'), id + '.webp')
      await fsp.copyFile(src, originalAbs)
      await sharp(src)
        .rotate()
        .resize(400, 400, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toFile(thumbAbs)

      const item: ImageItem = {
        id,
        name: path.basename(src),
        format,
        width: meta.width ?? 0,
        height: meta.height ?? 0,
        originalSize: stat.size,
        originalPath: store.relOf(originalAbs),
        thumbPath: store.relOf(thumbAbs),
        status: 'pending'
      }
      store.addImage(projectId, item)
      added.push(item)
    } catch (err) {
      rejected.push({ path: src, reason: err instanceof Error ? err.message : String(err) })
    }
  }
  return { added, rejected }
}

// ---------- 导出 ----------

async function uniqueDest(dir: string, name: string): Promise<string> {
  const ext = path.extname(name)
  const base = path.basename(name, ext)
  let candidate = path.join(dir, name)
  let n = 1
  for (;;) {
    try {
      await fsp.access(candidate)
      candidate = path.join(dir, `${base} (${n++})${ext}`)
    } catch {
      return candidate
    }
  }
}

async function exportImage(projectId: string, imageId: string): Promise<ExportReport> {
  const item = store.findImage(projectId, imageId)
  if (!item) return { ok: false, error: '图片不存在' }
  const rel = item.result?.path ?? item.originalPath
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow!, {
    defaultPath: path.join(app.getPath('downloads'), item.name),
    filters: [{ name: '图片', extensions: [extOf(item.format).slice(1)] }]
  })
  if (canceled || !filePath) return { ok: false, canceled: true }
  try {
    await fsp.copyFile(store.resolveRel(rel), filePath)
    return { ok: true, path: filePath }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function exportAll(projectId: string): Promise<ExportReport> {
  const project = store.findProject(projectId)
  if (!project) return { ok: false, error: '项目不存在' }
  const exportable = project.images.filter((i) => i.status === 'done' || i.status === 'optimal')
  if (exportable.length === 0) return { ok: false, error: '没有可导出的结果' }
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
    title: '选择导出目录',
    defaultPath: app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory']
  })
  if (canceled || filePaths.length === 0) return { ok: false, canceled: true }
  const dir = filePaths[0]
  let count = 0
  for (const item of exportable) {
    const rel = item.result?.path ?? item.originalPath
    const dest = await uniqueDest(dir, item.name)
    await fsp.copyFile(store.resolveRel(rel), dest)
    count++
  }
  return { ok: true, count, dir }
}

// ---------- IPC ----------

function registerIpc(): void {
  ipcMain.handle('state:get', () => store.getProjects())
  ipcMain.handle('project:create', (_e, name: string) => store.createProject(name))
  ipcMain.handle('project:rename', (_e, id: string, name: string) => store.renameProject(id, name))
  ipcMain.handle('project:delete', (_e, id: string) => store.deleteProject(id))
  ipcMain.handle('images:pick', async (_e, projectId: string) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: '选择图片',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
    })
    if (canceled || filePaths.length === 0) return { added: [], rejected: [] } as ImportReport
    return importPaths(projectId, filePaths)
  })
  ipcMain.handle('images:import', (_e, projectId: string, paths: string[]) =>
    importPaths(projectId, paths)
  )
  ipcMain.handle('image:remove', (_e, projectId: string, imageId: string) =>
    store.removeImage(projectId, imageId)
  )
  ipcMain.handle('images:remove-batch', (_e, projectId: string, imageIds: string[]) =>
    store.removeImages(projectId, imageIds)
  )
  ipcMain.handle('image:compress', (_e, projectId: string, imageId: string) => {
    enqueue(projectId, imageId)
  })
  ipcMain.handle('project:set-settings', (_e, projectId: string, settings: CompressSettings) =>
    store.updateSettings(projectId, settings)
  )
  ipcMain.handle('project:compress-all', (_e, projectId: string) => {
    const project = store.findProject(projectId)
    if (!project) return
    const settings = store.projectSettings(projectId)
    for (const item of project.images) {
      // 待压缩/失败的之外，设置变更后已压缩/已最优的也按新设置重压
      const stale =
        (item.status === 'done' || item.status === 'optimal') &&
        !sameSettings(item.compressedWith, settings)
      if (item.status === 'pending' || item.status === 'error' || stale) {
        enqueue(projectId, item.id)
      }
    }
  })
  ipcMain.handle('image:export', (_e, projectId: string, imageId: string) =>
    exportImage(projectId, imageId)
  )
  ipcMain.handle('project:export-all', (_e, projectId: string) => exportAll(projectId))
  ipcMain.handle('shell:reveal', (_e, rel: string) => {
    shell.showItemInFolder(store.resolveRel(rel))
  })
}

// ---------- 应用生命周期 ----------

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'appimg',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }
])

app.whenReady().then(() => {
  store.loadStore()

  // 只允许访问 store 目录内的文件
  protocol.handle('appimg', (request) => {
    const url = new URL(request.url)
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '')
    let abs: string
    try {
      abs = store.resolveRel(rel)
    } catch {
      return new Response('forbidden', { status: 403 })
    }
    return net.fetch(pathToFileURL(abs).toString())
  })

  registerIpc()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
