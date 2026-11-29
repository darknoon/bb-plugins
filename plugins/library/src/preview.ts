// Card previews for the grid: a Markdown snippet to render, or a canvas's
// geometry to draw. Pure functions over file text, so they're unit-testable;
// server.ts reads the bytes and serves the result as JSON.

/** Enough Markdown to fill a card; the server reads this much of the file. */
export const MARKDOWN_PREVIEW_BYTES = 4096;
/** Canvases bigger than this get a blank card instead of a parse. */
export const CANVAS_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
const CANVAS_MAX_NODES = 240;
const CANVAS_MAX_EDGES = 400;
const CANVAS_LABEL_CHARS = 140;

export type CanvasSide = "top" | "right" | "bottom" | "left";

export interface CanvasPreviewNode {
  x: number;
  y: number;
  w: number;
  h: number;
  type: "text" | "file" | "link" | "group";
  /** Preset "1"–"6" or "#rrggbb", as in the file. */
  color: string | null;
  /** Text node's first words, a file node's name, a group's label. */
  label: string | null;
}

export interface CanvasPreviewEdge {
  x1: number;
  y1: number;
  side1: CanvasSide;
  x2: number;
  y2: number;
  side2: CanvasSide;
  color: string | null;
}

export type ItemPreview =
  | { kind: "markdown"; text: string }
  | {
      kind: "canvas";
      bounds: { x: number; y: number; w: number; h: number };
      nodes: CanvasPreviewNode[];
      edges: CanvasPreviewEdge[];
    }
  | { kind: "empty" };

/**
 * The start of a Markdown file, ready to render: BOM and YAML frontmatter
 * dropped, cut at the last line break so the tail isn't half a word, and an
 * unterminated code fence closed so the rest doesn't render as code.
 */
export function markdownPreviewText(head: string, truncated: boolean): string {
  let text = head.replace(/^﻿/u, "");
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u.exec(text);
  if (frontmatter !== null) text = text.slice(frontmatter[0].length);
  else if (/^---\r?\n/u.test(text) && truncated) return "";
  if (truncated) {
    const cut = text.lastIndexOf("\n");
    if (cut > 0) text = text.slice(0, cut);
  }
  const fences = text.match(/^\s*(```|~~~)/gmu)?.length ?? 0;
  if (fences % 2 === 1) text += "\n```";
  return text.trim();
}

function finite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nodeLabel(node: Record<string, unknown>): string | null {
  const raw =
    node.type === "text"
      ? node.text
      : node.type === "file"
        ? typeof node.file === "string"
          ? node.file.slice(node.file.lastIndexOf("/") + 1)
          : null
        : node.type === "link"
          ? node.url
          : node.label;
  if (typeof raw !== "string") return null;
  const plain = raw
    .replace(/^#+\s*/gmu, "")
    .replace(/[*_`>]/gu, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
  return plain === "" ? null : plain.slice(0, CANVAS_LABEL_CHARS);
}

function sideOf(value: unknown): CanvasSide | null {
  return value === "top" || value === "right" || value === "bottom" || value === "left" ? value : null;
}

function anchor(node: CanvasPreviewNode, side: CanvasSide): { x: number; y: number } {
  switch (side) {
    case "top":
      return { x: node.x + node.w / 2, y: node.y };
    case "bottom":
      return { x: node.x + node.w / 2, y: node.y + node.h };
    case "left":
      return { x: node.x, y: node.y + node.h / 2 };
    case "right":
      return { x: node.x + node.w, y: node.y + node.h / 2 };
  }
}

/** The side of `from` facing `to`, for edges that don't name one. */
function facingSide(from: CanvasPreviewNode, to: CanvasPreviewNode): CanvasSide {
  const dx = to.x + to.w / 2 - (from.x + from.w / 2);
  const dy = to.y + to.h / 2 - (from.y + from.h / 2);
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "right" : "left";
  return dy >= 0 ? "bottom" : "top";
}

/** Node rectangles and edge endpoints of a JSON Canvas, or null when unreadable. */
export function canvasPreview(text: string): ItemPreview | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const doc = parsed as { nodes?: unknown; edges?: unknown };
  const rawNodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  const byId = new Map<string, CanvasPreviewNode>();
  const nodes: CanvasPreviewNode[] = [];
  for (const raw of rawNodes) {
    if (nodes.length >= CANVAS_MAX_NODES) break;
    if (typeof raw !== "object" || raw === null) continue;
    const node = raw as Record<string, unknown>;
    const w = finite(node.width, 0);
    const h = finite(node.height, 0);
    if (w <= 0 || h <= 0) continue;
    const type = node.type === "file" || node.type === "link" || node.type === "group" ? node.type : "text";
    const entry: CanvasPreviewNode = {
      x: finite(node.x, 0),
      y: finite(node.y, 0),
      w,
      h,
      type,
      color: typeof node.color === "string" ? node.color : null,
      label: nodeLabel(node),
    };
    nodes.push(entry);
    if (typeof node.id === "string") byId.set(node.id, entry);
  }
  if (nodes.length === 0) return { kind: "empty" };
  // Groups first so they paint behind their children.
  nodes.sort((left, right) => Number(right.type === "group") - Number(left.type === "group"));
  const edges: CanvasPreviewEdge[] = [];
  for (const raw of Array.isArray(doc.edges) ? doc.edges : []) {
    if (edges.length >= CANVAS_MAX_EDGES) break;
    if (typeof raw !== "object" || raw === null) continue;
    const edge = raw as Record<string, unknown>;
    const from = typeof edge.fromNode === "string" ? byId.get(edge.fromNode) : undefined;
    const to = typeof edge.toNode === "string" ? byId.get(edge.toNode) : undefined;
    if (from === undefined || to === undefined) continue;
    const side1 = sideOf(edge.fromSide) ?? facingSide(from, to);
    const side2 = sideOf(edge.toSide) ?? facingSide(to, from);
    const start = anchor(from, side1);
    const end = anchor(to, side2);
    edges.push({
      x1: start.x,
      y1: start.y,
      side1,
      x2: end.x,
      y2: end.y,
      side2,
      color: typeof edge.color === "string" ? edge.color : null,
    });
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x + node.w);
    maxY = Math.max(maxY, node.y + node.h);
  }
  return { kind: "canvas", bounds: { x: minX, y: minY, w: maxX - minX, h: maxY - minY }, nodes, edges };
}
