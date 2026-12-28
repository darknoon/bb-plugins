import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk"
import { posix } from "node:path"
import { z } from "zod"
import { registerDocSessionRpc, type DocSessionHandlers } from "./src/doc-session/server"
import { docSourceSchema } from "./src/doc-session/rpc"
import { attachedFileName, uniqueName } from "./src/attach-name"
import { createCardMentions, registerCardMentionProvider, type SaveCardsInput } from "./src/card-mention/server"

/** Attach uploads travel base64 over plugin RPC; keep them reasonable. */
const MAX_ATTACH_BYTES = 25 * 1024 * 1024

const sourceSchema = z.object({
  kind: z.enum(["workspace", "host", "thread-storage"]),
  threadId: z.string().nullable(),
  environmentId: z.string().nullable(),
  projectId: z.string().nullable(),
  experimental_hostId: z.string().optional(),
})
type Source = z.infer<typeof sourceSchema>

const canvasMethods = {
  /**
   * One preview root for resolving file nodes: it contains the canvas folder and, when the
   * canvas lives in an Obsidian vault, the vault root (file-node paths are vault-relative there).
   */
  assetRoot: {
    input: z.object({ path: z.string().min(1).max(4096), source: sourceSchema }).strict(),
    output: z
      .object({
        baseUrl: z.string(),
        rootPath: z.string(),
        canvasDir: z.string(),
        searchDirs: z.array(z.string()),
        hostId: z.string().nullable(),
        expiresAtMs: z.number(),
      })
      .strict(),
  },
  /**
   * Write a picked/dropped/pasted file next to the canvas (never overwriting) and return the
   * file-node path: vault-relative inside an Obsidian vault, else relative to the canvas.
   */
  attachFile: {
    input: z
      .object({
        path: z.string().min(1).max(4096),
        source: docSourceSchema,
        name: z.string().max(512),
        contentBase64: z.string().max(Math.ceil(MAX_ATTACH_BYTES / 3) * 4 + 4),
      })
      .strict(),
    output: z.object({ file: z.string() }).strict(),
  },
  /** Store selected cards for an "Add to chat" pill; returns the pill's mention id and label. */
  saveCardMention: {
    input: z
      .object({
        path: z.string().min(1).max(4096),
        source: docSourceSchema,
        nodes: z.array(z.object({ id: z.string() }).passthrough()).min(1).max(500),
      })
      .strict(),
    output: z.object({ id: z.string(), label: z.string() }),
  },
} as const

export const canvasContract = defineRpcContract(canvasMethods)

function assertRelative(path: string) {
  if (!path || path.includes("\u0000") || path.startsWith("/") || path.split(/[\\/]/).includes("..")) {
    throw new Error("Path must be relative to its root and must not escape it.")
  }
}

async function hostFor(bb: BbPluginApi, source: Source) {
  if (source.experimental_hostId) return { hostId: source.experimental_hostId, environment: null }
  const thread = source.threadId ? await bb.sdk.threads.get({ threadId: source.threadId }) : null
  const environmentId = source.environmentId ?? thread?.environmentId ?? null
  const environment = environmentId ? await bb.sdk.environments.get({ environmentId }) : null
  if (environment) return { hostId: environment.hostId, environment }
  const projectId = source.projectId ?? thread?.projectId ?? null
  if (projectId) {
    const project = await bb.sdk.projects.get({ projectId })
    const src = project.sources.find(s => s.isDefault) ?? (project.sources.length === 1 ? project.sources[0] : null)
    if (src) return { hostId: src.hostId, environment: null }
  }
  return { hostId: null, environment: null }
}

/** Walk up from the canvas folder looking for an Obsidian vault (a folder with .obsidian/). */
async function findVault(bb: BbPluginApi, hostId: string | null, absDir: string, stopAt: string): Promise<string | null> {
  let dir = absDir
  for (let i = 0; i < 12; i++) {
    // A vault is any folder containing a `.obsidian/` directory. Don't probe for specific
    // config files: synced or fresh vaults can have an empty or near-empty `.obsidian/`.
    // files.list returns [] for a missing path, so read the folder instead: the host
    // answers "Path is a directory" (400) when it exists and "does not exist" (404) otherwise.
    try {
      await bb.sdk.files.read({ hostId: hostId ?? undefined, path: posix.join(dir, ".obsidian") })
    } catch (error) {
      if (/is a directory/i.test(error instanceof Error ? error.message : String(error))) return dir
    }
    if (dir === stopAt || dir === "/" || !dir.startsWith(stopAt)) break
    dir = posix.dirname(dir)
  }
  return null
}

export default function plugin(bb: BbPluginApi): void {
  // One contract per plugin: doc-session's read/write methods plus our assetRoot.
  registerDocSessionRpc(bb, {
    contract: canvasMethods,
    handlers: session => {
      // "Add to chat" pills for selected cards resolve through this provider.
      const cards = createCardMentions(bb, session)
      registerCardMentionProvider(bb, cards)
      return {
        assetRoot: (input: z.infer<typeof canvasMethods.assetRoot.input>) => assetRoot(bb, input),
        attachFile: (input: z.infer<typeof canvasMethods.attachFile.input>) => attachFile(bb, session, input),
        saveCardMention: (input: z.infer<typeof canvasMethods.saveCardMention.input>) =>
          cards.save(input as unknown as SaveCardsInput),
      }
    },
  })
}

async function assetRoot(bb: BbPluginApi, { path, source }: { path: string; source: Source }) {
  const { hostId, environment } = await hostFor(bb, source)
  let rootPath: string
  let canvasAbs: string
  if (source.kind === "workspace") {
    assertRelative(path)
    if (!environment?.path) throw new Error("The workspace for this canvas is unavailable.")
    rootPath = environment.path
    canvasAbs = posix.join(rootPath, path)
  } else if (source.kind === "thread-storage") {
    assertRelative(path)
    if (!source.threadId) throw new Error("Thread-storage canvas is missing its thread.")
    const listing = await bb.sdk.threads.storageFiles({ threadId: source.threadId, limit: "1" })
    if (!listing.storageRootPath) throw new Error("This thread has no storage root.")
    rootPath = listing.storageRootPath
    canvasAbs = posix.join(rootPath, path)
  } else {
    if (!path.startsWith("/")) throw new Error("Host canvas path must be absolute.")
    canvasAbs = posix.normalize(path)
    rootPath = posix.dirname(canvasAbs)
  }
  const canvasDirAbs = posix.dirname(canvasAbs)
  // Host files have no natural root; a vault above the canvas becomes the root.
  const vault = await findVault(bb, hostId, canvasDirAbs, source.kind === "host" ? "/" : rootPath)
  if (vault && source.kind === "host") rootPath = vault
  const rel = (abs: string) => (abs === rootPath ? "" : posix.relative(rootPath, abs))
  const canvasDir = rel(canvasDirAbs)
  const searchDirs = [...new Set([canvasDir, ...(vault ? [rel(vault)] : []), ""])]
  const preview = await bb.sdk.files.createPreview({ rootPath, hostId: hostId ?? undefined })
  return {
    baseUrl: preview.baseUrl.replace(/\/$/, ""),
    rootPath,
    canvasDir,
    searchDirs,
    hostId,
    expiresAtMs: preview.expiresAtMs,
  }
}

async function attachFile(
  bb: BbPluginApi,
  session: DocSessionHandlers,
  input: z.infer<typeof canvasMethods.attachFile.input>,
): Promise<{ file: string }> {
  const target = await session.resolveTarget(input.source, input.path)
  const hostId = target.hostId
  const dir = posix.dirname(target.path)
  const taken = new Set<string>()
  let name = attachedFileName(input.name)
  for (let attempt = 0; attempt < 50; attempt++) {
    const result = await bb.sdk.files.write({
      ...(hostId ? { hostId } : {}),
      path: posix.join(dir, name),
      content: input.contentBase64,
      contentEncoding: "base64",
      expectedSha256: null, // create only: never overwrite an existing file
    })
    if (result.outcome === "written") {
      const vault = await findVault(bb, hostId ?? null, dir, input.source.kind === "host" ? "/" : target.rootPath)
      return { file: vault ? posix.relative(vault, posix.join(dir, name)) : name }
    }
    taken.add(name)
    name = uniqueName(attachedFileName(input.name), taken)
  }
  throw new Error("Couldn't find a free file name next to the canvas.")
}
