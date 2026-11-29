/**
 * Minimal text diff for syncing external edits into an editor without disturbing the
 * selection: unchanged text keeps its identity, so CodeMirror maps cursors through the
 * changes instead of resetting them.
 *
 * Line-level Myers diff, then each changed hunk is trimmed to its differing characters.
 */

export interface TextChange {
  /** Offset in the old text. */
  from: number
  /** End offset (exclusive) in the old text. */
  to: number
  insert: string
}

export function diffText(oldText: string, newText: string): TextChange[] {
  if (oldText === newText) return []
  // Character-level common prefix/suffix — the fast path for typing-sized edits.
  let pre = 0
  const maxPre = Math.min(oldText.length, newText.length)
  while (pre < maxPre && oldText.charCodeAt(pre) === newText.charCodeAt(pre)) pre++
  let suf = 0
  const maxSuf = Math.min(oldText.length, newText.length) - pre
  while (
    suf < maxSuf &&
    oldText.charCodeAt(oldText.length - 1 - suf) === newText.charCodeAt(newText.length - 1 - suf)
  )
    suf++
  // Don't split a surrogate pair.
  if (pre > 0 && isHighSurrogate(oldText.charCodeAt(pre - 1))) pre--
  if (suf > 0 && isLowSurrogate(oldText.charCodeAt(oldText.length - suf))) suf--

  const oldMid = oldText.slice(pre, oldText.length - suf)
  const newMid = newText.slice(pre, newText.length - suf)
  if (!oldMid.includes("\n") || !newMid.includes("\n")) {
    return [{ from: pre, to: pre + oldMid.length, insert: newMid }]
  }

  // Multi-line region: diff by lines so separate edits stay separate.
  const a = splitLinesKeep(oldMid)
  const b = splitLinesKeep(newMid)
  const hunks = diffLines(a, b)
  const aOffsets = offsets(a)
  const changes: TextChange[] = []
  for (const h of hunks) {
    const from = pre + aOffsets[h.start]
    const to = pre + aOffsets[h.end]
    const removed = a.slice(h.start, h.end).join("")
    const inserted = h.insert.join("")
    changes.push(trim({ from, to, insert: inserted }, removed))
  }
  return changes.filter(c => c.from !== c.to || c.insert !== "")
}

/** Shrink a replacement to the characters that actually differ. */
function trim(change: TextChange, removed: string): TextChange {
  const ins = change.insert
  let p = 0
  const max = Math.min(removed.length, ins.length)
  while (p < max && removed.charCodeAt(p) === ins.charCodeAt(p)) p++
  let s = 0
  while (s < max - p && removed.charCodeAt(removed.length - 1 - s) === ins.charCodeAt(ins.length - 1 - s)) s++
  if (p > 0 && isHighSurrogate(removed.charCodeAt(p - 1))) p--
  if (s > 0 && isLowSurrogate(removed.charCodeAt(removed.length - s))) s--
  return { from: change.from + p, to: change.to - s, insert: ins.slice(p, ins.length - s) }
}

function isHighSurrogate(c: number) {
  return c >= 0xd800 && c <= 0xdbff
}
function isLowSurrogate(c: number) {
  return c >= 0xdc00 && c <= 0xdfff
}

function splitLinesKeep(text: string): string[] {
  const out: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      out.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < text.length) out.push(text.slice(start))
  return out
}

function offsets(lines: string[]): number[] {
  const out = [0]
  for (const l of lines) out.push(out[out.length - 1] + l.length)
  return out
}

interface LineHunk {
  start: number
  end: number
  insert: string[]
}

/** Myers O(ND) diff over lines. Falls back to one replacement for huge, unrelated texts. */
function diffLines(a: string[], b: string[]): LineHunk[] {
  const n = a.length
  const m = b.length
  const max = n + m
  // Bound the work: beyond this many edits, a single replacement is good enough.
  const dLimit = Math.min(max, 1000)
  const offset = max
  const v = new Int32Array(2 * max + 2)
  const trace: Int32Array[] = [] // trace[d][k + d + 1] = v[k] after round d-1
  let found = false
  for (let d = 0; d <= dLimit && !found; d++) {
    trace.push(v.slice(Math.max(0, offset - d - 1), offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = true
        break
      }
    }
  }
  if (!found) return [{ start: 0, end: n, insert: b.slice() }]

  const matches: [number, number][] = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d > 0; d--) {
    const row = trace[d]
    const vv = (kk: number) => row[kk + d + 1]
    const k = x - y
    const prevK = k === -d || (k !== d && vv(k - 1) < vv(k + 1)) ? k + 1 : k - 1
    const prevX = vv(prevK)
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
      matches.push([x, y])
    }
    x = prevX
    y = prevY
  }
  while (x > 0 && y > 0) {
    x--
    y--
    matches.push([x, y])
  }
  matches.reverse()
  const hunks: LineHunk[] = []
  let ai = 0
  let bi = 0
  for (const [ma, mb] of [...matches, [n, m] as [number, number]]) {
    if (ma > ai || mb > bi) hunks.push({ start: ai, end: ma, insert: b.slice(bi, mb) })
    ai = ma + 1
    bi = mb + 1
  }
  return hunks
}

/** Apply non-overlapping changes (offsets in the original text, any order). */
export function applyChanges(text: string, changes: readonly TextChange[]): string {
  const sorted = [...changes].sort((p, q) => p.from - q.from)
  let out = ""
  let pos = 0
  for (const c of sorted) {
    out += text.slice(pos, c.from) + c.insert
    pos = c.to
  }
  return out + text.slice(pos)
}
