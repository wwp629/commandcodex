import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { loadConfig } from "../src/config.js";
import { CodexExecDriver } from "../src/drivers/codex.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { LINE_TRUNCATED_SUFFIX } from "../src/drivers/process-group.js";
import { JobManager, type SendInput } from "../src/jobs/manager.js";
import { readTerminalWaitBrief, WaitBridge } from "../src/jobs/wait-bridge.js";
import { BindingStore } from "../src/store/binding-store.js";
import { historyRow, RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, DriverExitResult, JobBrief, JobMeta, TokenUsage, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const exec = promisify(execFile);
const tokens = (input_tokens: number, cached_input_tokens: number, output_tokens: number): TokenUsage =>
  ({ input_tokens, cached_input_tokens, output_tokens });
const successfulExit = { exitCode: 0, signal: null };
const usageFields = ["turn_usage_unavailable_reason", "usage_delta_since_last_recorded", "usage_delta_since_job_id"];

function fixture(t: TestContext, options: { detached?: boolean; maxLogBytes?: number } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-wave3-")));
  const cwd = path.join(dir, "workspace");
  const waitDir = path.join(dir, "wait");
  fs.mkdirSync(cwd);
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_WAIT_DIR: waitDir, COMMANDCODEX_MAX_BRIEF_CHARS: "500" });
  const store = new RunStore(config.runsDir, options.maxLogBytes ?? config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const requests: WorkerRunRequest[] = [];
  const callbacks = new Map<string, DriverCallbacks>();
  const driver: WorkerDriver = {
    name: "codex",
    capabilities: { resume: true, readOnly: true, usageMode: "cumulative" },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(req, cb) {
      requests.push(req);
      callbacks.set(req.jobId, cb);
      return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
    },
  };
  registry.register(driver);
  const runner = { detachedRunnerEntry: path.resolve(import.meta.dirname, "../..", "dist/index.js") };
  const manager = new JobManager(config, store, bindings, registry, options.detached ? runner : {});
  t.after(async () => {
    await manager.shutdown(100);
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const send = (input: Partial<SendInput> = {}) =>
    manager.send({ cwd, conversationId: "pair", message: "work", waitSeconds: 0, ...input });
  const emit = (job: JobBrief, event: unknown) => callbacks.get(job.job_id)!.onStdoutLine(JSON.stringify(event));
  const finish = (job: JobBrief, exit: DriverExitResult = successfulExit) => {
    callbacks.get(job.job_id)!.onExit(exit);
    return manager.wait(job.job_id, 5);
  };
  const recordPath = (jobId: string) => path.join(waitDir, "jobs", jobId + ".json");
  const readRecord = (jobId: string) => JSON.parse(fs.readFileSync(recordPath(jobId), "utf8"));
  const createMeta = (job_id: string, overrides: Partial<JobMeta> = {}) => {
    const now = new Date().toISOString();
    const meta: JobMeta = { job_id, cwd, worker: "codex", kind: "send", status: "running", conversation_id: "pair",
      turn_number: 1, permission_mode: "inherit", read_only: false, created_at: now, updated_at: now, ...overrides };
    store.createRun(meta, "");
    return meta;
  };
  return { dir, cwd, waitDir, config, store, bindings, registry, driver, manager, runner, requests,
    callbacks, send, emit, finish, recordPath, readRecord, createMeta };
}

const thread = (thread_id: string) => ({ type: "thread.started", thread_id });
const used = (usage: TokenUsage) => ({ type: "turn.completed", usage });
const reply = (text: string) => ({ type: "item.completed", item: { type: "agent_message", text } });
const command = (type: string, id: string, command?: string) => ({
  type: `item.${type}`, item: { id, type: "command_execution", command, ...(type === "completed" ? { exit_code: 0 } : {}) },
});

async function until(check: () => boolean, ms = 4000) {
  const deadline = performance.now() + ms;
  while (!check() && performance.now() < deadline) await delay(15);
  assert.ok(check());
}

test("only capable read-only jobs avoid stash and unchanged diff work, with pinned review and external edits", async (t) => {
  const f = fixture(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.cwd, timeout: 5000, encoding: "utf8" }).trim();
  git("init", "-q");
  for (const name of ["dirty", "external"]) fs.writeFileSync(path.join(f.cwd, name), "base\n");
  git("add", "-A");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "base");
  const head = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(f.cwd, "dirty"), "preexisting\n");
  const trace = path.join(f.dir, "git-trace");
  const old = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  t.after(() => { if (old === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = old; });
  const commands = () => fs.readFileSync(trace, "utf8");
  const readOnly = await f.send({ permissionMode: "read-only" });
  const unchanged = await f.finish(readOnly);
  assert.deepEqual(unchanged.git_evidence?.turn_changed_files, []);
  assert.equal(unchanged.has_turn_diff, undefined);
  assert.doesNotMatch(commands(), /stash create|diff --stat|diff --binary/);
  const review = await f.manager.review({ conversationId: "pair", cwd: f.cwd, baseRef: "HEAD", waitSeconds: 0 });
  fs.writeFileSync(path.join(f.cwd, "external"), "new\n");
  const changed = await f.finish(review);
  assert.equal(changed.review_scope?.head_sha, head);
  assert.equal(changed.review_scope?.base_sha, head);
  assert.deepEqual(changed.review_scope?.scope_files, ["dirty"]);
  assert.deepEqual(changed.git_evidence?.turn_changed_files, ["external"]);
  assert.doesNotMatch(commands(), /stash create/);
  const write = await f.send({ permissionMode: "workspace-write", allowedPaths: [] });
  fs.writeFileSync(path.join(f.cwd, "external"), "later\n");
  const complete = await f.finish(write);
  assert.match(complete.git_evidence?.turn_diff_stat ?? "", /external/);
  assert.equal(complete.has_turn_diff, true);
  const count = () => commands().match(/git stash create/g)?.length ?? 0;
  assert.equal(count(), 2);
  f.registry.register({ ...f.driver, capabilities: undefined });
  await f.finish(await f.send({ permissionMode: "read-only" }));
  assert.equal(count(), 4);
});

test("active index follows sends, independent reviews, failure and orphan recovery", async (t) => {
  const f = fixture(t);
  const index = () => f.bindings.get("pair")?.active_job_id;
  const first = await f.send();
  f.emit(first, thread("main"));
  assert.equal(index(), first.job_id);
  await f.finish(first);
  assert.equal(index(), null);
  const next = await f.send();
  assert.equal(index(), next.job_id);
  await f.manager.cancel(next.job_id);
  assert.equal(index(), null);
  const review = await f.manager.review({ cwd: f.cwd, conversationId: "pair", freshSession: true, waitSeconds: 0 });
  assert.equal(index(), review.job_id);
  await f.finish(review);
  assert.equal(index(), null);
  assert.equal(f.bindings.get("pair")?.session_id, "main");
  f.registry.register({ ...f.driver, validateRequest() { throw new Error("invalid launch"); } });
  await assert.rejects(f.send(), /invalid launch/);
  assert.equal(index(), null);
  f.createMeta("dead-job", { owner_pid: 2147483647, kind: "review" });
  f.bindings.update("pair", binding => ({ ...binding, active_job_id: "dead-job" }));
  assert.equal((f.manager.status("dead-job") as JobBrief).status, "failed");
  assert.equal(index(), null);
});

test("usage diagnostics identify interrupted, unmeasured, changed, and mismatched session baselines", async (t) => {
  const f = fixture(t);
  const first = await f.send();
  f.emit(first, thread("session"));
  f.emit(first, used(tokens(100, 60, 10)));
  assert.deepEqual((await f.finish(first)).turn_usage, tokens(100, 60, 10));

  const interrupted = await f.send();
  await f.manager.cancel(interrupted.job_id);
  const resumed = await f.send();
  f.emit(resumed, used(tokens(180, 120, 22)));
  const assertGap = (data: { turn_usage?: TokenUsage; turn_usage_unavailable_reason?: string;
    usage_delta_since_last_recorded?: TokenUsage; usage_delta_since_job_id?: string }) => {
    assert.equal(data.turn_usage, undefined);
    assert.equal(data.turn_usage_unavailable_reason, "previous_turn_missing_usage");
    assert.deepEqual(data.usage_delta_since_last_recorded, tokens(80, 60, 12));
    assert.equal(data.usage_delta_since_job_id, first.job_id);
  };
  assertGap(f.manager.status(resumed.job_id) as JobBrief);
  assertGap(await f.finish(resumed));
  const meta = f.store.getMeta(resumed.job_id)!;
  assertGap(meta);
  assertGap(historyRow(meta));
  assertGap(f.store.getSummary(resumed.job_id)!);
  assertGap(readTerminalWaitBrief(f.waitDir, resumed.job_id)!);

  const ordinary = await f.send();
  f.emit(ordinary, used(tokens(200, 140, 30)));
  const done = await f.finish(ordinary);
  assert.deepEqual(done.turn_usage, tokens(20, 20, 8));
  const ordinaryMeta = f.store.getMeta(ordinary.job_id)!;
  for (const row of [done, ordinaryMeta, historyRow(ordinaryMeta), f.store.getSummary(ordinary.job_id)!]) {
    for (const key of usageFields) assert.equal(Object.hasOwn(row, key), false);
  }

  const mismatch = await f.send();
  f.emit(mismatch, used(tokens(210, 155, 34)));
  const invalid = await f.finish(mismatch);
  assert.equal(invalid.turn_usage, undefined);
  assert.equal(invalid.turn_usage_unavailable_reason, "usage_baseline_mismatch");
  assert.equal(invalid.usage_delta_since_last_recorded, undefined);

  const changed = await f.send();
  f.emit(changed, thread("different-session"));
  f.emit(changed, used(tokens(300, 180, 50)));
  const moved = await f.finish(changed);
  assert.equal(moved.session_id, "different-session");
  assert.equal(moved.turn_usage_unavailable_reason, "session_changed");
  assert.equal(moved.usage_delta_since_last_recorded, undefined);
  assert.equal(moved.usage_delta_since_job_id, undefined);

  f.manager.session({ action: "bind", cwd: f.cwd, conversationId: "pair", sessionId: "manual" });
  const manual = await f.send();
  f.emit(manual, used(tokens(350, 200, 60)));
  const unmeasured = await f.finish(manual);
  assert.equal(unmeasured.turn_usage_unavailable_reason, "no_usage_baseline");
  assert.equal(unmeasured.usage_delta_since_last_recorded, undefined);
});

test("validation and failed native spawn leave the preceding usage measurement adjacent", async (t) => {
  const f = fixture(t);
  const first = await f.send();
  f.emit(first, thread("session"));
  f.emit(first, used(tokens(100, 50, 10)));
  await f.finish(first);

  f.registry.register({ ...f.driver, validateRequest() { throw new Error("invalid launch"); } });
  await assert.rejects(f.send(), /invalid launch/);
  assert.equal(f.bindings.get("pair")!.last_session_turn_job_id, first.job_id);

  const missingBin = path.join(f.dir, "missing-codex");
  f.registry.register(new CodexExecDriver(missingBin));
  const failed = await f.send({ waitSeconds: 5 });
  assert.equal(failed.status, "failed");
  assert.match(failed.error!, /Failed to spawn codex.*ENOENT/);
  assert.equal(f.bindings.get("pair")!.last_session_turn_job_id, first.job_id);

  const detached = new JobManager({ ...f.config, codexBin: missingBin }, f.store, f.bindings, f.registry, f.runner);
  t.after(() => detached.shutdown(100));
  const failedDetached = await detached.send({ cwd: f.cwd, conversationId: "pair", message: "resume", waitSeconds: 5 });
  assert.equal(failedDetached.status, "failed");
  assert.ok(f.store.getMeta(failedDetached.job_id)!.runner_pid);
  assert.match(failedDetached.error!, /Failed to spawn codex.*ENOENT/);
  assert.equal(f.bindings.get("pair")!.last_session_turn_job_id, first.job_id);

  f.registry.register(f.driver);
  const third = await f.send();
  f.emit(third, used(tokens(120, 60, 15)));
  assert.deepEqual((await f.finish(third)).turn_usage, tokens(20, 10, 5));
});

test("detached runner receives the previous usage measurement and verification commands", {
  skip: process.platform === "win32", timeout: 12000,
}, async (t) => {
  const f = fixture(t);
  const first = await f.send();
  f.emit(first, thread("session"));
  f.emit(first, used(tokens(100, 60, 10)));
  await f.finish(first);
  await f.manager.cancel((await f.send()).job_id);

  const bin = path.join(f.dir, "fake-codex.mjs");
  const gate = path.join(f.dir, "continue");
  fs.writeFileSync(bin, `#!/usr/bin/env node
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
const emit = (data) => console.log(JSON.stringify(data));
emit(${JSON.stringify(thread("session"))});
emit(${JSON.stringify(command("started", "verify", "/bin/bash -lc 'CI=1 timeout 30 npm test'"))});
for (let i = 0; i < 500 && !fs.existsSync(${JSON.stringify(gate)}); i++) await delay(15);
emit(${JSON.stringify(command("completed", "verify"))});
emit(${JSON.stringify(used(tokens(160, 100, 17)))});
`, { mode: 0o700 });
  f.registry.register(new CodexExecDriver(bin));
  const manager = new JobManager({ ...f.config, codexBin: bin }, f.store, f.bindings, f.registry, f.runner);
  const running = await manager.send({ cwd: f.cwd, conversationId: "pair", message: "resume",
    verifyCommands: ["npm run build", "npm test"], waitSeconds: 0 });
  try {
    await until(() => f.readRecord(running.job_id).verify_step === "2/2");
    assert.equal(f.readRecord(running.job_id).phase, "verifying");
    assert.ok(f.store.getMeta(running.job_id)!.runner_pid);
    assert.equal(f.bindings.get("pair")!.last_session_turn_job_id, running.job_id);
  } finally { fs.writeFileSync(gate, ""); }
  const completed = await manager.wait(running.job_id, 5);
  assert.equal(completed.status, "completed");
  assert.equal(completed.turn_usage_unavailable_reason, "previous_turn_missing_usage");
  assert.deepEqual(completed.usage_delta_since_last_recorded, tokens(60, 40, 7));
  assert.equal(completed.usage_delta_since_job_id, first.job_id);
  await manager.shutdown(100);
});

test("verification matches compound and wrapped commands, and bridge activity flushes after quiet switches", async (t) => {
  const f = fixture(t);
  const job = await f.send({ contextPacket: { verify_commands: ["  npm run build && npm test  ", "npm test"] }, timeoutSeconds: 900 });
  const record = () => f.readRecord(job.job_id);
  const emit = (event: unknown) => f.emit(job, event);
  const issued = record();
  assert.equal(issued.timeout_seconds, 900);
  assert.ok(Math.abs(issued.deadline_at - (Date.now() + 900_000)) < 1000);
  emit(command("started", "echo", "echo 'npm run build && npm test'"));
  assert.equal(record().phase, "executing");
  emit(command("started", "search", "rg 'npm test' src/"));
  assert.match(record().current_activity, /echo/);
  await until(() => /running: rg/.test(record().current_activity));
  assert.equal(record().verify_step, undefined);
  emit(command("completed", "echo"));
  emit(command("completed", "search"));
  emit(command("started", "build", "/bin/bash -lc 'npm run build && npm test'"));
  assert.equal(record().phase, "verifying");
  assert.equal(record().verify_step, "1/2");
  assert.equal(f.store.getMeta(job.job_id)?.verify_step, "1/2");
  emit(command("started", "test", "CI=test command exec env -u TRACE timeout 30 nice -n 1 nohup time npm test>results.txt"));
  assert.equal(record().verify_step, "2/2");
  assert.match(record().current_activity, /^verifying \(2\/2\):/);
  assert.equal(f.store.getMeta(job.job_id)?.verify_step, "2/2");
  const writes = t.mock.method(f.store, "writeMeta");
  for (let i = 0; i < 100; i++) f.callbacks.get(job.job_id)!.onActivity?.();
  assert.equal(writes.mock.callCount(), 0);
  writes.mock.restore();
  const started = record().command_started_at;
  emit({ type: "item.updated", item: { type: "command_execution", id: "test", aggregated_output: "verifying output" } });
  assert.equal(record().command_started_at, started);
  assert.equal(record().verify_step, "2/2");
  emit(command("completed", "build"));
  emit(command("completed", "test"));

  for (const id of ["repeat-1", "repeat-2", "repeat-3"]) {
    emit(command("started", id, "git status"));
    emit(command("updated", id, "git status"));
    emit(command("completed", id));
  }
  assert.equal(record().command_repeat_count, 3);
  assert.ok(Number.isFinite(record().command_repeat_since));
  assert.equal(record().command_started_at, undefined);
  emit({ type: "item.completed", item: { type: "file_change", changes: [{ path: "a.ts" }] } });
  assert.equal(record().files_touched_count, 1);
  assert.equal(record().command_repeat_count, undefined);
  emit({ type: "item.completed", item: { type: "file_change", changes: [{ path: "a.ts" }, { path: "b.ts" }] } });
  assert.equal(record().files_touched_count, 2);
  emit(command("started", "after-edit", "git status"));
  assert.equal(record().command_repeat_count, undefined);
  await f.finish(job);
});

test("wait script emits milestones, elapsed command and repeat warnings, and uses the actual deadline", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const bridge = new WaitBridge(f.waitDir);
  t.after(() => bridge.close());
  const base = Date.now();
  const clock = path.join(f.dir, "clock");
  const preload = path.join(f.dir, "clock.mjs");
  fs.writeFileSync(clock, String(base));
  fs.writeFileSync(preload, `import fs from "node:fs";
const stat = fs.statSync;
Date.now = () => Number(fs.readFileSync(${JSON.stringify(clock)}, "utf8"));
fs.statSync = (file, ...args) => {
  const result = stat(file, ...args);
  if (String(file).endsWith(".hb")) result.mtimeMs = Date.now();
  return result;
};
`);
  const meta = f.createMeta("wait-milestones", { phase: "verifying", current_activity: "verifying (1/2): npm run build",
    created_at: new Date(base - 200_000).toISOString(), last_activity_at: new Date(base).toISOString() });
  const ctx = { timeout_seconds: 1800, deadline_at: base + 361_000, verify_step: "1/2", files_touched_count: 2,
    command_started_at: base - 600_000, command_repeat_count: 3, command_repeat_since: base - 300_000 };
  bridge.writeRunning(meta, ctx);
  const child = spawn(process.execPath, ["--import", preload, path.join(f.waitDir, "wait.mjs"), meta.job_id],
    { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const lines = () => stderr.trim().split("\n").filter(Boolean);
  await until(() => lines().length >= 1);
  assert.equal(lines()[0], "[commandcodex] 200s phase=verifying files=2 verifying (1/2): npm run build (same cmd 10m; repeated x3 over 5m)");
  bridge.writeRunning({ ...meta, current_activity: "verifying (2/2): npm test" }, {
    ...ctx, verify_step: "2/2", command_started_at: base, command_repeat_count: undefined, command_repeat_since: undefined,
  });
  await until(() => lines().length >= 2);
  assert.equal(lines()[1], "[commandcodex] 200s phase=verifying files=2 verifying (2/2): npm test");

  fs.writeFileSync(clock, String(base + 1000));
  await until(() => lines().length >= 3);
  assert.match(lines()[2], /phase=verifying files=2 .*\(timeout in 6m; idle 1s\)$/);
  fs.writeFileSync(clock, String(base + 61_000));
  await until(() => lines().length >= 4);
  assert.match(lines()[3], /^\[hb\] 261s verifying verify=2\/2 files=2 \(timeout in 5m; idle 61s\)$/);
  fs.writeFileSync(f.recordPath(meta.job_id), JSON.stringify({ job_id: meta.job_id, status: "completed" }));
  assert.equal((await closed)[0], 0);
});

test("wait.mjs rechecks a replaced owner and catches missed finalizing and deadline events", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const preload = path.join(f.dir, "missed-event.mjs");
  fs.writeFileSync(preload, `import fs from "node:fs";
fs.watch = () => ({ on() {}, close() {} });
const read = fs.readFileSync;
let first = true;
fs.readFileSync = (file, ...args) => {
  const data = read(file, ...args);
  if (first && String(file).endsWith("handoff.json")) {
    first = false;
    const current = JSON.parse(data);
    fs.writeFileSync(file, JSON.stringify({ ...current, owner_pid: process.pid, heartbeat_file: undefined }));
    setTimeout(() => fs.writeFileSync(file, JSON.stringify({ status: "completed", saved: Date.now() })), 50);
  }
  return data;
};`);
  for (const phase of ["finalizing", "thinking"]) {
    fs.writeFileSync(f.recordPath("handoff"), JSON.stringify({
      job_id: "handoff", status: "running", owner_pid: 2147483647, heartbeat_file: "expired.hb",
      phase, deadline_at: phase === "thinking" ? Date.now() + 5000 : undefined,
    }));
    const { stdout } = await exec(process.execPath, ["--import", preload, path.join(f.waitDir, "wait.mjs"), "handoff"], { timeout: 3500 });
    const result = JSON.parse(stdout);
    assert.equal(result.status, "completed");
    const latency = Date.now() - result.saved;
    t.diagnostic(phase + " missed-event wakeup " + latency + " ms");
    assert.ok(latency < 1500, String(latency));
  }
});

test("wait script retries transient JSON and compacts large terminal stdout", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const jobId = "partial-write";
  const record = f.recordPath(jobId);
  const observed = path.join(f.dir, "partial-read");
  const preload = path.join(f.dir, "observe.mjs");
  fs.writeFileSync(record, "{");
  const resolvedRecord = fs.realpathSync(record);
  fs.writeFileSync(preload, `import fs from "node:fs";
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  const data = read(file, ...args);
  if ((file === ${JSON.stringify(record)} || file === ${JSON.stringify(resolvedRecord)}) && data === "{") fs.writeFileSync(${JSON.stringify(observed)}, "");
  return data;
};
`);
  const script = path.join(f.waitDir, "wait.mjs");
  const pending = exec(process.execPath, ["--import", preload, script, jobId], { timeout: 6000 });
  void pending.catch(() => {});
  await until(() => fs.existsSync(observed));
  await delay(40);
  const brief = { job_id: jobId, status: "completed", last_message: "Completed 🙂\n".repeat(450) };
  fs.writeFileSync(record, JSON.stringify({ job_id: jobId, status: brief.status, brief }));
  const terminal = await pending;
  assert.ok(Buffer.byteLength(JSON.stringify(brief, null, 2)) > 4096);
  assert.equal(terminal.stdout, JSON.stringify(brief) + "\n");
  assert.equal(terminal.stderr, "");

  fs.writeFileSync(record, "{");
  const started = performance.now();
  await assert.rejects(exec(process.execPath, [script, jobId], { timeout: 5000 }), (err: unknown) => {
    const failure = err as { code: number; stdout: string; stderr: string };
    assert.equal(failure.code, 1);
    assert.match(JSON.parse(failure.stdout).error, /JSON/);
    assert.equal(failure.stderr, "");
    return true;
  });
  assert.ok(performance.now() - started >= 1900);
});

test("detached preparation supports wait, busy guidance, cancellation and shutdown before spawning", async (t) => {
  const f = fixture(t, { detached: true });
  const launch = f.send({ timeoutSeconds: 900 });
  const jobId = f.store.queryRuns({ conversationId: "pair", limit: 1 })[0].job_id;
  assert.equal(f.readRecord(jobId).status, "running");
  assert.equal(f.readRecord(jobId).timeout_seconds, 900);
  const busy = assert.rejects(f.send(), new RegExp(`${jobId}.*await_command:.*wait\\.mjs`));
  const waiting = f.manager.wait(undefined, 5, "pair");
  const cancelled = f.manager.cancel(undefined, "pair");
  const [initial, waited, aborted] = await Promise.all([launch, waiting, cancelled, busy]);
  for (const brief of [initial, waited, aborted]) {
    assert.equal(brief.status, "cancelled");
    assert.equal(brief.error, "Cancelled by supervisor");
  }
  assert.equal(f.store.getMeta(jobId)!.runner_pid, undefined);
  assert.equal(f.readRecord(jobId).status, "cancelled");

  const duringShutdown = f.send();
  await f.manager.shutdown(2000);
  const shutdownJob = await duringShutdown;
  assert.equal(shutdownJob.status, "cancelled");
  assert.equal(shutdownJob.error, "Server shutting down");
  assert.equal(f.store.getMeta(shutdownJob.job_id)!.runner_pid, undefined);
  assert.deepEqual(fs.readdirSync(path.join(f.config.runsDir, ".locks")), []);
});

test("terminal bridge publication follows artifacts and precedes releasing both slot locks", async (t) => {
  const f = fixture(t);
  const job = await f.send();
  const original = WaitBridge.prototype.writeTerminal;
  const states: unknown[] = [];
  t.mock.method(WaitBridge.prototype, "writeTerminal", function (this: WaitBridge, brief: JobBrief) {
    states.push([f.store.getSummary(job.job_id)?.status, f.store.getMeta(job.job_id)?.status,
      fs.readdirSync(path.join(f.config.runsDir, ".locks")).filter((file) => file.endsWith(".lock")).length]);
    return original.call(this, brief);
  });
  assert.equal((await f.finish(job)).status, "completed");
  assert.deepEqual(states, [["completed", "completed", 2]]);
  assert.deepEqual(fs.readdirSync(path.join(f.config.runsDir, ".locks")), []);
});

test("clipped command and reply lines yield JSON warnings, and forced pipe close surfaces a warning", async (t) => {
  const f = fixture(t);
  const job = await f.send();
  f.emit(job, command("started", "cmd", "npm test"));
  const cb = f.callbacks.get(job.job_id)!;
  cb.onLineTruncated?.();
  cb.onStdoutLine('{"type":"item.completed","item":{"type":"command_execution","id":"cmd","output":"x' + LINE_TRUNCATED_SUFFIX, true);
  assert.equal((f.manager.status(job.job_id) as JobBrief).phase, "thinking");
  cb.onLineTruncated?.();
  cb.onStdoutLine('{"type":"item.completed","item":{"type":"agent_message","text":"omitted', true);
  f.emit(job, { type: "turn.completed" });
  const final = await f.finish(job, { ...successfulExit, pipeDrainTimedOut: true });
  assert.deepEqual(final.warnings, ["oversized_jsonl_line_truncated", "stdout_drain_timed_out"]);
  assert.equal(final.last_message_truncated, true);
  assert.equal(final.last_message, undefined);
  assert.match(final.hint!, /oversized final reply JSONL line/);
  const lines = fs.readFileSync(f.store.artifactPath(job.job_id, "events.jsonl"), "utf8").trim().split("\n");
  const records = lines.map((line) => JSON.parse(line));
  assert.deepEqual(records.map((record) => record.type), ["item.started", "warning", "warning", "turn.completed"]);
  assert.ok(records.slice(1, 3).every((record) => record.message === "...(oversized JSONL line truncated)"));
});

test("raw fallback drops JSONL and reasoning, and terminal errors stay within 2000 safe characters", async (t) => {
  const f = fixture(t);
  const job = await f.send();
  f.emit(job, { type: "item.completed", item: { type: "reasoning", text: "private block 0", id: "0" } });
  const running = f.manager.status(job.job_id) as JobBrief;
  assert.deepEqual(running.recent_activity, ["thinking"]);
  assert.doesNotMatch(JSON.stringify(f.readRecord(job.job_id)), /private block/);
  for (let i = 1; i <= 500; i++) {
    f.emit(job, { type: "item.completed", item: { type: "reasoning", text: "private block " + i, id: String(i) } });
  }
  assert.equal((f.manager.status(job.job_id) as JobBrief).reasoning_truncated, true);
  f.callbacks.get(job.job_id)!.onStdoutLine("Plain worker text");
  f.emit(job, { type: "unknown.event", internal: "metadata only" });
  f.emit(job, { type: "turn.completed" });
  const suffix = "...(error truncated; inspect stderr)";
  const head = "e".repeat(2000 - suffix.length - 1);
  const final = await f.finish(job, { exitCode: 1, signal: null, error: head + "🙂 tail".repeat(100) });
  assert.equal(final.last_message, "Plain worker text");
  assert.equal(final.error, head + suffix);
  assert.equal(f.store.getMeta(job.job_id)!.error, final.error);
  assert.equal(final.reasoning_truncated, true);
  assert.equal(f.store.getMeta(job.job_id)!.reasoning_truncated, true);
  assert.match(fs.readFileSync(f.store.artifactPath(job.job_id, "reasoning.md"), "utf8"),
    /^\.\.\.\(earlier reasoning blocks omitted due to 500-block \/ 2 MiB retention cap\)\n\nprivate block 1\b/);
});

test("crash recovery preserves saved replies over capped replay and paginates past a synthetic fence", async (t) => {
  const f = fixture(t, { maxLogBytes: 256 });
  const orphan = f.createMeta("orphan", { logs_truncated: true });
  f.store.appendEventLine(orphan.job_id, JSON.stringify(reply("old partial reply")));
  assert.equal(f.store.appendEventLine(orphan.job_id, JSON.stringify({ type: "noise", text: "x".repeat(500) })).truncated, true);
  const complete = "  ~~~ts\n" + "const result = '🙂';\n".repeat(50) + "~~~\nDone.\n";
  const file = f.store.artifactPath(orphan.job_id, "last-message.md");
  f.store.writeLastMessage(orphan.job_id, complete);
  const writes = t.mock.method(f.store, "writeLastMessage");
  const reattached = new JobManager(f.config, f.store, f.bindings, f.registry);
  t.after(() => reattached.shutdown(100));
  const recovered = reattached.status(orphan.job_id) as JobBrief;
  assert.equal(recovered.status, "failed");
  assert.equal(recovered.last_message_file, file);
  assert.equal(recovered.last_message_truncated, true);
  assert.match(recovered.last_message!, /^~~~ts\n[\s\S]+\n~~~$/);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(fs.readFileSync(file, "utf8"), complete);
  const offset = 2 + recovered.last_message!.lastIndexOf("\n");
  assert.ok(recovered.hint!.includes(`${recovered.last_message!.length}/${complete.length} chars`));
  assert.match(recovered.hint!, new RegExp(`offset=${offset}, max_chars=200000`));
  assert.equal((await reattached.inspect(orphan.job_id, "last_message", { offset })).content, complete.slice(offset));
});

test("quick-fix commits appear in the next workspace sync note and controls prefer a valid binding", async (t) => {
  const f = fixture(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.cwd, encoding: "utf8" }).trim();
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "quick fix");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  fs.writeFileSync(path.join(f.cwd, "a.ts"), "export const a = 1;\n");
  const base = commit();
  const first = await f.send();
  f.emit(first, thread("workspace-session"));
  await f.finish(first);
  assert.equal(f.bindings.get("pair")!.last_git_head, base);

  f.createMeta("newer-artifact", { status: "completed" });
  assert.equal((await f.manager.wait(undefined, 0, "pair")).job_id, first.job_id);
  f.createMeta("different-conversation", { status: "completed", conversation_id: "other" });
  f.bindings.update("pair", (binding) => ({ ...binding, latest_job_id: "different-conversation" }));
  assert.equal((await f.manager.wait(undefined, 0, "pair")).job_id, "newer-artifact");
  f.bindings.update("pair", (binding) => ({ ...binding, latest_job_id: "missing-job" }));
  assert.equal((await f.manager.wait(undefined, 0, "pair")).job_id, "newer-artifact");

  fs.writeFileSync(path.join(f.cwd, "a.ts"), "export const a = 2;\n");
  fs.writeFileSync(path.join(f.cwd, "b.ts"), "export const b = 1;\n");
  const head = commit();
  const writes = t.mock.method(fs, "writeFileSync");
  const next = await f.send();
  const prompt = f.requests.at(-1)!.prompt;
  const promptPath = f.store.artifactPath(next.job_id, "prompt.md");
  assert.equal(writes.mock.calls.filter(call => call.arguments[0] === promptPath).length, 1);
  assert.equal(fs.readFileSync(promptPath, "utf8"), prompt);
  assert.ok(prompt.startsWith(`[Workspace sync note: repository changed since your last turn (HEAD=${head}, committed files: a.ts, b.ts; dirty files: none)`));
  await f.finish(next);
  assert.equal(f.bindings.get("pair")!.last_git_head, head);
});
