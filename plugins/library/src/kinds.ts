/** What a library item is, by file extension. Shared by server and app. */
export const ITEM_KINDS = ["markdown", "canvas", "html", "image"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

const EXTENSION_KINDS: Record<string, ItemKind> = {
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  canvas: "canvas",
  html: "html",
  htm: "html",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  avif: "image",
  svg: "image",
};

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/** The kind a file name indexes as, or null when the library ignores it. */
export function kindForName(name: string): ItemKind | null {
  return EXTENSION_KINDS[extensionOf(name)] ?? null;
}

export const IMAGE_CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
};

/** Type tabs. "all" is documents (pages, canvases, HTML); images have their own tab. */
export const TAB_IDS = ["all", "markdown", "canvas", "html", "image"] as const;
export type TabId = (typeof TAB_IDS)[number];

export function kindsForTab(tab: TabId): readonly ItemKind[] {
  return tab === "all" ? ["markdown", "canvas", "html"] : [tab];
}
