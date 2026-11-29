import type { BbPluginApi } from "@get-bb/plugin-sdk"
import { registerDocSessionRpc } from "./src/doc-session/server"
import { linkTargetMethods } from "./src/rpc"

export default async function plugin(bb: BbPluginApi) {
  registerDocSessionRpc(bb, {
    contract: linkTargetMethods,
    handlers: session => ({
      // Turn a link (already resolved against the open file, in the source's own path
      // space) into a target bb's file preview can open. Only needed for sources the
      // client can't map itself: host files without a host id, and project checkouts.
      async linkTarget(input: { path: string; source: Parameters<typeof session.resolveTarget>[0] }) {
        const target = await session.resolveTarget(input.source, input.path)
        if (!target.hostId) return null
        return { kind: "host" as const, hostId: target.hostId, path: target.path }
      },
    }),
  })
}
