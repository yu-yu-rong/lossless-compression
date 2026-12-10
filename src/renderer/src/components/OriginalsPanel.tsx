import { useEffect, useState } from 'react'
import type { DragEvent } from 'react'
import {
  Button,
  Card,
  Checkbox,
  Empty,
  Segmented,
  Slider,
  Spin,
  Tag,
  Tooltip,
  Typography,
  Upload
} from 'antd'
import {
  CheckOutlined,
  CloseOutlined,
  DeleteOutlined,
  InboxOutlined,
  ThunderboltOutlined,
  UploadOutlined
} from '@ant-design/icons'
import type { CompressMode, CompressSettings, ImageItem, Project } from '@shared/types'
import { sameSettings } from '@shared/types'
import type { ThumbSize } from '../utils'
import { formatBytes, formatLabel, imgUrl } from '../utils'
import ThumbSizePicker from './ThumbSizePicker'

interface Props {
  project: Project | null
  settings: CompressSettings
  onSettingsChange(settings: CompressSettings): void
  onPick(): void
  onDropPaths(paths: string[]): void
  onCompressAll(): void
  onCompressOne(imageId: string): void
  onRemove(imageId: string): void
  onRemoveMany(imageIds: string[]): void
  onClear(): void
  thumbSize: ThumbSize
  onThumbSizeChange(size: ThumbSize): void
  onPreview(src: string, title: string, meta: string): void
}

const QUALITY_PRESETS = [
  { label: '高质量', quality: 90 },
  { label: '均衡', quality: 75 },
  { label: '高压缩', quality: 55 },
  { label: '极限', quality: 35 }
]

/** 结果是否按旧设置产出（设置变更后可重压） */
function isStale(item: ImageItem, settings: CompressSettings): boolean {
  return (
    (item.status === 'done' || item.status === 'optimal') &&
    !sameSettings(item.compressedWith, settings)
  )
}

function StatusRow({
  item,
  settings,
  onCompress
}: {
  item: ImageItem
  settings: CompressSettings
  onCompress(): void
}): React.JSX.Element {
  const stale = isStale(item, settings)
  const recompress = stale ? (
    <Button size="small" title="按当前压缩设置重新压缩" onClick={onCompress}>
      重压
    </Button>
  ) : null
  switch (item.status) {
    case 'pending':
      return (
        <Button size="small" icon={<ThunderboltOutlined />} onClick={onCompress}>
          压缩
        </Button>
      )
    case 'compressing':
      return (
        <span className="status compressing">
          <Spin size="small" />
          <Typography.Text type="secondary">压缩中…</Typography.Text>
        </span>
      )
    case 'done':
      return (
        <>
          <Tag color="success" bordered={false} icon={<CheckOutlined />}>
            已压缩 −{item.result!.savedPercent.toFixed(1)}%
          </Tag>
          {recompress}
        </>
      )
    case 'optimal':
      return (
        <>
          <Tag bordered={false}>已最优，无需压缩</Tag>
          {recompress}
        </>
      )
    case 'error':
      return (
        <>
          <Tooltip title={item.error}>
            <Tag color="error" bordered={false}>
              压缩失败
            </Tag>
          </Tooltip>
          <Button size="small" onClick={onCompress}>
            重试
          </Button>
        </>
      )
  }
}

export default function OriginalsPanel({
  project,
  settings,
  onSettingsChange,
  onPick,
  onDropPaths,
  onCompressAll,
  onCompressOne,
  onRemove,
  onRemoveMany,
  onClear,
  thumbSize,
  onThumbSizeChange,
  onPreview
}: Props): React.JSX.Element {
  const [dragOver, setDragOver] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const images = project?.images ?? []
  const pendingCount = images.filter(
    (i) => i.status === 'pending' || i.status === 'error' || isStale(i, settings)
  ).length
  const totalSize = images.reduce((s, i) => s + i.originalSize, 0)

  // 图片被删除或切换项目后，剔除已不存在的选中项
  useEffect(() => {
    setSelected((prev) => {
      const ids = new Set(images.map((i) => i.id))
      const next = new Set([...prev].filter((id) => ids.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [images])

  const allSelected = images.length > 0 && selected.size === images.length
  const someSelected = selected.size > 0 && !allSelected

  function toggleSelect(id: string, checked: boolean): void {
    setSelected((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function toggleSelectAll(checked: boolean): void {
    setSelected(checked ? new Set(images.map((i) => i.id)) : new Set())
  }

  function handleDragOver(e: DragEvent): void {
    if (!project || !e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    setDragOver(true)
  }

  function handleDragLeave(e: DragEvent): void {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
  }

  function handleDrop(e: DragEvent): void {
    e.preventDefault()
    setDragOver(false)
    if (!project) return
    const paths = Array.from(e.dataTransfer.files)
      .map((f) => window.api.getPathForFile(f))
      .filter(Boolean)
    if (paths.length > 0) onDropPaths(paths)
  }

  return (
    <section className="panel originals-panel">
      <header className="panel-header">
        <div className="panel-title">
          原图
          {project && <Tag bordered={false}>{images.length}</Tag>}
        </div>
        <div className="panel-actions">
          <Button icon={<UploadOutlined />} onClick={onPick} disabled={!project}>
            导入图片
          </Button>
          <Button
            type="primary"
            icon={<ThunderboltOutlined />}
            onClick={onCompressAll}
            disabled={pendingCount === 0}
          >
            全部压缩{pendingCount > 0 ? ` (${pendingCount})` : ''}
          </Button>
          <Tooltip title="一键清空全部图片">
            <Button
              type="text"
              danger
              icon={<DeleteOutlined />}
              onClick={onClear}
              disabled={images.length === 0}
            />
          </Tooltip>
        </div>
      </header>
      {selected.size > 0 && (
        <div className="selection-bar">
          <Checkbox
            checked={allSelected}
            indeterminate={someSelected}
            onChange={(e) => toggleSelectAll(e.target.checked)}
          >
            全选
          </Checkbox>
          <span className="selection-count">已选 {selected.size} 张</span>
          <Button
            size="small"
            danger
            icon={<DeleteOutlined />}
            onClick={() => onRemoveMany([...selected])}
          >
            删除选中
          </Button>
          <Button size="small" type="text" onClick={() => setSelected(new Set())}>
            取消选择
          </Button>
        </div>
      )}
      {project && (
        <div className="compress-settings">
          <div className="settings-row">
            <span className="settings-label">压缩模式</span>
            <Segmented
              value={settings.mode}
              options={[
                { label: '无损', value: 'lossless' },
                { label: '有损', value: 'lossy' }
              ]}
              onChange={(v) => onSettingsChange({ ...settings, mode: v as CompressMode })}
            />
            <span className="settings-hint">
              {settings.mode === 'lossless'
                ? '像素完全一致，体积优化有限'
                : '轻微画质损失，体积显著更小'}
            </span>
          </div>
          {settings.mode === 'lossy' && (
            <div className="settings-row">
              <span className="settings-label">质量</span>
              <Slider
                className="quality-slider"
                min={10}
                max={100}
                step={5}
                value={settings.quality}
                onChange={(v) => onSettingsChange({ ...settings, quality: v as number })}
              />
              <span className="quality-value">{settings.quality}</span>
              <div className="quality-presets">
                {QUALITY_PRESETS.map((p) => (
                  <span key={p.quality} title={`质量 ${p.quality}`}>
                    <Tag.CheckableTag
                      checked={settings.quality === p.quality}
                      onChange={() => onSettingsChange({ ...settings, quality: p.quality })}
                    >
                      {p.label} {p.quality}
                    </Tag.CheckableTag>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      <div
        className={`panel-body${dragOver && images.length > 0 ? ' drag-over' : ''}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {!project ? (
          <Empty
            style={{ marginTop: 80 }}
            description={
              <>
                <div className="empty-title">先在左侧新建一个项目</div>
                <div className="empty-sub">每个项目独立管理一批图片</div>
              </>
            }
          />
        ) : images.length === 0 ? (
          <div
            className="dropzone-wrap"
            onClick={onPick}
            onDrop={(e) => {
              // Dragger 自行处理文件；阻断冒泡避免 panel-body 重复导入
              e.stopPropagation()
              setDragOver(false)
            }}
          >
            <Upload.Dragger
              className="dropzone"
              openFileDialogOnClick={false}
              showUploadList={false}
              multiple
              accept=".png,.jpg,.jpeg,.webp,.gif,.avif"
              beforeUpload={(file, fileList) => {
                if (file === fileList[0]) {
                  const paths = fileList
                    .map((f) => window.api.getPathForFile(f))
                    .filter(Boolean)
                  if (paths.length > 0) onDropPaths(paths)
                }
                return false
              }}
            >
              <p className="ant-upload-drag-icon">
                <InboxOutlined />
              </p>
              <p className="dropzone-title">将图片拖到这里，或点击选择文件</p>
              <p className="dropzone-sub">支持 PNG / JPEG / WebP / GIF / AVIF · 可一次导入多张</p>
            </Upload.Dragger>
          </div>
        ) : (
          <div className={`grid grid-${thumbSize}`}>
            {images.map((item) => (
              <Card
                className="image-card"
                size="small"
                key={item.id}
                styles={{ body: { padding: '8px 10px 10px' } }}
                cover={
                  <div
                    className="card-thumb checkerboard"
                    onClick={() =>
                      onPreview(
                        imgUrl(item.originalPath),
                        item.name,
                        `${item.width}×${item.height} · ${formatBytes(item.originalSize)}`
                      )
                    }
                  >
                    <img src={imgUrl(item.thumbPath)} alt={item.name} loading="lazy" />
                    <Checkbox
                      className="card-select"
                      checked={selected.has(item.id)}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => toggleSelect(item.id, e.target.checked)}
                    />
                    <Tag className="format-badge" bordered={false}>
                      {formatLabel(item.format)}
                    </Tag>
                    <Button
                      className="card-remove"
                      type="text"
                      size="small"
                      title="移除"
                      icon={<CloseOutlined />}
                      onClick={(e) => {
                        e.stopPropagation()
                        onRemove(item.id)
                      }}
                    />
                  </div>
                }
              >
                <div className="card-name" title={item.name}>
                  {item.name}
                </div>
                <div className="card-meta">
                  {item.width}×{item.height} · {formatBytes(item.originalSize)}
                </div>
                <div className="card-status">
                  <StatusRow
                    item={item}
                    settings={settings}
                    onCompress={() => onCompressOne(item.id)}
                  />
                </div>
              </Card>
            ))}
          </div>
        )}
      </div>
      {project && images.length > 0 && (
        <footer className="panel-footer">
          <span>
            {images.length} 张图片 · 共 {formatBytes(totalSize)}
          </span>
          <ThumbSizePicker value={thumbSize} onChange={onThumbSizeChange} />
        </footer>
      )}
    </section>
  )
}