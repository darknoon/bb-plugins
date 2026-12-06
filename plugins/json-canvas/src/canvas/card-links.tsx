// Links inside card markdown (text cards and embedded .md file cards).
//
// Cards are drag targets and their content ignores the pointer until selected, so a plain
// <a> was dead: unclickable on an unselected card, and on a selected one it tried to
// navigate the plugin frame. CardLink takes the pointer back, opens on a single click,
// and hands the href to the editor: web links go to a bb browser tab, relative paths open
// the file beside the canvas.
import { createContext, useContext, type AnchorHTMLAttributes, type ReactNode } from "react"
import type { Components } from "react-markdown"

/** Open a link found in card markdown. `href` is already resolved against the canvas folder. */
export type OpenCardLink = (href: string) => void

const CardLinkContext = createContext<OpenCardLink | null>(null)
/** Folder (relative to the canvas) that relative links in this subtree resolve against. */
const CardLinkBaseContext = createContext("")

export const CardLinkProvider = CardLinkContext.Provider

export function CardLinkBase({ file, children }: { file: string; children: ReactNode }) {
  const slash = file.lastIndexOf("/")
  return <CardLinkBaseContext.Provider value={slash === -1 ? "" : file.slice(0, slash)}>{children}</CardLinkBaseContext.Provider>
}

export function isWebUrl(href: string): boolean {
  return /^(https?:|mailto:)/i.test(href)
}

/** Resolve a relative link against a folder; null for in-page anchors and empty links. */
export function resolveCardHref(base: string, href: string): string | null {
  if (href === "" || href.startsWith("#")) return null
  if (isWebUrl(href)) return href
  let path = href.replace(/[?#].*$/, "")
  try {
    path = decodeURIComponent(path)
  } catch {
    // Keep it as written.
  }
  if (path === "") return null
  const parts = path.startsWith("/") ? [] : base.split("/").filter(Boolean)
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return parts.join("/")
}

function CardLink({ href, children, node: _node, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) {
  const open = useContext(CardLinkContext)
  const base = useContext(CardLinkBaseContext)
  const target = href === undefined ? null : resolveCardHref(base, href)
  if (target === null || open === null) return <a {...rest}>{children}</a>
  return (
    <a
      {...rest}
      href={href}
      title={href}
      className="jc-card-link pointer-events-auto cursor-pointer"
      onPointerDown={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}
      onClick={event => {
        event.preventDefault()
        event.stopPropagation()
        open(target)
      }}
    >
      {children}
    </a>
  )
}

export const cardMarkdownComponents: Components = { a: CardLink }
