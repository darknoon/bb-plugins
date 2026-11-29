// RPC contract shared by server.ts and app.tsx (no node imports here).
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { ITEM_KINDS, TAB_IDS } from "./src/kinds";

export const LIBRARY_TAG = "library";
export const RECENTS_TAG = "recents";

const liveFileTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread-storage"), threadId: z.string(), path: z.string() }),
  z.object({ kind: z.literal("host"), hostId: z.string(), path: z.string() }),
  z.object({ kind: z.literal("workspace"), environmentId: z.string(), path: z.string() }),
]);

const ownerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("thread"),
    threadId: z.string(),
    /** Null while thread metadata loads, or when the thread was deleted. */
    title: z.string().nullable(),
    projectId: z.string().nullable(),
    projectName: z.string().nullable(),
    deleted: z.boolean(),
  }),
  z.object({ kind: z.literal("user"), id: z.string(), name: z.string() }),
]);

export const itemSchema = z.object({
  /** `<sourceId>:<path>` */
  id: z.string(),
  sourceId: z.string(),
  sourceLabel: z.string(),
  path: z.string(),
  /** The folder the file sits in, for display ("research", "~/Notes/daily"). */
  folder: z.string(),
  kind: z.enum(ITEM_KINDS),
  title: z.string(),
  preview: z.string(),
  lines: z.array(z.string()),
  sizeBytes: z.number(),
  modifiedAtMs: z.number(),
  owner: ownerSchema.nullable(),
  openTarget: liveFileTargetSchema.nullable(),
});
export type LibraryItemWire = z.infer<typeof itemSchema>;

export const scopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all") }),
  z.object({ kind: z.literal("source"), sourceId: z.string() }),
  z.object({ kind: z.literal("project"), projectId: z.string() }),
]);
export type LibraryScope = z.infer<typeof scopeSchema>;

export const sortSchema = z.enum(["modified", "name"]);
export type LibrarySort = z.infer<typeof sortSchema>;

const statusSchema = z.object({
  phase: z.enum(["idle", "scanning", "ready", "error"]),
  /** Wall time of the last full index build. */
  lastScanMs: z.number().nullable(),
  lastScanAt: z.number().nullable(),
  itemCount: z.number(),
  error: z.string().nullable(),
  watching: z.boolean(),
});
export type LibraryStatus = z.infer<typeof statusSchema>;

const tabCountsSchema = z.object(
  Object.fromEntries(TAB_IDS.map((tab) => [tab, z.number()])) as Record<(typeof TAB_IDS)[number], z.ZodNumber>,
);

export const MAX_QUERY_LIMIT = 2000;

export const libraryContract = defineRpcContract({
  library_query: {
    input: z.object({
      scope: scopeSchema,
      tab: z.enum(TAB_IDS),
      text: z.string().max(500),
      sort: sortSchema,
      direction: z.enum(["asc", "desc"]),
      limit: z.number().int().min(1).max(MAX_QUERY_LIMIT),
    }),
    output: z.object({
      items: z.array(itemSchema),
      total: z.number(),
      counts: tabCountsSchema,
      status: statusSchema,
    }),
    tags: () => [LIBRARY_TAG],
  },
  library_sidebar: {
    input: z.null(),
    output: z.object({
      sources: z.array(
        z.object({
          id: z.string(),
          label: z.string(),
          kind: z.enum(["threads", "vault"]),
          description: z.string(),
          count: z.number(),
        }),
      ),
      projects: z.array(z.object({ id: z.string(), name: z.string(), count: z.number() })),
      recents: z.array(itemSchema),
      status: statusSchema,
    }),
    tags: () => [LIBRARY_TAG, RECENTS_TAG],
  },
  library_open: {
    input: z.object({ id: z.string().max(4096) }),
    output: z.object({ ok: z.boolean() }),
  },
  library_rescan: {
    input: z.null(),
    output: z.object({ ok: z.boolean() }),
  },
});
