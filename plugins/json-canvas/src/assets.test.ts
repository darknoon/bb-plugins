import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AssetResolver, type AssetRoot } from "./assets"

const root = (baseUrl: string): AssetRoot => ({ baseUrl, canvasDir: "", searchDirs: [""], rootPath: "/w", hostId: null })

/** A fake preview server: files by path, with request log. */
function server(files: Record<string, string>) {
  const log: string[] = []
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET"
    const path = decodeURIComponent(new URL(url).pathname.split("/").slice(2).join("/"))
    log.push(`${method} ${path}`)
    const body = files[path]
    if (body === undefined) return new Response(null, { status: 404 })
    return new Response(method === "HEAD" ? null : body, { status: 200, headers: { "content-length": String(body.length) } })
  })
  return { log, fetchMock, files }
}

let created: string[]
beforeEach(() => {
  created = []
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => { const u = `blob:${created.length}`; created.push(u); return u }, revokeObjectURL: () => {} }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("AssetResolver", () => {
  it("external edits re-probe only missing paths; found ones cost nothing", async () => {
    const s = server({ "a.png": "aaaa" })
    vi.stubGlobal("fetch", s.fetchMock)
    const r = new AssetResolver(root("http://p/t1"))
    expect(await r.resolve("a.png")).toMatchObject({ relPath: "a.png" })
    expect((await r.resolve("late.png"))?.missing).toBe(true)
    s.log.length = 0
    r.onExternalChange()
    await r.resolve("a.png")
    await r.resolve("late.png")
    expect(s.log).toEqual(["HEAD late.png"])
    // The file lands; the next external edit finds it.
    s.files["late.png"] = "llll"
    r.onExternalChange()
    expect(await r.resolve("late.png")).toMatchObject({ relPath: "late.png", missing: false })
  })

  it("a missing path is retried on a backoff without any edit", async () => {
    vi.useFakeTimers()
    const s = server({})
    vi.stubGlobal("fetch", s.fetchMock)
    const r = new AssetResolver(root("http://p/t1"))
    const seen = vi.fn()
    r.subscribe(seen)
    expect((await r.resolve("new.png"))?.missing).toBe(true)
    s.files["new.png"] = "nnnn"
    await vi.advanceTimersByTimeAsync(2_100)
    expect(seen).toHaveBeenCalled()
    expect(await r.resolve("new.png")).toMatchObject({ missing: false })
  })

  it("loads an image once, however often it remounts", async () => {
    const s = server({ "a.png": "aaaa" })
    vi.stubGlobal("fetch", s.fetchMock)
    const r = new AssetResolver(root("http://p/t1"))
    const asset = (await r.resolve("a.png"))!
    const first = await r.loadImage(asset)
    expect(await r.loadImage(asset)).toBe(first)
    expect(r.peekImage("a.png")).toBe(first)
    expect(s.log.filter(l => l.startsWith("GET"))).toEqual(["GET a.png"])
  })

  it("a renewed root keeps images; one HEAD each, and only a resized image reloads", async () => {
    const s = server({ "a.png": "aaaa", "b.png": "bbbb" })
    vi.stubGlobal("fetch", s.fetchMock)
    const r = new AssetResolver(root("http://p/t1"))
    const a = await r.loadImage((await r.resolve("a.png"))!)
    const b = await r.loadImage((await r.resolve("b.png"))!)
    s.log.length = 0
    s.files["b.png"] = "bbbbbbbb" // rewritten in place
    const changed = new Promise<void>(done => r.subscribe(() => r.peekImage("b.png") !== b && done()))
    r.setRoot(root("http://p/t2"))
    await changed
    expect(r.peekImage("a.png")).toBe(a)
    expect(r.peekImage("b.png")).not.toBe(b)
    expect(s.log.sort()).toEqual(["GET b.png", "HEAD a.png", "HEAD b.png"])
    expect((await r.resolve("a.png"))?.url).toBe("http://p/t2/a.png")
  })
})
