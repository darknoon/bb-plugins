// What the server asks of the Disk Usage host entry on another machine.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { machineStateSchema } from "./engine";

const ok = z.object({ ok: z.boolean() });
export const hostContract = defineRpcContract({
  /** Who this machine is, and which scanner build it holds. */
  ident: {
    input: z.null(),
    output: z.object({ token: z.string().nullable(), platform: z.string(), arch: z.string(), binSha: z.string().nullable() }),
  },
  /** Receive the scanner binary in base64 chunks; `done` checks the sha and installs it. */
  install: { input: z.object({ sha: z.string(), offset: z.number(), data: z.string(), done: z.boolean() }), output: ok },
  state: { input: z.null(), output: machineStateSchema },
  scan: { input: z.object({ root: z.string(), by: z.string().optional() }), output: z.object({ root: z.string() }) },
  open: { input: z.object({ root: z.string() }), output: ok },
  cancel: { input: z.null(), output: ok },
  allow: { input: z.object({ path: z.string() }), output: ok },
  forget: { input: z.object({ path: z.string() }), output: ok },
  view: { input: z.object({ path: z.string(), depth: z.number(), minFrac: z.number() }), output: z.any() },
  top: { input: z.object({ path: z.string(), limit: z.number() }), output: z.object({ files: z.array(z.object({ path: z.string(), size: z.number() })) }) },
  measure: { input: z.object({ path: z.string() }), output: z.number() },
  exists: { input: z.object({ paths: z.array(z.string()) }), output: z.array(z.boolean()) },
  remove: { input: z.object({ path: z.string(), mode: z.enum(["trash", "delete"]) }), output: z.number() },
});
export const hostSignals = {
  /** The machine's state changed; `scanned` names a root whose scan just finished. */
  changed: { payload: z.object({ scanned: z.string().nullable() }) },
};
