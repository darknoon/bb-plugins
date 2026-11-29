import { useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { experimental_useRpcQuery as useRpcQuery, useRpc } from "@get-bb/plugin-sdk/app"
import type { DocSession, DocSource, UseDocSessionOptions } from "./contract"
import { docSessionContract, type DocSessionContract } from "./client-contract"
import { DocSessionController } from "./session"

export { DocSessionController } from "./session"

function stableSource(source: DocSource): DocSource {
  return {
    kind: source.kind,
    threadId: source.threadId,
    environmentId: source.environmentId,
    projectId: source.projectId,
    ...(source.experimental_hostId === undefined ? {} : { experimental_hostId: source.experimental_hostId }),
  }
}

/**
 * Live, autosaving view of one file. Requires the plugin's server to have called
 * `registerDocSessionRpc(bb)` (or spread `docSessionMethods` into its contract).
 */
export function useDocSession(options: UseDocSessionOptions): DocSession {
  const { path, autosaveMs, merge } = options
  const source = options.source
  const sourceKey = JSON.stringify([
    source.kind,
    source.threadId,
    source.environmentId,
    source.projectId,
    source.experimental_hostId ?? null,
  ])
  const input = useMemo(() => ({ path, source: stableSource(source) }), [path, sourceKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const controller = useMemo(() => new DocSessionController({ autosaveMs, merge }), [path, sourceKey]) // eslint-disable-line react-hooks/exhaustive-deps
  controller.autosaveMs = autosaveMs ?? 500
  if (merge) controller.merge = merge

  const rpc = useRpc<DocSessionContract>()
  const inputRef = useRef(input)
  inputRef.current = input
  controller.io = {
    write: (content, expectedSha256) =>
      rpc.call("docSessionWrite", { ...inputRef.current, content, expectedSha256 }),
    read: () => rpc.call("docSessionRead", inputRef.current),
  }

  const query = useRpcQuery({ contract: docSessionContract, method: "docSessionRead", input })

  useEffect(() => {
    if (query.data) controller.receive(query.data)
  }, [controller, query.data])

  const errorMessage = query.error ? query.error.message : null
  useEffect(() => {
    controller.receiveError(errorMessage)
  }, [controller, errorMessage])

  // Autosave also on hide / page unload / unmount — never lose a pending edit.
  useEffect(() => {
    const flushNow = () => void controller.flush()
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushNow()
    }
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pagehide", flushNow)
    window.addEventListener("blur", flushNow)
    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", flushNow)
      window.removeEventListener("blur", flushNow)
      void controller.flush().finally(() => controller.dispose())
    }
  }, [controller])

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)

  return useMemo<DocSession>(
    () => ({
      ...snapshot,
      setText: controller.setText,
      flush: controller.flush,
      onExternalChange: controller.onExternalChange,
      resolveConflict: controller.resolveConflict,
    }),
    [snapshot, controller],
  )
}
