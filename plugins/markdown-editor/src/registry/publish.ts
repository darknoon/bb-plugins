import * as cmState from "@codemirror/state"
import * as cmView from "@codemirror/view"
import * as cmLanguage from "@codemirror/language"
import * as cmCommands from "@codemirror/commands"
import * as lezerHighlight from "@lezer/highlight"
import * as lezerMarkdown from "@lezer/markdown"
import * as lezerCommon from "@lezer/common"
import { MdEditorView } from "../md-editor/react"
import { extensionHost, type ExtensionHost } from "../md-editor/extension-host"
import type { MarkdownEditorApi, MarkdownEditorCodeMirror, MarkdownEditorRegistry } from "./types"

export const REGISTRY_KEY = Symbol.for("darknoon.markdown-editor.v1")

const cm: MarkdownEditorCodeMirror = Object.freeze({
  state: cmState,
  view: cmView,
  language: cmLanguage,
  commands: cmCommands,
  lezerHighlight,
  lezerMarkdown,
  lezerCommon,
})

export function getRegistry(target: object = globalThis): MarkdownEditorRegistry {
  const slot = target as Record<symbol, MarkdownEditorRegistry | undefined>
  const registry = (slot[REGISTRY_KEY] ??= { pending: [] })
  registry.pending ??= []
  registry.subscribers ??= new Set()
  return registry
}

export function createApi(host: ExtensionHost = extensionHost): MarkdownEditorApi {
  return Object.freeze({
    version: 1 as const,
    cm,
    MdEditorView,
    registerExtension(factory, options) {
      let extension
      try {
        extension = factory(cm)
      } catch (error) {
        console.error(`[markdown-editor] extension ${options?.id ?? "(anonymous)"} failed to build`, error)
        return { dispose() {} }
      }
      return host.add(extension, options?.id)
    },
  } satisfies MarkdownEditorApi)
}

function notify(registry: MarkdownEditorRegistry, api: MarkdownEditorApi | undefined) {
  for (const listener of [...(registry.subscribers ?? [])]) {
    try {
      listener(api)
    } catch (error) {
      console.error("[markdown-editor] registry subscriber failed", error)
    }
  }
}

/**
 * Publish the api (adopting a registry a consumer created first), drain one-shot callbacks,
 * and notify subscribers. Returns the withdraw function: it removes the api, drops every
 * registered extension (subscribers re-register when the api comes back), and notifies
 * subscribers with `undefined`.
 */
export function publishRegistry(
  target: object = globalThis,
  host: ExtensionHost = extensionHost,
): () => void {
  const registry = getRegistry(target)
  const api = createApi(host)
  registry.api = api
  for (const callback of registry.pending.splice(0)) {
    try {
      callback(api)
    } catch (error) {
      console.error("[markdown-editor] registry callback failed", error)
    }
  }
  notify(registry, api)
  return () => {
    if (registry.api !== api) return
    delete registry.api
    host.clear()
    notify(registry, undefined)
  }
}
