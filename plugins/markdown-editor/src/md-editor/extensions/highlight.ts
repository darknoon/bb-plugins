import { type MarkdownExtension } from "@lezer/markdown"

/**
 * Lezer-markdown inline parser for Obsidian-style highlights.
 *
 * Parses: `==highlighted text==`
 * Does not span across newlines.
 */
export function highlight(): MarkdownExtension {
  return {
    defineNodes: [{ name: "Highlight" }, { name: "HighlightMark" }],
    parseInline: [
      {
        name: "Highlight",
        parse(cx, next, pos) {
          if (next !== 61 /* = */ || cx.char(pos + 1) !== 61) return -1

          let end = pos + 2
          while (end < cx.end) {
            const ch = cx.char(end)
            if (ch === 10) return -1
            if (ch === 61 && cx.char(end + 1) === 61) {
              const close = end + 2
              if (close - pos < 5) return -1 // need at least ==x==
              cx.addElement(
                cx.elt("Highlight", pos, close, [
                  cx.elt("HighlightMark", pos, pos + 2),
                  cx.elt("HighlightMark", end, close),
                ]),
              )
              return close
            }
            end++
          }

          return -1
        },
      },
    ],
  }
}
