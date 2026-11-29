/**
 * Resolves file-node paths to bb preview URLs.
 *
 * Obsidian stores file-node paths relative to the vault root; other tools (and Dave's fixtures)
 * write them relative to the canvas. The server gives us one preview root that contains both
 * the canvas folder and its vault root, and we probe candidates in order:
 *   1. relative to the canvas's folder
 *   2. relative to the enclosing Obsidian vault, if any
 *   3. relative to the preview root (workspace / thread-storage root)
 * The first that answers a HEAD request wins; results are cached per path.
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from "react"

export interface AssetRoot {
  /** Preview base URL for the root folder (no trailing slash). */
  baseUrl: string
  /** Canvas folder relative to the root, posix, "" when the canvas sits at the root. */
  canvasDir: string
  /** Folders (relative to root) to resolve file-node paths against, in order. */
  searchDirs: string[]
  /** Absolute host path of the root, used to build host file targets. */
  rootPath: string
  hostId: string | null
}

export interface ResolvedAsset {
  url: string
  /** Path relative to the asset root. */
  relPath: string
}

export function joinPosix(...parts: string[]): string | null {
  const out: string[] = []
  for (const part of parts.join("/").split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (out.length === 0) return null // escapes the root
      out.pop()
    } else out.push(part)
  }
  return out.join("/")
}

export function candidatePaths(file: string, searchDirs: string[]): string[] {
  const clean = file.replace(/^\/+/, "")
  const list = searchDirs.map(dir => joinPosix(dir, clean)).filter((p): p is string => !!p)
  return [...new Set(list)]
}

function encodePath(rel: string): string {
  return rel.split("/").map(encodeURIComponent).join("/")
}

export function assetUrl(root: AssetRoot, rel: string): string {
  return `${root.baseUrl}/${encodePath(rel)}`
}

export class AssetResolver {
  private cache = new Map<string, Promise<ResolvedAsset | null>>()
  constructor(readonly root: AssetRoot | null) {}

  resolve(file: string): Promise<ResolvedAsset | null> {
    const root = this.root
    if (!root || !file) return Promise.resolve(null)
    let p = this.cache.get(file)
    if (!p) {
      p = (async () => {
        const candidates = candidatePaths(file, root.searchDirs)
        for (const rel of candidates) {
          const url = assetUrl(root, rel)
          try {
            const r = await fetch(url, { method: "HEAD" })
            if (r.ok) return { url, relPath: rel }
          } catch {
            /* try next */
          }
        }
        // Nothing answered (or HEAD unsupported): fall back to the canvas-relative guess.
        const rel = candidates[0]
        return rel ? { url: assetUrl(root, rel), relPath: rel } : null
      })()
      this.cache.set(file, p)
    }
    return p
  }

  /** Drop cached lookups (e.g. after an external change that may have added files). */
  clear(): void {
    this.cache.clear()
  }
}

const AssetContext = createContext<AssetResolver>(new AssetResolver(null))

export function AssetProvider({ resolver, children }: { resolver: AssetResolver; children: ReactNode }) {
  return <AssetContext.Provider value={resolver}>{children}</AssetContext.Provider>
}

export function useAssetResolver(): AssetResolver {
  return useContext(AssetContext)
}

/** undefined while resolving, null if unresolvable. */
export function useAsset(file: string | undefined): ResolvedAsset | null | undefined {
  const resolver = useContext(AssetContext)
  const [state, setState] = useState<{ key: string; value: ResolvedAsset | null } | null>(null)
  const key = `${resolver.root?.baseUrl ?? ""}|${file ?? ""}`
  useEffect(() => {
    let cancelled = false
    if (!file) {
      setState({ key, value: null })
      return
    }
    void resolver.resolve(file).then(value => {
      if (!cancelled) setState({ key, value })
    })
    return () => {
      cancelled = true
    }
  }, [resolver, file, key])
  return state?.key === key ? state.value : undefined
}
