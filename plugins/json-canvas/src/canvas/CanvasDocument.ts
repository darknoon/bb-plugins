/**
 * Parsed document model for .canvas files.
 *
 *   doc-session (bb)  — draft text, autosave, external-change merge
 *       ↓ text                     ↑ setText
 *   CanvasDocument    — parsed state, undo, per-node text buffers, stable serialization
 *       ↓
 *   CanvasEditor      — selection, drag, zoom, rendering
 *
 * Saving is entirely the session's job: every edit hands it the re-serialized text and the
 * session debounces the write. External changes arrive through applyExternal and replace the
 * parsed state in place (React keys are node ids, so selection and viewport survive).
 */

import { Emitter } from "./text-document"
import { UndoStack } from "./undo-stack"
import { NodeTextBuffer } from "./NodeTextBuffer"
import {
  detectFormat,
  OBSIDIAN_FORMAT,
  serializeCanvas,
  tryParseCanvas,
  type CanvasData,
  type CanvasFormat,
  type CanvasNode,
} from "./types"

export interface CanvasDocumentState {
  canvas: CanvasData
  loaded: boolean
  /** Set when the file on disk is not valid canvas JSON; editing is disabled until it is. */
  parseError: string | null
  /** Incremented on each edit or external change. */
  version: number
}

export interface CanvasTextSink {
  setText(text: string): void
}

export class CanvasDocument {
  private _canvas: CanvasData = { nodes: [], edges: [] }
  private _format: CanvasFormat = OBSIDIAN_FORMAT
  private _text = ""
  private _loaded = false
  private _parseError: string | null = null
  private _version = 0
  private _textEditPending = false
  private _state: CanvasDocumentState

  private readonly _textBuffers = new Map<string, NodeTextBuffer>()
  private readonly _undoStack = new UndoStack<CanvasData>()
  private readonly _onDidChange = new Emitter<void>()
  readonly onDidChange = this._onDidChange.event

  constructor(private readonly _sink: CanvasTextSink) {
    this._state = this._buildState()
  }

  get canvas(): CanvasData {
    return this._canvas
  }
  get text(): string {
    return this._text
  }
  get canUndo(): boolean {
    return this._undoStack.canUndo
  }
  get canRedo(): boolean {
    return this._undoStack.canRedo
  }
  get editable(): boolean {
    return this._loaded && this._parseError === null
  }

  /** Stable reference — only changes when _notify() is called. */
  getState(): CanvasDocumentState {
    return this._state
  }

  getTextBuffer(nodeId: string): NodeTextBuffer | undefined {
    return this._textBuffers.get(nodeId)
  }

  // ---------------------------------------------------------------------------
  // Text in (first load, external change, merge result)
  // ---------------------------------------------------------------------------

  /** Replace state from file text. No-op when the text is what we last produced. */
  applyExternal(text: string): void {
    if (this._loaded && text === this._text && this._parseError === null) return
    const parsed = tryParseCanvas(text)
    this._loaded = true
    this._text = text
    if (!parsed) {
      this._parseError = "This file is not valid JSON Canvas. Fix it on disk to keep editing."
      this._version++
      this._notify()
      return
    }
    this._parseError = null
    this._format = detectFormat(text)
    this._canvas = parsed
    // Snapshots predate the external change; undoing into them would revert someone else's edit.
    this._undoStack.clear()
    this._syncTextBuffers(parsed)
    this._version++
    this._notify()
  }

  // ---------------------------------------------------------------------------
  // Edits
  // ---------------------------------------------------------------------------

  applyEdit(fn: (data: CanvasData) => CanvasData): void {
    if (!this.editable) return
    const updated = fn(this._canvas)
    if (updated === this._canvas) return
    this._undoStack.push(this._canvas)
    this._apply(updated)
  }

  updateNode(id: string, update: Partial<CanvasNode>): void {
    this.updateNodes(new Set([id]), update)
  }

  updateNodes(ids: Set<string>, update: Partial<CanvasNode>): void {
    if (ids.size === 0) return
    this.applyEdit(data => ({
      ...data,
      nodes: data.nodes.map(n => {
        if (!ids.has(n.id)) return n
        const next = { ...n, ...update }
        for (const k of Object.keys(update)) if (update[k] === undefined) delete next[k]
        return next
      }),
    }))
  }

  addNode(node: CanvasNode): CanvasNode {
    this.applyEdit(data => ({ ...data, nodes: [...data.nodes, node] }))
    return node
  }

  deleteNodes(ids: Set<string>): void {
    if (ids.size === 0) return
    this.applyEdit(data => ({
      ...data,
      nodes: data.nodes.filter(n => !ids.has(n.id)),
      edges: data.edges.filter(e => !ids.has(e.fromNode) && !ids.has(e.toNode)),
    }))
  }

  /** Mark the start of a text-editing session: its first keystroke becomes one undo step. */
  beginTextEdit(): void {
    this._textEditPending = true
  }

  /**
   * Fast path for keystrokes in a text node. Updates the canvas immutably and hands the
   * session new text, but does not re-render React (the editor already shows it).
   */
  updateNodeText(id: string, text: string): void {
    if (!this.editable) return
    const node = this._canvas.nodes.find(n => n.id === id)
    if (!node || node.text === text) return
    if (this._textEditPending) {
      this._undoStack.push(this._canvas)
      this._textEditPending = false
    }
    this._canvas = {
      ...this._canvas,
      nodes: this._canvas.nodes.map(n => (n.id === id ? { ...n, text } : n)),
    }
    this._emitText()
  }

  // ---------------------------------------------------------------------------
  // Undo / Redo
  // ---------------------------------------------------------------------------

  undo(): boolean {
    if (!this.editable) return false
    const prev = this._undoStack.undo(this._canvas)
    if (!prev) return false
    this._apply(prev)
    return true
  }

  redo(): boolean {
    if (!this.editable) return false
    const next = this._undoStack.redo(this._canvas)
    if (!next) return false
    this._apply(next)
    return true
  }

  dispose(): void {
    this._onDidChange.dispose()
    for (const b of this._textBuffers.values()) b.dispose()
    this._textBuffers.clear()
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private _apply(data: CanvasData): void {
    this._canvas = data
    this._emitText()
    this._syncTextBuffers(data)
    this._version++
    this._notify()
  }

  private _emitText(): void {
    const text = serializeCanvas(this._canvas, this._format)
    if (text === this._text) return
    this._text = text
    this._sink.setText(text)
  }

  private _syncTextBuffers(data: CanvasData): void {
    const seen = new Set<string>()
    for (const node of data.nodes) {
      if (node.type !== "text") continue
      const text = typeof node.text === "string" ? node.text : ""
      seen.add(node.id)
      const existing = this._textBuffers.get(node.id)
      if (existing) {
        existing.setFromExternal(text)
      } else {
        const id = node.id
        const buf = new NodeTextBuffer(text)
        buf.setOnEditorEdit(t => this.updateNodeText(id, t))
        this._textBuffers.set(id, buf)
      }
    }
    for (const [id, buf] of this._textBuffers) {
      if (!seen.has(id)) {
        buf.dispose()
        this._textBuffers.delete(id)
      }
    }
  }

  private _buildState(): CanvasDocumentState {
    return {
      canvas: this._canvas,
      loaded: this._loaded,
      parseError: this._parseError,
      version: this._version,
    }
  }

  private _notify(): void {
    this._state = this._buildState()
    this._onDidChange.fire()
  }
}
