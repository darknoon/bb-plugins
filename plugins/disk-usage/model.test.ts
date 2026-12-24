import { execFileSync } from "node:child_process";
import { mkdtempSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { annotate, cacheFile, checkRemovable, dfUsed, expectScan, fmtBytes, outline } from "./model";

describe("checkRemovable", () => {
  const root = "/Users/a",
    home = "/Users/a";
  it("allows normal paths inside the scan", () => expect(checkRemovable("/Users/a/Library/Caches/x", root, home)).toBeNull());
  it.each([
    ["/Users/a", "root"],
    ["/Users/a/../b", "normalized"],
    ["relative/x", "absolute"],
    ["/etc/x", "outside"],
    ["/Users/a/x/", "trailing slash"],
    ["/Users/a/x\0rest", "NUL marker of a synthetic node"],
  ])("refuses %s (%s)", (p) => expect(checkRemovable(p, root, home)).not.toBeNull());
  it("refuses a folder containing home", () => expect(checkRemovable("/Users", "/", "/Users/a")).not.toBeNull());
});

describe("cacheFile", () => {
  it("escapes like the Rust CLI", () =>
    expect(cacheFile("/a/b%c", "/h", { DISKSCAN_CACHE: "/c" })).toBe("/c/%2Fa%2Fb%25c.json"));
  it("uses ~/Library/Caches on macOS and XDG elsewhere", () => {
    expect(cacheFile("/x", "/h", {}, "darwin")).toBe("/h/Library/Caches/diskscan/%2Fx.json");
    expect(cacheFile("/x", "/h", {}, "linux")).toBe("/h/.cache/diskscan/%2Fx.json");
  });
  const bin = path.join(import.meta.dirname, "bin/diskscan");
  it.skipIf(!existsSync(bin))("finds the file the Rust CLI writes", () => {
    const cache = mkdtempSync(path.join(os.tmpdir(), "dscache-"));
    const target = mkdtempSync(path.join(os.tmpdir(), "dstarget-"));
    execFileSync(bin, ["refresh", target], { env: { ...process.env, DISKSCAN_CACHE: cache }, stdio: "ignore" });
    const real = execFileSync("realpath", [target]).toString().trim();
    expect(existsSync(cacheFile(real, os.homedir(), { DISKSCAN_CACHE: cache }))).toBe(true);
  });
});

it("formats sizes and outlines", () => {
  expect(fmtBytes(999)).toBe("999 B");
  expect(fmtBytes(1_234_000_000)).toBe("1.2 GB");
  expect(outline({ name: "r", path: "/r", size: 2000, files: 1, kind: "dir", children: [{ name: "Messages", path: "/r/Messages", size: 0, files: 0, kind: "skipped", reason: "Privacy" }] })).toContain("[skipped: Privacy]");
});

it("annotate copies host titles onto matching folders only", () => {
  const v = annotate(
    { name: "s", path: "/s", size: 3, files: 1, kind: "dir", children: [
      { name: "thr_a", path: "/s/thr_a", size: 2, files: 1, kind: "dir" },
      { name: "2 small", path: "/s/thr_b", size: 1, files: 1, kind: "small" },
    ] },
    new Map([["/s/thr_a", { title: "Fix login", threadId: "thr_a" }], ["/s/thr_b", { title: "nope" }]]),
  );
  expect(v.title).toBeUndefined();
  expect(v.children![0].title).toBe("Fix login");
  expect(v.children![0].threadId).toBe("thr_a");
  expect(v.children![1].title).toBeUndefined();
});

describe("expectScan", () => {
  const GB = 1e9;
  it("uses the disk's used space, not a stale or partial old scan", () =>
    expect(expectScan(227 * GB, { bytes: 40e6, files: 12, ms: 50 })).toEqual({ source: "disk", bytes: 227 * GB, files: null, ms: null }));
  it("measures a disk that was never scanned", () => expect(expectScan(227 * GB, null)?.bytes).toBe(227 * GB));
  it("borrows a recent scan's pace, scaled to today's size", () =>
    expect(expectScan(220 * GB, { bytes: 200 * GB, files: 1000, ms: 20_000 })).toEqual({ source: "disk", bytes: 220 * GB, files: 1100, ms: 22_000 }));
  it("falls back to the last scan for a plain folder", () => {
    expect(expectScan(null, { bytes: 5, files: 1, ms: 2 })?.source).toBe("history");
    expect(expectScan(null, undefined)).toBeNull();
  });
  it("reads df output with spaces in the mount path", () =>
    expect(
      dfUsed("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk7s1 1953309744 221783700 1731233236 12% /Volumes/Work Storage\n"),
    ).toBe(221783700 * 1024));
});
