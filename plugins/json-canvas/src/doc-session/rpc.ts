import { defineRpcContract } from "@get-bb/plugin-sdk"
import { z } from "zod"
import { docTag } from "./tags"

export { docTag } from "./tags"

/**
 * The two RPC methods a doc-session plugin serves. Spread into the plugin's own
 * contract (server) — the client hook imports this object directly, so the method
 * names are fixed: `docSessionRead`, `docSessionWrite`.
 */

export const docSourceSchema = z
  .object({
    kind: z.enum(["workspace", "host", "thread-storage"]),
    threadId: z.string().nullable(),
    environmentId: z.string().nullable(),
    projectId: z.string().nullable(),
    experimental_hostId: z.string().optional(),
  })
  .strict()

export const docTargetSchema = z.object({ path: z.string().min(1), source: docSourceSchema }).strict()

export const docSessionMethods = {
  docSessionRead: {
    input: docTargetSchema,
    output: z.object({
      content: z.string(),
      sha256: z.string(),
      previewBaseUrl: z.string(),
    }),
    tags: (input: z.infer<typeof docTargetSchema>) => [docTag(input.source, input.path)],
  },
  docSessionWrite: {
    input: docTargetSchema.extend({
      content: z.string(),
      expectedSha256: z.string().nullable(),
    }),
    output: z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("written"), sha256: z.string() }),
      z.object({ outcome: z.literal("conflict"), currentSha256: z.string().nullable() }),
    ]),
  },
} as const

/** The doc-session methods as a standalone (server-side, zod-validated) contract. */
export const docSessionServerContract = defineRpcContract(docSessionMethods)
