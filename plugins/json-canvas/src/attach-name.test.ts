import { describe, expect, it } from "vitest"
import { attachedFileName, uniqueName } from "./attach-name"
import { normalizeUrl } from "./CanvasChrome"

describe("attach helpers", () => {
  it("strips path parts and unsafe characters", () => {
    expect(attachedFileName("../../etc/passwd")).toBe("passwd")
    expect(attachedFileName("a:b?.png")).toBe("a-b-.png")
    expect(attachedFileName(".hidden")).toBe("hidden")
    expect(attachedFileName("")).toMatch(/^attachment-/)
  })
  it("numbers clashing names before the extension", () => {
    expect(uniqueName("p.png", new Set())).toBe("p.png")
    expect(uniqueName("p.png", new Set(["p.png", "p-2.png"]))).toBe("p-3.png")
    expect(uniqueName("README", new Set(["README"]))).toBe("README-2")
  })
  it("normalizes link input", () => {
    expect(normalizeUrl("jsoncanvas.org")).toBe("https://jsoncanvas.org/")
    expect(normalizeUrl("http://a.io/x")).toBe("http://a.io/x")
    expect(normalizeUrl("javascript:alert(1)")).toBeNull()
    expect(normalizeUrl("not a url")).toBeNull()
  })
})
