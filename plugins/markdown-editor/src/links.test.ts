import { describe, expect, it } from "vitest"
import { liveFileTarget, resolveAssetUrl, resolveLinkPath } from "./links"
import { bindSessionDocument } from "./session-document"

describe("resolveLinkPath", () => {
  it("resolves relative links against the open file", () => {
    expect(resolveLinkPath("docs/a.md", "b.md", false)).toBe("docs/b.md")
    expect(resolveLinkPath("docs/a.md", "../notes/c.md#h", false)).toBe("notes/c.md")
    expect(resolveLinkPath("docs/a.md", "Some%20Note", false)).toBe("docs/Some Note.md")
    expect(resolveLinkPath("a.md", "../x.md", false)).toBeNull()
    expect(resolveLinkPath("/Users/x/a.md", "../b.md", true)).toBe("/Users/b.md")
  })
  it("ignores anchors and external URLs", () => {
    expect(resolveLinkPath("a.md", "#top", false)).toBeNull()
    expect(resolveLinkPath("a.md", "https://x.y", false)).toBeNull()
  })
})

describe("liveFileTarget", () => {
  const base = { threadId: null, environmentId: null, projectId: null }
  it("maps sources the client can address", () => {
    expect(liveFileTarget({ ...base, kind: "thread-storage", threadId: "t" }, "a.md")).toEqual({ kind: "thread-storage", threadId: "t", path: "a.md" })
    expect(liveFileTarget({ ...base, kind: "workspace", environmentId: "e" }, "a.md")).toEqual({ kind: "workspace", environmentId: "e", path: "a.md" })
    expect(liveFileTarget({ ...base, kind: "host" }, "/a.md")).toBeNull()
  })
})

describe("resolveAssetUrl", () => {
  it("resolves against the folder preview URL", () => {
    expect(resolveAssetUrl("img/x.png", "http://h/api/v1/file-previews/id/dir/")).toBe("http://h/api/v1/file-previews/id/dir/img/x.png")
    expect(resolveAssetUrl("https://e/x.png", "http://h/p/")).toBe("https://e/x.png")
    expect(resolveAssetUrl("x.png", null)).toBe("x.png")
  })
})

describe("bindSessionDocument", () => {
  it("routes editor edits to setText and external changes into the document", () => {
    const texts: string[] = []
    let external: ((c: { previous: string; next: string }) => void) | null = null
    const { doc } = bindSessionDocument(
      { setText: t => texts.push(t), onExternalChange: l => ((external = l), () => {}) },
      "a\n",
    )
    doc.applyEdits([{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } }, text: "b" }])
    expect(texts).toEqual(["a\nb"])
    external!({ previous: "a\nb", next: "X\na\nb" })
    expect(doc.content).toBe("X\na\nb")
    expect(texts).toEqual(["a\nb"]) // not echoed
  })
})
