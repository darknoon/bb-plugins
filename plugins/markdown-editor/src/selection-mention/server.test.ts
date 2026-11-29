import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { createSelectionMentions, selectionId, type SaveSelectionInput } from "./server"

const source = { kind: "thread-storage" as const, threadId: "thr_1", environmentId: null, projectId: "proj_1" }
const ROOT = "/Users/me/.bb/thread-storage/thr_1"

function harness(initial: string) {
  const kv = new Map<string, unknown>()
  const files = new Map<string, string>([[`${ROOT}/review/sample.md`, initial]])
  let readable = true
  const bb = {
    storage: {
      kv: {
        get: async (k: string) => kv.get(k),
        set: async (k: string, v: unknown) => void kv.set(k, structuredClone(v)),
        delete: async (k: string) => void kv.delete(k),
        list: async () => [...kv.keys()],
      },
    },
    sdk: {
      files: {
        read: async ({ path }: { path: string }) => {
          const content = files.get(path)
          if (!readable || content === undefined) throw new Error("ENOENT")
          return { content, contentEncoding: "utf8", sha256: createHash("sha256").update(content).digest("hex") }
        },
      },
    },
  }
  const resolver = {
    resolveTarget: async (_s: unknown, path: string) => {
      if (!readable) throw new Error("no host")
      return { path: `${ROOT}/${path}`, rootPath: ROOT }
    },
  }
  const mentions = createSelectionMentions(bb as never, resolver)
  return {
    mentions,
    kv,
    write: (c: string) => files.set(`${ROOT}/review/sample.md`, c),
    offline: () => (readable = false),
  }
}

const doc = "# Sample\n\nalpha\nbeta\ngamma\n"
const input: SaveSelectionInput = { path: "review/sample.md", source, startLine: 3, endLine: 4, text: "alpha\nbeta" }

describe("selection mention ids", () => {
  it("are short, provider-safe and content-addressed", () => {
    const id = selectionId(input)
    expect(id).toMatch(/^[a-zA-Z0-9]{22}$/)
    expect(selectionId({ ...input })).toBe(id)
    expect(selectionId({ ...input, endLine: 5 })).not.toBe(id)
  })
})

describe("save + resolve", () => {
  it("round-trips to path, range and quoted text", async () => {
    const h = harness(doc)
    const { id, label } = await h.mentions.save(input)
    expect(label).toBe("sample.md:3–4")
    const { context } = await h.mentions.resolve(id)
    expect(context).toBe(`The user selected lines 3–4 of ${ROOT}/review/sample.md:\n\n\`\`\`markdown\nalpha\nbeta\n\`\`\``)
  })

  it("survives a restart: a fresh instance over the same kv resolves the id", async () => {
    const h = harness(doc)
    const { id } = await h.mentions.save(input)
    const again = createSelectionMentions(
      { storage: { kv: { get: async (k: string) => h.kv.get(k) } }, sdk: { files: { read: async () => ({ content: doc, contentEncoding: "utf8" }) } } } as never,
      { resolveTarget: async (_s, p) => ({ path: `${ROOT}/${p}`, rootPath: ROOT }) },
    )
    expect((await again.resolve(id)).context).toContain("lines 3–4")
  })

  it("follows the text when lines shift, and notes it", async () => {
    const h = harness(doc)
    const { id } = await h.mentions.save(input)
    h.write("intro\n" + doc)
    const { context } = await h.mentions.resolve(id)
    expect(context).toContain("lines 4–5 of")
    expect(context).toContain("It was at lines 3–4")
  })

  it("quotes the stored text when it's gone from the file", async () => {
    const h = harness(doc)
    const { id } = await h.mentions.save(input)
    h.write("# rewritten\n")
    const { context } = await h.mentions.resolve(id)
    expect(context).toContain("no longer in it")
    expect(context).toContain("alpha\nbeta")
  })

  it("falls back to the stored path and text when the file can't be read", async () => {
    const h = harness(doc)
    const { id } = await h.mentions.save(input)
    h.offline()
    const { context } = await h.mentions.resolve(id)
    expect(context).toContain(`${ROOT}/review/sample.md`)
    expect(context).toContain("Couldn't read the file")
    expect(context).toContain("alpha\nbeta")
  })

  it("throws a readable error for an unknown id", async () => {
    await expect(harness(doc).mentions.resolve("missing")).rejects.toThrow(/no longer available/)
  })
})
