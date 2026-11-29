# Markdown Editor

bb file opener (`markdown`) for `.md`, `.mdx` and `.markdown`: a live-preview CodeMirror editor
(ported from Dave) with autosave and live merging of external edits. No "Saved" indicator; only
conflicts, failing saves and moved/deleted files surface.

## Layout

Everything lives in this folder so `bb plugin install git:… --plugin markdown-editor` (which
checks out only this folder and runs `npm install --omit=dev`) works.

| Path | What |
| --- | --- |
| `app.tsx`, `server.ts` | Plugin entries: the opener, and the doc-session RPC + link resolution. |
| `src/md-editor/` | The CodeMirror editor (`markdownEditor()`, `MdEditorView`, doc sync, commands). |
| `src/doc-session/` | Read / CAS autosave / watch / 3-way merge session. Canonical copy; see its README. |
| `src/selection-mention/` | "Add to chat" selection popover (copy of bb's TimelineSelectionMenu) and the `md-selection` mention provider that resolves its pills. |
| `src/registry/` | The cross-plugin API (`publish.ts`) and its public types (`types.ts`). |
| `api.d.ts` | Generated, self-contained types for the API. Other plugins copy it. |
| `dev/` | Vite harness for the editor (`npm run dev`). |
| `e2e/` | Dave's Playwright suite, run against the harness (`npm run test:e2e`). |
| `specs/` | Behaviour specs the suite follows. |

`npm test` runs vitest (editor, doc-session, registry, and an `api.d.ts` staleness check).
`npm run test:e2e` starts the harness on :5199 itself; inside bb, start it as a dev server
instead (`bb dev-servers start --name "md-editor harness" --command 'npx vite dev/ --port {port}
--strictPort --host 127.0.0.1'`) and set `MD_EDITOR_HARNESS_URL` to its URL.

## Extending the editor

While it's enabled, this plugin publishes an API on

```ts
globalThis[Symbol.for("darknoon.markdown-editor.v1")]
```

Other bb plugins can use it to add CodeMirror extensions to every Markdown Editor instance
(`.md` tabs, canvas text cards, anything that embeds `MdEditorView`), or to embed the editor
themselves. All plugin frontends run in the same page and share bb's single React, so
components and CodeMirror objects pass between bundles.

**Status: unofficial but intentional.** It isn't part of bb's plugin SDK. It's a contract
between plugins, keyed by the Symbol and typed by `api.d.ts`.

**Versioning.** The key carries the major version. v1 only changes in compatible ways (new
optional fields, new members). A breaking change would ship under a new key,
`darknoon.markdown-editor.v2`, and v1 would stay published next to it for a while. Check
`api.version` if you need to.

### What's on it

```ts
interface MarkdownEditorApi {
  version: 1
  /** This plugin's own @codemirror/{state,view,language,commands} and @lezer/{highlight,markdown,common}. */
  cm: MarkdownEditorCodeMirror
  /** Applies live to every open and future editor. Same `id` again replaces the old one. */
  registerExtension(factory: (cm) => Extension, options?: { id?: string }): { dispose(): void }
  /** The editor component: { document: TextDocument, editable?, extensions?, onOpenLink?, resolveUrl?, dark?, ... } */
  MdEditorView: React component (ref: { focus(pos?), getDoc(), getView() })
}
```

Build extensions only from `cm`. Never bundle your own CodeMirror: CodeMirror checks
identity (`instanceof`, facets, state fields), so a second copy of `@codemirror/state` breaks
in confusing ways. Your plugin's `package.json` shouldn't list any `@codemirror/*` or `@lezer/*`
package.

The registry object (`MarkdownEditorRegistry`) is `{ api?, pending, subscribers? }`. Either
side can create it, so load order doesn't matter:

- `api` is there while the Markdown Editor is active in this window.
- `pending` holds one-shot callbacks. The Markdown Editor calls and drains them when it
  publishes.
- `subscribers` are persistent listeners. They get the api on each publish and `undefined`
  when it's withdrawn (disabled, reloaded, uninstalled). When the api is withdrawn, every
  registered extension is dropped, so re-register on the next publish. The snippet below
  does that.

### Copy-paste consumer

1. Copy `api.d.ts` into your plugin, e.g. `src/markdown-editor-api.d.ts`. Copy it rather than
   pointing at this folder, so your plugin still installs on its own from git. It only imports
   `react` types, and it includes the CodeMirror and lezer declarations, so `cm` is fully typed
   without a CodeMirror dependency.
2. Register from a content script. bb mounts it while your plugin is enabled and disposes it
   on disable or reload:

```ts
import { definePluginApp } from "@get-bb/plugin-sdk/app"
import type {
  ExtensionRegistration,
  MarkdownEditorApi,
  MarkdownEditorCodeMirror,
  MarkdownEditorRegistry,
} from "./src/markdown-editor-api"

const KEY = Symbol.for("darknoon.markdown-editor.v1")

function markdownEditorRegistry(): MarkdownEditorRegistry {
  const slot = globalThis as unknown as Record<symbol, MarkdownEditorRegistry | undefined>
  const registry = (slot[KEY] ??= { pending: [] })
  registry.subscribers ??= new Set()
  return registry
}

/** `use` gets the api now (if active), again on every publish, and `undefined` on withdraw. */
function onMarkdownEditor(use: (api: MarkdownEditorApi | undefined) => void): () => void {
  const registry = markdownEditorRegistry()
  registry.subscribers!.add(use)
  if (registry.api) use(registry.api)
  return () => void registry.subscribers!.delete(use)
}

function myExtension(cm: MarkdownEditorCodeMirror) {
  return cm.view.EditorView.editorAttributes.of({ class: "my-plugin-was-here" })
}

export default definePluginApp(app => {
  app.contentScripts.register({
    id: "markdown-extension",
    mount() {
      let registration: ExtensionRegistration | undefined
      const unsubscribe = onMarkdownEditor(api => {
        registration?.dispose()
        registration = api?.registerExtension(myExtension, { id: "my-plugin" })
      })
      return () => {
        unsubscribe()
        registration?.dispose()
      }
    },
  })
})
```

If you only need the api once and don't care about it being withdrawn, use the queue directly:
`const r = markdownEditorRegistry(); r.api ? use(r.api) : r.pending.push(use)`.

To embed the editor in React, subscribe with `useSyncExternalStore` and render
`api.MdEditorView` when the api is there, with a fallback when it isn't. json-canvas does
this in `src/markdown-editor/registry.ts` and `src/canvas/CanvasNodeView.tsx`.

Working example: `plugins/markdown-todo-highlight`. It highlights `TODO:` and `FIXME:`.

### Changing the API

Edit `src/registry/types.ts` (and `publish.ts`), then run `npm run api-types` to regenerate
`api.d.ts`. `npm test` fails if you forget. Then copy the new `api.d.ts` into the consumers in
this repo: `json-canvas/src/markdown-editor/api.d.ts` and
`markdown-todo-highlight/src/markdown-editor-api.d.ts`. Their tests fail on drift.
