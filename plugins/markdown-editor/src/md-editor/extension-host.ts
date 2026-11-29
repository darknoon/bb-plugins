import type { Extension } from "@codemirror/state"
import { Emitter, type Disposable } from "./emitter"

/**
 * Extensions contributed at runtime (the cross-plugin registry's `registerExtension`).
 * Every MdEditorView puts `extensionHost.extensions` in its own Compartment and reconfigures
 * it on `onDidChange`, so adding or removing an extension updates open editors in place.
 */
export class ExtensionHost {
  private readonly entries = new Map<symbol, { id: string | undefined; extension: Extension }>()
  private readonly emitter = new Emitter<void>()
  readonly onDidChange = this.emitter.event
  private cached: Extension[] | null = null

  get extensions(): readonly Extension[] {
    return (this.cached ??= [...this.entries.values()].map(e => e.extension))
  }

  /** Add an extension; an `id` that is already registered is replaced (keeps reloads idempotent). */
  add(extension: Extension, id?: string): Disposable {
    if (id !== undefined) {
      for (const [key, entry] of this.entries) if (entry.id === id) this.entries.delete(key)
    }
    const key = Symbol(id ?? "extension")
    this.entries.set(key, { id, extension })
    this.changed()
    let disposed = false
    return {
      dispose: () => {
        if (disposed) return
        disposed = true
        if (this.entries.delete(key)) this.changed()
      },
    }
  }

  clear(): void {
    if (this.entries.size === 0) return
    this.entries.clear()
    this.changed()
  }

  private changed() {
    this.cached = null
    this.emitter.fire()
  }
}

/** The host every MdEditorView in this bundle follows. */
export const extensionHost = new ExtensionHost()
