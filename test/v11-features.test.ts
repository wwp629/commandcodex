import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { runWatch } from "../src/cli/watch.js";
import { CodexExecDriver } from "../src/drivers/codex.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JsonlStreamParser } from "../src/drivers/jsonl-parser.js";
import { shellQuote } from "../src/drivers/shell-quote.js";
import { collectRemovedUntrackedFiles, collectTouchedIgnoredFiles, collectTurnChangedFiles,
  collectTurnDiffStat, collectTurnPatch, collectWorkspaceSnapshot } from "../src/git/inspector.js";
import { JobManager, projectBriefForMcp, type ReviewInput, type SendInput } from "../src/jobs/manager.js";
import { WaitBridge } from "../src/jobs/wait-bridge.js";
import { createMcpServer } from "../src/mcp/server.js";
import { BindingStore } from "../src/store/binding-store.js";
import { aggregateConversationUsage, computeRecentTrend, historyRow, RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, JobMeta, TokenUsage, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const exec = promisify(execFile);
const tokens = (input_tokens: number, cached_input_tokens: number, output_tokens: number): TokenUsage =>
  ({ input_tokens, cached_input_tokens, output_tokens });

function fixture(t: TestContext, notifySpawn = true, usageMode?: "cumulative" | "turn") {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v11-"))), cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0" });
  const store = new RunStore(config.runsDir), registry = new DriverRegistry();
  const callbacks = new Map<string, DriverCallbacks>(), requests: WorkerRunRequest[] = [], cancelled: string[] = [];
  const driver: WorkerDriver = {
    name: "codex", capabilities: { resume: true, readOnly: true, usageMode },
    checkHealth: async () => ({ ok: true, worker: "codex" }), takeoverCommand: (id) => `codex resume ${id}`,
    start(req, cb) {
      requests.push(req); callbacks.set(req.jobId, cb);
      if (notifySpawn) cb.onSpawned?.(undefined);
      return { pid: undefined, cancel() { cancelled.push(req.jobId); cb.onExit({ exitCode: null, signal: "SIGTERM" }); } };
    },
  };
  registry.register(driver);
  const bindings = new BindingStore(config.bindingsFile);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => { await manager.shutdown(100); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, cwd, config, store, manager, bindings, registry, requests, callbacks, cancelled,
    emit(job: JobBrief, event: unknown) { callbacks.get(job.job_id)!.onStdoutLine(JSON.stringify(event)); },
    status(job: JobBrief) { return manager.status(job.job_id) as JobBrief; },
    async finish(job: JobBrief, exitCode = 0) {
      callbacks.get(job.job_id)!.onExit({ exitCode, signal: null });
      return manager.wait(job.job_id, 3);
    },
  };
}

async function initGit(cwd: string, commit = true) {
  await exec("git", ["init", "-q"], { cwd });
  if (!commit) return;
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "before\n");
  await exec("git", ["add", "."], { cwd });
  await exec("git", ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "initial"], { cwd });
}

function usageMeta(job_id: string, overrides: Partial<JobMeta> = {}): JobMeta {
  const now = new Date(0).toISOString();
  return { job_id, cwd: "/repo", worker: "codex", kind: "send", status: "completed",
    permission_mode: "inherit", conversation_id: "usage", session_id: "paired", turn_number: 1,
    read_only: false, created_at: now, updated_at: now, duration_ms: 100, ...overrides };
}

test("zero disables the wall-clock timeout and disabled idle stays out of briefs", async (t) => {
  const f = fixture(t);
  f.config.defaultTimeoutSeconds = 0.05;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const job = await f.manager.send({ cwd: f.cwd, message: "silent work", timeoutSeconds: 0 });
  assert.equal(f.store.getMeta(job.job_id)!.timeout_seconds, 0);
  assert.equal(f.store.getMeta(job.job_id)!.idle_timeout_seconds, 0);
  assert.equal(job.idle_timeout_seconds, undefined);
  t.mock.timers.tick(60_001);
  assert.deepEqual(f.cancelled, []);
  assert.equal(f.status(job).status, "running");
  assert.equal((await f.finish(job)).status, "completed");
});

test("positive sub-second wall-clock timeouts remain supported by the manager", async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const job = await f.manager.send({ cwd: f.cwd, message: "bounded", timeoutSeconds: 0.05 });
  t.mock.timers.tick(49); assert.deepEqual(f.cancelled, []);
  t.mock.timers.tick(1);
  const result = await f.manager.wait(job.job_id, 3);
  assert.equal(result.status, "timed_out");
  assert.equal(result.error, "Timed out after 0.05s");
});

for (const notifySpawn of [true, false]) {
  test(`idle watchdog starts ${notifySpawn ? "onSpawned" : "after start without onSpawned"} and times out silence`, async (t) => {
    const f = fixture(t, notifySpawn);
    f.config.defaultIdleTimeoutSeconds = 0.05;
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
    const job = await f.manager.send({ cwd: f.cwd, message: "silent", timeoutSeconds: 0,
      idleTimeoutSeconds: notifySpawn ? 0.05 : undefined });
    assert.equal(job.idle_timeout_seconds, 0.05);
    t.mock.timers.tick(49); assert.deepEqual(f.cancelled, []);
    t.mock.timers.tick(1);
    const result = await f.manager.wait(job.job_id, 3);
    assert.equal(result.status, "timed_out");
    assert.equal(result.error, "Timed out after 0.05s of inactivity (elapsed 0s)");
    assert.deepEqual(f.cancelled, [job.job_id]);
  });
}

test("stdout bytes, stdout lines and stderr reset idle while wall-clock time keeps advancing", async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const job = await f.manager.send({ cwd: f.cwd, message: "active", timeoutSeconds: 0, idleTimeoutSeconds: 1 });
  const cb = f.callbacks.get(job.job_id)!;
  t.mock.timers.tick(900); cb.onActivity!();
  t.mock.timers.tick(900); cb.onStdoutLine("worker output");
  t.mock.timers.tick(900); cb.onStderrChunk("still working\n");
  t.mock.timers.tick(900);
  assert.deepEqual(f.cancelled, []);
  t.mock.timers.tick(100);
  const result = await f.manager.wait(job.job_id, 3);
  assert.equal(result.status, "timed_out");
  assert.equal(result.error, "Timed out after 1s of inactivity (elapsed 4s)");
});

test("bridge activity stays fresh on stdout bytes and stderr without phase changes", async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const job = await f.manager.send({ cwd: f.cwd, message: "active", timeoutSeconds: 0 });
  const read = () => JSON.parse(fs.readFileSync(path.join(f.config.waitDir!, "jobs", job.job_id + ".json"), "utf8"));
  const before = read().last_activity_at;
  t.mock.timers.tick(1100);
  f.callbacks.get(job.job_id)!.onActivity!();
  assert.equal(Date.parse(read().last_activity_at), Date.now());
  assert.notEqual(read().last_activity_at, before);
  t.mock.timers.tick(1100);
  f.callbacks.get(job.job_id)!.onStderrChunk("working\n");
  assert.equal(Date.parse(read().last_activity_at), Date.now());
  assert.equal(read().phase, "preparing");
  await f.finish(job);
});

test("supervisor heartbeat does not reset worker idle timeout", async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const job = await f.manager.send({ cwd: f.cwd, message: "silent", timeoutSeconds: 0, idleTimeoutSeconds: 11 });
  const record = JSON.parse(fs.readFileSync(path.join(f.config.waitDir!, "jobs", job.job_id + ".json"), "utf8"));
  const heartbeat = path.join(f.config.waitDir!, record.heartbeat_file);
  const before = fs.readFileSync(heartbeat, "utf8");
  t.mock.timers.tick(10_000);
  assert.notEqual(fs.readFileSync(heartbeat, "utf8"), before);
  assert.deepEqual(f.cancelled, []);
  t.mock.timers.tick(1000);
  assert.equal((await f.manager.wait(job.job_id, 3)).status, "timed_out");
});

test("async send and review override explicit and default synchronous waits", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  f.config.defaultWaitSeconds = 55;
  const timers = t.mock.method(globalThis, "setTimeout");
  const job = await f.manager.send({ cwd: f.cwd, message: "large task", async: true, waitSeconds: 55 });
  assert.equal(job.status, "running"); assert.ok(job.await_command?.startsWith(shellQuote(process.execPath) + " "));
  assert.ok(!timers.mock.calls.some((call) => call.arguments[1] === 55_000));
  await f.finish(job);
  const review = await f.manager.review({ cwd: f.cwd, async: true });
  assert.equal(review.status, "running"); assert.ok(review.await_command?.startsWith(shellQuote(process.execPath) + " "));
  assert.ok(!timers.mock.calls.some((call) => call.arguments[1] === 55_000));
  await f.finish(review);
});

test("parallel commands retain active phases and return to thinking after the last terminal item", async (t) => {
  const f = fixture(t), job = await f.manager.send({ cwd: f.cwd, message: "parallel work" });
  const command = (type: string, id: string | undefined, text?: string, status?: string, exit_code?: number) =>
    f.emit(job, { type, item: { id, type: "command_execution", command: text, status, exit_code } });
  command("item.started", "test", "npm test");
  command("item.started", "build", "npm run build");
  assert.equal(f.status(job).phase, "executing");
  command("item.completed", "build", "npm run build", "failed");
  assert.equal(f.status(job).phase, "testing");
  assert.equal(f.status(job).current_activity, "running: npm test");
  command("item.started", "edit", "apply_patch patch");
  command("item.completed", "test", "npm test", "cancelled");
  assert.equal(f.status(job).phase, "editing");
  command("item.completed", "edit", "apply_patch patch");
  assert.equal(f.status(job).phase, "thinking");
  assert.equal(f.status(job).current_activity, "thinking");
  command("item.started", undefined, "npm test");
  command("item.started", undefined, "git status");
  command("item.completed", undefined, undefined, "completed");
  assert.equal(f.status(job).current_activity, "running: git status");
  command("item.updated", undefined, "git status", undefined, 0);
  assert.equal(f.status(job).phase, "thinking");
  const parser = new JsonlStreamParser();
  assert.equal(parser.parseLine(JSON.stringify({ type: "item.started",
    item: { id: "cmd-id", type: "command_execution", command: "npm test" } })).itemId, "cmd-id");
  assert.equal(parser.parseLine(JSON.stringify({ type: "item.completed",
    item: { id: "edit-id", type: "file_change", changes: [{ path: "a.ts" }] } })).itemId, "edit-id");
  await f.finish(job);
});

test("MCP validates both timeout fields and forwards async for sends and reviews", async (t) => {
  const f = fixture(t), calls: (SendInput | ReviewInput)[] = [];
  const brief: JobBrief = { job_id: "validation", cwd: f.cwd, worker: "codex", kind: "send", status: "running",
    turn_number: 1, duration_ms: 0, watch_command: "watch", artifacts_dir: f.dir, await_command: "wait" };
  t.mock.method(f.manager, "send", async (input: SendInput) => { calls.push(input); return brief; });
  t.mock.method(f.manager, "review", async (input: ReviewInput) => { calls.push(input); return brief; });
  const server = createMcpServer(f.manager), client = new Client({ name: "timeout-tests", version: "test" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  t.after(async () => { await client.close(); await server.close(); });
  for (const name of ["worker_send", "worker_review"]) {
    for (const field of ["timeout_seconds", "idle_timeout_seconds"]) {
      const args = { cwd: f.cwd, ...(name === "worker_send" ? { message: "work" } : {}), async: true };
      for (const value of [-1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 86401]) {
        const count = calls.length;
        const result = await client.callTool({ name, arguments: { ...args, [field]: value } });
        assert.equal(result.isError, true, field + "=" + value);
        assert.equal(calls.length, count);
      }
      for (const value of [0, 10, 600, 86400]) {
        const result = await client.callTool({ name, arguments: { ...args, [field]: value } });
        assert.notEqual(result.isError, true);
        const input = calls.at(-1)!;
        assert.equal(input[field === "timeout_seconds" ? "timeoutSeconds" : "idleTimeoutSeconds"], value);
        assert.equal(input.async, true);
      }
    }
  }
});

test("scope guardrails reach fresh and resumed sends without leaking into reviews", async (t) => {
  const f = fixture(t);
  const first = await f.manager.send({ cwd: f.cwd, message: "edit a", allowedPaths: ["src/a.ts", "test/a.test.ts"] });
  assert.ok(f.requests.at(-1)!.prompt.startsWith("[Scope guardrail: Only modify files within allowed_paths: src/a.ts, test/a.test.ts."));
  assert.match(f.requests.at(-1)!.prompt, /including gitignored local docs\/configs/);
  f.emit(first, { type: "thread.started", thread_id: "paired" });
  await f.finish(first);
  const second = await f.manager.send({ cwd: f.cwd, message: "edit b", allowedPaths: ["src/b.ts"] });
  assert.equal(f.requests.at(-1)!.resume, true);
  assert.ok(f.requests.at(-1)!.prompt.startsWith("[Scope guardrail: Only modify files within allowed_paths: src/b.ts."));
  await f.finish(second);
  const review = await f.manager.review({ cwd: f.cwd });
  assert.doesNotMatch(f.requests.at(-1)!.prompt, /\[Scope guardrail:/);
  await f.finish(review);
  const unscoped = await f.manager.send({ cwd: f.cwd, message: "unscoped" });
  assert.doesNotMatch(f.requests.at(-1)!.prompt, /\[Scope guardrail:/);
  await f.finish(unscoped);
});

test("wait script deduplicates 60s heartbeats, advises stalls, and has no default deadline", { timeout: 10000 }, async (t) => {
  const f = fixture(t), bridge = new WaitBridge(f.config.waitDir);
  t.after(() => bridge.close());
  const now = new Date().toISOString();
  const running: JobMeta = { job_id: "heartbeat", cwd: f.cwd, worker: "codex", kind: "send", status: "running",
    permission_mode: "inherit", turn_number: 1, read_only: false, created_at: now, updated_at: now,
    last_activity_at: now, phase: "reconnecting", current_activity: "waiting for network", reconnect_count: 2 };
  bridge.writeRunning(running);
  const command = bridge.awaitCommand(running.job_id);
  assert.ok(command);
  assert.doesNotMatch(command, /--timeout/);
  const recordFile = path.join(f.config.waitDir!, "jobs", running.job_id + ".json");
  let record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  assert.equal(record.last_activity_at, now);
  const clockFile = path.join(f.dir, "clock"), preload = path.join(f.dir, "clock.mjs");
  fs.writeFileSync(clockFile, "0");
  fs.writeFileSync(preload, `import fs from "node:fs";
const now = Date.now, stat = fs.statSync;
const offset = () => Number(fs.readFileSync(process.env.CC_CLOCK, "utf8"));
Date.now = () => now() + offset();
fs.statSync = (...args) => { const result = stat(...args); if (String(args[0]).endsWith(".hb")) result.mtimeMs += offset(); return result; };
`);
  const child = spawn(process.execPath, ["--import", preload, path.join(f.config.waitDir!, "wait.mjs"), running.job_id],
    { env: { ...process.env, CC_CLOCK: clockFile }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const closed = once(child, "close"), lines = () => stderr.trim().split("\n").filter(Boolean);
  async function until(count: number) {
    for (let i = 0; i < 100 && lines().length < count; i++) await delay(20);
    assert.equal(lines().length, count);
  }
  function publish(update: Partial<JobMeta>) {
    record = { ...record, ...update };
    fs.writeFileSync(recordFile, JSON.stringify(record));
  }
  async function advance(ms: number, count: number) {
    fs.writeFileSync(clockFile, String(ms));
    await until(count);
  }
  await until(1);
  assert.match(lines()[0], /^\[commandcodex\] \d+s phase=reconnecting reconnects=2 waiting for network$/);
  publish({ phase: "thinking", current_activity: "thinking" });
  await advance(61_000, 2);
  assert.match(lines()[1], /^\[commandcodex\] \d+s phase=thinking reconnects=2 thinking$/);
  publish({ updated_at: new Date().toISOString() });
  await advance(122_000, 3);
  assert.match(lines()[2], /^\[hb\] \d+s thinking reconnects=2 \(idle \d+s\)$/);
  publish({ current_activity: "new activity" });
  await advance(183_000, 4);
  assert.match(lines()[3], /^\[commandcodex\] \d+s phase=thinking reconnects=2 new activity$/);
  publish({ phase: "finalizing", current_activity: "saving result" });
  await until(5);
  assert.match(lines()[4], /phase=finalizing reconnects=2 saving result$/);
  publish({ phase: "thinking", current_activity: "thinking" });
  await advance(660_000, 6);
  assert.match(lines()[5], /phase=thinking.*\(idle \d+s; possible stall\)$/);
  await advance(4_000_000, 7);
  assert.match(lines()[6], /^\[hb\].*possible stall/);
  assert.equal(child.exitCode, null); assert.equal(stdout, "");
  publish({ last_activity_at: "invalid" });
  await advance(4_061_000, 8);
  assert.match(lines()[7], /^\[hb\] \d+s thinking reconnects=2$/);
  assert.doesNotMatch(lines()[7], /idle|possible stall/);
  bridge.writeTerminal({ ...running, status: "completed", duration_ms: 0, watch_command: "watch",
    artifacts_dir: f.dir, last_message: "done" });
  assert.equal((await closed)[0], 0);
  assert.equal(JSON.parse(stdout).last_message, "done");
});

test("parser retains over 5000 unique successful edit paths and excludes pending or failed edits", () => {
  const parser = new JsonlStreamParser();
  for (const [type, status] of [["item.started", "completed"], ["item.completed", "in_progress"],
    ["item.completed", "FAILED"], ["item.completed", "cancelled"]]) {
    parser.parseLine(JSON.stringify({ type, item: { type: "file_change", status, changes: [{ path: type + status }] } }));
  }
  assert.deepEqual(parser.getSnapshot().filesTouched, []);
  const paths = Array.from({ length: 5001 }, (_, index) => "docs/" + index + ".md");
  parser.parseLine(JSON.stringify({ type: "item.completed", item: { type: "file_change", status: "completed",
    changes: paths.map((path) => ({ path })) } }));
  parser.parseLine(JSON.stringify({ type: "item.completed", item: { type: "file_change", path: paths[0] } }));
  assert.deepEqual(parser.getSnapshot().filesTouched, paths);
});

test("removed untracked files get removal notes and leave the allowed_paths warning set", async (t) => {
  const f = fixture(t);
  await initGit(f.cwd);
  fs.writeFileSync(path.join(f.cwd, "cleanup.tmp"), "old local data\n");
  const before = await collectWorkspaceSnapshot(f.cwd);
  const job = await f.manager.send({ cwd: f.cwd, message: "cleanup", allowedPaths: ["tracked.txt"] });
  fs.unlinkSync(path.join(f.cwd, "cleanup.tmp"));
  const after = await collectWorkspaceSnapshot(f.cwd);
  const changed = (await collectTurnChangedFiles(before, after))!;
  assert.deepEqual(await collectRemovedUntrackedFiles(before, after, changed), ["cleanup.tmp"]);
  assert.match(await collectTurnDiffStat(f.cwd, before.baseline, changed, before.untracked),
    / \(removed pre-existing untracked: cleanup\.tmp\)/);
  assert.match(await collectTurnPatch(f.cwd, before.baseline, changed, undefined, before.untracked),
    /# removed pre-existing untracked file \(no saved preimage\): cleanup\.tmp\n/);
  const done = await f.finish(job);
  assert.deepEqual(done.git_evidence?.turn_changed_files, ["cleanup.tmp"]);
  assert.deepEqual(done.git_evidence?.removed_untracked_files, ["cleanup.tmp"]);
  assert.deepEqual(done.git_evidence?.unexpected_changed_files, []);
  const compact = projectBriefForMcp(done);
  assert.deepEqual(compact.git_evidence?.removed_untracked_files, ["cleanup.tmp"]);
  assert.equal(Object.hasOwn(compact.git_evidence!, "edited_ignored_files"), false);
});

test("unborn staged deletions are not exempted as untracked cleanup", async (t) => {
  const f = fixture(t);
  await initGit(f.cwd, false);
  fs.writeFileSync(path.join(f.cwd, "staged.txt"), "staged\n");
  await exec("git", ["add", "staged.txt"], { cwd: f.cwd });
  const before = await collectWorkspaceSnapshot(f.cwd);
  assert.deepEqual(before.untrackedPaths, []);
  assert.ok(Object.hasOwn(before.untracked, "staged.txt"));
  const job = await f.manager.send({ cwd: f.cwd, message: "delete staged", allowedPaths: ["elsewhere"] });
  fs.unlinkSync(path.join(f.cwd, "staged.txt"));
  const done = await f.finish(job);
  assert.deepEqual(done.git_evidence?.turn_changed_files, ["staged.txt"]);
  assert.equal(done.git_evidence?.removed_untracked_files, undefined);
  assert.deepEqual(done.git_evidence?.unexpected_changed_files, ["staged.txt"]);
});

test("newly ignored files and broken symlinks still on disk are not removals", async (t) => {
  const f = fixture(t);
  await initGit(f.cwd);
  fs.writeFileSync(path.join(f.cwd, "local.tmp"), "keep\n");
  fs.symlinkSync("missing-target", path.join(f.cwd, "broken"));
  const before = await collectWorkspaceSnapshot(f.cwd);
  fs.writeFileSync(path.join(f.cwd, ".gitignore"), "local.tmp\nbroken\n");
  const after = await collectWorkspaceSnapshot(f.cwd);
  assert.ok(!after.untrackedPaths.includes("local.tmp"));
  assert.ok(!after.untrackedPaths.includes("broken"));
  const changed = (await collectTurnChangedFiles(before, after))!;
  assert.ok(changed.includes("local.tmp")); assert.ok(changed.includes("broken"));
  assert.deepEqual(await collectRemovedUntrackedFiles(before, after, changed), []);
  assert.ok(fs.lstatSync(path.join(f.cwd, "broken")).isSymbolicLink());
});

test("an untracked path staged then deleted during the turn is not a cleanup exemption", async (t) => {
  const f = fixture(t);
  await initGit(f.cwd);
  fs.writeFileSync(path.join(f.cwd, "staged-later"), "local\n");
  const before = await collectWorkspaceSnapshot(f.cwd);
  await exec("git", ["add", "staged-later"], { cwd: f.cwd });
  fs.unlinkSync(path.join(f.cwd, "staged-later"));
  const after = await collectWorkspaceSnapshot(f.cwd);
  assert.deepEqual(await collectRemovedUntrackedFiles(before, after, ["staged-later"]), []);
});

test("ignored path lookup normalizes cwd paths and isolates external or symlinked parents", async (t) => {
  const f = fixture(t), jobCwd = path.join(f.cwd, "apps", "service");
  fs.mkdirSync(jobCwd, { recursive: true });
  fs.mkdirSync(path.join(f.cwd, "docs"));
  fs.mkdirSync(path.join(f.dir, "external"));
  fs.writeFileSync(path.join(f.cwd, ".gitignore"), "*.secret\n");
  await initGit(f.cwd);
  fs.symlinkSync(path.join(f.cwd, "docs"), path.join(f.cwd, "alias"), "dir");
  fs.symlinkSync(path.join(f.dir, "external"), path.join(f.cwd, "external"), "dir");
  fs.symlinkSync(path.join(f.dir, "missing"), path.join(f.cwd, "dangling"), "dir");
  const result = await collectTouchedIgnoredFiles(f.cwd, jobCwd, [
    "../../docs/local.secret", path.join(f.cwd, "docs", "local.secret"), "../../alias/local.secret",
    "deleted.secret", "../../docs/space name.secret", "../../docs/line\nbreak.secret",
    "../../../outside.secret", "../../external/config.secret", "../../dangling/file.secret", "", f.cwd,
  ]);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.ignored, ["apps/service/deleted.secret", "docs/line\nbreak.secret", "docs/local.secret", "docs/space name.secret"]);
  assert.deepEqual(result.outsideRepo, [f.cwd, jobCwd, path.join(f.cwd, "dangling", "file.secret"),
    path.join(f.dir, "external", "config.secret"), path.join(f.dir, "outside.secret")].sort());
  const ordinary = await collectTouchedIgnoredFiles(f.cwd, f.cwd, ["tracked.txt"]);
  assert.deepEqual(ordinary.ignored, []); assert.equal(ordinary.error, undefined);
});

test("ignored lookup reports real Git errors and never sends outside-only paths to Git", async (t) => {
  const f = fixture(t);
  const failure = await collectTouchedIgnoredFiles(f.cwd, f.cwd, ["local"]);
  assert.match(failure.error!, /git check-ignore/);
  const outside = path.join(f.dir, "external");
  assert.deepEqual(await collectTouchedIgnoredFiles(f.cwd, f.cwd, [outside]), { ignored: [], outsideRepo: [outside] });
});

test("ignored edits and outside paths are reported without leaking their contents into turn artifacts", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.cwd, "docs"));
  fs.writeFileSync(path.join(f.cwd, ".gitignore"), "docs/\n");
  fs.writeFileSync(path.join(f.cwd, "other.txt"), "before\n");
  fs.writeFileSync(path.join(f.cwd, "docs", "local"), "private-before\n");
  await initGit(f.cwd);
  fs.writeFileSync(path.join(f.cwd, "cleanup.tmp"), "temporary\n");
  const job = await f.manager.send({ cwd: f.cwd, message: "edit", allowedPaths: ["tracked.txt"] });
  fs.writeFileSync(path.join(f.cwd, "tracked.txt"), "after\n");
  fs.writeFileSync(path.join(f.cwd, "other.txt"), "other-after\n");
  fs.writeFileSync(path.join(f.cwd, "docs", "local"), "private-after\n");
  const outside = path.join(f.dir, "outside");
  fs.writeFileSync(outside, "outside-content\n");
  fs.unlinkSync(path.join(f.cwd, "cleanup.tmp"));
  f.emit(job, { type: "item.started", item: { type: "file_change", changes: [{ path: "docs/unfinished" }] } });
  f.emit(job, { type: "item.completed", item: { type: "file_change", status: "failed", changes: [{ path: "docs/failed" }] } });
  f.emit(job, { type: "item.completed", item: { type: "file_change", status: "completed",
    changes: [{ path: path.join(f.cwd, "docs", "local") }, { path: outside }] } });
  const done = await f.finish(job), git = done.git_evidence!;
  assert.deepEqual(git.removed_untracked_files, ["cleanup.tmp"]);
  assert.deepEqual(git.edited_ignored_files, ["docs/local"]);
  assert.deepEqual(git.unexpected_changed_files, [outside, "docs/local", "other.txt"].sort());
  assert.deepEqual(git.turn_changed_files, ["cleanup.tmp", "other.txt", "tracked.txt"]);
  const patch = fs.readFileSync(f.store.artifactPath(job.job_id, "turn.patch"), "utf8");
  assert.match(patch, /\+after/);
  assert.doesNotMatch(patch, /private-after|outside-content|docs\/local/);
  assert.doesNotMatch(git.turn_diff_stat!, /docs\/local|outside/);
  const diffCommand = done.hint!.match(/compare with (git diff .*?) before choosing any rollback\./)![1];
  assert.match(diffCommand, /other\.txt/); assert.doesNotMatch(diffCommand, /docs\/local|outside/);
  assert.match(done.hint!, /Ignored edits \(not included in the saved patch\): docs\/local/);
  assert.match(done.hint!, /Paths outside the repository/);
  assert.deepEqual(projectBriefForMcp(done).git_evidence?.edited_ignored_files, ["docs/local"]);
});

test("a touched file newly ignored during the turn is excluded from patch and stat inputs", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.cwd, ".gitignore"), "# local files\n");
  await initGit(f.cwd);
  fs.writeFileSync(path.join(f.cwd, "local.tmp"), "before\n");
  const job = await f.manager.send({ cwd: f.cwd, message: "edit", allowedPaths: [".gitignore"] });
  fs.appendFileSync(path.join(f.cwd, ".gitignore"), "local.tmp\n");
  fs.writeFileSync(path.join(f.cwd, "local.tmp"), "private-after\n");
  f.emit(job, { type: "item.completed", item: { type: "file_change", changes: [{ path: "local.tmp" }] } });
  const done = await f.finish(job);
  assert.ok(done.git_evidence!.turn_changed_files!.includes("local.tmp"));
  assert.equal(done.git_evidence?.removed_untracked_files, undefined);
  assert.deepEqual(done.git_evidence?.edited_ignored_files, ["local.tmp"]);
  assert.deepEqual(done.git_evidence?.unexpected_changed_files, ["local.tmp"]);
  assert.doesNotMatch(done.git_evidence!.turn_diff_stat!, /pre-existing untracked: local\.tmp/);
  const patch = fs.readFileSync(f.store.artifactPath(job.job_id, "turn.patch"), "utf8");
  assert.doesNotMatch(patch, /# skipped pre-existing untracked.*local\.tmp|private-after/);
  assert.doesNotMatch(done.hint!, /compare with git diff/);
});

test("cumulative usage uses adjacent baselines across sends, timeouts, reviews and manual binds", async (t) => {
  const f = fixture(t, true, "cumulative");
  assert.equal(new CodexExecDriver("codex").capabilities.usageMode, "cumulative");
  const complete = async (job: JobBrief, usage: TokenUsage, session = "paired") => {
    f.emit(job, { type: "thread.started", thread_id: session });
    f.emit(job, { type: "turn.completed", usage });
    assert.deepEqual(f.status(job).session_usage, usage);
    return f.finish(job);
  };
  const first = await f.manager.send({ cwd: f.cwd, message: "first" });
  const firstDone = await complete(first, tokens(100, 80, 10));
  assert.deepEqual(firstDone.turn_usage, tokens(100, 80, 10));
  assert.deepEqual(firstDone.session_usage, firstDone.usage);
  const conversation = firstDone.conversation_id!;
  assert.deepEqual(new BindingStore(f.config.bindingsFile).get(conversation)?.last_session_usage, tokens(100, 80, 10));
  assert.equal(f.bindings.get(conversation)?.last_session_usage_job_id, first.job_id);
  const second = await f.manager.send({ cwd: f.cwd, message: "second" });
  const secondDone = await complete(second, tokens(180, 150, 18));
  assert.deepEqual(secondDone.turn_usage, tokens(80, 70, 8));
  assert.deepEqual(f.store.getMeta(second.job_id)?.session_usage, tokens(180, 150, 18));
  assert.deepEqual(projectBriefForMcp(secondDone).turn_usage, tokens(80, 70, 8));
  assert.deepEqual(projectBriefForMcp(secondDone).session_usage, tokens(180, 150, 18));
  assert.deepEqual(historyRow(f.store.getMeta(second.job_id)!).turn_usage, tokens(80, 70, 8));
  assert.deepEqual(historyRow(f.store.getMeta(second.job_id)!).session_usage, tokens(180, 150, 18));

  const stalled = await f.manager.send({ cwd: f.cwd, message: "silent", timeoutSeconds: 0, idleTimeoutSeconds: 0.02 });
  f.emit(stalled, { type: "thread.started", thread_id: "paired" });
  const timedOut = await f.manager.wait(stalled.job_id, 3);
  assert.equal(timedOut.status, "timed_out"); assert.equal(timedOut.session_usage, undefined);
  assert.equal(f.bindings.get(conversation)?.latest_job_id, stalled.job_id);
  assert.equal(f.bindings.get(conversation)?.last_session_usage_job_id, second.job_id);
  const afterTimeout = await f.manager.send({ cwd: f.cwd, message: "continue" });
  const unknown = await complete(afterTimeout, tokens(300, 250, 30));
  assert.equal(unknown.turn_usage, undefined);
  assert.deepEqual(unknown.session_usage, tokens(300, 250, 30));

  const review = await f.manager.review({ cwd: f.cwd });
  const reviewed = await complete(review, tokens(350, 290, 35));
  assert.deepEqual(reviewed.turn_usage, tokens(50, 40, 5));
  assert.equal(f.bindings.get(conversation)?.last_session_usage_job_id, review.job_id);
  const afterReview = await f.manager.send({ cwd: f.cwd, message: "follow review" });
  assert.deepEqual((await complete(afterReview, tokens(400, 330, 40))).turn_usage, tokens(50, 40, 5));
  f.manager.session({ action: "bind", cwd: f.cwd, sessionId: "paired" });
  assert.equal(f.bindings.get(conversation)?.last_session_usage, undefined);
  assert.equal(f.bindings.get(conversation)?.last_session_usage_job_id, undefined);
  assert.equal(f.bindings.get(conversation)?.last_session_turn_job_id, undefined);
  const afterBind = await f.manager.send({ cwd: f.cwd, message: "external baseline unknown" });
  assert.equal((await complete(afterBind, tokens(430, 350, 43))).turn_usage, undefined);
  const coldReview = await f.manager.review({ cwd: f.cwd, freshSession: true });
  const cold = await complete(coldReview, tokens(10_000, 0, 1000), "cold-session");
  assert.deepEqual(cold.turn_usage, tokens(10_000, 0, 1000));
  assert.equal(f.bindings.get(conversation)?.session_id, "paired");
  assert.deepEqual(f.bindings.get(conversation)?.last_session_usage, tokens(430, 350, 43));
  assert.equal(f.bindings.get(conversation)?.last_session_usage_job_id, afterBind.job_id);
});

test("cumulative deltas reject decreasing or missing baseline fields and preserve exact zero deltas", async (t) => {
  const f = fixture(t, true, "cumulative");
  const cases: [TokenUsage, TokenUsage, TokenUsage | undefined][] = [
    [tokens(100, 80, 10), tokens(99, 90, 15), undefined],
    [tokens(100, 80, 10), tokens(110, 79, 15), undefined],
    [tokens(100, 80, 10), tokens(110, 90, 9), undefined],
    [{ input_tokens: 100, output_tokens: 10 }, tokens(110, 90, 15), undefined],
    [tokens(100, 80, 10), tokens(100, 80, 10), tokens(0, 0, 0)],
  ];
  for (const [index, [baseline, current, expected]] of cases.entries()) {
    const session = "session-" + index;
    const first = await f.manager.send({ cwd: f.cwd, message: "fresh", newSession: true });
    f.emit(first, { type: "thread.started", thread_id: session });
    f.emit(first, { type: "turn.completed", usage: baseline });
    await f.finish(first);
    const second = await f.manager.send({ cwd: f.cwd, message: "resume" });
    f.emit(second, { type: "turn.completed", usage: current });
    const done = await f.finish(second);
    assert.deepEqual(done.turn_usage, expected);
    assert.deepEqual(done.session_usage, current);
  }
});

test("drivers without cumulative capability keep usage as per-turn usage", async (t) => {
  for (const usageMode of [undefined, "turn"] as const) {
    const f = fixture(t, true, usageMode);
    for (const usage of [tokens(100, 80, 10), tokens(20, 10, 2)]) {
      const job = await f.manager.send({ cwd: f.cwd, message: "turn" });
      f.emit(job, { type: "thread.started", thread_id: "paired" });
      f.emit(job, { type: "turn.completed", usage });
      const done = await f.finish(job);
      assert.deepEqual(done.usage, usage); assert.deepEqual(done.turn_usage, usage);
      assert.equal(done.session_usage, undefined);
    }
  }
});

test("session totals select the latest valid cumulative snapshot and sum legacy or turn-mode groups", () => {
  const older = usageMeta("old", { session_usage: tokens(100, 80, 10), updated_at: "2099-01-01T00:00:00Z" });
  const later = usageMeta("later", { created_at: new Date(1000).toISOString(), session_usage: tokens(200, 160, 20) });
  const tieLow = usageMeta("a", { created_at: later.created_at, timeline_sequence: 2, session_usage: tokens(250, 200, 25) });
  const latest = usageMeta("z", { created_at: later.created_at, timeline_sequence: 2,
    updated_at: new Date(2000).toISOString(), session_usage: tokens(300, 270, 30) });
  const all = [older, later, tieLow, latest,
    { ...latest, updated_at: new Date(0).toISOString(), session_usage: tokens(999, 999, 999) },
    usageMeta("invalid", { created_at: new Date(3000).toISOString(), session_usage: { input_tokens: NaN } }),
    usageMeta("missing"),
    usageMeta("legacy-in-cumulative", { usage: tokens(800, 0, 80) }),
    usageMeta("legacy", { session_id: "turn-mode", usage: tokens(50, 5, 5) }),
    usageMeta("turn", { session_id: "turn-mode", usage: tokens(999, 0, 99), turn_usage: tokens(20, 2, 2) }),
    usageMeta("unknown", { session_id: undefined, usage: tokens(10, 0, 1) }),
    usageMeta("zero", { session_id: undefined, turn_usage: tokens(0, 0, 0) }),
  ];
  const total = aggregateConversationUsage(all);
  assert.equal(total.total_input_tokens, 380); assert.equal(total.total_cached_input_tokens, 277);
  assert.equal(total.total_output_tokens, 38); assert.equal(total.cache_hit_rate, 277 / 380);
  assert.equal(total.jobs_with_usage, 9); assert.equal(total.jobs_missing_usage, 2);
  assert.equal(total.by_session.paired.jobs, 7);
  assert.equal(total.by_session["turn-mode"].jobs, 2);
  assert.equal(total.by_session["(unknown)"].jobs, 2);
  const reset = usageMeta("reset", { created_at: new Date(3000).toISOString(), session_usage: tokens(0, 0, 0) });
  assert.equal(aggregateConversationUsage([latest, reset]).total_input_tokens, 0);
});

test("recent trend samples known per-turn values without substituting cumulative or timed-out costs", () => {
  const meta = (index: number, overrides: Partial<JobMeta>) => usageMeta("turn-" + index, {
    created_at: new Date(index * 1000).toISOString(), duration_ms: index * 100, ...overrides,
  });
  const trend = computeRecentTrend([
    meta(1, { usage: tokens(100, 10, 10), session_usage: tokens(100, 10, 10), turn_usage: tokens(100, 10, 10) }),
    meta(2, { usage: tokens(300, 190, 30), session_usage: tokens(300, 190, 30), turn_usage: tokens(200, 180, 20) }),
    meta(3, { usage: tokens(600, 500, 60), session_usage: tokens(600, 500, 60) }),
    meta(4, { status: "failed", session_usage: tokens(650, 550, 65), turn_usage: tokens(50, 50, 5) }),
    meta(5, { status: "timed_out", session_usage: tokens(700, 590, 70), turn_usage: tokens(50, 40, 5) }),
    meta(6, { usage: tokens(20, 0, 2) }),
    meta(7, { status: "failed", usage: tokens(999, 0, 99), turn_usage: tokens(30, 15, 3) }),
    meta(8, { session_usage: tokens(1000, 900, 100) }),
    meta(9, { status: "running", usage: tokens(999, 0, 99) }),
  ]);
  assert.deepEqual(trend, { turns_sampled: 5, avg_duration_ms: 400, last_input_tokens: 30,
    last_uncached_input_tokens: 15, last_output_tokens: 3, recent_cache_hit_rate: 255 / 400 });
});

test("watch footer labels per-turn, legacy and session-only cache rates honestly", async (t) => {
  const f = fixture(t), output: string[] = [];
  t.mock.method(console, "log", (line: string) => { output.push(line); });
  const cases: [Partial<JobMeta>, string][] = [
    [{ usage: tokens(1000, 900, 100), session_usage: tokens(1000, 900, 100), turn_usage: tokens(100, 40, 10) }, "Turn cache: 40.0%"],
    [{ usage: tokens(1000, 900, 100), session_usage: tokens(1000, 900, 100) }, "Session cache: 90.0%"],
    [{ usage: tokens(100, 25, 10) }, "Turn cache: 25.0%"],
    [{ usage: tokens(1000, 900, 100), turn_usage: tokens(100, 50, 10) }, "Turn cache: 50.0%"],
  ];
  for (const [index, [usage, expected]] of cases.entries()) {
    output.length = 0;
    const meta = usageMeta("footer-" + index, { cwd: f.cwd, conversation_id: "footer-" + index, ...usage });
    f.store.createRun(meta, "watch");
    assert.equal(await runWatch(f.config, meta.job_id, f.registry, { once: true }), 0);
    assert.ok(output.includes(expected), output.join("\n"));
    assert.equal(output.filter((line) => /^(Turn|Session) cache:/.test(line)).length, 1);
  }
});

test("live watch recomputes session totals from cached history and the current cumulative snapshot", { timeout: 5000 }, async (t) => {
  const f = fixture(t), output: string[] = [];
  f.store.createRun(usageMeta("old", { cwd: f.cwd, usage: tokens(100, 80, 10),
    session_usage: tokens(100, 80, 10), turn_usage: tokens(100, 80, 10) }), "old");
  let current = usageMeta("live-usage", { cwd: f.cwd, status: "running", created_at: new Date(1000).toISOString(),
    usage: tokens(200, 160, 20), session_usage: tokens(200, 160, 20), turn_usage: tokens(100, 80, 10) });
  f.store.createRun(current, "live");
  t.mock.method(console, "log", (line: string) => { output.push(line); });
  const query = t.mock.method(RunStore.prototype, "queryRuns");
  const watching = runWatch(f.config, current.job_id, f.registry, { once: true, pollIntervalMs: 10 });
  async function until(pattern: RegExp) {
    for (let i = 0; i < 100 && !output.some((line) => pattern.test(line)); i++) await delay(10);
    assert.ok(output.some((line) => pattern.test(line)), output.join("\n"));
  }
  try {
    await until(/\[hud\].*tokens=220\b/);
    current = { ...current, usage: tokens(250, 200, 25), session_usage: tokens(250, 200, 25),
      turn_usage: tokens(150, 120, 15), updated_at: new Date().toISOString() };
    f.store.writeMeta(current);
    await until(/\[hud\].*tokens=275\b/);
    assert.ok(query.mock.callCount() <= 2, "live status must use cached historical metas");
    assert.ok(!output.some((line) => /\[hud\].*tokens=(330|385)\b/.test(line)));
  } finally {
    f.store.writeMeta({ ...current, status: "completed" });
    assert.equal(await watching, 0);
  }
  assert.ok(output.includes("Turn cache: 80.0%"));
});

test("resumed launch persists the session predecessor after start and orphan recovery rejects stale usage", async (t) => {
  const f = fixture(t, true, "cumulative");
  const first = await f.manager.send({ cwd: f.cwd, message: "first" });
  f.emit(first, { type: "thread.started", thread_id: "paired" });
  f.emit(first, { type: "turn.completed", usage: tokens(100, 80, 10) });
  await f.finish(first);
  const conversation = first.conversation_id!, driver = f.registry.get("codex");
  const start = driver.start.bind(driver);
  t.mock.method(driver, "start", (request: WorkerRunRequest, callbacks: DriverCallbacks) => {
    if (request.resume) assert.notEqual(f.bindings.get(conversation)?.last_session_turn_job_id, request.jobId);
    return start(request, callbacks);
  });
  const interrupted = await f.manager.send({ cwd: f.cwd, message: "interrupted resume" });
  const launchBinding = f.bindings.get(conversation)!;
  const launchMeta = f.store.getMeta(interrupted.job_id)!;
  assert.equal(launchBinding.last_session_turn_job_id, interrupted.job_id);
  assert.equal(launchBinding.last_session_usage_job_id, first.job_id);
  // Release the test supervisor's locks, then restore the disk state left by an abrupt exit.
  await f.manager.cancel(interrupted.job_id);
  fs.rmSync(f.store.artifactPath(interrupted.job_id, "summary.json"), { force: true });
  f.bindings.set(launchBinding);
  f.store.writeMeta({ ...launchMeta, owner_pid: undefined, pid: undefined, pgid: undefined });
  const recovered = new JobManager(f.config, f.store, new BindingStore(f.config.bindingsFile), f.registry);
  t.after(() => recovered.shutdown(100));
  assert.equal(f.store.getMeta(interrupted.job_id)?.status, "failed");
  const next = await recovered.send({ cwd: f.cwd, message: "resume after crash" });
  f.emit(next, { type: "turn.completed", usage: tokens(170, 140, 17) });
  f.callbacks.get(next.job_id)!.onExit({ exitCode: 0, signal: null });
  const done = await recovered.wait(next.job_id, 3);
  assert.deepEqual(done.session_usage, tokens(170, 140, 17));
  assert.equal(done.turn_usage, undefined);
  assert.equal(f.bindings.get(conversation)?.last_session_turn_job_id, next.job_id);
});

test("a cold review preserves the paired predecessor and the next send's usage delta", async (t) => {
  const f = fixture(t, true, "cumulative");
  const first = await f.manager.send({ cwd: f.cwd, message: "first" });
  f.emit(first, { type: "thread.started", thread_id: "paired" });
  f.emit(first, { type: "turn.completed", usage: tokens(100, 80, 10) });
  await f.finish(first);
  const conversation = first.conversation_id!;
  const review = await f.manager.review({ cwd: f.cwd, freshSession: true });
  f.emit(review, { type: "thread.started", thread_id: "cold" });
  f.emit(review, { type: "turn.completed", usage: tokens(1000, 500, 100) });
  await f.finish(review);
  const binding = f.bindings.get(conversation)!;
  assert.equal(binding.latest_job_id, review.job_id);
  assert.equal(binding.last_session_turn_job_id, first.job_id);
  assert.equal(binding.last_session_usage_job_id, first.job_id);
  const next = await f.manager.send({ cwd: f.cwd, message: "paired follow-up" });
  assert.equal(next.parent_job_id, review.job_id);
  f.emit(next, { type: "turn.completed", usage: tokens(130, 100, 15) });
  assert.deepEqual((await f.finish(next)).turn_usage, tokens(30, 20, 5));
});

test("deleting pre-existing untracked data and ignoring its path does not re-add a scope warning", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.cwd, ".gitignore"), "# local files\n");
  await initGit(f.cwd);
  fs.writeFileSync(path.join(f.cwd, ".pgpass"), "temporary credentials\n");
  const job = await f.manager.send({ cwd: f.cwd, message: "cleanup", allowedPaths: [".gitignore"] });
  fs.unlinkSync(path.join(f.cwd, ".pgpass"));
  fs.appendFileSync(path.join(f.cwd, ".gitignore"), ".pgpass\n");
  f.emit(job, { type: "item.completed", item: { type: "file_change", status: "completed",
    changes: [{ path: ".pgpass", kind: "delete" }, { path: ".gitignore", kind: "update" }] } });
  const done = await f.finish(job);
  assert.deepEqual(done.git_evidence?.turn_changed_files, [".gitignore", ".pgpass"]);
  assert.deepEqual(done.git_evidence?.removed_untracked_files, [".pgpass"]);
  assert.deepEqual(done.git_evidence?.edited_ignored_files, [".pgpass"]);
  assert.deepEqual(done.git_evidence?.unexpected_changed_files, []);
});

test("24h cleanup preserves running records and waiters detect disappeared records and owners", { timeout: 15000 }, async (t) => {
  const f = fixture(t), waitDir = path.join(f.dir, "cleanup-wait"), bridge = new WaitBridge(waitDir);
  t.after(() => bridge.close());
  const jobsDir = path.join(waitDir, "jobs"), now = new Date().toISOString();
  const running = usageMeta("owned-running", { cwd: f.cwd, status: "running", created_at: now, updated_at: now });
  bridge.writeRunning(running);
  const ownedFile = path.join(jobsDir, running.job_id + ".json");
  const owner = JSON.parse(fs.readFileSync(ownedFile, "utf8"));
  fs.writeFileSync(ownedFile, JSON.stringify({ status: "completed" }));
  const otherRunning = path.join(jobsDir, "other-running.json"), terminal = path.join(jobsDir, "old-terminal.json");
  fs.writeFileSync(otherRunning, JSON.stringify({ status: "running" }));
  fs.writeFileSync(terminal, JSON.stringify({ job_id: "old-terminal", status: "completed" }));
  const ownHeartbeat = path.join(waitDir, owner.heartbeat_file), oldHeartbeat = path.join(waitDir, "supervisor-999999.hb");
  fs.writeFileSync(oldHeartbeat, "");
  const old = new Date(Date.now() - 3 * 86400_000);
  for (const file of [ownedFile, otherRunning, terminal, ownHeartbeat, oldHeartbeat]) fs.utimesSync(file, old, old);
  const future = Date.now() + 3 * 86400_000;
  const clock = t.mock.method(Date, "now", () => future);
  try { bridge.writeRunning({ ...running, job_id: "cleanup-trigger" }); }
  finally { clock.mock.restore(); }
  assert.ok(fs.existsSync(ownedFile));
  assert.ok(fs.existsSync(otherRunning));
  assert.equal(fs.existsSync(terminal), false);
  assert.ok(fs.existsSync(ownHeartbeat));
  assert.equal(fs.existsSync(oldHeartbeat), false);

  for (const deadOwner of [false, true]) {
    const jobId = deadOwner ? "lost-owner" : "lost-record";
    bridge.writeRunning({ ...running, job_id: jobId, phase: "reconnecting", current_activity: "waiting" });
    const recordFile = path.join(jobsDir, jobId + ".json");
    const heartbeatFile = path.join(waitDir, jobId + ".hb");
    fs.writeFileSync(heartbeatFile, "");
    const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
    fs.writeFileSync(recordFile, JSON.stringify({ ...record, heartbeat_file: jobId + ".hb" }));
    const child = spawn(process.execPath, [path.join(waitDir, "wait.mjs"), jobId],
      { stdio: ["ignore", "pipe", "pipe"] });
    t.after(() => child.kill());
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const closed = once(child, "close");
    for (let i = 0; i < 100 && !stderr.includes("phase=reconnecting"); i++) await delay(20);
    assert.match(stderr, /phase=reconnecting/);
    await delay(20);
    fs.unlinkSync(recordFile);
    if (deadOwner) fs.unlinkSync(heartbeatFile);
    assert.equal((await closed)[0], deadOwner ? 2 : 1);
    const result = JSON.parse(stdout);
    if (deadOwner) {
      assert.equal(result.status, "orphaned");
      assert.match(result.error, /Supervisor heartbeat expired/);
    } else {
      assert.equal(result.error, "Job file disappeared while waiting");
    }
  }
});
