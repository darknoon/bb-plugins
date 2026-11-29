/**
 * "Add to chat" selection mentions: pure helpers shared by the popover (app) and the
 * mention provider (server). No DOM, no SDK.
 */

export const SELECTION_MENTION_PROVIDER_ID = "md-selection"
export const SELECTION_STORAGE_PREFIX = "selection:"
/** Stored copy of the selected text is capped (kv rows are ≤256KB); resolve re-reads the file anyway. */
export const MAX_STORED_TEXT = 60_000

export interface LineRange {
  startLine: number
  endLine: number
}

/** 1-based line range covered by [from, to) in `text`. A selection ending at column 0 doesn't count that line. */
export function lineRangeOf(text: string, from: number, to: number): LineRange {
  const lo = Math.max(0, Math.min(from, to, text.length))
  let hi = Math.max(0, Math.min(Math.max(from, to), text.length))
  if (hi > lo && text[hi - 1] === "\n") hi -= 1
  const startLine = countLines(text, lo)
  const endLine = Math.max(startLine, countLines(text, hi))
  return { startLine, endLine }
}

function countLines(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

export function formatLineRange({ startLine, endLine }: LineRange): string {
  return startLine === endLine ? String(startLine) : `${startLine}–${endLine}`
}

export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/** Pill label: `sample.md:12–18`. */
export function selectionLabel(path: string, range: LineRange): string {
  return `${baseName(path)}:${formatLineRange(range)}`
}

export interface StoredSelection extends LineRange {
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
  /** Selected text, capped at MAX_STORED_TEXT. */
  text: string
  truncated: boolean
  createdAt: number
}

/** Where the stored text sits in the file now: same lines, moved, or gone. */
export type Located = { status: "same" | "moved"; range: LineRange } | { status: "gone" }

export function locateSelection(content: string, text: string, range: LineRange): Located {
  if (text.length === 0) return { status: "gone" }
  const hits: number[] = []
  for (let at = content.indexOf(text); at !== -1 && hits.length < 1000; at = content.indexOf(text, at + 1)) {
    hits.push(at)
  }
  if (hits.length === 0) return { status: "gone" }
  const ranges = hits.map(at => lineRangeOf(content, at, at + text.length))
  const same = ranges.find(r => r.startLine === range.startLine && r.endLine === range.endLine)
  if (same) return { status: "same", range: same }
  const nearest = ranges.reduce((best, r) =>
    Math.abs(r.startLine - range.startLine) < Math.abs(best.startLine - range.startLine) ? r : best,
  )
  return { status: "moved", range: nearest }
}

function fence(text: string): string {
  let longest = 2
  for (const run of text.match(/`{3,}/g) ?? []) longest = Math.max(longest, run.length)
  return "`".repeat(longest + 1)
}

/** The agent-visible context a pill resolves to. */
export function formatSelectionContext(input: {
  path: string
  range: LineRange
  text: string
  note?: string
}): string {
  const lines = input.range.startLine === input.range.endLine ? "line" : "lines"
  const f = fence(input.text)
  return [
    `The user selected ${lines} ${formatLineRange(input.range)} of ${input.path}:`,
    ...(input.note ? [input.note] : []),
    "",
    `${f}markdown`,
    input.text,
    f,
  ].join("\n")
}
