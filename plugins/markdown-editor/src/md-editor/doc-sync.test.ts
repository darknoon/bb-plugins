// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { EditorState, EditorSelection } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { history, undo, undoDepth } from "@codemirror/commands"
import { StringTextDocument, type TextEdit } from "./editor-base"
import { applyExternalText, textDocumentSync } from "./doc-sync"
import { applyChanges, diffText } from "./text-diff"

function setup(text: string) {
  const doc = new StringTextDocument(text)
  const events: (readonly TextEdit[])[] = []
  doc.onDidChange(e => events.push(e.edits))
  const view = new EditorView({
    state: EditorState.create({ doc: text, extensions: [history(), textDocumentSync(doc)] }),
    parent: document.body,
  })
  return { doc, view, events }
}

describe("diffText", () => {
  it("round-trips and keeps edits local", () => {
    const a = "one\ntwo\nthree\nfour\nfive\n"
    const b = "ONE\ntwo\nthree\nfour\nfive!\n"
    const changes = diffText(a, b)
    expect(applyChanges(a, changes)).toBe(b)
    expect(changes).toEqual([
      { from: 0, to: 3, insert: "ONE" },
      { from: 23, to: 23, insert: "!" },
    ])
  })
  it("handles random edits", () => {
    let seed = 7
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n)
    for (let i = 0; i < 200; i++) {
      const lines = Array.from({ length: 1 + rand(12) }, () => "x".repeat(rand(5)) + "ab".slice(rand(2)))
      const a = lines.join("\n")
      const mutated = lines.map(l => (rand(4) === 0 ? l + "Z" : l)).filter(() => rand(6) !== 0)
      if (rand(3) === 0) mutated.splice(rand(mutated.length + 1), 0, "new")
      const b = mutated.join("\n")
      expect(applyChanges(a, diffText(a, b))).toBe(b)
    }
  })
})

describe("editor → document", () => {
  it("emits ranged edits, not whole-document replaces", () => {
    const { doc, view, events } = setup("# Title\n\nhello world\n")
    view.dispatch({ changes: { from: 14, insert: "," } })
    expect(doc.content).toBe("# Title\n\nhello, world\n")
    expect(events).toEqual([[{ range: { start: { line: 2, character: 5 }, end: { line: 2, character: 5 } }, text: "," }]])
  })
  it("maps multi-range changes to original positions", () => {
    const { doc, view, events } = setup("a\nb\nc\n")
    view.dispatch({
      changes: [
        { from: 0, to: 1, insert: "A" },
        { from: 4, to: 5, insert: "C" },
      ],
    })
    expect(doc.content).toBe("A\nb\nC\n")
    expect(events[0]).toHaveLength(2)
    expect(events[0][1].range.start).toEqual({ line: 2, character: 0 })
  })
})

describe("document → editor", () => {
  it("applies only the changed spans, keeps the cursor, and stays out of undo history", () => {
    const text = "first line\n\nThe cursor sits here.\n\nlast line\n"
    const { doc, view } = setup(text)
    const cursor = text.indexOf("sits") + 2
    view.dispatch({ selection: EditorSelection.cursor(cursor) })
    view.dispatch({ changes: { from: cursor, insert: "X" } }) // a user edit, undoable
    expect(undoDepth(view.state)).toBe(1)
    const head = view.state.selection.main.head

    doc.replaceContent("INSERTED\n" + doc.content.replace("last line", "last line (edited)"))
    expect(view.state.doc.toString()).toBe(doc.content)
    // The cursor moved by exactly the insertion above it.
    expect(view.state.selection.main.head).toBe(head + "INSERTED\n".length)
    // External change isn't undoable; undo removes the user's X only.
    expect(undoDepth(view.state)).toBe(1)
    undo(view)
    expect(view.state.doc.toString()).toBe("INSERTED\n" + text.replace("last line", "last line (edited)"))
  })

  it("does not echo external changes back into the document", () => {
    const { doc, view, events } = setup("a\n")
    doc.replaceContent("a\nb\n")
    expect(events).toHaveLength(1) // only the replaceContent event itself
    expect(view.state.doc.toString()).toBe("a\nb\n")
  })

  it("applyExternalText is a no-op when equal", () => {
    const { view } = setup("same")
    expect(applyExternalText(view, "same")).toBe(false)
  })
})
