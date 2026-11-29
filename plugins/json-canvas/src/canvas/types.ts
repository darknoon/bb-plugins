export type Side = "top" | "bottom" | "left" | "right"

export interface CanvasData {
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  /** Unknown top-level keys survive a round trip (spread order preserved). */
  [key: string]: unknown
}

export interface CanvasNode {
  id: string
  type: "text" | "file" | "link" | "group"
  x: number
  y: number
  width: number
  height: number
  text?: string
  file?: string
  subpath?: string
  url?: string
  color?: string
  label?: string
  background?: string
  backgroundStyle?: "cover" | "ratio" | "repeat"
  [key: string]: unknown
}

export interface CanvasEdge {
  id: string
  fromNode: string
  toNode: string
  fromSide?: Side
  toSide?: Side
  fromEnd?: "none" | "arrow"
  toEnd?: "none" | "arrow"
  color?: string
  label?: string
  [key: string]: unknown
}

/** How the file on disk was formatted, so autosaves don't reformat it. */
export interface CanvasFormat {
  indent: string
  trailingNewline: boolean
}

/** Obsidian writes tab-indented JSON with no trailing newline. */
export const OBSIDIAN_FORMAT: CanvasFormat = { indent: "\t", trailingNewline: false }

export function detectFormat(content: string): CanvasFormat {
  const m = /\n([ \t]+)"/.exec(content)
  return {
    indent: m ? m[1] : content.includes("\n") ? OBSIDIAN_FORMAT.indent : "",
    trailingNewline: content.endsWith("\n"),
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function validNode(v: unknown): v is CanvasNode {
  return (
    isRecord(v) &&
    typeof v.id === "string" &&
    typeof v.type === "string" &&
    typeof v.x === "number" &&
    typeof v.y === "number" &&
    typeof v.width === "number" &&
    typeof v.height === "number"
  )
}

function validEdge(v: unknown): v is CanvasEdge {
  return (
    isRecord(v) &&
    typeof v.id === "string" &&
    typeof v.fromNode === "string" &&
    typeof v.toNode === "string"
  )
}

/** Strict parse: returns null when the text is not a JSON object. */
export function tryParseCanvas(content: string): CanvasData | null {
  if (!content.trim()) return { nodes: [], edges: [] }
  let data: unknown
  try {
    data = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(data)) return null
  return {
    ...data,
    nodes: Array.isArray(data.nodes) ? data.nodes.filter(validNode) : [],
    edges: Array.isArray(data.edges) ? data.edges.filter(validEdge) : [],
  }
}

export function parseCanvas(content: string): CanvasData {
  return tryParseCanvas(content) ?? { nodes: [], edges: [] }
}

export function serializeCanvas(data: CanvasData, format: CanvasFormat = OBSIDIAN_FORMAT): string {
  const text = JSON.stringify(data, null, format.indent || undefined)
  return format.trailingNewline ? `${text}\n` : text
}

export function computeBounds(nodes: CanvasNode[]): {
  left: number
  top: number
  width: number
  height: number
} {
  if (nodes.length === 0) return { left: 0, top: 0, width: 0, height: 0 }
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity
  for (const n of nodes) {
    minX = Math.min(minX, n.x)
    minY = Math.min(minY, n.y)
    maxX = Math.max(maxX, n.x + n.width)
    maxY = Math.max(maxY, n.y + n.height)
  }
  return { left: minX, top: minY, width: maxX - minX, height: maxY - minY }
}

/** Nodes whose rect lies fully inside the group (Obsidian moves these with the group). */
export function nodesInGroup(group: CanvasNode, nodes: CanvasNode[]): CanvasNode[] {
  return nodes.filter(
    n =>
      n.id !== group.id &&
      n.x >= group.x &&
      n.y >= group.y &&
      n.x + n.width <= group.x + group.width &&
      n.y + n.height <= group.y + group.height,
  )
}

/** 16 hex chars, the id shape Obsidian generates. */
export function newId(): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")
}
