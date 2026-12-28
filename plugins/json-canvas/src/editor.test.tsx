// @vitest-environment jsdom
/**
 * CanvasEditor wired to the real doc-session controller over an in-memory "disk".
 * Covers: drag → write within the autosave window, text editing (textarea fallback and the
 * Markdown Editor registry's MdEditorView, faked here: the canvas never loads CodeMirror),
 * undo, and live external changes that keep viewport + selection.
 */
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { forwardRef, memo, useMemo, useReducer, useEffect, useSyncExternalStore } from "react"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app"
import { DocSessionController } from "./doc-session"
import { CanvasEditor, type CanvasSession } from "./CanvasEditor"
import { mergeCanvas } from "./merge"
import { parseCanvas } from "./canvas/types"
import { replaceAllEdit } from "./canvas/text-document"
import { markdownEditorRegistry } from "./markdown-editor/registry"
import type { MarkdownEditorApi, MdEditorViewHandle, MdEditorViewProps } from "./markdown-editor/api"

const FIXTURE = readFileSync(`${process.cwd()}/fixtures/Chickens.canvas`, "utf8")
const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

beforeAll(() => {
  installTestPluginRuntime() // experimental_Icon in the chrome
  // jsdom has no iframe.sandbox DOMTokenList (link cards build sandboxed iframes).
  if (!("sandbox" in HTMLIFrameElement.prototype)) {
    Object.defineProperty(HTMLIFrameElement.prototype, "sandbox", {
      get(this: HTMLIFrameElement) {
        return { add: (...t: string[]) => this.setAttribute("sandbox", t.join(" ")) }
      },
    })
  }
  // jsdom lacks these.
  class PE extends MouseEvent {
    pointerId: number
    pointerType: string
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init)
      this.pointerId = init.pointerId ?? 1
      this.pointerType = init.pointerType ?? "mouse"
    }
  }
  ;(globalThis as any).PointerEvent = PE
  Element.prototype.setPointerCapture = () => {}
  Element.prototype.releasePointerCapture = () => {}
  ;(globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  ;(globalThis as any).requestAnimationFrame ??= (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0)
  Range.prototype.getClientRects ??= () => [] as any
  Range.prototype.getBoundingClientRect ??= () => new DOMRect()
  ;(document as any).elementFromPoint ??= () => null
  // Give the viewport a size so nodes count as on-screen.
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1400 })
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 900 })
  ;(window as any).PointerEvent = (globalThis as any).PointerEvent
})
afterEach(cleanup)

const isMacLike = () => /Mac|iPhone|iPad/.test(navigator.platform)

/** Stand-in for the Markdown Editor plugin publishing its api (MdEditorView is a textarea). */
function publishFakeMarkdownEditor(): () => void {
  const FakeMdEditorView = memo(
    forwardRef<MdEditorViewHandle, MdEditorViewProps>(function FakeMdEditorView({ document: doc }, _ref) {
      const [, rerender] = useReducer((n: number) => n + 1, 0)
      useEffect(() => {
        const sub = doc.onDidChange(rerender)
        return () => sub.dispose()
      }, [doc])
      return (
        <textarea
          data-md-editor=""
          className="fake-md"
          value={doc.content}
          onChange={e => doc.applyEdits([replaceAllEdit(doc.content, e.target.value)])}
        />
      )
    }),
  )
  const api = {
    version: 1,
    cm: {} as MarkdownEditorApi["cm"],
    registerExtension: () => ({ dispose() {} }),
    MdEditorView: FakeMdEditorView,
  } satisfies MarkdownEditorApi
  const registry = markdownEditorRegistry()
  registry.api = api
  act(() => registry.subscribers!.forEach(fn => fn(api)))
  return () => {
    delete registry.api
    registry.subscribers!.forEach(fn => fn(undefined))
  }
}

class Disk {
  content: string
  writes: { at: number; content: string }[] = []
  constructor(content: string) {
    this.content = content
  }
  read() {
    return { content: this.content, sha256: sha(this.content), previewBaseUrl: "http://preview.test" }
  }
}

function setup(initial = FIXTURE, props: Partial<Parameters<typeof CanvasEditor>[0]> = {}) {
  const disk = new Disk(initial)
  const controller = new DocSessionController({ autosaveMs: 300, merge: mergeCanvas })
  controller.io = {
    async read() {
      return disk.read()
    },
    async write(content, expected) {
      if (expected !== null && expected !== sha(disk.content))
        return { outcome: "conflict" as const, currentSha256: sha(disk.content) }
      disk.content = content
      disk.writes.push({ at: Date.now(), content })
      return { outcome: "written" as const, sha256: sha(content) }
    },
  }
  function Host() {
    const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
    const session = useMemo<CanvasSession>(
      () => ({
        ...snap,
        setText: controller.setText,
        onExternalChange: controller.onExternalChange,
        resolveConflict: controller.resolveConflict,
      }),
      [snap],
    )
    return <CanvasEditor session={session} {...props} />
  }
  const utils = render(<Host />)
  act(() => controller.receive(disk.read()))
  /** Simulate an agent writing the file and the watcher firing. */
  const external = (content: string) => {
    disk.content = content
    act(() => controller.receive(disk.read()))
  }
  const node = (id: string) => {
    const el = [...utils.container.querySelectorAll<HTMLElement>(".canvas-node")].find(e =>
      e.querySelector(`[data-node-id="${id}"]`) || e.dataset.nodeId === id,
    )
    if (!el) throw new Error(`node ${id} not rendered`)
    return el
  }
  return { disk, controller, ...utils, external, node }
}

function pointer(el: Element, type: string, x: number, y: number) {
  const PE = (globalThis as any).PointerEvent
  el.dispatchEvent(new PE(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, pointerId: 1 }))
}

/** Each pointer event in its own act(), like separate browser tasks. */
function drag(el: Element, dx: number, dy: number) {
  act(() => pointer(el, "pointerdown", 100, 100))
  act(() => pointer(el, "pointermove", 100 + dx, 100 + dy))
  act(() => pointer(el, "pointerup", 100 + dx, 100 + dy))
  act(() => {
    fireEvent.click(el)
  })
}

describe("CanvasEditor", () => {
  it("renders every node, edge labels, and groups", () => {
    const { container } = setup()
    expect(container.querySelectorAll(".canvas-node")).toHaveLength(5)
    expect([...container.querySelectorAll(".jc-edge-label")].map(e => e.textContent)).toEqual([
      "opens",
      "edits",
      "routes",
    ])
  })

  it("writes a drag to disk within the autosave window, in the file's own formatting", async () => {
    const { disk, node } = setup()
    const t0 = Date.now()
    drag(node("tabs"), 40, 60)
    await act(() => sleep(700))
    expect(disk.writes).toHaveLength(1)
    expect(disk.writes[0].at - t0).toBeLessThan(1000)
    const tabs = parseCanvas(disk.content).nodes.find(n => n.id === "tabs")!
    expect([tabs.x, tabs.y]).toEqual([520, 160]) // 470+40 snapped to 20 → 520 (510→520), 100+60
    // Only the moved node's x/y lines differ: the 2-space style is kept.
    const before = FIXTURE.split("\n")
    const after = disk.content.split("\n")
    expect(after.length).toBe(before.length)
    expect(after.filter((l, i) => l !== before[i])).toEqual(['      "x": 520,', '      "y": 160,'])
  })

  it("Option-drag leaves text and image cards in place and drops copies at the pointer", async () => {
    const canvas = JSON.stringify({
      nodes: [
        { id: "txt", type: "text", x: 0, y: 0, width: 200, height: 100, text: "Hello" },
        { id: "img", type: "file", x: 400, y: 0, width: 200, height: 200, file: "photo.png" },
      ],
      edges: [{ id: "e1", fromNode: "txt", toNode: "img" }],
    })
    const { disk, node, container } = setup(canvas)
    const altPointer = (el: Element, type: string, x: number, y: number, altKey: boolean) => {
      const PE = (globalThis as any).PointerEvent
      el.dispatchEvent(new PE(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, pointerId: 1, altKey }))
    }
    // Select both (shift-click the second), then Option-drag the text card by (100, 200).
    const txt = node("txt")
    const img = node("img")
    act(() => altPointer(txt, "pointerdown", 10, 10, false))
    act(() => altPointer(txt, "pointerup", 10, 10, false))
    act(() => {
      img.dispatchEvent(new (globalThis as any).PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, clientX: 500, clientY: 10, pointerId: 1, shiftKey: true }))
    })
    act(() => altPointer(img, "pointerup", 500, 10, false))
    act(() => altPointer(txt, "pointerdown", 10, 10, true))
    act(() => altPointer(txt, "pointermove", 110, 210, true))
    // Mid-drag the originals stay drawn in place under the moving copies.
    expect(container.querySelectorAll("[data-drag-ghost] .canvas-node")).toHaveLength(2)
    act(() => altPointer(txt, "pointerup", 110, 210, true))
    expect(container.querySelector("[data-drag-ghost]")).toBeNull()
    await act(() => sleep(700))
    const saved = parseCanvas(disk.content)
    expect(saved.nodes).toHaveLength(4)
    expect(saved.nodes.find(n => n.id === "txt")).toMatchObject({ x: 0, y: 0 })
    expect(saved.nodes.find(n => n.id === "img")).toMatchObject({ x: 400, y: 0 })
    const copies = saved.nodes.filter(n => n.id !== "txt" && n.id !== "img")
    expect(copies).toEqual([
      expect.objectContaining({ type: "text", text: "Hello", x: 100, y: 200 }),
      expect.objectContaining({ type: "file", file: "photo.png", x: 500, y: 200 }),
    ])
    // The edge between them is copied too, joining the copies.
    expect(saved.edges).toHaveLength(2)
    expect(saved.edges[1]).toMatchObject({ fromNode: copies[0]!.id, toNode: copies[1]!.id })
    // The copies are now the selection.
    expect([...container.querySelectorAll(".jc-selected")].map(el => el.closest(".canvas-node")?.getAttribute("data-node-id")).sort()).toEqual(
      copies.map(n => n.id).sort(),
    )
  })

  it("a plain drag still moves the card (no copy)", async () => {
    const { disk, node } = setup()
    drag(node("tabs"), 40, 60)
    await act(() => sleep(700))
    expect(parseCanvas(disk.content).nodes).toHaveLength(parseCanvas(FIXTURE).nodes.length)
  })

  it("undo restores the previous layout and saves it", async () => {
    const { disk, node, container } = setup()
    drag(node("tabs"), 100, 0)
    act(() => {
      fireEvent.keyDown(container.querySelector(".jc-viewport")!, { key: "z", metaKey: true, ctrlKey: true })
    })
    await act(() => sleep(700))
    expect(disk.content).toBe(FIXTURE)
  })

  it("without the Markdown Editor plugin, edits a text node in a textarea and saves", async () => {
    const { disk, node } = setup()
    act(() => {
      fireEvent.doubleClick(node("settings"))
    })
    const textarea = node("settings").querySelector("textarea") as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    expect(document.activeElement).toBe(textarea)
    act(() => {
      fireEvent.change(textarea, { target: { value: textarea.value + " Edit" } })
    })
    // The textarea keeps what was typed (not snapped back to the buffer's last render).
    expect(textarea.value).toBe("Cmd-, and the ellipsis menu open one shared Settings tab. Edit")
    act(() => {
      fireEvent.change(textarea, { target: { value: textarea.value + "ed." } })
    })
    await act(() => sleep(700))
    expect(parseCanvas(disk.content).nodes.find(n => n.id === "settings")!.text).toBe(
      "Cmd-, and the ellipsis menu open one shared Settings tab. Edited.",
    )
  })

  it("edits with the registry's MdEditorView, picked up live when the Markdown Editor appears", async () => {
    const { disk, node } = setup()
    act(() => {
      fireEvent.doubleClick(node("settings"))
    })
    expect(node("settings").querySelector("textarea:not(.fake-md)")).toBeTruthy()
    // Markdown Editor enabled after the canvas loaded: publish the api and notify subscribers.
    const withdraw = publishFakeMarkdownEditor()
    await act(() => sleep(0))
    const editor = node("settings").querySelector(".fake-md") as HTMLTextAreaElement
    expect(editor).toBeTruthy()
    act(() => {
      fireEvent.change(editor, { target: { value: editor.value + " Via registry." } })
    })
    await act(() => sleep(700))
    expect(parseCanvas(disk.content).nodes.find(n => n.id === "settings")!.text).toBe(
      "Cmd-, and the ellipsis menu open one shared Settings tab. Via registry.",
    )
    // Disabled again: back to the textarea, still editing the same buffer.
    act(() => withdraw())
    expect(node("settings").querySelector(".fake-md")).toBeNull()
    expect((node("settings").querySelector("textarea") as HTMLTextAreaElement).value).toContain("Via registry.")
  })

  it("applies external changes live without moving the viewport or dropping selection", async () => {
    const { node, external, container } = setup()
    drag(node("autosave"), 0, 0) // click-select
    const content = container.querySelector<HTMLElement>(".jc-viewport > .relative")!
    const transformBefore = content.style.transform
    const data = parseCanvas(FIXTURE)
    data.nodes.find(n => n.id === "spec")!.x = 200
    data.nodes.find(n => n.id === "tabs")!.text = "Changed by an agent"
    external(JSON.stringify(data, null, 2))
    await act(() => sleep(50))
    expect(node("spec").style.left).toBe("200px")
    expect(node("tabs").textContent).toContain("Changed by an agent")
    expect(content.style.transform).toBe(transformBefore)
    // selection outline still on the selected node
    expect(node("autosave").querySelector(".jc-selected")).toBeTruthy()
  })

  it("merges an external change with a pending local drag", async () => {
    const { disk, node, external } = setup()
    drag(node("tabs"), 100, 0) // local, not yet saved
    const data = parseCanvas(FIXTURE)
    data.nodes.find(n => n.id === "settings")!.text = "agent text"
    external(JSON.stringify(data, null, 2))
    await act(() => sleep(700))
    const out = parseCanvas(disk.content)
    expect(out.nodes.find(n => n.id === "tabs")!.x).toBe(580)
    expect(out.nodes.find(n => n.id === "settings")!.text).toBe("agent text")
  })

  it("toolbar: sticky-note Text tool and T add a text card; zoom controls sit by the % menu", async () => {
    const { disk, container } = setup()
    const before = parseCanvas(disk.content).nodes.length
    const toolbar = container.querySelector(".jc-toolbar")!
    expect(toolbar.textContent).not.toContain("Fit")
    expect(toolbar.querySelector('[aria-label="Zoom in"]')).toBeNull()
    act(() => {
      fireEvent.click(toolbar.querySelector('[title="Text (T)"]')!)
    })
    act(() => {
      fireEvent.keyDown(container.querySelector(".jc-viewport")!, { key: "Escape" })
    })
    act(() => {
      fireEvent.keyDown(container.querySelector(".jc-viewport")!, { key: "t" })
    })
    await act(() => sleep(700))
    expect(parseCanvas(disk.content).nodes.length).toBe(before + 2)

    const status = container.querySelector(".jc-status")!
    const pct = () => status.querySelector(".jc-zoom-pct")!.textContent
    act(() => {
      fireEvent.click(status.querySelector('[aria-haspopup="menu"]')!)
    })
    const items = [...status.querySelectorAll('[role="menuitem"]')].map(b => b.textContent)
    expect(items[0]).toContain("Zoom to fit")
    expect(items.slice(1)).toEqual(["50%", "100%⌘0", "200%"].map(t => (isMacLike() ? t : t.replace("⌘", "Ctrl+"))))
    act(() => {
      fireEvent.click([...status.querySelectorAll('[role="menuitem"]')].find(b => b.textContent === "200%")!)
    })
    expect(pct()).toBe("200%")
    expect(status.querySelector('[role="menu"]')).toBeNull()
    act(() => {
      fireEvent.click(status.querySelector('[aria-label="Zoom out"]')!)
    })
    expect(pct()).toBe("141%")
  })

  it("attach: a picked file becomes a file card via onAttachFile; Link… adds a link card", async () => {
    const uploads: string[] = []
    const { disk, container } = setup(FIXTURE, {
      onAttachFile: async file => {
        uploads.push(file.name)
        return `attachments/${file.name}`
      },
    })
    const toolbar = container.querySelector(".jc-toolbar")!
    act(() => {
      fireEvent.click(toolbar.querySelector('[aria-label="Attach"]')!)
    })
    act(() => {
      fireEvent.click([...toolbar.querySelectorAll('[role="menuitem"]')].find(b => b.textContent?.includes("file"))!)
    })
    expect(toolbar.querySelector('[role="menu"]')).toBeNull()
    const input = toolbar.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(["hello"], "notes.pdf", { type: "application/pdf" })
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } })
      await sleep(0)
    })
    act(() => {
      fireEvent.click(toolbar.querySelector('[aria-label="Attach"]')!)
    })
    act(() => {
      fireEvent.click([...toolbar.querySelectorAll('[role="menuitem"]')].find(b => b.textContent?.includes("Link"))!)
    })
    act(() => {
      fireEvent.change(toolbar.querySelector('input[aria-label="Link URL"]')!, { target: { value: "jsoncanvas.org/spec" } })
    })
    act(() => {
      fireEvent.submit(toolbar.querySelector("form")!) // Enter submits; type=text, so no native URL validation
    })
    await act(() => sleep(700))
    const nodes = parseCanvas(disk.content).nodes
    expect(uploads).toEqual(["notes.pdf"])
    expect(nodes.find(n => n.type === "file" && n.file === "attachments/notes.pdf")).toMatchObject({ width: 400, height: 400 })
    expect(nodes.find(n => n.type === "link" && n.url === "https://jsoncanvas.org/spec")).toBeTruthy()
  })

  const clipboard = () => {
    const data = new Map<string, string>()
    return {
      files: [] as File[],
      getData: (type: string) => data.get(type) ?? "",
      setData: (type: string, value: string) => void data.set(type, value),
    }
  }

  it("copies cards with their edges as new cards, and leaves the originals alone", async () => {
    const { disk, container } = setup()
    const viewport = container.querySelector(".jc-viewport")!
    const before = parseCanvas(disk.content)
    const clipboardData = clipboard()
    act(() => {
      fireEvent.keyDown(viewport, { key: "a", metaKey: true, ctrlKey: true })
    })
    act(() => {
      fireEvent.copy(viewport, { clipboardData })
    })
    expect(clipboardData.getData("text/plain")).toContain("Cmd-, and the ellipsis menu")
    act(() => {
      fireEvent.paste(viewport, { clipboardData })
    })
    await act(() => sleep(700))
    const after = parseCanvas(disk.content)
    expect(after.nodes.slice(0, before.nodes.length)).toEqual(before.nodes)
    expect(after.nodes).toHaveLength(before.nodes.length * 2)
    expect(after.edges).toHaveLength(before.edges.length * 2)
    const ids = new Set(after.nodes.map(n => n.id))
    expect(ids.size).toBe(after.nodes.length)
    const fresh = new Set(after.nodes.slice(before.nodes.length).map(n => n.id))
    for (const e of after.edges.slice(before.edges.length)) expect(fresh.has(e.fromNode) && fresh.has(e.toNode)).toBe(true)
  })

  it("cut removes the card, paste brings it back, and undo steps back through both", async () => {
    const { disk, node, container } = setup()
    const viewport = container.querySelector(".jc-viewport")!
    const clipboardData = clipboard()
    drag(node("settings"), 0, 0)
    act(() => {
      fireEvent.cut(viewport, { clipboardData })
    })
    await act(() => sleep(700))
    expect(parseCanvas(disk.content).nodes.some(n => n.id === "settings")).toBe(false)
    act(() => {
      fireEvent.paste(viewport, { clipboardData })
    })
    await act(() => sleep(700))
    expect(parseCanvas(disk.content).nodes.at(-1)!.text).toBe("Cmd-, and the ellipsis menu open one shared Settings tab.")
    for (let i = 0; i < 2; i++)
      act(() => {
        fireEvent.keyDown(viewport, { key: "z", metaKey: true, ctrlKey: true })
      })
    await act(() => sleep(700))
    expect(disk.content).toBe(FIXTURE)
  })

  it("leaves copy and cut to the browser while editing a card, or with nothing selected", async () => {
    const { disk, node, container } = setup()
    const clipboardData = clipboard()
    expect(fireEvent.copy(container.querySelector(".jc-viewport")!, { clipboardData })).toBe(true)
    act(() => {
      fireEvent.doubleClick(node("settings"))
    })
    const textarea = node("settings").querySelector("textarea")!
    expect(fireEvent.cut(textarea, { clipboardData })).toBe(true)
    expect(clipboardData.getData("text/plain")).toBe("")
    expect(disk.content).toBe(FIXTURE)
  })

  it("a middle click (Linux primary-selection paste) adds nothing; Ctrl+V after it still pastes", async () => {
    const { disk, container } = setup()
    const viewport = container.querySelector(".jc-viewport")!
    const count = () => parseCanvas(disk.content).nodes.length
    const before = count()
    const clipboardData = clipboard()
    clipboardData.setData("text/plain", "selected text from another window")
    act(() => {
      fireEvent.mouseDown(viewport, { button: 1 })
      fireEvent.mouseUp(viewport, { button: 1 })
      fireEvent.paste(viewport, { clipboardData })
    })
    await act(() => sleep(700))
    expect(count()).toBe(before)
    act(() => {
      fireEvent.keyDown(viewport, { key: "v", ctrlKey: true })
      fireEvent.paste(viewport, { clipboardData })
    })
    await act(() => sleep(700))
    expect(count()).toBe(before + 1)
  })

  it("Space + drag pans from on top of a card without moving or selecting it; typing a space is untouched", async () => {
    const { disk, node, container } = setup()
    const viewport = container.querySelector<HTMLElement>(".jc-viewport")!
    const content = container.querySelector<HTMLElement>(".jc-viewport > .relative")!
    const card = node("tabs")
    const transformBefore = content.style.transform
    act(() => {
      fireEvent.keyDown(viewport, { key: " ", code: "Space" })
    })
    expect(viewport.classList.contains("jc-space-pan")).toBe(true)
    act(() => pointer(card, "pointerdown", 100, 100))
    act(() => pointer(window as unknown as Element, "pointermove", 160, 140))
    act(() => pointer(window as unknown as Element, "pointerup", 160, 140))
    act(() => {
      fireEvent.click(card)
      fireEvent.keyUp(window, { key: " ", code: "Space" })
    })
    expect(viewport.classList.contains("jc-space-pan")).toBe(false)
    expect(content.style.transform).not.toBe(transformBefore)
    expect(container.querySelector(".jc-selected")).toBeNull()
    await act(() => sleep(700))
    expect(disk.writes).toHaveLength(0)
    // In a text field Space is just a space.
    const input = document.createElement("textarea")
    viewport.appendChild(input)
    const typed = fireEvent.keyDown(input, { key: " ", code: "Space" })
    expect(typed).toBe(true) // not prevented
    expect(viewport.classList.contains("jc-space-pan")).toBe(false)
    input.remove()
  })

  it("Add to chat hands the selected cards to onAddToChat", () => {
    const added: string[][] = []
    const { node, container } = setup(undefined, { onAddToChat: nodes => added.push(nodes.map(n => n.id)) })
    expect(container.querySelector(".jc-add-to-chat")).toBeNull()
    drag(node("tabs"), 0, 0)
    act(() => {
      fireEvent.click(container.querySelector(".jc-add-to-chat")!)
    })
    expect(added).toEqual([["tabs"]])
  })

  it("pasted plain text becomes a text card", async () => {
    const { disk, container } = setup()
    const clipboardData = clipboard()
    clipboardData.setData("text/plain", "A pasted note")
    act(() => {
      fireEvent.paste(container.querySelector(".jc-viewport")!, { clipboardData })
    })
    await act(() => sleep(700))
    expect(parseCanvas(disk.content).nodes.at(-1)).toMatchObject({ type: "text", text: "A pasted note" })
  })

  it("links in an unselected text card open on one click: web links via onOpenUrl, relative paths via onOpenFile", () => {
    const canvas = JSON.stringify({
      nodes: [
        { id: "t", type: "text", x: 0, y: 0, width: 300, height: 120, text: "See [GitHub](https://github.com/x) and [docs](./docs/VISION.md)" },
      ],
      edges: [],
    })
    const urls: string[] = []
    const files: string[] = []
    const { container } = setup(canvas, { onOpenUrl: url => urls.push(url), onOpenFile: file => files.push(file) })
    const links = [...container.querySelectorAll<HTMLAnchorElement>(".jc-card-link")]
    expect(links.map(link => link.textContent)).toEqual(["GitHub", "docs"])
    act(() => {
      fireEvent.click(links[0]!)
      fireEvent.click(links[1]!)
    })
    expect(urls).toEqual(["https://github.com/x"])
    expect(files).toEqual(["docs/VISION.md"])
    // The click went to the link, not the card: nothing got selected.
    expect(container.querySelector(".jc-selected")).toBeNull()
  })

  it("attach without an upload handler offers links only", () => {
    const { container } = setup()
    act(() => {
      fireEvent.click(container.querySelector('[aria-label="Attach"]')!)
    })
    const fileItem = [...container.querySelectorAll('[role="menuitem"]')].find(b => b.textContent?.includes("file"))
    expect((fileItem as HTMLButtonElement).disabled).toBe(true)
  })
})
