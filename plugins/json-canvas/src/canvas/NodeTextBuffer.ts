import type { TextDocument, TextDocumentChangeEvent, TextEdit } from "../markdown-editor/api"
import { applyTextEdits, Emitter, replaceAllEdit, type Event } from "./text-document"

/**
 * Observable text buffer for a single canvas text node.
 *
 * Implements the markdown editor's TextDocument protocol so the Markdown Editor plugin's
 * MdEditorView (via the registry) can subscribe to external changes and apply local edits.
 * The textarea fallback uses `replaceText`.
 */
export class NodeTextBuffer implements TextDocument {
  private _text: string
  private _version = 0
  private readonly _onDidChange = new Emitter<TextDocumentChangeEvent>()
  private _onEditorEdit?: (text: string) => void

  constructor(text: string) {
    this._text = text
  }

  get content(): string {
    return this._text
  }
  get version(): number {
    return this._version
  }
  get onDidChange(): Event<TextDocumentChangeEvent> {
    return this._onDidChange.event
  }

  /** Set callback for when the editor applies edits (used by CanvasDocument). */
  setOnEditorEdit(cb: (text: string) => void): void {
    this._onEditorEdit = cb
  }

  /** Called by the editor on local input: ranged edits against the current text. */
  applyEdits(edits: readonly TextEdit[]): void {
    if (edits.length === 0) return
    const next = applyTextEdits(this._text, edits)
    if (next === this._text) return
    this._text = next
    this._version++
    this._onEditorEdit?.(this._text)
  }

  /** Local whole-text edit (textarea fallback when the Markdown Editor isn't enabled). */
  replaceText(text: string): void {
    if (text === this._text) return
    this.applyEdits([replaceAllEdit(this._text, text)])
  }

  /** Called by CanvasDocument on external changes (file sync, undo/redo). */
  setFromExternal(text: string): void {
    if (text === this._text) return
    const edit = replaceAllEdit(this._text, text)
    this._text = text
    this._version++
    this._onDidChange.fire({ edits: [edit], document: this })
  }

  dispose(): void {
    this._onDidChange.dispose()
  }
}
