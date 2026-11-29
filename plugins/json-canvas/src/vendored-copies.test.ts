/**
 * json-canvas carries verbatim copies so it installs standalone from git (bb checks out only
 * this folder): src/doc-session from plugins/markdown-editor/src/doc-session (canonical) and
 * src/markdown-editor/api.d.ts from plugins/markdown-editor/api.d.ts. In the monorepo this
 * fails when a copy drifts; in a sparse git install the sibling is absent and it's skipped.
 */
import { describe, expect, it } from "vitest"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const here = fileURLToPath(new URL(".", import.meta.url))
const sibling = join(here, "../../markdown-editor")
const hasSibling = existsSync(join(sibling, "package.json"))

function listFiles(dir: string, prefix = ""): string[] {
  return readdirSync(dir)
    .flatMap(name => {
      const rel = prefix ? `${prefix}/${name}` : name
      return statSync(join(dir, name)).isDirectory() ? listFiles(join(dir, name), rel) : [rel]
    })
    .sort()
}

describe.skipIf(!hasSibling)("vendored copies match plugins/markdown-editor", () => {
  it("src/doc-session is identical to ../markdown-editor/src/doc-session", () => {
    const canonical = join(sibling, "src/doc-session")
    const copy = join(here, "doc-session")
    const files = listFiles(canonical)
    expect(listFiles(copy)).toEqual(files)
    const drifted = files.filter(f => readFileSync(join(canonical, f), "utf8") !== readFileSync(join(copy, f), "utf8"))
    expect(drifted, "copy plugins/markdown-editor/src/doc-session over src/doc-session").toEqual([])
  })

  it("src/markdown-editor/api.d.ts is identical to ../markdown-editor/api.d.ts", () => {
    const same = readFileSync(join(sibling, "api.d.ts"), "utf8") === readFileSync(join(here, "markdown-editor/api.d.ts"), "utf8")
    expect(same, "copy plugins/markdown-editor/api.d.ts over src/markdown-editor/api.d.ts").toBe(true)
  })
})
