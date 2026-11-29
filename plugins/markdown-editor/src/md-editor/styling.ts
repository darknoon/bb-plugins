import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language"
import { type Extension, RangeSetBuilder, StateField } from "@codemirror/state"
import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view"
import { tags } from "@lezer/highlight"
import { type CellData, cellToSpans, TableWidget } from "./widgets/table"
import { mdEditorConfig } from "./config"
import { BORDER, CODE_BG, FG, LINK, MONO, MUTED, codeColor } from "./theme-vars"

class EmbedWidget extends WidgetType {
  constructor(readonly target: string) {
    super()
  }

  eq(other: EmbedWidget) {
    return this.target === other.target
  }

  toDOM() {
    const wrapper = document.createElement("div")
    wrapper.className = "cm-md-embed-wrapper"
    const label = document.createElement("span")
    label.className = "cm-md-embed-label"
    label.textContent = this.target
    wrapper.appendChild(label)
    return wrapper
  }

  ignoreEvent() {
    return false
  }
}

class ImageWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly alt: string,
  ) {
    super()
  }

  eq(other: ImageWidget) {
    return this.url === other.url && this.alt === other.alt
  }

  toDOM() {
    const wrapper = document.createElement("div")
    wrapper.className = "cm-md-image-wrapper"
    const img = document.createElement("img")
    img.src = this.url
    img.alt = this.alt
    img.className = "cm-md-image"
    img.draggable = false
    wrapper.appendChild(img)
    return wrapper
  }

  ignoreEvent() {
    return false
  }
}

const highlightStyle = HighlightStyle.define([
  // --- Markdown tags (use classes for CSS theming) ---
  { tag: tags.heading, class: "cm-md-heading" },
  { tag: tags.strong, class: "cm-md-strong" },
  { tag: tags.emphasis, class: "cm-md-emphasis" },
  { tag: tags.link, class: "cm-md-link" },
  { tag: tags.url, class: "cm-md-url" },
  { tag: tags.meta, class: "cm-md-marker" },
  { tag: tags.atom, class: "cm-md-marker" },
  { tag: tags.quote, class: "cm-md-quote" },
  { tag: tags.labelName, class: "cm-md-marker" },

  // --- Code syntax highlighting (theme colors defined below) ---
  { tag: tags.comment, class: "cm-md-code-comment" },
  { tag: tags.lineComment, class: "cm-md-code-comment" },
  { tag: tags.blockComment, class: "cm-md-code-comment" },
  { tag: tags.string, class: "cm-md-code-string" },
  { tag: tags.special(tags.string), class: "cm-md-code-string" }, // template literals, regex
  { tag: tags.keyword, class: "cm-md-code-keyword" },
  { tag: tags.controlKeyword, class: "cm-md-code-keyword" },
  { tag: tags.operatorKeyword, class: "cm-md-code-keyword" },
  { tag: tags.definitionKeyword, class: "cm-md-code-keyword" },
  { tag: tags.moduleKeyword, class: "cm-md-code-keyword" },
  { tag: tags.function(tags.variableName), class: "cm-md-code-function" },
  { tag: tags.function(tags.propertyName), class: "cm-md-code-function" },
  { tag: tags.definition(tags.variableName), class: "cm-md-code-definition" },
  { tag: tags.definition(tags.propertyName), class: "cm-md-code-definition" },
  { tag: tags.typeName, class: "cm-md-code-constant" },
  { tag: tags.className, class: "cm-md-code-constant" },
  { tag: tags.namespace, class: "cm-md-code-constant" },
  { tag: tags.number, class: "cm-md-code-constant" },
  { tag: tags.bool, class: "cm-md-code-constant" },
  { tag: tags.null, class: "cm-md-code-constant" },
  { tag: tags.variableName, class: "cm-md-code-plain" },
  { tag: tags.propertyName, class: "cm-md-code-constant" },
  { tag: tags.operator, class: "cm-md-code-keyword" },
  { tag: tags.punctuation, class: "cm-md-code-plain" },
  { tag: tags.tagName, class: "cm-md-code-tag" },
  { tag: tags.attributeName, class: "cm-md-code-function" },
  { tag: tags.attributeValue, class: "cm-md-code-string" },
  { tag: tags.regexp, class: "cm-md-code-string" },
])

const headingDecos: Record<string, Decoration> = {}
for (let i = 1; i <= 6; i++) {
  headingDecos[`ATXHeading${i}`] = Decoration.mark({ class: `cm-md-heading${i}` })
}

const codeLineFirst = Decoration.line({ class: "cm-md-fenced-code cm-md-fenced-code-first" })
const codeLineMid = Decoration.line({ class: "cm-md-fenced-code" })
const codeLineLast = Decoration.line({ class: "cm-md-fenced-code cm-md-fenced-code-last" })
const codeLineSingle = Decoration.line({
  class: "cm-md-fenced-code cm-md-fenced-code-first cm-md-fenced-code-last",
})

const checkedTaskDeco = Decoration.mark({ class: "cm-md-task-checked" })
const autolinkDeco = Decoration.mark({ class: "cm-md-autolink" })

const blockquoteLine = Decoration.line({ class: "cm-md-blockquote" })
const tableHeaderLine = Decoration.line({ class: "cm-md-table-row cm-md-table-header" })
const tableDelimiterLine = Decoration.line({ class: "cm-md-table-row cm-md-table-delimiter" })
const tableRowLine = Decoration.line({ class: "cm-md-table-row" })

const nodeDecos: Record<string, Decoration> = {
  Strikethrough: Decoration.mark({ class: "cm-md-strikethrough" }),
  InlineCode: Decoration.mark({ class: "cm-md-code" }),
  WikiLink: Decoration.mark({ class: "cm-md-wikilink" }),
  WikiEmbed: Decoration.mark({ class: "cm-md-wikilink cm-md-wikiembed" }),
  WikiLinkMark: Decoration.mark({ class: "cm-md-marker" }),
  WikiLinkTarget: Decoration.mark({ class: "cm-md-wikilink-target" }),
  WikiLinkAlias: Decoration.mark({ class: "cm-md-wikilink-alias" }),
  TableDelimiter: Decoration.mark({ class: "cm-md-marker" }),
  Highlight: Decoration.mark({ class: "cm-md-highlight" }),
  HighlightMark: Decoration.mark({ class: "cm-md-marker" }),
  Hashtag: Decoration.mark({ class: "cm-md-hashtag" }),
  HashtagMark: Decoration.mark({ class: "cm-md-hashtag-mark" }),
  HashtagName: Decoration.mark({ class: "cm-md-hashtag-name" }),
}

const extraStyling = ViewPlugin.fromClass(
  class {
    decorations = Decoration.none

    constructor(view: EditorView) {
      this.decorations = this.build(view)
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.state) !== syntaxTree(update.startState)
      ) {
        this.decorations = this.build(update.view)
      }
    }

    build(view: EditorView) {
      const doc = view.state.doc
      const pending: { from: number; to: number; deco: Decoration }[] = []
      for (const { from, to } of view.visibleRanges) {
        syntaxTree(view.state).iterate({
          from,
          to,
          enter(node) {
            const headingDeco = headingDecos[node.name]
            if (headingDeco) {
              pending.push({ from: node.from, to: node.to, deco: headingDeco })
              return
            }
            if (node.name === "Task") {
              const marker = doc.sliceString(node.from, node.from + 3)
              if (marker === "[x]") {
                const textStart =
                  node.from + (doc.sliceString(node.from + 3, node.from + 4) === " " ? 4 : 3)
                if (textStart < node.to) {
                  pending.push({ from: textStart, to: node.to, deco: checkedTaskDeco })
                }
              }
              return
            }
            if (node.name === "HorizontalRule") return
            if (node.name === "Blockquote") {
              const firstLine = doc.lineAt(node.from).number
              const lastLine = doc.lineAt(node.to).number
              for (let ln = firstLine; ln <= lastLine; ln++) {
                const pos = doc.line(ln).from
                pending.push({ from: pos, to: pos, deco: blockquoteLine })
              }
            }
            if (node.name === "TableHeader") {
              const pos = doc.lineAt(node.from).from
              pending.push({ from: pos, to: pos, deco: tableHeaderLine })
            }
            if (node.name === "TableRow") {
              const pos = doc.lineAt(node.from).from
              pending.push({ from: pos, to: pos, deco: tableRowLine })
            }
            if (node.name === "TableDelimiter" && node.node.parent?.name === "Table") {
              const pos = doc.lineAt(node.from).from
              pending.push({ from: pos, to: pos, deco: tableDelimiterLine })
              return
            }
            if (node.name === "FencedCode") {
              const firstLine = doc.lineAt(node.from).number
              const lastLine = doc.lineAt(node.to).number
              for (let ln = firstLine; ln <= lastLine; ln++) {
                const lineStart = doc.line(ln).from
                if (firstLine === lastLine) {
                  pending.push({ from: lineStart, to: lineStart, deco: codeLineSingle })
                } else if (ln === firstLine) {
                  pending.push({ from: lineStart, to: lineStart, deco: codeLineFirst })
                } else if (ln === lastLine) {
                  pending.push({ from: lineStart, to: lineStart, deco: codeLineLast })
                } else {
                  pending.push({ from: lineStart, to: lineStart, deco: codeLineMid })
                }
              }
              return
            }
            if (node.name === "URL" && node.node.parent?.name !== "Link") {
              pending.push({ from: node.from, to: node.to, deco: autolinkDeco })
              return
            }
            const deco = nodeDecos[node.name]
            if (deco) {
              pending.push({ from: node.from, to: node.to, deco })
            }
          },
        })
      }
      pending.sort((a, b) => a.from - b.from || a.to - b.to)
      const builder = new RangeSetBuilder<Decoration>()
      for (const { from, to, deco } of pending) {
        builder.add(from, to, deco)
      }
      return builder.finish()
    }
  },
  { decorations: v => v.decorations },
)

function buildBlockWidgetDecos(state: import("@codemirror/state").EditorState) {
  const sel = state.selection
  const doc = state.doc
  // Collect decorations first, then sort — tree iteration order doesn't
  // guarantee monotonic `node.to` across sibling/nested nodes, which
  // RangeSetBuilder requires.
  const pending: { pos: number; deco: Decoration }[] = []
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === "Image") {
        let url = ""
        const cursor = node.node.cursor()
        if (cursor.firstChild()) {
          do {
            if (cursor.name === "URL") url = doc.sliceString(cursor.from, cursor.to)
          } while (cursor.nextSibling())
        }
        const full = doc.sliceString(node.from, node.to)
        const altMatch = full.match(/^!\[([^\]]*)\]/)
        const alt = altMatch ? altMatch[1] : ""
        if (url) {
          const resolved = state.facet(mdEditorConfig).resolveUrl(url)
          pending.push({
            pos: node.to,
            deco: Decoration.widget({ widget: new ImageWidget(resolved, alt), block: true, side: 1 }),
          })
        }
      }
      if (node.name === "Table") {
        // Only show widget when cursor is not inside the table
        const touched = sel.ranges.some(r => r.from <= node.to && node.from <= r.to)
        if (!touched) {
          const headers: CellData[] = []
          const rows: CellData[][] = []
          const cursor = node.node.cursor()
          if (cursor.firstChild()) {
            do {
              if (cursor.name === "TableHeader") {
                let child = cursor.node.firstChild
                while (child) {
                  if (child.name === "TableCell") headers.push(cellToSpans(child, doc))
                  child = child.nextSibling
                }
              }
              if (cursor.name === "TableRow") {
                const cells: CellData[] = []
                let child = cursor.node.firstChild
                while (child) {
                  if (child.name === "TableCell") cells.push(cellToSpans(child, doc))
                  child = child.nextSibling
                }
                rows.push(cells)
              }
            } while (cursor.nextSibling())
          }
          pending.push({
            pos: node.to,
            deco: Decoration.widget({
              widget: new TableWidget({ headers, rows }),
              block: true,
              side: 1,
            }),
          })
        }
        return
      }
      if (node.name === "WikiEmbed") {
        // Extract target text from WikiLinkTarget child
        const cursor = node.node.cursor()
        let target = ""
        if (cursor.firstChild()) {
          do {
            if (cursor.name === "WikiLinkTarget") {
              target = doc.sliceString(cursor.from, cursor.to)
            }
          } while (cursor.nextSibling())
        }
        pending.push({
          pos: node.to,
          deco: Decoration.widget({ widget: new EmbedWidget(target), block: true, side: 1 }),
        })
      }
    },
  })
  pending.sort((a, b) => a.pos - b.pos)
  const builder = new RangeSetBuilder<Decoration>()
  for (const { pos, deco } of pending) {
    builder.add(pos, pos, deco)
  }
  return builder.finish()
}

const blockWidgetField = StateField.define({
  create(state) {
    return buildBlockWidgetDecos(state)
  },
  update(decos, tr) {
    if (
      tr.docChanged ||
      tr.selection ||
      syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
      tr.state.facet(mdEditorConfig) !== tr.startState.facet(mdEditorConfig)
    ) {
      return buildBlockWidgetDecos(tr.state)
    }
    return decos.map(tr.changes)
  },
  provide: f => EditorView.decorations.from(f),
})

const theme = EditorView.theme({
  ".cm-md-heading": {
    fontWeight: "700",
    color: FG,
  },
  ".cm-md-heading1": { fontSize: "1.5em", lineHeight: "1.3" },
  ".cm-md-heading2": { fontSize: "1.3em", lineHeight: "1.3" },
  ".cm-md-heading3": { fontSize: "1.15em", lineHeight: "1.3" },
  ".cm-md-heading4": { fontSize: "1.05em", fontWeight: "600" },
  ".cm-md-heading5": { fontWeight: "600" },
  ".cm-md-heading6": { fontWeight: "600" },
  ".cm-md-strong": { fontWeight: "700" },
  ".cm-md-emphasis": { fontStyle: "italic" },
  ".cm-md-strikethrough": { textDecoration: "line-through" },
  ".cm-md-code": {
    fontFamily: MONO,
    fontSize: "0.85em",
    backgroundColor: CODE_BG,
    borderRadius: "3px",
    padding: "1px 3px",
  },
  ".cm-md-fenced-code": {
    backgroundColor: CODE_BG,
    fontFamily: MONO,
    fontSize: "0.875em",
    paddingLeft: "1rem",
    paddingRight: "1rem",
  },
  ".cm-md-fenced-code-first": {
    borderRadius: "0.5rem 0.5rem 0 0",
    paddingTop: "0.5rem",
  },
  ".cm-md-fenced-code-last": {
    borderRadius: "0 0 0.5rem 0.5rem",
    paddingBottom: "0.5rem",
  },
  ".cm-md-fenced-code-first.cm-md-fenced-code-last": {
    borderRadius: "0.5rem",
  },
  ".cm-md-code-comment": { color: codeColor("comment"), fontStyle: "italic" },
  ".cm-md-code-string": { color: codeColor("string") },
  ".cm-md-code-keyword": { color: codeColor("keyword") },
  ".cm-md-code-function": { color: codeColor("function") },
  ".cm-md-code-definition": { color: codeColor("definition") },
  ".cm-md-code-constant": { color: codeColor("constant") },
  ".cm-md-code-plain": { color: codeColor("plain") },
  ".cm-md-code-tag": { color: codeColor("tag") },
  ".cm-md-table-header": {
    fontWeight: "600",
  },
  ".cm-md-table-delimiter": {
    color: MUTED,
  },
  ".cm-md-table-wrapper": {
    padding: "0.5em 0",
    overflow: "auto",
  },
  ".cm-md-table": {
    borderCollapse: "collapse",
    width: "100%",
    fontSize: "0.9375em",
  },
  ".cm-md-table th, .cm-md-table td": {
    border: `1px solid ${BORDER}`,
    padding: "0.4em 0.75em",
    textAlign: "left",
  },
  ".cm-md-table th": {
    fontWeight: "600",
    backgroundColor: CODE_BG,
  },
  ".cm-md-link": {
    color: LINK,
    textDecoration: "underline",
    textDecorationColor: `color-mix(in oklab, ${LINK} 35%, transparent)`,
    cursor: "pointer",
  },
  ".cm-md-url": {
    color: MUTED,
    fontSize: "0.9em",
  },
  ".cm-md-marker": {
    color: MUTED,
  },
  ".cm-md-quote": {
    color: MUTED,
  },
  ".cm-md-task-checked": {
    textDecoration: "line-through",
    color: MUTED,
  },
  ".cm-md-blockquote": {
    borderLeft: `2px solid ${BORDER}`,
    paddingLeft: "0.75em",
  },
  ".cm-md-image-wrapper": {
    padding: "0.5em 0",
  },
  ".cm-md-image": {
    maxWidth: "100%",
    borderRadius: "0.5rem",
  },
  ".cm-md-wikilink": {
    color: LINK,
    cursor: "pointer",
  },
  ".cm-md-wikilink-target": {
    color: LINK,
  },
  ".cm-md-wikilink-alias": {
    color: LINK,
  },
  ".cm-md-wikiembed": {
    color: LINK,
  },
  ".cm-md-embed-wrapper": {
    padding: "0.5em 0",
  },
  ".cm-md-embed-wrapper .cm-md-embed-label": {
    display: "block",
    border: `1px solid ${BORDER}`,
    borderRadius: "0.5rem",
    padding: "0.75em 1em",
    color: MUTED,
    fontSize: "0.875em",
  },
  ".cm-md-hashtag": {
    color: LINK,
    backgroundColor: `color-mix(in oklab, ${LINK} 10%, transparent)`,
    borderRadius: "3px",
    padding: "1px 4px",
  },
  ".cm-md-hashtag-mark": {
    color: LINK,
  },
  ".cm-md-hashtag-name": {
    color: LINK,
  },
  ".cm-md-autolink": {
    color: LINK,
    textDecoration: "underline",
    textDecorationColor: `color-mix(in oklab, ${LINK} 35%, transparent)`,
    cursor: "pointer",
  },
  ".cm-md-highlight": {
    backgroundColor: "color-mix(in oklch, oklch(0.9 0.15 90) 50%, transparent)",
    borderRadius: "2px",
    padding: "1px 0",
  },
})

export function styling(): Extension {
  return [syntaxHighlighting(highlightStyle), extraStyling, blockWidgetField, theme]
}
