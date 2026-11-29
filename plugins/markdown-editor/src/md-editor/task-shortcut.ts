import { type Extension } from "@codemirror/state"
import { EditorView } from "@codemirror/view"

/**
 * Typing `[ ] ` or `[x] ` at the start of a line auto-inserts `- ` before
 * the bracket to produce a valid GFM task list item.
 */
export function taskShortcut(): Extension {
  return EditorView.inputHandler.of((view, from, to, inserted) => {
    if (inserted !== " ") return false

    const line = view.state.doc.lineAt(from)
    const before = view.state.sliceDoc(line.from, from)
    const trimmed = before.trimStart()

    if (trimmed !== "[ ]" && trimmed !== "[x]") return false

    const indent = before.slice(0, before.length - trimmed.length)
    const newText = `${indent}- ${trimmed} `
    view.dispatch({
      changes: { from: line.from, to, insert: newText },
      selection: { anchor: line.from + newText.length },
    })
    return true
  })
}
