import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import type { DocReadResult, DocWriteResult } from "./contract"
import { DocSessionController } from "./session"

const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const snap = (content: string): DocReadResult => ({ content, sha256: sha(content), previewBaseUrl: "http://x/" })

/** A fake disk with CAS semantics. */
function fakeDisk(initial: string) {
  const disk = {
    content: initial as string | null,
    writes: [] as string[],
    write: vi.fn(async (content: string, expected: string | null): Promise<DocWriteResult> => {
      const current = disk.content === null ? null : sha(disk.content)
      if (expected !== current) return { outcome: "conflict", currentSha256: current }
      disk.content = content
      disk.writes.push(content)
      return { outcome: "written", sha256: sha(content) }
    }),
    read: vi.fn(async (): Promise<DocReadResult> => {
      if (disk.content === null) throw new Error("ENOENT: no such file")
      return snap(disk.content)
    }),
  }
  return disk
}

describe("DocSessionController", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function setup(initial = "a\nb\nc\n") {
    const disk = fakeDisk(initial)
    const c = new DocSessionController({ autosaveMs: 100 })
    c.io = disk
    c.receive(snap(initial))
    return { disk, c }
  }

  it("loads and reports saved", () => {
    const { c } = setup()
    expect(c.getSnapshot()).toMatchObject({ status: "ready", saveState: "saved", text: "a\nb\nc\n" })
  })

  it("autosaves after the debounce", async () => {
    const { c, disk } = setup()
    c.setText("a\nB\nc\n")
    expect(c.getSnapshot().saveState).toBe("dirty")
    await vi.advanceTimersByTimeAsync(99)
    expect(disk.write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5)
    expect(disk.content).toBe("a\nB\nc\n")
    expect(c.getSnapshot().saveState).toBe("saved")
  })

  it("takes external changes when clean and notifies listeners", () => {
    const { c } = setup()
    const changes: unknown[] = []
    c.onExternalChange(ch => changes.push(ch))
    c.receive(snap("a\nb\nc\nd\n"))
    expect(c.text).toBe("a\nb\nc\nd\n")
    expect(changes).toEqual([{ previous: "a\nb\nc\n", next: "a\nb\nc\nd\n" }])
  })

  it("merges external changes into a dirty draft, then saves the merge", async () => {
    const { c, disk } = setup()
    c.setText("A\nb\nc\n")
    disk.content = "a\nb\nC\n"
    c.receive(snap("a\nb\nC\n"))
    expect(c.text).toBe("A\nb\nC\n")
    await vi.advanceTimersByTimeAsync(150)
    expect(disk.content).toBe("A\nb\nC\n")
  })

  it("enters conflict on overlapping edits and resolves either way", async () => {
    const { c, disk } = setup()
    c.setText("a\nmine\nc\n")
    disk.content = "a\ntheirs\nc\n"
    c.receive(snap("a\ntheirs\nc\n"))
    expect(c.getSnapshot().saveState).toBe("conflict")
    await vi.advanceTimersByTimeAsync(500)
    expect(disk.write).not.toHaveBeenCalled()
    await c.resolveConflict("mine")
    expect(disk.content).toBe("a\nmine\nc\n")
    expect(c.getSnapshot().saveState).toBe("saved")

    c.setText("a\nmine2\nc\n")
    disk.content = "a\ntheirs2\nc\n"
    c.receive(snap(disk.content))
    await c.resolveConflict("theirs")
    expect(c.text).toBe("a\ntheirs2\nc\n")
    expect(c.getSnapshot().saveState).toBe("saved")
  })

  it("re-reads and merges when the CAS write loses a race", async () => {
    const { c, disk } = setup()
    c.setText("A\nb\nc\n")
    disk.content = "a\nb\nC\n" // changed on disk, watcher hasn't told us yet
    await c.flush()
    expect(disk.read).toHaveBeenCalled()
    expect(disk.content).toBe("A\nb\nC\n")
    expect(c.text).toBe("A\nb\nC\n")
  })

  it("ignores the echo of its own write while a later write is in flight", async () => {
    const { c, disk } = setup()
    c.setText("1\n")
    await c.flush()
    let release!: () => void
    disk.write.mockImplementationOnce(async (content: string) => {
      await new Promise<void>(r => (release = r))
      disk.content = content
      return { outcome: "written", sha256: sha(content) }
    })
    c.setText("12\n")
    const p = c.flush()
    c.receive(snap("1\n")) // stale echo of the first write
    release()
    await p
    expect(c.text).toBe("12\n")
    expect(disk.content).toBe("12\n")
  })

  it("applies an external edit that lands during our write", async () => {
    const { c, disk } = setup("x\ny\n")
    let release!: () => void
    disk.write.mockImplementationOnce(async (content: string) => {
      await new Promise<void>(r => (release = r))
      disk.content = content
      return { outcome: "written", sha256: sha(content) }
    })
    c.setText("X\ny\n")
    const p = c.flush()
    c.receive(snap("X\nY\n")) // someone edited right after our write landed
    release()
    await p
    expect(c.text).toBe("X\nY\n")
  })

  it("marks missing on ENOENT and can recreate the file", async () => {
    const { c, disk } = setup()
    c.receiveError("ENOENT: no such file or directory")
    expect(c.getSnapshot().status).toBe("missing")
    disk.content = null
    c.setText("new\n")
    await vi.advanceTimersByTimeAsync(500)
    expect(disk.write).not.toHaveBeenCalled()
    await c.resolveConflict("mine")
    expect(disk.content).toBe("new\n")
  })

  it("flush writes immediately", async () => {
    const { c, disk } = setup()
    c.setText("now\n")
    await c.flush()
    expect(disk.content).toBe("now\n")
  })
})
