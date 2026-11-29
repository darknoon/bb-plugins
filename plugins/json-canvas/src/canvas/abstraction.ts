/**
 * Zoom-based abstraction levels for canvas rendering.
 *
 * - "full":     all content visible (text, markdown, images, iframes)
 * - "medium":   titles/labels only, no heavy content
 * - "abstract": colored rectangles only, no text at all
 */
export type AbstractionLevel = "full" | "medium" | "abstract"

const FULL_ZOOM = 2 ** -3
const MEDIUM_ZOOM = 2 ** -5

const HYSTERESIS = 0.05

/** Thresholds with hysteresis to prevent flickering at boundaries. */
export function getAbstractionLevel(zoom: number, current?: AbstractionLevel): AbstractionLevel {
  // Full detail when zoomed in past FULL_ZOOM (or 0.45 if already full)
  if (zoom > FULL_ZOOM || (current === "full" && zoom > FULL_ZOOM * (1 - HYSTERESIS))) return "full"
  // Medium when between ~0.15–0.5
  if (zoom > MEDIUM_ZOOM || (current === "medium" && zoom > MEDIUM_ZOOM * (1 - HYSTERESIS)))
    return "medium"
  return "abstract"
}
