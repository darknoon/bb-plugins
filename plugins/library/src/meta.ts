// Title and preview text for an indexed file, read from its first few KB.
import { open } from "node:fs/promises";
import type { ItemKind } from "./kinds";

export const HEAD_BYTES = 4096;
const PREVIEW_CHARS = 200;
const THUMB_LINES = 8;

export interface ItemMeta {
  title: string;
  preview: string;
  /** First lines of body text, for a "mini page" thumbnail. */
  lines: string[];
}

export function baseName(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash === -1 ? relPath : relPath.slice(slash + 1);
}

export function stripExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Inline Markdown to plain text, good enough for titles and previews. */
export function plainInline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[\[([^\]|#]*)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/gu, (_m, target: string, alias?: string) => alias ?? target)
    .replace(/`([^`]*)`/gu, "$1")
    .replace(/(\*\*|__)(.*?)\1/gu, "$2")
    .replace(/(^|\W)[*_](\S(?:.*?\S)?)[*_](?=\W|$)/gu, "$1$2")
    .replace(/<[^>]+>/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Title: frontmatter `title:` > first ATX/setext H1 > file name. Preview and
 * thumbnail lines come from the body after the title.
 */
export function markdownMeta(text: string, fileName: string): ItemMeta {
  let body = text.replace(/^﻿/u, "");
  let title: string | null = null;
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/u.exec(body);
  if (frontmatter !== null) {
    const match = /^title:\s*(.+)$/mu.exec(frontmatter[1] ?? "");
    if (match?.[1] !== undefined) {
      const value = unquote(match[1]);
      if (value !== "") title = value;
    }
    body = body.slice(frontmatter[0].length);
  }
  const rawLines = body.split(/\r?\n/u);
  const bodyLines: string[] = [];
  let inFence = false;
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index] ?? "";
    if (/^\s*(```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/u.exec(line);
    if (heading !== null) {
      const text = plainInline(heading[1] ?? "");
      if (title === null && /^#\s/u.test(line) && text !== "") {
        title = text;
        continue;
      }
      if (text !== "") bodyLines.push(text);
      continue;
    }
    const next = rawLines[index + 1];
    if (title === null && next !== undefined && /^=+\s*$/u.test(next) && line.trim() !== "") {
      title = plainInline(line);
      index += 1;
      continue;
    }
    if (/^\s*([-*_]\s*){3,}$/u.test(line) || /^=+\s*$|^-+\s*$/u.test(line)) continue;
    if (/^\s*\|?\s*:?-{3,}/u.test(line)) continue;
    const text = plainInline(
      line.replace(/^\s*(?:>\s*)+/u, "").replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/u, ""),
    );
    if (text !== "") bodyLines.push(text);
  }
  return {
    title: title ?? stripExtension(fileName),
    preview: bodyLines.join(" ").slice(0, PREVIEW_CHARS),
    lines: bodyLines.slice(0, THUMB_LINES).map((line) => line.slice(0, 120)),
  };
}

function codePoint(value: number, fallback: string): string {
  return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : fallback;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&nbsp;/gu, " ")
    .replace(/&#x([0-9a-f]{1,6});/giu, (match, hex: string) => codePoint(Number.parseInt(hex, 16), match))
    .replace(/&#(\d{1,7});/gu, (match, dec: string) => codePoint(Number.parseInt(dec, 10), match))
    .replace(/&amp;/gu, "&");
}

export function htmlMeta(text: string, fileName: string): ItemMeta {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(text);
  const h1Match = /<h1[^>]*>([\s\S]*?)<\/h1>/iu.exec(text);
  const clean = (value: string | undefined) =>
    decodeEntities((value ?? "").replace(/<[^>]+>/gu, "")).replace(/\s+/gu, " ").trim();
  const title = clean(titleMatch?.[1]) || clean(h1Match?.[1]) || stripExtension(fileName);
  return { title, preview: "", lines: [] };
}

/** JSON Canvas: file name as title; text node contents as the preview. */
export function canvasMeta(text: string, fileName: string): ItemMeta {
  const texts: string[] = [];
  for (const match of text.matchAll(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/gu)) {
    try {
      const value = plainInline(String(JSON.parse(`"${match[1] ?? ""}"`)).replace(/^#+\s*/gmu, ""));
      if (value !== "") texts.push(value);
    } catch {
      // A truncated head can cut a string in half; skip it.
    }
    if (texts.length >= THUMB_LINES) break;
  }
  return {
    title: stripExtension(fileName),
    preview: texts.join(" · ").slice(0, PREVIEW_CHARS),
    lines: texts.map((line) => line.slice(0, 120)),
  };
}

export function metaFromHead(kind: ItemKind, head: string, fileName: string): ItemMeta {
  switch (kind) {
    case "markdown":
      return markdownMeta(head, fileName);
    case "html":
      return htmlMeta(head, fileName);
    case "canvas":
      return canvasMeta(head, fileName);
    case "image":
      return { title: fileName, preview: "", lines: [] };
  }
}

export async function readHead(absolutePath: string, bytes = HEAD_BYTES): Promise<string> {
  const handle = await open(absolutePath, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    // Drop a partial trailing UTF-8 sequence rather than emit U+FFFD.
    return new TextDecoder("utf-8", { fatal: false }).decode(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}
