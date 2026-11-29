import { z } from "zod"
import { docSourceSchema } from "./doc-session/rpc"

/** The plugin's own RPC on top of doc-session's. */
export const linkTargetMethods = {
  linkTarget: {
    input: z.object({ path: z.string().min(1), source: docSourceSchema }).strict(),
    output: z.object({ kind: z.literal("host"), hostId: z.string(), path: z.string() }).nullable(),
  },
} as const
