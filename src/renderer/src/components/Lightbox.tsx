import { useEffect } from 'react'
import type { SyntheticEvent } from 'react'
import { Button, Modal, Tooltip } from 'antd'
import {
  CloseOutlined,
  CompressOutlined,
  OneToOneOutlined,
  ZoomInOutlined,
  ZoomOutOutlined
} from '@ant-design/icons'
import { MAX_SCALE, PAN_STEP, ZOOM_STEP, useStageView } from '../hooks/useStageView'

interface Props {
  src: string
  title: string
  meta: string
  onClose(): void
}

export default function Lightbox({ src, title, meta, onClose }: Props): React.JSX.Element {
  const {
    stageRef,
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
  } = useStageView()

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
        <div
          ref={stageRef}
          className={`lightbox-stage${pannable ? ' pannable' : ''}${dragging ? ' dragging' : ''}`}
          {...pointerHandlers}
          onDoubleClick={handleDoubleClick}
        >
          <img
            src={src}
            alt={title}
            draggable={false}
            onLoad={handleLoad}
            style={
              natural
                ? {
                    width: natural.w * view.scale,
                    height: natural.h * view.scale,
                    transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px)`
                  }
                : { visibility: 'hidden' }
            }
          />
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
