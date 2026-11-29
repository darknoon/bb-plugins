import type {
  DocExternalChange,
  DocMerge,
  DocReadResult,
  DocSaveState,
  DocStatus,
  DocWriteResult,
} from "./contract"
import { textMerge } from "./merge"

/**
 * Framework-free live-file session (the state machine behind `useDocSession`).
 *
 *  - `base`  = last content known to be on disk (+ sha256).
 *  - `draft` = what the user sees.
 *  - Snapshots from disk arrive via `receive` (the RPC query refreshes whenever the server's
 *    watcher invalidates it). Clean draft → take theirs; dirty → `merge(base, mine, theirs)`;
 *    null → conflict.
 *  - Writes are compare-and-swap on base.sha256. A sha mismatch re-reads and runs the same
 *    merge path, then retries.
 */

export interface DocSessionIO {
  write(content: string, expectedSha256: string | null): Promise<DocWriteResult>
  read(): Promise<DocReadResult>
}

export interface DocSessionSnapshot {
  status: DocStatus
  saveState: DocSaveState
  error: string | null
  text: string
  previewBaseUrl: string | null
}

export interface DocSessionControllerOptions {
  autosaveMs?: number
  merge?: DocMerge
  /** Retry delay after a failed write. Default 3000. */
  retryMs?: number
}

const OWN_ECHO_TTL_MS = 3000
const MISSING_RE = /\bENOENT\b|does not exist|not found|no such file/i

export function isMissingError(message: string): boolean {
  return MISSING_RE.test(message)
}

export class DocSessionController {
  autosaveMs: number
  merge: DocMerge
  io: DocSessionIO | null = null

  private retryMs: number
  private base: { content: string; sha256: string } | null = null
  /** Disk snapshot we couldn't merge into the draft. */
  private theirs: DocReadResult | null = null
  private draft = ""
  private status: DocStatus = "loading"
  private error: string | null = null
  private writeError: string | null = null
  private previewBaseUrl: string | null = null
  private inFlight: string | null = null
  private deferred: DocReadResult | null = null
  /** Hashes of content this session wrote recently; their echoes are ignored. */
  private ownShas: { sha256: string; at: number }[] = []
  private saving: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private snapshot: DocSessionSnapshot
  private listeners = new Set<() => void>()
  private externalListeners = new Set<(change: DocExternalChange) => void>()

  constructor(options: DocSessionControllerOptions = {}) {
    this.autosaveMs = options.autosaveMs ?? 500
    this.merge = options.merge ?? textMerge
    this.retryMs = options.retryMs ?? 3000
    this.snapshot = this.computeSnapshot()
  }

  // ---- observation -------------------------------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): DocSessionSnapshot => this.snapshot

  onExternalChange = (listener: (change: DocExternalChange) => void): (() => void) => {
    this.externalListeners.add(listener)
    return () => this.externalListeners.delete(listener)
  }

  get text(): string {
    return this.draft
  }

  get dirty(): boolean {
    return this.base !== null && this.draft !== this.base.content
  }

  private computeSnapshot(): DocSessionSnapshot {
    let saveState: DocSaveState
    if (this.theirs !== null) saveState = "conflict"
    else if (this.inFlight !== null) saveState = "saving"
    else if (this.writeError !== null) saveState = "error"
    else if (this.dirty) saveState = "dirty"
    else saveState = "saved"
    return {
      status: this.status,
      saveState,
      error: this.error ?? this.writeError,
      text: this.draft,
      previewBaseUrl: this.previewBaseUrl,
    }
  }

  private emit() {
    const next = this.computeSnapshot()
    const prev = this.snapshot
    if (
      prev.status === next.status &&
      prev.saveState === next.saveState &&
      prev.error === next.error &&
      prev.text === next.text &&
      prev.previewBaseUrl === next.previewBaseUrl
    )
      return
    this.snapshot = next
    for (const listener of this.listeners) listener()
  }

  private applyExternal(next: string) {
    const previous = this.draft
    if (previous === next) return
    this.draft = next
    for (const listener of this.externalListeners) listener({ previous, next })
  }

  // ---- inputs from disk --------------------------------------------------

  /** A fresh read of the file (initial load, or after the watcher fired). */
  receive(snapshot: DocReadResult): void {
    if (this.disposed) return
    this.previewBaseUrl = snapshot.previewBaseUrl
    const wasUnavailable = this.status !== "ready"
    this.status = "ready"
    this.error = null
    const base = this.base
    if (base === null) {
      this.base = { content: snapshot.content, sha256: snapshot.sha256 }
      this.applyExternal(snapshot.content)
      return this.emit()
    }
    if (snapshot.sha256 === base.sha256 && this.theirs === null) return this.emit()
    if (this.isOwnEcho(snapshot.sha256) && this.theirs === null) return this.emit()
    if (this.inFlight !== null) {
      // Our own write echoing back, or a racing external edit. Let the write settle
      // (its result tells us which), then reconsider.
      if (snapshot.content !== this.inFlight) this.deferred = snapshot
      return this.emit()
    }
    this.integrate(snapshot, wasUnavailable)
    this.emit()
  }

  private integrate(snapshot: DocReadResult, _wasUnavailable = false) {
    const base = this.base!
    const theirs = snapshot.content
    if (this.draft === theirs) {
      this.base = { content: theirs, sha256: snapshot.sha256 }
      this.theirs = null
      return
    }
    if (this.draft === base.content && this.theirs === null) {
      this.base = { content: theirs, sha256: snapshot.sha256 }
      this.applyExternal(theirs)
      return
    }
    const merged = this.merge(base.content, this.draft, theirs)
    if (merged === null) {
      this.theirs = snapshot
      this.clearTimer()
      return
    }
    this.theirs = null
    this.base = { content: theirs, sha256: snapshot.sha256 }
    this.applyExternal(merged)
    if (this.dirty) this.schedule()
  }

  /** The latest read failed (null clears). ENOENT-like messages mean the file is gone. */
  receiveError(message: string | null): void {
    if (this.disposed) return
    if (message === null) {
      if (this.status === "missing" || this.status === "error") {
        this.status = this.base === null ? "loading" : "ready"
        this.error = null
        this.emit()
      }
      return
    }
    if (isMissingError(message)) {
      this.status = "missing"
      this.error = null
      this.clearTimer()
    } else {
      this.status = this.base === null ? "error" : this.status
      this.error = message
    }
    this.emit()
  }

  // ---- inputs from the editor -------------------------------------------

  setText = (next: string): void => {
    if (this.disposed || next === this.draft) return
    this.draft = next
    this.writeError = null
    if (this.theirs !== null) {
      // Still conflicting; keep the user's text but don't autosave over disk.
    } else if (this.dirty) this.schedule()
    this.emit()
  }

  flush = async (): Promise<void> => {
    this.clearTimer()
    if (this.saving) {
      await this.saving
      if (this.dirty && this.canWrite()) return this.flush()
      return
    }
    if (!this.dirty || !this.canWrite()) return
    this.saving = this.runSaves().finally(() => {
      this.saving = null
      this.emit()
    })
    return this.saving
  }

  resolveConflict = async (choice: "mine" | "theirs"): Promise<void> => {
    const theirs = this.theirs
    if (choice === "theirs") {
      if (theirs === null) return
      this.theirs = null
      this.base = { content: theirs.content, sha256: theirs.sha256 }
      this.applyExternal(theirs.content)
      this.emit()
      return
    }
    // Keep mine: write the draft over whatever is on disk now.
    if (theirs !== null) {
      this.theirs = null
      this.base = { content: theirs.content, sha256: theirs.sha256 }
    } else if (this.status === "missing" && this.base !== null) {
      // Recreate a deleted file.
      this.base = { content: "\u0000missing", sha256: "" }
      this.status = "ready"
    }
    this.emit()
    await this.flush()
  }

  dispose(): void {
    this.disposed = true
    this.clearTimer()
    this.listeners.clear()
    this.externalListeners.clear()
  }

  // ---- internals ---------------------------------------------------------

  /**
   * A snapshot carrying content this session wrote moments ago is a stale echo of our
   * own write (the read raced a later write). Time-bounded so that a genuine external
   * revert to an earlier version (git checkout, an agent undo) still lands.
   */
  private isOwnEcho(sha256: string): boolean {
    const cutoff = Date.now() - OWN_ECHO_TTL_MS
    this.ownShas = this.ownShas.filter(entry => entry.at >= cutoff)
    return this.ownShas.some(entry => entry.sha256 === sha256)
  }

  private canWrite(): boolean {
    return this.io !== null && this.base !== null && this.theirs === null && this.status !== "missing"
  }

  private schedule() {
    this.clearTimer()
    if (this.disposed) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, this.autosaveMs)
  }

  private clearTimer() {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }

  private async runSaves(): Promise<void> {
    let conflictRetries = 0
    while (this.dirty && this.canWrite()) {
      const base = this.base!
      const content = this.draft
      this.inFlight = content
      this.emit()
      let result: DocWriteResult
      try {
        result = await this.io!.write(content, base.sha256 === "" ? null : base.sha256)
      } catch (error) {
        this.inFlight = null
        this.writeError = error instanceof Error ? error.message : String(error)
        if (!this.disposed) {
          this.clearTimer()
          this.timer = setTimeout(() => {
            this.timer = null
            this.writeError = null
            void this.flush()
          }, this.retryMs)
        }
        return
      }
      this.inFlight = null
      if (result.outcome === "written") {
        this.base = { content, sha256: result.sha256 }
        this.ownShas.push({ sha256: result.sha256, at: Date.now() })
        if (this.ownShas.length > 20) this.ownShas.shift()
        this.writeError = null
        const deferred = this.deferred
        this.deferred = null
        // A snapshot that arrived mid-write and isn't one of ours is newer than this
        // write (an older external edit would have failed the CAS instead).
        if (deferred && !this.isOwnEcho(deferred.sha256)) this.integrate(deferred)
        this.emit()
        continue
      }
      // CAS conflict: re-read and merge, then try again.
      this.deferred = null
      if (++conflictRetries > 5) {
        this.writeError = "The file keeps changing on disk; will retry."
        return
      }
      let fresh: DocReadResult
      try {
        fresh = await this.io!.read()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.receiveError(message)
        return
      }
      this.previewBaseUrl = fresh.previewBaseUrl
      this.integrate(fresh)
      this.emit()
    }
  }
}
