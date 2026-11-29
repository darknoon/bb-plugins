import type { DocReadResult, DocTarget, DocWriteResult } from "./contract"
import { docTag } from "./tags"

/**
 * Client-side view of the doc-session RPC methods. Same names and tags as the server's
 * zod contract (rpc.ts), but with pass-through Standard Schemas so the app bundle doesn't
 * pull in zod (~450 KB minified) — the server validates every call anyway.
 */
interface PassThrough<T> {
  readonly "~standard": {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown) => { value: T }
    readonly types?: { readonly input: T; readonly output: T }
  }
}

function passThrough<T>(): PassThrough<T> {
  return { "~standard": { version: 1, vendor: "bb-plugins-doc-session", validate: value => ({ value: value as T }) } }
}

export const docSessionContract = {
  docSessionRead: {
    input: passThrough<DocTarget>(),
    output: passThrough<DocReadResult>(),
    tags: (input: DocTarget) => [docTag(input.source, input.path)],
  },
  docSessionWrite: {
    input: passThrough<DocTarget & { content: string; expectedSha256: string | null }>(),
    output: passThrough<DocWriteResult>(),
  },
} as const

export type DocSessionContract = typeof docSessionContract
