import { forwardRef } from "react"

const BASE_SPACING = 10
const DOT_RADIUS = 1 // screen pixels — constant size, never pixelates
const TRANSITION_MS = 200
/** Minimum screen-space distance between dots (CSS px). */
const MIN_SCREEN_SPACING = 10

/** Positive modulo (JS `%` can return negative). */
function mod(a: number, m: number): number {
  return ((a % m) + m) % m
}

/** Dot color uses the CSS variable --dot-grid-color set on the component. */
const DOT_BG = `radial-gradient(circle, var(--dot-grid-color) ${DOT_RADIUS}px, transparent ${DOT_RADIUS}px)`

/** Per-layer state stored imperatively on the container element. */
interface DotGridState {
  active: 0 | 1
  level: number
  /** Canvas-space spacing for each layer (so the fading-out layer keeps its old spacing). */
  spacings: [number, number]
}

/** Compute position + size for a layer given its canvas-space spacing. */
function applyLayerStyles(
  layer: HTMLElement,
  spacing: number,
  zoom: number,
  scrollX: number,
  scrollY: number,
) {
  const screen = spacing * zoom
  const offX = mod(-scrollX - screen / 2, screen)
  const offY = mod(-scrollY - screen / 2, screen)
  layer.style.backgroundSize = `${screen}px ${screen}px`
  layer.style.backgroundPosition = `${offX}px ${offY}px`
}

/**
 * Apply dot grid styles directly to the container element.
 * Called from updateTransform in the viewport hook — no React re-renders.
 *
 * Uses two child divs that crossfade via CSS transition when the density
 * level changes (at each power-of-2 zoom boundary). Only one layer is
 * visible at a time, so dots never stack opacity.
 */
export function updateDotGridStyles(
  el: HTMLDivElement,
  zoom: number,
  scrollX: number,
  scrollY: number,
) {
  const layers = el.children as HTMLCollectionOf<HTMLElement>
  if (layers.length < 2) return

  const logZoom = Math.log2(zoom)
  // Clamp level so screen spacing never drops below MIN_SCREEN_SPACING.
  // spacing * zoom = BASE_SPACING * 2^(-level) * zoom >= MIN_SCREEN_SPACING
  // => level <= log2(BASE_SPACING * zoom / MIN_SCREEN_SPACING)
  const maxLevel = Math.floor(Math.log2((BASE_SPACING * zoom) / MIN_SCREEN_SPACING))
  const level = Math.min(Math.floor(logZoom), maxLevel)

  // Initialize on first call
  let state = (el as unknown as { __dotState?: DotGridState }).__dotState
  if (!state) {
    const spacing = BASE_SPACING * Math.pow(2, -level)
    state = { active: 0, level, spacings: [spacing, spacing] }
    ;(el as unknown as { __dotState: DotGridState }).__dotState = state
    layers[0].style.backgroundImage = DOT_BG
    layers[0].style.opacity = "1"
    layers[1].style.backgroundImage = DOT_BG
    layers[1].style.opacity = "0"
  }

  // Level changed — crossfade to new density
  if (state.level !== level) {
    const newSpacing = BASE_SPACING * Math.pow(2, -level)
    const newActive = state.active === 0 ? 1 : 0

    state.spacings[newActive] = newSpacing
    layers[newActive].style.opacity = "1"
    layers[state.active].style.opacity = "0"

    state.active = newActive as 0 | 1
    state.level = level
  }

  // Update both layers' position/size every frame (the fading-out layer
  // is still visible during the 200ms transition)
  applyLayerStyles(layers[0], state.spacings[0], zoom, scrollX, scrollY)
  applyLayerStyles(layers[1], state.spacings[1], zoom, scrollX, scrollY)
}

export const CanvasDotGrid = forwardRef<HTMLDivElement>((_, ref) => (
  <div
    ref={ref}
    className="jc-dot-grid"
  >
    <div className="absolute inset-0" style={{ transition: `opacity ${TRANSITION_MS}ms ease` }} />
    <div
      className="absolute inset-0"
      style={{ transition: `opacity ${TRANSITION_MS}ms ease`, opacity: 0 }}
    />
  </div>
))

CanvasDotGrid.displayName = "CanvasDotGrid"
