import { z } from "zod"
import { docSourceSchema } from "./doc-session/rpc"

/** The plugin's own RPC on top of doc-session's. */
export const linkTargetMethods = {
  linkTarget: {
    input: z.object({ path: z.string().min(1), source: docSourceSchema }).strict(),
    output: z.object({ kind: z.literal("host"), hostId: z.string(), path: z.string() }).nullable(),
  },
  /** Store an editor selection for an "Add to chat" pill; returns the pill's mention id and label. */
  saveSelectionMention: {
    input: z
      .object({
        path: z.string().min(1),
        source: docSourceSchema,
        startLine: z.number().int().min(1),
        endLine: z.number().int().min(1),
        text: z.string().min(1).max(4_000_000),
      })
      .strict(),
    output: z.object({ id: z.string(), label: z.string() }),
  },
} as const
