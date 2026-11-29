// The backend interface every library source implements.
//
// v1 ships two local, file-backed sources (thread storage and folder/Obsidian
// vaults). The optional members are the extension points the design reserves
// for later sources: a remote host entry, project checkouts, and a shared
// multiplayer space (see research/docs-view-design.md §3). Only `id`, `label`,
// `capabilities`, `list` and `watch` are required.
import type { ItemKind } from "./kinds";

/** A live file target bb can open natively (mirrors the app SDK's ExperimentalLiveFileTarget). */
export type LiveFileTarget =
  | { kind: "thread-storage"; threadId: string; path: string }
  | { kind: "host"; hostId: string; path: string }
  | { kind: "workspace"; environmentId: string; path: string };

export type ItemOwner =
  | { kind: "thread"; threadId: string }
  | { kind: "user"; id: string; name: string; avatarUrl?: string };

/** Stable identity of an item within the library. */
export interface ItemRef {
  sourceId: string;
  path: string;
}

export interface SourceItem {
  /** Path within the source, posix, no leading slash. Unique per source. */
  path: string;
  kind: ItemKind;
  /** Frontmatter title > first H1 > file name. */
  title: string;
  /** First ~200 characters of body text. */
  preview: string;
  /** First body lines, for a mini-page thumbnail. */
  lines: string[];
  sizeBytes: number;
  modifiedAtMs: number;
  owner: ItemOwner | null;
  /** Present when bb can open the item natively (file-backed sources). */
  openTarget: LiveFileTarget | null;
  /** Absolute local path, for file-backed sources on this server's host. */
  localPath: string | null;
}

export interface SourceCapabilities {
  write: boolean;
  watch: boolean;
  assets: boolean;
  live: "none" | "crdt";
  /** Drives link resolution (v1.1). */
  linkStyle: "relative" | "obsidian";
}

export type SourceChange = { changed: string[] } | { rescan: true };

export type ResolvedLink =
  | { kind: "item"; ref: ItemRef; anchor?: string; target?: LiveFileTarget }
  | { kind: "external"; url: string }
  | { kind: "missing"; ref: ItemRef };

export interface LibrarySource {
  /** e.g. "threads", "vault:<hash>", later "env:env_123", "space:jeff-andrew". */
  readonly id: string;
  readonly label: string;
  /** Sidebar grouping and icon. */
  readonly kind: "threads" | "vault";
  /** Where the source lives, for display ("~/Notes"). */
  readonly description: string;
  readonly capabilities: SourceCapabilities;

  /** File-backed sources only: the host folder holding `path`. */
  rootFor?(path: string): { hostId: string | null; rootPath: string } | null;

  /** Every item. Sources may page with `cursor`; v1 sources return everything at once. */
  list(options: { cursor?: string; signal?: AbortSignal }): Promise<{
    items: SourceItem[];
    cursor?: string;
    complete: boolean;
  }>;
  /** Start watching; `onChange` fires after the source has applied the change to its own list. */
  watch(onChange: (change: SourceChange) => void): () => void;

  // Reserved for later sources and v1.1; v1 sources don't implement them.
  read?(path: string): Promise<{ content: string | Uint8Array; sha256: string; modifiedAtMs: number }>;
  write?(
    path: string,
    content: string | Uint8Array,
    expectedSha256: string | null,
  ): Promise<
    | { outcome: "written"; sha256: string }
    | { outcome: "conflict"; currentSha256: string | null }
  >;
  resolveLink?(from: string, href: string, kind: "link" | "wikilink" | "embed"): ResolvedLink | null;
  assetUrl?(from: string, href: string): string | null;
  identity?(): Promise<{ userId: string; name: string }>;

  dispose?(): void;
}
