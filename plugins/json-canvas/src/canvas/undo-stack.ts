/** Generic undo/redo stack for snapshot-based editors. */

const MAX_UNDO_DEPTH = 100

export class UndoStack<T> {
  private _undoStack: T[] = []
  private _redoStack: T[] = []

  /** Call BEFORE applying a change — pushes current state for later undo. */
  push(state: T): void {
    this._undoStack.push(state)
    if (this._undoStack.length > MAX_UNDO_DEPTH) {
      this._undoStack.shift()
    }
    // New edits invalidate the redo stack
    this._redoStack = []
  }

  /** Pop the previous state (for undo). Returns undefined if stack is empty. */
  undo(currentState: T): T | undefined {
    const prev = this._undoStack.pop()
    if (!prev) return undefined
    this._redoStack.push(currentState)
    return prev
  }

  /** Pop the next state (for redo). Returns undefined if stack is empty. */
  redo(currentState: T): T | undefined {
    const next = this._redoStack.pop()
    if (!next) return undefined
    this._undoStack.push(currentState)
    return next
  }

  get canUndo(): boolean {
    return this._undoStack.length > 0
  }

  get canRedo(): boolean {
    return this._redoStack.length > 0
  }

  clear(): void {
    this._undoStack = []
    this._redoStack = []
  }
}
