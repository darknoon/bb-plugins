// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"
import { act, createRef } from "react"
import { createRoot } from "react-dom/client"
import { ExtensionHost, extensionHost } from "../md-editor/extension-host"
import { StringTextDocument } from "../md-editor/editor-base"
import type { MdEditorViewHandle } from "../md-editor/react"
import { getRegistry, publishRegistry, REGISTRY_KEY } from "./publish"
import type { MarkdownEditorApi, MarkdownEditorRegistry } from "./types"

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

describe("registry", () => {
  it("uses the namespaced, versioned Symbol.for key", () => {
    expect(REGISTRY_KEY).toBe(Symbol.for("darknoon.markdown-editor.v1"))
  })

  it("adopts a registry a consumer created first and drains its pending queue", () => {
    const target: Record<symbol, MarkdownEditorRegistry> = {}
    const seen: MarkdownEditorApi[] = []
    // Consumer loads first, exactly as the README snippet does.
    const r = (target[REGISTRY_KEY] ??= { pending: [] })
    r.pending.push(api => seen.push(api))
    const withdraw = publishRegistry(target, new ExtensionHost())
    expect(target[REGISTRY_KEY]).toBe(r)
    expect(seen).toHaveLength(1)
    expect(r.api).toBe(seen[0])
    expect(r.api!.version).toBe(1)
    expect(r.pending).toHaveLength(0)
    expect(typeof r.api!.cm.state.StateField.define).toBe("function")
    expect(typeof r.api!.cm.view.MatchDecorator).toBe("function")
    withdraw()
    expect(r.api).toBeUndefined()
  })

  it("notifies subscribers on publish and withdraw, and clears extensions on withdraw", () => {
    const target = {}
    const host = new ExtensionHost()
    const events: Array<MarkdownEditorApi | undefined> = []
    getRegistry(target).subscribers!.add(api => events.push(api))
    const withdraw = publishRegistry(target, host)
    events[0]!.registerExtension(cm => cm.view.EditorView.editable.of(false), { id: "x" })
    expect(host.extensions).toHaveLength(1)
    withdraw()
    expect(events).toHaveLength(2)
    expect(events[1]).toBeUndefined()
    expect(host.extensions).toHaveLength(0)
  })

  it("replaces a registration with the same id and survives a throwing factory", () => {
    const host = new ExtensionHost()
    const target = {}
    const withdraw = publishRegistry(target, host)
    const api = getRegistry(target).api!
    api.registerExtension(cm => cm.view.EditorView.editable.of(false), { id: "same" })
    api.registerExtension(cm => cm.view.EditorView.editable.of(true), { id: "same" })
    expect(host.extensions).toHaveLength(1)
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const reg = api.registerExtension(() => {
      throw new Error("boom")
    })
    expect(error).toHaveBeenCalled()
    error.mockRestore()
    reg.dispose()
    expect(host.extensions).toHaveLength(1)
    withdraw()
  })

  it("applies and removes a registered extension live in an open MdEditorView", async () => {
    const target = {}
    const withdraw = publishRegistry(target, extensionHost)
    const api = getRegistry(target).api!
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    const ref = createRef<MdEditorViewHandle>()
    const { MdEditorView } = api
    await act(async () => root.render(<MdEditorView ref={ref} document={new StringTextDocument("# A\n")} />))
    const view = ref.current!.getView()!
    expect(view.dom.classList.contains("from-registry")).toBe(false)
    const reg = api.registerExtension(cm => cm.view.EditorView.editorAttributes.of({ class: "from-registry" }))
    expect(ref.current!.getView()).toBe(view)
    expect(view.dom.classList.contains("from-registry")).toBe(true)
    reg.dispose()
    expect(view.dom.classList.contains("from-registry")).toBe(false)
    // Registered before the editor mounts: picked up at creation.
    api.registerExtension(cm => cm.view.EditorView.editorAttributes.of({ class: "early" }), { id: "early" })
    await act(async () => root.unmount())
    const root2 = createRoot(container)
    await act(async () => root2.render(<MdEditorView ref={ref} document={new StringTextDocument("x")} />))
    expect(ref.current!.getView()!.dom.classList.contains("early")).toBe(true)
    withdraw()
    expect(ref.current!.getView()!.dom.classList.contains("early")).toBe(false)
    await act(async () => root2.unmount())
  })
})
