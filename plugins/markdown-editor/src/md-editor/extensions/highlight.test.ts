import { describe, test, expect } from "vitest"
import { parser } from "@lezer/markdown"
import { highlight } from "./highlight"

function parse(doc: string) {
  const tree = parser.configure([highlight()]).parse(doc)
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

describe("highlight parser", () => {
  test("parses ==text==", () => {
    const highlights = findNodes("some ==highlighted text== here", "Highlight")
    expect(highlights).toHaveLength(1)
    expect(highlights[0].text).toBe("==highlighted text==")
  })

  test("parses marks", () => {
    const marks = findNodes("==hello==", "HighlightMark")
    expect(marks).toHaveLength(2)
    expect(marks[0].text).toBe("==")
    expect(marks[1].text).toBe("==")
  })

  test("does not match single =", () => {
    const highlights = findNodes("a =b= c", "Highlight")
    expect(highlights).toHaveLength(0)
  })

  test("does not match empty ==== ", () => {
    const highlights = findNodes("a ==== b", "Highlight")
    expect(highlights).toHaveLength(0)
  })

  test("does not span newlines", () => {
    const highlights = findNodes("==hello\nworld==", "Highlight")
    expect(highlights).toHaveLength(0)
  })

  test("multiple highlights in one line", () => {
    const highlights = findNodes("==a== and ==b==", "Highlight")
    expect(highlights).toHaveLength(2)
  })
})
