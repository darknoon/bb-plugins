import { useCallback, useEffect, useMemo, useState } from "react"
import { definePluginApp, useBbNavigate, useComposer, useComposers, useRpc, type PluginFileOpenerProps } from "@get-bb/plugin-sdk/app"
import { useDocSession } from "./src/doc-session/react"
import type { canvasContract } from "./server"
import { CanvasEditor } from "./src/CanvasEditor"
import { AssetProvider, AssetResolver, type AssetRoot } from "./src/assets"
import { mergeCanvas } from "./src/merge"
import type { DocSource } from "./src/doc-session"
import type { CanvasNode } from "./src/canvas/types"
import { CARD_MENTION_PROVIDER_ID } from "./src/card-mention/format"
import "./canvas.css"

/** Autosave quickly: drags should hit disk well within a second. */
const AUTOSAVE_MS = 300
const MAX_ATTACH_BYTES = 25 * 1024 * 1024

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""))
    reader.onerror = () => reject(reader.error ?? new Error("Couldn't read the file"))
    reader.readAsDataURL(file)
  })
}

function useAssetRoot(path: string, source: PluginFileOpenerProps["source"]) {
  const rpc = useRpc<typeof canvasContract>()
  const [root, setRoot] = useState<(AssetRoot & { expiresAtMs: number }) | null>(null)
  const sourceKey = JSON.stringify(source)
  const [renew, setRenew] = useState(0)
  useEffect(() => {
    let cancelled = false
    rpc
      .call("assetRoot", { path, source })
      .then(r => !cancelled && setRoot(r))
      .catch(() => !cancelled && setRoot(null))
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rpc, path, sourceKey, renew])
  // Preview URLs expire; fetch a fresh root a minute before.
  useEffect(() => {
    if (!root) return
    const ms = Math.max(30_000, root.expiresAtMs - Date.now() - 60_000)
    const t = setTimeout(() => setRenew(v => v + 1), ms)
    return () => clearTimeout(t)
  }, [root])
  return root
}

function CanvasFileOpener({ path, source }: PluginFileOpenerProps) {
  const session = useDocSession({ path, source, autosaveMs: AUTOSAVE_MS, merge: mergeCanvas })
  const root = useAssetRoot(path, source)
  // One resolver per open canvas: it outlives root renewals and external edits, so found
  // images aren't re-probed or re-downloaded (see src/assets.tsx).
  const sourceKey = JSON.stringify(source)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const resolver = useMemo(() => new AssetResolver(null), [path, sourceKey])
  useEffect(() => {
    resolver.activate()
    return () => resolver.dispose()
  }, [resolver])
  useEffect(() => resolver.setRoot(root), [resolver, root])
  const navigate = useBbNavigate()
  const rpc = useRpc<typeof canvasContract>()

  const onAttachFile = useCallback(
    async (file: File) => {
      if (file.size > MAX_ATTACH_BYTES) throw new Error(`${file.name} is larger than 25 MB`)
      const contentBase64 = await fileToBase64(file)
      const name = file.name || `pasted-${Date.now()}.${file.type.split("/")[1] ?? "bin"}`
      const { file: nodePath } = await rpc.call("attachFile", {
        path,
        source: source as DocSource,
        name,
        contentBase64,
      })
      return nodePath
    },
    [rpc, path, source],
  )

  // "Add to chat" for selected cards, like the Markdown editor's selection pill. A thread's
  // draft persists, so a panel can always append to it; elsewhere only while that composer shows.
  const composer = useComposer()
  const composerOnScreen = useComposers().some(c => c.key === composer.key)
  const canAddToChat = composer.scope.kind === "thread" || composerOnScreen
  const onAddToChat = useCallback(
    (nodes: CanvasNode[]) => {
      void rpc
        .call("saveCardMention", { path, source: source as DocSource, nodes })
        .then(({ id, label }) => {
          const mention = { provider: CARD_MENTION_PROVIDER_ID, id, label }
          const current = composer.text
          const lead = current.length > 0 && !/\s$/.test(current) ? [" "] : []
          composer.insert([...lead, mention, " "], { at: "end" })
          composer.focus()
        })
        .catch(error => console.error("[json-canvas] Add to chat failed", error))
    },
    [composer, path, rpc, source],
  )

  const onOpenFile = useCallback(
    async (file: string) => {
      const asset = await resolver.resolve(file)
      if (!asset || !root) return
      const target =
        source.kind === "workspace" && source.environmentId
          ? { kind: "workspace" as const, environmentId: source.environmentId, path: asset.relPath }
          : source.kind === "thread-storage" && source.threadId
            ? { kind: "thread-storage" as const, threadId: source.threadId, path: asset.relPath }
            : root.hostId
              ? { kind: "host" as const, hostId: root.hostId, path: `${root.rootPath}/${asset.relPath}` }
              : null
      if (target) navigate.experimental_openFilePreview({ target, location: null })
    },
    [resolver, root, source, navigate],
  )

  return (
    <AssetProvider resolver={resolver}>
      <CanvasEditor
        session={session}
        onOpenFile={file => void onOpenFile(file)}
        onAddToChat={canAddToChat ? onAddToChat : undefined}
        onOpenUrl={url => void navigate.openUrl(url)}
        onAttachFile={onAttachFile}
        onExternalApplied={() => resolver.onExternalChange()}
      />
    </AssetProvider>
  )
}

export default definePluginApp(app => {
  app.slots.fileOpener({
    id: "json-canvas",
    title: "Canvas",
    extensions: ["canvas"],
    component: CanvasFileOpener,
  })
})
