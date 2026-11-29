import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FolderSource } from "./folder-source";
import { kindForName, kindsForTab } from "./kinds";
import { LibraryIndex, folderOf, toWire } from "./library-index";
import { canvasMeta, htmlMeta, markdownMeta } from "./meta";
import { queryItems } from "./query";
import { canvasPreview, markdownPreviewText } from "./preview";
import {
  createThreadStorageSource,
  createVaultSource,
  mergeVaults,
  obsidianIgnoredPaths,
  parseVaultPathsSetting,
  threadStorageOwner,
} from "./sources";
import { isPathExcluded, walkFolder } from "./walk";
import { formatBytes, formatItemDate, parseSubPath, scopeSubPath } from "./format";
import type { LibraryItemWire } from "../contract";

let root: string;

function put(rel: string, content = "x", mtimeMs?: number) {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mtimeMs !== undefined) utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "library-test-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("kinds", () => {
  it("maps extensions case-insensitively and ignores others", () => {
    expect(kindForName("Notes.MD")).toBe("markdown");
    expect(kindForName("a.mdx")).toBe("markdown");
    expect(kindForName("board.canvas")).toBe("canvas");
    expect(kindForName("page.htm")).toBe("html");
    expect(kindForName("shot.JPEG")).toBe("image");
    expect(kindForName("data.json")).toBeNull();
    expect(kindForName(".md")).toBeNull();
  });
  it("keeps images out of the All tab", () => {
    expect(kindsForTab("all")).toEqual(["markdown", "canvas", "html"]);
    expect(kindsForTab("image")).toEqual(["image"]);
  });
});

describe("walkFolder pruning", () => {
  it("skips repo clones, dependency and dot folders, but keeps agent docs", async () => {
    put("thr_a/research/plan.md", "# Plan");
    put("thr_a/review/shot.png");
    put("thr_a/notes.txt");
    put("thr_a/clone/.git/HEAD");
    put("thr_a/clone/README.md");
    put("thr_a/app/package.json", "{}");
    put("thr_a/app/docs/guide.md");
    put("thr_a/node_modules/x/readme.md");
    put("thr_a/.cache/a.md");
    put("loose.md");
    const result = await walkFolder(root, { minRepoDepth: 2, skipRootFiles: true, maxDepth: 10, maxFiles: 1000 });
    expect(result.entries.map((entry) => entry.path).sort()).toEqual(["thr_a/research/plan.md", "thr_a/review/shot.png"]);
    expect(result.repoDirs.sort()).toEqual(["thr_a/app", "thr_a/clone"]);
  });

  it("does not prune the thread folder itself when it holds a package.json", async () => {
    put("thr_a/package.json", "{}");
    put("thr_a/doc.md");
    const result = await walkFolder(root, { minRepoDepth: 2, skipRootFiles: true, maxDepth: 10, maxFiles: 1000 });
    expect(result.entries.map((entry) => entry.path)).toEqual(["thr_a/doc.md"]);
  });

  it("honors ignored paths, depth and the file cap", async () => {
    put("a/b/c/deep.md");
    put("skip/me.md");
    for (let index = 0; index < 5; index += 1) put(`many/${index}.md`);
    const shallow = await walkFolder(root, { minRepoDepth: 1, skipRootFiles: false, maxDepth: 2, maxFiles: 1000, ignoredPaths: ["skip"] });
    expect(shallow.entries.map((entry) => entry.path)).not.toContain("a/b/c/deep.md");
    expect(shallow.entries.map((entry) => entry.path)).not.toContain("skip/me.md");
    const capped = await walkFolder(root, { minRepoDepth: 1, skipRootFiles: false, maxDepth: 10, maxFiles: 3 });
    expect(capped.entries.length).toBe(3);
    expect(capped.truncated).toBe(true);
  });

  it("filters watch paths without touching disk", () => {
    expect(isPathExcluded("thr_a/node_modules/x/a.md")).toBe(true);
    expect(isPathExcluded("thr_a/.git/HEAD")).toBe(true);
    expect(isPathExcluded("thr_a/.DS_Store")).toBe(true);
    expect(isPathExcluded("thr_a/research/a.md")).toBe(false);
    expect(isPathExcluded("vault/Archive/a.md", ["vault/Archive"])).toBe(true);
  });
});

describe("meta", () => {
  it("prefers frontmatter title, then H1, then file name", () => {
    expect(markdownMeta("---\ntitle: \"Hello\"\n---\n# Other\nBody", "a.md").title).toBe("Hello");
    const meta = markdownMeta("# Design **doc**\n\nSome `code` and [link](x.md).\n\n- item one", "a.md");
    expect(meta.title).toBe("Design doc");
    expect(meta.preview).toBe("Some code and link. item one");
    expect(markdownMeta("Setext\n======\nbody", "a.md").title).toBe("Setext");
    expect(markdownMeta("just text", "my-note.md").title).toBe("my-note");
    expect(markdownMeta("```\n# not a title\n```\ntext", "x.md").title).toBe("x");
  });
  it("reads HTML titles and canvas text", () => {
    expect(htmlMeta("<html><head><title>A &amp; B</title></head>", "p.html").title).toBe("A & B");
    expect(htmlMeta("<h1>Head <b>line</b></h1>", "p.html").title).toBe("Head line");
    const canvas = canvasMeta('{"nodes":[{"type":"text","text":"# Idea\\nmore"},{"type":"file","file":"a.md"}]}', "board.canvas");
    expect(canvas.title).toBe("board");
    expect(canvas.lines[0]).toBe("Idea more");
  });
});

describe("sources", () => {
  it("maps thread storage paths to owners", () => {
    expect(threadStorageOwner("thr_abc123/research/a.md")).toEqual({ kind: "thread", threadId: "thr_abc123" });
    expect(threadStorageOwner("annex/a.md")).toBeNull();
    expect(threadStorageOwner("loose.md")).toBeUndefined();
  });

  it("builds thread-storage open targets relative to the thread folder", async () => {
    put("thr_abc/research/doc.md", "# Doc");
    put("misc/other.md", "# Other");
    const source = createThreadStorageSource({ root, hostId: () => "host_1" });
    const { items } = await source.list({});
    const doc = items.find((item) => item.path === "thr_abc/research/doc.md");
    expect(doc?.openTarget).toEqual({ kind: "thread-storage", threadId: "thr_abc", path: "research/doc.md" });
    expect(doc?.title).toBe("Doc");
    const other = items.find((item) => item.path === "misc/other.md");
    expect(other?.openTarget).toEqual({ kind: "host", hostId: "host_1", path: path.join(root, "misc/other.md") });
  });

  it("parses the folder setting and merges vaults", () => {
    expect(parseVaultPathsSetting("~/Notes\n, /abs/x ,relative", "/home/u")).toEqual(["/home/u/Notes", "/abs/x"]);
    mkdirSync(path.join(root, "vault", ".obsidian"), { recursive: true });
    mkdirSync(path.join(root, "vault", "sub"), { recursive: true });
    mkdirSync(path.join(root, "storage"), { recursive: true });
    const merged = mergeVaults(
      [
        { name: "Vault", rootPath: path.join(root, "vault"), kind: "folder", origin: "setting" },
        { name: "Vault again", rootPath: path.join(root, "vault") + "/", kind: "folder", origin: "docs" },
        { name: "Nested", rootPath: path.join(root, "vault", "sub"), kind: "folder", origin: "setting" },
        { name: "Missing", rootPath: path.join(root, "missing"), kind: "folder", origin: "setting" },
        { name: "Contains storage", rootPath: root, kind: "folder", origin: "setting" },
      ],
      [path.join(root, "storage")],
    );
    expect(merged.map((vault) => [vault.name, vault.kind])).toEqual([["Vault", "obsidian"]]);
  });

  it("reads Obsidian ignore filters", () => {
    put(".obsidian/app.json", JSON.stringify({ userIgnoreFilters: ["Archive/", "/Templates", "*.tmp", 3] }));
    expect(obsidianIgnoredPaths(root)).toEqual(["Archive", "Templates"]);
  });

  it("vault items open as host files", async () => {
    put("Daily/2026-11-29.md", "# Today");
    const source = createVaultSource({ name: "Notes", rootPath: root, kind: "folder", origin: "setting" }, () => "host_1");
    const { items } = await source.list({});
    expect(items).toHaveLength(1);
    expect(items[0]?.openTarget).toEqual({ kind: "host", hostId: "host_1", path: path.join(root, "Daily/2026-11-29.md") });
    expect(folderOf(source, items[0]!)).toMatch(/Daily$/u);
  });
});

describe("FolderSource live updates", () => {
  it("applies adds, edits, deletes and new checkouts", async () => {
    put("thr_a/a.md", "# A");
    const source = createThreadStorageSource({ root, hostId: () => null });
    await source.list({});
    put("thr_a/b.md", "# B");
    put("thr_a/new/c.md", "# C");
    expect(await source.applyChanges(["thr_a/b.md", "thr_a/new"])).toBe(true);
    let paths = (await source.list({})).items.map((item) => item.path).sort();
    expect(paths).toEqual(["thr_a/a.md", "thr_a/b.md", "thr_a/new/c.md"]);

    put("thr_a/a.md", "# A renamed", Date.now() + 5000);
    await source.applyChanges(["thr_a/a.md"]);
    expect(source.get("thr_a/a.md")?.title).toBe("A renamed");

    put("thr_a/new/package.json", "{}");
    expect(await source.applyChanges(["thr_a/new/package.json"])).toBe(true);
    expect(source.get("thr_a/new/c.md")).toBeUndefined();
    // Later writes inside the checkout stay out.
    put("thr_a/new/d.md");
    await source.applyChanges(["thr_a/new/d.md"]);
    expect(source.get("thr_a/new/d.md")).toBeUndefined();

    rmSync(path.join(root, "thr_a/b.md"));
    await source.applyChanges(["thr_a/b.md"]);
    paths = (await source.list({})).items.map((item) => item.path).sort();
    expect(paths).toEqual(["thr_a/a.md"]);
  });

  it("picks up a new file through fs.watch", async () => {
    put("thr_a/a.md", "# A");
    const source = createThreadStorageSource({ root, hostId: () => null });
    await source.list({});
    const changed = new Promise<void>((resolve) => {
      const stop = source.watch(() => {
        stop();
        resolve();
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    put("thr_a/live.md", "# Live");
    await changed;
    expect(source.get("thr_a/live.md")?.title).toBe("Live");
  }, 10_000);
});

describe("LibraryIndex + query", () => {
  async function buildIndex(): Promise<LibraryIndex> {
    put("threads/thr_one/plan.md", "# Launch plan\nShip it", 3_000);
    put("threads/thr_one/board.canvas", "{}", 2_000);
    put("threads/thr_two/shot.png", "png", 4_000);
    put("threads/thr_two/page.html", "<title>Report</title>", 1_000);
    put("vault/Ideas.md", "# Ideas\nlaunch notes", 5_000);
    const threads = createThreadStorageSource({ root: path.join(root, "threads"), hostId: () => "h" });
    const vault = createVaultSource({ name: "Vault", rootPath: path.join(root, "vault"), kind: "folder", origin: "setting" }, () => "h");
    const index = new LibraryIndex();
    index.setSources([threads, vault]);
    await index.ensureBuilt();
    index.setThreadInfo(
      new Map([
        ["thr_one", { title: "Rocket thread", projectId: "prj_1", projectName: "Rockets", deleted: false }],
        ["thr_two", { title: null, projectId: null, projectName: null, deleted: true }],
      ]),
    );
    return index;
  }

  it("counts tabs, sorts by modified and searches thread titles", async () => {
    const index = await buildIndex();
    const all = queryItems(index.items(), { scope: { kind: "all" }, tab: "all", text: "", sort: "modified", direction: "desc", limit: 50 });
    expect(all.items.map((item) => item.title)).toEqual(["Ideas", "Launch plan", "board", "Report"]);
    expect(all.counts).toEqual({ all: 4, markdown: 2, canvas: 1, html: 1, image: 1 });

    const images = queryItems(index.items(), { scope: { kind: "all" }, tab: "image", text: "", sort: "modified", direction: "desc", limit: 50 });
    expect(images.items.map((item) => item.title)).toEqual(["shot.png"]);

    const search = queryItems(index.items(), { scope: { kind: "all" }, tab: "all", text: "rocket", sort: "modified", direction: "desc", limit: 50 });
    expect(search.items.map((item) => item.title).sort()).toEqual(["Launch plan", "board"]);

    // Title hits rank above body/path hits.
    const launch = queryItems(index.items(), { scope: { kind: "all" }, tab: "all", text: "launch", sort: "modified", direction: "desc", limit: 50 });
    expect(launch.items.map((item) => item.title)).toEqual(["Launch plan", "Ideas"]);
  });

  it("scopes to a source or a project and limits", async () => {
    const index = await buildIndex();
    const vaultId = index.listSources().find((source) => source.kind === "vault")!.id;
    const vault = queryItems(index.items(), { scope: { kind: "source", sourceId: vaultId }, tab: "all", text: "", sort: "name", direction: "asc", limit: 50 });
    expect(vault.items.map((item) => item.title)).toEqual(["Ideas"]);
    const project = queryItems(index.items(), { scope: { kind: "project", projectId: "prj_1" }, tab: "all", text: "", sort: "name", direction: "asc", limit: 1 });
    expect(project.total).toBe(2);
    expect(project.items.map((item) => item.title)).toEqual(["board"]);
  });

  it("joins thread metadata onto owners", async () => {
    const index = await buildIndex();
    const plan = index.items().find((item) => item.title === "Launch plan") as LibraryItemWire;
    expect(plan.owner).toMatchObject({ kind: "thread", threadId: "thr_one", title: "Rocket thread", projectName: "Rockets" });
    expect(plan.folder).toBe("");
    const page = index.items().find((item) => item.title === "Report");
    expect(page?.owner).toMatchObject({ deleted: true });
    expect(index.wire(plan.id)?.id).toBe(plan.id);
  });

  it("toWire keeps the vault folder readable", () => {
    const source = new FolderSource({
      id: "v",
      label: "V",
      kind: "vault",
      description: "~/Notes",
      root,
      hostId: () => null,
      walk: { minRepoDepth: 1, skipRootFiles: false, maxDepth: 4, maxFiles: 10 },
      mapping: { owner: () => null, openTarget: () => null },
    });
    const wire = toWire(
      source,
      { path: "a/b.md", kind: "markdown", title: "B", preview: "", lines: [], sizeBytes: 1, modifiedAtMs: 1, owner: null, openTarget: null, localPath: null },
      () => undefined,
    );
    expect(wire.folder).toBe("~/Notes/a");
    expect(wire.id).toBe("v:a/b.md");
  });
});

describe("format", () => {
  it("formats sizes and dates", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(99_840)).toBe("97.5 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5 MB");
    const now = new Date(2026, 10, 29, 12, 0).getTime();
    expect(formatItemDate(new Date(2026, 10, 28, 9, 0).getTime(), now)).toBe("Yesterday");
    expect(formatItemDate(new Date(2026, 10, 14).getTime(), now)).toMatch(/Nov 14/u);
    expect(formatItemDate(new Date(2025, 10, 14).getTime(), now)).toMatch(/2025/u);
  });
  it("round-trips scopes through the panel subPath", () => {
    expect(parseSubPath("")).toEqual({ kind: "all" });
    expect(parseSubPath("source/vault-abc")).toEqual({ kind: "source", sourceId: "vault-abc" });
    expect(parseSubPath(encodeURIComponent("project") + "/prj%5F1")).toEqual({ kind: "project", projectId: "prj_1" });
    expect(scopeSubPath({ kind: "source", sourceId: "threads" })).toBe("source/threads");
  });
});

describe("card previews", () => {
  it("strips frontmatter, cuts at a line break and closes an open fence", () => {
    expect(markdownPreviewText("---\ntitle: X\n---\n# Hi\n\nBody", false)).toBe("# Hi\n\nBody");
    expect(markdownPreviewText("# Hi\nfull line\nhalf a li", true)).toBe("# Hi\nfull line");
    expect(markdownPreviewText("# Hi\n```ts\nconst a = 1;\nmore\n", true)).toBe("# Hi\n```ts\nconst a = 1;\nmore\n```");
    expect(markdownPreviewText("---\ntitle: never closed\nmore: yaml", true)).toBe("");
  });

  it("returns canvas geometry with groups first and edge anchors", () => {
    const preview = canvasPreview(
      JSON.stringify({
        nodes: [
          { id: "a", type: "text", text: "# Title\nbody", x: 0, y: 0, width: 100, height: 50 },
          { id: "b", type: "file", file: "dir/note.md", x: 200, y: 0, width: 100, height: 50, color: "4" },
          { id: "g", type: "group", label: "Group", x: -20, y: -20, width: 340, height: 100 },
          { id: "z", type: "text", text: "zero", x: 0, y: 0, width: 0, height: 0 },
        ],
        edges: [
          { id: "e1", fromNode: "a", toNode: "b" },
          { id: "e2", fromNode: "a", fromSide: "bottom", toNode: "b", toSide: "top" },
          { id: "e3", fromNode: "a", toNode: "missing" },
        ],
      }),
    );
    expect(preview?.kind).toBe("canvas");
    if (preview?.kind !== "canvas") return;
    expect(preview.nodes.map((node) => node.type)).toEqual(["group", "text", "file"]);
    expect(preview.nodes[1]?.label).toBe("Title body");
    expect(preview.nodes[2]?.label).toBe("note.md");
    expect(preview.edges).toHaveLength(2);
    expect(preview.edges[0]).toMatchObject({ x1: 100, y1: 25, side1: "right", x2: 200, y2: 25, side2: "left" });
    expect(preview.edges[1]).toMatchObject({ x1: 50, y1: 50, side1: "bottom", x2: 250, y2: 0, side2: "top" });
    expect(preview.bounds).toEqual({ x: -20, y: -20, w: 340, h: 100 });
    expect(canvasPreview("{not json")).toBeNull();
    expect(canvasPreview(JSON.stringify({ nodes: [] }))).toEqual({ kind: "empty" });
  });
});

describe("html titles", () => {
  it("decodes numeric entities", () => {
    expect(htmlMeta("<title>Cao&#x27;s &#8212; picks</title>", "x.html").title).toBe("Cao's — picks");
  });
});
