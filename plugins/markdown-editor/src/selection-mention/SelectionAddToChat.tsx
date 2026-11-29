import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react"
import { createPortal } from "react-dom"
import { experimental_Icon as Icon, useComposer, useComposers, useRpc } from "@get-bb/plugin-sdk/app"
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view"
import type { DocSource } from "../doc-session"
import type { linkTargetMethods } from "../rpc"
import { SELECTION_MENTION_PROVIDER_ID, lineRangeOf } from "./format"

/*
 * "Add to chat" for a selection in the Markdown editor, copied from bb's
 * TimelineSelectionMenu (apps/app/src/components/thread/timeline/TimelineSelectionMenu.tsx):
 * same classes, icon, label, and anchoring (the mouse release point, above it unless the
 * drag went downwards, 6px offset, 8px collision padding). bb's version is a Radix popover;
 * plugins don't get Radix, so this places a fixed element itself.
 */

const SELECTION_ACTION_BUTTON_CLASS =
  "inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-xs text-foreground transition-colors hover:bg-surface-recessed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring select-none max-md:pointer-coarse:min-h-7 max-md:pointer-coarse:px-2 max-md:pointer-coarse:py-1"
const SELECTION_MENU_CONTENT_CLASS =
  "pointer-events-auto z-50 flex w-auto items-center gap-0.5 rounded-md border bg-popover p-0.5 text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95"
const COLLISION_PADDING = 8
const SIDE_OFFSET = 6
const DRAG_DIRECTION_THRESHOLD_PX = 4

type Side = "top" | "bottom"

interface Shown {
  from: number
  to: number
  /** Viewport point the menu hangs off, and where `from` was on screen when it was taken. */
  point: { x: number; y: number }
  side: Side
  base: { left: number; top: number }
}

type Listener = (view: EditorView, update: ViewUpdate | null) => void

/** A CodeMirror extension that reports selection/focus/geometry changes to one React listener. */
export function createSelectionTracker() {
  let listener: Listener | null = null
  const extension = ViewPlugin.define(view => {
    listener?.(view, null)
    return {
      update(update: ViewUpdate) {
        if (update.selectionSet || update.focusChanged || update.docChanged || update.geometryChanged) {
          listener?.(update.view, update)
        }
      },
    }
  })
  return {
    extension,
    listen(next: Listener) {
      listener = next
      return () => {
        if (listener === next) listener = null
      }
    },
  }
}
export type SelectionTracker = ReturnType<typeof createSelectionTracker>

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

export function SelectionAddToChat({
  tracker,
  path,
  source,
}: {
  tracker: SelectionTracker
  path: string
  source: DocSource
}) {
  const composer = useComposer()
  const onScreen = useComposers().some(c => c.key === composer.key)
  // A thread's draft persists, so a panel can always append to it, even when its composer
  // is off screen (compact layouts). Anywhere else (a plugin page, where useComposer() falls
  // back to the new-thread draft) only offer it while that composer is actually visible.
  const enabled = composer.scope.kind === "thread" || onScreen
  const rpc = useRpc<typeof linkTargetMethods>()

  const [shown, setShown] = useState<Shown | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const pointerRef = useRef<{ down: boolean; inEditor: boolean; start: { x: number; y: number } | null }>({
    down: false,
    inEditor: false,
    start: null,
  })
  const releaseRef = useRef<{ point: { x: number; y: number }; side: Side } | null>(null)

  const report = useCallback((view: EditorView | null) => {
    if (!view) return setShown(null)
    const sel = view.state.selection.main
    if (sel.empty || !view.hasFocus || view.state.sliceDoc(sel.from, sel.to).trim() === "") {
      return setShown(null)
    }
    const fromRect = view.coordsAtPos(sel.from)
    if (!fromRect) return setShown(null)
    const release = releaseRef.current
    const point = release?.point ?? { x: fromRect.left, y: fromRect.top }
    setShown(prev =>
      prev && prev.from === sel.from && prev.to === sel.to
        ? prev
        : {
            from: sel.from,
            to: sel.to,
            point,
            side: release?.side ?? "top",
            base: { left: fromRect.left, top: fromRect.top },
          },
    )
  }, [])

  // Selection changes from CodeMirror (keyboard, programmatic, focus, layout).
  useEffect(
    () =>
      tracker.listen((view, update) => {
        viewRef.current = view
        if (pointerRef.current.down && pointerRef.current.inEditor) return
        if (update?.selectionSet && !update.transactions.some(t => t.isUserEvent("select.pointer"))) {
          releaseRef.current = null
        }
        report(view)
      }),
    [tracker, report],
  )

  // Pointer anchoring, like bb: the release point, flipped below when dragging down.
  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      const view = viewRef.current
      const inEditor = !!view && event.target instanceof Node && view.dom.contains(event.target)
      pointerRef.current = { down: true, inEditor, start: inEditor ? { x: event.clientX, y: event.clientY } : null }
      if (inEditor) setShown(null)
    }
    const onUp = (event: PointerEvent) => {
      const { inEditor, start } = pointerRef.current
      pointerRef.current = { down: false, inEditor: false, start: null }
      if (!inEditor) return
      releaseRef.current =
        event.pointerType === "mouse" || event.pointerType === ""
          ? {
              point: { x: event.clientX, y: event.clientY },
              side: start && event.clientY - start.y > DRAG_DIRECTION_THRESHOLD_PX ? "bottom" : "top",
            }
          : null
      requestAnimationFrame(() => report(viewRef.current))
    }
    document.addEventListener("pointerdown", onDown, true)
    document.addEventListener("pointerup", onUp, true)
    return () => {
      document.removeEventListener("pointerdown", onDown, true)
      document.removeEventListener("pointerup", onUp, true)
    }
  }, [report])

  // Follow the selection while scrolling; dismiss once it leaves the editor's visible area.
  const [, setScrollTick] = useState(0)
  useEffect(() => {
    if (!shown) return
    const onScroll = () => {
      const view = viewRef.current
      const rect = view?.coordsAtPos(shown.from)
      const bounds = view?.scrollDOM.getBoundingClientRect()
      if (!view || !rect || !bounds || rect.bottom < bounds.top || rect.top > bounds.bottom) return setShown(null)
      setScrollTick(n => n + 1)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShown(null)
    }
    window.addEventListener("scroll", onScroll, true)
    window.addEventListener("resize", onScroll)
    document.addEventListener("keydown", onKey, true)
    return () => {
      window.removeEventListener("scroll", onScroll, true)
      window.removeEventListener("resize", onScroll)
      document.removeEventListener("keydown", onKey, true)
    }
  }, [shown])

  const addToChat = useCallback(() => {
    const view = viewRef.current
    if (!view || !shown) return
    const { from, to } = shown
    const text = view.state.sliceDoc(from, to)
    const range = lineRangeOf(view.state.doc.toString(), from, to)
    // Dismiss right away, like bb (which clears the page selection).
    view.dispatch({ selection: { anchor: to } })
    setShown(null)
    void rpc
      .call("saveSelectionMention", { path, source, ...range, text })
      .then(({ id, label }) => {
        const mention = { provider: SELECTION_MENTION_PROVIDER_ID, id, label }
        const current = composer.text
        const lead = current.length > 0 && !/\s$/.test(current) ? [" "] : []
        // Append, as bb's own "Add to chat" does; `end` also works while the composer is off screen.
        composer.insert([...lead, mention, " "], { at: "end" })
        composer.focus()
      })
      .catch(error => console.error("[markdown-editor] Add to chat failed", error))
  }, [composer, path, rpc, shown, source])

  if (!shown || !enabled) return null
  return <Menu shown={shown} view={viewRef.current} onAddToChat={addToChat} />
}

function Menu({ shown, view, onAddToChat }: { shown: Shown; view: EditorView | null; onAddToChat: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  // Recomputed every render so it tracks scrolling (the parent re-renders on scroll).
  const anchor = (() => {
    const now = view?.coordsAtPos(shown.from)
    const dx = now ? now.left - shown.base.left : 0
    const dy = now ? now.top - shown.base.top : 0
    const bounds = view?.scrollDOM.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight)
    return {
      x: clamp(shown.point.x + dx, bounds.left + COLLISION_PADDING, bounds.right - COLLISION_PADDING),
      y: clamp(shown.point.y + dy, bounds.top + COLLISION_PADDING, bounds.bottom - COLLISION_PADDING),
    }
  })()

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const { width, height } = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const above = anchor.y - SIDE_OFFSET - height
    const below = anchor.y + SIDE_OFFSET
    let top = shown.side === "top" ? above : below
    if (shown.side === "top" && above < COLLISION_PADDING) top = below
    if (shown.side === "bottom" && below + height > vh - COLLISION_PADDING) top = above
    const left = clamp(anchor.x - width / 2, COLLISION_PADDING, vw - COLLISION_PADDING - width)
    setPos(prev => (prev && prev.left === left && prev.top === top ? prev : { left, top }))
  })

  return createPortal(
    <div
      ref={ref}
      role="dialog"
      data-state="open"
      data-side={shown.side}
      data-md-selection-menu=""
      className={SELECTION_MENU_CONTENT_CLASS}
      style={{
        position: "fixed",
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        visibility: pos ? "visible" : "hidden",
      }}
    >
      <button
        type="button"
        className={SELECTION_ACTION_BUTTON_CLASS}
        // Keep the editor's focus and selection, like bb's preventOverlayTriggerSelection.
        onMouseDown={(event: MouseEvent) => event.preventDefault()}
        onClick={onAddToChat}
      >
        <Icon name="MessageSquarePlus" className="size-3.5 text-muted-foreground" aria-hidden="true" />
        Add to chat
      </button>
    </div>,
    document.body,
  )
}
