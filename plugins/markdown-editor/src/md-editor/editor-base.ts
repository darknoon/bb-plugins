import { Emitter, type Event } from "./emitter"

/**
 * A position in a text document.
 * - line: 0-indexed line number
 * - character: 0-indexed offset within the line, in UTF-16 code units
 */
export interface Position {
  readonly line: number
  readonly character: number
}

/** A range in a text document. Start is inclusive, end is exclusive. */
export interface Range {
  readonly start: Position
  readonly end: Position
}

export interface TextEdit {
  readonly range: Range
  readonly text: string
}

export interface TextDocumentChangeEvent {
  readonly edits: readonly TextEdit[]
  readonly document: TextDocument
}

/**
 * A text document that tracks edits by range.
 * Uses vscode-style Event<T> for change notification.
 */
export interface TextDocument {
  readonly content: string
  readonly version: number
  applyEdits(edits: readonly TextEdit[]): void
  readonly onDidChange: Event<TextDocumentChangeEvent>
}

/**
 * A structured document edited as typed data.
 * The host handles parse/serialize; the editor works with typed data.
 */
export interface JSONDocument<T> {
  readonly content: T
  readonly loaded: boolean
  readonly version: number
  update(content: T): void
  save(): Promise<void>
  readonly onDidChange: Event<T>
}

// ---- Helpers --------------------------------------------------------------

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

/**
 * Apply LSP-style edits: every range refers to the ORIGINAL text, ranges don't overlap.
 */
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

/**
 * In-memory TextDocument. `applyEdits` is the editor's write path; `replaceContent`
 * is for the host (file watcher, merge result) and fires the same change event.
 */
export class StringTextDocument implements TextDocument {
  private _content: string
  private _version = 0
  private readonly emitter = new Emitter<TextDocumentChangeEvent>()
  readonly onDidChange = this.emitter.event

  constructor(content = "") {
    this._content = content
  }

  get content(): string {
    return this._content
  }

  get version(): number {
    return this._version
  }

  applyEdits(edits: readonly TextEdit[]): void {
    if (edits.length === 0) return
    const next = applyTextEdits(this._content, edits)
    if (next === this._content) return
    this._content = next
    this._version++
    this.emitter.fire({ edits, document: this })
  }

  replaceContent(next: string): void {
    if (next === this._content) return
    const edit = replaceAllEdit(this._content, next)
    this._content = next
    this._version++
    this.emitter.fire({ edits: [edit], document: this })
  }

  dispose(): void {
    this.emitter.dispose()
  }
}
