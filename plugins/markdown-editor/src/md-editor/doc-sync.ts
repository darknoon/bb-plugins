import { Annotation, ChangeSet, type Extension, type Text, Transaction } from "@codemirror/state"
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view"
import type { TextDocument, TextEdit } from "./editor-base"
import { diffText } from "./text-diff"

/**
 * Two-way incremental sync between an EditorView and a TextDocument.
 *
 *  - editor → document: each CodeMirror change becomes ranged TextEdits (positions in the
 *    pre-change document), never a whole-document replace.
 *  - document → editor: the new content is diffed against the editor and only the changed
 *    spans are dispatched, outside undo history, with the scroll position anchored — so
 *    the cursor, selection, and viewport stay where they were.
 */

/** Marks transactions that came from the document (so they aren't echoed back). */
export const externalSync = Annotation.define<boolean>()

/** Convert a ChangeSet (against `startDoc`) into LSP-style edits on the original text. */
export function changesToTextEdits(changes: ChangeSet, startDoc: Text): TextEdit[] {
  const edits: TextEdit[] = []
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const startLine = startDoc.lineAt(fromA)
    const endLine = startDoc.lineAt(toA)
    edits.push({
      range: {
        start: { line: startLine.number - 1, character: fromA - startLine.from },
        end: { line: endLine.number - 1, character: toA - endLine.from },
      },
      text: inserted.toString(),
    })
  })
  return edits
}

/**
 * Bring the editor to `text` with minimal changes. Not added to undo history; selection
 * is mapped through the changes; the scroll position is anchored to the top visible line.
 * Returns whether anything changed.
 */
export function applyExternalText(view: EditorView, text: string): boolean {
  const current = view.state.doc.toString()
  if (current === text) return false
  const diff = diffText(current, text)
  if (diff.length === 0) return false
  const changes = ChangeSet.of(diff, view.state.doc.length)
  let scroll = null
  try {
    scroll = view.scrollSnapshot().map(changes)
  } catch {
    scroll = null
  }
  view.dispatch({
    changes,
    annotations: [Transaction.addToHistory.of(false), externalSync.of(true), Transaction.remote.of(true)],
    ...(scroll ? { effects: scroll } : {}),
  })
  return true
}

/** CodeMirror extension that keeps the view and `doc` in sync (see module comment). */
export function textDocumentSync(doc: TextDocument): Extension {
  return ViewPlugin.define(view => {
    const sub = doc.onDidChange(() => {
      if (doc.content === view.state.doc.toString()) return
      applyExternalText(view, doc.content)
    })
    // The document may have moved on between state creation and plugin init.
    if (doc.content !== view.state.doc.toString()) queueMicrotask(() => applyExternalText(view, doc.content))
    return {
      update(update: ViewUpdate) {
        if (!update.docChanged) return
        // Walk transactions so external-sync ones are skipped even when batched.
        for (const tr of update.transactions) {
          if (!tr.docChanged || tr.annotation(externalSync)) continue
          const edits = changesToTextEdits(tr.changes, tr.startState.doc)
          if (edits.length > 0) doc.applyEdits(edits)
        }
      },
      destroy() {
        sub.dispose()
      },
    }
  })
}
