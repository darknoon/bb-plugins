# Markdown TODO Highlight

Highlights `TODO:` and `FIXME:` in every Markdown Editor instance: `.md` tabs and canvas text
cards. Needs the Markdown Editor plugin. Without it, this plugin does nothing.

This is the sample client of the Markdown Editor's cross-plugin registry (see
`plugins/markdown-editor/README.md`, "Extending the editor"):

- `app.tsx` registers a content script. The script subscribes to
  `globalThis[Symbol.for("darknoon.markdown-editor.v1")]` and calls `registerExtension` each time
  the api is published. It builds a `MatchDecorator` from the editor's own `cm.view`.
- `package.json` has no CodeMirror dependency, and the bundle contains no CodeMirror.
- `src/markdown-editor-api.d.ts` is a **copy** of `plugins/markdown-editor/api.d.ts`, not a
  reference to it. bb's git install checks out only this folder, so a path into a sibling
  plugin wouldn't exist there. `npm test` fails if the copy drifts from the sibling, and skips
  the check when the sibling isn't there.
