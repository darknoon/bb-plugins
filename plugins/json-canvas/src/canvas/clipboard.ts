/**
 * Canvas clipboard: cards travel as JSON under a private type, with readable text beside it
 * so a copied card also pastes into a chat, a doc or another app.
 */
import { computeBounds, newId, nodesInGroup, tryParseCanvas, type CanvasData, type CanvasNode } from "./types"

export const CANVAS_MIME = "application/x-json-canvas"

export interface CanvasClip {
  nodes: CanvasNode[]
  edges: CanvasData["edges"]
}

/** The selected cards, everything inside selected groups, and the edges between them. */
export function clipSelection(data: CanvasData, selected: Set<string>): CanvasClip {
  const ids = new Set(selected)
  for (const n of data.nodes) {
    if (n.type === "group" && selected.has(n.id)) for (const c of nodesInGroup(n, data.nodes)) ids.add(c.id)
  }
  return {
    nodes: data.nodes.filter(n => ids.has(n.id)),
    edges: data.edges.filter(e => ids.has(e.fromNode) && ids.has(e.toNode)),
  }
}

export function clipText(clip: CanvasClip): string {
  return clip.nodes
    .map(n => (n.type === "text" ? n.text : n.type === "link" ? n.url : n.type === "file" ? n.file : n.label))
    .filter((t): t is string => !!t)
    .join("\n\n")
}

export function writeClip(target: DataTransfer, clip: CanvasClip): void {
  target.setData(CANVAS_MIME, JSON.stringify(clip))
  target.setData("text/plain", clipText(clip))
}

export function readClip(source: DataTransfer): CanvasClip | null {
  const raw = source.getData(CANVAS_MIME)
  const data = raw ? tryParseCanvas(raw) : null
  return data && data.nodes.length > 0 ? { nodes: data.nodes, edges: data.edges } : null
}

/** Copies with fresh ids, moved by (dx, dy). Edges follow their cards; dangling ones are dropped. */
export function cloneClip(clip: CanvasClip, dx: number, dy: number): CanvasClip {
  const ids = new Map(clip.nodes.map(n => [n.id, newId()]))
  return {
    nodes: clip.nodes.map(n => ({ ...n, id: ids.get(n.id)!, x: n.x + dx, y: n.y + dy })),
    edges: clip.edges.flatMap(e => {
      const fromNode = ids.get(e.fromNode)
      const toNode = ids.get(e.toNode)
      return fromNode && toNode ? [{ ...e, id: newId(), fromNode, toNode }] : []
    }),
  }
}

export function clipCenter(clip: CanvasClip): { x: number; y: number } {
  const b = computeBounds(clip.nodes)
  return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
}
