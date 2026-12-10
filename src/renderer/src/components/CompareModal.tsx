import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, SyntheticEvent } from 'react'
import { Button, Modal, Tooltip } from 'antd'
import {
  CloseOutlined,
  CompressOutlined,
  OneToOneOutlined,
  ZoomInOutlined,
  ZoomOutOutlined
} from '@ant-design/icons'
import type { Size } from '../hooks/useStageView'
import {
  MAX_SCALE,
  PAN_STEP,
  ZOOM_STEP,
  useViewState,
  wheelFactor
} from '../hooks/useStageView'
import { formatBytes } from '../utils'

interface Props {
  title: string
  originalSrc: string
  resultSrc: string
  originalSize: number
  resultSize: number
  savedPercent: number
  /** 无损结果压缩前后像素一致，对比只是确认；文案上区分 */
  lossless: boolean
  /** 两侧都显示 GIF 首帧静态图，不自动播放 */
  gif: boolean
  onClose(): void
}

/**
 * 原图 / 压缩结果分屏对比：左右两个画框共用同一套缩放与平移，
 * 任意一侧滚轮缩放、拖拽平移，两侧始终显示同一处画面。
 */
export default function CompareModal({
  title,
  originalSrc,
  resultSrc,
  originalSize,
  resultSize,
  savedPercent,
  lossless,
  gif,
  onClose
}: Props): React.JSX.Element {
  const stageRef = useRef<HTMLDivElement>(null)
  const leftRef = useRef<HTMLDivElement>(null)
  const rightRef = useRef<HTMLDivElement>(null)
  /** 单侧画框尺寸；两侧等宽，量左侧即可 */
  const [pane, setPane] = useState<Size>({ w: 0, h: 0 })
  const {
    natural,
    view,
    fit,
    minScale,
    pannable,
    dragging,
    setNatural,
    zoomTo,
    zoomBy,
    panBy,
    pointerHandlers
  } = useViewState(pane)

  useEffect(() => {
    const el = leftRef.current
    if (!el) return
    const update = (): void => setPane({ w: el.clientWidth, h: el.clientHeight })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 滚轮缩放以指针所在画框的中心为锚点，两侧同步
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const rect =
        [leftRef.current, rightRef.current].find((p) => {
          if (!p) return false
          const r = p.getBoundingClientRect()
          return e.clientX >= r.left && e.clientX <= r.right
        })?.getBoundingClientRect() ?? stage.getBoundingClientRect()
      zoomBy(
        wheelFactor(e, stage),
        e.clientX - rect.left - rect.width / 2,
        e.clientY - rect.top - rect.height / 2
      )
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [zoomBy])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      switch (e.key) {
        case '+':
        case '=':
          zoomBy(ZOOM_STEP)
          break
        case '-':
        case '_':
          zoomBy(1 / ZOOM_STEP)
          break
        case '0':
          zoomTo(fit)
          break
        case '1':
          zoomTo(1)
          break
        case 'ArrowLeft':
          panBy(PAN_STEP, 0)
          break
        case 'ArrowRight':
          panBy(-PAN_STEP, 0)
          break
        case 'ArrowUp':
          panBy(0, PAN_STEP)
          break
        case 'ArrowDown':
          panBy(0, -PAN_STEP)
          break
        default:
          return
      }
      e.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [zoomBy, zoomTo, panBy, fit])

  const handleLoad = (e: SyntheticEvent<HTMLImageElement>): void => {
    setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
  }

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect()
    const cx = e.clientX - rect.left - rect.width / 2
    const cy = e.clientY - rect.top - rect.height / 2
    // 已放大 → 回到适应窗口；未放大 → 实际大小（小图本来就是实际大小，则放大到 2 倍）
    const zoomed = view.scale > fit * 1.01
    zoomTo(zoomed ? fit : fit < 1 ? 1 : fit * 2, cx, cy)
  }

  const imgStyle: CSSProperties = natural
    ? {
        width: natural.w * view.scale,
        height: natural.h * view.scale,
        transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px)`
      }
    : { visibility: 'hidden' }
  const paneClass = `compare-pane${pannable ? ' pannable' : ''}${dragging ? ' dragging' : ''}`
  const meta = `${formatBytes(originalSize)} → ${formatBytes(resultSize)} · −${savedPercent.toFixed(1)}%${
    lossless ? ' · 无损' : ' · 有损'
  }${gif ? ' · GIF 显示首帧' : ''}`

  return (
    <Modal
      open
      centered
      footer={null}
      width="fit-content"
      className="lightbox-modal"
      onCancel={onClose}
      closeIcon={<CloseOutlined style={{ color: '#fff', fontSize: 16 }} />}
      styles={{
        content: { background: 'transparent', boxShadow: 'none', padding: 0 },
        body: { padding: 0 },
        mask: { background: 'rgba(0, 0, 0, 0.75)', backdropFilter: 'blur(6px)' }
      }}
    >
      <div className="lightbox-body">
        <div ref={stageRef} className="compare-stage">
          <div
            ref={leftRef}
            className={paneClass}
            {...pointerHandlers}
            onDoubleClick={handleDoubleClick}
          >
            <img
              src={originalSrc}
              alt={title}
              draggable={false}
              onLoad={handleLoad}
              style={imgStyle}
            />
            <span className="compare-tag">原图 · {formatBytes(originalSize)}</span>
          </div>
          <div
            ref={rightRef}
            className={paneClass}
            {...pointerHandlers}
            onDoubleClick={handleDoubleClick}
          >
            <img src={resultSrc} alt={title} draggable={false} style={imgStyle} />
            <span className="compare-tag">
              压缩后 · {formatBytes(resultSize)} · −{savedPercent.toFixed(1)}%
            </span>
          </div>
        </div>
        <div className="lightbox-toolbar">
          <Tooltip title="缩小（-）">
            <Button
              size="small"
              type="text"
              icon={<ZoomOutOutlined />}
              disabled={view.scale <= minScale}
              onClick={() => zoomBy(1 / ZOOM_STEP)}
            />
          </Tooltip>
          <span className="lightbox-zoom">{Math.round(view.scale * 100)}%</span>
          <Tooltip title="放大（+）">
            <Button
              size="small"
              type="text"
              icon={<ZoomInOutlined />}
              disabled={view.scale >= MAX_SCALE}
              onClick={() => zoomBy(ZOOM_STEP)}
            />
          </Tooltip>
          <Tooltip title="适应窗口（0）">
            <Button
              size="small"
              type="text"
              icon={<CompressOutlined />}
              onClick={() => zoomTo(fit)}
            />
          </Tooltip>
          <Tooltip title="实际大小（1）">
            <Button
              size="small"
              type="text"
              icon={<OneToOneOutlined />}
              onClick={() => zoomTo(1)}
            />
          </Tooltip>
        </div>
        <div className="lightbox-caption">
          <b>{title}</b>
          <span>{meta}</span>
        </div>
      </div>
    </Modal>
  )
}
