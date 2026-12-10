import { app, BrowserWindow, dialog, ipcMain, nativeTheme, net, protocol, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import sharp from 'sharp'
import { jpegtranBinary } from './binaries'
import { compressFile } from './compress'
import { writeGifStill } from './stills'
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

const SUPPORTED_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'])
const MAX_JOBS = 2

const EXT: Record<ImageFormat, string> = {
  png: '.png',
  jpeg: '.jpg',
  webp: '.webp',
  gif: '.gif',
  avif: '.avif'
}

let mainWindow: BrowserWindow | null = null

function extOf(format: ImageFormat): string {
  return EXT[format]
}

/** sharp 把 AVIF 报成 heif + av1；HEIC（hevc）不在支持范围内 */
function detectFormat(meta: sharp.Metadata): ImageFormat | null {
  if (meta.format === 'heif') return meta.compression === 'av1' ? 'avif' : null
  if (
    meta.format === 'png' ||
    meta.format === 'jpeg' ||
    meta.format === 'webp' ||
    meta.format === 'gif'
  ) {
    return meta.format
  }
  return null
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/**
 * APNG 在首个 IDAT 之前带 acTL 块。libvips 读不出它的多帧，
 * 压缩时会被悄悄压成单帧，所以导入阶段直接拦截。
 */
async function isApng(file: string): Promise<boolean> {
  const handle = await fsp.open(file, 'r')
  try {
    const signature = Buffer.alloc(8)
    await handle.read(signature, 0, 8, 0)
    if (!signature.equals(PNG_SIGNATURE)) return false
    const header = Buffer.alloc(8)
    let offset = 8
    for (;;) {
      const { bytesRead } = await handle.read(header, 0, 8, offset)
      if (bytesRead < 8) return false
      const type = header.toString('latin1', 4, 8)
      if (type === 'acTL') return true
      if (type === 'IDAT' || type === 'IEND') return false
      offset += 12 + header.readUInt32BE(0)
    }
  } finally {
    await handle.close()
  }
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
      let previewPath: string | undefined
      if (item.format === 'gif') {
        // 压缩后的 GIF 不在界面里自动播放，结果卡片与对比视图统一用首帧静态图
        const previewAbs = path.join(store.subDir(projectId, 'thumbs'), imageId + '-result.webp')
        try {
          await writeGifStill(outAbs, previewAbs)
          previewPath = store.relOf(previewAbs)
        } catch {
          // 首帧生成失败不影响压缩结果，界面退回原 GIF
        }
      }
      store.updateImage(projectId, imageId, {
        status: 'done',
        error: undefined,
        compressedWith: settings,
        result: {
          path: store.relOf(outAbs),
          size: outcome.size!,
          savedPercent: outcome.savedPercent!,
          durationMs: outcome.durationMs,
          updatedAt: Date.now(),
          previewPath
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
        rejected.push({ path: src, reason: '不支持的格式（仅 PNG / JPEG / WebP / GIF / AVIF）' })
        continue
      }
      const meta = await sharp(src).metadata()
      if (meta.format === 'heif' && meta.compression !== 'av1') {
        rejected.push({ path: src, reason: '暂不支持 HEIC，请先转成 AVIF 或 JPEG' })
        continue
      }
      const format = detectFormat(meta)
      if (!format) {
        rejected.push({ path: src, reason: '无法识别的图片内容' })
        continue
      }
      if (format === 'png' && (await isApng(src))) {
        rejected.push({ path: src, reason: '暂不支持动图 PNG（APNG）' })
        continue
      }
      // 预编译的 sharp 只能写 8 位 AVIF，10/12 位输入无法无损重编码
      if (format === 'avif' && meta.depth !== 'uchar') {
        rejected.push({ path: src, reason: '暂不支持 10/12 位 AVIF' })
        continue
      }
      const id = randomUUID()
      const originalAbs = path.join(store.subDir(projectId, 'originals'), id + extOf(format))
      const thumbAbs = path.join(store.subDir(projectId, 'thumbs'), id + '.webp')
      await fsp.copyFile(src, originalAbs)
      await sharp(src)
        .rotate()
        .resize(400, 400, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toFile(thumbAbs)
      let stillPath: string | undefined
      if (format === 'gif' && (meta.pages ?? 1) > 1) {
        try {
          const stillAbs = path.join(store.subDir(projectId, 'thumbs'), id + '-still.webp')
          await writeGifStill(src, stillAbs)
          stillPath = store.relOf(stillAbs)
        } catch {
          // 首帧生成失败退回原 GIF，不影响导入
        }
      }

      const item: ImageItem = {
        id,
        name: path.basename(src),
        format,
        width: meta.width ?? 0,
        height: meta.height ?? 0,
        originalSize: stat.size,
        originalPath: store.relOf(originalAbs),
        thumbPath: store.relOf(thumbAbs),
        stillPath,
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
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'] }]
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

/**
 * 旧数据里的 GIF 没有静态首帧，结果卡片会自己播起来：启动后在后台补生成，
 * 失败就退回原 GIF，不影响使用。
 */
async function backfillGifStills(): Promise<void> {
  for (const project of store.getProjects()) {
    for (const { id } of project.images) {
      const item = store.findImage(project.id, id)
      if (!item || item.format !== 'gif' || item.status === 'compressing') continue

      const srcAbs = store.resolveRel(item.originalPath)
      if (!item.stillPath) {
        try {
          const meta = await sharp(srcAbs, { animated: true }).metadata()
          if ((meta.pages ?? 1) > 1) {
            const stillAbs = path.join(store.subDir(project.id, 'thumbs'), `${id}-still.webp`)
            await writeGifStill(srcAbs, stillAbs)
            store.updateImage(project.id, id, { stillPath: store.relOf(stillAbs) })
          }
        } catch {
          // 补帧失败保持原样
        }
      }

      // 补帧期间可能被重压覆盖，重新取当前结果
      const result = store.findImage(project.id, id)?.result
      if (!result || result.previewPath) continue
      try {
        const previewAbs = path.join(store.subDir(project.id, 'thumbs'), `${id}-result.webp`)
        await writeGifStill(store.resolveRel(result.path), previewAbs)
        store.setResultPreview(project.id, id, store.relOf(previewAbs))
      } catch {
        // 同上
      }
    }
  }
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
  void backfillGifStills()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
