import { type MarkdownExtension } from "@lezer/markdown"

/**
 * Lezer-markdown inline parser extension for Obsidian-style wikilinks.
 *
 * Parses:
 * - `[[target]]` → WikiLink node containing WikiLinkTarget
 * - `[[target|display]]` → WikiLink node containing WikiLinkTarget + WikiLinkAlias
 * - `![[target]]` → WikiEmbed node (transclusion)
 *
 * Returns a MarkdownExtension to pass to `markdown({ extensions: [...] })`.
 */
export function wikilinks(): MarkdownExtension {
  return {
    defineNodes: [
      { name: "WikiLink", style: { "WikiLink/...": [] } },
      { name: "WikiLinkMark" },
      { name: "WikiLinkTarget" },
      { name: "WikiLinkAlias" },
      { name: "WikiEmbed", style: { "WikiEmbed/...": [] } },
    ],
    parseInline: [
      {
        name: "WikiLink",
        before: "Link",
        parse(cx, next, pos) {
          // pos is document-relative; cx.char(pos) reads from cx.text correctly
          let isEmbed = false
          let start = pos

          if (
            next === 33 /* ! */ &&
            cx.char(pos + 1) === 91 /* [ */ &&
            cx.char(pos + 2) === 91 /* [ */
          ) {
            isEmbed = true
            start = pos
            pos += 3
          } else if (next === 91 /* [ */ && cx.char(pos + 1) === 91 /* [ */) {
            start = pos
            pos += 2
          } else {
            return -1
          }

          // Find the closing `]]`
          let targetEnd = -1
          let pipePos = -1
          for (let i = pos; i < cx.end; i++) {
            const ch = cx.char(i)
            if (ch === 93 /* ] */ && cx.char(i + 1) === 93 /* ] */) {
              targetEnd = i
              break
            }
            if (ch === 124 /* | */ && pipePos === -1) {
              pipePos = i
            }
            // No newlines inside wikilinks
            if (ch === 10) return -1
          }

          if (targetEnd === -1) return -1

          const end = targetEnd + 2
          const markOpen = isEmbed ? 3 : 2

          if (pipePos !== -1) {
            // [[target|alias]]
            cx.addElement(
              cx.elt(isEmbed ? "WikiEmbed" : "WikiLink", start, end, [
                cx.elt("WikiLinkMark", start, start + markOpen),
                cx.elt("WikiLinkTarget", start + markOpen, pipePos),
                cx.elt("WikiLinkMark", pipePos, pipePos + 1),
                cx.elt("WikiLinkAlias", pipePos + 1, targetEnd),
                cx.elt("WikiLinkMark", targetEnd, end),
              ]),
            )
          } else {
            // [[target]]
            cx.addElement(
              cx.elt(isEmbed ? "WikiEmbed" : "WikiLink", start, end, [
                cx.elt("WikiLinkMark", start, start + markOpen),
                cx.elt("WikiLinkTarget", start + markOpen, targetEnd),
                cx.elt("WikiLinkMark", targetEnd, end),
              ]),
            )
          }

          return end
        },
      },
    ],
  }
}
