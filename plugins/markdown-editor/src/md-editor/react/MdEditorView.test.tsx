// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { createRef } from "react"
import { createRoot } from "react-dom/client"
import { act } from "react"
import { MdEditorView, type MdEditorViewHandle } from "./MdEditorView"
import { StringTextDocument } from "../editor-base"

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

describe("MdEditorView", () => {
  it("loads a swapped document prop into the same view", async () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    const ref = createRef<MdEditorViewHandle>()
    const a = new StringTextDocument("# A\n")
    const b = new StringTextDocument("# B\n")
    await act(async () => root.render(<MdEditorView ref={ref} document={a} />))
    const view = ref.current!.getView()!
    expect(view.state.doc.toString()).toBe("# A\n")
    await act(async () => root.render(<MdEditorView ref={ref} document={b} />))
    expect(ref.current!.getView()).toBe(view)
    expect(view.state.doc.toString()).toBe("# B\n")
    // Edits now flow to b, not a.
    view.dispatch({ changes: { from: 4, insert: "x" } })
    expect(b.content).toBe("# B\nx")
    expect(a.content).toBe("# A\n")
    await act(async () => root.unmount())
  })
})
