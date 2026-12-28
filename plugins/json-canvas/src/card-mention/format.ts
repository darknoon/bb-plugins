/**
 * "Add to chat" for canvas cards: pure helpers shared by the editor (app) and the mention
 * provider (server). No DOM, no SDK.
 */
import type { CanvasData, CanvasNode } from "../canvas/types"

export const CARD_MENTION_PROVIDER_ID = "canvas-cards"
export const CARD_STORAGE_PREFIX = "cards:"
/** Text cards are quoted up to this many characters each (kv rows are ≤256KB). */
export const MAX_CARD_TEXT = 20_000

export interface StoredCards {
  /** The path as the doc session knows it (relative for workspace / thread-storage). */
  path: string
  source: {
    kind: "host" | "thread-storage" | "workspace"
    threadId: string | null
    environmentId: string | null
    projectId: string | null
    experimental_hostId?: string
  }
  /** Absolute host path at selection time, used if the source can't be resolved at send time. */
  absolutePath: string | null
  nodeIds: string[]
  /** The cards as they were when added, in case they're gone at send time. */
  snapshot: CanvasNode[]
  createdAt: number
}

export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

function oneLine(text: string, max: number): string {
  const line = text
    .split("\n")
    .map(l => l.replace(/^#+\s*/, "").trim())
    .find(l => l !== "") ?? ""
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** What a card is called in a pill or a list: its first line, file name, URL or group label. */
export function cardTitle(node: CanvasNode): string {
  if (node.type === "text") return oneLine(node.text ?? "", 40) || "Text card"
  if (node.type === "file") return baseName(node.file ?? "") || "File card"
  if (node.type === "link") return node.url ?? "Link card"
  return node.label || "Group"
}

/** Pill label: `Lullwater.canvas · Low over the Lullwater`, or `Lullwater.canvas · 3 cards`. */
export function cardsLabel(path: string, nodes: CanvasNode[]): string {
  const name = baseName(path)
  if (nodes.length === 1) return `${name} · ${cardTitle(nodes[0]!)}`
  return `${name} · ${nodes.length} cards`
}

function fence(text: string): string {
  let longest = 2
  for (const run of text.match(/`{3,}/g) ?? []) longest = Math.max(longest, run.length)
  return "`".repeat(longest + 1)
}

function describe(node: CanvasNode): string[] {
  const head = `- Card ${node.id} (${node.type}, at ${node.x},${node.y}, ${node.width}×${node.height}${node.color ? `, color ${node.color}` : ""})`
  if (node.type === "text") {
    const text = (node.text ?? "").length > MAX_CARD_TEXT ? `${node.text!.slice(0, MAX_CARD_TEXT)}\n…(truncated)` : (node.text ?? "")
    const f = fence(text)
    return [`${head}:`, `${f}markdown`, text, f]
  }
  if (node.type === "file") return [`${head}: file ${node.file ?? "(none)"}${node.subpath ? ` ${node.subpath}` : ""}`]
  if (node.type === "link") return [`${head}: link ${node.url ?? "(none)"}`]
  return [`${head}: group "${node.label ?? ""}"`]
}

/** The agent-visible context a pill resolves to. */
export function formatCardsContext(input: {
  path: string
  nodes: CanvasNode[]
  edges: CanvasData["edges"]
  missing?: string[]
  note?: string
}): string {
  const count = input.nodes.length === 1 ? "1 card" : `${input.nodes.length} cards`
  const lines = [
    `The user pointed at ${count} on the canvas ${input.path} (JSON Canvas; file paths are relative to the canvas's folder, or to its Obsidian vault):`,
  ]
  if (input.note) lines.push(input.note)
  lines.push("")
  for (const node of input.nodes) lines.push(...describe(node))
  const ids = new Set(input.nodes.map(n => n.id))
  const between = input.edges.filter(e => ids.has(e.fromNode) && ids.has(e.toNode))
  if (between.length) {
    lines.push("", "Connections between them:")
    for (const e of between) lines.push(`- ${e.fromNode} → ${e.toNode}${e.label ? ` "${e.label}"` : ""}`)
  }
  if (input.missing?.length) lines.push("", `No longer on the canvas: ${input.missing.join(", ")}.`)
  return lines.join("\n")
}
