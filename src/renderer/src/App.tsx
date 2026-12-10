import { useCallback, useEffect, useState } from 'react'
import { App as AntdApp, ConfigProvider, theme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import type { CompressSettings, ImageItem, ImportReport, Project } from '@shared/types'
import { DEFAULT_COMPRESS_SETTINGS } from '@shared/types'
import Sidebar from './components/Sidebar'
import OriginalsPanel from './components/OriginalsPanel'
import ResultsPanel from './components/ResultsPanel'
import Lightbox from './components/Lightbox'
import CompareModal from './components/CompareModal'
import type { ThumbSize } from './utils'
import { imgUrl } from './utils'

interface LightboxState {
  src: string
  title: string
  meta: string
}

interface CompareState {
  title: string
  originalSrc: string
  resultSrc: string
  originalSize: number
  resultSize: number
  savedPercent: number
  lossless: boolean
  /** GIF 对比展示的是首帧静态图，界面上说明一下，避免误以为没动是坏了 */
  gif: boolean
}

/** 跟随系统深浅色，与主进程 nativeTheme 行为保持一致 */
function useDarkMode(): boolean {
  const [dark, setDark] = useState(
    () => window.matchMedia('(prefers-color-scheme: dark)').matches
  )
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (e: MediaQueryListEvent): void => setDark(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return dark
}

function Workspace(): React.JSX.Element {
  const { message, modal } = AntdApp.useApp()
  const [projects, setProjects] = useState<Project[]>([])
  const [activeId, setActiveId] = useState<string | null>(() =>
    localStorage.getItem('activeProjectId')
  )
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [lightbox, setLightbox] = useState<LightboxState | null>(null)
  const [compare, setCompare] = useState<CompareState | null>(null)
  const [thumbSize, setThumbSize] = useState<ThumbSize>(() => {
    const saved = localStorage.getItem('thumbSize')
    return saved === 'small' || saved === 'large' ? saved : 'medium'
  })

  useEffect(() => {
    localStorage.setItem('thumbSize', thumbSize)
  }, [thumbSize])

  useEffect(() => {
    window.api.getState().then(setProjects)
    return window.api.onState(setProjects)
  }, [])

  const active = projects.find((p) => p.id === activeId) ?? projects[0] ?? null

  useEffect(() => {
    if (active && active.id !== activeId) setActiveId(active.id)
  }, [active, activeId])

  useEffect(() => {
    if (activeId) localStorage.setItem('activeProjectId', activeId)
  }, [activeId])

  const notify = useCallback(
    (msg: string, type: 'info' | 'success' | 'error' = 'info') => {
      message[type](msg, 3.5)
    },
    [message]
  )

  const reportImport = useCallback(
    (r: ImportReport) => {
      const parts: string[] = []
      if (r.added.length > 0) parts.push(`已导入 ${r.added.length} 张图片`)
      if (r.rejected.length > 0)
        parts.push(`${r.rejected.length} 个文件被跳过（${r.rejected[0].reason}）`)
      if (parts.length > 0) notify(parts.join('，'))
    },
    [notify]
  )

  const handleCreate = useCallback(async () => {
    const p = await window.api.createProject('新建项目')
    setActiveId(p.id)
    setRenamingId(p.id)
  }, [])

  const handleRename = useCallback(
    async (id: string, name: string) => {
      setRenamingId(null)
      await window.api.renameProject(id, name)
    },
    []
  )

  const handleDeleteProject = useCallback(
    (id: string) => {
      const p = projects.find((x) => x.id === id)
      modal.confirm({
        title: '删除项目',
        content: `删除项目「${p?.name ?? ''}」？项目内的图片副本将一并删除。`,
        okText: '删除',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: async () => {
          await window.api.deleteProject(id)
          if (activeId === id) setActiveId(null)
          notify('项目已删除', 'success')
        }
      })
    },
    [projects, activeId, notify, modal]
  )

  const handleRemoveMany = useCallback(
    (imageIds: string[]) => {
      if (!active || imageIds.length === 0) return
      modal.confirm({
        title: '删除选中图片',
        content: `删除选中的 ${imageIds.length} 张图片？原图与压缩结果将一并删除。`,
        okText: '删除',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: async () => {
          await window.api.removeImages(active.id, imageIds)
          notify(`已删除 ${imageIds.length} 张图片`, 'success')
        }
      })
    },
    [active, modal, notify]
  )

  const handleClearImages = useCallback(() => {
    if (!active || active.images.length === 0) return
    const count = active.images.length
    modal.confirm({
      title: '清空图片',
      content: `清空「${active.name}」中的全部 ${count} 张图片？原图与压缩结果将一并删除。`,
      okText: '清空',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await window.api.removeImages(
          active.id,
          active.images.map((i) => i.id)
        )
        notify('已清空全部图片', 'success')
      }
    })
  }, [active, modal, notify])

  const handlePick = useCallback(async () => {
    if (!active) return
    reportImport(await window.api.pickImages(active.id))
  }, [active, reportImport])

  const handleDropPaths = useCallback(
    async (paths: string[]) => {
      if (!active) return
      reportImport(await window.api.importPaths(active.id, paths))
    },
    [active, reportImport]
  )

  const handleSettingsChange = useCallback(
    (settings: CompressSettings) => {
      if (active) void window.api.setProjectSettings(active.id, settings)
    },
    [active]
  )

  const handleExportOne = useCallback(
    async (imageId: string) => {
      if (!active) return
      const r = await window.api.exportImage(active.id, imageId)
      if (r.ok) notify('已导出', 'success')
      else if (r.error) notify(`导出失败：${r.error}`, 'error')
    },
    [active, notify]
  )

  const handleExportAll = useCallback(async () => {
    if (!active) return
    const r = await window.api.exportAll(active.id)
    if (r.ok) notify(`已导出 ${r.count} 张图片到 ${r.dir}`, 'success')
    else if (!r.canceled && r.error) notify(r.error, 'error')
  }, [active, notify])

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent): void {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        void handlePick()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handlePick])

  const openPreview = useCallback((src: string, title: string, meta: string) => {
    setLightbox({ src, title, meta })
  }, [])

  const openCompare = useCallback((item: ImageItem) => {
    if (!item.result) return
    setCompare({
      title: item.name,
      // GIF 用首帧静态图对比，两侧都不自动播放
      originalSrc: imgUrl(item.stillPath ?? item.originalPath),
      resultSrc: imgUrl(item.result.previewPath ?? item.result.path, item.result.updatedAt),
      originalSize: item.originalSize,
      resultSize: item.result.size,
      savedPercent: item.result.savedPercent,
      lossless: !item.compressedWith || item.compressedWith.mode === 'lossless',
      gif: item.format === 'gif'
    })
  }, [])

  return (
    <div className={`app ${window.api.platform === 'win32' ? 'win' : 'mac'}`}>
      <Sidebar
        projects={projects}
        activeId={active?.id ?? null}
        renamingId={renamingId}
        onSelect={setActiveId}
        onCreate={handleCreate}
        onStartRename={setRenamingId}
        onRename={handleRename}
        onCancelRename={() => setRenamingId(null)}
        onDelete={handleDeleteProject}
      />
      <OriginalsPanel
        project={active}
        settings={active?.settings ?? DEFAULT_COMPRESS_SETTINGS}
        onSettingsChange={handleSettingsChange}
        onPick={handlePick}
        onDropPaths={handleDropPaths}
        onCompressAll={() => active && window.api.compressAll(active.id)}
        onCompressOne={(imageId) => active && window.api.compressImage(active.id, imageId)}
        onRemove={(imageId) => active && window.api.removeImage(active.id, imageId)}
        onRemoveMany={handleRemoveMany}
        onClear={handleClearImages}
        thumbSize={thumbSize}
        onThumbSizeChange={setThumbSize}
        onPreview={openPreview}
      />
      <ResultsPanel
        project={active}
        onExportAll={handleExportAll}
        onExportOne={handleExportOne}
        onReveal={(rel) => window.api.reveal(rel)}
        thumbSize={thumbSize}
        onThumbSizeChange={setThumbSize}
        onPreview={openPreview}
        onCompare={openCompare}
      />
      {lightbox && <Lightbox {...lightbox} onClose={() => setLightbox(null)} />}
      {compare && <CompareModal {...compare} onClose={() => setCompare(null)} />}
    </div>
  )
}

export default function App(): React.JSX.Element {
  const dark = useDarkMode()
  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: {
          colorPrimary: '#0a84ff',
          fontSize: 13,
          borderRadius: 8
        },
        components: {
          Menu: {
            itemHeight: 34,
            itemMarginInline: 6,
            itemMarginBlock: 2,
            itemBorderRadius: 8,
            iconSize: 14,
            fontSize: 13
          }
        }
      }}
    >
      <AntdApp>
        <Workspace />
      </AntdApp>
    </ConfigProvider>
  )
}