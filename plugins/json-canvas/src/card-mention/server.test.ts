import { describe, expect, it } from "vitest"
import { createCardMentions } from "./server"
import type { CanvasNode } from "../canvas/types"

const source = { kind: "thread-storage" as const, threadId: "thr_1", environmentId: null, projectId: "proj_1" }
const ROOT = "/s/thr_1"
const text: CanvasNode = { id: "t1", type: "text", x: 0, y: 0, width: 200, height: 80, text: "# Low over the Lullwater\nMorning flight" }
const image: CanvasNode = { id: "i1", type: "file", x: 300, y: 0, width: 200, height: 200, file: "Concepts/A.png" }

function harness(canvas: object) {
  const kv = new Map<string, unknown>()
  const files = new Map([[`${ROOT}/board/Lullwater.canvas`, JSON.stringify(canvas)]])
  let readable = true
  const bb = {
    storage: { kv: { get: async (k: string) => kv.get(k), set: async (k: string, v: unknown) => void kv.set(k, structuredClone(v)) } },
    sdk: {
      files: {
        read: async ({ path }: { path: string }) => {
          const content = files.get(path)
          if (!readable || content === undefined) throw new Error("ENOENT")
          return { content, contentEncoding: "utf8" }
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
  return {
    mentions: createCardMentions(bb as never, resolver),
    write: (c: object) => files.set(`${ROOT}/board/Lullwater.canvas`, JSON.stringify(c)),
    offline: () => (readable = false),
  }
}

describe("canvas card mentions", () => {
  it("labels the pill and resolves to the cards as they are at send time, with edges between them", async () => {
    const h = harness({ nodes: [text, image], edges: [{ id: "e", fromNode: "t1", toNode: "i1", label: "shows" }] })
    const one = await h.mentions.save({ path: "board/Lullwater.canvas", source, nodes: [text] })
    expect(one.label).toBe("Lullwater.canvas · Low over the Lullwater")
    const both = await h.mentions.save({ path: "board/Lullwater.canvas", source, nodes: [text, image] })
    expect(both.label).toBe("Lullwater.canvas · 2 cards")
    h.write({ nodes: [{ ...text, text: "# Low over the Lullwater\nEdited after adding" }, image], edges: [{ id: "e", fromNode: "t1", toNode: "i1", label: "shows" }] })
    const { context } = await h.mentions.resolve(both.id)
    expect(context).toContain(`The user pointed at 2 cards on the canvas ${ROOT}/board/Lullwater.canvas`)
    expect(context).toContain("Edited after adding")
    expect(context).toContain("file Concepts/A.png")
    expect(context).toContain('t1 → i1 "shows"')
  })

  it("falls back to the snapshot when the cards are gone or the canvas can't be read", async () => {
    const h = harness({ nodes: [text], edges: [] })
    const { id } = await h.mentions.save({ path: "board/Lullwater.canvas", source, nodes: [text] })
    h.write({ nodes: [], edges: [] })
    expect((await h.mentions.resolve(id)).context).toContain("since been removed")
    h.offline()
    const offline = (await h.mentions.resolve(id)).context
    expect(offline).toContain("Couldn't read the canvas")
    expect(offline).toContain("Morning flight")
  })
})
