import type { DocSource } from "./doc-session"

export type LiveFileTarget =
  | { kind: "workspace"; environmentId: string; path: string }
  | { kind: "host"; hostId: string; path: string }
  | { kind: "thread-storage"; threadId: string; path: string }

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

export function isExternalUrl(href: string): boolean {
  return SCHEME_RE.test(href) || href.startsWith("//")
}

function normalize(segments: string[], absolute: boolean): string | null {
  const out: string[] = []
  for (const seg of segments) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (out.length === 0) return null
      out.pop()
    } else out.push(seg)
  }
  return (absolute ? "/" : "") + out.join("/")
}

/**
 * Resolve a link as written in `fromPath` (in the source's path space: worktree-relative,
 * storage-relative, or absolute for host files). Wikilink-style targets without an
 * extension get ".md". Returns null for anchors, external URLs, and paths that escape
 * the root.
 */
export function resolveLinkPath(fromPath: string, href: string, absolute: boolean): string | null {
  if (!href || href.startsWith("#") || isExternalUrl(href)) return null
  let target = href.split("#")[0].split("?")[0]
  try {
    target = decodeURI(target)
  } catch {
    // keep as written
  }
  if (!target) return null
  const last = target.split("/").pop() ?? ""
  if (!last.includes(".")) target += ".md"
  const baseDir = fromPath.split("/").slice(0, -1)
  const segments = target.startsWith("/") && !absolute ? target.split("/") : [...baseDir, ...target.split("/")]
  if (target.startsWith("/") && absolute) return normalize(target.split("/"), true)
  return normalize(segments, absolute)
}

/** A bb preview target for `path` (already resolved) in `source`, when the client can build one. */
export function liveFileTarget(source: DocSource, path: string): LiveFileTarget | null {
  if (source.kind === "thread-storage" && source.threadId) return { kind: "thread-storage", threadId: source.threadId, path }
  if (source.kind === "workspace" && source.environmentId) return { kind: "workspace", environmentId: source.environmentId, path }
  if (source.kind === "host" && source.experimental_hostId) return { kind: "host", hostId: source.experimental_hostId, path }
  return null
}

export const MARKDOWN_EXTENSIONS = ["md", "mdx", "markdown"] as const

export function isMarkdownPath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? ""
  return (MARKDOWN_EXTENSIONS as readonly string[]).includes(ext)
}

/** Resolve an image URL against the doc folder's preview URL. */
export function resolveAssetUrl(url: string, previewBaseUrl: string | null): string {
  if (isExternalUrl(url) || url.startsWith("data:") || !previewBaseUrl) return url
  try {
    const base = new URL(previewBaseUrl, typeof location === "undefined" ? "http://localhost/" : location.href)
    return new URL(url.replace(/^\/+/, ""), base).href
  } catch {
    return url
  }
}
