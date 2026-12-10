import { useCallback, useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, SyntheticEvent } from 'react'
import { Button, Modal, Tooltip } from 'antd'
import {
  CloseOutlined,
  CompressOutlined,
  OneToOneOutlined,
  ZoomInOutlined,
  ZoomOutOutlined
} from '@ant-design/icons'

interface Props {
  src: string
  title: string
  meta: string
  onClose(): void
}

interface Size {
  w: number
  h: number
}

interface View {
  /** 相对图片原始像素的显示倍率，1 = 实际大小 */
  scale: number
  x: number
  y: number
}

const MIN_SCALE = 0.05
const MAX_SCALE = 8
const STEP = 1.25
const PAN_STEP = 80

const clampScale = (s: number, min: number): number => Math.min(MAX_SCALE, Math.max(min, s))

export default function Lightbox({ src, title, meta, onClose }: Props): React.JSX.Element {
  const stageRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ px: number; py: number; x: number; y: number } | null>(null)
  /** 用户未手动缩放时保持「适应窗口」，窗口尺寸变化自动重新适配 */
  const autoFitRef = useRef(true)
  const [natural, setNatural] = useState<Size | null>(null)
  const [stage, setStage] = useState<Size>({ w: 0, h: 0 })
  const [view, setView] = useState<View>({ scale: 1, x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)

  /** 适应窗口的倍率：整图恰好放进舞台，小图不放大 */
  const fit =
    natural && stage.w > 0 && stage.h > 0
      ? Math.min(stage.w / natural.w, stage.h / natural.h, 1)
      : 1
  const pannable =
    natural !== null && (natural.w * view.scale > stage.w || natural.h * view.scale > stage.h)
  /** 下限不高于适应窗口倍率，超大图也能缩回整图可见 */
  const minScale = Math.min(MIN_SCALE, fit)

  /** 平移量夹紧：图片不比舞台大的方向不允许拖出空白 */
  const clampOffset = useCallback(
    (x: number, y: number, scale: number): { x: number; y: number } => {
      if (!natural) return { x: 0, y: 0 }
      const maxX = Math.max(0, (natural.w * scale - stage.w) / 2)
      const maxY = Math.max(0, (natural.h * scale - stage.h) / 2)
      return {
        x: Math.min(maxX, Math.max(-maxX, x)),
        y: Math.min(maxY, Math.max(-maxY, y))
      }
    },
    [natural, stage]
  )

  /** 缩放到指定倍率；cx/cy 为相对舞台中心的坐标，保证该处像素缩放后不动 */
  const zoomTo = useCallback(
    (target: number, cx = 0, cy = 0): void => {
      autoFitRef.current = target === fit
      setView((prev) => {
        const scale = clampScale(target, minScale)
        const k = scale / prev.scale
        const { x, y } = clampOffset(cx - (cx - prev.x) * k, cy - (cy - prev.y) * k, scale)
        return { scale, x, y }
      })
    },
    [clampOffset, minScale, fit]
  )

  const zoomBy = useCallback(
    (factor: number, cx = 0, cy = 0): void => {
      autoFitRef.current = false
      setView((prev) => {
        const scale = clampScale(prev.scale * factor, minScale)
        const k = scale / prev.scale
        const { x, y } = clampOffset(cx - (cx - prev.x) * k, cy - (cy - prev.y) * k, scale)
        return { scale, x, y }
      })
    },
    [clampOffset, minScale]
  )

  const panBy = useCallback(
    (dx: number, dy: number): void => {
      setView((prev) => ({ ...prev, ...clampOffset(prev.x + dx, prev.y + dy, prev.scale) }))
    },
    [clampOffset]
  )

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const update = (): void => setStage({ w: el.clientWidth, h: el.clientHeight })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 图片与舞台尺寸就绪后按适应窗口展示；用户手动缩放后窗口再变化，只夹紧平移量，不打断当前倍率
  useEffect(() => {
    if (!natural || stage.w === 0 || stage.h === 0) return
    if (autoFitRef.current) {
      setView({ scale: fit, x: 0, y: 0 })
      return
    }
    setView((prev) => ({ ...prev, ...clampOffset(prev.x, prev.y, prev.scale) }))
  }, [natural, stage, fit, clampOffset])

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      let delta = e.deltaY
      if (e.deltaMode === 1) delta *= 16
      else if (e.deltaMode === 2) delta *= el.clientHeight
      // 触控板捏合（ctrlKey）步进小，鼠标滚轮/双指滑动步进大
      const factor = Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0015))
      const rect = el.getBoundingClientRect()
      zoomBy(factor, e.clientX - rect.left - rect.width / 2, e.clientY - rect.top - rect.height / 2)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomBy])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      switch (e.key) {
        case '+':
        case '=':
          zoomBy(STEP)
          break
        case '-':
        case '_':
          zoomBy(1 / STEP)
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

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || !pannable) return
    e.currentTarget.setPointerCapture(e.pointerId)
    dragRef.current = { px: e.clientX, py: e.clientY, x: view.x, y: view.y }
    setDragging(true)
  }

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current
    if (!d) return
    const x = d.x + (e.clientX - d.px)
    const y = d.y + (e.clientY - d.py)
    setView((prev) => ({ ...prev, ...clampOffset(x, y, prev.scale) }))
  }

  const handlePointerEnd = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!dragRef.current) return
    dragRef.current = null
    setDragging(false)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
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
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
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
              onClick={() => zoomBy(1 / STEP)}
            />
          </Tooltip>
          <span className="lightbox-zoom">{Math.round(view.scale * 100)}%</span>
          <Tooltip title="放大（+）">
            <Button
              size="small"
              type="text"
              icon={<ZoomInOutlined />}
              disabled={view.scale >= MAX_SCALE}
              onClick={() => zoomBy(STEP)}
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
