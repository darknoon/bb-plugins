/**
 * Three-way merge for .canvas files, keyed by node/edge id.
 *
 * Canvas edits are structured, so we can do better than a text merge:
 *  - An item changed on only one side takes that side.
 *  - An item changed on both sides merges field by field; on a field both sides changed,
 *    local (mine) wins. So an agent rewriting a node's text while the user drags it keeps both.
 *  - Additions from either side survive. A deletion wins unless the other side edited the item
 *    (then the edited copy is kept, so nobody's content silently disappears).
 *  - Edges whose endpoints no longer exist are dropped.
 * Order follows theirs (disk) with local additions appended, and the result is written in
 * theirs' formatting. We only return null when a side is not valid canvas JSON — a "conflict"
 * state would stall autosave for something the user can't meaningfully resolve by hand.
 */
import {
  detectFormat,
  serializeCanvas,
  tryParseCanvas,
  type CanvasData,
  type CanvasEdge,
  type CanvasNode,
} from "./canvas/types"

type Item = { id: string; [key: string]: unknown }

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  return JSON.stringify(a) === JSON.stringify(b)
}

function mergeFields<T extends Record<string, unknown>>(base: T, mine: T, theirs: T): T {
  // Start from theirs' key order, then add keys only mine has.
  const out: Record<string, unknown> = {}
  const keys = [...Object.keys(theirs), ...Object.keys(mine).filter(k => !(k in theirs))]
  for (const k of keys) {
    const b = base[k]
    const m = mine[k]
    const t = theirs[k]
    const v = same(m, b) ? t : m
    if (v !== undefined) out[k] = v
  }
  // Keys mine deleted (present in base and theirs-unchanged) are already handled: m undefined,
  // and if theirs didn't change it, same(m,b) is false → v = m = undefined → dropped.
  return out as T
}

function mergeItem<T extends Item>(base: T | undefined, mine: T | undefined, theirs: T | undefined): T | undefined {
  if (!base) {
    // Added on one or both sides.
    if (mine && theirs) return mergeFields({} as T, mine, theirs)
    return mine ?? theirs
  }
  if (!mine && !theirs) return undefined
  if (!mine) return same(theirs, base) ? undefined : theirs
  if (!theirs) return same(mine, base) ? undefined : mine
  if (same(mine, base)) return theirs
  if (same(theirs, base)) return mine
  return mergeFields(base, mine, theirs)
}

function mergeList<T extends Item>(base: T[], mine: T[], theirs: T[]): T[] {
  const b = new Map(base.map(i => [i.id, i]))
  const m = new Map(mine.map(i => [i.id, i]))
  const t = new Map(theirs.map(i => [i.id, i]))
  const order = [...theirs.map(i => i.id), ...mine.map(i => i.id).filter(id => !t.has(id))]
  const out: T[] = []
  const seen = new Set<string>()
  for (const id of [...order, ...base.map(i => i.id)]) {
    if (seen.has(id)) continue
    seen.add(id)
    const merged = mergeItem(b.get(id), m.get(id), t.get(id))
    if (merged) out.push(merged)
  }
  return out
}

export function mergeCanvasData(base: CanvasData, mine: CanvasData, theirs: CanvasData): CanvasData {
  const nodes = mergeList<CanvasNode>(base.nodes, mine.nodes, theirs.nodes)
  const ids = new Set(nodes.map(n => n.id))
  const edges = mergeList<CanvasEdge>(base.edges, mine.edges, theirs.edges).filter(
    e => ids.has(e.fromNode) && ids.has(e.toNode),
  )
  const { nodes: _bn, edges: _be, ...baseRest } = base
  const { nodes: _mn, edges: _me, ...mineRest } = mine
  const { nodes: _tn, edges: _te, ...theirsRest } = theirs
  const rest = mergeFields(baseRest, mineRest, theirsRest)
  // Keep nodes/edges where theirs had them.
  const ordered: Record<string, unknown> = {}
  for (const k of Object.keys(theirs)) ordered[k] = k === "nodes" ? nodes : k === "edges" ? edges : rest[k]
  for (const [k, v] of Object.entries(rest)) if (!(k in ordered)) ordered[k] = v
  if (!("nodes" in ordered)) ordered.nodes = nodes
  if (!("edges" in ordered)) ordered.edges = edges
  for (const k of Object.keys(ordered)) if (ordered[k] === undefined) delete ordered[k]
  return ordered as CanvasData
}

/** DocMerge-compatible: (base, mine, theirs) text → merged text, or null if unparseable. */
export function mergeCanvas(base: string, mine: string, theirs: string): string | null {
  const b = tryParseCanvas(base)
  const m = tryParseCanvas(mine)
  const t = tryParseCanvas(theirs)
  if (!b || !m || !t) return null
  return serializeCanvas(mergeCanvasData(b, m, t), detectFormat(theirs))
}
