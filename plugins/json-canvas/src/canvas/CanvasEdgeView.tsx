import { memo } from "react"
import type { CanvasEdge, CanvasNode } from "./types"
import { edgeGeometry } from "./edge-path"
import { colorCss } from "./colors"

const ARROW_SIZE = 16
const DEFAULT_EDGE_COLOR = "color-mix(in oklab, var(--muted-foreground) 70%, transparent)"

interface Props {
  edge: CanvasEdge
  from: CanvasNode | undefined
  to: CanvasNode | undefined
  showLabel?: boolean
}

function Arrow({ id, color }: { id: string; color: string }) {
  return (
    <marker
      id={id}
      viewBox="0 0 12 12"
      refX="0"
      refY="6"
      markerWidth={ARROW_SIZE}
      markerHeight={ARROW_SIZE}
      markerUnits="userSpaceOnUse"
      orient="auto-start-reverse"
    >
      <path d="M 0 1 L 12 6 L 0 11 Z" style={{ fill: color }} />
    </marker>
  )
}

/** SVG path for one edge. Labels render separately (HTML) via CanvasEdgeLabel. */
export const CanvasEdgeView = memo(function CanvasEdgeView({ edge, from, to }: Props) {
  if (!from || !to) return null
  const toArrow = (edge.toEnd ?? "arrow") === "arrow"
  const fromArrow = edge.fromEnd === "arrow"
  const { d } = edgeGeometry(
    from,
    to,
    edge.fromSide,
    edge.toSide,
    fromArrow ? ARROW_SIZE : 0,
    toArrow ? ARROW_SIZE : 0,
  )
  const color = colorCss(edge.color) ?? DEFAULT_EDGE_COLOR
  const markerId = `jc-arrow-${edge.id}`
  return (
    <g>
      <defs>
        <Arrow id={markerId} color={color} />
      </defs>
      <path
        d={d}
        style={{ stroke: color }}
        strokeWidth={2}
        fill="none"
        strokeLinecap="round"
        markerEnd={toArrow ? `url(#${markerId})` : undefined}
        markerStart={fromArrow ? `url(#${markerId})` : undefined}
      />
    </g>
  )
})

export const CanvasEdgeLabel = memo(function CanvasEdgeLabel({ edge, from, to }: Props) {
  if (!from || !to || !edge.label) return null
  const { mid } = edgeGeometry(from, to, edge.fromSide, edge.toSide)
  const color = colorCss(edge.color)
  return (
    <div
      className="jc-edge-label"
      style={{ left: mid.x, top: mid.y, color: color ?? undefined }}
    >
      {edge.label}
    </div>
  )
})
