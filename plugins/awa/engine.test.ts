import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createEngine, type Deps } from "./engine.ts";
import type { Run } from "./lifecycle.ts";

function setup(gh: (args: string[]) => string, getThread: () => unknown) {
  const path = mkdtempSync(join(tmpdir(), "awa-"));
  mkdirSync(join(path, ".bb"));
  writeFileSync(join(path, ".bb/lifecycle.json"), readFileSync(new URL("./lifecycle.example.json", import.meta.url)));
  const store = new Map<string, unknown>();
  const notices: string[] = [];
  const warnings: string[] = [];
  const bb = {
    storage: { kv: { get: async (k: string) => store.get(k), set: async (k: string, v: unknown) => void store.set(k, v), delete: async (k: string) => void store.delete(k), list: async () => [...store.keys()] } },
    realtime: { publish: () => undefined },
    log: { info: () => undefined, warn: (m: string) => warnings.push(m), error: (m: string) => warnings.push(m) },
    sdk: { threads: { get: async () => getThread() }, plugins: { callRpc: async ({ input }: { input: { title: string } }) => void notices.push(input.title) } },
  };
  const engine = createEngine({ bb, gh: async (args: string[]) => gh(args), checkout: async () => ({ projectId: "P", path, hostId: "H" }) } as unknown as Deps);
  const add = (number: number, stage: string, pr: number | null) => {
    const at = "2026-11-14T05:00:00Z";
    const run: Run = { ref: `example/repo#${number}`, repo: "example/repo", number, title: "t", projectId: null, itemId: null, stage, stoppedAt: null, round: 0, pr, implementer: "thr_1", reviewer: null, stageStartedAt: at, history: [{ stage, at, note: "" }] };
    store.set(`run:${run.ref}`, run);
  };
  return { engine, add, notices, warnings };
}

const OPEN = JSON.stringify({ state: "OPEN", stateReason: "", closedAt: null });
const MERGED = JSON.stringify({ state: "MERGED", isDraft: false, mergedAt: "2026-11-15T00:00:00Z", closedAt: "2026-11-15T00:00:00Z", url: "u", statusCheckRollup: [], commits: [] });

test("one run that cannot be read does not stop the others, and a second check sends nothing more", async () => {
  const { engine, add, notices, warnings } = setup(
    (args) => {
      if (args[2] === "1") throw new Error("GitHub is down");
      return args[0] === "pr" ? MERGED : OPEN;
    },
    () => ({ status: "active", latestAttentionAt: 0, updatedAt: 0, deletedAt: null }),
  );
  add(1, "address", 40);
  add(2, "address", 41);
  await engine.sweep();
  assert.equal((await engine.load("example/repo#1"))!.stage, "address");
  assert.equal((await engine.load("example/repo#2"))!.stage, "merged");
  assert.match(warnings[0], /repo#1: GitHub is down/);
  await engine.sweep();
  assert.deepEqual(notices, ["example/repo#2 is finished"]);
});

test("only a missing thread counts as missing; any other failure to read it changes nothing", async () => {
  let message = "HTTP 503: Host not found";
  const { engine, add } = setup(
    (args) => (args[0] === "api" ? '["example/repo",228,"2026-11-20T00:00:00Z"]\n["other/repo",7,"2026-11-21T00:00:00Z"]' : OPEN),
    () => {
      throw new Error(message);
    },
  );
  add(3, "build", null);
  await engine.sweep();
  assert.equal((await engine.load("example/repo#3"))!.stage, "build");
  message = "HTTP 404: Thread not found";
  await engine.sweep();
  const run = (await engine.load("example/repo#3"))!;
  assert.equal(run.stage, "needs-you");
  assert.match(run.history.at(-1)!.note, /no agent thread.*#228, other\/repo#7/);
});
