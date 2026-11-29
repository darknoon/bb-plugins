import type { DocMerge } from "./contract"

/**
 * Default three-way text merge.
 *
 * Diffs base→mine and base→theirs line by line, then walks the two edit scripts
 * together. Non-overlapping hunks are both applied. Hunks that touch the same base
 * lines are retried at character granularity (so two people editing different words
 * on one line still merge); if they still overlap and differ, the merge fails (null).
 */
export const textMerge: DocMerge = (base, mine, theirs) => {
  if (mine === theirs) return mine
  if (mine === base) return theirs
  if (theirs === base) return mine
  const lineMerged = mergeTokens(splitLines(base), splitLines(mine), splitLines(theirs), (b, m, t) =>
    mergeTokens(Array.from(b), Array.from(m), Array.from(t), null),
  )
  return lineMerged
}

/** Split keeping line terminators so join("") round-trips exactly. */
export function splitLines(text: string): string[] {
  if (text === "") return []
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

/** A replaced range of the base: base[start, end) → replacement. */
export interface Hunk {
  start: number
  end: number
  insert: string[]
}

/** Myers O(ND) diff over token arrays, returned as hunks against `a`. */
export function diffTokens(a: readonly string[], b: readonly string[]): Hunk[] {
  // Trim common prefix/suffix first — typical edits are small.
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  )
    suf++
  const A = a.slice(pre, a.length - suf)
  const B = b.slice(pre, b.length - suf)
  if (A.length === 0 && B.length === 0) return []
  if (A.length === 0 || B.length === 0) return [{ start: pre, end: pre + A.length, insert: B.slice() }]

  const n = A.length
  const m = B.length
  const max = n + m
  const offset = max
  const v = new Int32Array(2 * max + 2)
  const trace: Int32Array[] = [] // trace[d][k + d + 1] = v[k] after round d-1
  let done = false
  for (let d = 0; d <= max && !done; d++) {
    trace.push(v.slice(Math.max(0, offset - d - 1), offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) x = v[offset + k + 1]
      else x = v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && A[x] === B[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        done = true
        break
      }
    }
  }
  // Backtrack into a list of (aIndex, bIndex) matched pairs.
  const matches: [number, number][] = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d > 0; d--) {
    const row = trace[d]
    const vv = (kk: number) => row[kk + d + 1]
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && vv(k - 1) < vv(k + 1))) prevK = k + 1
    else prevK = k - 1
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

  const hunks: Hunk[] = []
  let ai = 0
  let bi = 0
  for (const [ma, mb] of [...matches, [n, m] as [number, number]]) {
    if (ma > ai || mb > bi) hunks.push({ start: pre + ai, end: pre + ma, insert: B.slice(bi, mb) })
    ai = ma + 1
    bi = mb + 1
  }
  return hunks
}

type ConflictResolver = (base: string, mine: string, theirs: string) => string | null

function mergeTokens(
  base: string[],
  mine: string[],
  theirs: string[],
  onOverlap: ConflictResolver | null,
): string | null {
  const ours = diffTokens(base, mine)
  const others = diffTokens(base, theirs)
  const out: string[] = []
  let pos = 0
  let i = 0
  let j = 0
  while (i < ours.length || j < others.length) {
    const a = ours[i]
    const b = others[j]
    // Pick the hunk that starts first; if they overlap (or both insert at the same
    // point), gather the whole overlapping cluster from both sides.
    const first: Hunk = !b || (a && a.start <= b.start) ? a! : b
    let clusterStart = first.start
    let clusterEnd = first.end
    const mineInCluster: Hunk[] = []
    const theirsInCluster: Hunk[] = []
    let grew = true
    while (grew) {
      grew = false
      while (i < ours.length && touches(ours[i], clusterStart, clusterEnd)) {
        mineInCluster.push(ours[i])
        clusterStart = Math.min(clusterStart, ours[i].start)
        clusterEnd = Math.max(clusterEnd, ours[i].end)
        i++
        grew = true
      }
      while (j < others.length && touches(others[j], clusterStart, clusterEnd)) {
        theirsInCluster.push(others[j])
        clusterStart = Math.min(clusterStart, others[j].start)
        clusterEnd = Math.max(clusterEnd, others[j].end)
        j++
        grew = true
      }
    }
    for (; pos < clusterStart; pos++) out.push(base[pos])
    const baseSlice = base.slice(clusterStart, clusterEnd)
    const mineText = applyHunks(base, clusterStart, clusterEnd, mineInCluster)
    const theirsText = applyHunks(base, clusterStart, clusterEnd, theirsInCluster)
    if (mineInCluster.length === 0) out.push(...theirsText)
    else if (theirsInCluster.length === 0) out.push(...mineText)
    else if (mineText.join("") === theirsText.join("")) out.push(...mineText)
    else if (onOverlap) {
      const merged = onOverlap(baseSlice.join(""), mineText.join(""), theirsText.join(""))
      if (merged === null) return null
      out.push(merged)
    } else return null
    pos = clusterEnd
  }
  for (; pos < base.length; pos++) out.push(base[pos])
  return out.join("")
}

/**
 * Whether a hunk belongs in the cluster [start, end). Pure insertions at the same
 * point, or a hunk adjacent to an edit, count as touching — two edits that abut are
 * ambiguous in order, so they're resolved together.
 */
function touches(h: Hunk, start: number, end: number): boolean {
  if (h.start < end && start < h.end) return true
  if (h.start === h.end && h.start >= start && h.start <= end) return true
  if (start === end && start >= h.start && start <= h.end) return true
  return false
}

function applyHunks(base: string[], start: number, end: number, hunks: Hunk[]): string[] {
  const out: string[] = []
  let pos = start
  for (const h of hunks) {
    for (; pos < h.start; pos++) out.push(base[pos])
    out.push(...h.insert)
    pos = h.end
  }
  for (; pos < end; pos++) out.push(base[pos])
  return out
}
