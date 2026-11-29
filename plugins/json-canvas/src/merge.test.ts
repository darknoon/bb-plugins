import { describe, expect, it } from "vitest"
import { mergeCanvas } from "./merge"
import { detectFormat, parseCanvas, serializeCanvas } from "./canvas/types"

const node = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "text",
  text: id,
  x: 0,
  y: 0,
  width: 100,
  height: 50,
  ...extra,
})
const doc = (nodes: unknown[], edges: unknown[] = []) => JSON.stringify({ nodes, edges }, null, "\t")

describe("mergeCanvas", () => {
  it("keeps non-overlapping node changes from both sides", () => {
    const base = doc([node("a"), node("b")])
    const mine = doc([node("a", { x: 40 }), node("b")])
    const theirs = doc([node("a"), node("b", { text: "agent" })])
    const out = parseCanvas(mergeCanvas(base, mine, theirs)!)
    expect(out.nodes.find(n => n.id === "a")!.x).toBe(40)
    expect(out.nodes.find(n => n.id === "b")!.text).toBe("agent")
  })

  it("merges fields within one node; mine wins on the same field", () => {
    const base = doc([node("a")])
    const mine = doc([node("a", { x: 40, text: "mine" })])
    const theirs = doc([node("a", { y: 80, text: "theirs" })])
    const a = parseCanvas(mergeCanvas(base, mine, theirs)!).nodes[0]
    expect([a.x, a.y, a.text]).toEqual([40, 80, "mine"])
  })

  it("keeps additions from both sides and drops edges to deleted nodes", () => {
    const base = doc([node("a"), node("b")], [{ id: "e", fromNode: "a", toNode: "b" }])
    const mine = doc([node("a"), node("b"), node("m")], [{ id: "e", fromNode: "a", toNode: "b" }])
    const theirs = doc([node("a"), node("t")], [{ id: "e", fromNode: "a", toNode: "b" }])
    const out = parseCanvas(mergeCanvas(base, mine, theirs)!)
    expect(out.nodes.map(n => n.id)).toEqual(["a", "t", "m"])
    expect(out.edges).toEqual([])
  })

  it("keeps an edited node the other side deleted", () => {
    const base = doc([node("a")])
    const mine = doc([])
    const theirs = doc([node("a", { text: "edited" })])
    expect(parseCanvas(mergeCanvas(base, mine, theirs)!).nodes[0].text).toBe("edited")
  })

  it("returns null on invalid JSON", () => {
    expect(mergeCanvas(doc([]), doc([]), "{ nope")).toBeNull()
  })

  it("writes in theirs' formatting", () => {
    const base = JSON.stringify({ nodes: [node("a")], edges: [] }, null, 2) + "\n"
    const out = mergeCanvas(base, base, base)!
    expect(out).toBe(base)
  })
})

describe("serializeCanvas", () => {
  it("round-trips Obsidian tab format and 2-space format byte for byte", () => {
    const tab = doc([node("a")], [{ id: "e", fromNode: "a", toNode: "a", label: "x" }])
    expect(serializeCanvas(parseCanvas(tab), detectFormat(tab))).toBe(tab)
    const sp = JSON.stringify({ edges: [], nodes: [node("a")], extra: 1 }, null, 2) + "\n"
    expect(serializeCanvas(parseCanvas(sp), detectFormat(sp))).toBe(sp)
  })
})

describe("fixture", () => {
  it("round-trips Dave's Chickens.canvas unchanged", async () => {
    const { readFileSync } = await import("node:fs")
    const text = readFileSync(new URL("../fixtures/Chickens.canvas", import.meta.url), "utf8")
    expect(serializeCanvas(parseCanvas(text), detectFormat(text))).toBe(text)
  })
})
