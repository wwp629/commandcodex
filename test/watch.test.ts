import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runHistory, runTakeover, runWatch } from "../src/cli/watch.js";
import { loadConfig } from "../src/config.js";
import { RunStore } from "../src/store/run-store.js";
import type { JobMeta } from "../src/types.js";
import { BindingStore } from "../src/store/binding-store.js";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";

for (const configured of [true, false]) {
  test(`watch uses the recorded worker for messages and ${configured ? "configured" : "unavailable"} takeover commands`, async (t) => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-watch-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const config = {
      ...loadConfig({}), runsDir: dir, workersFile: undefined,
      workersJson: configured ? JSON.stringify([{
        name: "custom", command: process.execPath, takeoverTemplate: "custom attach {{session_id}}",
      }]) : undefined,
    };
    const store = new RunStore(dir, config.maxLogBytes);
    const now = new Date().toISOString();
    const meta: JobMeta = {
      job_id: "watch-job", worker: "custom", kind: "send", cwd: dir,
      status: "completed", permission_mode: "inherit", session_id: "custom-session",
      turn_number: 1, read_only: false, created_at: now, updated_at: now,
    };
    store.createRun(meta, "test");
    store.appendEventLine(meta.job_id, JSON.stringify({
      type: "item.completed", item: { type: "agent_message", text: "worker message" },
    }));
    const output: string[] = [];
    t.mock.method(console, "log", (line: string) => { output.push(line); });
    assert.equal(await runWatch(config, meta.job_id, undefined, { once: true }), 0);
    const text = output.join("\n");
    assert.match(text, /\[custom\] worker message/);
    if (configured) assert.match(text, /Takeover command: custom attach custom-session/);
    else assert.doesNotMatch(text, /Takeover command:/);
  });
}

test("watch waits before the first job, follows sends and reviews, survives watcher errors, and detaches", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-continuous-watch-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = { ...loadConfig({ COMMANDCODEX_HOME: dir }), workersFile: undefined };
  const store = new RunStore(config.runsDir);
  const output: string[] = [];
  t.mock.method(console, "log", (line: string) => output.push(line));
  const watcher = new EventEmitter() as fs.FSWatcher;
  let closed = 0;
  watcher.close = () => { closed++; };
  t.mock.method(fs, "watch", () => {
    setImmediate(() => watcher.emit("error", new Error("watch unavailable")));
    return watcher;
  });
  const listeners = process.listenerCount("SIGINT");
  const watched = runWatch(config, undefined, undefined, { conversationId: "pair", pollIntervalMs: 10 });
  t.after(() => { if (process.listenerCount("SIGINT") > listeners) process.emit("SIGINT"); });
  const base: JobMeta = { job_id: "send", cwd: dir, worker: "codex", kind: "send", status: "running",
    permission_mode: "workspace-write", turn_number: 1, conversation_id: "pair", read_only: false,
    current_activity: "running: npm test", last_activity_at: new Date(Date.now() - 35_000).toISOString(),
    created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  await new Promise((resolve) => setTimeout(resolve, 20));
  store.createRun(base, "send");
  store.appendEventLine("send", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "first reply" } }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  store.writeMeta({ ...base, status: "completed" });
  await new Promise((resolve) => setTimeout(resolve, 40));
  store.createRun({ ...base, job_id: "unrelated", conversation_id: "other", status: "completed" }, "ignore");
  store.createRun({ ...base, job_id: "review", kind: "review", status: "completed", permission_mode: "read-only" }, "review");
  store.appendEventLine("review", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "review reply" } }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(process.listenerCount("SIGINT"), listeners + 1);
  process.emit("SIGINT");
  assert.equal(await watched, 0);
  assert.equal(process.listenerCount("SIGINT"), listeners);
  assert.ok(closed > 0);
  const text = output.join("\n");
  assert.match(text, /Waiting for conversation pair/);
  assert.match(text, /Watching job send/);
  assert.match(text, /Watching job review/);
  assert.match(text, /first reply/);
  assert.match(text, /review reply/);
  assert.match(text, /idle 35s/);
  assert.doesNotMatch(text, /possible stall/);
  assert.doesNotMatch(text, /Watching job unrelated/);
  assert.ok(text.indexOf("Watching job send") < text.indexOf("Watching job review"));
});

test("watch --once waits for a terminal job and removes its signal listener", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-once-watch-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ COMMANDCODEX_HOME: dir });
  const store = new RunStore(config.runsDir);
  t.mock.method(console, "log", () => {});
  const listeners = process.listenerCount("SIGINT");
  const watched = runWatch(config, undefined, undefined, { once: true, conversationId: "pair", pollIntervalMs: 10 });
  const now = new Date().toISOString();
  const meta: JobMeta = { job_id: "once", cwd: dir, worker: "codex", kind: "send", status: "running",
    permission_mode: "inherit", conversation_id: "pair", turn_number: 1, read_only: false, created_at: now, updated_at: now };
  store.createRun(meta, "once");
  const timer = setTimeout(() => store.writeMeta({ ...meta, status: "cancelled" }), 30);
  t.after(() => clearTimeout(timer));
  assert.equal(await watched, 0);
  assert.equal(process.listenerCount("SIGINT"), listeners);
});

test("takeover refuses running work, supports binding-only handoff, and history CLI filters", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-handoff-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_CODEX_BIN: "/custom path/codex" });
  const store = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const now = new Date().toISOString();
  bindings.set({ conversation_id: "pair", worker: "codex", session_id: "session", cwd: dir,
    turn_count: 1, last_job_id: "", created_at: now, updated_at: now });
  const output: string[] = [];
  const errors: string[] = [];
  t.mock.method(console, "log", (line: string) => output.push(line));
  t.mock.method(console, "error", (line: string) => errors.push(line));
  assert.equal(runTakeover(config, undefined, "pair"), 0);
  assert.match(output.pop()!, /^cd .* && '\/custom path\/codex' resume session$/);
  const meta: JobMeta = { job_id: "running", cwd: dir, worker: "codex", kind: "send", status: "running",
    permission_mode: "workspace-write", session_id: "session", conversation_id: "pair", turn_number: 1,
    read_only: false, created_at: now, updated_at: now };
  store.createRun(meta, "run");
  assert.equal(runTakeover(config, undefined, "pair"), 1);
  assert.deepEqual(output, []);
  assert.match(errors.join("\n"), /still running.*worker_wait/);
  store.writeMeta({ ...meta, status: "completed" });
  store.createRun({ ...meta, job_id: "other", conversation_id: "other", status: "completed" }, "other");
  assert.equal(runHistory(config, { conversationId: "pair", json: true, limit: 1 }), 0);
  assert.deepEqual(JSON.parse(output.pop()!).jobs.map((job: JobMeta) => job.job_id), ["running"]);
  const env = { ...process.env, COMMANDCODEX_HOME: dir, COMMANDCODEX_RUNS_DIR: config.runsDir,
    COMMANDCODEX_BINDINGS_FILE: config.bindingsFile, COMMANDCODEX_CODEX_BIN: config.codexBin };
  const history = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../..", "dist/index.js"), "history", "--conversation", "pair", "--limit", "1", "--json"], { encoding: "utf8", env, timeout: 5000 });
  assert.equal(history.status, 0, history.stderr);
  assert.equal(JSON.parse(history.stdout).jobs[0].job_id, "running");
  const once = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../..", "dist/index.js"), "watch", "running", "--once"], { encoding: "utf8", env, timeout: 5000 });
  assert.equal(once.status, 0, once.stderr);
  const takeover = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../..", "dist/index.js"), "takeover", "--conversation", "pair"], { encoding: "utf8", env, timeout: 5000 });
  assert.equal(takeover.status, 0, takeover.stderr);
  assert.match(takeover.stdout, /'\/custom path\/codex' resume session/);
});
