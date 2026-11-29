import { type Text } from "@codemirror/state"
import { WidgetType } from "@codemirror/view"
import type { SyntaxNode } from "@lezer/common"

/** A segment of cell text with optional styling */
export interface CellSpan {
  text: string
  classes: string[]
}

export type CellData = CellSpan[]

export interface TableData {
  headers: CellData[]
  rows: CellData[][]
}

/** Map from lezer node names to CSS classes for inline formatting */
const inlineNodeClass: Record<string, string> = {
  StrongEmphasis: "cm-md-strong",
  Emphasis: "cm-md-emphasis",
  Strikethrough: "cm-md-strikethrough",
  InlineCode: "cm-md-code",
  Link: "cm-md-link",
}

/**
 * Walk a syntax subtree and produce styled spans for rendered display.
 * Generic: any node with children is recursed into. Leaf nodes whose name
 * ends with "Mark" are treated as markup and stripped. Everything else is
 * rendered as text. Formatting containers in `inlineNodeClass` add their
 * CSS class to descendants.
 */
export function cellToSpans(cellNode: SyntaxNode, doc: Text): CellSpan[] {
  const spans: CellSpan[] = []

  const visit = (node: SyntaxNode, activeClasses: string[]) => {
    // Skip markup marks (EmphasisMark, CodeMark, StrikethroughMark, LinkMark, etc.)
    if (node.name.endsWith("Mark")) return
    // Skip URL nodes inside links (not display text)
    if (node.name === "URL") return

    // If this node maps to a style class, add it and recurse
    const cls = inlineNodeClass[node.name]
    const classes = cls ? [...activeClasses, cls] : activeClasses

    // If node has children, recurse — picking up plain text gaps between children
    if (node.firstChild) {
      let childPos = node.from
      let child: SyntaxNode | null = node.firstChild
      while (child) {
        if (child.from > childPos) {
          const text = doc.sliceString(childPos, child.from)
          if (text) spans.push({ text, classes })
        }
        visit(child, classes)
        childPos = child.to
        child = child.nextSibling
      }
      if (childPos < node.to) {
        const text = doc.sliceString(childPos, node.to)
        if (text) spans.push({ text, classes })
      }
      return
    }

    // Leaf node — emit as text
    const text = doc.sliceString(node.from, node.to)
    if (text) spans.push({ text, classes })
  }

  visit(cellNode, [])

  // If nothing was produced, use raw text
  if (spans.length === 0) {
    const text = doc.sliceString(cellNode.from, cellNode.to).trim()
    if (text) spans.push({ text, classes: [] })
  }

  return spans
}

function cellDataKey(cell: CellData): string {
  return cell.map(s => `${s.classes.join(",")}:${s.text}`).join("\0")
}

export class TableWidget extends WidgetType {
  constructor(readonly data: TableData) {
    super()
  }

  eq(other: TableWidget) {
    const a = this.data
    const b = other.data
    if (a.headers.length !== b.headers.length || a.rows.length !== b.rows.length) return false
    if (a.headers.some((h, i) => cellDataKey(h) !== cellDataKey(b.headers[i]))) return false
    return a.rows.every(
      (row, i) =>
        row.length === b.rows[i].length &&
        row.every((c, j) => cellDataKey(c) === cellDataKey(b.rows[i][j])),
    )
  }

  toDOM() {
    const table = document.createElement("table")
    table.className = "cm-md-table"

    const thead = document.createElement("thead")
    const headerRow = document.createElement("tr")
    for (const cell of this.data.headers) {
      const th = document.createElement("th")
      this.renderCell(th, cell)
      headerRow.appendChild(th)
    }
    thead.appendChild(headerRow)
    table.appendChild(thead)

    const tbody = document.createElement("tbody")
    for (const row of this.data.rows) {
      const tr = document.createElement("tr")
      for (const cell of row) {
        const td = document.createElement("td")
        this.renderCell(td, cell)
        tr.appendChild(td)
      }
      tbody.appendChild(tr)
    }
    table.appendChild(tbody)

    const wrapper = document.createElement("div")
    wrapper.className = "cm-md-table-wrapper"
    wrapper.appendChild(table)
    return wrapper
  }

  private renderCell(el: HTMLElement, spans: CellSpan[]) {
    for (const span of spans) {
      if (span.classes.length === 0) {
        el.appendChild(document.createTextNode(span.text))
      } else {
        const s = document.createElement("span")
        s.className = span.classes.join(" ")
        s.textContent = span.text
        el.appendChild(s)
      }
    }
  }

  ignoreEvent() {
    return false
  }
}
