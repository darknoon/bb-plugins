import { definePluginApp } from "@get-bb/plugin-sdk/app"
import type {
  ExtensionRegistration,
  MarkdownEditorApi,
  MarkdownEditorCodeMirror,
  MarkdownEditorRegistry,
} from "./src/markdown-editor-api"

// ---- Markdown Editor registry client (the README's copy-paste snippet) --------------------

const KEY = Symbol.for("darknoon.markdown-editor.v1")

function markdownEditorRegistry(): MarkdownEditorRegistry {
  const slot = globalThis as unknown as Record<symbol, MarkdownEditorRegistry | undefined>
  const registry = (slot[KEY] ??= { pending: [] })
  registry.subscribers ??= new Set()
  return registry
}

/**
 * Run `use` with the api now (if the Markdown Editor is active) and every time it's published
 * again; it receives `undefined` when the api is withdrawn. Returns an unsubscribe function.
 */
function onMarkdownEditor(use: (api: MarkdownEditorApi | undefined) => void): () => void {
  const registry = markdownEditorRegistry()
  registry.subscribers!.add(use)
  if (registry.api) use(registry.api)
  return () => void registry.subscribers!.delete(use)
}

// ---- The extension -------------------------------------------------------------------------

/** Built from the editor's own CodeMirror (`cm`); this plugin bundles no CodeMirror. */
function todoHighlight(cm: MarkdownEditorCodeMirror) {
  const { Decoration, EditorView, MatchDecorator, ViewPlugin } = cm.view
  const todo = Decoration.mark({ class: "cm-todo-highlight" })
  const fixme = Decoration.mark({ class: "cm-todo-highlight cm-todo-highlight-fixme" })
  const matcher = new MatchDecorator({
    regexp: /\b(TODO|FIXME):/g,
    decoration: match => (match[1] === "FIXME" ? fixme : todo),
  })
  const plugin = ViewPlugin.define(
    view => {
      const value = {
        decorations: matcher.createDeco(view),
        update(update: Parameters<typeof matcher.updateDeco>[0]) {
          value.decorations = matcher.updateDeco(update, value.decorations)
        },
      }
      return value
    },
    { decorations: value => value.decorations },
  )
  const theme = EditorView.baseTheme({
    ".cm-todo-highlight": {
      backgroundColor: "color-mix(in oklab, var(--warning, #f59e0b) 30%, transparent)",
      borderRadius: "3px",
      padding: "0 2px",
      margin: "0 -2px",
      fontWeight: "600",
    },
    ".cm-todo-highlight-fixme": {
      backgroundColor: "color-mix(in oklab, var(--destructive, #ef4444) 25%, transparent)",
    },
  })
  return [plugin, theme]
}

export default definePluginApp(app => {
  app.contentScripts.register({
    id: "todo-highlight",
    mount() {
      let registration: ExtensionRegistration | undefined
      const unsubscribe = onMarkdownEditor(api => {
        registration?.dispose()
        registration = api?.registerExtension(todoHighlight, { id: "markdown-todo-highlight" })
      })
      return () => {
        unsubscribe()
        registration?.dispose()
      }
    },
  })
})
