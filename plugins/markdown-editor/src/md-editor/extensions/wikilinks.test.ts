import { describe, test, expect } from "vitest"
import { parser, GFM } from "@lezer/markdown"
import { wikilinks } from "./wikilinks"

function parse(doc: string) {
  const tree = parser.configure([GFM, wikilinks()]).parse(doc)
  const nodes: { name: string; text: string }[] = []
  tree.iterate({
    enter(node) {
      nodes.push({ name: node.name, text: doc.slice(node.from, node.to) })
    },
  })
  return nodes
}

function findNodes(doc: string, name: string) {
  return parse(doc).filter(n => n.name === name)
}

describe("wikilinks parser", () => {
  test("parses basic wikilink", () => {
    expect(findNodes("A [[page]] link", "WikiLink")).toHaveLength(1)
    expect(findNodes("A [[page]] link", "WikiLinkTarget")).toEqual([
      { name: "WikiLinkTarget", text: "page" },
    ])
  })

  test("parses wikilink with alias", () => {
    const doc = "A [[target|display text]] link"
    expect(findNodes(doc, "WikiLink")).toHaveLength(1)
    expect(findNodes(doc, "WikiLinkTarget")).toEqual([{ name: "WikiLinkTarget", text: "target" }])
    expect(findNodes(doc, "WikiLinkAlias")).toEqual([
      { name: "WikiLinkAlias", text: "display text" },
    ])
  })

  test("parses embed/transclusion", () => {
    const doc = "See ![[embedded note]]"
    expect(findNodes(doc, "WikiEmbed")).toHaveLength(1)
    expect(findNodes(doc, "WikiLinkTarget")).toEqual([
      { name: "WikiLinkTarget", text: "embedded note" },
    ])
  })

  test("produces correct marks", () => {
    const doc = "[[page]]"
    const marks = findNodes(doc, "WikiLinkMark")
    expect(marks).toEqual([
      { name: "WikiLinkMark", text: "[[" },
      { name: "WikiLinkMark", text: "]]" },
    ])
  })

  test("produces correct marks for alias", () => {
    const doc = "[[target|alias]]"
    const marks = findNodes(doc, "WikiLinkMark")
    expect(marks).toEqual([
      { name: "WikiLinkMark", text: "[[" },
      { name: "WikiLinkMark", text: "|" },
      { name: "WikiLinkMark", text: "]]" },
    ])
  })

  test("produces correct marks for embed", () => {
    const doc = "![[embed]]"
    const marks = findNodes(doc, "WikiLinkMark")
    expect(marks).toEqual([
      { name: "WikiLinkMark", text: "![[" },
      { name: "WikiLinkMark", text: "]]" },
    ])
  })

  test("does not match unclosed wikilink", () => {
    const doc = "A [[unclosed link"
    expect(findNodes(doc, "WikiLink")).toHaveLength(0)
    expect(findNodes(doc, "WikiEmbed")).toHaveLength(0)
  })

  test("does not match single brackets", () => {
    const doc = "A [not a wikilink] here"
    expect(findNodes(doc, "WikiLink")).toHaveLength(0)
  })

  test("does not span newlines", () => {
    const doc = "A [[broken\nlink]] here"
    expect(findNodes(doc, "WikiLink")).toHaveLength(0)
  })

  test("handles multiple wikilinks in one line", () => {
    const doc = "See [[page1]] and [[page2]]"
    expect(findNodes(doc, "WikiLink")).toHaveLength(2)
    const targets = findNodes(doc, "WikiLinkTarget")
    expect(targets).toEqual([
      { name: "WikiLinkTarget", text: "page1" },
      { name: "WikiLinkTarget", text: "page2" },
    ])
  })

  test("handles empty wikilink", () => {
    const doc = "A [[]] here"
    const links = findNodes(doc, "WikiLink")
    expect(links).toHaveLength(1)
    expect(findNodes(doc, "WikiLinkTarget")).toEqual([{ name: "WikiLinkTarget", text: "" }])
  })

  test("does not interfere with standard markdown links", () => {
    const doc = "[text](url) and [[wikilink]]"
    expect(findNodes(doc, "WikiLink")).toHaveLength(1)
    expect(findNodes(doc, "Link")).toHaveLength(1)
  })

  test("handles wikilink with path", () => {
    const doc = "[[folder/subfolder/page]]"
    expect(findNodes(doc, "WikiLinkTarget")).toEqual([
      { name: "WikiLinkTarget", text: "folder/subfolder/page" },
    ])
  })

  test("handles wikilink with heading ref", () => {
    const doc = "[[page#heading]]"
    expect(findNodes(doc, "WikiLinkTarget")).toEqual([
      { name: "WikiLinkTarget", text: "page#heading" },
    ])
  })

  test("works after non-zero offset (multi-paragraph)", () => {
    const doc = "# Heading\n\nSome text\n\nA [[wikilink]] here"
    expect(findNodes(doc, "WikiLink")).toHaveLength(1)
    expect(findNodes(doc, "WikiLinkTarget")).toEqual([{ name: "WikiLinkTarget", text: "wikilink" }])
  })

  test("embed works after non-zero offset", () => {
    const doc = "First paragraph.\n\nSecond with ![[embed]]."
    expect(findNodes(doc, "WikiEmbed")).toHaveLength(1)
    expect(findNodes(doc, "WikiLinkTarget")).toEqual([{ name: "WikiLinkTarget", text: "embed" }])
  })
})
