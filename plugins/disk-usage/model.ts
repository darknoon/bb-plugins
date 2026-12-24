// Pure helpers shared by the server, the UI and tests. No I/O here.
import path from "node:path";

/** A node as the diskscan core sends it in a view. */
export interface ViewNode {
  name: string;
  path: string;
  size: number;
  files: number;
  kind: "dir" | "file" | "small" | "skipped" | "error" | "rest" | "free";
  reason?: string;
  count?: number;
  hasChildren?: boolean;
  children?: ViewNode[];
  scannedAt?: number;
  scanRoot?: string;
  /** Friendlier name from the host app (e.g. a bb thread title); never set by the core. */
  title?: string;
  /** The bb thread that owns this folder, when `title` came from one. */
  threadId?: string;
}

/** Copy titles for known paths onto a view tree. */
export function annotate(n: ViewNode, titles: ReadonlyMap<string, { title: string; threadId?: string }>): ViewNode {
  const t = titles.get(n.path);
  return {
    ...n,
    ...(t && n.kind !== "rest" && n.kind !== "small" ? { title: t.title, ...(t.threadId ? { threadId: t.threadId } : {}) } : {}),
    ...(n.children ? { children: n.children.map((c) => annotate(c, titles)) } : {}),
  };
}

export const isWithin = (child: string, parent: string) =>
  child === parent || child.startsWith(parent === "/" ? "/" : parent + "/");

/**
 * Guard for destructive actions: only absolute, normalized paths strictly
 * inside the scan root, never the root, home, or a top-level folder.
 */
export function checkRemovable(p: string, scanRoot: string, home: string): string | null {
  if (!path.isAbsolute(p) || path.normalize(p) !== p || p.endsWith("/") || p.includes("\0"))
    return "Path must be absolute and normalized.";
  if (p === scanRoot || p === home || p === "/") return "Refusing to remove the scan root or home folder.";
  if (!isWithin(p, scanRoot)) return "Path is outside the scanned folder.";
  if (p.split("/").length < 3) return "Refusing to remove a top-level folder.";
  if (isWithin(home, p)) return "Refusing to remove a folder that contains your home folder.";
  return null;
}

export function fmtBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let v = n;
  let i = -1;
  do {
    v /= 1000;
    i++;
  } while (v >= 1000 && i < units.length - 1);
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

/** Plain-text outline of a view for agents. */
export function outline(n: ViewNode, indent = ""): string {
  const tag = n.kind === "dir" ? "" : ` [${n.kind}${n.reason ? `: ${n.reason}` : ""}]`;
  const label = n.kind === "rest" || n.kind === "small" ? n.name : n.path;
  const size = n.kind === "skipped" ? "     ?" : fmtBytes(n.size).padStart(9);
  const lines = [`${indent}${size}  ${label}${tag}${n.title ? `  (${n.threadId ? `thread ${n.threadId}: ` : ""}${n.title})` : ""}`];
  for (const c of n.children ?? []) lines.push(outline(c, indent + "  "));
  return lines.join("\n");
}

/** Same location and naming as the Rust CLI (core/src/cli.rs `cache_file`). */
export function cacheFile(root: string, home: string, env = process.env, platform = process.platform): string {
  const dir =
    env.DISKSCAN_CACHE ??
    (platform === "darwin" ? path.join(home, "Library/Caches/diskscan") : path.join(env.XDG_CACHE_HOME ?? path.join(home, ".cache"), "diskscan"));
  return path.join(dir, root.replaceAll("%", "%25").replaceAll("/", "%2F") + ".json");
}

/** A random id the server writes in its cache folder; a host entry that reads the same id is on the server's machine. */
export function machineIdFile(home: string, env = process.env, platform = process.platform): string {
  return path.join(path.dirname(cacheFile("/", home, env, platform)), ".bb-machine-id");
}

export type Expect = {
  /** "disk": the volume's used space right now; "history": the last finished scan of this folder. */
  source: "history" | "disk";
  bytes: number;
  files: number | null;
  ms: number | null;
};
/**
 * What a scan should total. A whole disk is measured, never remembered: its used
 * space is known now, while the last scan may be old. The last scan only lends its
 * file count and speed (for time left), scaled, and only when it is close to today's size.
 */
export function expectScan(diskUsed: number | null, last: { bytes: number; files: number; ms: number } | null | undefined): Expect | null {
  if (diskUsed !== null && diskUsed > 0) {
    const k = last && last.bytes > 0 ? diskUsed / last.bytes : 0;
    const close = k > 0.67 && k < 1.5;
    return { source: "disk", bytes: diskUsed, files: close ? Math.round(last!.files * k) : null, ms: close ? Math.round(last!.ms * k) : null };
  }
  return last && last.bytes > 0 ? { source: "history", bytes: last.bytes, files: last.files, ms: last.ms } : null;
}
/** Used KB column of `df -kP`, in bytes. */
export function dfUsed(out: string): number | null {
  const m = out.split("\n")[1]?.match(/\s\d+\s+(\d+)\s+-?\d+\s+\d+%/);
  return m ? Number(m[1]) * 1024 : null;
}
