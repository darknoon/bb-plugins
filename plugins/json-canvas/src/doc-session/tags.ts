import type { DocSource } from "./contract"

/** Invalidation tag for one opened file (shared by server and client; no zod). */
export function docTag(source: DocSource, path: string): string {
  return `doc-session:${JSON.stringify([
    source.kind,
    source.threadId,
    source.environmentId,
    source.projectId,
    source.experimental_hostId ?? null,
    path,
  ])}`
}
