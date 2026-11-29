import { createHash } from "node:crypto"
import type { BbPluginApi } from "@get-bb/plugin-sdk"
import type { DocSource } from "../doc-session"
import {
  MAX_STORED_TEXT,
  SELECTION_MENTION_PROVIDER_ID,
  SELECTION_STORAGE_PREFIX,
  formatSelectionContext,
  locateSelection,
  selectionLabel,
  type StoredSelection,
} from "./format"

export interface SaveSelectionInput {
  path: string
  source: DocSource
  startLine: number
  endLine: number
  text: string
}

interface Resolver {
  /** Absolute host path + host for a doc-session path. */
  resolveTarget(source: DocSource, path: string): Promise<{ path: string; rootPath: string; hostId?: string }>
}

/** Content-addressed: the same selection added twice is one kv row and one id. */
export function selectionId(input: SaveSelectionInput): string {
  const key = JSON.stringify([input.path, input.source, input.startLine, input.endLine, input.text])
  return createHash("sha256").update(key).digest("base64url").slice(0, 22).replace(/[^a-zA-Z0-9]/g, "x")
}

export function createSelectionMentions(bb: Pick<BbPluginApi, "storage" | "sdk">, resolver: Resolver) {
  async function save(input: SaveSelectionInput): Promise<{ id: string; label: string }> {
    const range = {
      startLine: Math.max(1, Math.floor(input.startLine)),
      endLine: Math.max(1, Math.floor(input.startLine), Math.floor(input.endLine)),
    }
    const id = selectionId({ ...input, ...range })
    const absolutePath = await resolver
      .resolveTarget(input.source, input.path)
      .then(t => t.path)
      .catch(() => null)
    const truncated = input.text.length > MAX_STORED_TEXT
    const record: StoredSelection = {
      path: input.path,
      source: input.source,
      ...range,
      absolutePath,
      text: truncated ? input.text.slice(0, MAX_STORED_TEXT) : input.text,
      truncated,
      createdAt: Date.now(),
    }
    await bb.storage.kv.set(SELECTION_STORAGE_PREFIX + id, record)
    return { id, label: selectionLabel(input.path, range) }
  }

  /**
   * Re-read the file so the agent sees the lines as they are at send time; if the
   * selected text moved, follow it; if it's gone (or the file can't be read), quote
   * the stored copy and say so.
   */
  async function resolve(id: string): Promise<{ context: string }> {
    const record = await bb.storage.kv.get<StoredSelection>(SELECTION_STORAGE_PREFIX + id)
    if (!record) throw new Error("This Markdown selection is no longer available. Remove the pill and add it again.")
    const stored = { startLine: record.startLine, endLine: record.endLine }
    let path = record.absolutePath ?? record.path
    try {
      const target = await resolver.resolveTarget(record.source as DocSource, record.path)
      path = target.path
      const file = await bb.sdk.files.read({
        ...(target.hostId ? { hostId: target.hostId } : {}),
        path: target.path,
        rootPath: target.rootPath,
      })
      if (file.contentEncoding !== "utf8") throw new Error("not text")
      if (record.truncated) {
        // Only a prefix is stored: trust the original lines from the current file.
        const lines = file.content.split("\n").slice(stored.startLine - 1, stored.endLine)
        return { context: formatSelectionContext({ path, range: stored, text: lines.join("\n") }) }
      }
      const located = locateSelection(file.content, record.text, stored)
      if (located.status === "gone") {
        return {
          context: formatSelectionContext({
            path,
            range: stored,
            text: record.text,
            note: "The file has changed since; this text is no longer in it. Quoted as it was selected:",
          }),
        }
      }
      return {
        context: formatSelectionContext({
          path,
          range: located.range,
          text: record.text,
          ...(located.status === "moved"
            ? { note: `(It was at lines ${stored.startLine}–${stored.endLine} when selected; the file has changed since.)` }
            : {}),
        }),
      }
    } catch {
      return {
        context: formatSelectionContext({
          path,
          range: stored,
          text: record.text,
          note: record.truncated
            ? "(Couldn't read the file at send time; only the start of the selection is quoted.)"
            : "(Couldn't read the file at send time; quoted as selected.)",
        }),
      }
    }
  }

  return { save, resolve }
}

export function registerSelectionMentionProvider(bb: BbPluginApi, mentions: ReturnType<typeof createSelectionMentions>) {
  bb.ui.registerMentionProvider({
    id: SELECTION_MENTION_PROVIDER_ID,
    label: "Markdown selections",
    // Pills only come from the editor's "Add to chat" popover.
    search: () => [],
    resolve: id => mentions.resolve(id),
  })
}
