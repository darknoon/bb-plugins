/**
 * React hook for canvas zoom/pan viewport.
 * Ported from prefix-canvas ZoomableScrollView.
 */
import { useRef, useEffect, useCallback, useState } from "react"
import {
  Transform,
  calculateNewScroll,
  clampZoom,
  roundScroll,
  roundZoom,
  type IRect,
} from "./transform"
import { updateDotGridStyles } from "./CanvasDotGrid"

export interface ViewportState {
  zoom: number
  scrollX: number
  scrollY: number
}

export interface CanvasRect {
  left: number
  top: number
  right: number
  bottom: number
}

function isTextTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null
  return !!el?.closest?.("input, textarea, select, [contenteditable='true'], .cm-editor")
}

export function useCanvasViewport() {
  const contentRef = useRef<HTMLDivElement>(null)
  const stateRef = useRef<ViewportState>({ zoom: 1, scrollX: 0, scrollY: 0 })
  const [zoom, setZoomState] = useState(1)
  // Track the container element via callback ref so we know when it mounts
  const [containerEl, setContainerEl] = useState<HTMLElement | null>(null)
  const containerRef = useCallback((el: HTMLElement | null) => setContainerEl(el), [])
  // When true, a node's touch-dwell fired and it's being dragged — skip single-finger pan
  const touchDragActiveRef = useRef(false)
  const dotGridRef = useRef<HTMLDivElement>(null)

  // Visible rect in canvas coordinates, updated on zoom + throttled on scroll.
  // 1-screen margin on each side so nodes render before scrolling into view.
  const [visibleRect, setVisibleRect] = useState<CanvasRect>({
    left: -1e6,
    top: -1e6,
    right: 1e6,
    bottom: 1e6,
  })
  const visibleRectTimer = useRef<ReturnType<typeof setTimeout>>(null)

  const computeVisibleRect = useCallback(
    (immediate: boolean) => {
      if (!containerEl) return
      const { zoom, scrollX, scrollY } = stateRef.current
      const w = containerEl.clientWidth
      const h = containerEl.clientHeight
      // Add 1-screen margin to avoid pop-in during fast pans
      const rect: CanvasRect = {
        left: (scrollX - w) / zoom,
        top: (scrollY - h) / zoom,
        right: (scrollX + w * 2) / zoom,
        bottom: (scrollY + h * 2) / zoom,
      }
      if (immediate) {
        setVisibleRect(rect)
      } else {
        // Throttle scroll-based updates
        if (visibleRectTimer.current) clearTimeout(visibleRectTimer.current)
        visibleRectTimer.current = setTimeout(() => setVisibleRect(rect), 150)
      }
    },
    [containerEl],
  )

  const updateTransform = useCallback(() => {
    const el = contentRef.current
    if (!el) return
    const { zoom, scrollX, scrollY } = stateRef.current
    const t = Transform.scale(zoom).translate(-scrollX, -scrollY)
    el.style.transform = t.toCssTransform()
    // Update dot grid background in sync (no React re-render)
    if (dotGridRef.current) {
      updateDotGridStyles(dotGridRef.current, zoom, scrollX, scrollY)
    }
    // Schedule throttled visible rect update for scroll
    computeVisibleRect(false)
  }, [computeVisibleRect])

  // Apply initial transform + dot grid styles once the container mounts
  useEffect(() => {
    if (!containerEl) return
    updateTransform()
    computeVisibleRect(true)
  }, [containerEl, updateTransform, computeVisibleRect])

  const getViewBounds = useCallback((): IRect => {
    if (!containerEl) return { left: 0, top: 0, width: 0, height: 0 }
    const rect = containerEl.getBoundingClientRect()
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
  }, [containerEl])

  const zoomToFit = useCallback(
    (contentBounds: IRect, padding = 60) => {
      const vb = getViewBounds()
      if (contentBounds.width <= 0 || contentBounds.height <= 0 || vb.width <= 0 || vb.height <= 0)
        return

      const availW = vb.width - padding * 2
      const availH = vb.height - padding * 2
      if (availW <= 0 || availH <= 0) return

      const zx = availW / contentBounds.width
      const zy = availH / contentBounds.height
      const z = clampZoom(Math.min(zx, zy, 1.5))

      const cx = contentBounds.left + contentBounds.width / 2
      const cy = contentBounds.top + contentBounds.height / 2

      stateRef.current = {
        zoom: roundZoom(z),
        scrollX: roundScroll(cx * z - vb.width / 2),
        scrollY: roundScroll(cy * z - vb.height / 2),
      }
      setZoomState(stateRef.current.zoom)
      updateTransform()
      computeVisibleRect(true)
    },
    [getViewBounds, updateTransform, computeVisibleRect],
  )

  // When a Safari gesture is active, skip wheel-based zoom to avoid double-handling.
  // WKWebView (Electrobun) fires BOTH gesturechange AND ctrlKey wheel events for trackpad pinch.
  const gestureActiveRef = useRef(false)

  // Wheel: scroll to pan, ctrl/cmd+scroll to zoom
  useEffect(() => {
    if (!containerEl) return

    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const s = stateRef.current

      if ((e.ctrlKey || e.metaKey) && gestureActiveRef.current) {
        // Gesture handler is already handling this pinch — skip wheel zoom
        return
      }

      if (e.ctrlKey || e.metaKey) {
        // macOS scroll acceleration produces deltaY values spanning 2 orders of
        // magnitude (4px per tick → 90px+ when flicking fast). Logarithmic
        // compression keeps fast scrolling responsive without explosive jumps.
        const raw = -e.deltaY
        const compressed = Math.sign(raw) * Math.log2(1 + Math.abs(raw))
        const gearing = 0.0175
        const delta = compressed * gearing
        const logZoom = Math.log2(s.zoom) + delta
        const newZoom = clampZoom(Math.pow(2, logZoom))

        const vb = getViewBounds()
        const mouseInView = { x: e.clientX - vb.left, y: e.clientY - vb.top }
        const currentTransform = Transform.scale(s.zoom).translate(-s.scrollX, -s.scrollY)
        const newTransform = calculateNewScroll(currentTransform, mouseInView, newZoom)

        stateRef.current = {
          zoom: roundZoom(newZoom),
          scrollX: roundScroll(-newTransform.translateX),
          scrollY: roundScroll(-newTransform.translateY),
        }
        setZoomState(stateRef.current.zoom)
      } else {
        stateRef.current = {
          ...s,
          scrollX: roundScroll(s.scrollX + e.deltaX),
          scrollY: roundScroll(s.scrollY + e.deltaY),
        }
      }
      updateTransform()
    }

    containerEl.addEventListener("wheel", onWheel, { passive: false, capture: true })
    return () => containerEl.removeEventListener("wheel", onWheel, { capture: true })
  }, [containerEl, getViewBounds, updateTransform])

  // Middle-mouse pan, and Space + drag (over cards too). Space only arms panning when focus
  // isn't in a text field, so typing a space in a card is untouched.
  useEffect(() => {
    if (!containerEl) return

    let spaceHeld = false
    const setSpace = (held: boolean) => {
      spaceHeld = held
      containerEl.classList.toggle("jc-space-pan", held)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space" && e.key !== " ") return
      if (isTextTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return
      e.preventDefault() // no page scroll, no activating a focused button
      if (!e.repeat) setSpace(true)
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space" || e.key === " ") setSpace(false)
    }
    const onBlur = () => setSpace(false)

    let panning = false
    let startX = 0
    let startY = 0
    let startScrollX = 0
    let startScrollY = 0

    const onDown = (e: PointerEvent) => {
      if (e.button !== 1 && !(e.button === 0 && spaceHeld)) return
      e.preventDefault()
      // Space-drag starts on a card as readily as on the background: keep the card from
      // starting a drag or selection.
      e.stopPropagation()
      panning = true
      startX = e.clientX
      startY = e.clientY
      startScrollX = stateRef.current.scrollX
      startScrollY = stateRef.current.scrollY
      window.addEventListener("pointermove", onMove)
      window.addEventListener("pointerup", onUp)
    }

    const onMove = (e: PointerEvent) => {
      if (!panning) return
      stateRef.current = {
        ...stateRef.current,
        scrollX: roundScroll(startScrollX - (e.clientX - startX)),
        scrollY: roundScroll(startScrollY - (e.clientY - startY)),
      }
      updateTransform()
    }

    const onUp = (e: PointerEvent) => {
      if (panning && e.button === 0) {
        // A Space-drag (or Space-click) ends with a click on whatever is under the pointer;
        // don't let it select or open a card.
        const swallow = (c: MouseEvent) => {
          c.stopPropagation()
          c.preventDefault()
        }
        window.addEventListener("click", swallow, { capture: true, once: true })
        setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0)
      }
      panning = false
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
    }

    containerEl.addEventListener("pointerdown", onDown, true)
    containerEl.addEventListener("keydown", onKeyDown)
    window.addEventListener("keyup", onKeyUp)
    window.addEventListener("blur", onBlur)
    return () => {
      containerEl.removeEventListener("pointerdown", onDown, true)
      containerEl.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("keyup", onKeyUp)
      window.removeEventListener("blur", onBlur)
      setSpace(false)
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
    }
  }, [containerEl, updateTransform])

  // Touch: single-finger pan + two-finger pinch-to-zoom
  useEffect(() => {
    if (!containerEl) return

    // Two-finger pinch state
    let lastDist = 0
    let lastCenter = { x: 0, y: 0 }
    let lastScrollX = 0
    let lastScrollY = 0
    let lastZoom = 1

    // Single-finger pan state
    let singleTouchActive = false
    let touchStartX = 0
    let touchStartY = 0
    let touchStartScrollX = 0
    let touchStartScrollY = 0

    const dist = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
    const center = (a: Touch, b: Touch) => ({
      x: (a.clientX + b.clientX) / 2,
      y: (a.clientY + b.clientY) / 2,
    })

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        // Second finger arrived — cancel single-finger pan, start pinch
        singleTouchActive = false
        e.preventDefault()
        lastDist = dist(e.touches[0], e.touches[1])
        lastCenter = center(e.touches[0], e.touches[1])
        lastScrollX = stateRef.current.scrollX
        lastScrollY = stateRef.current.scrollY
        lastZoom = stateRef.current.zoom
      } else if (e.touches.length === 1) {
        singleTouchActive = true
        touchStartX = e.touches[0].clientX
        touchStartY = e.touches[0].clientY
        touchStartScrollX = stateRef.current.scrollX
        touchStartScrollY = stateRef.current.scrollY
      }
    }

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        e.preventDefault()
        const d = dist(e.touches[0], e.touches[1])
        const c = center(e.touches[0], e.touches[1])
        const scale = d / lastDist
        const newZoom = clampZoom(lastZoom * scale)

        const vb = getViewBounds()
        const mouseInView = { x: lastCenter.x - vb.left, y: lastCenter.y - vb.top }
        const oldTransform = Transform.scale(lastZoom).translate(-lastScrollX, -lastScrollY)
        const newTransform = calculateNewScroll(oldTransform, mouseInView, newZoom)

        const panDx = c.x - lastCenter.x
        const panDy = c.y - lastCenter.y

        stateRef.current = {
          zoom: roundZoom(newZoom),
          scrollX: roundScroll(-newTransform.translateX - panDx),
          scrollY: roundScroll(-newTransform.translateY - panDy),
        }
        setZoomState(stateRef.current.zoom)
        updateTransform()
      } else if (e.touches.length === 1 && singleTouchActive && !touchDragActiveRef.current) {
        // Single-finger pan (only when no node drag is active)
        e.preventDefault()
        const touch = e.touches[0]
        stateRef.current = {
          ...stateRef.current,
          scrollX: roundScroll(touchStartScrollX - (touch.clientX - touchStartX)),
          scrollY: roundScroll(touchStartScrollY - (touch.clientY - touchStartY)),
        }
        updateTransform()
      }
    }

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length === 1) {
        // Went from 2 fingers to 1 — reset single-finger pan baseline
        singleTouchActive = true
        touchStartX = e.touches[0].clientX
        touchStartY = e.touches[0].clientY
        touchStartScrollX = stateRef.current.scrollX
        touchStartScrollY = stateRef.current.scrollY
      } else if (e.touches.length === 0) {
        singleTouchActive = false
      }
    }

    containerEl.addEventListener("touchstart", onTouchStart, { passive: false })
    containerEl.addEventListener("touchmove", onTouchMove, { passive: false })
    containerEl.addEventListener("touchend", onTouchEnd)
    return () => {
      containerEl.removeEventListener("touchstart", onTouchStart)
      containerEl.removeEventListener("touchmove", onTouchMove)
      containerEl.removeEventListener("touchend", onTouchEnd)
    }
  }, [containerEl, getViewBounds, updateTransform])

  // Safari gesture events (trackpad pinch)
  useEffect(() => {
    if (!containerEl) return

    let gestureStartZoom = 1
    const onGestureStart = (e: Event) => {
      e.preventDefault()
      gestureActiveRef.current = true
      gestureStartZoom = stateRef.current.zoom
    }
    const onGestureChange = (e: Event) => {
      e.preventDefault()
      const ge = e as GestureEvent
      const newZoom = clampZoom(gestureStartZoom * ge.scale)
      const vb = getViewBounds()
      const mouseInView = { x: ge.clientX - vb.left, y: ge.clientY - vb.top }
      const currentTransform = Transform.scale(stateRef.current.zoom).translate(
        -stateRef.current.scrollX,
        -stateRef.current.scrollY,
      )
      const newTransform = calculateNewScroll(currentTransform, mouseInView, newZoom)

      stateRef.current = {
        zoom: roundZoom(newZoom),
        scrollX: roundScroll(-newTransform.translateX),
        scrollY: roundScroll(-newTransform.translateY),
      }
      setZoomState(stateRef.current.zoom)
      updateTransform()
    }

    const onGestureEnd = (e: Event) => {
      e.preventDefault()
      gestureActiveRef.current = false
    }

    containerEl.addEventListener("gesturestart", onGestureStart, { passive: false })
    containerEl.addEventListener("gesturechange", onGestureChange, { passive: false })
    containerEl.addEventListener("gestureend", onGestureEnd, { passive: false })
    return () => {
      containerEl.removeEventListener("gesturestart", onGestureStart)
      containerEl.removeEventListener("gesturechange", onGestureChange)
      containerEl.removeEventListener("gestureend", onGestureEnd)
    }
  }, [containerEl, getViewBounds, updateTransform])

  /** Set zoom to an absolute level, centered on the viewport. */
  function setZoom(newZoom: number) {
    const s = stateRef.current
    const vb = getViewBounds()
    const viewCenter = { x: vb.width / 2, y: vb.height / 2 }
    const currentTransform = Transform.scale(s.zoom).translate(-s.scrollX, -s.scrollY)
    const z = clampZoom(newZoom)
    const newTransform = calculateNewScroll(currentTransform, viewCenter, z)
    stateRef.current = {
      zoom: roundZoom(z),
      scrollX: roundScroll(-newTransform.translateX),
      scrollY: roundScroll(-newTransform.translateY),
    }
    setZoomState(stateRef.current.zoom)
    updateTransform()
    computeVisibleRect(true)
  }

  return {
    containerRef,
    containerEl,
    contentRef,
    zoom,
    stateRef,
    visibleRect,
    zoomToFit,
    setZoom,
    updateTransform,
    touchDragActiveRef,
    dotGridRef,
  }
}

interface GestureEvent extends UIEvent {
  scale: number
  clientX: number
  clientY: number
}
