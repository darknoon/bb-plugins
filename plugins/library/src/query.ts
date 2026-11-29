// Pure filtering, search and sort over the in-memory index.
import { TAB_IDS, kindsForTab, type ItemKind, type TabId } from "./kinds";
import type { LibraryItemWire, LibraryScope, LibrarySort } from "../contract";

export interface QueryInput {
  scope: LibraryScope;
  tab: TabId;
  text: string;
  sort: LibrarySort;
  direction: "asc" | "desc";
  limit: number;
}

export interface QueryResult {
  items: LibraryItemWire[];
  total: number;
  counts: Record<TabId, number>;
}

export function searchTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/\s+/u)
    .filter((token) => token !== "");
}

/** Every token must appear in the title, path, preview, source or thread title. */
export function matchesTokens(item: LibraryItemWire, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const owner = item.owner?.kind === "thread" ? `${item.owner.title ?? ""} ${item.owner.projectName ?? ""}` : "";
  const haystack = `${item.title}\n${item.path}\n${item.preview}\n${item.sourceLabel}\n${owner}`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

export function inScope(item: LibraryItemWire, scope: LibraryScope): boolean {
  switch (scope.kind) {
    case "all":
      return true;
    case "source":
      return item.sourceId === scope.sourceId;
    case "project":
      return item.owner?.kind === "thread" && item.owner.projectId === scope.projectId;
  }
}

/** Title match ranks above body-only matches when searching; otherwise the chosen sort applies. */
export function compareItems(sort: LibrarySort, direction: "asc" | "desc") {
  const sign = direction === "asc" ? 1 : -1;
  return (left: LibraryItemWire, right: LibraryItemWire): number => {
    const primary =
      sort === "modified"
        ? left.modifiedAtMs - right.modifiedAtMs
        : left.title.localeCompare(right.title, undefined, { sensitivity: "base", numeric: true });
    if (primary !== 0) return primary * sign;
    return left.id.localeCompare(right.id);
  };
}

export function queryItems(all: Iterable<LibraryItemWire>, input: QueryInput): QueryResult {
  const tokens = searchTokens(input.text);
  const counts = Object.fromEntries(TAB_IDS.map((tab) => [tab, 0])) as Record<TabId, number>;
  const kinds = new Set<ItemKind>(kindsForTab(input.tab));
  const matched: LibraryItemWire[] = [];
  for (const item of all) {
    if (!inScope(item, input.scope) || !matchesTokens(item, tokens)) continue;
    counts[item.kind] += 1;
    if (item.kind !== "image") counts.all += 1;
    if (kinds.has(item.kind)) matched.push(item);
  }
  const compare = compareItems(input.sort, input.direction);
  if (tokens.length > 0) {
    const titleHit = (item: LibraryItemWire) =>
      tokens.every((token) => item.title.toLowerCase().includes(token)) ? 0 : 1;
    matched.sort((left, right) => titleHit(left) - titleHit(right) || compare(left, right));
  } else {
    matched.sort(compare);
  }
  return { items: matched.slice(0, input.limit), total: matched.length, counts };
}
