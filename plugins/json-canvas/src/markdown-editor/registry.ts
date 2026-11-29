/**
 * Client of the Markdown Editor plugin's cross-plugin registry (see ./api.d.ts, a verbatim copy
 * of plugins/markdown-editor/api.d.ts). The canvas never bundles CodeMirror: when the Markdown
 * Editor is enabled, text cards edit with its MdEditorView; otherwise they fall back to a
 * textarea. The hook follows the api as it's published and withdrawn, so enabling or disabling
 * the Markdown Editor takes effect without reloading the canvas.
 */
import { useSyncExternalStore } from "react"
import type { MarkdownEditorApi, MarkdownEditorRegistry } from "./api"

export const MARKDOWN_EDITOR_REGISTRY_KEY = Symbol.for("darknoon.markdown-editor.v1")

export function markdownEditorRegistry(): MarkdownEditorRegistry {
  const slot = globalThis as unknown as Record<symbol, MarkdownEditorRegistry | undefined>
  const registry = (slot[MARKDOWN_EDITOR_REGISTRY_KEY] ??= { pending: [] })
  registry.subscribers ??= new Set()
  return registry
}

function subscribe(onChange: () => void): () => void {
  const subscribers = markdownEditorRegistry().subscribers!
  const listener = () => onChange()
  subscribers.add(listener)
  return () => void subscribers.delete(listener)
}

const getApi = () => markdownEditorRegistry().api

/** The Markdown Editor's api while that plugin is enabled, else undefined. */
export function useMarkdownEditorApi(): MarkdownEditorApi | undefined {
  return useSyncExternalStore(subscribe, getApi, getApi)
}
