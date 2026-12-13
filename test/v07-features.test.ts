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
import { buildCodexArgs, CodexExecDriver, filterReadOnlySafeArgs } from "../src/drivers/codex.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { isReconnectMessage, JsonlStreamParser } from "../src/drivers/jsonl-parser.js";
import { shellQuote } from "../src/drivers/shell-quote.js";
import { captureTurnBaseline, collectTurnDiffStat } from "../src/git/inspector.js";
import { JobManager, projectBriefForMcp } from "../src/jobs/manager.js";
import { WaitBridge } from "../src/jobs/wait-bridge.js";
import { createMcpServer } from "../src/mcp/server.js";
import { BindingStore } from "../src/store/binding-store.js";
import { isDarwinNativeProbeAvailable, readProcessIdentity, setDarwinBackendForTests } from "../src/store/file-lock.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const exec = promisify(execFile);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v07-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"), COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0" });
  const store = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const requests: WorkerRunRequest[] = [];
  let cb!: DriverCallbacks;
  let launchError = false;
  const driver: WorkerDriver = {
    name: "codex", capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ worker: "codex", ok: true }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(req, callbacks) {
      if (launchError) throw new Error("launch failed");
      cb = callbacks;
      requests.push(req);
      cb.onSpawned?.(undefined);
      return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
    },
  };
  registry.register(driver);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => { await manager.shutdown(100); fs.rmSync(dir, { recursive: true, force: true }); });
  return {
    dir, cwd, config, store, bindings, registry, manager, requests,
    get cb() { return cb; },
    failLaunch() { launchError = true; },
    emit(event: unknown) { cb.onStdoutLine(JSON.stringify(event)); },
    command(command: string, exit_code?: number) {
      cb.onStdoutLine(JSON.stringify({ type: exit_code === undefined ? "item.started" : "item.completed", item: { type: "command_execution", command, exit_code } }));
    },
    status(job: JobBrief) { return manager.status(job.job_id) as JobBrief; },
    async finish(job: JobBrief, exitCode = 0) {
      cb.onExit({ exitCode, signal: null });
      return manager.wait(job.job_id, 3);
    },
  };
}

async function initRepo(cwd: string) {
  await exec("git", ["init", "-q"], { cwd });
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "before\n");
  fs.writeFileSync(path.join(cwd, "unrelated.txt"), "before\n");
  await exec("git", ["add", "."], { cwd });
  await exec("git", ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "initial"], { cwd });
}

function fullBrief(): JobBrief {
  return { job_id: "bridge-job", worker: "codex", kind: "send", status: "completed", cwd: "/tmp",
    turn_number: 1, duration_ms: 10, commands_run: ["npm test"], last_message: "done", watch_command: "watch", artifacts_dir: "/tmp",
    git_evidence: { is_git_repo: true, branch: "main", changed_files: ["old.txt", "new.txt"], diff_stat: "repo-wide",
      turn_changed_files: ["new.txt"], turn_diff_stat: "new.txt | 1 +", unexpected_changed_files: [] } };
}

test("WaitBridge generates a standalone sandbox command and wakes with compact terminal JSON", async (t) => {
  const f = fixture(t);
  const job = await f.manager.send({ cwd: f.cwd, message: "work", waitSeconds: 0 });
  assert.equal(job.await_command, `${shellQuote(process.execPath)} ${shellQuote(path.join(f.config.waitDir!, "wait.mjs"))} ${job.job_id}`);
  const pending = exec("sh", ["-c", job.await_command!], { timeout: 5000 });
  await delay(100);
  f.command("npm test", 0);
  f.emit({ type: "item.completed", item: { type: "agent_message", text: "done" } });
  const completed = await f.finish(job);
  const { stdout } = await pending;
  assert.deepEqual(JSON.parse(stdout), JSON.parse(JSON.stringify(projectBriefForMcp(completed))));
  assert.equal(stdout, JSON.stringify(JSON.parse(stdout)) + "\n");
  const pretty = await exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), job.job_id, "--pretty", "--timeout", "2"], { timeout: 5000 });
  assert.equal(pretty.stdout, JSON.stringify(JSON.parse(stdout), null, 2) + "\n");
  assert.equal(JSON.parse(stdout).commands_run, undefined);
  assert.equal(fs.statSync(f.config.waitDir!).mode & 0o777, 0o700);
  assert.equal(fs.readdirSync(f.config.waitDir!).some((name) => name.endsWith(".tmp")), false);
});

test("wait.mjs handles a quoted path, missing records, timeouts, and dead supervisor exit 2", async (t) => {
  const f = fixture(t);
  const bridge = new WaitBridge(path.join(f.dir, "wait ' space"));
  const brief = fullBrief();
  bridge.writeTerminal(brief);
  const command = bridge.awaitCommand(brief.job_id);
  assert.ok(command);
  assert.equal(JSON.parse((await exec("sh", ["-c", command])).stdout).last_message, "done");
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid!;
  await once(child, "close");
  const file = path.join(f.config.waitDir!, "jobs", "dead.json");
  fs.writeFileSync(file, JSON.stringify({ job_id: "dead", status: "running", owner_pid: pid }));
  await assert.rejects(exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), "dead"]), (err: unknown) => {
    const result = err as { code: number; stdout: string };
    assert.equal(result.code, 2);
    assert.deepEqual(JSON.parse(result.stdout), { job_id: "dead", status: "orphaned", error: "Supervisor process exited before job finished" });
    return true;
  });
  await assert.rejects(exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), "missing", "--timeout", "0.01"]), (err: unknown) => {
    assert.equal((err as { code: number }).code, 124); return true;
  });
  await assert.rejects(exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), "missing"], { timeout: 7000 }), (err: unknown) => {
    const result = err as { code: number; stdout: string };
    assert.equal(result.code, 1); assert.match(JSON.parse(result.stdout).error, /5s/); return true;
  });
});

test("wait.mjs trusts fresh heartbeat across PID namespaces and exits 2 when heartbeat expires", async (t) => {
  const f = fixture(t);
  const hbPath = path.join(f.config.waitDir!, "supervisor-host.hb");
  fs.writeFileSync(hbPath, `${Date.now()}\n`);
  const jobFile = path.join(f.config.waitDir!, "jobs", "ns-job.json");
  // Simulate an unreachable host PID (isolated PID namespace) with a fresh heartbeat file.
  fs.writeFileSync(jobFile, JSON.stringify({
    job_id: "ns-job", status: "running", owner_pid: 999999999,
    heartbeat_file: "supervisor-host.hb", heartbeat_ttl_ms: 5000,
  }));
  const pending = exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), "ns-job"], { timeout: 5000 });
  await delay(150);
  fs.writeFileSync(jobFile, JSON.stringify({ job_id: "ns-job", status: "completed", brief: { job_id: "ns-job", status: "completed", last_message: "ok" } }));
  const { stdout } = await pending;
  assert.equal(JSON.parse(stdout).last_message, "ok");

  // Stale heartbeat triggers orphaned exit code 2.
  const oldTime = new Date(Date.now() - 10_000);
  fs.utimesSync(hbPath, oldTime, oldTime);
  fs.writeFileSync(path.join(f.config.waitDir!, "jobs", "stale-job.json"), JSON.stringify({
    job_id: "stale-job", status: "running", owner_pid: process.pid,
    heartbeat_file: "supervisor-host.hb", heartbeat_ttl_ms: 500,
  }));
  await assert.rejects(exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), "stale-job"]), (err: unknown) => {
    const result = err as { code: number; stdout: string };
    assert.equal(result.code, 2);
    assert.equal(JSON.parse(result.stdout).status, "orphaned");
    return true;
  });
});

test("compact projection keeps turn evidence without mutating full or older briefs", () => {
  const brief = fullBrief();
  assert.equal(projectBriefForMcp(brief, "full"), brief);
  const compact = projectBriefForMcp(brief);
  assert.equal(compact.commands_run, undefined);
  assert.equal(compact.git_evidence?.changed_files, undefined);
  assert.equal(compact.git_evidence?.diff_stat, undefined);
  assert.equal(compact.git_evidence?.repo_dirty_count, 2);
  assert.equal(compact.git_evidence?.turn_diff_stat, brief.git_evidence?.turn_diff_stat);
  assert.deepEqual(brief.commands_run, ["npm test"]);
  assert.equal(brief.git_evidence?.diff_stat, "repo-wide");
  for (const status of ["running", "failed", "cancelled", "timed_out"] as const) {
    const projected = projectBriefForMcp({ ...brief, status, commands_run: ["one", "two", "three", "x".repeat(300)] });
    assert.equal(projected.commands_run?.length, 3);
    assert.ok(projected.commands_run!.every((command) => command.length <= 120));
  }
});

test("native turn stats cover tracked, new and modified pre-existing untracked files", async (t) => {
  const f = fixture(t);
  await initRepo(f.cwd);
  fs.writeFileSync(path.join(f.cwd, "unrelated.txt"), "old dirty change\n");
  const baseline = await captureTurnBaseline(f.cwd);
  fs.writeFileSync(path.join(f.cwd, "tracked.txt"), "after\nextra\n");
  fs.writeFileSync(path.join(f.cwd, "new space.txt"), "new\n");
  fs.writeFileSync(path.join(f.cwd, "existing.txt"), "updated without saved preimage\n");
  const stats = await collectTurnDiffStat(f.cwd, baseline, ["tracked.txt", "new space.txt", "existing.txt"], { "existing.txt": "old signature" });
  assert.match(stats, /tracked\.txt/);
  assert.match(stats, /new space\.txt/);
  assert.match(stats, /modified pre-existing untracked: existing\.txt/);
  assert.doesNotMatch(stats, /unrelated\.txt/);
  const clipped = await collectTurnDiffStat(f.cwd, baseline, ["tracked.txt", "new space.txt"], {}, 40);
  assert.ok(clipped.length <= 40);
  assert.match(clipped, /truncated/);
  assert.equal(await collectTurnDiffStat(f.cwd, baseline, []), "");
});

test("manager persists full summary while MCP send/review/wait/status project compact or full", async (t) => {
  const f = fixture(t);
  await initRepo(f.cwd);
  const server = createMcpServer(f.manager);
  const client = new Client({ name: "v07", version: "0.7.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  const job = await call("worker_send", { cwd: f.cwd, message: "edit", permission_mode: "workspace-write", network_access: true, wait_seconds: 0 });
  assert.equal(f.requests[0].networkAccess, true);
  fs.writeFileSync(path.join(f.cwd, "tracked.txt"), "after\n");
  f.command("npm test", 0);
  await f.finish(job);
  const persisted = f.store.getSummary(job.job_id)!;
  assert.deepEqual(persisted.git_evidence?.changed_files, ["tracked.txt"]);
  assert.deepEqual(persisted.commands_run, ["npm test (exit 0)"]);
  assert.equal(persisted.git_evidence?.repo_dirty_count, 1);
  assert.match(persisted.git_evidence?.turn_diff_stat ?? "", /tracked\.txt/);
  const compact = await call("worker_wait", { job_id: job.job_id });
  assert.equal(compact.git_evidence.changed_files, undefined);
  assert.equal(compact.commands_run, undefined);
  assert.deepEqual((await call("worker_wait", { job_id: job.job_id, detail: "full" })).commands_run, persisted.commands_run);
  assert.equal((await call("worker_status", { job_id: job.job_id })).git_evidence.diff_stat, undefined);
  assert.deepEqual((await call("worker_status", { detail: "full" })).jobs[0].git_evidence.changed_files, ["tracked.txt"]);
  assert.equal((await call("worker_status", {})).jobs[0].commands_run, undefined);
  const inspected = await call("worker_inspect", { job_id: job.job_id, section: "summary" });
  assert.deepEqual(JSON.parse(inspected.content).git_evidence.changed_files, ["tracked.txt"]);
  // Complete synchronously through the manager, then verify both MCP send/review return paths.
  t.mock.method(f.manager, "send", async () => persisted);
  t.mock.method(f.manager, "review", async () => persisted);
  for (const name of ["worker_send", "worker_review"]) {
    const args = { cwd: f.cwd, message: "again" };
    assert.equal((await call(name, args)).commands_run, undefined);
    assert.deepEqual((await call(name, { ...args, detail: "full" })).commands_run, persisted.commands_run);
  }
});

test("JSONL reconnect errors are recoverable while turn.failed remains fatal", () => {
  const parser = new JsonlStreamParser();
  const reconnect = "Reconnecting... waiting for network (Connection failed: error sending request)";
  assert.equal(isReconnectMessage(reconnect), true);
  assert.equal(parser.parseLine(JSON.stringify({ type: "error", message: reconnect })).kind, "error");
  let snap = parser.getSnapshot();
  assert.equal(snap.turnFailed, false);
  assert.equal(snap.reconnectCount, 1);
  assert.equal(snap.lastReconnectError, reconnect);
  assert.deepEqual(snap.errors, []);
  assert.ok(snap.recentActivity.at(-1)?.includes("Reconnecting"));
  assert.equal(parser.parseLine('{"type":"error","message":"ordinary error"}').kind, "error");
  assert.equal(parser.parseLine('{"type":"turn.failed","error":{"message":"Connection failed permanently"}}').kind, "turn_failed");
  snap = parser.getSnapshot();
  assert.equal(snap.turnFailed, true);
  assert.equal(snap.reconnectCount, 1);
  assert.deepEqual(snap.errors, ["ordinary error", "Connection failed permanently"]);
});

test("manager phases classify commands, detect split stderr reconnects and clear on recovery", async (t) => {
  const f = fixture(t);
  const job = await f.manager.send({ cwd: f.cwd, message: "work", waitSeconds: 0 });
  assert.equal(f.status(job).phase, "preparing");
  for (const command of ["npm test", "pnpm test", "vitest run", "cargo test", "node --test test/a.js", "go test ./..."]) {
    f.command(command); assert.equal(f.status(job).phase, "testing");
    f.command(command, 0); assert.equal(f.status(job).phase, "thinking");
  }
  f.command("apply_patch patch"); assert.equal(f.status(job).phase, "editing");
  f.command("apply_patch patch", 0); assert.equal(f.status(job).phase, "thinking");
  f.command("git status"); assert.equal(f.status(job).phase, "executing");
  f.command("git status", 0); assert.equal(f.status(job).phase, "thinking");
  assert.equal(f.status(job).current_activity, "thinking");
  f.emit({ type: "error", message: "Reconnecting..." });
  assert.equal(f.status(job).phase, "reconnecting");
  assert.equal(f.status(job).reconnect_count, 1);
  assert.deepEqual(f.status(job).errors, undefined);
  f.cb.onStderrChunk("Reconnect");
  assert.equal(f.status(job).reconnect_count, 1);
  f.cb.onStderrChunk("ing... waiting for network\n");
  assert.equal(f.status(job).reconnect_count, 2);
  assert.match(f.status(job).last_error!, /waiting for network/);
  const record = JSON.parse(fs.readFileSync(path.join(f.config.waitDir!, "jobs", `${job.job_id}.json`), "utf8"));
  assert.equal(record.phase, "reconnecting");
  for (const [type, phase] of [["reasoning", "thinking"], ["file_change", "editing"], ["agent_message", "responding"]]) {
    f.emit({ type: "item.completed", item: { type, text: "healthy", changes: type === "file_change" ? [{ path: "a" }] : undefined } });
    assert.equal(f.status(job).phase, phase);
    assert.equal(f.status(job).last_error, undefined);
  }
  f.emit({ type: "turn.completed" }); assert.equal(f.status(job).phase, "finalizing");
  const completed = await f.finish(job);
  assert.equal(completed.status, "completed");
  assert.equal(completed.phase, undefined);
  assert.equal(completed.reconnect_count, 2);
  assert.equal(completed.errors, undefined);
});

test("manager preserves fatal turn failure and falls back to reconnect reason on failed exit", async (t) => {
  const f = fixture(t);
  const fatal = await f.manager.send({ cwd: f.cwd, message: "fail", waitSeconds: 0 });
  f.emit({ type: "turn.failed", error: { message: "fatal failure" } });
  const failed = await f.finish(fatal);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "fatal failure");
  const job = await f.manager.send({ cwd: f.cwd, message: "disconnect", waitSeconds: 0 });
  f.emit({ type: "error", message: "Reconnecting... connection failed" });
  const disconnected = await f.finish(job, 1);
  assert.equal(disconnected.status, "failed");
  assert.deepEqual(disconnected.errors, ["Reconnecting... connection failed"]);
  assert.match(disconnected.error!, /connection failed/);
  const stderrJob = await f.manager.send({ cwd: f.cwd, message: "stderr", waitSeconds: 0 });
  f.cb.onStderrChunk("Reconnecting... error sending request");
  const stderrFailed = await f.finish(stderrJob, 1);
  assert.deepEqual(stderrFailed.errors, ["Reconnecting... error sending request"]);
  f.config.defaultTimeoutSeconds = 1;
  const timedJob = await f.manager.send({ cwd: f.cwd, message: "timeout", waitSeconds: 0 });
  f.emit({ type: "error", message: "Reconnecting... timeout pending" });
  const timed = await f.manager.wait(timedJob.job_id, 3);
  assert.equal(timed.status, "timed_out");
  assert.deepEqual(timed.errors, ["Reconnecting... timeout pending"]);
  assert.match(timed.error!, /Timed out after 1s/);
});

test("network opt-in is workspace-only and read-only sanitizer covers config flag forms", () => {
  const req: WorkerRunRequest = { jobId: "network", kind: "send", cwd: "/tmp/cc-v07-absent", prompt: "test", permissionMode: "workspace-write", networkAccess: true, extraArgs: [] };
  assert.ok(buildCodexArgs(req).includes("sandbox_workspace_write.network_access=true"));
  assert.ok(!buildCodexArgs({ ...req, networkAccess: false }).includes("sandbox_workspace_write.network_access=true"));
  assert.ok(!buildCodexArgs({ ...req, permissionMode: "inherit" }).includes("sandbox_workspace_write.network_access=true"));
  const readOnly = { ...req, permissionMode: "read-only" as const };
  assert.throws(() => buildCodexArgs(readOnly), /network_access is not allowed in read-only mode/);
  assert.throws(() => new CodexExecDriver("unused").start(readOnly, {} as DriverCallbacks), /network_access is not allowed/);
  const expr = "sandbox_workspace_write.network_access=true";
  for (const args of [["-c", expr], ["--config", expr], [`-c${expr}`], [`-c=${expr}`], [`--config=${expr}`]]) {
    assert.deepEqual(filterReadOnlySafeArgs([...args, "--json"]), ["--json"]);
    assert.throws(() => buildCodexArgs({ ...readOnly, networkAccess: false, extraArgs: args }), /read-only/);
  }
  assert.deepEqual(filterReadOnlySafeArgs(["-c", "sandbox_workspace_write.network_access=false"]), ["-c", "sandbox_workspace_write.network_access=false"]);
  assert.equal(loadConfig({}).defaultWorkspaceNetwork, false);
  assert.equal(loadConfig({ COMMANDCODEX_WORKSPACE_NETWORK: "true" }).defaultWorkspaceNetwork, true);
});

test("manager applies workspace network default and explicit false override", async (t) => {
  const f = fixture(t);
  f.config.defaultWorkspaceNetwork = true;
  for (const [permissionMode, networkAccess, expected] of [
    ["workspace-write", undefined, true], ["workspace-write", false, false], ["read-only", undefined, undefined],
  ] as const) {
    const job = await f.manager.send({ cwd: f.cwd, message: "test", permissionMode, networkAccess, waitSeconds: 0 });
    assert.equal(f.requests.at(-1)!.networkAccess, expected);
    await f.finish(job);
  }
});

test("worker_wait uses configured zero default for active and orphaned jobs", async (t) => {
  const f = fixture(t);
  const job = await f.manager.send({ cwd: f.cwd, message: "hold", waitSeconds: 0 });
  const other = new JobManager(f.config, f.store, f.bindings, f.registry);
  for (const manager of [f.manager, other]) {
    const result = await Promise.race([manager.wait(job.job_id), delay(300).then(() => undefined)]);
    assert.equal(result?.status, "running");
    assert.ok(result?.await_command);
  }
  await f.finish(job);
});

test("launch rollback and orphan cancellation publish terminal bridge records", async (t) => {
  const f = fixture(t);
  f.failLaunch();
  await assert.rejects(f.manager.send({ cwd: f.cwd, message: "fail" }), /launch failed/);
  const failed = f.store.listRuns(1)[0];
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.config.waitDir!, "jobs", `${failed.job_id}.json`), "utf8")).status, "failed");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const closed = once(child, "close");
  let childExited = false;
  child.once("exit", () => { childExited = true; });
  t.after(() => {
    setDarwinBackendForTests(undefined);
    try { child.kill("SIGKILL"); } catch {}
  });
  const childPid = child.pid!;
  const injectedDarwinBackend = process.platform === "darwin" && !isDarwinNativeProbeAvailable();
  if (injectedDarwinBackend) {
    const startUsec = 1_700_000_010_123_456;
    setDarwinBackendForTests({
      readBootId: () => "1700000001",
      queryNative: (kind, id) => {
        if (id !== childPid) return undefined;
        let alive = !childExited;
        if (alive) {
          try { process.kill(childPid, 0); } catch { alive = false; }
        }
        if (!alive) return kind === "process" ? { exists: false } : [];
        return kind === "process" ? { exists: true, state: "S", startUsec } : [{ state: "S", startUsec }];
      },
    });
  }
  const meta = { ...failed, job_id: "orphan-cancel", status: "running" as const, owner_pid: process.pid, pid: childPid, pgid: childPid, pid_identity: readProcessIdentity(childPid) };
  f.store.createRun(meta, "cancel");
  const other = new JobManager(f.config, f.store, f.bindings, f.registry);
  let cancelled: JobBrief;
  let signal: NodeJS.Signals | null;
  try {
    [cancelled, [, signal]] = await withTimeout(
      Promise.all([other.cancel(meta.job_id), closed as Promise<[number | null, NodeJS.Signals | null]>]),
      4000,
      "orphan-cancel",
    );
  } finally {
    if (injectedDarwinBackend) setDarwinBackendForTests(undefined);
    try { child.kill("SIGKILL"); } catch {}
  }
  assert.ok(signal === "SIGTERM" || signal === "SIGKILL");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.config.waitDir!, "jobs", `${meta.job_id}.json`), "utf8")).status, "cancelled");
});

test("bridge setup and write failures log diagnostics without failing a job", async (t) => {
  const f = fixture(t);
  const blocked = path.join(f.dir, "not-a-directory");
  fs.writeFileSync(blocked, "blocked");
  const errors: unknown[][] = [];
  const logger = t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
  const manager = new JobManager({ ...f.config, waitDir: blocked }, f.store, f.bindings, f.registry);
  const job = await manager.send({ cwd: f.cwd, message: "work", waitSeconds: 0 });
  assert.equal(job.await_command, undefined);
  f.cb.onExit({ exitCode: 0, signal: null });
  assert.equal((await manager.wait(job.job_id, 3)).status, "completed");
  logger.mock.restore();
  assert.equal(errors.length, 1);
});
