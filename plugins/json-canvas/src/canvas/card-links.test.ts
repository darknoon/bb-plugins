import { describe, expect, it } from "vitest"
import { resolveCardHref } from "./card-links"

describe("resolveCardHref", () => {
  it("keeps web links, drops anchors, resolves paths against the card's folder", () => {
    expect(resolveCardHref("", "https://a.b/c")).toBe("https://a.b/c")
    expect(resolveCardHref("", "#top")).toBeNull()
    expect(resolveCardHref("", "./docs/A.md")).toBe("docs/A.md")
    expect(resolveCardHref("docs", "B.md#x")).toBe("docs/B.md")
    expect(resolveCardHref("docs/sub", "../C%20D.md")).toBe("docs/C D.md")
  })
})
