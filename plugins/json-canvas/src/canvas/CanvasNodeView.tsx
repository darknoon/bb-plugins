import { useRef, useCallback, useState, useEffect, memo, type MutableRefObject } from "react"
import type { MdEditorViewHandle } from "../markdown-editor/api"
import { useMarkdownEditorApi } from "../markdown-editor/registry"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import type { CanvasNode } from "./types"
import { parseCanvas, computeBounds } from "./types"
import type { CanvasDocument } from "./CanvasDocument"
import type { AbstractionLevel } from "./abstraction"
import { resolveColor } from "./colors"
import { useAsset, useImageSrc, type ResolvedAsset } from "../assets"
import { CardLinkBase, cardMarkdownComponents } from "./card-links"
import type { NodeTextBuffer } from "./NodeTextBuffer"

export type ResizeHandle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw"

const HANDLE_CURSORS: Record<ResizeHandle, string> = {
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  nw: "nwse-resize",
  se: "nwse-resize",
}

const EDGE_HANDLES: { handle: ResizeHandle; className: string }[] = [
  { handle: "n", className: "absolute -top-[3px] left-[6px] right-[6px] h-[6px]" },
  { handle: "s", className: "absolute -bottom-[3px] left-[6px] right-[6px] h-[6px]" },
  { handle: "w", className: "absolute -left-[3px] top-[6px] bottom-[6px] w-[6px]" },
  { handle: "e", className: "absolute -right-[3px] top-[6px] bottom-[6px] w-[6px]" },
  { handle: "nw", className: "absolute -top-[3px] -left-[3px] size-[10px]" },
  { handle: "ne", className: "absolute -top-[3px] -right-[3px] size-[10px]" },
  { handle: "sw", className: "absolute -bottom-[3px] -left-[3px] size-[10px]" },
  { handle: "se", className: "absolute -bottom-[3px] -right-[3px] size-[10px]" },
]

const TOUCH_DWELL_MS = 250
const TOUCH_MOVE_THRESHOLD = 8 // px — if finger moves more than this before dwell, cancel drag

interface Props {
  node: CanvasNode
  zoom: number
  abstractionLevel: AbstractionLevel
  editing: boolean
  selected: boolean
  touchDragActiveRef: MutableRefObject<boolean>
  onStartEditing: (id: string) => void
  onOpenFile?: (file: string) => void
  onOpenLink?: (url: string) => void
  onClick: (id: string, e: React.MouseEvent) => void
  onDragStart: (id: string, shiftKey: boolean) => void
  /** `duplicate`: Option/Alt is held — drop a copy and leave the original in place. */
  onDrag: (dx: number, dy: number, duplicate?: boolean) => void
  onDragEnd: (dx: number, dy: number, duplicate?: boolean) => void
  onResizeStart: (id: string, handle: ResizeHandle) => void
  onResize: (id: string, handle: ResizeHandle, dx: number, dy: number) => void
  onResizeEnd: (id: string, handle: ResizeHandle, dx: number, dy: number) => void
  canvasDoc?: CanvasDocument
}

export const CanvasNodeView = memo(function CanvasNodeView({
  node,
  zoom,
  abstractionLevel,
  editing,
  selected,
  touchDragActiveRef,
  onStartEditing,
  onOpenFile,
  onOpenLink,
  onClick,
  onDragStart,
  onDrag,
  onDragEnd,
  onResizeStart,
  onResize,
  onResizeEnd,
  canvasDoc,
}: Props) {
  const dragRef = useRef<{ startX: number; startY: number } | null>(null)
  const didDragRef = useRef(false)
  const touchDwellRef = useRef<{
    timerId: ReturnType<typeof setTimeout>
    pointerId: number
    startX: number
    startY: number
    target: HTMLElement
  } | null>(null)

  // Clean up dwell timer on unmount
  useEffect(() => {
    return () => {
      if (touchDwellRef.current) {
        clearTimeout(touchDwellRef.current.timerId)
      }
    }
  }, [])

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      // Allow editor interaction when editing
      if (editing && (e.target as HTMLElement).closest("[data-md-editor]")) return
      if ((e.target as HTMLElement).closest("a, button, input, textarea, iframe")) return
      if (e.button !== 0) return

      if (e.pointerType === "touch") {
        e.stopPropagation()
        if (selected) {
          // Already selected — drag immediately (like Freeform)
          e.preventDefault()
          touchDragActiveRef.current = true
          dragRef.current = { startX: e.clientX, startY: e.clientY }
          didDragRef.current = false
          onDragStart(node.id, false)
          ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
        } else {
          // Start dwell timer — hold ~250ms to begin drag, move immediately to pan
          const { pointerId, clientX, clientY } = e
          const target = e.target as HTMLElement
          touchDwellRef.current = {
            timerId: setTimeout(() => {
              if (!touchDwellRef.current) return
              touchDragActiveRef.current = true
              dragRef.current = { startX: clientX, startY: clientY }
              didDragRef.current = false
              onDragStart(node.id, false)
              target.setPointerCapture(pointerId)
              touchDwellRef.current = null
            }, TOUCH_DWELL_MS),
            pointerId,
            startX: clientX,
            startY: clientY,
            target,
          }
        }
        return
      }

      // Mouse/pen — existing immediate-drag behavior
      e.preventDefault()
      e.stopPropagation()
      dragRef.current = { startX: e.clientX, startY: e.clientY }
      didDragRef.current = false
      onDragStart(node.id, e.shiftKey)
      ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    },
    [node.id, editing, selected, onDragStart, touchDragActiveRef],
  )

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      // If dwell timer is pending, check if finger moved too far (cancel → pan instead)
      if (touchDwellRef.current) {
        const dx = e.clientX - touchDwellRef.current.startX
        const dy = e.clientY - touchDwellRef.current.startY
        if (Math.abs(dx) > TOUCH_MOVE_THRESHOLD || Math.abs(dy) > TOUCH_MOVE_THRESHOLD) {
          clearTimeout(touchDwellRef.current.timerId)
          touchDwellRef.current = null
        }
        return
      }

      if (!dragRef.current) return
      const dx = (e.clientX - dragRef.current.startX) / zoom
      const dy = (e.clientY - dragRef.current.startY) / zoom
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
        didDragRef.current = true
      }
      onDrag(Math.round(dx), Math.round(dy), e.altKey)
    },
    [zoom, onDrag],
  )

  const onPointerUp = useCallback(
    (e: React.PointerEvent) => {
      // Dwell still pending — finger lifted before hold threshold. Treat as a tap to select.
      if (touchDwellRef.current) {
        clearTimeout(touchDwellRef.current.timerId)
        touchDwellRef.current = null
        // Select node on tap (so next touch will drag immediately)
        onDragStart(node.id, false)
        onDragEnd(0, 0)
        return
      }

      if (e.pointerType === "touch") {
        touchDragActiveRef.current = false
      }

      if (!dragRef.current) return
      const dx = Math.round((e.clientX - dragRef.current.startX) / zoom)
      const dy = Math.round((e.clientY - dragRef.current.startY) / zoom)
      dragRef.current = null
      onDragEnd(dx, dy, e.altKey)
    },
    [zoom, onDragEnd, node.id, onDragStart, touchDragActiveRef],
  )

  const onClickHandler = useCallback(
    (e: React.MouseEvent) => {
      if (didDragRef.current) return
      e.stopPropagation()
      onClick(node.id, e)
    },
    [node.id, onClick],
  )

  const onDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      if (node.type === "text") {
        e.stopPropagation()
        onStartEditing(node.id)
      } else if (node.type === "file" && node.file && onOpenFile) {
        e.stopPropagation()
        onOpenFile(node.file)
      } else if (node.type === "link" && node.url && onOpenLink) {
        e.stopPropagation()
        onOpenLink(node.url)
      }
    },
    [node.id, node.type, node.file, node.url, onStartEditing, onOpenFile, onOpenLink],
  )

  const isGroup = node.type === "group"
  const colors = resolveColor(node.color, isGroup)

  return (
    <div
      className={`canvas-node absolute ${isGroup ? "pointer-events-none" : ""}`}
      data-node-id={node.id}
      style={{
        left: node.x,
        top: node.y,
        width: node.width,
        height: node.height,
        zIndex: isGroup ? -1 : 0,
      }}
      onPointerDown={isGroup ? undefined : onPointerDown}
      onPointerMove={isGroup ? undefined : onPointerMove}
      onPointerUp={isGroup ? undefined : onPointerUp}
      onClick={isGroup ? undefined : onClickHandler}
      onDoubleClick={isGroup ? undefined : onDoubleClick}
    >
      {abstractionLevel === "full" && node.type === "file" && (
        <ViewConstantLabel name={node.file?.split("/").pop() ?? ""} zoom={zoom} />
      )}
      {abstractionLevel === "full" && node.type === "link" && (
        <ViewConstantLabel name={node.url ?? ""} zoom={zoom} />
      )}
      {abstractionLevel !== "abstract" && isGroup && node.label && (
        <GroupLabelHandle
          name={node.label}
          zoom={zoom}
          color={colors?.border}
          nodeId={node.id}
          onDragStart={onDragStart}
          onDrag={onDrag}
          onDragEnd={onDragEnd}
        />
      )}
      {isGroup ? (
        <GroupContent colors={colors} />
      ) : (
        <NodeCard
          node={node}
          colors={colors}
          abstractionLevel={abstractionLevel}
          zoom={zoom}
          editing={editing}
          selected={selected}
          canvasDoc={canvasDoc}
        />
      )}
      {selected && (
        <div
          className="jc-selected absolute inset-0 rounded-lg pointer-events-none"
          style={{
            boxShadow: `0 0 0 calc(2px / var(--canvas-zoom)) ${colors?.fg ?? "var(--ring)"}`,
          }}
        />
      )}
      {!isGroup &&
        EDGE_HANDLES.map(({ handle, className }) => (
          <ResizeHandleDiv
            key={handle}
            nodeId={node.id}
            handle={handle}
            className={className}
            zoom={zoom}
            onResizeStart={onResizeStart}
            onResize={onResize}
            onResizeEnd={onResizeEnd}
          />
        ))}
    </div>
  )
})

function ResizeHandleDiv({
  nodeId,
  handle,
  className,
  zoom,
  onResizeStart,
  onResize,
  onResizeEnd,
}: {
  nodeId: string
  handle: ResizeHandle
  className: string
  zoom: number
  onResizeStart: (id: string, handle: ResizeHandle) => void
  onResize: (id: string, handle: ResizeHandle, dx: number, dy: number) => void
  onResizeEnd: (id: string, handle: ResizeHandle, dx: number, dy: number) => void
}) {
  const startRef = useRef<{ x: number; y: number } | null>(null)

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return
      if (e.pointerType === "touch") return // No resize on touch — let viewport pan
      e.preventDefault()
      e.stopPropagation()
      startRef.current = { x: e.clientX, y: e.clientY }
      onResizeStart(nodeId, handle)
      ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    },
    [nodeId, handle, onResizeStart],
  )

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!startRef.current) return
      const dx = (e.clientX - startRef.current.x) / zoom
      const dy = (e.clientY - startRef.current.y) / zoom
      onResize(nodeId, handle, dx, dy)
    },
    [nodeId, handle, zoom, onResize],
  )

  const onPointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (!startRef.current) return
      const dx = (e.clientX - startRef.current.x) / zoom
      const dy = (e.clientY - startRef.current.y) / zoom
      startRef.current = null
      onResizeEnd(nodeId, handle, dx, dy)
    },
    [nodeId, handle, zoom, onResizeEnd],
  )

  return (
    <div
      className={`${className} z-10`}
      style={{ cursor: HANDLE_CURSORS[handle] }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
    />
  )
}

function GroupContent({ colors }: { colors?: { border: string; bg: string } }) {
  return (
    <div
      className="jc-group h-full w-full rounded-lg"
      style={{
        borderColor: colors?.border,
        backgroundColor: colors?.bg,
      }}
    />
  )
}

/** Does this node's file content render as an iframe? */
function hasIframeContent(node: CanvasNode): boolean {
  if (node.type !== "file" || !node.file) return false
  const ext = node.file.slice(node.file.lastIndexOf(".")).toLowerCase()
  return ext === ".html" || ext === ".htm"
}

function NodeCard({
  node,
  colors,
  abstractionLevel,
  zoom,
  editing,
  selected,
  canvasDoc,
}: {
  node: CanvasNode
  colors?: { border: string; bg: string }
  abstractionLevel: AbstractionLevel
  zoom: number
  editing: boolean
  selected: boolean
  canvasDoc?: CanvasDocument
}) {
  const bg = colors?.bg
  const cardStyle = { backgroundColor: bg, borderColor: colors?.border }
  // Abstract: just a colored rectangle
  if (abstractionLevel === "abstract") {
    return <div className="jc-card h-full w-full rounded-lg" style={cardStyle} />
  }

  // Medium: file/link nodes show title inside the card, text nodes are blank
  if (abstractionLevel === "medium") {
    const counterScale = Math.min(1 / zoom, 2)
    const title =
      node.type === "file"
        ? (node.file?.split("/").pop() ?? "")
        : node.type === "link"
          ? (node.url ?? "")
          : null
    return (
      <div className="jc-card relative h-full w-full overflow-hidden rounded-lg" style={cardStyle}>
        {title && (
          <div
            className="p-3 text-sm font-medium truncate origin-top-left"
            style={{ transform: `scale(${counterScale})` }}
          >
            {title}
          </div>
        )}
      </div>
    )
  }

  // Full: existing detailed rendering
  const interactive = selected || editing
  return (
    <div className="jc-card relative h-full w-full overflow-hidden rounded-lg" style={cardStyle}>
      <div className={interactive ? "h-full" : "h-full pointer-events-none"}>
        {node.type === "text" && (
          <TextContent
            key={node.id}
            buffer={canvasDoc?.getTextBuffer(node.id)}
            editing={editing}
          />
        )}
        {node.type === "file" && (
          <EmbeddedFilePreview file={node.file ?? ""} />
        )}
        {node.type === "link" && (
          <LinkContent url={node.url ?? ""} />
        )}
      </div>
      {/* Iframes ignore pointer-events:none on parent divs and create their own
         compositing layer, so they capture pointer events even when "blocked" by a
         parent wrapper. This corrupts the canvas drag system. Unlike text nodes
         (which support select-then-edit), iframe nodes are always non-interactive
         on canvas — double-click opens the file in a tab for interaction. */}
      {(node.type === "link" || hasIframeContent(node)) && (
        <div className="absolute inset-0 z-10" />
      )}
    </div>
  )
}

function useBufferText(buffer: NodeTextBuffer | undefined): string {
  const [, force] = useState(0)
  useEffect(() => {
    if (!buffer) return
    const sub = buffer.onDidChange(() => force(v => v + 1))
    return () => sub.dispose()
  }, [buffer])
  return buffer?.content ?? ""
}

const TextContent = memo(function TextContent({
  buffer,
  editing,
}: {
  buffer: NodeTextBuffer | undefined
  editing: boolean
}) {
  const text = useBufferText(buffer)
  // The Markdown Editor plugin's editor, when that plugin is enabled (cross-plugin registry).
  const markdownEditor = useMarkdownEditorApi()
  const editorRef = useRef<MdEditorViewHandle>(null)

  // Focus at the end when editing starts (or the editor appears mid-edit). An effect, not a
  // ref callback: MdEditorView creates its EditorView in its own (earlier-running) effect.
  useEffect(() => {
    if (editing && markdownEditor) editorRef.current?.focus("end")
  }, [editing, markdownEditor])

  if (!buffer) return null

  if (!editing) {
    // Read-only rendering: plain react-markdown, cheaper than an editor per node.
    return (
      <div className="jc-prose h-full overflow-hidden p-3 text-sm">
        <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={safeUrl} components={cardMarkdownComponents}>
          {text}
        </ReactMarkdown>
      </div>
    )
  }

  if (markdownEditor) {
    const { MdEditorView } = markdownEditor
    return (
      <div className="jc-node-editor h-full overflow-auto p-3 text-sm">
        <MdEditorView ref={editorRef} document={buffer} editable className="jc-cm" />
      </div>
    )
  }

  return <TextNodeTextarea text={text} onChange={next => buffer.replaceText(next)} />
})

/** Raw-markdown fallback when the Markdown Editor plugin isn't enabled. */
function TextNodeTextarea({ text, onChange }: { text: string; onChange: (next: string) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  // Local state: the buffer doesn't re-render us for our own edits (only external ones), so a
  // value bound straight to `text` would snap back on every keystroke.
  const [value, setValue] = useState(text)
  const lastText = useRef(text)
  if (text !== lastText.current) {
    // The prop moved: an external change (file sync, undo) or a catch-up re-render.
    lastText.current = text
    if (text !== value) setValue(text)
  }
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  return (
    <div className="jc-node-editor h-full p-3 text-sm">
      <textarea
        ref={ref}
        value={value}
        onChange={e => {
          setValue(e.target.value)
          onChange(e.target.value)
        }}
        spellCheck
        aria-label="Card text (markdown)"
        className="jc-node-textarea block h-full w-full resize-none border-0 bg-transparent p-0 outline-none"
      />
    </div>
  )
}

export type EmbeddedFilePreviewVariant = "inline" | "thumbnail"

export const EmbeddedFilePreview = memo(function EmbeddedFilePreview({
  file,
  variant = "inline",
}: {
  file: string
  /** "inline" — full content view (canvas nodes). "thumbnail" — compact preview (home cards). */
  variant?: EmbeddedFilePreviewVariant
}) {
  const asset = useAsset(file)
  if (asset === undefined) return <div className="h-full bg-muted/20" />
  if (asset === null) return <MissingFile file={file} />
  return <ResolvedFilePreview file={file} asset={asset} variant={variant} />
})

/**
 * The first URL seen for a path. Preview URLs are renewed every ~10 minutes; an iframe or a
 * fetched doc that already loaded keeps its URL instead of reloading (and blinking) each time.
 */
function usePinnedUrl(asset: ResolvedAsset): string {
  const [pinned, setPinned] = useState({ relPath: asset.relPath, url: asset.url })
  if (pinned.relPath !== asset.relPath) {
    setPinned({ relPath: asset.relPath, url: asset.url })
    return asset.url
  }
  return pinned.url
}

/** An image card: loaded once into memory, so scrolling it back into view costs no request. */
function CanvasImage({ asset, file, thumbnail }: { asset: ResolvedAsset; file: string; thumbnail: boolean }) {
  // Not found yet: show the name; the resolver keeps re-probing and swaps the image in when it lands.
  if (asset.missing) return <MissingFile file={file} />
  return <LoadedImage asset={asset} file={file} thumbnail={thumbnail} />
}

function LoadedImage({ asset, file, thumbnail }: { asset: ResolvedAsset; file: string; thumbnail: boolean }) {
  const src = useImageSrc(asset)
  if (src === null) return <MissingFile file={file} />
  return (
    <div className="flex h-full items-center justify-center bg-muted/30 overflow-hidden">
      {src && (
        <img
          src={src}
          alt={file}
          className={thumbnail ? "h-full w-full object-cover" : "max-h-full max-w-full object-contain"}
          draggable={false}
        />
      )}
    </div>
  )
}

function MissingFile({ file }: { file: string }) {
  return (
    <div className="flex h-full items-center justify-center p-3 text-sm text-muted-foreground">
      <span className="truncate">{file || "No file"}</span>
    </div>
  )
}

const ResolvedFilePreview = memo(function ResolvedFilePreview({
  file,
  asset,
  variant,
}: {
  file: string
  asset: ResolvedAsset
  variant: EmbeddedFilePreviewVariant
}) {
  const url = usePinnedUrl(asset)
  const isThumbnail = variant === "thumbnail"
  const ext = file.slice(file.lastIndexOf(".")).toLowerCase()
  const isImage = IMAGE_EXTS.includes(ext)
  const isMd = ext === ".md" || ext === ".mdx"
  const isCanvas = ext === ".canvas"
  const isHtml = ext === ".html" || ext === ".htm"

  if (isImage) return <CanvasImage asset={asset} file={file} thumbnail={isThumbnail} />

  if (isMd) {
    return (
      <CardLinkBase file={file}>
        <EmbeddedMarkdown file={file} url={url} variant={variant} />
      </CardLinkBase>
    )
  }

  if (isCanvas) {
    const slash = asset.relPath.lastIndexOf("/")
    return <EmbeddedCanvasPreview url={url} baseDir={slash === -1 ? "" : asset.relPath.slice(0, slash)} />
  }

  if (isHtml) {
    return <SandboxedHtml url={url} title={file.split("/").pop() ?? "HTML preview"} />
  }

  const isVideo = [".mov", ".mp4", ".webm", ".m4v", ".ogg"].includes(ext)
  if (isVideo) {
    return (
      <div className="flex h-full items-center justify-center bg-black overflow-hidden">
        <video
          src={`${url}#t=0.001`}
          className={
            isThumbnail ? "h-full w-full object-cover" : "max-h-full max-w-full object-contain"
          }
          controls={!isThumbnail}
          muted
          playsInline
          preload="metadata"
          draggable={false}
        />
      </div>
    )
  }

  const isCode = [
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".json",
    ".jsonl",
    ".css",
    ".scss",
    ".less",
    ".py",
    ".rb",
    ".rs",
    ".go",
    ".c",
    ".cpp",
    ".h",
    ".hpp",
    ".java",
    ".swift",
    ".sh",
    ".bash",
    ".zsh",
    ".yaml",
    ".yml",
    ".toml",
    ".ini",
    ".cfg",
    ".conf",
    ".xml",
    ".sql",
    ".txt",
    ".log",
    ".env",
    ".gitignore",
  ].includes(ext)
  if (isCode) {
    return <EmbeddedCodePreview url={url} />
  }

  // Unknown extension — safe blank. Never fetch as text
  // (a 64 MB .mov rendered as DOM text caused the SEV-1 lockup).
  return <div className="h-full bg-muted/20" />
})

/** Monospace preview of a text/code file. Fetches at most 128 KB. */
const EmbeddedCodePreview = memo(function EmbeddedCodePreview({ url }: { url: string }) {
  const MAX_BYTES = 128 * 1024
  const [text, setText] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch(url)
      .then(async r => {
        if (!r.ok || cancelled) return
        const len = r.headers.get("content-length")
        if (len && parseInt(len) > MAX_BYTES) {
          if (!cancelled) setText("[File too large to preview]")
          return
        }
        const body = await r.text()
        if (!cancelled) setText(body.length > MAX_BYTES ? body.slice(0, MAX_BYTES) : body)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [url])

  if (text == null) return null
  return (
    <pre className="h-full overflow-hidden p-10 text-xs leading-relaxed font-mono text-foreground/70 whitespace-pre">
      {text}
    </pre>
  )
})

function ViewConstantLabel({ name, zoom, color }: { name: string; zoom: number; color?: string }) {
  if (!name) return null
  const counterScale = Math.min(1 / zoom, 3)
  return (
    <div
      className="absolute left-0 text-xs font-medium whitespace-nowrap"
      style={{
        color: color ?? "var(--muted-foreground)",
        transform: `scale(${counterScale})`,
        transformOrigin: "0 100%",
        bottom: "100%",
        marginBottom: 4 * counterScale,
      }}
    >
      {name}
    </div>
  )
}

/** Draggable label handle for groups — selects on pointerdown, supports drag. */
function GroupLabelHandle({
  name,
  zoom,
  color,
  nodeId,
  onDragStart,
  onDrag,
  onDragEnd,
}: {
  name: string
  zoom: number
  color?: string
  nodeId: string
  onDragStart: (id: string, shiftKey: boolean) => void
  onDrag: (dx: number, dy: number) => void
  onDragEnd: (dx: number, dy: number) => void
}) {
  const dragRef = useRef<{ startX: number; startY: number } | null>(null)
  const didDragRef = useRef(false)
  const counterScale = Math.min(1 / zoom, 3)

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      dragRef.current = { startX: e.clientX, startY: e.clientY }
      didDragRef.current = false
      onDragStart(nodeId, e.shiftKey)
      ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    },
    [nodeId, onDragStart],
  )

  const handlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!dragRef.current) return
      const dx = (e.clientX - dragRef.current.startX) / zoom
      const dy = (e.clientY - dragRef.current.startY) / zoom
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) didDragRef.current = true
      onDrag(Math.round(dx), Math.round(dy))
    },
    [zoom, onDrag],
  )

  const handlePointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (!dragRef.current) return
      const dx = Math.round((e.clientX - dragRef.current.startX) / zoom)
      const dy = Math.round((e.clientY - dragRef.current.startY) / zoom)
      dragRef.current = null
      onDragEnd(dx, dy)
    },
    [zoom, onDragEnd],
  )

  return (
    <div
      className="absolute left-0 text-xs font-medium whitespace-nowrap pointer-events-auto cursor-grab active:cursor-grabbing select-none"
      style={{
        color: color ?? "var(--muted-foreground)",
        transform: `scale(${counterScale})`,
        transformOrigin: "0 100%",
        bottom: "100%",
        marginBottom: 4 * counterScale,
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
    >
      {name}
    </div>
  )
}

/** Most cards an embedded canvas preview draws; past this the rest are skipped. */
const EMBEDDED_CANVAS_MAX_NODES = 400
const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".avif"]

/**
 * A .canvas embedded as a file card: the nested board drawn for real — text, images, groups —
 * at its own coordinates and scaled to fit, so a board of boards can be reviewed at a glance.
 * Nested file paths resolve against the embedded canvas's folder first (`baseDir`).
 */
const EmbeddedCanvasPreview = memo(function EmbeddedCanvasPreview({ url, baseDir }: { url: string; baseDir: string }) {
  const [content, setContent] = useState<string | null>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState<{ width: number; height: number } | null>(null)

  useEffect(() => {
    fetch(url)
      .then(r => (r.ok ? r.text() : Promise.reject(r.status)))
      .then(setContent)
      .catch(() => setContent(null))
  }, [url])

  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry!.contentRect
      setBox(prev => (prev && prev.width === width && prev.height === height ? prev : { width, height }))
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [content])

  const canvas = content === null ? null : parseCanvas(content)
  const nodes = canvas?.nodes.slice(0, EMBEDDED_CANVAS_MAX_NODES) ?? []
  const bounds = nodes.length > 0 ? computeBounds(nodes) : null
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    return <div className="h-full bg-muted/20" />
  }
  const scale = box ? Math.min(box.width / bounds.width, box.height / bounds.height) : 0
  // Groups first so cards sit on top of them, as on the canvas.
  const ordered = [...nodes.filter(n => n.type === "group"), ...nodes.filter(n => n.type !== "group")]

  return (
    <div className="h-full w-full overflow-hidden bg-muted/20 p-3">
      <div ref={boxRef} className="relative h-full w-full">
        {scale > 0 && (
          <div
            className="absolute"
            data-embedded-canvas
            style={{
              left: (box!.width - bounds.width * scale) / 2,
              top: (box!.height - bounds.height * scale) / 2,
              width: bounds.width,
              height: bounds.height,
              transform: `scale(${scale})`,
              transformOrigin: "0 0",
            }}
          >
            {ordered.map(node => (
              <NestedCanvasNode key={node.id} node={node} left={bounds.left} top={bounds.top} baseDir={baseDir} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
})

function NestedCanvasNode({ node, left, top, baseDir }: { node: CanvasNode; left: number; top: number; baseDir: string }) {
  const isGroup = node.type === "group"
  const colors = resolveColor(node.color, isGroup)
  return (
    <div
      className="absolute overflow-hidden rounded-lg border"
      data-nested-node={node.type}
      style={{
        left: node.x - left,
        top: node.y - top,
        width: node.width,
        height: node.height,
        borderColor: colors?.border ?? "var(--border)",
        backgroundColor: colors?.bg ?? (isGroup ? "rgba(125, 125, 125, 0.06)" : "var(--card)"),
      }}
    >
      {isGroup && node.label && <div className="px-3 py-2 text-sm font-medium text-muted-foreground">{node.label}</div>}
      {node.type === "text" && (
        <div className="jc-prose h-full overflow-hidden p-3 text-sm">
          <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={safeUrl}>
            {node.text ?? ""}
          </ReactMarkdown>
        </div>
      )}
      {node.type === "file" && node.file && <NestedFile file={node.file} baseDir={baseDir} />}
      {node.type === "link" && node.url && (
        <div className="flex h-full items-center justify-center p-3 text-sm text-muted-foreground">
          <span className="truncate">{node.url}</span>
        </div>
      )}
    </div>
  )
}

/** A file card inside an embedded canvas: images for real, anything else by name (no recursion). */
function NestedFile({ file, baseDir }: { file: string; baseDir: string }) {
  const ext = file.slice(file.lastIndexOf(".")).toLowerCase()
  const isImage = IMAGE_EXTS.includes(ext)
  const asset = useAsset(isImage ? file : undefined, baseDir)
  if (isImage && asset) return <CanvasImage asset={asset} file={file} thumbnail={false} />
  if (isImage && asset === undefined) return <div className="h-full bg-muted/20" />
  return <MissingFile file={file.split("/").pop() ?? file} />
}

const EmbeddedMarkdown = memo(function EmbeddedMarkdown({
  file,
  url,
  variant = "inline",
}: {
  file: string
  url: string
  variant?: EmbeddedFilePreviewVariant
}) {
  const isThumbnail = variant === "thumbnail"
  const [content, setContent] = useState<string | null>(null)
  const baseName =
    file
      .split("/")
      .pop()
      ?.replace(/\.[^.]+$/, "") ?? file

  useEffect(() => {
    fetch(url)
      .then(r => (r.ok ? r.text() : Promise.reject(r.status)))
      .then(setContent)
      .catch(() => setContent(null))
  }, [url])

  if (content === null) {
    return (
      <div className="h-full p-3 text-sm">
        <span className="text-muted-foreground truncate">{file}</span>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      {!isThumbnail && (
        <div className="shrink-0 px-3 pt-3 pb-1">
          <span className="text-sm font-semibold">{baseName}</span>
        </div>
      )}
      <div
        className={`jc-prose flex-1 overflow-hidden text-sm ${isThumbnail ? "p-10" : "overflow-auto p-3"}`}
      >
        <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={safeUrl} components={cardMarkdownComponents}>
          {content}
        </ReactMarkdown>
      </div>
    </div>
  )
})

function LinkContent({ url }: { url: string }) {
  if (/^https?:\/\//i.test(url)) {
    // External URLs: load directly, no same-origin access.
    // Created imperatively to avoid React 19 reconciliation touching sandboxed frames.
    return <SandboxedIframe src={url} />
  }
  // Relative paths (e.g. Obsidian vault paths like "Projects/Dave/file.html") resolve like file nodes.
  return <RelativeLinkContent path={url} />
}

function RelativeLinkContent({ path }: { path: string }) {
  const asset = useAsset(path)
  if (asset === undefined) return <div className="h-full bg-muted/20" />
  if (asset === null) return <MissingFile file={path} />
  return <PinnedHtml asset={asset} />
}

function PinnedHtml({ asset }: { asset: ResolvedAsset }) {
  return <SandboxedHtml url={usePinnedUrl(asset)} />
}

/** Keep markdown links/images to http(s), mailto and relative paths. */
function safeUrl(url: string): string {
  return /^(https?:|mailto:|#|\/|\.|[^:]*$)/i.test(url) ? url : ""
}

/** Sandboxed iframe by src URL — created imperatively to avoid React 19 reconciliation crashes. */
function SandboxedIframe({ src }: { src: string }) {
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const iframe = document.createElement("iframe")
    iframe.src = src
    iframe.sandbox.add("allow-scripts")
    iframe.className = "h-full w-full border-0 bg-white"
    iframe.referrerPolicy = "no-referrer"
    container.appendChild(iframe)
    return () => {
      while (container.firstChild) container.removeChild(container.firstChild)
    }
  }, [src])

  return <div ref={containerRef} className="h-full w-full" />
}

/**
 * Fetch HTML via the parent (which has auth cookies), then render in a
 * sandboxed srcdoc iframe. The iframe gets allow-scripts but NOT
 * allow-same-origin, so it can run JS but can't touch the parent window.
 *
 * The iframe is created imperatively (not via React JSX) to avoid React 19's
 * property reconciliation touching the sandboxed frame and triggering
 * SecurityError → "Should not already be working" scheduler crash.
 */
function SandboxedHtml({ url, title }: { url: string; title?: string }) {
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    let cancelled = false

    fetch(url)
      .then(r => (r.ok ? r.text() : Promise.reject(new Error(`${r.status}`))))
      .then(html => {
        if (cancelled) return
        const iframe = document.createElement("iframe")
        iframe.sandbox.add("allow-scripts")
        iframe.className = "h-full w-full border-0 bg-white"
        if (title) iframe.title = title
        iframe.srcdoc = html
        container.appendChild(iframe)
      })
      .catch(() => {
        if (cancelled) return
        const iframe = document.createElement("iframe")
        iframe.sandbox.add("allow-scripts")
        iframe.className = "h-full w-full border-0 bg-white"
        iframe.srcdoc = "<p style='color:#888;padding:1em'>Failed to load</p>"
        container.appendChild(iframe)
      })

    return () => {
      cancelled = true
      while (container.firstChild) container.removeChild(container.firstChild)
    }
  }, [url, title])

  return <div ref={containerRef} className="h-full w-full" />
}
