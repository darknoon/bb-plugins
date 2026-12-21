import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { DeliverRequest } from "./protocol";

export const DAY_MS = 24 * 60 * 60 * 1000;

const peerSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  secret: z.string(),
  /** Projects on THIS bb that the peer may reach. */
  shared: z.array(z.string()),
});
export type Peer = z.infer<typeof peerSchema>;

/** Peers and their secrets, in one file only this user can read. */
export class PeerFile {
  private peers: Peer[];
  private readonly path: string;

  constructor(directory: string) {
    this.path = join(directory, "peers.json");
    this.peers = existsSync(this.path) ? z.array(peerSchema).parse(JSON.parse(readFileSync(this.path, "utf8"))) : [];
  }
  all(): readonly Peer[] {
    return this.peers;
  }
  get(id: string): Peer | null {
    return this.peers.find((peer) => peer.id === id) ?? null;
  }
  put(peer: Peer): void {
    this.save([...this.peers.filter((other) => other.id !== peer.id), peer]);
  }
  remove(id: string): void {
    this.save(this.peers.filter((peer) => peer.id !== id));
  }
  private save(peers: Peer[]): void {
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, JSON.stringify(peers, null, 2), { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, this.path);
    this.peers = peers;
  }
}

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** A message from a peer's thread that one of our threads still owes an answer. */
export interface IncomingQuestion {
  id: string;
  peer: string;
  remote_thread: string;
  local_thread: string;
  /** Set while bb holds the message in the thread's queue. */
  queued_id: string | null;
  armed: number;
  created: number;
}
/** A message one of our threads sent and is waiting on. */
export interface OutgoingQuestion {
  id: string;
  peer: string;
  remote_thread: string;
  remote_title: string;
  local_thread: string;
  created: number;
}
export interface OutboxRow {
  id: string;
  peer: string;
  body: string;
  attempts: number;
  next_at: number;
  created: number;
}

export class Store {
  constructor(private readonly db: Database) {}

  static readonly migrations = [
    `CREATE TABLE relays (peer TEXT, remote_thread TEXT, relay_thread TEXT NOT NULL UNIQUE, title TEXT NOT NULL, PRIMARY KEY (peer, remote_thread))`,
    `CREATE TABLE questions_in (id TEXT PRIMARY KEY, peer TEXT NOT NULL, remote_thread TEXT NOT NULL, local_thread TEXT NOT NULL, queued_id TEXT, armed INTEGER NOT NULL, created INTEGER NOT NULL)`,
    `CREATE TABLE questions_out (id TEXT PRIMARY KEY, peer TEXT NOT NULL, remote_thread TEXT NOT NULL, remote_title TEXT NOT NULL, local_thread TEXT NOT NULL, created INTEGER NOT NULL)`,
    `CREATE TABLE followers (peer TEXT, remote_thread TEXT, local_thread TEXT, PRIMARY KEY (peer, remote_thread, local_thread))`,
    `CREATE TABLE following (peer TEXT, remote_thread TEXT, remote_title TEXT NOT NULL, local_thread TEXT, PRIMARY KEY (peer, remote_thread, local_thread))`,
    `CREATE TABLE traffic (peer TEXT NOT NULL, remote_thread TEXT NOT NULL, local_thread TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL)`,
    `CREATE TABLE outbox (id TEXT PRIMARY KEY, peer TEXT NOT NULL, body TEXT NOT NULL, attempts INTEGER NOT NULL, next_at INTEGER NOT NULL, created INTEGER NOT NULL)`,
    `CREATE TABLE seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
    `CREATE TABLE invites (token_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL)`,
  ];

  private one<T>(sql: string, ...args: unknown[]): T | null {
    return (this.db.prepare(sql).get(...args) as T | undefined) ?? null;
  }
  private many<T>(sql: string, ...args: unknown[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }
  private run(sql: string, ...args: unknown[]): number {
    return this.db.prepare(sql).run(...args).changes;
  }

  // -- Stand-in threads --
  relay(peer: string, remoteThread: string) {
    return this.one<{ relay_thread: string; title: string }>(`SELECT * FROM relays WHERE peer = ? AND remote_thread = ?`, peer, remoteThread);
  }
  relayByThread(relayThread: string) {
    return this.one<{ peer: string; remote_thread: string; title: string }>(`SELECT * FROM relays WHERE relay_thread = ?`, relayThread);
  }
  putRelay(peer: string, remoteThread: string, relayThread: string, title: string) {
    this.run(`INSERT OR REPLACE INTO relays VALUES (?, ?, ?, ?)`, peer, remoteThread, relayThread, title);
  }

  // -- Questions --
  addIncoming(q: IncomingQuestion) {
    this.run(`INSERT INTO questions_in VALUES (?, ?, ?, ?, ?, ?, ?)`, q.id, q.peer, q.remote_thread, q.local_thread, q.queued_id, q.armed, q.created);
  }
  armIncoming(id: string) {
    this.run(`UPDATE questions_in SET armed = 1, queued_id = NULL WHERE id = ?`, id);
  }
  holdIncoming(id: string, queuedId: string) {
    this.run(`UPDATE questions_in SET queued_id = ? WHERE id = ?`, queuedId, id);
  }
  incomingByQueued(queuedId: string) {
    return this.one<IncomingQuestion>(`SELECT * FROM questions_in WHERE queued_id = ?`, queuedId);
  }
  incomingFor(localThread: string, armedOnly = true) {
    return this.many<IncomingQuestion>(`SELECT * FROM questions_in WHERE local_thread = ? AND armed >= ? ORDER BY created`, localThread, armedOnly ? 1 : 0);
  }
  incomingBetween(peer: string, remoteThread: string, localThread: string) {
    return this.many<IncomingQuestion>(
      `SELECT * FROM questions_in WHERE peer = ? AND remote_thread = ? AND local_thread = ? ORDER BY created`,
      peer,
      remoteThread,
      localThread,
    );
  }
  allIncoming() {
    return this.many<IncomingQuestion>(`SELECT * FROM questions_in`);
  }
  /** True when this call removed it, so only one caller ever answers. */
  closeIncoming(id: string): boolean {
    return this.run(`DELETE FROM questions_in WHERE id = ?`, id) > 0;
  }
  addOutgoing(q: OutgoingQuestion) {
    this.run(`INSERT INTO questions_out VALUES (?, ?, ?, ?, ?, ?)`, q.id, q.peer, q.remote_thread, q.remote_title, q.local_thread, q.created);
  }
  outgoing(id: string) {
    return this.one<OutgoingQuestion>(`SELECT * FROM questions_out WHERE id = ?`, id);
  }
  closeOutgoing(id: string): boolean {
    return this.run(`DELETE FROM questions_out WHERE id = ?`, id) > 0;
  }
  expiredOutgoing(before: number) {
    return this.many<OutgoingQuestion>(`SELECT * FROM questions_out WHERE created < ?`, before);
  }
  openOutgoing() {
    return this.many<OutgoingQuestion>(`SELECT * FROM questions_out ORDER BY created`);
  }

  // -- Follows: `followers` are peers' threads watching ours, `following` is ours watching theirs --
  addFollower(peer: string, remoteThread: string, localThread: string) {
    this.run(`INSERT OR IGNORE INTO followers VALUES (?, ?, ?)`, peer, remoteThread, localThread);
  }
  removeFollower(peer: string, remoteThread: string, localThread: string) {
    this.run(`DELETE FROM followers WHERE peer = ? AND remote_thread = ? AND local_thread = ?`, peer, remoteThread, localThread);
  }
  followersOf(localThread: string) {
    return this.many<{ peer: string; remote_thread: string }>(`SELECT peer, remote_thread FROM followers WHERE local_thread = ?`, localThread);
  }
  addFollowing(peer: string, remoteThread: string, title: string, localThread: string) {
    this.run(`INSERT OR REPLACE INTO following VALUES (?, ?, ?, ?)`, peer, remoteThread, title, localThread);
  }
  removeFollowing(peer: string, remoteThread: string, localThread: string) {
    return this.run(`DELETE FROM following WHERE peer = ? AND remote_thread = ? AND local_thread = ?`, peer, remoteThread, localThread) > 0;
  }
  isFollowing(peer: string, remoteThread: string, localThread: string) {
    return this.one(`SELECT 1 FROM following WHERE peer = ? AND remote_thread = ? AND local_thread = ?`, peer, remoteThread, localThread) !== null;
  }
  allFollowing() {
    return this.many<{ peer: string; remote_thread: string; remote_title: string; local_thread: string }>(`SELECT * FROM following`);
  }

  // -- Limits --
  countTraffic(kind: "message" | "notice", peer: string, remoteThread: string, localThread: string, since: number): number {
    return this.one<{ n: number }>(
      `SELECT count(*) AS n FROM traffic WHERE kind = ? AND peer = ? AND remote_thread = ? AND local_thread = ? AND at > ?`,
      kind,
      peer,
      remoteThread,
      localThread,
      since,
    )!.n;
  }
  addTraffic(kind: "message" | "notice" | "started", peer: string, remoteThread: string, localThread: string, at: number) {
    this.run(`INSERT INTO traffic VALUES (?, ?, ?, ?, ?)`, peer, remoteThread, localThread, kind, at);
  }
  /** Whether our thread wrote to theirs recently, which lets theirs write back. */
  weStarted(peer: string, remoteThread: string, localThread: string, since: number): boolean {
    return (
      this.one(
        `SELECT 1 FROM traffic WHERE kind = 'started' AND peer = ? AND remote_thread = ? AND local_thread = ? AND at > ?`,
        peer,
        remoteThread,
        localThread,
        since,
      ) !== null
    );
  }

  // -- Delivery --
  enqueue(peer: string, body: DeliverRequest, now: number) {
    this.run(`INSERT OR IGNORE INTO outbox VALUES (?, ?, ?, 0, ?, ?)`, body.id, peer, JSON.stringify(body), now, now);
  }
  due(now: number) {
    return this.many<OutboxRow>(`SELECT * FROM outbox WHERE next_at <= ? ORDER BY created LIMIT 50`, now);
  }
  outboxSize() {
    return this.one<{ n: number }>(`SELECT count(*) AS n FROM outbox`)!.n;
  }
  retryAt(id: string, at: number) {
    this.run(`UPDATE outbox SET attempts = attempts + 1, next_at = ? WHERE id = ?`, at, id);
  }
  dropOutbox(id: string) {
    this.run(`DELETE FROM outbox WHERE id = ?`, id);
  }
  /** Records a request id; false when it was already handled. */
  firstSight(id: string, now: number): boolean {
    return this.run(`INSERT OR IGNORE INTO seen VALUES (?, ?)`, id, now) > 0;
  }
  forget(id: string) {
    this.run(`DELETE FROM seen WHERE id = ?`, id);
  }

  // -- Invites --
  addInvite(tokenHash: string, expires: number) {
    this.run(`INSERT INTO invites VALUES (?, ?)`, tokenHash, expires);
  }
  takeInvite(tokenHash: string, now: number): boolean {
    return this.run(`DELETE FROM invites WHERE token_hash = ? AND expires > ?`, tokenHash, now) > 0;
  }

  removePeer(peer: string) {
    for (const table of ["questions_in", "questions_out", "followers", "following", "traffic", "outbox"]) this.run(`DELETE FROM ${table} WHERE peer = ?`, peer);
  }
  prune(now: number) {
    this.run(`DELETE FROM traffic WHERE at < ?`, now - DAY_MS);
    this.run(`DELETE FROM seen WHERE at < ?`, now - 7 * DAY_MS);
    this.run(`DELETE FROM invites WHERE expires < ?`, now);
  }
}
