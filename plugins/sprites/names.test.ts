import { describe, expect, it } from "vitest";
import { execQuery, isSpriteName } from "./sprites-client.js";
import { tailnetHostname } from "./tailnet.js";
import { createHash } from "node:crypto";

describe("Sprite names", () => {
  it("accepts lowercase names with dashes and rejects others", () => {
    expect(isSpriteName("bb-0123abcd")).toBe(true);
    expect(isSpriteName("Shared-Box")).toBe(false);
    expect(isSpriteName("-x")).toBe(false);
    expect(isSpriteName("a".repeat(64))).toBe(false);
  });

  it("derives a stable valid name from the create key", () => {
    const name = `bb-${createHash("sha256").update("key-1").digest("hex").slice(0, 12)}`;
    expect(isSpriteName(name)).toBe(true);
  });

  it("keeps tailnet hostnames within 63 characters", () => {
    expect(tailnetHostname("bb-abc")).toBe("sprite-bb-abc");
    expect(tailnetHostname("a".repeat(63)).length).toBeLessThanOrEqual(63);
  });
});

describe("exec query", () => {
  it("passes argv as repeated cmd params with path and stdin", () => {
    const params = new URLSearchParams(execQuery(["sh", "-c", "echo a && b"], true));
    expect(params.getAll("cmd")).toEqual(["sh", "-c", "echo a && b"]);
    expect(params.get("path")).toBe("sh");
    expect(params.get("stdin")).toBe("true");
  });

  it("rejects an empty command", () => {
    expect(() => execQuery([], false)).toThrow();
  });
});
