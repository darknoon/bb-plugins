STATUS: ready (verified end-to-end in plugins/markdown-editor: load, autosave, live external edits)

# doc-session

Live, autosaving view of one file for bb `fileOpener` plugins. The types are in
`src/contract.ts`.

- **Read**: `bb.sdk.files.read`. The read also returns `previewBaseUrl`, the preview URL
  of the file's folder with a trailing slash. It can be relative to the bb origin
  (`/api/v1/file-previews/<id>/dir/`), so resolve it against `location.href`.
- **Write**: compare-and-swap through `bb.sdk.files.write({ expectedSha256 })`. There is
  autosave only: it saves `autosaveMs` (default 500) after the last edit, and also when the
  tab is hidden, on `pagehide`, on window blur, and on unmount.
- **Watch**: while a client has the file open, the server watches the file's folder with
  `fs.watch` (native, local host) and also polls the file's sha256. The poll runs every 2 s
  when there's no native watcher (remote hosts) and every 15 s as a safety net when there
  is one. A change invalidates the read's tag, the `experimental_useRpcQuery` read
  refetches, and the session merges what it gets.
- **Merge**: if your draft is unchanged, the session takes the disk version. If you have
  edits, it runs `merge(base, mine, theirs)`. The default, `textMerge`, is a line-level
  3-way merge with a character-level retry on lines both sides touched. If it returns
  `null`, the session goes to `saveState: "conflict"` and stops autosaving until you call
  `resolveConflict("mine" | "theirs")`.
- A CAS write that loses a race re-reads the file and goes through the same merge.
- If a read fails with ENOENT, the status becomes `"missing"`, which covers both moved and
  deleted files. `resolveConflict("mine")` recreates the file.

## Wiring a plugin (about 10 lines)

There is no package to depend on. bb's git install checks out only the plugin's own folder,
so each plugin carries this folder verbatim. The canonical copy is
`plugins/markdown-editor/src/doc-session`; json-canvas keeps a copy at `src/doc-session`, and its
`doc-session-copy` test fails if the copy drifts while both folders are present. To use it in
another plugin, copy the folder to `src/doc-session` and add `zod` to `dependencies`.

`server.ts`:

```ts
import type { BbPluginApi } from "@get-bb/plugin-sdk"
import { registerDocSessionRpc } from "./src/doc-session/server"

export default async function plugin(bb: BbPluginApi) {
  registerDocSessionRpc(bb)
  // A plugin registers ONE rpc contract, so if you serve your own methods too, pass them in:
  // registerDocSessionRpc(bb, { contract: myMethods, handlers: session => ({ myMethod(input) { ... } }) })
  // `session` gives you resolveTarget(source, path), read(target), write(target).
}
```

`app.tsx`:

```tsx
import { useDocSession } from "./src/doc-session/react"

function Opener({ path, source }: PluginFileOpenerProps) {
  const doc = useDocSession({ path, source /*, merge: myMerge, autosaveMs: 400 */ })
  // doc.status: "loading" | "ready" | "missing" | "error"
  // doc.saveState: "saved" | "dirty" | "saving" | "conflict" | "error"
  // doc.text, doc.setText(next), doc.flush(), doc.resolveConflict("mine" | "theirs")
  // doc.onExternalChange(({ previous, next }) => ...) for changes that came from disk
}
```

Notes:

- The RPC method names are fixed: `docSessionRead` and `docSessionWrite`. Don't define
  methods with those names yourself.
- The client hook uses a contract without zod (`src/client-contract.ts`), so the app bundle
  doesn't include zod. The server still validates every call with zod (`src/rpc.ts`).
- `onExternalChange` fires synchronously after `text` changes. To keep an editor in sync,
  apply `next`. The markdown editor does that incrementally: `StringTextDocument` plus
  `textDocumentSync`. See `plugins/markdown-editor/src/session-document.ts`.
- If a snapshot arrives with the sha of a write this session made in the last 3 s, the
  session treats it as a stale echo of its own write and ignores it. So if an external
  tool reverts the file to exactly that content within those 3 s, the revert is missed.
- Modules:
  - `index.ts`: types, `textMerge`, `DocSessionController` (framework-free), `docTag`
  - `server.ts`: `registerDocSessionRpc`, `createDocSessionHandlers`
  - `react.ts`: `useDocSession`
  - `rpc.ts`: zod schemas and `docSessionMethods`
- Tests: `merge.test.ts` and `session.test.ts` (vitest, run by the plugin's `npm test`) cover merge and the session state machine.
