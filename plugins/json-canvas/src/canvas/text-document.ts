/**
 * The small, framework-free half of the markdown editor's TextDocument protocol that the canvas
 * needs without depending on the Markdown Editor plugin: an Emitter and LSP-style edit helpers.
 * Copied from plugins/markdown-editor/src/md-editor/{emitter,editor-base}.ts; the protocol types
 * themselves come from the registry's api.d.ts, so NodeTextBuffer stays assignable to
 * MdEditorView's `document` prop.
 */
import type { Disposable, Event, Position, TextEdit } from "../markdown-editor/api"

export type { Disposable, Event }

export class Emitter<T> {
  private listeners: Set<(e: T) => unknown> | undefined

  get event(): Event<T> {
    return listener => {
      ;(this.listeners ??= new Set()).add(listener)
      return { dispose: () => void this.listeners?.delete(listener) }
    }
  }

  fire(event: T): void {
    if (!this.listeners) return
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (e) {
        console.error(e)
      }
    }
  }

  dispose(): void {
    this.listeners?.clear()
    this.listeners = undefined
  }
}

/** Offset of a line/character position in `text` (clamped to the text). */
export function offsetAt(text: string, position: Position): number {
  let line = 0
  let offset = 0
  while (line < position.line) {
    const next = text.indexOf("\n", offset)
    if (next === -1) return text.length
    offset = next + 1
    line++
  }
  const lineEnd = text.indexOf("\n", offset)
  const end = lineEnd === -1 ? text.length : lineEnd
  return Math.min(offset + position.character, end)
}

/** Line/character position of an offset in `text`. */
export function positionAt(text: string, offset: number): Position {
  let line = 0
  let lineStart = 0
  for (;;) {
    const next = text.indexOf("\n", lineStart)
    if (next === -1 || next >= offset) break
    lineStart = next + 1
    line++
  }
  return { line, character: offset - lineStart }
}

/** Apply LSP-style edits: every range refers to the ORIGINAL text, ranges don't overlap. */
export function applyTextEdits(text: string, edits: readonly TextEdit[]): string {
  const resolved = edits
    .map(edit => ({ from: offsetAt(text, edit.range.start), to: offsetAt(text, edit.range.end), insert: edit.text }))
    .sort((a, b) => a.from - b.from || a.to - b.to)
  let out = ""
  let pos = 0
  for (const edit of resolved) {
    out += text.slice(pos, edit.from) + edit.insert
    pos = Math.max(pos, edit.to)
  }
  return out + text.slice(pos)
}

/** Whole-document replacement edit (for hosts that only know old and new text). */
export function replaceAllEdit(oldText: string, newText: string): TextEdit {
  return { range: { start: { line: 0, character: 0 }, end: positionAt(oldText, oldText.length) }, text: newText }
}
