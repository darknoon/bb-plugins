/**
 * JSON Canvas editor, ported from Dave's CanvasViewer. Dave's bridge commands/keybindings are
 * replaced by a local keydown handler; saving is the doc session's job (autosave only).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react"
import { CanvasDocument } from "./canvas/CanvasDocument"
import { CanvasDotGrid } from "./canvas/CanvasDotGrid"
import { CanvasEdgeLabel, CanvasEdgeView } from "./canvas/CanvasEdgeView"
import { CanvasNodeView, type ResizeHandle } from "./canvas/CanvasNodeView"
import { getAbstractionLevel, type AbstractionLevel } from "./canvas/abstraction"
import { ACCENT_COLORS } from "./canvas/colors"
import { clipCenter, clipSelection, cloneClip, readClip, writeClip, type CanvasClip } from "./canvas/clipboard"
import { computeBounds, newId, nodesInGroup, type CanvasNode } from "./canvas/types"
import { useCanvasViewport, type CanvasRect, type ViewportState } from "./canvas/useCanvasViewport"
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app"
import { CardLinkProvider, isWebUrl } from "./canvas/card-links"
import { AttachMenu, ICON_BUTTON, StickyNoteIcon, ZoomControls, normalizeUrl } from "./CanvasChrome"

/** The slice of doc-session's DocSession this editor needs. */
export interface CanvasSession {
  status: "loading" | "ready" | "missing" | "error"
  saveState: "saved" | "dirty" | "saving" | "conflict" | "error"
  error: string | null
  text: string
  setText(next: string): void
  onExternalChange(listener: (change: { previous: string; next: string }) => void): () => void
  resolveConflict(choice: "mine" | "theirs"): Promise<void>
}

const SNAP = 20
const MIN_SIZE = 40
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)

const noop = () => {}
/** A paste this soon after a middle-button press/release is X11 primary-selection paste. */
const MIDDLE_PASTE_WINDOW_MS = 1000

function snapVal(v: number): number {
  return Math.round(v / SNAP) * SNAP
}

function computeResizedRect(node: CanvasNode, handle: ResizeHandle, dx: number, dy: number) {
  let x = node.x
  let y = node.y
  let w = node.width
  let h = node.height
  if (handle.includes("w")) {
    const newX = Math.min(snapVal(x + dx), x + w - MIN_SIZE)
    w = w - (newX - x)
    x = newX
  }
  if (handle.includes("e")) w = Math.max(MIN_SIZE, snapVal(w + dx))
  if (handle.includes("n")) {
    const newY = Math.min(snapVal(y + dy), y + h - MIN_SIZE)
    h = h - (newY - y)
    y = newY
  }
  if (handle.includes("s")) h = Math.max(MIN_SIZE, snapVal(h + dy))
  return { x, y, width: w, height: h }
}

function rectsIntersect(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

function nodeInViewport(node: CanvasNode, rect: CanvasRect): boolean {
  return node.x + node.width > rect.left && node.x < rect.right && node.y + node.height > rect.top && node.y < rect.bottom
}

function viewportCenter(stateRef: RefObject<ViewportState>, el: HTMLElement | null) {
  const { zoom, scrollX, scrollY } = stateRef.current
  const w = el?.clientWidth ?? 400
  const h = el?.clientHeight ?? 600
  return { x: (scrollX + w / 2) / zoom, y: (scrollY + h / 2) / zoom }
}

/** A card roughly big enough for pasted text, capped so long text scrolls instead. */
function textCardSize(text: string) {
  const lines = text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 45)), 0)
  return { width: 400, height: Math.min(600, Math.max(60, snapVal(lines * 24 + 40))) }
}

function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null
  if (!el) return false
  return !!el.closest("input, textarea, select, [contenteditable='true'], .cm-editor")
}

export interface CanvasEditorProps {
  session: CanvasSession
  onOpenFile?: (file: string) => void
  /** Open a web link (http/https/mailto), e.g. in a bb browser tab. Defaults to window.open. */
  onOpenUrl?: (url: string) => void
  /**
   * Store a picked/dropped/pasted file next to the canvas; resolves to the file-node path.
   * Without it, Attach only offers links.
   */
  onAttachFile?: (file: File) => Promise<string>
  /** Mention the selected cards in the chat composer. Without it, no "Add to chat" button. */
  onAddToChat?: (nodes: CanvasNode[]) => void
  /** Called after external changes so cached asset lookups can be refreshed. */
  onExternalApplied?: () => void
}

export function CanvasEditor({ session, onOpenFile, onOpenUrl, onAttachFile, onAddToChat, onExternalApplied }: CanvasEditorProps) {
  const sessionRef = useRef(session)
  sessionRef.current = session
  const [canvasDoc] = useState(() => new CanvasDocument({ setText: t => sessionRef.current.setText(t) }))
  useEffect(() => () => canvasDoc.dispose(), [canvasDoc])

  // First load: take the session's text once it is ready. Later changes come only through
  // onExternalChange — never by diffing session.text, which lags our own synchronous edits.
  const loadedRef = useRef(false)
  useEffect(() => {
    if (loadedRef.current || session.status !== "ready") return
    loadedRef.current = true
    canvasDoc.applyExternal(session.text)
  }, [session.status, session.text, canvasDoc])

  const onExternalAppliedRef = useRef(onExternalApplied)
  onExternalAppliedRef.current = onExternalApplied
  useEffect(
    () =>
      session.onExternalChange(change => {
        loadedRef.current = true
        canvasDoc.applyExternal(change.next)
        onExternalAppliedRef.current?.()
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session.onExternalChange, canvasDoc],
  )

  const { canvas, loaded, parseError } = useSyncExternalStore(
    cb => {
      const sub = canvasDoc.onDidChange(cb)
      return () => sub.dispose()
    },
    () => canvasDoc.getState(),
  )

  const {
    containerRef,
    containerEl,
    contentRef,
    zoom,
    stateRef,
    visibleRect,
    zoomToFit,
    setZoom,
    touchDragActiveRef,
    dotGridRef,
  } = useCanvasViewport()
  const initializedRef = useRef(false)

  const [rawSelectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [dragDelta, setDragDelta] = useState<{ dx: number; dy: number; duplicate: boolean } | null>(null)
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null)
  const marqueeRef = useRef<{ startCanvasX: number; startCanvasY: number; containerRect: DOMRect } | null>(null)
  const [resizeState, setResizeState] = useState<{ nodeId: string; handle: ResizeHandle; dx: number; dy: number } | null>(
    null,
  )
  const [rawEditingNodeId, setEditingNodeId] = useState<string | null>(null)
  const wasSelectedAtDragStartRef = useRef(false)

  // Selection survives external changes by id; drop ids that no longer exist.
  const nodeIds = useMemo(() => new Set(canvas.nodes.map(n => n.id)), [canvas.nodes])
  const selectedIds = useMemo(() => {
    let stale = false
    for (const id of rawSelectedIds) if (!nodeIds.has(id)) stale = true
    return stale ? new Set([...rawSelectedIds].filter(id => nodeIds.has(id))) : rawSelectedIds
  }, [rawSelectedIds, nodeIds])
  const editingNodeId = rawEditingNodeId && nodeIds.has(rawEditingNodeId) ? rawEditingNodeId : null
  const selectedIdsRef = useRef(selectedIds)
  selectedIdsRef.current = selectedIds

  const abstractionLevelRef = useRef<AbstractionLevel>("full")
  const abstractionLevel = getAbstractionLevel(zoom, abstractionLevelRef.current)
  abstractionLevelRef.current = abstractionLevel

  // Zoom to fit on first load only — external changes must not move the viewport.
  useEffect(() => {
    if (!loaded || initializedRef.current || !containerEl) return
    initializedRef.current = true
    if (canvas.nodes.length === 0) return
    requestAnimationFrame(() => zoomToFit(computeBounds(canvas.nodes)))
  }, [loaded, canvas.nodes, zoomToFit, containerEl])

  /** Selected nodes plus everything inside selected groups (they move together). */
  const dragSet = useMemo(() => {
    const ids = new Set(selectedIds)
    for (const n of canvas.nodes) {
      if (n.type === "group" && selectedIds.has(n.id)) for (const c of nodesInGroup(n, canvas.nodes)) ids.add(c.id)
    }
    return ids
  }, [selectedIds, canvas.nodes])
  const dragSetRef = useRef(dragSet)
  dragSetRef.current = dragSet

  const nodeMap = useMemo(() => {
    const m = new Map<string, CanvasNode>()
    for (const n of canvas.nodes) {
      if (resizeState && n.id === resizeState.nodeId) {
        m.set(n.id, { ...n, ...computeResizedRect(n, resizeState.handle, resizeState.dx, resizeState.dy) })
      } else if (dragDelta && dragSet.has(n.id)) {
        m.set(n.id, { ...n, x: snapVal(n.x + dragDelta.dx), y: snapVal(n.y + dragDelta.dy) })
      } else {
        m.set(n.id, n)
      }
    }
    return m
  }, [canvas.nodes, dragDelta, dragSet, resizeState])

  const startEditing = useCallback(
    (id: string) => {
      if (!canvasDoc.editable) return
      canvasDoc.beginTextEdit()
      setSelectedIds(new Set([id]))
      setEditingNodeId(id)
    },
    [canvasDoc],
  )

  const stopEditing = useCallback(() => {
    setEditingNodeId(null)
    containerEl?.focus({ preventScroll: true })
  }, [containerEl])

  const addTextNode = useCallback(
    (at?: { x: number; y: number }) => {
      if (!canvasDoc.editable) return
      const c = at ?? viewportCenter(stateRef, containerEl)
      const node: CanvasNode = {
        id: newId(),
        type: "text",
        text: "",
        x: snapVal(c.x - 130),
        y: snapVal(c.y - 30),
        width: 260,
        height: 60,
      }
      canvasDoc.addNode(node)
      startEditing(node.id)
    },
    [canvasDoc, stateRef, containerEl, startEditing],
  )

  /** Add file/link cards centred on `at` (default: viewport centre), cascading when several. */
  const addCards = useCallback(
    (cards: Array<Pick<CanvasNode, "type" | "text" | "file" | "url" | "width" | "height">>, at?: { x: number; y: number }) => {
      if (!canvasDoc.editable || cards.length === 0) return
      const c = at ?? viewportCenter(stateRef, containerEl)
      const ids = cards.map((card, i) => {
        const node: CanvasNode = {
          id: newId(),
          ...card,
          x: snapVal(c.x - card.width / 2 + i * 40),
          y: snapVal(c.y - card.height / 2 + i * 40),
        }
        canvasDoc.addNode(node)
        return node.id
      })
      setSelectedIds(new Set(ids))
    },
    [canvasDoc, stateRef, containerEl],
  )

  const [attachError, setAttachError] = useState<string | null>(null)
  const attachFiles = useCallback(
    async (files: File[], at?: { x: number; y: number }) => {
      if (!onAttachFile || files.length === 0) return
      setAttachError(null)
      try {
        const cards = await Promise.all(
          files.map(async file => ({ type: "file" as const, file: await onAttachFile(file), ...(await cardSize(file)) })),
        )
        addCards(cards, at)
      } catch (error) {
        setAttachError(`Couldn't attach: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
    [onAttachFile, addCards],
  )
  const addLink = useCallback(
    (url: string, at?: { x: number; y: number }) => addCards([{ type: "link", url, width: 400, height: 300 }], at),
    [addCards],
  )

  /** Paste copied cards: beside the originals when those are still in view, else centred. */
  const pasteCountRef = useRef({ key: "", count: 0 })
  const pasteClip = useCallback(
    (clip: CanvasClip) => {
      const key = JSON.stringify(clip)
      const count = pasteCountRef.current.key === key ? pasteCountRef.current.count + 1 : 1
      pasteCountRef.current = { key, count }
      const view = viewportCenter(stateRef, containerEl)
      const { zoom } = stateRef.current
      const halfW = (containerEl?.clientWidth ?? 400) / 2 / zoom
      const halfH = (containerEl?.clientHeight ?? 600) / 2 / zoom
      const c = clipCenter(clip)
      const here = new Set(canvasDoc.canvas.nodes.map(n => n.id))
      const beside =
        clip.nodes.some(n => here.has(n.id)) && Math.abs(c.x - view.x) < halfW && Math.abs(c.y - view.y) < halfH
      const step = count * SNAP
      const pasted = beside
        ? cloneClip(clip, step, step)
        : cloneClip(clip, snapVal(view.x - c.x) + step - SNAP, snapVal(view.y - c.y) + step - SNAP)
      canvasDoc.applyEdit(data => ({
        ...data,
        nodes: [...data.nodes, ...pasted.nodes],
        edges: [...data.edges, ...pasted.edges],
      }))
      setSelectedIds(new Set(pasted.nodes.map(n => n.id)))
      setEditingNodeId(null)
    },
    [canvasDoc, stateRef, containerEl],
  )

  const deleteSelected = useCallback(() => {
    canvasDoc.deleteNodes(selectedIdsRef.current)
    setSelectedIds(new Set())
    setEditingNodeId(null)
  }, [canvasDoc])

  const setColor = useCallback(
    (color: string | undefined) => canvasDoc.updateNodes(selectedIdsRef.current, { color }),
    [canvasDoc],
  )

  const fit = useCallback(() => {
    if (canvasDoc.canvas.nodes.length) zoomToFit(computeBounds(canvasDoc.canvas.nodes))
  }, [canvasDoc, zoomToFit])

  // Keyboard: replaces Dave's bridge keybindings. Scoped to the canvas container.
  // Focus the canvas once when it mounts. Not in the keyboard effect below: that re-runs when
  // its callbacks change (e.g. entering edit mode) and would steal focus from the card editor.
  useEffect(() => {
    if (!containerEl) return
    containerEl.setAttribute("tabindex", "0")
    containerEl.style.outline = "none"
    containerEl.focus({ preventScroll: true })
  }, [containerEl])

  useEffect(() => {
    if (!containerEl) return
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey : e.ctrlKey
      if (isTypingTarget(e.target)) {
        if (e.key === "Escape") {
          e.preventDefault()
          e.stopPropagation()
          stopEditing()
        }
        return
      }
      const key = e.key.toLowerCase()
      let handled = true
      if (mod && key === "z" && !e.shiftKey) canvasDoc.undo()
      else if ((mod && key === "z" && e.shiftKey) || (mod && key === "y" && !isMac)) canvasDoc.redo()
      else if (!mod && (e.key === "Backspace" || e.key === "Delete")) deleteSelected()
      else if (mod && key === "a") setSelectedIds(new Set(canvasDoc.canvas.nodes.map(n => n.id)))
      else if (e.key === "Escape") {
        setSelectedIds(new Set())
        setEditingNodeId(null)
      } else if (mod && (key === "=" || key === "+")) setZoom(stateRef.current.zoom * 2 ** 0.25)
      else if (mod && key === "-") setZoom(stateRef.current.zoom * 2 ** -0.25)
      else if (mod && key === "0") setZoom(1)
      else if (e.shiftKey && key === "1") fit()
      else if (!mod && !e.shiftKey && !e.altKey && key === "t") addTextNode()
      else if (e.key === "Enter" && selectedIdsRef.current.size === 1) {
        const id = [...selectedIdsRef.current][0]
        const node = canvasDoc.canvas.nodes.find(n => n.id === id)
        if (node?.type === "text") startEditing(id)
        else handled = false
      } else handled = false
      if (handled) {
        e.preventDefault()
        e.stopPropagation()
      }
    }
    containerEl.addEventListener("keydown", onKeyDown)
    return () => containerEl.removeEventListener("keydown", onKeyDown)
  }, [containerEl, canvasDoc, deleteSelected, setZoom, stateRef, stopEditing, startEditing, fit, addTextNode])

  // Copy and cut the selected cards; paste cards, files, a URL or text. Drop files at the point.
  useEffect(() => {
    if (!containerEl) return
    const onDragOver = (e: DragEvent) => {
      if (!onAttachFile || !e.dataTransfer?.types.includes("Files")) return
      e.preventDefault()
      e.dataTransfer.dropEffect = "copy"
    }
    const onDrop = (e: DragEvent) => {
      const files = [...(e.dataTransfer?.files ?? [])]
      if (!onAttachFile || files.length === 0) return
      e.preventDefault()
      const rect = containerEl.getBoundingClientRect()
      const { zoom, scrollX, scrollY } = stateRef.current
      void attachFiles(files, {
        x: (e.clientX - rect.left + scrollX) / zoom,
        y: (e.clientY - rect.top + scrollY) / zoom,
      })
    }
    const copySelection = (e: ClipboardEvent): CanvasClip | null => {
      // Inside a card's editor the browser copies text; only whole cards are ours.
      if (isTypingTarget(e.target) || !e.clipboardData || selectedIdsRef.current.size === 0) return null
      const clip = clipSelection(canvasDoc.canvas, selectedIdsRef.current)
      writeClip(e.clipboardData, clip)
      e.preventDefault()
      return clip
    }
    const onCopy = (e: ClipboardEvent) => {
      copySelection(e)
    }
    const onCut = (e: ClipboardEvent) => {
      if (!canvasDoc.editable) return
      const clip = copySelection(e)
      if (!clip) return
      canvasDoc.deleteNodes(new Set(clip.nodes.map(n => n.id)))
      setSelectedIds(new Set())
      setEditingNodeId(null)
    }
    // Linux: a middle click pastes the primary selection (Firefox fires a real paste event).
    // On the canvas the middle button pans, so a paste right after it is never deliberate —
    // unless a paste shortcut was pressed in between. Text fields keep their middle-click paste.
    let lastMiddleButton = -Infinity
    let lastPasteKey = -Infinity
    const onMiddle = (e: MouseEvent) => {
      if (e.button === 1) lastMiddleButton = performance.now()
    }
    const onPasteKey = (e: KeyboardEvent) => {
      if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") || (e.shiftKey && e.key === "Insert"))
        lastPasteKey = performance.now()
    }
    const onPaste = (e: ClipboardEvent) => {
      if (isTypingTarget(e.target) || !canvasDoc.editable) return
      if (performance.now() - lastMiddleButton < MIDDLE_PASTE_WINDOW_MS && lastPasteKey < lastMiddleButton) {
        e.preventDefault()
        return
      }
      const clip = e.clipboardData ? readClip(e.clipboardData) : null
      if (clip) {
        e.preventDefault()
        pasteClip(clip)
        return
      }
      const files = [...(e.clipboardData?.files ?? [])]
      if (files.length && onAttachFile) {
        e.preventDefault()
        void attachFiles(files)
        return
      }
      const text = (e.clipboardData?.getData("text/plain") ?? "").trim()
      const url = /^https?:\/\//i.test(text) ? normalizeUrl(text) : null
      if (url) {
        e.preventDefault()
        addLink(url)
      } else if (text) {
        e.preventDefault()
        addCards([{ type: "text", text, ...textCardSize(text) }])
      }
    }
    containerEl.addEventListener("copy", onCopy)
    containerEl.addEventListener("cut", onCut)
    containerEl.addEventListener("dragover", onDragOver)
    containerEl.addEventListener("drop", onDrop)
    containerEl.addEventListener("paste", onPaste)
    for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "auxclick"] as const)
      containerEl.addEventListener(type, onMiddle, true)
    containerEl.addEventListener("keydown", onPasteKey, true)
    return () => {
      for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "auxclick"] as const)
        containerEl.removeEventListener(type, onMiddle, true)
      containerEl.removeEventListener("keydown", onPasteKey, true)
      containerEl.removeEventListener("dragover", onDragOver)
      containerEl.removeEventListener("drop", onDrop)
      containerEl.removeEventListener("paste", onPaste)
      containerEl.removeEventListener("copy", onCopy)
      containerEl.removeEventListener("cut", onCut)
    }
  }, [containerEl, onAttachFile, attachFiles, addLink, addCards, pasteClip, canvasDoc, stateRef])

  const clientToCanvas = useCallback(
    (clientX: number, clientY: number, containerRect: DOMRect) => {
      const { zoom, scrollX, scrollY } = stateRef.current
      return { x: (clientX - containerRect.left + scrollX) / zoom, y: (clientY - containerRect.top + scrollY) / zoom }
    },
    [stateRef],
  )

  const onNodeDragStart = useCallback((id: string, shiftKey: boolean) => {
    const sel = selectedIdsRef.current
    wasSelectedAtDragStartRef.current = sel.has(id)
    if (!sel.has(id)) setSelectedIds(shiftKey ? new Set([...sel, id]) : new Set([id]))
    setEditingNodeId(prev => (prev === id ? prev : null))
  }, [])

  const onNodeDrag = useCallback(
    (dx: number, dy: number, duplicate = false) => setDragDelta({ dx, dy, duplicate }),
    [],
  )

  const onNodeDragEnd = useCallback(
    (dx: number, dy: number, duplicate = false) => {
      setDragDelta(null)
      if (dx === 0 && dy === 0) return
      const ids = dragSetRef.current
      if (duplicate) {
        // Option-drag: the originals stay put; copies (with the edges between them) land at the drop.
        const originals = clipSelection(canvasDoc.canvas, ids)
        const copies = cloneClip(originals, 0, 0)
        const placed = copies.nodes.map(n => ({ ...n, x: snapVal(n.x + dx), y: snapVal(n.y + dy) }))
        canvasDoc.applyEdit(data => ({ ...data, nodes: [...data.nodes, ...placed], edges: [...data.edges, ...copies.edges] }))
        // The copies take over the selection (cloneClip keeps node order, so index i ↔ original i).
        const selected = selectedIdsRef.current
        setSelectedIds(new Set(placed.filter((_, i) => selected.has(originals.nodes[i]!.id)).map(n => n.id)))
        return
      }
      canvasDoc.applyEdit(data => ({
        ...data,
        nodes: data.nodes.map(n => (ids.has(n.id) ? { ...n, x: snapVal(n.x + dx), y: snapVal(n.y + dy) } : n)),
      }))
    },
    [canvasDoc],
  )

  const onNodeResizeStart = useCallback((id: string) => setSelectedIds(new Set([id])), [])
  const onNodeResize = useCallback(
    (id: string, handle: ResizeHandle, dx: number, dy: number) => setResizeState({ nodeId: id, handle, dx, dy }),
    [],
  )
  const onNodeResizeEnd = useCallback(
    (id: string, handle: ResizeHandle, dx: number, dy: number) => {
      setResizeState(null)
      const node = canvasDoc.canvas.nodes.find(n => n.id === id)
      if (!node) return
      const r = computeResizedRect(node, handle, dx, dy)
      if (r.x === node.x && r.y === node.y && r.width === node.width && r.height === node.height) return
      canvasDoc.updateNode(id, r)
    },
    [canvasDoc],
  )

  const onNodeClick = useCallback((id: string, e: React.MouseEvent) => {
    if (!wasSelectedAtDragStartRef.current) return
    if (e.shiftKey) {
      setSelectedIds(prev => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    } else {
      setSelectedIds(new Set([id]))
    }
  }, [])

  const onOpenLink = useCallback((url: string) => {
    if (isWebUrl(url)) {
      if (onOpenUrl) onOpenUrl(url)
      else window.open(url, "_blank", "noopener,noreferrer")
    } else onOpenFile?.(url)
  }, [onOpenFile, onOpenUrl])

  // Touch tap on background → deselect.
  const touchTapRef = useRef<{ x: number; y: number } | null>(null)
  const onContainerTouchStart = useCallback((e: React.TouchEvent) => {
    if (e.touches.length !== 1 || (e.target as HTMLElement).closest(".canvas-node, .jc-chrome")) {
      touchTapRef.current = null
      return
    }
    touchTapRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY }
  }, [])
  const onContainerTouchEnd = useCallback((e: React.TouchEvent) => {
    const start = touchTapRef.current
    touchTapRef.current = null
    if (!start) return
    const t = e.changedTouches[0]
    if (Math.abs(t.clientX - start.x) > 6 || Math.abs(t.clientY - start.y) > 6) return
    setSelectedIds(new Set())
    setEditingNodeId(null)
  }, [])

  // Background pointer → marquee selection.
  const onContainerPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0 || e.pointerType === "touch") return
      if ((e.target as HTMLElement).closest(".canvas-node, .jc-chrome")) return
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
      const p = clientToCanvas(e.clientX, e.clientY, rect)
      marqueeRef.current = { startCanvasX: p.x, startCanvasY: p.y, containerRect: rect }
      if (!e.shiftKey) setSelectedIds(new Set())
      setEditingNodeId(null)
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    },
    [clientToCanvas],
  )

  const onContainerPointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!marqueeRef.current) return
      const { startCanvasX, startCanvasY, containerRect } = marqueeRef.current
      const p = clientToCanvas(e.clientX, e.clientY, containerRect)
      setMarquee({
        x1: Math.min(startCanvasX, p.x),
        y1: Math.min(startCanvasY, p.y),
        x2: Math.max(startCanvasX, p.x),
        y2: Math.max(startCanvasY, p.y),
      })
    },
    [clientToCanvas],
  )

  const onContainerPointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (!marqueeRef.current) return
      const { startCanvasX, startCanvasY, containerRect } = marqueeRef.current
      const p = clientToCanvas(e.clientX, e.clientY, containerRect)
      marqueeRef.current = null
      const mx1 = Math.min(startCanvasX, p.x)
      const my1 = Math.min(startCanvasY, p.y)
      const w = Math.abs(p.x - startCanvasX)
      const h = Math.abs(p.y - startCanvasY)
      if (w > 5 / stateRef.current.zoom || h > 5 / stateRef.current.zoom) {
        const hits = new Set<string>()
        for (const node of canvasDoc.canvas.nodes) {
          if (node.type === "group") continue
          if (rectsIntersect({ x: mx1, y: my1, w, h }, { x: node.x, y: node.y, w: node.width, h: node.height }))
            hits.add(node.id)
        }
        setSelectedIds(prev => (e.shiftKey ? new Set([...prev, ...hits]) : hits))
      }
      setMarquee(null)
    },
    [clientToCanvas, canvasDoc, stateRef],
  )

  const onContainerDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest(".canvas-node, .jc-chrome")) return
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
      const p = clientToCanvas(e.clientX, e.clientY, rect)
      addTextNode({ x: p.x + 130, y: p.y + 30 })
    },
    [clientToCanvas, addTextNode],
  )

  const sortedNodes = useMemo(
    () =>
      [...canvas.nodes].sort((a, b) => {
        if (a.type === "group" && b.type !== "group") return -1
        if (a.type !== "group" && b.type === "group") return 1
        return 0
      }),
    [canvas.nodes],
  )

  const selectionColor = useMemo(() => {
    let color: string | undefined | null = null
    for (const n of canvas.nodes) {
      if (!selectedIds.has(n.id)) continue
      const c = n.color ?? ""
      if (color === null) color = c
      else if (color !== c) return undefined
    }
    return color
  }, [selectedIds, canvas.nodes])

  if (session.status === "missing") return <Centered>File not found.</Centered>
  if (session.status === "error" && !loaded) return <Centered>{session.error ?? "Could not open this canvas."}</Centered>
  if (!loaded) return <Centered>Loading canvas…</Centered>

  return (
    <div className="jc-root">
      <div
        ref={containerRef}
        className="jc-viewport"
        style={{ touchAction: "none" }}
        onPointerDownCapture={e => {
          // Node handlers preventDefault (no native focus), so focus the canvas ourselves
          // to keep Delete / undo / zoom keys working after a click.
          if (!isTypingTarget(e.target)) (e.currentTarget as HTMLElement).focus({ preventScroll: true })
        }}
        onPointerDown={onContainerPointerDown}
        onPointerMove={onContainerPointerMove}
        onPointerUp={onContainerPointerUp}
        onDoubleClick={onContainerDoubleClick}
        onTouchStart={onContainerTouchStart}
        onTouchEnd={onContainerTouchEnd}
      >
        <CanvasDotGrid ref={dotGridRef} />
        <div
          ref={contentRef}
          className="relative"
          style={{ transformOrigin: "0 0", width: 1, height: 1, "--canvas-zoom": zoom } as React.CSSProperties}
        >
          <svg className="absolute left-0 top-0 pointer-events-none" style={{ width: 1, height: 1, overflow: "visible" }}>
            {canvas.edges.map(edge => (
              <CanvasEdgeView key={edge.id} edge={edge} from={nodeMap.get(edge.fromNode)} to={nodeMap.get(edge.toNode)} />
            ))}
          </svg>

          {/* Option-drag: the originals stay drawn where they were while their copies follow the pointer. */}
          {dragDelta?.duplicate && (
            <div className="pointer-events-none" data-drag-ghost>
              {sortedNodes
                .filter(node => dragSet.has(node.id))
                .map(node => (
                  <CanvasNodeView
                    key={node.id}
                    node={node}
                    zoom={zoom}
                    abstractionLevel={abstractionLevel}
                    editing={false}
                    selected={false}
                    touchDragActiveRef={touchDragActiveRef}
                    onStartEditing={noop}
                    onClick={noop}
                    onDragStart={noop}
                    onDrag={noop}
                    onDragEnd={noop}
                    onResizeStart={noop}
                    onResize={noop}
                    onResizeEnd={noop}
                    canvasDoc={canvasDoc}
                  />
                ))}
            </div>
          )}

          <CardLinkProvider value={onOpenLink}>
          {sortedNodes.map(node => {
            const displayNode = nodeMap.get(node.id) ?? node
            const visible = nodeInViewport(displayNode, visibleRect)
            return (
              <CanvasNodeView
                key={node.id}
                node={displayNode}
                zoom={zoom}
                abstractionLevel={visible ? abstractionLevel : "abstract"}
                editing={editingNodeId === node.id}
                selected={selectedIds.has(node.id)}
                touchDragActiveRef={touchDragActiveRef}
                onStartEditing={startEditing}
                onOpenFile={onOpenFile}
                onOpenLink={onOpenLink}
                onClick={onNodeClick}
                onDragStart={onNodeDragStart}
                onDrag={onNodeDrag}
                onDragEnd={onNodeDragEnd}
                onResizeStart={onNodeResizeStart}
                onResize={onNodeResize}
                onResizeEnd={onNodeResizeEnd}
                canvasDoc={canvasDoc}
              />
            )
          })}
          </CardLinkProvider>

          {abstractionLevel === "full" &&
            canvas.edges.map(edge => (
              <CanvasEdgeLabel key={edge.id} edge={edge} from={nodeMap.get(edge.fromNode)} to={nodeMap.get(edge.toNode)} />
            ))}

          {marquee && (
            <div
              className="jc-marquee"
              style={{ left: marquee.x1, top: marquee.y1, width: marquee.x2 - marquee.x1, height: marquee.y2 - marquee.y1 }}
            />
          )}
        </div>
      </div>

      <div className="jc-chrome jc-status" onPointerDown={e => e.stopPropagation()}>
        <SaveIndicator session={session} />
        <ZoomControls zoom={zoom} setZoom={setZoom} fit={fit} modKey={isMac ? "⌘" : "Ctrl+"} />
      </div>

      {attachError && (
        <div className="jc-chrome jc-banner" role="status">
          {attachError}
          <button onClick={() => setAttachError(null)}>Dismiss</button>
        </div>
      )}

      {(parseError || session.saveState === "conflict") && (
        <div className="jc-chrome jc-banner">
          {parseError ?? "This canvas changed on disk in a way that can't be merged."}
          {!parseError && session.saveState === "conflict" && (
            <>
              <button onClick={() => void session.resolveConflict("theirs")}>Use disk</button>
              <button onClick={() => void session.resolveConflict("mine")}>Keep mine</button>
            </>
          )}
        </div>
      )}

      <div className="jc-chrome jc-toolbar" onPointerDown={e => e.stopPropagation()}>
        <button
          type="button"
          className={ICON_BUTTON}
          title="Text (T)"
          aria-label="Add text card"
          onClick={() => addTextNode()}
          disabled={!!parseError}
        >
          <StickyNoteIcon />
        </button>
        <AttachMenu
          disabled={!!parseError}
          canUpload={!!onAttachFile}
          onFiles={files => void attachFiles(files)}
          onLink={url => addLink(url)}
        />
        {selectedIds.size > 0 && (
          <>
            <span className="jc-sep" />
            <button
              className={`jc-swatch jc-swatch-none ${selectionColor === "" ? "is-active" : ""}`}
              title="No color"
              onClick={() => setColor(undefined)}
            />
            {Object.entries(ACCENT_COLORS).map(([k, c]) => (
              <button
                key={k}
                className={`jc-swatch ${selectionColor === k ? "is-active" : ""}`}
                style={{ background: c.css }}
                title={c.name}
                onClick={() => setColor(k)}
              />
            ))}
            <span className="jc-sep" />
            {onAddToChat && (
              <button
                title="Mention these cards in the chat"
                className="jc-add-to-chat"
                onClick={() => onAddToChat(clipSelection(canvasDoc.canvas, selectedIdsRef.current).nodes)}
              >
                <Icon name="MessageSquarePlus" className="size-3.5 text-muted-foreground" aria-hidden />
                Add to chat
              </button>
            )}
            <button title="Delete (Backspace)" onClick={deleteSelected}>
              Delete
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/** Autosave is the norm, so the normal states show nothing; only problems surface. */
function SaveIndicator({ session }: { session: CanvasSession }) {
  const label =
    session.saveState === "error" ? "Save failed" : session.saveState === "conflict" ? "Conflict" : null
  if (label === null) return null
  return (
    <span className={`jc-save jc-save-${session.saveState}`} title={session.error ?? undefined}>
      {label}
    </span>
  )
}

/** Card size for an attached file: images keep their aspect ratio, other files get a page shape. */
async function cardSize(file: File): Promise<{ width: number; height: number }> {
  if (file.type.startsWith("image/") && typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file)
      const { width, height } = bitmap
      bitmap.close()
      if (width > 0 && height > 0) {
        const w = Math.min(400, width)
        return { width: snapVal(w), height: snapVal((w * height) / width) }
      }
    } catch {
      /* unknown format: fall through */
    }
  }
  return file.type.startsWith("image/") ? { width: 400, height: 300 } : { width: 400, height: 400 }
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="jc-centered">{children}</div>
}
