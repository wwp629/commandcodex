import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { loadConfig } from "../src/config.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JobManager } from "../src/jobs/manager.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, JobMeta, WorkerDriver, WorkerRunRequest } from "../src/types.js";

function setup(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v04-manager-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_MAX_LOG_BYTES: "4096", COMMANDCODEX_DEFAULT_WAIT_SECONDS: "2" });
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  let callbacks!: DriverCallbacks;
  let hold = false;
  const requests: WorkerRunRequest[] = [];
  let edit: (() => void) | undefined;
  const driver: WorkerDriver = {
    name: "codex", capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start: (req, cb) => {
      requests.push(req);
      callbacks = cb;
      cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: req.sessionId ?? crypto.randomUUID() }));
      if (!hold) queueMicrotask(() => { edit?.(); cb.onExit({ exitCode: 0, signal: null }); });
      return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
    },
  };
  registry.register(driver);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => { await manager.shutdown(100); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, cwd, config, store, bindings, registry, manager, requests,
    hold: () => { hold = true; }, edit: (fn: () => void) => { edit = fn; },
    callbacks: () => callbacks, finish: () => callbacks.onExit({ exitCode: 0, signal: null }) };
}

test("simultaneous resumed sends and symlink aliases cannot pass the reservation", async (t) => {
  const f = setup(t);
  await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "first" });
  f.hold();
  const pending = f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "second", waitSeconds: 0 });
  await assert.rejects(f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "racing" }), /active turn/);
  const alias = path.join(f.dir, "alias");
  fs.symlinkSync(f.cwd, alias, "dir");
  await assert.rejects(f.manager.review({ cwd: alias, conversationId: "different" }), /active turn/);
  const running = await pending;
  assert.equal(f.requests.length, 2);
  assert.equal(running.resumed_session, true);
  f.finish();
  await f.manager.wait(running.job_id, 2);
});

test("separate managers cannot launch competing turns in the same canonical workspace", async (t) => {
  const f = setup(t);
  const other = new JobManager(f.config, f.store, f.bindings, f.registry);
  f.hold();
  const pending = f.manager.send({ cwd: f.cwd, conversationId: "one", message: "hold", waitSeconds: 0 });
  await assert.rejects(other.send({ cwd: f.cwd, conversationId: "two", message: "race" }), /busy|active turn/);
  const running = await pending;
  f.finish();
  await f.manager.wait(running.job_id, 2);
});

test("unknown conversation controls never fall back to another active pair, and status filters before limiting", async (t) => {
  const f = setup(t);
  f.hold();
  const running = await f.manager.send({ cwd: f.cwd, conversationId: "known", message: "hold", waitSeconds: 0 });
  await assert.rejects(f.manager.wait(undefined, 0, "unknown"), /No job found/);
  await assert.rejects(f.manager.cancel(undefined, "unknown"), /No job found/);
  const unknown = f.manager.status(undefined, 1, "unknown");
  assert.ok("jobs" in unknown);
  assert.deepEqual(unknown.jobs, []);
  assert.equal(unknown.active_job_id, null);
  assert.equal((f.manager.status(running.job_id) as JobBrief).status, "running");
  f.finish();
  await f.manager.wait(running.job_id, 2);
});

test("startup reconciliation retains alive workers and fails dead orphan runs", async (t) => {
  const f = setup(t);
  const now = new Date().toISOString();
  const base: JobMeta = { job_id: "alive", worker: "codex", kind: "send", cwd: f.cwd,
    status: "running", permission_mode: "workspace-write", turn_number: 1, read_only: false,
    conversation_id: "alive-pair", pid: process.pid, created_at: now, updated_at: now };
  f.store.createRun(base, "alive");
  f.store.createRun({ ...base, job_id: "dead", pid: 2147483647, conversation_id: "dead-pair", cwd: f.dir }, "dead");
  const restarted = new JobManager(f.config, f.store, f.bindings, f.registry);
  assert.equal((restarted.status("alive") as JobBrief).status, "running");
  assert.equal((restarted.status("dead") as JobBrief).status, "failed");
  assert.match((restarted.status("dead") as JobBrief).error ?? "", /no longer alive/);
  await assert.rejects(restarted.send({ cwd: f.cwd, conversationId: "new-pair", message: "conflict" }), /active turn/);
});

test("completed and cold reviews advance latest_job_id without advancing send counters", async (t) => {
  const f = setup(t);
  const send = await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "send", permissionMode: "workspace-write" });
  const review = await f.manager.review({ cwd: f.cwd, conversationId: "pair" });
  assert.equal((await f.manager.wait(undefined, 0, "pair")).job_id, review.job_id);
  assert.equal(f.bindings.get("pair")?.last_job_id, send.job_id);
  assert.equal(f.bindings.get("pair")?.latest_job_id, review.job_id);
  assert.equal(f.bindings.get("pair")?.turn_count, 1);
  const cold = await f.manager.review({ cwd: f.cwd, conversationId: "pair", freshSession: true });
  assert.equal(f.bindings.get("pair")?.session_id, send.session_id);
  assert.equal((await f.manager.wait(undefined, 0, "pair")).job_id, cold.job_id);
  const session = f.manager.session({ action: "get", conversationId: "pair" });
  assert.equal(session.permission_mode, "read-only");
  assert.equal(session.binding_origin, "conversation");
  const history = f.manager.session({ action: "history", conversationId: "pair", limit: 2, offset: 1 });
  assert.equal(history.total, 3);
  assert.deepEqual((history.jobs as JobBrief[]).map((job) => job.job_id), [review.job_id, send.job_id]);
  f.manager.session({ action: "reset", conversationId: "pair" });
  assert.equal(f.manager.session({ action: "history", conversationId: "pair" }).total, 3);
});

test("manager independently reports this turn's dirty-to-dirty changes", async (t) => {
  const f = setup(t);
  execFileSync("git", ["init", "-q"], { cwd: f.cwd });
  fs.writeFileSync(path.join(f.cwd, "dirty.ts"), "original\n");
  fs.writeFileSync(path.join(f.cwd, "untouched.ts"), "original\n");
  execFileSync("git", ["add", "."], { cwd: f.cwd });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "init"], { cwd: f.cwd });
  fs.writeFileSync(path.join(f.cwd, "dirty.ts"), "before\n");
  fs.writeFileSync(path.join(f.cwd, "untouched.ts"), "preexisting\n");
  f.edit(() => fs.writeFileSync(path.join(f.cwd, "dirty.ts"), "after\n"));
  const result = await f.manager.send({ cwd: f.cwd, message: "edit" });
  assert.deepEqual(result.git_evidence?.turn_changed_files, ["dirty.ts"]);
  assert.deepEqual(result.git_evidence?.changed_files, ["dirty.ts", "untouched.ts"]);
  assert.equal(result.binding_origin, "cwd");
});

test("activity and idle time update after log and command caps, with throttled disk persistence", async (t) => {
  const f = setup(t);
  f.hold();
  const running = await f.manager.send({ cwd: f.cwd, message: "hold", waitSeconds: 0 });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (let i = 0; i < 80; i++) f.callbacks().onStdoutLine(JSON.stringify({
    type: "item.completed", item: { type: "command_execution", command: `command ${i}`, exit_code: 0 },
  }));
  assert.equal(f.store.getMeta(running.job_id)?.logs_truncated, true);
  now += 1000;
  f.callbacks().onStdoutLine(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "npm test" } }));
  await new Promise((resolve) => setTimeout(resolve, 550));
  const activityAt = new Date(now).toISOString();
  assert.equal(f.store.getMeta(running.job_id)?.last_activity_at, activityAt);
  assert.match(f.store.getMeta(running.job_id)?.current_activity ?? "", /running: npm test/);
  now += 5000;
  const idle = await f.manager.wait(running.job_id, 0);
  assert.equal(idle.idle_seconds, 5);
  assert.equal(idle.last_activity_at, activityAt);
  f.callbacks().onStderrChunk("still working");
  assert.equal((f.manager.status(running.job_id) as JobBrief).idle_seconds, 0);
  assert.equal(f.store.getMeta(running.job_id)?.last_activity_at, new Date(now).toISOString());
  f.finish();
  const completed = await f.manager.wait(running.job_id, 2);
  assert.equal(completed.idle_seconds, undefined);
});

test("manual bind enforces reverse uniqueness and failed new_session launch preserves the previous binding", async (t) => {
  const f = setup(t);
  const original = await f.manager.send({ cwd: f.cwd, conversationId: "one", message: "first" });
  assert.throws(() => f.manager.session({ action: "bind", conversationId: "two", cwd: f.cwd, sessionId: original.session_id }), /already bound/);
  f.registry.register({ ...f.registry.get("codex"), name: "codex", start: () => { throw new Error("spawn failed"); } });
  await assert.rejects(f.manager.send({ cwd: f.cwd, conversationId: "one", message: "fresh", newSession: true }), /spawn failed/);
  assert.equal(f.bindings.get("one")?.session_id, original.session_id);
});
