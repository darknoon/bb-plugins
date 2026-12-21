import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import {
  clip,
  CrossError,
  decodeInvite,
  encodeInvite,
  fileResult,
  filesResult,
  followResult,
  helloResult,
  joinSchema,
  MAX_ANSWER_CHARS,
  MAX_FILE_BYTES,
  MAX_MESSAGE_CHARS,
  MAX_NOTICE_CHARS,
  MAX_READ_CHARS,
  normalizeServerUrl,
  okResult,
  parseThreadRef,
  PEER_ROUTE,
  peerId,
  PROTOCOL_VERSION,
  readResult,
  requestSchema,
  sendResult,
  threadsResult,
  type DeliverRequest,
  type PeerRequest,
} from "./protocol";
import { DAY_MS, PeerFile, Store, type IncomingQuestion, type Peer } from "./store";

export const RELAY_PROMPT = "[Cross-server stand-in thread. It only labels messages from another bb and never needs a reply.]";
const NOTICES_PER_DAY = 40;
const INVITE_MS = DAY_MS;
const RETRY_DELAYS_MS = [15_000, 60_000, 300_000, 900_000];

type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
type RequestOf<Op extends PeerRequest["op"]> = Extract<PeerRequest, { op: Op }>;

export interface Settings {
  name: string;
  url: string;
  dailyMessages: number;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sameSecret = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
const titleOf = (thread: Pick<Thread, "title" | "titleFallback">) => (thread.title || thread.titleFallback || "Untitled").slice(0, 200);
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export class CrossService {
  /** Threads whose current turn was started only by a follow notice. Such a
   * turn doesn't notify followers, or two threads following each other would
   * wake each other forever. */
  private readonly noticeOnly = new Set<string>();
  private readonly relayLocks = new Map<string, Promise<string | null>>();
  private flushing: Promise<void> | null = null;

  constructor(
    private readonly bb: BbPluginApi,
    readonly peers: PeerFile,
    readonly store: Store,
    private readonly settings: () => Promise<Settings>,
    private readonly saveSettings: (next: Partial<Settings>) => Promise<unknown>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  // ---------------------------------------------------------------- calls out

  private async call<S extends z.ZodType>(peer: Peer, request: PeerRequest, schema: S): Promise<z.infer<S>> {
    const body = await this.post(`${peer.url}${PEER_ROUTE}`, request, peer, request.op === "file" ? 90_000 : 20_000);
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new CrossError(`${peer.name}'s bb sent an answer this version doesn't understand. Update the Cross-server plugin on both sides.`, "bad_response", 502);
    return parsed.data;
  }

  private async post(url: string, body: unknown, peer: { name: string; url: string; secret?: string }, timeoutMs: number): Promise<unknown> {
    const attempt = () =>
      fetch(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "content-type": "application/json", ...(peer.secret ? { authorization: `Bearer ${peer.secret}` } : {}) },
        body: JSON.stringify(body),
      });
    let response: Response;
    try {
      response = await attempt().catch(async (cause) => {
        // Tailscale names sometimes fail to resolve for a moment. Nothing was sent, so trying again is safe.
        if (!["ENOTFOUND", "EAI_AGAIN"].includes(cause?.cause?.code)) throw cause;
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return attempt();
      });
    } catch (cause) {
      this.bb.log.debug(`${peer.url}: ${message(cause)}`);
      throw new CrossError(`Can't reach ${peer.name}'s bb at ${peer.url}. That computer may be asleep or offline.`, "unreachable", 503);
    }
    const text = await response.text();
    let data: { error?: { code?: string; message?: string }; result?: unknown } | null = null;
    try {
      data = JSON.parse(text);
    } catch {
      // Handled below: anything but our own JSON means the plugin didn't answer.
    }
    if (response.ok && data && "result" in data) return data.result;
    if (typeof data?.error === "object" && data.error.message) throw new CrossError(data.error.message, data.error.code ?? "refused", response.status);
    throw new CrossError(
      `The Cross-server plugin didn't answer on ${peer.name}'s bb (HTTP ${response.status}). Check that it's installed and running there.`,
      "no_plugin",
      response.status >= 500 || response.status === 404 ? 503 : response.status,
    );
  }

  resolve(raw: string): { peer: Peer; threadId: string } {
    const ref = parseThreadRef(raw);
    const all = this.peers.all();
    if (all.length === 0) throw new CrossError("This bb isn't connected to anyone yet. Run `bb cross invite` here, or `bb cross join <code>` with a code from the other side.", "no_peers");
    const names = all.map((peer) => `${peer.name} (${peer.url})`).join(", ");
    const peer = ref.origin
      ? all.find((candidate) => candidate.url === ref.origin)
      : ref.peer
        ? all.find((candidate) => candidate.id === ref.peer!.toLowerCase())
        : all.length === 1
          ? all[0]
          : undefined;
    if (!peer) throw new CrossError(`That thread isn't on a connected bb. Connected: ${names}. For a thread on this bb, use \`bb thread\`.`, "unknown_peer");
    return { peer, threadId: ref.threadId };
  }

  peerNamed(name: string | undefined): Peer {
    const all = this.peers.all();
    if (!name) {
      if (all.length === 1) return all[0]!;
      throw new CrossError(all.length === 0 ? "This bb isn't connected to anyone yet." : `Say which one: ${all.map((peer) => peer.id).join(", ")}.`, "unknown_peer");
    }
    const peer = this.peers.get(peerId(name));
    if (!peer) throw new CrossError(`No connected bb is called "${name}". Connected: ${all.map((p) => p.id).join(", ") || "none"}.`, "unknown_peer");
    return peer;
  }

  linkTo(peer: Peer, threadId: string, projectId?: string) {
    return `${peer.url}${projectId ? `/projects/${projectId}` : ""}/threads/${threadId}`;
  }

  threads(peer: Peer) {
    return this.call(peer, { op: "threads" }, threadsResult);
  }
  read(link: string, last: number) {
    const { peer, threadId } = this.resolve(link);
    return this.call(peer, { op: "read", threadId, last }, readResult).then((result) => ({ peer, result }));
  }
  files(link: string, query?: string) {
    const { peer, threadId } = this.resolve(link);
    return this.call(peer, { op: "files", threadId, ...(query ? { query } : {}) }, filesResult);
  }

  /** Copies one of their files into the calling thread's storage. */
  async fetchFile(link: string, path: string, localThread: string) {
    const { peer, threadId } = this.resolve(link);
    const file = await this.call(peer, { op: "file", threadId, path }, fileResult);
    const { hostId, storageRootPath } = await this.bb.sdk.threads.storageLocation({ threadId: localThread });
    const relative = safeRelativePath(path);
    const target = `${storageRootPath}/from-${peer.id}/${threadId}/${relative}`;
    await this.bb.sdk.files.write({ hostId, rootPath: storageRootPath, path: target, content: file.base64, contentEncoding: "base64", createParents: true });
    return { path: target, bytes: Buffer.from(file.base64, "base64").length };
  }

  async send(link: string, text: string, localThread: string) {
    const { peer, threadId } = this.resolve(link);
    const trimmed = text.trim();
    if (!trimmed) throw new CrossError("The message is empty.", "empty");
    if (trimmed.length > MAX_MESSAGE_CHARS) throw new CrossError(`The message is ${trimmed.length} characters; the limit is ${MAX_MESSAGE_CHARS}.`, "too_long");
    const now = this.now();
    await this.checkLimit(peer, threadId, localThread);
    const fromTitle = titleOf(await this.bb.sdk.threads.get({ threadId: localThread }));
    const id = randomUUID();
    // Recorded first, so an answer that beats this response still finds its question.
    this.store.addOutgoing({ id, peer: peer.id, remote_thread: threadId, remote_title: threadId, local_thread: localThread, created: now });
    try {
      const result = await this.call(peer, { op: "send", id, from: localThread, fromTitle, threadId, text: trimmed }, sendResult);
      this.store.addTraffic("message", peer.id, threadId, localThread, now);
      this.store.addTraffic("started", peer.id, threadId, localThread, now);
      return { peer, ...result, left: Math.max(0, (await this.settings()).dailyMessages - this.usedToday(peer, threadId, localThread)) };
    } catch (cause) {
      this.store.closeOutgoing(id);
      throw cause;
    }
  }

  async follow(link: string, localThread: string) {
    const { peer, threadId } = this.resolve(link);
    const fromTitle = titleOf(await this.bb.sdk.threads.get({ threadId: localThread }));
    const result = await this.call(peer, { op: "follow", from: localThread, fromTitle, threadId }, followResult);
    this.store.addFollowing(peer.id, threadId, result.title, localThread);
    return { peer, ...result };
  }
  async unfollow(link: string, localThread: string) {
    const { peer, threadId } = this.resolve(link);
    const was = this.store.removeFollowing(peer.id, threadId, localThread);
    // Ours is gone already, so notices are refused even if this call fails.
    await this.call(peer, { op: "unfollow", from: localThread, threadId }, okResult).catch((cause) => this.bb.log.warn(`unfollow: ${message(cause)}`));
    return { peer, was };
  }

  private usedToday(peer: Peer, remoteThread: string, localThread: string) {
    return this.store.countTraffic("message", peer.id, remoteThread, localThread, this.now() - DAY_MS);
  }
  private async checkLimit(peer: Peer, remoteThread: string, localThread: string) {
    const { dailyMessages } = await this.settings();
    if (this.usedToday(peer, remoteThread, localThread) >= dailyMessages)
      throw new CrossError(
        `These two threads have already exchanged ${dailyMessages} messages in the last 24 hours, which is the limit. Tell your human what you still need; they can raise it with \`bb plugin config cross set dailyMessages <n>\`.`,
        "limit",
        429,
      );
  }

  // --------------------------------------------------------------- connecting

  private async identity(given: { name?: string; url?: string }) {
    const saved = await this.settings();
    const name = (given.name ?? saved.name).trim();
    const url = given.url ?? saved.url;
    if (!name) throw new CrossError("Say whose bb this is with --name, for example --name Andrew.", "name_needed");
    if (!url) throw new CrossError("Say how others reach this bb with --url, for example --url https://my-mac.tail1234.ts.net.", "url_needed");
    peerId(name);
    const next = { name, url: normalizeServerUrl(url) };
    await this.saveSettings(next);
    return next;
  }

  async invite(given: { name?: string; url?: string }) {
    const { name, url } = await this.identity(given);
    const token = randomBytes(24).toString("base64url");
    this.store.addInvite(hash(token), this.now() + INVITE_MS);
    return encodeInvite({ url, name, token });
  }

  async join(code: string, given: { name?: string; url?: string }) {
    const invite = decodeInvite(code);
    const url = normalizeServerUrl(invite.url);
    const me = await this.identity(given);
    if (url === me.url) throw new CrossError("That invite is from this same bb. Run `bb cross join` on the other computer.", "self");
    const id = peerId(invite.name);
    const existing = this.peers.get(id);
    if (existing && existing.url !== url) throw new CrossError(`Another connected bb is already called "${id}". Run \`bb cross remove ${id}\` first.`, "name_taken");
    const peer: Peer = { id, name: invite.name, url, secret: randomBytes(32).toString("base64url"), shared: existing?.shared ?? [] };
    // Saved first: the other side calls back during the join to prove it can reach us.
    this.peers.put(peer);
    try {
      const result = (await this.post(
        `${url}${PEER_ROUTE.replace(/v1$/, "join")}`,
        { token: invite.token, name: me.name, url: me.url, secret: peer.secret },
        { name: invite.name, url },
        45_000,
      )) as { reachable?: boolean; problem?: string | null };
      return { peer, reachable: result.reachable === true, problem: result.problem ?? null };
    } catch (cause) {
      if (existing) this.peers.put(existing);
      else this.peers.remove(id);
      throw cause;
    }
  }

  /** The inviting side of `join`. Authenticated by the one-time token. */
  async acceptJoin(raw: unknown) {
    const parsed = joinSchema.safeParse(raw);
    if (!parsed.success) throw new CrossError("Malformed join request.", "bad_request");
    const url = normalizeServerUrl(parsed.data.url);
    const id = peerId(parsed.data.name);
    if (!this.store.takeInvite(hash(parsed.data.token), this.now())) throw new CrossError("That invite was already used or has expired. Ask for a new one.", "bad_invite", 403);
    const existing = this.peers.get(id);
    if (existing && existing.url !== url) throw new CrossError(`A different bb called "${id}" is already connected here.`, "name_taken", 409);
    const peer: Peer = { id, name: parsed.data.name, url, secret: parsed.data.secret, shared: existing?.shared ?? [] };
    this.peers.put(peer);
    const problem = await this.call(peer, { op: "hello" }, helloResult).then(
      () => null,
      (cause) => message(cause),
    );
    this.bb.log.info(`Connected to ${peer.name} (${peer.url})${problem ? `, but can't reach it: ${problem}` : ""}`);
    return { reachable: problem === null, problem };
  }

  hello(peer: Peer) {
    return this.call(peer, { op: "hello" }, helloResult);
  }
  removePeer(peer: Peer) {
    this.peers.remove(peer.id);
    this.store.removePeer(peer.id);
  }

  async projects() {
    return this.bb.sdk.projects.list({ includePersonal: true });
  }
  async setShared(peer: Peer, project: string, shared: boolean) {
    const all = await this.projects();
    const wanted = project.trim().toLowerCase();
    const matches = all.filter((candidate) => candidate.id === project.trim() || candidate.name.toLowerCase() === wanted);
    if (matches.length !== 1)
      throw new CrossError(
        matches.length === 0 ? `No project is called "${project}". Projects: ${all.map((p) => p.name).join(", ")}.` : `${matches.length} projects are called "${project}". Use an id: ${matches.map((p) => p.id).join(", ")}.`,
        "unknown_project",
      );
    const target = matches[0]!;
    const next = new Set(peer.shared);
    if (shared) next.add(target.id);
    else next.delete(target.id);
    this.peers.put({ ...this.peers.get(peer.id)!, shared: [...next] });
    return target;
  }

  // ---------------------------------------------------------------- calls in

  authenticate(header: string | undefined): Peer | null {
    const secret = /^Bearer (.+)$/.exec(header ?? "")?.[1];
    if (!secret) return null;
    return this.peers.all().find((peer) => sameSecret(peer.secret, secret)) ?? null;
  }

  async handle(peer: Peer, raw: unknown): Promise<unknown> {
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) throw new CrossError("Malformed request. Update the Cross-server plugin on both sides.", "bad_request");
    const request = parsed.data;
    switch (request.op) {
      case "hello":
        return this.onHello(peer);
      case "threads":
        return this.onThreads(peer);
      case "read":
        return this.onRead(peer, request);
      case "files": {
        await this.sharedThread(peer, request.threadId);
        const listed = await this.bb.sdk.threads.storageFiles({ threadId: request.threadId, limit: 1000, ...(request.query ? { query: request.query } : {}) });
        return { files: listed.files.map((file) => file.path), truncated: listed.truncated } satisfies z.infer<typeof filesResult>;
      }
      case "file":
        return this.onFile(peer, request);
      case "send":
        return this.onSend(peer, request);
      case "follow": {
        const thread = await this.sharedThread(peer, request.threadId);
        this.store.addFollower(peer.id, request.from, thread.id);
        return { title: titleOf(thread), status: thread.status } satisfies z.infer<typeof followResult>;
      }
      case "unfollow":
        this.store.removeFollower(peer.id, request.from, request.threadId);
        return { ok: true };
      case "deliver":
        return this.onDeliver(peer, request);
    }
  }

  private async localThread(threadId: string): Promise<Thread> {
    const thread = this.store.relayByThread(threadId) ? null : await this.bb.sdk.threads.get({ threadId }).catch(() => null);
    if (!thread || thread.deletedAt) throw new CrossError(`${await this.me()} has no thread ${threadId}.`, "not_found", 404);
    return thread;
  }
  private async me() {
    return `${(await this.settings()).name || "The other"}'s bb`;
  }
  private isShared(peer: Peer, projectId: string) {
    return this.peers.get(peer.id)?.shared.includes(projectId) ?? false;
  }
  private async sharedThread(peer: Peer, threadId: string): Promise<Thread> {
    const thread = await this.localThread(threadId);
    if (!this.isShared(peer, thread.projectId)) throw await this.notShared(peer);
    return thread;
  }
  private async notShared(peer: Peer) {
    const { name } = await this.settings();
    return new CrossError(`${name} hasn't shared that thread's project with ${peer.name}. ${name} can allow it by telling an agent there to run \`bb cross share ${peer.id} <project>\`.`, "not_shared", 403);
  }

  private async onHello(peer: Peer): Promise<z.infer<typeof helloResult>> {
    const names = new Map((await this.projects()).map((project) => [project.id, project.name]));
    const { name } = await this.settings();
    return { version: PROTOCOL_VERSION, name, projects: peer.shared.flatMap((id) => names.get(id) ?? []) };
  }

  private async onThreads(peer: Peer): Promise<z.infer<typeof threadsResult>> {
    const names = new Map((await this.projects()).map((project) => [project.id, project.name]));
    const limit = 100;
    const pages = await Promise.all(peer.shared.filter((id) => names.has(id)).map((projectId) => this.bb.sdk.threads.list({ projectId, archived: false, limit })));
    const threads = pages
      .flat()
      .filter((thread) => !this.store.relayByThread(thread.id))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      threads: threads.slice(0, limit).map((thread) => ({
        id: thread.id,
        title: titleOf(thread),
        status: thread.status,
        project: names.get(thread.projectId) ?? thread.projectId,
        projectId: thread.projectId,
        updatedAt: thread.updatedAt,
      })),
      truncated: threads.length > limit || pages.some((page) => page.length === limit),
    };
  }

  private async onRead(peer: Peer, request: RequestOf<"read">): Promise<z.infer<typeof readResult>> {
    const thread = await this.sharedThread(peer, request.threadId);
    const [timeline, projects] = await Promise.all([this.bb.sdk.threads.timeline({ threadId: thread.id, segmentLimit: request.last }), this.projects()]);
    const all = timeline.rows.flatMap((row) =>
      row.kind === "conversation" && row.text.trim()
        ? [{ role: row.role, byAgent: row.role === "user" && row.initiator !== "user", at: row.createdAt, text: row.text }]
        : [],
    );
    // Newest messages win when the whole page doesn't fit.
    const messages: typeof all = [];
    let room = MAX_READ_CHARS;
    for (const entry of all.reverse()) {
      if (room <= 0) break;
      messages.unshift({ ...entry, text: clip(entry.text, room, "Older text was left out.") });
      room -= entry.text.length;
    }
    return {
      id: thread.id,
      title: titleOf(thread),
      status: thread.status,
      project: projects.find((project) => project.id === thread.projectId)?.name ?? thread.projectId,
      projectId: thread.projectId,
      updatedAt: thread.updatedAt,
      messages,
      truncated: messages.length < all.length,
    };
  }

  private async onFile(peer: Peer, request: RequestOf<"file">): Promise<z.infer<typeof fileResult>> {
    const thread = await this.sharedThread(peer, request.threadId);
    const { hostId, storageRootPath } = await this.bb.sdk.threads.storageLocation({ threadId: thread.id });
    const path = safeRelativePath(request.path.startsWith(`${storageRootPath}/`) ? request.path.slice(storageRootPath.length + 1) : request.path);
    const file = await this.bb.sdk.files.read({ hostId, rootPath: storageRootPath, path: `${storageRootPath}/${path}` }).catch((cause) => {
      throw new CrossError(`Couldn't read ${path}: ${message(cause)}`, "file_error", 404);
    });
    if (file.sizeBytes > MAX_FILE_BYTES) throw new CrossError(`${path} is ${Math.ceil(file.sizeBytes / 1048576)} MB; the limit is ${MAX_FILE_BYTES / 1048576} MB.`, "too_large", 413);
    return { path, base64: file.contentEncoding === "base64" ? file.content : Buffer.from(file.content, "utf8").toString("base64") };
  }

  private async onSend(peer: Peer, request: RequestOf<"send">): Promise<z.infer<typeof sendResult>> {
    const now = this.now();
    const thread = await this.localThread(request.threadId);
    if (!this.isShared(peer, thread.projectId) && !this.store.weStarted(peer.id, request.from, thread.id, now - DAY_MS)) throw await this.notShared(peer);
    if (thread.archivedAt) throw new CrossError(`"${titleOf(thread)}" is archived, so it can't take messages.`, "archived", 410);
    await this.checkLimit(peer, request.from, thread.id);
    if (!this.store.firstSight(request.id, now)) return { title: titleOf(thread), queued: false };
    const question: IncomingQuestion = { id: request.id, peer: peer.id, remote_thread: request.from, local_thread: thread.id, queued_id: null, armed: 0, created: now };
    this.store.addIncoming(question);
    try {
      const sent = await this.wake(
        peer,
        request.from,
        request.fromTitle,
        thread.id,
        `Message from the agent in "${request.fromTitle}" on ${peer.name}'s bb: ${this.linkTo(peer, request.from)}\n\n${request.text}\n\n(Answer in your normal reply here; it's sent back automatically.)`,
        "steer-if-supported",
      );
      if (sent.delivery === "sent") this.store.armIncoming(request.id);
      else this.store.holdIncoming(request.id, sent.queuedMessage.id);
      this.store.addTraffic("message", peer.id, request.from, thread.id, now);
      return { title: titleOf(thread), queued: sent.delivery === "queued" };
    } catch (cause) {
      this.store.closeIncoming(request.id);
      this.store.forget(request.id);
      throw new CrossError(`${await this.me()} couldn't pass the message to "${titleOf(thread)}": ${message(cause)}`, "send_failed", 500);
    }
  }

  private async onDeliver(peer: Peer, request: DeliverRequest) {
    const expected =
      request.kind === "answer"
        ? (() => {
            const question = this.store.outgoing(request.questionId ?? "");
            return question?.peer === peer.id && question.remote_thread === request.from && question.local_thread === request.threadId;
          })()
        : this.store.isFollowing(peer.id, request.from, request.threadId);
    if (!expected) throw new CrossError("Nobody here is waiting for that.", "not_expected", 410);
    const thread = await this.localThread(request.threadId);
    if (thread.archivedAt) throw new CrossError("That thread is archived.", "archived", 410);
    if (!this.store.firstSight(request.id, this.now())) return { ok: true };
    const link = this.linkTo(peer, request.from);
    const where = `"${request.fromTitle}" on ${peer.name}'s bb`;
    const text =
      request.kind === "answer"
        ? `${request.failed ? "No answer" : "Answer"} from ${where}: ${link}\n\n${request.text}`
        : `${where}, which you follow, ${request.failed ? "failed" : "finished a reply"}: ${link}\n\n${request.text}\n\n(Stop these with \`bb cross unfollow ${link}\`. If there's nothing worth telling your human, just say so in a few words.)`;
    try {
      await this.wake(peer, request.from, request.fromTitle, thread.id, text, request.kind === "answer" ? "steer-if-supported" : "queue-if-active", request.kind === "notice");
    } catch (cause) {
      this.store.forget(request.id);
      throw cause;
    }
    if (request.kind === "answer") this.store.closeOutgoing(request.questionId!);
    return { ok: true };
  }

  // --------------------------------------------------- writing into our threads

  /** Sends into one of our threads as a stand-in thread, so bb shows it as a
   * message from an agent and never as something a person typed. */
  private async wake(peer: Peer, remoteThread: string, remoteTitle: string, localThread: string, text: string, mode: "steer-if-supported" | "queue-if-active", notice = false) {
    const relay = await this.relayFor(peer, remoteThread, remoteTitle);
    // A new message ends a notice-only turn; a notice starts one unless real work is under way.
    if (!notice) this.noticeOnly.delete(localThread);
    else if ((await this.bb.sdk.threads.get({ threadId: localThread })).status !== "active") this.noticeOnly.add(localThread);
    return this.bb.sdk.threads.send({
      threadId: localThread,
      mode,
      ...(relay ? { senderThreadId: relay } : {}),
      // Without a stand-in the message would look typed by a person, so only the agent sees it.
      input: [{ type: "text", text, mentions: [], ...(relay ? {} : { visibility: "agent-only" as const }) }],
    });
  }

  private relayFor(peer: Peer, remoteThread: string, remoteTitle: string): Promise<string | null> {
    const key = `${peer.id}:${remoteThread}`;
    const running = this.relayLocks.get(key);
    if (running) return running;
    const made = this.makeRelay(peer, remoteThread, remoteTitle)
      .catch((cause) => {
        this.bb.log.error(`Couldn't make a stand-in thread for ${key}: ${message(cause)}`);
        return null;
      })
      .finally(() => this.relayLocks.delete(key));
    this.relayLocks.set(key, made);
    return made;
  }

  private async makeRelay(peer: Peer, remoteThread: string, remoteTitle: string): Promise<string> {
    const title = `${remoteTitle} (${peer.name}'s bb)`;
    const known = this.store.relay(peer.id, remoteThread);
    if (known) {
      const thread = await this.bb.sdk.threads.get({ threadId: known.relay_thread }).catch(() => null);
      if (thread && !thread.deletedAt) {
        if (thread.archivedAt) await this.bb.sdk.threads.unarchive({ threadId: thread.id });
        if (known.title !== title) {
          await this.bb.sdk.threads.update({ threadId: thread.id, title });
          this.store.putRelay(peer.id, remoteThread, thread.id, title);
        }
        return thread.id;
      }
    }
    // The dispatch hook below holds this first message, so no model ever runs.
    const spawned = await this.bb.sdk.threads.spawn({
      projectId: "proj_personal",
      environment: { type: "project-default" },
      title,
      visibility: "hidden",
      input: [{ type: "text", text: RELAY_PROMPT, mentions: [], visibility: "agent-only" }],
    });
    this.store.putRelay(peer.id, remoteThread, spawned.id, title);
    await this.clearQueue(spawned.id);
    return spawned.id;
  }
  private async clearQueue(threadId: string) {
    for (const row of await this.bb.sdk.threads.queuedMessages.list({ threadId }))
      await this.bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: row.id }).catch((cause) => this.bb.log.warn(`stand-in queue: ${message(cause)}`));
  }

  /** Every message bb is about to hand to an agent passes through here. */
  onDispatch(context: { threadId: string; text: string; fromUs: boolean; initiator: string; senderThreadId: string | null }) {
    const relay = this.store.relayByThread(context.threadId);
    if (relay || (context.fromUs && context.text.includes(RELAY_PROMPT))) {
      if (relay && context.initiator === "user" && !context.text.includes(RELAY_PROMPT)) {
        const peer = this.peers.get(relay.peer);
        return {
          action: "reject" as const,
          message: peer ? `This is a stand-in for a thread on ${peer.name}'s bb. Open the real one: ${this.linkTo(peer, relay.remote_thread)}` : "This is a stand-in for a thread on a bb that's no longer connected.",
        };
      }
      return { action: "wait" as const, reason: "Passing this on to the other bb" };
    }
    if (!context.fromUs) this.noticeOnly.delete(context.threadId);
    return { action: "proceed" as const };
  }

  /** An agent answered with `bb thread tell <stand-in>`: carry it across. */
  async onQueued(entry: { id: string; threadId: string; senderThreadId: string | null; text: string }) {
    const relay = this.store.relayByThread(entry.threadId);
    if (!relay || entry.text.includes(RELAY_PROMPT)) return;
    if (!this.store.firstSight(entry.id, this.now())) return;
    await this.bb.sdk.threads.queuedMessages.delete({ threadId: entry.threadId, queuedMessageId: entry.id }).catch((cause) => this.bb.log.warn(`stand-in queue: ${message(cause)}`));
    const peer = this.peers.get(relay.peer);
    const sender = entry.senderThreadId;
    if (!peer || !sender) return;
    const text = entry.text.replace(/^\[bb message from thread:thr_\w+\]\s*/, "").trim();
    const [question, ...more] = this.store.incomingBetween(peer.id, relay.remote_thread, sender);
    if (question && this.store.closeIncoming(question.id)) {
      await this.answer(question, text, false);
      for (const other of more) if (this.store.closeIncoming(other.id)) await this.answer(other, "(Answered together with your other message.)", false);
      return;
    }
    try {
      await this.send(this.linkTo(peer, relay.remote_thread), text, sender);
    } catch (cause) {
      await this.wake(peer, relay.remote_thread, relay.title.replace(/ \([^()]*\)$/, ""), sender, `Your message wasn't delivered to ${peer.name}'s bb. ${message(cause)}`, "steer-if-supported");
    }
  }

  onDispatched(queuedId: string) {
    const question = this.store.incomingByQueued(queuedId);
    if (question) this.store.armIncoming(question.id);
  }
  async onCancelled(queuedId: string) {
    const question = this.store.incomingByQueued(queuedId);
    if (question && this.store.closeIncoming(question.id)) await this.answer(question, "Your message was removed from the queue before the agent read it.", true);
  }

  // -------------------------------------------------------- sending replies back

  async onSettled(thread: Thread, text: string | null, failed: boolean) {
    if (this.store.relayByThread(thread.id)) return;
    const onlyNotice = this.noticeOnly.delete(thread.id);
    const answered = new Set<string>();
    const reply = text?.trim() || (failed ? "The thread failed before answering." : "The thread stopped without a reply.");
    for (const question of this.store.incomingFor(thread.id)) {
      if (!this.store.closeIncoming(question.id)) continue;
      answered.add(`${question.peer}:${question.remote_thread}`);
      this.queueReply(question.peer, thread, { kind: "answer", questionId: question.id, to: question.remote_thread, text: reply, failed: failed || !text?.trim() });
    }
    if (!onlyNotice && (failed || text?.trim())) {
      for (const follower of this.store.followersOf(thread.id)) {
        const peer = this.peers.get(follower.peer);
        if (!peer || answered.has(`${follower.peer}:${follower.remote_thread}`) || !this.isShared(peer, thread.projectId)) continue;
        const used = this.store.countTraffic("notice", peer.id, follower.remote_thread, thread.id, this.now() - DAY_MS);
        if (used >= NOTICES_PER_DAY) continue;
        this.store.addTraffic("notice", peer.id, follower.remote_thread, thread.id, this.now());
        const last = used === NOTICES_PER_DAY - 1 ? `\n\n(That's ${NOTICES_PER_DAY} updates in 24 hours, so they pause for now. Use \`bb cross read\` to check.)` : "";
        this.queueReply(peer.id, thread, { kind: "notice", to: follower.remote_thread, text: clip(reply, MAX_NOTICE_CHARS, "Use `bb cross read` for the rest.") + last, failed });
      }
    }
    await this.flush();
  }

  /** The thread is gone, so its questions won't get a real answer. */
  async onGone(threadId: string, how: "archived" | "deleted") {
    for (const question of this.store.incomingFor(threadId, false))
      if (this.store.closeIncoming(question.id)) await this.answer(question, `The thread was ${how} before it answered.`, true);
  }

  private async answer(question: IncomingQuestion, text: string, failed: boolean) {
    const thread = await this.bb.sdk.threads.get({ threadId: question.local_thread }).catch(() => ({ id: question.local_thread, title: "Deleted thread", titleFallback: null }));
    this.queueReply(question.peer, thread, { kind: "answer", questionId: question.id, to: question.remote_thread, text, failed });
    await this.flush();
  }
  private queueReply(peer: string, from: Pick<Thread, "id" | "title" | "titleFallback">, reply: { kind: "answer" | "notice"; questionId?: string; to: string; text: string; failed: boolean }) {
    this.store.enqueue(
      peer,
      {
        op: "deliver",
        id: randomUUID(),
        kind: reply.kind,
        failed: reply.failed,
        from: from.id,
        fromTitle: titleOf(from),
        threadId: reply.to,
        ...(reply.questionId ? { questionId: reply.questionId } : {}),
        text: clip(reply.text, MAX_ANSWER_CHARS, "Use `bb cross read` for the rest."),
      },
      this.now(),
    );
  }

  /** Delivers what's due. Unreachable peers are retried for a day. */
  flush(): Promise<void> {
    this.flushing ??= this.flushOnce().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }
  private async flushOnce() {
    for (const row of this.store.due(this.now())) {
      const peer = this.peers.get(row.peer);
      const body = JSON.parse(row.body) as DeliverRequest;
      if (!peer) {
        this.store.dropOutbox(row.id);
        continue;
      }
      try {
        await this.call(peer, body, okResult);
        this.store.dropOutbox(row.id);
      } catch (cause) {
        const status = cause instanceof CrossError ? cause.status : 500;
        const refused = status >= 400 && status < 500 && status !== 429;
        if (refused || this.now() - row.created > DAY_MS) {
          this.bb.log.warn(`Dropped a ${body.kind} for ${peer.name}: ${message(cause)}`);
          this.store.dropOutbox(row.id);
          if (refused && body.kind === "notice") this.store.removeFollower(peer.id, body.threadId, body.from);
        } else this.store.retryAt(row.id, this.now() + RETRY_DELAYS_MS[Math.min(row.attempts, RETRY_DELAYS_MS.length - 1)]!);
      }
    }
  }

  /** Runs every few seconds: retries, and questions nobody answered. */
  async tick() {
    await this.flush();
    for (const question of this.store.expiredOutgoing(this.now() - DAY_MS)) {
      if (!this.store.closeOutgoing(question.id)) continue;
      const peer = this.peers.get(question.peer);
      if (!peer) continue;
      await this.wake(peer, question.remote_thread, question.remote_title, question.local_thread, `No answer in 24 hours to the message you sent to ${this.linkTo(peer, question.remote_thread)}.`, "steer-if-supported").catch((cause) =>
        this.bb.log.warn(`expiry: ${message(cause)}`),
      );
    }
    this.store.prune(this.now());
  }

  /** Events aren't replayed after a restart, so look at every open question once. */
  async reconcile() {
    for (const localThread of new Set(this.store.allIncoming().map((question) => question.local_thread))) {
      const thread = await this.bb.sdk.threads.get({ threadId: localThread }).catch(() => null);
      if (!thread || thread.deletedAt) await this.onGone(localThread, "deleted");
      else if (thread.archivedAt) await this.onGone(localThread, "archived");
      else {
        const waiting = new Set((await this.bb.sdk.threads.queuedMessages.list({ threadId: localThread })).map((row) => row.id));
        for (const question of this.store.incomingFor(localThread, false)) if (question.queued_id && !waiting.has(question.queued_id)) this.store.armIncoming(question.id);
        if (thread.status === "idle" || thread.status === "error") {
          const { output } = await this.bb.sdk.threads.output({ threadId: localThread });
          if (this.store.incomingFor(localThread).length > 0) await this.onSettled(thread, output, thread.status === "error");
        }
      }
    }
  }
}

/** A path inside a folder: no absolute paths, no `..`. */
export function safeRelativePath(raw: string): string {
  const parts = raw.replace(/^\.\//, "").split("/");
  if (raw.startsWith("/") || raw.includes("\0") || raw.includes("\\") || parts.some((part) => part === "" || part === "." || part === ".."))
    throw new CrossError(`"${raw}" isn't a file in that thread's storage. List them with \`bb cross files\`.`, "bad_path");
  return parts.join("/");
}
