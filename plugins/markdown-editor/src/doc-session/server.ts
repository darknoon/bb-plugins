import { watch, existsSync, type FSWatcher } from "node:fs"
import {
  defineRpcContract,
  experimental_getHostPathBasename as getHostPathBasename,
  experimental_getHostPathDirname as getHostPathDirname,
  experimental_getRelativeHostPath as getRelativeHostPath,
  experimental_joinHostPath as joinHostPath,
  type BbPluginApi,
  type PluginRpcContract,
} from "@get-bb/plugin-sdk"
import type { DocReadResult, DocSource, DocWriteResult } from "./contract"
import { docSessionMethods, docTargetSchema } from "./rpc"
import { docTag } from "./tags"

export { docSessionMethods, docTag } from "./rpc"

/**
 * Server half of src/doc-session.
 *
 *   import { registerDocSessionRpc } from "src/doc-session/server"
 *   export default async function plugin(bb: BbPluginApi) {
 *     registerDocSessionRpc(bb)
 *   }
 *
 * Plugins that serve their own RPC too should pass it in, since a plugin registers one
 * contract: `registerDocSessionRpc(bb, { contract: myMethods, handlers: myHandlers })`.
 */

export interface DocSessionServerOptions<Extra extends PluginRpcContract = {}> {
  /** Extra methods (contract fragment) the plugin serves alongside the doc-session ones. */
  contract?: Extra
  /** Handlers for `contract`; a function receives the doc-session helpers (resolveTarget, read, write). */
  handlers?:
    | Record<string, (input: any, context: any) => unknown>
    | ((session: DocSessionHandlers) => Record<string, (input: any, context: any) => unknown>)
  /** Refuse files larger than this. Default 8 MiB. */
  maxBytes?: number
  /** Poll interval when no native watcher is available (remote hosts). Default 2000. */
  pollMs?: number
  /** Safety poll interval alongside a native watcher. Default 15000. */
  safetyPollMs?: number
  /** Called after every successful write (e.g. to record plugin use). */
  onWritten?: (target: { path: string; source: DocSource }) => void
}

interface ResolvedTarget {
  path: string
  rootPath: string
  hostId?: string
}

const PREVIEW_TTL_MS = 60 * 60 * 1000
const PREVIEW_RENEW_BEFORE_MS = 5 * 60 * 1000

export function createDocSessionHandlers(bb: BbPluginApi, options: DocSessionServerOptions = {}) {
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024
  const previewLeases = new Map<string, Promise<{ baseUrl: string; expiresAtMs: number }>>()

  function workspacePath(rootPath: string, relativePath: string): string {
    const joined = joinHostPath({ rootPath, relativePath })
    if (joined === null) throw new Error("Workspace path must be absolute")
    return joined
  }

  async function resolveTarget(source: DocSource, filePath: string): Promise<ResolvedTarget> {
    if (source.kind === "thread-storage") {
      if (source.threadId === null) throw new Error("This thread-storage file has no thread")
      const { hostId, storageRootPath } = await bb.sdk.threads.storageLocation({ threadId: source.threadId })
      return { path: workspacePath(storageRootPath, filePath), rootPath: storageRootPath, hostId }
    }
    if (source.environmentId === null && source.kind === "workspace") {
      if (source.projectId === null) throw new Error("This file has no environment or project")
      const project = await bb.sdk.projects.get({ projectId: source.projectId })
      const sources = project.sources
      const checkout =
        source.experimental_hostId === undefined
          ? (sources.find(entry => entry.isDefault) ?? sources[0])
          : sources.find(entry => entry.hostId === source.experimental_hostId)
      if (checkout === undefined) throw new Error("This project has no matching source checkout")
      return { path: workspacePath(checkout.path, filePath), rootPath: checkout.path, hostId: checkout.hostId }
    }
    if (source.kind === "host" && source.environmentId === null) {
      const rootPath = getHostPathDirname(filePath)
      if (rootPath === null) throw new Error("Host file paths must be absolute")
      return {
        path: filePath,
        rootPath,
        ...(source.experimental_hostId ? { hostId: source.experimental_hostId } : {}),
      }
    }
    if (source.environmentId === null) throw new Error("This file has no environment to resolve it against")
    const environment = await bb.sdk.environments.get({ environmentId: source.environmentId })
    if (source.kind === "host") {
      const rootPath = getHostPathDirname(filePath)
      if (rootPath === null) throw new Error("Host file paths must be absolute")
      return { path: filePath, rootPath, ...(environment.hostId ? { hostId: environment.hostId } : {}) }
    }
    if (!environment.path) throw new Error("This environment has no workspace path")
    return {
      path: workspacePath(environment.path, filePath),
      rootPath: environment.path,
      ...(environment.hostId ? { hostId: environment.hostId } : {}),
    }
  }

  function hostArgs(target: ResolvedTarget) {
    return target.hostId ? { hostId: target.hostId } : {}
  }

  async function previewLease(target: ResolvedTarget) {
    const key = JSON.stringify([target.hostId ?? null, target.rootPath])
    const cached = previewLeases.get(key)
    if (cached) {
      const lease = await cached.catch(() => null)
      if (lease && lease.expiresAtMs - Date.now() > PREVIEW_RENEW_BEFORE_MS) return lease
      if (previewLeases.get(key) !== cached) return previewLease(target)
    }
    const next = bb.sdk.files.createPreview({ ...hostArgs(target), rootPath: target.rootPath, ttlMs: PREVIEW_TTL_MS })
    previewLeases.set(key, next)
    next.catch(() => {
      if (previewLeases.get(key) === next) previewLeases.delete(key)
    })
    return next
  }

  /** Preview URL of the file's folder, with a trailing slash, for resolving relative links. */
  function folderUrl(baseUrl: string, target: ResolvedTarget): string {
    const relative = getRelativeHostPath({ rootPath: target.rootPath, candidatePath: target.path })
    const dir = relative === null ? "" : relative.split("/").slice(0, -1)
    const encoded = Array.isArray(dir) ? dir.map(encodeURIComponent).join("/") : ""
    const trimmed = baseUrl.replace(/\/+$/, "")
    return `${trimmed}/${encoded ? `${encoded}/` : ""}`
  }

  async function read(input: { path: string; source: DocSource }): Promise<DocReadResult> {
    const target = await resolveTarget(input.source, input.path)
    const [file, lease] = await Promise.all([
      bb.sdk.files.read({ ...hostArgs(target), path: target.path, rootPath: target.rootPath }),
      previewLease(target),
    ])
    if (file.contentEncoding !== "utf8") throw new Error("This file is not text")
    if (file.sizeBytes > maxBytes) {
      throw new Error(`This file is too large to edit (${Math.round(file.sizeBytes / 1024 / 1024)} MB)`)
    }
    return { content: file.content, sha256: file.sha256, previewBaseUrl: folderUrl(lease.baseUrl, target) }
  }

  async function write(input: {
    path: string
    source: DocSource
    content: string
    expectedSha256: string | null
  }): Promise<DocWriteResult> {
    const target = await resolveTarget(input.source, input.path)
    const result = await bb.sdk.files.write({
      ...hostArgs(target),
      path: target.path,
      rootPath: target.rootPath,
      content: input.content,
      contentEncoding: "utf8",
      expectedSha256: input.expectedSha256,
    })
    if (result.outcome === "written") {
      options.onWritten?.({ path: input.path, source: input.source })
      // Other open views (and the query cache) pick up the new content.
      bb.rpc.experimental_invalidate([docTag(input.source, input.path)])
      return { outcome: "written", sha256: result.sha256 }
    }
    return { outcome: "conflict", currentSha256: result.currentSha256 }
  }

  /** Runs while at least one client watches a file: native watch + polling fallback. */
  async function watchWhileOpen(input: { path: string; source: DocSource }, signal: AbortSignal) {
    let target: ResolvedTarget
    try {
      target = await resolveTarget(input.source, input.path)
    } catch {
      return
    }
    if (signal.aborted) return
    const tag = docTag(input.source, input.path)
    const invalidate = () => {
      if (!signal.aborted) bb.rpc.experimental_invalidate([tag])
    }
    let debounce: ReturnType<typeof setTimeout> | null = null
    const poke = () => {
      if (debounce) clearTimeout(debounce)
      debounce = setTimeout(() => {
        debounce = null
        invalidate()
      }, 40)
    }

    // Native watcher on the parent folder (catches atomic rename-over saves, deletes,
    // and re-creates). Only possible when the path is on this machine; a spurious event
    // just costs a re-read, so it's safe even if a remote host shares the path.
    let watcher: FSWatcher | null = null
    const dir = getHostPathDirname(target.path)
    const name = getHostPathBasename(target.path)
    if (dir !== null && name !== null && existsSync(dir)) {
      try {
        watcher = watch(dir, { persistent: false }, (_event, filename) => {
          if (filename === null || String(filename) === name) poke()
        })
        watcher.on("error", () => {
          watcher?.close()
          watcher = null
        })
      } catch {
        watcher = null
      }
    }

    // Poll by sha: the only option for remote hosts, and a safety net otherwise.
    let lastSha: string | null | undefined
    const pollOnce = async () => {
      let sha: string | null
      try {
        const file = await bb.sdk.files.read({ ...hostArgs(target), path: target.path, rootPath: target.rootPath })
        sha = file.sha256
      } catch {
        sha = null
      }
      if (lastSha !== undefined && sha !== lastSha) invalidate()
      lastSha = sha
    }

    // Preview leases expire; refresh the read (which renews it) shortly before.
    let leaseExpiresAt = Date.now() + PREVIEW_TTL_MS
    void previewLease(target).then(lease => (leaseExpiresAt = lease.expiresAtMs), () => {})

    try {
      while (!signal.aborted) {
        await pollOnce()
        if (leaseExpiresAt - Date.now() < PREVIEW_RENEW_BEFORE_MS) {
          previewLeases.delete(JSON.stringify([target.hostId ?? null, target.rootPath]))
          const lease = await previewLease(target).catch(() => null)
          if (lease) leaseExpiresAt = lease.expiresAtMs
          invalidate()
        }
        await sleep(watcher ? (options.safetyPollMs ?? 15_000) : (options.pollMs ?? 2_000), signal)
      }
    } finally {
      if (debounce) clearTimeout(debounce)
      watcher?.close()
    }
  }

  return {
    handlers: {
      docSessionRead: (input: { path: string; source: DocSource }) => read(input),
      docSessionWrite: (input: { path: string; source: DocSource; content: string; expectedSha256: string | null }) =>
        write(input),
    },
    watchWhileOpen,
    resolveTarget,
    read,
    write,
  }
}

export type DocSessionHandlers = ReturnType<typeof createDocSessionHandlers>

/**
 * Register the doc-session RPC methods (plus any extra methods the plugin serves) and the
 * file watcher that keeps open sessions live.
 */
export function registerDocSessionRpc<Extra extends PluginRpcContract = {}>(
  bb: BbPluginApi,
  options: DocSessionServerOptions<Extra> = {},
) {
  const session = createDocSessionHandlers(bb, options)
  const contract = defineRpcContract({ ...docSessionMethods, ...(options.contract ?? {}) } as any)
  const extra = typeof options.handlers === "function" ? options.handlers(session) : (options.handlers ?? {})
  bb.rpc.register(contract as PluginRpcContract, { ...session.handlers, ...extra } as any)
  bb.rpc.experimental_whileWatched("docSessionRead", (read, signal) => {
    if (!("input" in read)) return
    const parsed = docTargetSchema.safeParse(read.input)
    if (!parsed.success) return
    void session.watchWhileOpen(parsed.data, signal)
  })
  return session
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
  })
}
