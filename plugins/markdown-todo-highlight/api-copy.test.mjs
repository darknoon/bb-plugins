// src/markdown-editor-api.d.ts is a verbatim copy of plugins/markdown-editor/api.d.ts (copied,
// not referenced, so this folder installs standalone from git). Fails when the copy drifts;
// skipped when the sibling plugin isn't there (sparse git install).
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"

const canonical = new URL("../markdown-editor/api.d.ts", import.meta.url)
const copy = new URL("./src/markdown-editor-api.d.ts", import.meta.url)

test("src/markdown-editor-api.d.ts matches plugins/markdown-editor/api.d.ts", { skip: !existsSync(canonical) }, () => {
  assert.ok(
    readFileSync(canonical, "utf8") === readFileSync(copy, "utf8"),
    "copy plugins/markdown-editor/api.d.ts over src/markdown-editor-api.d.ts",
  )
})
