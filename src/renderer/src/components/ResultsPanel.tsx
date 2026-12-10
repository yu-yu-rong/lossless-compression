import { Button, Card, Empty, Tag, Tooltip, Typography } from 'antd'
import {
  CheckOutlined,
  DownloadOutlined,
  FolderOutlined,
  SwapOutlined
} from '@ant-design/icons'
import type { ImageItem, Project } from '@shared/types'
import type { ThumbSize } from '../utils'
import { formatBytes, imgUrl } from '../utils'
import ThumbSizePicker from './ThumbSizePicker'

interface Props {
  project: Project | null
  onExportAll(): void
  onExportOne(imageId: string): void
  onReveal(rel: string): void
  thumbSize: ThumbSize
  onThumbSizeChange(size: ThumbSize): void
  onPreview(src: string, title: string, meta: string): void
  onCompare(item: ImageItem): void
}

export default function ResultsPanel({
  project,
  onExportAll,
  onExportOne,
  onReveal,
  thumbSize,
  onThumbSizeChange,
  onPreview,
  onCompare
}: Props): React.JSX.Element {
  const results = (project?.images ?? []).filter((i) => i.status === 'done' || i.status === 'optimal')
  const doneItems = results.filter((i) => i.status === 'done')
  const totalSaved = doneItems.reduce((s, i) => s + (i.originalSize - i.result!.size), 0)

  return (
    <section className="panel results-panel">
      <header className="panel-header">
        <div className="panel-title">
          压缩结果
          {results.length > 0 && <Tag bordered={false}>{results.length}</Tag>}
          {totalSaved > 0 && (
            <Tag color="success" bordered={false}>
              节省 {formatBytes(totalSaved)}
            </Tag>
          )}
        </div>
        <div className="panel-actions">
          <Button
            icon={<DownloadOutlined />}
            onClick={onExportAll}
            disabled={results.length === 0}
          >
            导出全部
          </Button>
        </div>
      </header>
      <div className="panel-body">
        {results.length === 0 ? (
          <Empty
            style={{ marginTop: 80 }}
            description={
              <>
                <div className="empty-title">压缩后的图片会出现在这里</div>
                <div className="empty-sub">在中间栏导入图片，点击「全部压缩」</div>
              </>
            }
          />
        ) : (
          <div className={`grid grid-${thumbSize}`}>
            {results.map((item) => {
              const done = item.status === 'done'
              const lossless = !item.compressedWith || item.compressedWith.mode === 'lossless'
              // GIF 一律用首帧静态图展示：结果与已最优都取静态帧，界面里不自动播放
              const previewRel = done
                ? item.result!.previewPath ?? item.result!.path
                : item.stillPath ?? item.originalPath
              const revealRel = done ? item.result!.path : item.originalPath
              const version = done ? item.result!.updatedAt : undefined
              const previewSrc = imgUrl(previewRel, version)
              const meta = done
                ? `${formatBytes(item.originalSize)} → ${formatBytes(item.result!.size)} · 耗时 ${item.result!.durationMs} ms${item.format === 'gif' ? ' · 显示首帧' : ''}`
                : `${formatBytes(item.originalSize)} · 已是最优`
              return (
                <Card
                  className="image-card"
                  size="small"
                  key={item.id}
                  styles={{ body: { padding: '8px 10px 10px' } }}
                  cover={
                    <div
                      className="card-thumb checkerboard"
                      onClick={() => onPreview(previewSrc, item.name, meta)}
                    >
                      <img
                        src={imgUrl(
                          done ? item.result!.previewPath ?? item.result!.path : item.thumbPath,
                          version
                        )}
                        alt={item.name}
                        loading="lazy"
                      />
                      {done ? (
                        <Tag className="save-badge" color="success" bordered={false}>
                          −{item.result!.savedPercent.toFixed(1)}%
                        </Tag>
                      ) : (
                        <Tag className="save-badge neutral" bordered={false}>
                          已最优
                        </Tag>
                      )}
                    </div>
                  }
                >
                  <div className="card-name" title={item.name}>
                    {item.name}
                  </div>
                  <div className="card-meta">
                    {done ? (
                      <>
                        {formatBytes(item.originalSize)} <span className="arrow">→</span>{' '}
                        <b>{formatBytes(item.result!.size)}</b>
                      </>
                    ) : (
                      formatBytes(item.originalSize)
                    )}
                  </div>
                  <div className="card-status">
                    <Tooltip
                      title={
                        lossless
                          ? '压缩前后已逐像素校验一致'
                          : `有损重编码 · 质量 ${item.compressedWith!.quality}`
                      }
                    >
                      <Tag
                        className="verified"
                        color={lossless ? 'success' : 'processing'}
                        bordered={false}
                        icon={<CheckOutlined />}
                      >
                        {lossless ? '无损' : `有损 Q${item.compressedWith!.quality}`}
                      </Tag>
                    </Tooltip>
                    {done && (
                      <Button
                        type="text"
                        size="small"
                        title="对比原图"
                        icon={<SwapOutlined />}
                        onClick={() => onCompare(item)}
                      />
                    )}
                    <Button
                      size="small"
                      icon={<DownloadOutlined />}
                      onClick={() => onExportOne(item.id)}
                    >
                      导出
                    </Button>
                    <Button
                      type="text"
                      size="small"
                      title="在访达中显示"
                      icon={<FolderOutlined />}
                      onClick={() => onReveal(revealRel)}
                    />
                  </div>
                </Card>
              )
            })}
          </div>
        )}
      </div>
      {results.length > 0 && (
        <footer className="panel-footer">
          <span>
            {doneItems.length} 张已压缩
            {results.length - doneItems.length > 0 &&
              ` · ${results.length - doneItems.length} 张已最优`}
          </span>
          <ThumbSizePicker value={thumbSize} onChange={onThumbSizeChange} />
        </footer>
      )}
    </section>
  )
}