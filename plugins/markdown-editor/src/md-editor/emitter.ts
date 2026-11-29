// Vendored from Dave packages/base (Emitter/Event/Disposable only).

export interface Disposable {
  dispose(): void
}

/** A value with a change event. Use for cached/reactive data. */
export interface IValueWithChangeEvent<T> {
  readonly onDidChange: Event<void>
  get value(): T
}

/** Async value state — loading, error, or success with data. */
export type AsyncValue<T> =
  | { status: "loading" }
  | { status: "error"; error: Error }
  | { status: "success"; data: T }

export interface Event<T> {
  (listener: (e: T) => any): Disposable
}

export interface EmitterOptions {
  onFirstListener?: () => void
  onLastListener?: () => void
}

export class Emitter<T> {
  private listeners: Set<(e: T) => any> | undefined
  private _options?: EmitterOptions

  constructor(options?: EmitterOptions) {
    this._options = options
  }

  get event(): Event<T> {
    return listener => {
      if (!this.listeners) this.listeners = new Set()
      const wasEmpty = this.listeners.size === 0
      this.listeners.add(listener)
      if (this._options?.onFirstListener && wasEmpty) {
        this._options.onFirstListener()
      }
      return {
        dispose: () => {
          this.listeners?.delete(listener)
          if (this._options?.onLastListener && this.listeners?.size === 0) {
            this._options.onLastListener()
          }
        },
      }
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

  get size(): number {
    return this.listeners?.size ?? 0
  }

  dispose(): void {
    this.listeners?.clear()
    this.listeners = undefined
  }
}
