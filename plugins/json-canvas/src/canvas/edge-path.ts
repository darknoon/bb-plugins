import type { CanvasNode, Side } from "./types"

function getAnchor(node: CanvasNode, side: Side): { x: number; y: number } {
  const cx = node.x + node.width / 2
  const cy = node.y + node.height / 2
  switch (side) {
    case "top":
      return { x: cx, y: node.y }
    case "bottom":
      return { x: cx, y: node.y + node.height }
    case "left":
      return { x: node.x, y: cy }
    case "right":
      return { x: node.x + node.width, y: cy }
  }
}

function controlOffset(side: Side, distance: number): { dx: number; dy: number } {
  const d = Math.min(Math.abs(distance) * 0.5, 200)
  switch (side) {
    case "top":
      return { dx: 0, dy: -d }
    case "bottom":
      return { dx: 0, dy: d }
    case "left":
      return { dx: -d, dy: 0 }
    case "right":
      return { dx: d, dy: 0 }
  }
}

function autoSide(from: CanvasNode, to: CanvasNode): { fromSide: Side; toSide: Side } {
  const fcx = from.x + from.width / 2
  const fcy = from.y + from.height / 2
  const tcx = to.x + to.width / 2
  const tcy = to.y + to.height / 2
  const dx = tcx - fcx
  const dy = tcy - fcy
  if (Math.abs(dx) > Math.abs(dy)) {
    return { fromSide: dx > 0 ? "right" : "left", toSide: dx > 0 ? "left" : "right" }
  }
  return { fromSide: dy > 0 ? "bottom" : "top", toSide: dy > 0 ? "top" : "bottom" }
}

export interface EdgeGeometry {
  d: string
  /** Point on the curve at t=0.5, for the label. */
  mid: { x: number; y: number }
}

function bezierPoint(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3
}

/** Pull a curve endpoint back along its tangent so the stroke ends at the arrowhead's base. */
function pullBack(p: { x: number; y: number }, c: { dx: number; dy: number }, offset: number) {
  if (offset <= 0) return p
  const len = Math.hypot(c.dx, c.dy)
  if (len === 0) return p
  return { x: p.x + (c.dx / len) * offset, y: p.y + (c.dy / len) * offset }
}

export function edgeGeometry(
  fromNode: CanvasNode,
  toNode: CanvasNode,
  fromSide?: Side,
  toSide?: Side,
  startOffset = 0,
  endOffset = 0,
): EdgeGeometry {
  const auto = autoSide(fromNode, toNode)
  const sides = { fromSide: fromSide ?? auto.fromSide, toSide: toSide ?? auto.toSide }
  const start = getAnchor(fromNode, sides.fromSide)
  const end = getAnchor(toNode, sides.toSide)
  const dist = Math.hypot(end.x - start.x, end.y - start.y)
  const c1 = controlOffset(sides.fromSide, dist)
  const c2 = controlOffset(sides.toSide, dist)
  const p1 = { x: start.x + c1.dx, y: start.y + c1.dy }
  const p2 = { x: end.x + c2.dx, y: end.y + c2.dy }
  const s = pullBack(start, c1, startOffset)
  const e = pullBack(end, c2, endOffset)
  return {
    d: `M ${s.x} ${s.y} C ${p1.x} ${p1.y}, ${p2.x} ${p2.y}, ${e.x} ${e.y}`,
    mid: {
      x: bezierPoint(start.x, p1.x, p2.x, end.x, 0.5),
      y: bezierPoint(start.y, p1.y, p2.y, end.y, 0.5),
    },
  }
}
