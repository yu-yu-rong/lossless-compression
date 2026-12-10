import { useCallback, useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react'

export interface Size {
  w: number
  h: number
}

export interface View {
  /** 相对图片原始像素的显示倍率，1 = 实际大小 */
  scale: number
  x: number
  y: number
}

export const MIN_SCALE = 0.05
export const MAX_SCALE = 8
export const ZOOM_STEP = 1.25
export const PAN_STEP = 80

const clampScale = (s: number, min: number): number => Math.min(MAX_SCALE, Math.max(min, s))

/** 滚轮/触控板手势对应的缩放倍率：捏合（ctrlKey）步进小，滚轮/双指滑动步进大 */
export function wheelFactor(e: WheelEvent, el: HTMLElement): number {
  let delta = e.deltaY
  if (e.deltaMode === 1) delta *= 16
  else if (e.deltaMode === 2) delta *= el.clientHeight
  return Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0015))
}

export interface PointerHandlers {
  onPointerDown(e: ReactPointerEvent<HTMLDivElement>): void
  onPointerMove(e: ReactPointerEvent<HTMLDivElement>): void
  onPointerUp(e: ReactPointerEvent<HTMLDivElement>): void
  onPointerCancel(e: ReactPointerEvent<HTMLDivElement>): void
}

export interface ViewState {
  /** 图片原始像素尺寸，图片 onLoad 后写入 */
  natural: Size | null
  view: View
  /** 适应窗口的倍率 */
  fit: number
  minScale: number
  maxScale: number
  pannable: boolean
  dragging: boolean
  setNatural(size: Size): void
  /** 缩放到指定倍率；cx/cy 为相对视口中心的坐标，保证该处像素缩放后不动 */
  zoomTo(target: number, cx?: number, cy?: number): void
  zoomBy(factor: number, cx?: number, cy?: number): void
  panBy(dx: number, dy: number): void
  /** 铺在视口元素上：拖拽平移 */
  pointerHandlers: PointerHandlers
}

/**
 * 缩放与平移状态：适应视口、按钮/手势缩放、拖拽平移。
 * viewport 是图片可见区域的尺寸，灯箱传整个舞台，分屏对比传单侧画框。
 */
export function useViewState(viewport: Size): ViewState {
  const dragRef = useRef<{ px: number; py: number; x: number; y: number } | null>(null)
  /** 用户未手动缩放时保持「适应视口」，视口尺寸变化自动重新适配 */
  const autoFitRef = useRef(true)
  const [natural, setNatural] = useState<Size | null>(null)
  const [view, setView] = useState<View>({ scale: 1, x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)

  /** 适应视口的倍率：整图恰好放进视口，小图不放大 */
  const fit =
    natural && viewport.w > 0 && viewport.h > 0
      ? Math.min(viewport.w / natural.w, viewport.h / natural.h, 1)
      : 1
  const pannable =
    natural !== null && (natural.w * view.scale > viewport.w || natural.h * view.scale > viewport.h)
  /** 下限不高于适应视口倍率，超大图也能缩回整图可见 */
  const minScale = Math.min(MIN_SCALE, fit)

  /** 平移量夹紧：图片不比视口大的方向不允许拖出空白 */
  const clampOffset = useCallback(
    (x: number, y: number, scale: number): { x: number; y: number } => {
      if (!natural) return { x: 0, y: 0 }
      const maxX = Math.max(0, (natural.w * scale - viewport.w) / 2)
      const maxY = Math.max(0, (natural.h * scale - viewport.h) / 2)
      return {
        x: Math.min(maxX, Math.max(-maxX, x)),
        y: Math.min(maxY, Math.max(-maxY, y))
      }
    },
    [natural, viewport]
  )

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

  // 图片与视口尺寸就绪后按适应视口展示；用户手动缩放后视口再变化，只夹紧平移量，不打断当前倍率
  useEffect(() => {
    if (!natural || viewport.w === 0 || viewport.h === 0) return
    if (autoFitRef.current) {
      setView({ scale: fit, x: 0, y: 0 })
      return
    }
    setView((prev) => ({ ...prev, ...clampOffset(prev.x, prev.y, prev.scale) }))
  }, [natural, viewport, fit, clampOffset])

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

  return {
    natural,
    view,
    fit,
    minScale,
    maxScale: MAX_SCALE,
    pannable,
    dragging,
    setNatural,
    zoomTo,
    zoomBy,
    panBy,
    pointerHandlers: {
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerEnd,
      onPointerCancel: handlePointerEnd
    }
  }
}

export interface StageView extends ViewState {
  stageRef: RefObject<HTMLDivElement>
  stage: Size
}

/** 单舞台预览（灯箱）：自带舞台尺寸测量与滚轮缩放绑定 */
export function useStageView(): StageView {
  const stageRef = useRef<HTMLDivElement>(null)
  const [stage, setStage] = useState<Size>({ w: 0, h: 0 })
  const state = useViewState(stage)
  const { zoomBy } = state

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const update = (): void => setStage({ w: el.clientWidth, h: el.clientHeight })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      zoomBy(
        wheelFactor(e, el),
        e.clientX - rect.left - rect.width / 2,
        e.clientY - rect.top - rect.height / 2
      )
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomBy])

  return { stageRef, stage, ...state }
}
