import { syntaxTree } from "@codemirror/language"
import { type Extension, RangeSetBuilder } from "@codemirror/state"
import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view"
import type { SyntaxNodeRef } from "@lezer/common"
import { ACCENT, ACCENT_FG, BG, BORDER, CONTROL_BORDER, MUTED } from "./theme-vars"

const hideMark = Decoration.replace({})
const hideLineContent = Decoration.line({ class: "cm-md-hide-line" })

/** Marks that should never be hidden (always visible as part of their styling) */
const neverHide = new Set(["HashtagMark"])

/**
 * Node names that should be hidden when cursor is away (non-mark content nodes
 * that are part of link syntax, not display text).
 */
const hiddenContentNodes = new Set(["URL"])

/** Block-level nodes that stop the touch-target walk */
const blockNodes = new Set([
  "Document",
  "Paragraph",
  "ListItem",
  "List",
  "BulletList",
  "OrderedList",
])

const bulletMark = Decoration.mark({ class: "cm-md-bullet" })

class HRWidget extends WidgetType {
  eq() {
    return true
  }
  toDOM() {
    const span = document.createElement("span")
    span.className = "cm-md-hr-widget"
    return span
  }
}

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super()
  }
  eq(other: CheckboxWidget) {
    return this.checked === other.checked
  }
  toDOM(view: EditorView) {
    const span = document.createElement("span")
    span.className = this.checked ? "cm-md-checkbox cm-md-checkbox-checked" : "cm-md-checkbox"
    span.setAttribute("role", "checkbox")
    span.setAttribute("aria-checked", String(this.checked))
    span.textContent = "✓"
    let armed = false
    span.addEventListener("mousedown", e => {
      e.preventDefault()
      armed = true
      span.classList.add("cm-md-checkbox-pressed")
    })
    span.addEventListener("mouseup", () => {
      if (!armed) return
      armed = false
      span.classList.remove("cm-md-checkbox-pressed")
      const pos = view.posAtDOM(span)
      const newText = this.checked ? "[ ]" : "[x]"
      view.dispatch({ changes: { from: pos, to: pos + 3, insert: newText } })
    })
    span.addEventListener("mouseleave", () => {
      span.classList.remove("cm-md-checkbox-pressed")
    })
    span.addEventListener("mouseenter", () => {
      if (armed) span.classList.add("cm-md-checkbox-pressed")
    })
    return span
  }
}

// --- Core logic ---

function isTouched(view: EditorView, from: number, to: number): boolean {
  if (!view.hasFocus) return false
  for (const range of view.state.selection.ranges) {
    if (range.from <= to && from <= range.to) return true
  }
  return false
}

/** Is the cursor on the same line as this position? */
function isLineTouched(view: EditorView, pos: number): boolean {
  const line = view.state.doc.lineAt(pos)
  return isTouched(view, line.from, line.to)
}

/**
 * Check whether a node is an inline mark that should be hidden.
 * Convention: any leaf node whose name ends with "Mark" (except neverHide).
 */
function isInlineMark(node: SyntaxNodeRef): boolean {
  if (hiddenContentNodes.has(node.name)) return true
  if (!node.name.endsWith("Mark")) return false
  return !neverHide.has(node.name)
}

/**
 * Find the touch target for an inline mark — the nearest non-block ancestor.
 */
function findTouchTarget(node: SyntaxNodeRef): { from: number; to: number } | null {
  let cur = node.node.parent
  while (cur) {
    if (blockNodes.has(cur.name)) return null
    return { from: cur.from, to: cur.to }
  }
  return null
}

const hideRevealPlugin = ViewPlugin.fromClass(
  class {
    decorations = Decoration.none

    constructor(view: EditorView) {
      this.decorations = this.build(view)
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        update.focusChanged ||
        update.viewportChanged ||
        syntaxTree(update.state) !== syntaxTree(update.startState)
      ) {
        this.decorations = this.build(update.view)
      }
    }

    build(view: EditorView) {
      const builder = new RangeSetBuilder<Decoration>()
      const doc = view.state.doc
      for (const { from, to } of view.visibleRanges) {
        syntaxTree(view.state).iterate({
          from,
          to,
          enter(node) {
            // --- Heading marks: hide "# " (mark + space) when cursor is away ---
            if (node.name === "HeaderMark") {
              const spaceAfter =
                node.to < doc.length && doc.sliceString(node.to, node.to + 1) === " "
                  ? node.to + 1
                  : node.to
              if (!isLineTouched(view, node.from)) {
                builder.add(node.from, spaceAfter, hideMark)
              }
              return
            }

            // --- List markers: style "- " as bullet, or hide for task items ---
            // Reveal raw markdown when cursor is anywhere from line start through "- "
            if (node.name === "ListMark") {
              const isOrdered = node.node.parent?.parent?.name === "OrderedList"
              const hasTask = node.node.parent?.getChild("Task") != null
              const spaceAfter =
                node.to < doc.length && doc.sliceString(node.to, node.to + 1) === " "
                  ? node.to + 1
                  : node.to
              const lineStart = doc.lineAt(node.from).from
              if (!isOrdered && hasTask) {
                // Task items: hide "- " entirely — the checkbox replaces it
                if (!isTouched(view, lineStart, spaceAfter)) {
                  builder.add(node.from, spaceAfter, hideMark)
                }
              } else if (!isOrdered) {
                // Regular bullets: replace "-" with "•"
                if (!isTouched(view, lineStart, spaceAfter)) {
                  builder.add(node.from, node.to, bulletMark)
                }
              }
              return
            }

            // --- Task markers: replace [ ] / [x] with checkbox when cursor is away ---
            if (node.name === "TaskMarker") {
              // Reveal raw markdown when cursor is inside the [ ] / [x]
              if (!isTouched(view, node.from, node.to)) {
                const isChecked = doc.sliceString(node.from, node.to) === "[x]"
                builder.add(
                  node.from,
                  node.to,
                  Decoration.replace({ widget: new CheckboxWidget(isChecked) }),
                )
              }
              return
            }

            // --- Images: hide ![alt](url) text when cursor is away ---
            // The image widget (in styling.ts) renders below; we just hide the source text
            if (node.name === "Image") {
              if (!isLineTouched(view, node.from)) {
                builder.add(node.from, node.to, hideMark)
              }
              return
            }

            // --- Horizontal rule: replace "---" with rendered HR when cursor is away ---
            if (node.name === "HorizontalRule") {
              if (!isLineTouched(view, node.from)) {
                builder.add(node.from, node.to, Decoration.replace({ widget: new HRWidget() }))
              }
              return
            }

            // --- Quote marks: line-level touch target ---
            if (node.name === "QuoteMark") {
              if (!isLineTouched(view, node.from)) {
                // Hide the "> " (mark + space)
                const afterMark = node.to
                const spaceEnd =
                  afterMark < doc.length && doc.sliceString(afterMark, afterMark + 1) === " "
                    ? afterMark + 1
                    : afterMark
                builder.add(node.from, spaceEnd, hideMark)
              }
              return
            }

            // --- Tables: hide raw markdown when cursor is away ---
            if (node.name === "Table") {
              if (!isTouched(view, node.from, node.to)) {
                const firstLine = doc.lineAt(node.from).number
                const lastLine = doc.lineAt(node.to).number
                for (let ln = firstLine; ln <= lastLine; ln++) {
                  builder.add(doc.line(ln).from, doc.line(ln).from, hideLineContent)
                }
              }
              return false // don't descend into table children
            }

            // --- Wikilink target: hide when alias exists (only alias is display text) ---
            if (node.name === "WikiLinkTarget") {
              const hasAlias = node.node.parent?.getChild("WikiLinkAlias") != null
              if (hasAlias) {
                const target = findTouchTarget(node)
                if (target && !isTouched(view, target.from, target.to)) {
                  builder.add(node.from, node.to, hideMark)
                }
              }
              return
            }

            // --- Inline marks: convention-based hiding ---
            if (!isInlineMark(node)) return

            const target = findTouchTarget(node)
            if (!target) return

            if (!isTouched(view, target.from, target.to)) {
              builder.add(node.from, node.to, hideMark)
            }
          },
        })
      }
      return builder.finish()
    }
  },
  { decorations: v => v.decorations },
)

const hideRevealTheme = EditorView.theme({
  ".cm-md-hide-line": {
    display: "none",
  },
  ".cm-md-bullet, .cm-md-bullet *": {
    color: "transparent !important",
    position: "relative",
  },
  ".cm-md-bullet::after": {
    content: "'\\200B'",
    position: "absolute",
    left: "0",
    top: "50%",
    transform: "translate(25%, -50%)",
    width: "5px",
    height: "5px",
    borderRadius: "50%",
    backgroundColor: MUTED,
    pointerEvents: "none",
  },
  ".cm-md-hr-widget": {
    display: "inline-block",
    width: "100%",
    borderTop: `1px solid ${BORDER}`,
    verticalAlign: "middle",
  },
  ".cm-md-checkbox": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "1.1em",
    height: "1.1em",
    borderRadius: "4px",
    border: `1.5px solid ${CONTROL_BORDER}`,
    backgroundColor: BG,
    color: "transparent",
    verticalAlign: "0.05em",
    margin: "0",
    cursor: "pointer",
    fontSize: "0.8em",
    lineHeight: "1",
    userSelect: "none",
    transition: "background-color 0.15s, border-color 0.15s, transform 0.1s",
  },
  ".cm-md-checkbox-pressed": {
    filter: "brightness(0.85)",
  },
  ".cm-md-checkbox-checked": {
    backgroundColor: ACCENT,
    borderColor: ACCENT,
    color: ACCENT_FG,
  },
})

export function hideReveal(): Extension {
  return [hideRevealPlugin, hideRevealTheme]
}
