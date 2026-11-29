/**
 * CONTRACT for src/doc-session — shared live-file sessions for bb file-opener plugins
 * (markdown-editor, json-canvas). Written up front so both plugins can be built in parallel.
 * The markdown-editor agent owns the implementation and may extend this, but must not break
 * the names/shapes below without updating every consumer.
 *
 * Model (borrowed from bb's Docs plugin document-session.ts and Monaco plugin server.ts):
 *  - `base`  = last content known to be on disk (+ its sha256).
 *  - `draft` = what the user sees, possibly ahead of base.
 *  - Autosave only (no manual save): draft is written ~autosaveMs after the last edit, and
 *    flushed on tab hide / blur / unmount. Writes use bb.sdk.files.write({ expectedSha256 }).
 *  - External changes arrive via the host's native watcher (or polling fallback). If the draft
 *    is clean, take theirs. If dirty, `merge(base, mine, theirs)`; null => conflict state.
 *  - A conflict write (sha mismatch) re-reads and goes through the same merge path.
 */

/** Same shape as the SDK's PluginFileOpenerSource (kept structural to avoid an SDK import here). */
export interface DocSource {
  kind: "host" | "thread-storage" | "workspace"
  threadId: string | null
  environmentId: string | null
  projectId: string | null
  experimental_hostId?: string
}

export interface DocTarget {
  path: string
  source: DocSource
}

/** Server-side RPC payloads (the plugin's server.ts registers these via registerDocSessionRpc). */
export interface DocReadResult {
  content: string
  sha256: string
  /** Absolute URL for the file's folder, usable to resolve relative images/embeds. */
  previewBaseUrl: string
}
export type DocWriteResult =
  | { outcome: "written"; sha256: string }
  | { outcome: "conflict"; currentSha256: string | null }

export type DocStatus = "loading" | "ready" | "missing" | "error"
export type DocSaveState = "saved" | "dirty" | "saving" | "conflict" | "error"

/** Three-way merge. Return merged text, or null if the edits genuinely overlap. */
export type DocMerge = (base: string, mine: string, theirs: string) => string | null

export interface DocExternalChange {
  /** Draft before the external change was applied. */
  previous: string
  /** Draft after (theirs, or the merge result). */
  next: string
}

export interface UseDocSessionOptions extends DocTarget {
  /** Debounce before autosave. Default 500. */
  autosaveMs?: number
  /** Defaults to a line/char-range text 3-way merge. json-canvas supplies a node-id merge. */
  merge?: DocMerge
}

export interface DocSession {
  status: DocStatus
  saveState: DocSaveState
  error: string | null
  /** Current draft text. */
  text: string
  previewBaseUrl: string | null
  /** Replace the draft (marks dirty, schedules autosave). */
  setText(next: string): void
  /** Write now (used on unmount / visibility change; also safe to call anytime). */
  flush(): Promise<void>
  /** Subscribe to external changes that were applied to the draft. Returns unsubscribe. */
  onExternalChange(listener: (change: DocExternalChange) => void): () => void
  /** Only meaningful in saveState "conflict": resolve by keeping the draft or taking disk. */
  resolveConflict(choice: "mine" | "theirs"): Promise<void>
}

/*
 * Expected exports (implementation lives alongside this file):
 *   server:  registerDocSessionRpc(...)        // from "src/doc-session/server"
 *   app:     useDocSession(opts): DocSession   // from "src/doc-session/react"
 *   shared:  textMerge: DocMerge               // from "src/doc-session"
 * Exact wiring of the RPC contract into each plugin's own rpcContract/useRpc is up to the
 * implementer; document it in plugins/markdown-editor/README.md (doc-session section) and keep it to a few lines per plugin.
 */
