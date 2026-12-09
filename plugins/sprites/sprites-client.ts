import { globalAgent } from "node:https";
import WebSocket from "ws";

export const DEFAULT_API_URL = "https://api.sprites.dev";

export interface SpriteInfo {
  name: string;
  status: string;
  url: string | null;
}

export interface ExecRequest {
  command: string[];
  stdin?: string;
  timeoutMs: number;
  signal: AbortSignal;
  onOutput?: (chunk: string) => void;
}

/** Stream ids on the exec WebSocket: the first byte of every binary frame. */
const STDIN = 0;
const STDOUT = 1;
const STDERR = 2;
const EXIT = 3;
const STDIN_EOF = 4;

/** Sprite names: lowercase letters, digits and dashes. */
export function isSpriteName(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value);
}

export class SpritesClient {
  readonly #token: string;
  readonly #apiUrl: string;

  constructor(token: string, apiUrl = DEFAULT_API_URL) {
    if (token.length === 0) throw new Error("The Sprites token is empty.");
    this.#token = token;
    this.#apiUrl = apiUrl.replace(/\/+$/u, "");
  }

  async get(name: string, signal?: AbortSignal): Promise<SpriteInfo | null> {
    const response = await this.#request("GET", `/v1/sprites/${enc(name)}`, {
      signal,
    });
    if (response.status === 404) return null;
    await ensureOk(response, "read the Sprite");
    return parseSprite(await response.json());
  }

  async create(name: string, signal?: AbortSignal): Promise<SpriteInfo> {
    const response = await this.#request("POST", "/v1/sprites", {
      signal,
      json: { name, url_settings: { auth: "sprite" } },
    });
    await ensureOk(response, "create the Sprite");
    return parseSprite(await response.json());
  }

  async delete(name: string, signal?: AbortSignal): Promise<void> {
    const response = await this.#request(
      "DELETE",
      `/v1/sprites/${enc(name)}`,
      { signal },
    );
    if (response.status === 404) return;
    await ensureOk(response, "delete the Sprite");
  }

  /** Checks that the token works by listing one Sprite. */
  async ping(signal?: AbortSignal): Promise<void> {
    const response = await this.#request("GET", "/v1/sprites?max_results=1", {
      signal,
    });
    await ensureOk(response, "list Sprites");
  }

  /**
   * Runs a command that holds the Sprite awake for `seconds`. Any running
   * exec counts as activity; nothing else (not even an open TCP connection
   * from inside the Sprite) does.
   */
  async hold(name: string, seconds: number, signal: AbortSignal): Promise<void> {
    const query = execQuery(["sleep", String(seconds)], false);
    const response = await this.#request(
      "POST",
      `/v1/sprites/${enc(name)}/exec?${query}`,
      { signal, body: "" },
    );
    await ensureOk(response, "hold the Sprite awake");
    await response.arrayBuffer();
  }

  /** Runs argv in the Sprite over the exec WebSocket and streams its output. */
  exec(name: string, request: ExecRequest): Promise<{ exitCode: number }> {
    const hasStdin = request.stdin !== undefined;
    const url = `${this.#apiUrl.replace(/^http/u, "ws")}/v1/sprites/${enc(name)}/exec?${execQuery(request.command, hasStdin)}`;
    return new Promise((resolve, reject) => {
      request.signal.throwIfAborted();
      const socket = new WebSocket(url, {
        headers: { authorization: `Bearer ${this.#token}` },
        handshakeTimeout: 30_000,
        // Go through Node's global agent so proxy settings apply, as fetch's do.
        agent: globalAgent,
      });
      const stdout = new TextDecoder();
      const stderr = new TextDecoder();
      let settled = false;
      const finish = (error: Error | null, exitCode = 0) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.signal.removeEventListener("abort", onAbort);
        if (error !== null) {
          try {
            socket.send(JSON.stringify({ type: "signal", signal: "SIGTERM" }));
          } catch {
            // The socket may already be closed.
          }
        }
        socket.close();
        if (error === null) resolve({ exitCode });
        else reject(error);
      };
      const onAbort = () =>
        finish(request.signal.reason ?? new Error("Sprite command aborted"));
      const timer = setTimeout(
        () =>
          finish(
            new Error(
              `Sprite command timed out after ${Math.round(request.timeoutMs / 1000)} s`,
            ),
          ),
        request.timeoutMs,
      );
      request.signal.addEventListener("abort", onAbort, { once: true });
      socket.on("unexpected-response", (_req, response) => {
        finish(
          new Error(
            `Sprites refused the command (HTTP ${response.statusCode ?? "?"})`,
          ),
        );
      });
      socket.on("error", (error) => finish(error));
      socket.on("open", () => {
        if (!hasStdin) return;
        const bytes = new TextEncoder().encode(request.stdin);
        const frame = new Uint8Array(bytes.length + 1);
        frame[0] = STDIN;
        frame.set(bytes, 1);
        socket.send(frame);
        socket.send(Uint8Array.of(STDIN_EOF));
      });
      socket.on("message", (data, isBinary) => {
        if (!isBinary) return;
        const frame = toBytes(data);
        if (frame.length === 0) return;
        const payload = frame.subarray(1);
        switch (frame[0]) {
          case STDOUT:
            request.onOutput?.(stdout.decode(payload, { stream: true }));
            return;
          case STDERR:
            request.onOutput?.(stderr.decode(payload, { stream: true }));
            return;
          case EXIT:
            finish(null, payload[0] ?? 0);
            return;
        }
      });
      socket.on("close", () =>
        finish(new Error("The Sprite closed the command before it exited")),
      );
    });
  }

  async #request(
    method: string,
    path: string,
    options: { signal?: AbortSignal; json?: unknown; body?: string | Uint8Array<ArrayBuffer> },
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#token}`,
    };
    let body: BodyInit | undefined;
    if (options.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.json);
    } else if (options.body !== undefined) {
      headers["content-type"] = "application/octet-stream";
      body = options.body;
    }
    return fetch(`${this.#apiUrl}${path}`, {
      method,
      headers,
      body,
      signal: options.signal,
    });
  }
}

function enc(name: string): string {
  return encodeURIComponent(name);
}

export function execQuery(command: string[], stdin: boolean): string {
  if (command.length === 0) throw new Error("Sprite command is empty");
  const params = new URLSearchParams();
  for (const arg of command) params.append("cmd", arg);
  params.append("path", command[0]!);
  if (stdin) params.append("stdin", "true");
  return params.toString();
}

function toBytes(data: WebSocket.RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

async function ensureOk(response: Response, action: string): Promise<void> {
  if (response.ok) return;
  let detail = "";
  try {
    const text = (await response.text()).slice(0, 300);
    const parsed = JSON.parse(text) as { error?: unknown };
    detail = typeof parsed.error === "string" ? `: ${parsed.error}` : "";
  } catch {
    // Keep the status alone.
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `Sprites rejected the token while trying to ${action} (HTTP ${response.status}). Check spritesToken in the plugin's settings.`,
    );
  }
  throw new Error(`Could not ${action} (HTTP ${response.status}${detail})`);
}

function parseSprite(value: unknown): SpriteInfo {
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || typeof record.status !== "string") {
    throw new Error("Sprites returned an unexpected response");
  }
  return {
    name: record.name,
    status: record.status,
    url: typeof record.url === "string" ? record.url : null,
  };
}
