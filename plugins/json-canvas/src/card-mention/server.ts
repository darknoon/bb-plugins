import { createHash } from "node:crypto"
import type { BbPluginApi } from "@get-bb/plugin-sdk"
import type { DocSource } from "../doc-session"
import { parseCanvas, type CanvasNode } from "../canvas/types"
import { CARD_MENTION_PROVIDER_ID, CARD_STORAGE_PREFIX, cardsLabel, formatCardsContext, type StoredCards } from "./format"

export interface SaveCardsInput {
  path: string
  source: DocSource
  nodes: CanvasNode[]
}

interface Resolver {
  resolveTarget(source: DocSource, path: string): Promise<{ path: string; rootPath: string; hostId?: string }>
}

/** Content-addressed: the same cards added twice are one kv row and one id. */
export function cardsId(input: SaveCardsInput): string {
  const key = JSON.stringify([input.path, input.source, input.nodes])
  return createHash("sha256").update(key).digest("base64url").slice(0, 22).replace(/[^a-zA-Z0-9]/g, "x")
}

export function createCardMentions(bb: Pick<BbPluginApi, "storage" | "sdk">, resolver: Resolver) {
  async function save(input: SaveCardsInput): Promise<{ id: string; label: string }> {
    const id = cardsId(input)
    const absolutePath = await resolver
      .resolveTarget(input.source, input.path)
      .then(t => t.path)
      .catch(() => null)
    const record: StoredCards = {
      path: input.path,
      source: input.source,
      absolutePath,
      nodeIds: input.nodes.map(n => n.id),
      snapshot: input.nodes,
      createdAt: Date.now(),
    }
    await bb.storage.kv.set(CARD_STORAGE_PREFIX + id, record)
    return { id, label: cardsLabel(input.path, input.nodes) }
  }

  /** Re-read the canvas so the agent sees the cards as they are at send time. */
  async function resolve(id: string): Promise<{ context: string }> {
    const record = await bb.storage.kv.get<StoredCards>(CARD_STORAGE_PREFIX + id)
    if (!record) throw new Error("These canvas cards are no longer available. Remove the pill and add them again.")
    let path = record.absolutePath ?? record.path
    try {
      const target = await resolver.resolveTarget(record.source as DocSource, record.path)
      path = target.path
      const file = await bb.sdk.files.read({
        ...(target.hostId ? { hostId: target.hostId } : {}),
        path: target.path,
        rootPath: target.rootPath,
      })
      if (file.contentEncoding !== "utf8") throw new Error("not text")
      const canvas = parseCanvas(file.content)
      const byId = new Map(canvas.nodes.map(n => [n.id, n]))
      const nodes = record.nodeIds.map(nodeId => byId.get(nodeId)).filter((n): n is CanvasNode => !!n)
      const missing = record.nodeIds.filter(nodeId => !byId.has(nodeId))
      if (nodes.length === 0) {
        return {
          context: formatCardsContext({
            path,
            nodes: record.snapshot,
            edges: [],
            note: "These cards have since been removed from the canvas. Quoted as they were:",
          }),
        }
      }
      return { context: formatCardsContext({ path, nodes, edges: canvas.edges, missing }) }
    } catch {
      return {
        context: formatCardsContext({
          path,
          nodes: record.snapshot,
          edges: [],
          note: "(Couldn't read the canvas at send time; quoted as the cards were when added.)",
        }),
      }
    }
  }

  return { save, resolve }
}

export function registerCardMentionProvider(bb: BbPluginApi, mentions: ReturnType<typeof createCardMentions>) {
  bb.ui.registerMentionProvider({
    id: CARD_MENTION_PROVIDER_ID,
    label: "Canvas cards",
    // Pills only come from the canvas's "Add to chat" button.
    search: () => [],
    resolve: id => mentions.resolve(id),
  })
}
