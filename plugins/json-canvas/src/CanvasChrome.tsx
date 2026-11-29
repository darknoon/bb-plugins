/**
 * Canvas chrome controls: the zoom group (top right) and the bottom toolbar's Text / Attach
 * tools. Classes are copied from bb's shared-ui Button (ghost) and DropdownMenu so the controls
 * match bb's own; icons come from bb's icon set via experimental_Icon, except the sticky note,
 * which bb doesn't ship (drawn here in the same stroke style).
 */
import { useEffect, useRef, useState, type ReactNode } from "react"
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app"

/** bb shared-ui Button, variant "ghost" (base + ghost classes), sized for the floating chrome. */
export const GHOST_BUTTON =
  "inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md text-xs font-medium text-foreground transition-colors duration-150 hover:duration-0 hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 aria-pressed:bg-state-active data-[state=open]:bg-state-active [&_[data-icon-root]]:pointer-events-none [&_[data-icon-root]]:size-4 [&_[data-icon-root]]:shrink-0"
export const ICON_BUTTON = `${GHOST_BUTTON} h-7 w-7`

/** bb shared-ui DropdownMenuContent / DropdownMenuItem / DropdownMenuShortcut. */
const MENU_CONTENT =
  "z-50 min-w-28 overflow-hidden whitespace-nowrap rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
const MENU_ITEM =
  "relative flex w-full cursor-default select-none items-center gap-2 rounded-sm px-2 py-[0.3125rem] text-left text-xs outline-none hover:bg-state-hover hover:text-foreground focus:bg-state-hover focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&>[data-icon-root]]:size-4 [&>[data-icon-root]]:shrink-0"
const MENU_SHORTCUT = "ml-auto pl-4 text-xs tracking-widest opacity-60"
const MENU_SEPARATOR = "-mx-1 my-1 h-px border-0 bg-muted"

export function StickyNoteIcon({ className }: { className?: string }) {
  return (
    <svg
      data-icon-root=""
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={className}
    >
      <path d="M20 13V7.5A4.5 4.5 0 0 0 15.5 3h-7A4.5 4.5 0 0 0 4 7.5v9A4.5 4.5 0 0 0 8.5 21H12" />
      <path d="M20 13h-3.5a4.5 4.5 0 0 0-4.5 4.5V21l8-8Z" />
      <path d="M8 8h8M8 12h4" />
    </svg>
  )
}

/** Close on outside pointerdown or Escape. */
function useDismiss(open: boolean, ref: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return
    const onPointer = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      e.stopPropagation()
      close()
    }
    document.addEventListener("pointerdown", onPointer, true)
    document.addEventListener("keydown", onKey, true)
    return () => {
      document.removeEventListener("pointerdown", onPointer, true)
      document.removeEventListener("keydown", onKey, true)
    }
  }, [open, ref, close])
}

function Menu({
  trigger,
  children,
  side,
  align,
}: {
  trigger: (props: { open: boolean; toggle: () => void }) => ReactNode
  children: (close: () => void) => ReactNode
  side: "top" | "bottom"
  align: "start" | "end"
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(() => setOpen(false)).current
  useDismiss(open, ref, close)
  return (
    <div ref={ref} className="relative">
      {trigger({ open, toggle: () => setOpen(v => !v) })}
      {open && (
        <div
          role="menu"
          className={`${MENU_CONTENT} absolute ${side === "top" ? "bottom-full mb-2" : "top-full mt-1"} ${
            align === "end" ? "right-0" : "left-0"
          }`}
        >
          {children(close)}
        </div>
      )}
    </div>
  )
}

function MenuItem({
  children,
  shortcut,
  onSelect,
  disabled,
}: {
  children: ReactNode
  shortcut?: string
  onSelect: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className={MENU_ITEM}
      disabled={disabled}
      data-disabled={disabled ? "" : undefined}
      onClick={onSelect}
    >
      {children}
      {shortcut && <span className={MENU_SHORTCUT}>{shortcut}</span>}
    </button>
  )
}

const ZOOM_PRESETS = [0.5, 1, 2]

/** − [ 100% ▾ ] +, with a fixed-width label so the buttons never shift. */
export function ZoomControls({
  zoom,
  setZoom,
  fit,
  modKey,
}: {
  zoom: number
  setZoom: (zoom: number) => void
  fit: () => void
  modKey: string
}) {
  const pct = Math.round(zoom * 100)
  return (
    <div className="flex items-center gap-0.5">
      <button
        type="button"
        className={ICON_BUTTON}
        title={`Zoom out (${modKey}-)`}
        aria-label="Zoom out"
        onClick={() => setZoom(zoom * 2 ** -0.5)}
      >
        <Icon name="Minus" />
      </button>
      <Menu
        side="bottom"
        align="end"
        trigger={({ open, toggle }) => (
          <button
            type="button"
            className={`${GHOST_BUTTON} h-7 px-1.5 tabular-nums`}
            data-state={open ? "open" : "closed"}
            aria-haspopup="menu"
            aria-expanded={open}
            title="Zoom options"
            onClick={toggle}
          >
            <span className="jc-zoom-pct inline-block min-w-[5ch] text-right">{pct}%</span>
            <Icon name="ChevronDown" className="!size-3.5 opacity-60" />
          </button>
        )}
      >
        {close => (
          <>
            <MenuItem
              shortcut="⇧1"
              onSelect={() => {
                fit()
                close()
              }}
            >
              Zoom to fit
            </MenuItem>
            <hr className={MENU_SEPARATOR} />
            {ZOOM_PRESETS.map(z => (
              <MenuItem
                key={z}
                shortcut={z === 1 ? `${modKey}0` : undefined}
                onSelect={() => {
                  setZoom(z)
                  close()
                }}
              >
                {z * 100}%
              </MenuItem>
            ))}
          </>
        )}
      </Menu>
      <button
        type="button"
        className={ICON_BUTTON}
        title={`Zoom in (${modKey}=)`}
        aria-label="Zoom in"
        onClick={() => setZoom(zoom * 2 ** 0.5)}
      >
        <Icon name="Plus" />
      </button>
    </div>
  )
}

/** Paperclip: choose a file (uploaded next to the canvas) or add a link. */
export function AttachMenu({
  disabled,
  canUpload,
  onFiles,
  onLink,
}: {
  disabled: boolean
  canUpload: boolean
  onFiles: (files: File[]) => void
  onLink: (url: string) => void
}) {
  const fileRef = useRef<HTMLInputElement>(null)
  const [linkMode, setLinkMode] = useState(false)
  const [url, setUrl] = useState("")
  const normalized = normalizeUrl(url)
  return (
    <>
      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        onChange={e => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ""
          if (files.length) onFiles(files)
        }}
      />
      <Menu
        side="top"
        align="start"
        trigger={({ open, toggle }) => (
          <button
            type="button"
            className={ICON_BUTTON}
            data-state={open ? "open" : "closed"}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label="Attach"
            title="Attach a file or link"
            disabled={disabled}
            onClick={() => {
              setLinkMode(false)
              setUrl("")
              toggle()
            }}
          >
            <Icon name="Paperclip" />
          </button>
        )}
      >
        {close =>
          linkMode ? (
            <form
              className="flex w-72 items-center gap-1 p-1"
              onSubmit={e => {
                e.preventDefault()
                if (!normalized) return
                onLink(normalized)
                close()
              }}
            >
              <input
                autoFocus
                type="text"
                autoComplete="off"
                spellCheck={false}
                inputMode="url"
                placeholder="https://…"
                aria-label="Link URL"
                value={url}
                onChange={e => setUrl(e.target.value)}
                className="h-7 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
              />
              <button
                type="submit"
                disabled={!normalized}
                className="inline-flex h-7 cursor-pointer items-center justify-center rounded-md bg-foreground px-3 text-xs font-medium text-background transition-colors duration-150 hover:bg-foreground/90 disabled:pointer-events-none disabled:opacity-50"
              >
                Add
              </button>
            </form>
          ) : (
            <>
              <MenuItem
                disabled={!canUpload}
                onSelect={() => {
                  close()
                  fileRef.current?.click()
                }}
              >
                <Icon name="FileAttachment" />
                Image or file…
              </MenuItem>
              <MenuItem onSelect={() => setLinkMode(true)}>
                <Icon name="Link" />
                Link…
              </MenuItem>
            </>
          )
        }
      </Menu>
    </>
  )
}

/** http(s) URL from user input ("example.com" → "https://example.com"), else null. */
export function normalizeUrl(input: string): string | null {
  const s = input.trim()
  if (!s || /\s/.test(s)) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`
  try {
    const u = new URL(withScheme)
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname.includes(".")) return null
    return u.href
  } catch {
    return null
  }
}
