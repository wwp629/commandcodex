import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { formatUsage, runDiff, runGc, runHistory, runSessions, runWatch } from "../src/cli/watch.js";
import { loadConfig } from "../src/config.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore, aggregateConversationUsage } from "../src/store/run-store.js";
import type { JobMeta } from "../src/types.js";

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v05-cli-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ COMMANDCODEX_HOME: dir });
  const store = new RunStore(config.runsDir);
  const now = new Date().toISOString();
  const meta: JobMeta = { job_id: "first", worker: "codex", kind: "send", status: "completed", cwd: dir,
    session_id: "one", conversation_id: "pair", turn_number: 1, read_only: false, reasoning_effort: "high",
    permission_mode: "workspace-write", created_at: now, updated_at: now,
    usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 }, has_turn_diff: true };
  store.createRun(meta, "first");
  store.createRun({ ...meta, job_id: "second", turn_number: 2, kind: "review", permission_mode: "read-only",
    usage: { input_tokens: 900, cached_input_tokens: 90, output_tokens: 20 } }, "second");
  store.createRun({ ...meta, job_id: "other", session_id: "another", conversation_id: "other-pair",
    usage: { input_tokens: 1_000_000 } }, "other");
  new BindingStore(config.bindingsFile).set({ conversation_id: "pair", worker: "codex", session_id: "one", cwd: dir,
    turn_count: 1, last_job_id: "first", latest_job_id: "second", created_at: now, updated_at: now });
  const patch = "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-before\n+after\n";
  store.writeTurnPatch("first", patch);
  fs.writeFileSync(path.join(dir, "app.ts"), "future unrelated state\n");
  return { dir, config, store, patch };
}

test("watch HUD, sessions, history and diff expose bounded, immutable conversation evidence", async (t) => {
  const { config, patch } = fixture(t);
  const output: string[] = [];
  const logged = t.mock.method(console, "log", (line: string) => { output.push(line); });
  assert.equal(await runWatch(config, "first", undefined, { once: true }), 0);
  runSessions(config);
  runHistory(config, { conversationId: "pair" });
  const text = output.join("\n");
  assert.match(text, /\[hud\] session=one turn=1 permission=workspace-write effort=high/);
  assert.match(text, /tokens=1030 .*cache=13\.0%/);
  assert.match(text, /conv:pair.*tokens=1030/);
  assert.ok(!formatUsage(aggregateConversationUsage([])).includes("NaN"));
  assert.equal(runDiff(config, "second"), 0);
  assert.match(output.at(-1)!, /No persisted turn diff/);
  logged.mock.restore();
  let written = "";
  const stdout = t.mock.method(process.stdout, "write", (chunk: unknown) => { written += String(chunk); return true; });
  assert.equal(runDiff(config, "first"), 0);
  stdout.mock.restore();
  assert.equal(written, patch);
});

test("CLI diff and JSON history commands expose persisted patches and full-conversation usage totals", async (t) => {
  const { config, dir, patch } = fixture(t);
  const exec = promisify(execFile);
  const env = { ...process.env, COMMANDCODEX_HOME: dir, COMMANDCODEX_RUNS_DIR: config.runsDir,
    COMMANDCODEX_BINDINGS_FILE: config.bindingsFile, COMMANDCODEX_WORKERS_FILE: path.join(dir, "absent.json"), COMMANDCODEX_WORKERS_JSON: "" };
  const diff = await exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "dist/index.js"), "diff", "first"], { env });
  assert.equal(diff.stdout, patch);
  const absent = await exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "dist/index.js"), "diff", "second"], { env });
  assert.match(absent.stdout, /No persisted turn diff/);
  const history = await exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "dist/index.js"), "history", "--conversation", "pair", "--limit", "1", "--json"], { env });
  const json = JSON.parse(history.stdout);
  assert.equal(json.jobs.length, 1);
  assert.equal(json.usage_totals.total_input_tokens, 1000);
  assert.equal(json.usage_totals.cache_hit_rate, 0.13);
});

test("commandcodex gc removes old runs while protecting active and bound jobs", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-gc-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ COMMANDCODEX_HOME: dir });
  const store = new RunStore(config.runsDir);
  const mkMeta = (job_id: string, created_at: string, status: JobMeta["status"] = "completed"): JobMeta => ({
    job_id, worker: "codex", kind: "send", status, cwd: dir, session_id: "s1", conversation_id: "pair",
    turn_number: 1, read_only: false, permission_mode: "workspace-write", created_at, updated_at: created_at,
  });
  store.createRun(mkMeta("oldest", "2026-11-01T00:00:00.000Z"), "oldest");
  store.createRun(mkMeta("older-bound", "2026-11-02T00:00:00.000Z"), "older-bound");
  store.createRun(mkMeta("active-run", "2026-11-03T00:00:00.000Z", "running"), "active");
  store.createRun(mkMeta("newest", "2026-11-04T00:00:00.000Z"), "newest");
  new BindingStore(config.bindingsFile).set({
    conversation_id: "pair", worker: "codex", session_id: "s1", cwd: dir,
    turn_count: 2, last_job_id: "older-bound", latest_job_id: "newest",
    created_at: "2026-11-02T00:00:00.000Z", updated_at: "2026-11-04T00:00:00.000Z",
  });

  const dryLines: string[] = [];
  const logMock = t.mock.method(console, "log", (line: string) => { dryLines.push(line); });
  assert.equal(runGc(config, { keep: 0, dryRun: true }), 0);
  assert.match(dryLines[0] ?? "", /Would remove 1 old run\(s\).*kept 0, protected 3/);
  assert.equal(fs.existsSync(store.runDir("oldest")), true);
  logMock.mock.restore();

  const exec = promisify(execFile);
  const env = {
    ...process.env,
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_RUNS_DIR: config.runsDir,
    COMMANDCODEX_BINDINGS_FILE: config.bindingsFile,
    COMMANDCODEX_WORKERS_FILE: path.join(dir, "absent.json"),
    COMMANDCODEX_WORKERS_JSON: "",
  };
  const res = await exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "dist/index.js"), "gc", "--keep", "0"], { env });
  assert.match(res.stdout, /Removed 1 old run\(s\)/);
  assert.equal(fs.existsSync(store.runDir("oldest")), false);
  assert.equal(fs.existsSync(store.runDir("older-bound")), true);
  assert.equal(fs.existsSync(store.runDir("active-run")), true);
  assert.equal(fs.existsSync(store.runDir("newest")), true);
});
