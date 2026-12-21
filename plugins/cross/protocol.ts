import { z } from "zod";

/** What the two copies of the plugin say to each other. Every request is a
 * POST of one of these to `<peer url>/api/v1/plugins/cross/http/v1`, with the
 * pair's shared secret as a bearer token. */

export const PROTOCOL_VERSION = 1;
export const PEER_ROUTE = "/api/v1/plugins/cross/http/v1";

export const MAX_MESSAGE_CHARS = 20_000;
/** Longest reply carried back in full; longer ones are cut and point at `read`. */
export const MAX_ANSWER_CHARS = 20_000;
export const MAX_NOTICE_CHARS = 4_000;
export const MAX_READ_CHARS = 60_000;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

const threadId = z.string().regex(/^thr_[a-z0-9]+$/i, "Not a thread id");
const id = z.string().min(8).max(80);
const title = z.string().max(300);

export const requestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("hello") }),
  z.object({ op: z.literal("threads") }),
  z.object({ op: z.literal("read"), threadId, last: z.number().int().min(1).max(20) }),
  z.object({ op: z.literal("files"), threadId, query: z.string().max(200).optional() }),
  z.object({ op: z.literal("file"), threadId, path: z.string().min(1).max(2_000) }),
  z.object({
    op: z.literal("send"),
    id,
    from: threadId,
    fromTitle: title,
    threadId,
    text: z.string().min(1).max(MAX_MESSAGE_CHARS),
  }),
  z.object({ op: z.literal("follow"), from: threadId, fromTitle: title, threadId }),
  z.object({ op: z.literal("unfollow"), from: threadId, threadId }),
  z.object({
    op: z.literal("deliver"),
    id,
    kind: z.enum(["answer", "notice"]),
    failed: z.boolean(),
    /** The thread that replied, on the caller's bb. */
    from: threadId,
    fromTitle: title,
    /** The thread to wake, on the receiver's bb. */
    threadId,
    /** For an answer: the id of the `send` it answers. */
    questionId: id.optional(),
    text: z.string().max(MAX_ANSWER_CHARS + 500),
  }),
]);
export type PeerRequest = z.infer<typeof requestSchema>;
export type DeliverRequest = Extract<PeerRequest, { op: "deliver" }>;

export const joinSchema = z.object({
  token: z.string().min(20).max(200),
  name: z.string().min(1).max(60),
  url: z.string().url(),
  secret: z.string().min(40).max(200),
});

export const helloResult = z.object({ version: z.number(), name: z.string(), projects: z.array(z.string()) });
export const threadsResult = z.object({
  threads: z.array(
    z.object({ id: z.string(), title: z.string(), status: z.string(), project: z.string(), projectId: z.string(), updatedAt: z.number() }),
  ),
  truncated: z.boolean(),
});
export const readResult = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  project: z.string(),
  projectId: z.string(),
  updatedAt: z.number(),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), byAgent: z.boolean(), at: z.number(), text: z.string() })),
  truncated: z.boolean(),
});
export const filesResult = z.object({ files: z.array(z.string()), truncated: z.boolean() });
export const fileResult = z.object({ path: z.string(), base64: z.string() });
export const sendResult = z.object({ title: z.string(), queued: z.boolean() });
export const followResult = z.object({ title: z.string(), status: z.string() });
export const okResult = z.object({ ok: z.literal(true) });

/** An error meant for the person or agent on the other side, as is. */
export class CrossError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface ThreadRef {
  origin: string | null;
  peer: string | null;
  threadId: string;
}

/** Accepts a thread URL, `jeff:thr_…`, or a bare thread id. */
export function parseThreadRef(raw: string): ThreadRef {
  const text = raw.trim().replace(/^<|>$/g, "");
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new CrossError(`"${raw}" isn't a valid link.`, "bad_link");
    }
    const match = /\/threads\/(thr_[a-z0-9]+)/i.exec(url.pathname);
    if (!match) throw new CrossError("That link doesn't point at a thread. Use a link like https://…/threads/thr_….", "bad_link");
    return { origin: url.origin, peer: null, threadId: match[1]! };
  }
  const match = /^(?:([\w-]+):)?(thr_[a-z0-9]+)$/i.exec(text);
  if (!match) throw new CrossError(`"${raw}" isn't a thread link. Paste the thread's URL from the browser.`, "bad_link");
  return { origin: null, peer: match[1] ?? null, threadId: match[2]! };
}

/** HTTPS only, except that a loopback address may use plain HTTP. */
export function normalizeServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new CrossError(`"${raw}" isn't a URL.`, "bad_url");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new CrossError("The address must start with https://, for example your Tailscale address.", "bad_url");
  if (url.username || url.password) throw new CrossError("The address can't contain a username or password.", "bad_url");
  return url.origin;
}

export function peerId(name: string): string {
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!id) throw new CrossError("The name needs at least one letter or number.", "bad_name");
  return id;
}

export function clip(text: string, max: number, more: string): string {
  return text.length <= max ? text : `${text.slice(0, max).trimEnd()}\n\n[Cut at ${max} characters. ${more}]`;
}

const inviteSchema = z.object({ v: z.literal(1), url: z.string(), name: z.string(), token: z.string() });
export const encodeInvite = (invite: Omit<z.infer<typeof inviteSchema>, "v">) =>
  `bbx1_${Buffer.from(JSON.stringify({ v: 1, ...invite })).toString("base64url")}`;
export function decodeInvite(code: string) {
  try {
    const body = code.trim().replace(/^bbx1_/, "");
    return inviteSchema.parse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
  } catch {
    throw new CrossError("That invite code isn't valid. Ask for a new one with `bb cross invite`.", "bad_invite");
  }
}
