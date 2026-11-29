// Small display and routing helpers shared by the app (and tested directly).
import type { LibraryScope } from "../contract";

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/u, "")} ${units[unit]}`;
}

/** Today → "9:08 AM", yesterday → "Yesterday", this year → "Nov 14", else "Nov 14, 2025". */
export function formatItemDate(ms: number, now = Date.now()): string {
  const date = new Date(ms);
  const today = new Date(now);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (ms >= startOfToday) {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  if (ms >= startOfToday - 86_400_000) return "Yesterday";
  if (date.getFullYear() === today.getFullYear()) {
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** Panel subPath (percent-encoded segments) → scope. */
export function parseSubPath(subPath: string): LibraryScope {
  const segments = subPath
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
  const [kind, id] = segments;
  if (kind === "source" && id !== undefined) return { kind: "source", sourceId: id };
  if (kind === "project" && id !== undefined) return { kind: "project", projectId: id };
  return { kind: "all" };
}

/** Scope → unencoded subPath for `toPluginPanel`. */
export function scopeSubPath(scope: LibraryScope): string {
  switch (scope.kind) {
    case "all":
      return "";
    case "source":
      return `source/${scope.sourceId}`;
    case "project":
      return `project/${scope.projectId}`;
  }
}
