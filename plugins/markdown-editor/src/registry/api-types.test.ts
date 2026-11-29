import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { rollup } from "rollup"
import config from "../../scripts/api-types.rollup.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))

describe("api.d.ts", () => {
  it("matches src/registry/types.ts (run `npm run api-types` if this fails)", async () => {
    process.chdir(root)
    const bundle = await rollup({ input: config.input, external: config.external, plugins: config.plugins })
    const { output } = await bundle.generate({ format: "es", banner: config.output.banner })
    await bundle.close()
    const committed = readFileSync(`${root}api.d.ts`, "utf8")
    expect(output[0].code === committed).toBe(true)
  }, 30_000)

  it("imports nothing but react", () => {
    const text = readFileSync(`${root}api.d.ts`, "utf8")
    const imports = [...text.matchAll(/^import .* from '([^']+)';$/gm)].map(m => m[1])
    expect(imports).toEqual(["react"])
  })
})
