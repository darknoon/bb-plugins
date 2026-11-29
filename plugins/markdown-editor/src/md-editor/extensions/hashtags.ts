import { type MarkdownExtension } from "@lezer/markdown"

/**
 * Lezer-markdown inline parser for Obsidian-style hashtags.
 *
 * Parses: `#tag`, `#nested/tag`
 * Does not match inside words or after alphanumerics.
 */
export function hashtags(): MarkdownExtension {
  return {
    defineNodes: [{ name: "Hashtag" }, { name: "HashtagMark" }, { name: "HashtagName" }],
    parseInline: [
      {
        name: "Hashtag",
        parse(cx, next, pos) {
          if (next !== 35 /* # */) return -1

          // Don't match if preceded by a word char
          if (pos > cx.offset) {
            const prev = cx.char(pos - 1)
            if (
              (prev >= 65 && prev <= 90) ||
              (prev >= 97 && prev <= 122) ||
              (prev >= 48 && prev <= 57) ||
              prev === 95
            ) {
              return -1
            }
          }

          // First char after # must be a letter or _
          const first = cx.char(pos + 1)
          if (
            !(
              (first >= 65 && first <= 90) ||
              (first >= 97 && first <= 122) ||
              first === 95 ||
              first > 127
            )
          ) {
            return -1
          }

          // Scan the tag name: letters, digits, _, -, /
          let end = pos + 2
          while (end < cx.end) {
            const ch = cx.char(end)
            if (
              (ch >= 65 && ch <= 90) ||
              (ch >= 97 && ch <= 122) ||
              (ch >= 48 && ch <= 57) ||
              ch === 95 ||
              ch === 45 ||
              ch === 47 ||
              ch > 127
            ) {
              end++
            } else {
              break
            }
          }

          // Must have at least one char after #
          if (end <= pos + 1) return -1

          cx.addElement(
            cx.elt("Hashtag", pos, end, [
              cx.elt("HashtagMark", pos, pos + 1),
              cx.elt("HashtagName", pos + 1, end),
            ]),
          )

          return end
        },
      },
    ],
  }
}
