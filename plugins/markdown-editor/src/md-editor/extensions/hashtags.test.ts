import { describe, test, expect } from "vitest"
import { parser, GFM } from "@lezer/markdown"
import { hashtags } from "./hashtags"

function parse(doc: string) {
  const tree = parser.configure([GFM, hashtags()]).parse(doc)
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

describe("hashtags parser", () => {
  test("parses basic hashtag", () => {
    const doc = "A #tag here"
    expect(findNodes(doc, "Hashtag")).toHaveLength(1)
    expect(findNodes(doc, "HashtagMark")).toEqual([{ name: "HashtagMark", text: "#" }])
    expect(findNodes(doc, "HashtagName")).toEqual([{ name: "HashtagName", text: "tag" }])
  })

  test("parses nested/path hashtag", () => {
    const doc = "A #nested/tag here"
    expect(findNodes(doc, "Hashtag")).toEqual([{ name: "Hashtag", text: "#nested/tag" }])
    expect(findNodes(doc, "HashtagName")).toEqual([{ name: "HashtagName", text: "nested/tag" }])
  })

  test("parses hashtag with dashes and underscores", () => {
    const doc = "#my-tag_name"
    expect(findNodes(doc, "Hashtag")).toEqual([{ name: "Hashtag", text: "#my-tag_name" }])
  })

  test("does not match # followed by space", () => {
    // This would be a heading in block context, but in inline it's just `#`
    const doc = "a # not a tag"
    expect(findNodes(doc, "Hashtag")).toHaveLength(0)
  })

  test("does not match # followed by number only", () => {
    const doc = "Issue #123"
    expect(findNodes(doc, "Hashtag")).toHaveLength(0)
  })

  test("does not match # inside a word", () => {
    const doc = "C#sharp"
    expect(findNodes(doc, "Hashtag")).toHaveLength(0)
  })

  test("matches # after punctuation", () => {
    const doc = "text,#tag"
    expect(findNodes(doc, "Hashtag")).toHaveLength(1)
  })

  test("matches # at start of line", () => {
    // Note: in block context `# heading` is a heading, but `#tag` (no space) should be a hashtag
    const doc = "#tag at start"
    expect(findNodes(doc, "Hashtag")).toHaveLength(1)
  })

  test("handles multiple hashtags", () => {
    const doc = "A #tag1 and #tag2 here"
    expect(findNodes(doc, "Hashtag")).toHaveLength(2)
    expect(findNodes(doc, "HashtagName")).toEqual([
      { name: "HashtagName", text: "tag1" },
      { name: "HashtagName", text: "tag2" },
    ])
  })

  test("stops at period", () => {
    const doc = "A #tag."
    expect(findNodes(doc, "Hashtag")).toEqual([{ name: "Hashtag", text: "#tag" }])
  })

  test("stops at comma", () => {
    const doc = "#tag, more"
    expect(findNodes(doc, "Hashtag")).toEqual([{ name: "Hashtag", text: "#tag" }])
  })

  test("handles unicode letters", () => {
    const doc = "A #café tag"
    expect(findNodes(doc, "Hashtag")).toEqual([{ name: "Hashtag", text: "#café" }])
  })

  test("works after non-zero offset (multi-paragraph)", () => {
    const doc = "# Heading\n\nSome text.\n\nA #tag here"
    expect(findNodes(doc, "Hashtag")).toHaveLength(1)
    expect(findNodes(doc, "HashtagName")).toEqual([{ name: "HashtagName", text: "tag" }])
  })

  test("multiple hashtags in later paragraph", () => {
    const doc = "First paragraph.\n\nSecond with #one and #two."
    expect(findNodes(doc, "Hashtag")).toHaveLength(2)
    expect(findNodes(doc, "HashtagName")).toEqual([
      { name: "HashtagName", text: "one" },
      { name: "HashtagName", text: "two" },
    ])
  })
})
