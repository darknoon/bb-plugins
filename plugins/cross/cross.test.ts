import { createFakePluginHost, makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { statSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeServerUrl, parseThreadRef } from "./protocol";
import plugin, { storagePath } from "./server";
import { RELAY_PROMPT, safeRelativePath } from "./service";

type Host = ReturnType<typeof createFakePluginHost>;
type Sent = { threadId: string; mode: string; senderThreadId?: string; input: { text: string; visibility?: string }[] };

const SHARED = "proj_shared";
const PRIVATE = "proj_private";

/** One pretend bb: threads, files and a record of what was sent into them. */
class Server {
  readonly host: Host;
  readonly sent: Sent[] = [];
  readonly written: { path: string; content: string }[] = [];
  readonly deletedRows: string[] = [];
  readonly threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  online = true;
  queueNext = false;
  relays = 0;

  constructor(readonly name: string, readonly url: string, threads: [id: string, title: string, projectId: string][]) {
    for (const [id, title, projectId] of threads) this.threads.set(id, makeThreadResponse({ id, title, projectId, status: "idle", deletedAt: null, archivedAt: null }));
    const get = async ({ threadId }: { threadId: string }) => {
      const thread = this.threads.get(threadId);
      if (!thread) throw new Error("Thread not found");
      return thread;
    };
    this.host = createFakePluginHost({
      pluginId: "cross",
      sdk: {
        projects: { list: async () => [{ id: SHARED, name: "fieldlabel" }, { id: PRIVATE, name: "Personal" }] },
        files: {
          read: async ({ path }: { path: string }) => ({ path, content: "hello", contentEncoding: "utf8", sizeBytes: 5, sha256: "x" }),
          write: async (args: { path: string; content: string }) => (this.written.push(args), { path: args.path }),
        },
        threads: {
          get,
          list: async ({ projectId }: { projectId: string }) => [...this.threads.values()].filter((thread) => thread.projectId === projectId),
          output: async () => ({ output: "late answer" }),
          update: async () => ({}),
          unarchive: async () => ({ ok: true }),
          timeline: async () => ({
            rows: [
              { kind: "conversation", role: "user", initiator: "user", text: "How many?", createdAt: 1 },
              { kind: "system", createdAt: 2 },
              { kind: "conversation", role: "assistant", text: "212 of 645", createdAt: 3 },
            ],
          }),
          storageLocation: async ({ threadId }: { threadId: string }) => ({ hostId: "host_1", storageRootPath: `/data/thread-storage/${threadId}` }),
          storageFiles: async () => ({ files: [{ name: "a.txt", path: "out/a.txt" }], storageRootPath: "/data", truncated: false }),
          spawn: async ({ title, projectId }: { title: string; projectId: string }) => {
            const id = `thr_relay${this.name.toLowerCase()}${++this.relays}`;
            const thread = makeThreadResponse({ id, title, projectId, status: "idle", deletedAt: null, archivedAt: null });
            this.threads.set(id, thread);
            return thread;
          },
          send: async (args: Sent) => {
            this.sent.push(args);
            if (!this.queueNext) return { ok: true, delivery: "sent", messageSequence: 1 };
            this.queueNext = false;
            return { ok: true, delivery: "queued", queuedMessage: { id: "queued_1" } };
          },
          queuedMessages: {
            list: async () => [],
            delete: async ({ queuedMessageId }: { queuedMessageId: string }) => (this.deletedRows.push(queuedMessageId), { ok: true }),
          },
        },
      } as never,
    });
  }

  async run(threadId: string | null, ...argv: string[]) {
    return this.host.harness.behavior.runCli(argv, { ...(threadId ? { threadId } : {}), signal: new AbortController().signal });
  }
  async ok(threadId: string | null, ...argv: string[]) {
    const result = await this.run(threadId, ...argv);
    expect(result.stderr ?? "").toBe("");
    expect(result.exitCode).toBe(0);
    return result.stdout!;
  }
  async replies(threadId: string, text: string | null) {
    await this.host.harness.behavior.emitThreadEvent("thread.idle", { thread: this.threads.get(threadId)!, lastAssistantText: text });
  }
  link(threadId: string) {
    return `${this.url}/projects/${SHARED}/threads/${threadId}`;
  }
  last() {
    return this.sent.at(-1)!;
  }
}

let andrew: Server;
let jeff: Server;

beforeEach(async () => {
  andrew = new Server("Andrew", "https://andrew.example.ts.net", [["thr_ml", "ML Engineering", SHARED], ["thr_other", "Other", PRIVATE]]);
  jeff = new Server("Jeff", "https://jeff.example.ts.net", [["thr_design", "Design Thinking", SHARED], ["thr_secret", "Taxes", PRIVATE]]);
  const servers = [andrew, jeff];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const server = servers.find((candidate) => candidate.url === url.origin);
    if (!server?.online) throw new TypeError("fetch failed");
    return server.host.harness.behavior.fetchHttp("POST", url.pathname.replace("/api/v1/plugins/cross/http", ""), { body: init.body as string, headers: init.headers as Record<string, string> });
  });
  await plugin(andrew.host.bb);
  await plugin(jeff.host.bb);
  const code = (await andrew.ok(null, "invite", "--name", "Andrew", "--url", andrew.url)).split("\n")[0]!;
  expect(await jeff.ok(null, "join", code, "--name", "Jeff", "--url", jeff.url)).toContain("Both sides can reach each other");
  await jeff.ok(null, "share", "andrew", "fieldlabel");
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await andrew.host.harness.lifecycle.dispose();
  await jeff.host.harness.lifecycle.dispose();
});

describe("connecting", () => {
  it("accepts an invite once", async () => {
    const code = (await andrew.ok(null, "invite")).split("\n")[0]!;
    await jeff.ok(null, "join", code);
    const again = await jeff.run(null, "join", code);
    expect(again.exitCode).not.toBe(0);
    expect(again.stderr).toContain("already used or has expired");
    expect(await jeff.ok(null, "status")).toContain("You share: fieldlabel");
  });
  it("refuses callers without the shared secret", async () => {
    const response = await jeff.host.harness.behavior.fetchHttp("POST", "/v1", { body: JSON.stringify({ op: "threads" }), headers: { "content-type": "application/json", authorization: "Bearer nope" } });
    expect(response.status).toBe(401);
  });
  it("stops working once removed", async () => {
    await jeff.ok(null, "remove", "andrew");
    expect((await andrew.run("thr_ml", "read", jeff.link("thr_design"))).stderr).toContain("doesn't recognise");
  });
  it("keeps secrets in a file only the user can read", async () => {
    const directory = await jeff.host.bb.storage.experimental_directory();
    expect(statSync(`${directory}/peers.json`).mode & 0o777).toBe(0o600);
  });
});

describe("project sharing", () => {
  it("lists and reads only shared projects", async () => {
    const listed = await andrew.ok("thr_ml", "threads");
    expect(listed).toContain("Design Thinking");
    expect(listed).not.toContain("Taxes");
    expect(await andrew.ok("thr_ml", "read", jeff.link("thr_design"))).toContain("212 of 645");
  });
  it.each([["read"], ["files"], ["follow"], ["send", "hi"], ["get", "a.txt"]])("refuses to %s an unshared thread", async (command, ...rest) => {
    const result = await andrew.run("thr_ml", command, jeff.link("thr_secret"), ...rest);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("hasn't shared");
    expect(jeff.sent).toHaveLength(0);
  });
  it("shares nothing by default", async () => {
    expect((await jeff.run("thr_design", "read", andrew.link("thr_ml"))).stderr).toContain("hasn't shared");
  });
  it("cuts off followers when a project is unshared", async () => {
    await andrew.ok("thr_ml", "follow", jeff.link("thr_design"));
    await jeff.ok(null, "unshare", "andrew", "fieldlabel");
    await jeff.replies("thr_design", "private now");
    expect(andrew.sent).toHaveLength(0);
  });
});

describe("messages", () => {
  it("arrives from an agent stand-in, and the reply comes back once", async () => {
    await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "How many boards?");
    const arrived = jeff.last();
    expect(arrived.threadId).toBe("thr_design");
    expect(jeff.threads.get(arrived.senderThreadId!)!.title).toBe("ML Engineering (Andrew's bb)");
    expect(arrived.input[0]!.text).toContain("How many boards?");
    await jeff.replies("thr_design", "212 of 645");
    await jeff.replies("thr_design", "Something unrelated");
    expect(andrew.sent).toHaveLength(1);
    expect(andrew.last().threadId).toBe("thr_ml");
    expect(andrew.last().input[0]!.text).toContain("212 of 645");
    expect(andrew.threads.get(andrew.last().senderThreadId!)!.title).toBe("Design Thinking (Jeff's bb)");
  });
  it("waits for a queued message to be read before taking the next reply as its answer", async () => {
    jeff.queueNext = true;
    expect(await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "Q")).toContain("Queued");
    await jeff.replies("thr_design", "end of the earlier turn");
    expect(andrew.sent).toHaveLength(0);
    await jeff.host.harness.behavior.emitThreadEvent("message.dispatched", { entry: makeQueueEntry({ id: "queued_1", threadId: "thr_design" }) });
    await jeff.replies("thr_design", "real answer");
    expect(andrew.last().input[0]!.text).toContain("real answer");
  });
  it("carries `bb thread tell` to a stand-in across as the answer", async () => {
    await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "Q");
    const relay = jeff.last().senderThreadId!;
    await jeff.host.harness.behavior.emitThreadEvent("message.queued", {
      entry: makeQueueEntry({ id: "row_1", threadId: relay, senderThreadId: "thr_design", content: [{ type: "text", text: "[bb message from thread:thr_design]\n\ntold you", mentions: [] }] }),
    });
    await vi.waitFor(() => expect(andrew.sent).toHaveLength(1));
    expect(andrew.last().input[0]!.text).toMatch(/told you$/);
    expect(andrew.last().input[0]!.text).not.toContain("bb message from");
    expect(jeff.deletedRows).toContain("row_1");
    await jeff.replies("thr_design", "done");
    expect(andrew.sent).toHaveLength(1);
  });
  it("lets their thread write back to one that wrote first, even if it isn't shared", async () => {
    await andrew.ok("thr_other", "send", jeff.link("thr_design"), "Q");
    await jeff.ok("thr_design", "send", andrew.link("thr_other"), "a question back");
    expect(andrew.last().input[0]!.text).toContain("a question back");
  });
  it("stops at the daily limit, counting both directions", async () => {
    for (let i = 0; i < 4; i++) await andrew.ok("thr_ml", "send", jeff.link("thr_design"), `Q${i}`);
    await jeff.ok("thr_design", "send", andrew.link("thr_ml"), "back");
    for (const [server, from, to] of [[andrew, "thr_ml", jeff.link("thr_design")], [jeff, "thr_design", andrew.link("thr_ml")]] as const)
      expect((await server.run(from, "send", to, "one more")).stderr).toContain("limit");
  });
  it("says so when the thread fails or is archived before answering", async () => {
    await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "Q1");
    await jeff.host.harness.behavior.emitThreadEvent("thread.failed", { thread: jeff.threads.get("thr_design")!, error: "Not logged in" });
    expect(andrew.last().input[0]!.text).toMatch(/^No answer from[^]*Not logged in/);
    await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "Q2");
    await jeff.host.harness.behavior.emitThreadEvent("thread.archived", { thread: jeff.threads.get("thr_design")! });
    expect(andrew.last().input[0]!.text).toContain("archived before it answered");
  });
  it("reports an unreachable bb straight away and keeps no open question", async () => {
    jeff.online = false;
    expect((await andrew.run("thr_ml", "send", jeff.link("thr_design"), "Q")).stderr).toContain("asleep or offline");
    jeff.online = true;
    expect(await andrew.ok(null, "status")).not.toContain("Waiting for an answer");
  });
  it("tries again when the address briefly fails to resolve", async () => {
    const real = globalThis.fetch;
    let failures = 1;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      if (failures-- > 0) throw new TypeError("fetch failed", { cause: Object.assign(new Error("dns"), { code: "ENOTFOUND" }) });
      return real(...args);
    });
    await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "Q");
    expect(jeff.sent).toHaveLength(1);
  });
  it("holds an answer until the asker's bb is back", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "Q");
      andrew.online = false;
      await jeff.replies("thr_design", "kept answer");
      andrew.online = true;
      expect(andrew.sent).toHaveLength(0);
      vi.setSystemTime(Date.now() + 20_000);
      const service = jeff.host.harness.behavior.runService("delivery");
      await vi.waitFor(() => expect(andrew.last()?.input[0]!.text).toContain("kept answer"));
      service.controller.abort();
      await service.done;
    } finally {
      vi.useRealTimers();
    }
  });
  it("answers after a restart that hid the reply", async () => {
    await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "Q");
    const service = jeff.host.harness.behavior.runService("delivery");
    await vi.waitFor(() => expect(andrew.last()?.input[0]!.text).toContain("late answer"));
    service.controller.abort();
    await service.done;
  });
  it("tells the asker when a day passes without an answer", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "Q");
      vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
      const service = andrew.host.harness.behavior.runService("delivery");
      await vi.waitFor(() => expect(andrew.last()?.input[0]!.text).toContain("No answer in 24 hours"));
      service.controller.abort();
      await service.done;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("following", () => {
  it("wakes the follower on each reply until it stops", async () => {
    await andrew.ok("thr_ml", "follow", jeff.link("thr_design"));
    await jeff.replies("thr_design", "300 done");
    expect(andrew.last()).toMatchObject({ threadId: "thr_ml", mode: "queue-if-active" });
    expect(andrew.last().input[0]!.text).toContain("300 done");
    await andrew.ok("thr_ml", "unfollow", jeff.link("thr_design"));
    await jeff.replies("thr_design", "400 done");
    expect(andrew.sent).toHaveLength(1);
  });
  it("doesn't let two threads following each other loop", async () => {
    await andrew.ok(null, "share", "jeff", "fieldlabel");
    await andrew.ok("thr_ml", "follow", jeff.link("thr_design"));
    await jeff.ok("thr_design", "follow", andrew.link("thr_ml"));
    await jeff.replies("thr_design", "real news");
    expect(andrew.sent).toHaveLength(1);
    await andrew.replies("thr_ml", "noted");
    expect(jeff.sent).toHaveLength(0);
    await andrew.replies("thr_ml", "my own news");
    expect(jeff.sent).toHaveLength(1);
  });
  it("sends one message, not two, to a follower that also asked", async () => {
    await andrew.ok("thr_ml", "follow", jeff.link("thr_design"));
    await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "Q");
    await jeff.replies("thr_design", "A");
    expect(andrew.sent).toHaveLength(1);
  });
});

describe("stand-in threads and files", () => {
  it("copies a file into the asking thread's storage", async () => {
    await andrew.ok("thr_ml", "get", jeff.link("thr_design"), "/Users/jeff/.bb/thread-storage/thr_design/out/a.txt");
    expect(andrew.written[0]).toMatchObject({ path: "/data/thread-storage/thr_ml/from-jeff/thr_design/out/a.txt", content: Buffer.from("hello").toString("base64") });
  });
  it.each(["../x", "/etc/passwd", "a/../../b", "a//b", "a\\b", ""])("rejects the path %j", (path) => {
    expect(() => safeRelativePath(path)).toThrow();
  });
  it("never lets a model run in a stand-in, and points people at the real thread", async () => {
    await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "Q");
    const relay = jeff.last().senderThreadId!;
    const ask = (threadId: string, overrides: object) =>
      jeff.host.harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({ thread: { id: threadId }, ...overrides }) as never);
    expect(await ask(relay, { initiator: "agent", senderThreadId: "thr_design", input: { text: "answer" } })).toMatchObject({ action: "wait" });
    expect(await ask(relay, { initiator: "user", input: { text: "hi" } })).toMatchObject({ action: "reject", message: expect.stringContaining(`${andrew.url}/threads/thr_ml`) });
    expect(await ask("thr_new", { originPluginId: "cross", input: { text: RELAY_PROMPT } })).toMatchObject({ action: "wait" });
    expect(await ask("thr_design", { initiator: "user", input: { text: "hi" } })).toMatchObject({ action: "proceed" });
  });
  it("won't expose stand-in threads", async () => {
    await andrew.ok("thr_ml", "send", jeff.link("thr_design"), "Q");
    expect((await andrew.run("thr_ml", "read", jeff.link(jeff.last().senderThreadId!))).stderr).toContain("has no thread");
  });
});

describe("links", () => {
  it("reads every form", () => {
    expect(parseThreadRef("https://x.ts.net/projects/p/threads/thr_1a?x=1#msg")).toEqual({ origin: "https://x.ts.net", peer: null, threadId: "thr_1a" });
    expect(parseThreadRef("jeff:thr_1a")).toEqual({ origin: null, peer: "jeff", threadId: "thr_1a" });
    expect(() => parseThreadRef("https://x.ts.net/projects/p")).toThrow("doesn't point at a thread");
    expect(storagePath("/a/thread-storage/thr_1/b/c.txt")).toBe("b/c.txt");
  });
  it("needs https except on this computer", () => {
    expect(normalizeServerUrl("https://x.ts.net/foo")).toBe("https://x.ts.net");
    expect(normalizeServerUrl("http://127.0.0.1:1")).toBe("http://127.0.0.1:1");
    expect(() => normalizeServerUrl("http://x.ts.net")).toThrow();
  });
});
