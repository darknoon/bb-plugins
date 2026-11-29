import { describe, expect, it } from "vitest"
import { formatSelectionContext, lineRangeOf, locateSelection, selectionLabel } from "./format"

const doc = "# Title\n\nline three\nline four\nline five\n"

describe("lineRangeOf", () => {
  it("covers the lines a selection touches, 1-based", () => {
    expect(lineRangeOf(doc, 0, 3)).toEqual({ startLine: 1, endLine: 1 })
    expect(lineRangeOf(doc, doc.indexOf("three"), doc.indexOf("five") + 2)).toEqual({ startLine: 3, endLine: 5 })
  })
  it("ignores a trailing line break (selection ending at column 0)", () => {
    const from = doc.indexOf("line three")
    expect(lineRangeOf(doc, from, doc.indexOf("line four"))).toEqual({ startLine: 3, endLine: 3 })
  })
  it("is order-independent and clamps", () => {
    expect(lineRangeOf(doc, 12, 2)).toEqual(lineRangeOf(doc, 2, 12))
    expect(lineRangeOf(doc, -5, 9999).startLine).toBe(1)
  })
})

describe("selectionLabel", () => {
  it("is file name + range with an en dash", () => {
    expect(selectionLabel("review/markdown/sample.md", { startLine: 12, endLine: 18 })).toBe("sample.md:12–18")
    expect(selectionLabel("/abs/notes.md", { startLine: 4, endLine: 4 })).toBe("notes.md:4")
  })
})

describe("locateSelection", () => {
  it("finds the text at the same lines", () => {
    expect(locateSelection(doc, "line four", { startLine: 4, endLine: 4 })).toEqual({
      status: "same",
      range: { startLine: 4, endLine: 4 },
    })
  })
  it("follows moved text to the nearest occurrence", () => {
    const edited = "new\nnew\n" + doc
    expect(locateSelection(edited, "line four", { startLine: 4, endLine: 4 })).toEqual({
      status: "moved",
      range: { startLine: 6, endLine: 6 },
    })
  })
  it("reports text that's gone", () => {
    expect(locateSelection(doc, "nope", { startLine: 1, endLine: 1 })).toEqual({ status: "gone" })
  })
})

describe("formatSelectionContext", () => {
  it("names path and range and fences the text, longer than any fence inside", () => {
    const text = "a\n```js\nx\n```"
    const out = formatSelectionContext({ path: "/p/sample.md", range: { startLine: 2, endLine: 5 }, text })
    expect(out).toBe(`The user selected lines 2–5 of /p/sample.md:\n\n\`\`\`\`markdown\n${text}\n\`\`\`\``)
  })
})
