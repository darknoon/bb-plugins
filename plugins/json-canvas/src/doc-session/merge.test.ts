import { describe, expect, it } from "vitest"
import { diffTokens, splitLines, textMerge } from "./merge"

describe("splitLines", () => {
  it("round-trips", () => {
    for (const s of ["", "a", "a\n", "a\nb", "a\n\nb\n"]) expect(splitLines(s).join("")).toBe(s)
  })
})

describe("diffTokens", () => {
  it("finds a minimal replacement", () => {
    expect(diffTokens(["a", "b", "c"], ["a", "x", "c"])).toEqual([{ start: 1, end: 2, insert: ["x"] }])
  })
  it("handles inserts and deletes", () => {
    expect(diffTokens(["a", "b"], ["a", "b", "c"])).toEqual([{ start: 2, end: 2, insert: ["c"] }])
    expect(diffTokens(["a", "b", "c"], ["a", "c"])).toEqual([{ start: 1, end: 2, insert: [] }])
  })
  it("produces hunks that reconstruct the target", () => {
    const a = "the quick brown fox jumps over the lazy dog".split(" ")
    const b = "a quick red fox leaps over lazy dogs".split(" ")
    const hunks = diffTokens(a, b)
    const out: string[] = []
    let pos = 0
    for (const h of hunks) {
      out.push(...a.slice(pos, h.start), ...h.insert)
      pos = h.end
    }
    out.push(...a.slice(pos))
    expect(out).toEqual(b)
  })
})

describe("textMerge", () => {
  const base = "# Title\n\nalpha\nbeta\ngamma\n"
  it("trivial cases", () => {
    expect(textMerge(base, base, "x")).toBe("x")
    expect(textMerge(base, "y", base)).toBe("y")
    expect(textMerge(base, "z", "z")).toBe("z")
  })
  it("merges edits on different lines", () => {
    const mine = base.replace("alpha", "ALPHA")
    const theirs = base.replace("gamma", "GAMMA")
    expect(textMerge(base, mine, theirs)).toBe("# Title\n\nALPHA\nbeta\nGAMMA\n")
  })
  it("merges edits to different words on the same line", () => {
    const b = "one two three four\n"
    expect(textMerge(b, "ONE two three four\n", "one two three FOUR\n")).toBe("ONE two three FOUR\n")
  })
  it("merges an append with a mid-document edit", () => {
    const mine = base + "delta\n"
    const theirs = base.replace("beta", "BETA")
    expect(textMerge(base, mine, theirs)).toBe("# Title\n\nalpha\nBETA\ngamma\ndelta\n")
  })
  it("returns null for genuinely conflicting edits", () => {
    expect(textMerge(base, base.replace("beta", "mine"), base.replace("beta", "theirs"))).toBeNull()
  })
  it("accepts identical edits on both sides", () => {
    const edit = base.replace("beta", "same")
    expect(textMerge(base, edit + "x\n", edit)).toBe(edit + "x\n")
  })
})
