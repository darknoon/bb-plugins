/**
 * Resolves file-node paths to bb preview URLs, and keeps loaded images in memory.
 *
 * Obsidian stores file-node paths relative to the vault root; other tools (and Dave's fixtures)
 * write them relative to the canvas. The server gives us one preview root that contains both
 * the canvas folder and its vault root, and we probe candidates in order:
 *   1. relative to the canvas's folder
 *   2. relative to the enclosing Obsidian vault, if any
 *   3. relative to the preview root (workspace / thread-storage root)
 * The first that answers a HEAD request wins.
 *
 * One resolver lives as long as the open canvas, so network stays proportional to what changed:
 * - A found path is probed once. External edits (an agent adding cards) don't re-probe it;
 *   only paths that weren't found are retried, on every external edit and on a short backoff,
 *   so a card whose image lands after the canvas edit still shows up within seconds.
 * - Images are fetched once into object URLs keyed by path. Previews are served without
 *   validators (no ETag/Last-Modified), so with `no-cache` every <img> remount — a card
 *   scrolling back into view, zooming back in — used to be a full GET. Now it's no request.
 * - Preview URLs expire (~10 min). A renewed root only changes URLs: images keep their object
 *   URLs, and a HEAD per loaded image compares sizes so an image rewritten in place reloads.
 */
import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react"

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
  /** No candidate answered; `url` is the canvas-relative guess. */
  missing?: boolean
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

/** Retry delays for a path that wasn't found (its file may still be being written). */
const MISSING_RETRY_MS = [2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 60_000, 60_000, 60_000]

interface Entry {
  file: string
  baseDir: string | undefined
  promise: Promise<{ relPath: string; missing: boolean } | null>
  settled?: { relPath: string; missing: boolean } | null
  retry?: ReturnType<typeof setTimeout>
  tries: number
}

interface ImageEntry {
  promise: Promise<string | null>
  objectUrl?: string
  size?: string | null
}

function entryKey(file: string, baseDir: string | undefined): string {
  return baseDir === undefined ? file : `${baseDir}\u0000${file}`
}

function sameRootFolder(a: AssetRoot, b: AssetRoot): boolean {
  return a.rootPath === b.rootPath && a.hostId === b.hostId && a.searchDirs.join("\n") === b.searchDirs.join("\n")
}

export class AssetResolver {
  private entries = new Map<string, Entry>()
  private images = new Map<string, ImageEntry>()
  private listeners = new Set<() => void>()
  private disposed = false
  /** Bumped whenever a lookup or image may have changed; components re-read on change. */
  version = 0

  constructor(public root: AssetRoot | null) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  readonly getVersion = (): number => this.version

  private notify(): void {
    this.version++
    for (const listener of this.listeners) listener()
  }

  /** A renewed preview root: same folder means only URLs change; anything else starts over. */
  setRoot(root: AssetRoot | null): void {
    const previous = this.root
    if (previous?.baseUrl === root?.baseUrl) return
    this.root = root
    if (!previous || !root || !sameRootFolder(previous, root)) {
      this.reset()
    } else {
      void this.revalidateImages()
    }
    this.notify()
  }

  /**
   * `baseDir` (relative to the root) is tried first — for files referenced from another file,
   * such as the cards of an embedded .canvas, which are relative to that canvas's folder.
   */
  resolve(file: string, baseDir?: string): Promise<ResolvedAsset | null> {
    const root = this.root
    if (!root || !file) return Promise.resolve(null)
    const key = entryKey(file, baseDir)
    let entry = this.entries.get(key)
    if (!entry) {
      entry = this.probe(file, baseDir, root, 0)
      this.entries.set(key, entry)
    }
    return entry.promise.then(found => {
      const current = this.root
      return found && current ? { url: assetUrl(current, found.relPath), relPath: found.relPath, missing: found.missing } : null
    })
  }

  /** The resolved asset if already known, so a remount can render without waiting a tick. */
  peek(file: string, baseDir?: string): ResolvedAsset | null | undefined {
    const settled = this.entries.get(entryKey(file, baseDir))?.settled
    if (settled === undefined || !this.root) return undefined
    if (settled === null) return null
    return { url: assetUrl(this.root, settled.relPath), relPath: settled.relPath, missing: settled.missing }
  }

  private probe(file: string, baseDir: string | undefined, root: AssetRoot, tries: number): Entry {
    const entry: Entry = { file, baseDir, tries, promise: Promise.resolve(null) }
    const key = entryKey(file, baseDir)
    entry.promise = (async () => {
      const candidates = candidatePaths(file, baseDir === undefined ? root.searchDirs : [baseDir, ...root.searchDirs])
      for (const rel of candidates) {
        try {
          const r = await fetch(assetUrl(root, rel), { method: "HEAD" })
          if (r.ok) return { relPath: rel, missing: false }
        } catch {
          /* try next */
        }
      }
      // Nothing answered (or HEAD unsupported): fall back to the canvas-relative guess.
      const rel = candidates[0]
      return rel ? { relPath: rel, missing: true } : null
    })()
    void entry.promise.then(found => {
      entry.settled = found
      if (found?.missing && !this.disposed && this.entries.get(key) === entry && tries < MISSING_RETRY_MS.length) {
        entry.retry = setTimeout(() => this.reprobe(key, entry), MISSING_RETRY_MS[tries])
      }
    })
    return entry
  }

  private reprobe(key: string, stale: Entry): void {
    const root = this.root
    if (this.disposed || !root || this.entries.get(key) !== stale) return
    const next = this.probe(stale.file, stale.baseDir, root, stale.tries + 1)
    this.entries.set(key, next)
    void next.promise.then(found => {
      if (found && !found.missing) {
        this.images.delete(found.relPath)
        this.notify()
      }
    })
  }

  /**
   * After an external edit: retry only the paths that weren't found (an agent may have just
   * written the file). Found paths are left alone — re-probing them all was a HEAD per image
   * on every edit.
   */
  onExternalChange(): void {
    let dropped = false
    for (const [file, entry] of this.entries) {
      if (entry.settled?.missing || entry.settled === null) {
        clearTimeout(entry.retry)
        this.entries.delete(file)
        if (entry.settled) this.images.delete(entry.settled.relPath)
        dropped = true
      }
    }
    if (dropped) this.notify()
  }

  /** Drop every cached lookup and image. */
  clear(): void {
    this.reset()
    this.notify()
  }

  /** An object URL for an image, fetched once per path; null if it couldn't be loaded. */
  loadImage(asset: ResolvedAsset): Promise<string | null> {
    let entry = this.images.get(asset.relPath)
    if (!entry) {
      entry = { promise: Promise.resolve(null) }
      const created = entry
      entry.promise = this.fetchImage(asset.url).then(result => {
        if (!result) {
          // Don't remember failures: the next mount (or an external edit) tries again.
          if (this.images.get(asset.relPath) === created) this.images.delete(asset.relPath)
          return null
        }
        created.objectUrl = result.objectUrl
        created.size = result.size
        return result.objectUrl
      })
      this.images.set(asset.relPath, entry)
    }
    return entry.promise
  }

  /** Already-loaded object URL for a path, for a synchronous first render. */
  peekImage(relPath: string): string | undefined {
    return this.images.get(relPath)?.objectUrl
  }

  private async fetchImage(url: string): Promise<{ objectUrl: string; size: string | null } | null> {
    try {
      const r = await fetch(url)
      if (!r.ok) return null
      const blob = await r.blob()
      if (this.disposed) return null
      return { objectUrl: URL.createObjectURL(blob), size: r.headers.get("content-length") ?? String(blob.size) }
    } catch {
      return null
    }
  }

  /** On a renewed root: one HEAD per loaded image; reload only those whose size changed. */
  private async revalidateImages(): Promise<void> {
    const root = this.root
    if (!root) return
    let changed = false
    await Promise.all(
      [...this.images].map(async ([relPath, entry]) => {
        if (!entry.objectUrl) return
        try {
          const r = await fetch(assetUrl(root, relPath), { method: "HEAD" })
          const size = r.headers.get("content-length")
          if (!r.ok || size === null || size === entry.size) return
        } catch {
          return
        }
        const fresh = await this.fetchImage(assetUrl(root, relPath))
        if (!fresh || this.images.get(relPath) !== entry) return
        const old = entry.objectUrl
        entry.objectUrl = fresh.objectUrl
        entry.size = fresh.size
        entry.promise = Promise.resolve(fresh.objectUrl)
        // Let <img>s switch to the new URL before the old one goes away.
        setTimeout(() => URL.revokeObjectURL(old), 5_000)
        changed = true
      }),
    )
    if (changed) this.notify()
  }

  private reset(): void {
    for (const entry of this.entries.values()) clearTimeout(entry.retry)
    this.entries.clear()
    for (const image of this.images.values()) if (image.objectUrl) URL.revokeObjectURL(image.objectUrl)
    this.images.clear()
  }

  /** (Re)start after mount; pairs with dispose() so a StrictMode remount keeps working. */
  activate(): void {
    this.disposed = false
  }

  /** Release object URLs and timers when the canvas closes. */
  dispose(): void {
    this.disposed = true
    this.reset()
  }
}

const AssetContext = createContext<AssetResolver>(new AssetResolver(null))

export function AssetProvider({ resolver, children }: { resolver: AssetResolver; children: ReactNode }) {
  return <AssetContext.Provider value={resolver}>{children}</AssetContext.Provider>
}

export function useAssetResolver(): AssetResolver {
  return useContext(AssetContext)
}

function sameAsset(a: ResolvedAsset | null | undefined, b: ResolvedAsset | null | undefined): boolean {
  if (!a || !b) return a === b
  return a.url === b.url && a.relPath === b.relPath && a.missing === b.missing
}

/**
 * undefined while resolving, null if unresolvable. Keeps the last answer while a lookup is
 * re-run (renewed root, retried path), so cards never blink back to a placeholder.
 */
export function useAsset(file: string | undefined, baseDir?: string): ResolvedAsset | null | undefined {
  const resolver = useContext(AssetContext)
  const version = useSyncExternalStore(resolver.subscribe, resolver.getVersion)
  const [state, setState] = useState<{ file: string; value: ResolvedAsset | null } | null>(() => {
    const known = file ? resolver.peek(file, baseDir) : undefined
    return file && known !== undefined ? { file, value: known } : null
  })
  useEffect(() => {
    let cancelled = false
    if (!file) {
      setState({ file: "", value: null })
      return
    }
    void resolver.resolve(file, baseDir).then(value => {
      if (cancelled) return
      setState(prev => (prev?.file === file && sameAsset(prev.value, value) ? prev : { file, value }))
    })
    return () => {
      cancelled = true
    }
  }, [resolver, file, baseDir, version])
  return state && state.file === (file ?? "") ? state.value : undefined
}

/**
 * Object URL for a resolved image: undefined while loading, null if it failed. Remounts reuse
 * the loaded image without touching the network.
 */
export function useImageSrc(asset: ResolvedAsset): string | null | undefined {
  const resolver = useContext(AssetContext)
  const version = useSyncExternalStore(resolver.subscribe, resolver.getVersion)
  const [state, setState] = useState<{ relPath: string; src: string | null } | null>(() => {
    const src = resolver.peekImage(asset.relPath)
    return src ? { relPath: asset.relPath, src } : null
  })
  useEffect(() => {
    let cancelled = false
    void resolver.loadImage(asset).then(src => {
      if (cancelled) return
      setState(prev => (prev?.relPath === asset.relPath && prev.src === src ? prev : { relPath: asset.relPath, src }))
    })
    return () => {
      cancelled = true
    }
    // asset.url changes on a renewed root; the image is keyed by path and needn't reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolver, asset.relPath, version])
  return state?.relPath === asset.relPath ? state.src : undefined
}
