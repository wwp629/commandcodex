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
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runDoctor, runGc } from "../src/cli/watch.js";
import { DEFAULT_EXECUTOR_CHARTER, loadConfig } from "../src/config.js";
import { buildCodexArgs, CodexExecDriver } from "../src/drivers/codex.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { GenericExecDriver } from "../src/drivers/generic.js";
import { shellQuote } from "../src/drivers/shell-quote.js";
import { collectWorkspaceSnapshot, fingerprintSnapshot } from "../src/git/inspector.js";
import { formatTurnContract, JobManager, parseReviewResult, projectBriefForMcp, type ReviewInput, type SendInput } from "../src/jobs/manager.js";
import { createMcpServer } from "../src/mcp/server.js";
import { BindingStore } from "../src/store/binding-store.js";
import { acquireFileLock, adoptFileLock, isProcessAlive, isProcessGroupAlive, readProcessIdentity } from "../src/store/file-lock.js";
import { RunStore, truncateHeadAtBoundary } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, JobMeta, TokenUsage, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const exec = promisify(execFile);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tokens = (input_tokens: number, cached_input_tokens: number, output_tokens: number): TokenUsage =>
  ({ input_tokens, cached_input_tokens, output_tokens });

function fixture(t: TestContext, envOverrides: Record<string, string> = {}, usageMode?: "cumulative" | "turn") {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v12-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
    ...envOverrides,
  });
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const callbacks = new Map<string, DriverCallbacks>();
  const requests: WorkerRunRequest[] = [];
  const driver: WorkerDriver = {
    name: "codex",
    capabilities: { resume: true, readOnly: true, images: true, usageMode },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(req, cb) {
      requests.push(req);
      callbacks.set(req.jobId, cb);
      cb.onSpawned?.(undefined);
      return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
    },
  };
  registry.register(driver);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => {
    await manager.shutdown(100);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return {
    dir, cwd, config, store, bindings, registry, manager, callbacks, requests,
    emit(job: JobBrief, event: unknown) { callbacks.get(job.job_id)!.onStdoutLine(JSON.stringify(event)); },
    status(job: JobBrief) { return manager.status(job.job_id) as JobBrief; },
    async finish(job: JobBrief, exitCode = 0) {
      callbacks.get(job.job_id)!.onExit({ exitCode, signal: null });
      return manager.wait(job.job_id, 3);
    },
  };
}

function storeJob(f: ReturnType<typeof fixture>, jobId: string, overrides: Partial<JobMeta> = {}): JobMeta {
  const now = new Date().toISOString();
  const meta: JobMeta = {
    job_id: jobId, cwd: f.cwd, kind: "send", worker: "codex", status: "running", turn_number: 1,
    permission_mode: "inherit", read_only: false, created_at: now, updated_at: now, ...overrides,
  };
  f.store.createRun(meta, "fixture");
  return meta;
}

function createGateCodexScript(dir: string): string {
  const scriptPath = path.join(dir, "gate-codex.mjs");
  const script = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", async () => {
  const isResume = args.includes("resume");
  const sessionId = isResume ? args[args.length - 2] : "sess-detached-1";
  console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
  console.log(JSON.stringify({ type: "turn.started" }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "pytest tests/sim.py", exit_code: 0 } }));
  const gateMatch = /GATE=([^\\s]+)/.exec(input);
  if (gateMatch) {
    const gateFile = gateMatch[1];
    while (!fs.existsSync(gateFile)) {
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  const cancelMatch = /CANCEL_DIR=([^\\s]+)/.exec(input);
  if (cancelMatch) {
    const cancelDir = cancelMatch[1];
    const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); process.send("ready"); setTimeout(() => {}, 12000);'], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    await once(child, "message");
    child.disconnect();
    child.unref();
    const keepAlive = setInterval(() => {}, 1000);
    process.once("SIGTERM", async () => {
      console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 123 } }));
      while (!fs.existsSync(path.join(cancelDir, "exit.gate"))) {
        await new Promise((r) => setTimeout(r, 20));
      }
      clearInterval(keepAlive);
    });
    fs.writeFileSync(path.join(cancelDir, "descendant.pid"), String(child.pid));
    return;
  }
  console.log(JSON.stringify({
    type: "item.completed",
    item: { id: "m1", type: "agent_message", text: (isResume ? "RESUMED:" : "NEW:") + input.trim() }
  }));
  console.log(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: isResume ? 150 : 100, cached_input_tokens: isResume ? 100 : 60, output_tokens: isResume ? 15 : 10 }
  }));
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

async function connectMcp(env: Record<string, string>) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(import.meta.dirname, "../..", "dist/index.js"), "mcp"],
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "v12-test-client", version: "1.2.0" });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    return { res, body };
  };
  return {
    client,
    transport,
    call,
    async close() {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    },
  };
}

test("detached job survives MCP server restart, keeps wait.mjs alive, re-attaches via new MCP, and releases locks cleanly", { timeout: 20000 }, async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v12-detach-")));
  const repoDir = path.join(dir, "repo");
  const waitDir = path.join(dir, "wait");
  const gateFile = path.join(dir, "release.gate");
  fs.mkdirSync(repoDir);
  const workerBin = createGateCodexScript(dir);
  const baseProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  const relative = (file: string) => path.relative(process.cwd(), file);
  const mcpEnv: Record<string, string> = {
    ...baseProcessEnv,
    COMMANDCODEX_HOME: relative(dir),
    COMMANDCODEX_RUNS_DIR: relative(path.join(dir, "runs")),
    COMMANDCODEX_BINDINGS_FILE: relative(path.join(dir, "bindings.json")),
    COMMANDCODEX_CONFIG_FILE: relative(path.join(dir, "config.json")),
    COMMANDCODEX_GUARD_DIR: relative(path.join(dir, "guards")),
    COMMANDCODEX_WAIT_DIR: relative(waitDir),
    COMMANDCODEX_CODEX_BIN: relative(workerBin),
    COMMANDCODEX_WORKERS_FILE: relative(path.join(dir, "absent.json")),
    COMMANDCODEX_WORKERS_JSON: "",
    COMMANDCODEX_EXECUTOR_CHARTER: "off",
    COMMANDCODEX_DETACH_JOBS: "true",
  };
  const config = loadConfig(mcpEnv);
  assert.equal(config.runsDir, path.join(dir, "runs"));
  assert.equal(config.bindingsFile, path.join(dir, "bindings.json"));
  assert.equal(config.waitDir, waitDir);
  assert.equal(config.codexBin, workerBin);
  assert.equal(config.workersFile, path.join(dir, "absent.json"));
  let trackedRunnerPid: number | undefined;
  let trackedWorkerPid: number | undefined;
  t.after(() => {
    for (const pid of [trackedWorkerPid, trackedRunnerPid]) {
      if (pid && isProcessAlive(pid)) {
        try { process.kill(-pid, "SIGKILL"); } catch {}
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const mcp1 = await connectMcp(mcpEnv);
  const { body: running } = await mcp1.call("worker_send", {
    conversation_id: "marathon",
    cwd: repoDir,
    message: `GATE=${gateFile} run ablation`,
    async: true,
  });
  assert.equal(running.status, "running");
  assert.ok(running.await_command.startsWith(shellQuote(process.execPath) + " "));

  // Start wait.mjs BEFORE restarting MCP server 1.
  const waiter = exec("sh", ["-c", running.await_command], { timeout: 15000 });

  // Wait briefly for the detached runner to spawn the worker and log its first command.
  const metaPath = path.join(dir, "runs", running.job_id, "meta.json");
  let meta: Record<string, any> = {};
  for (let i = 0; i < 60; i++) {
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (meta.pid && meta.runner_pid) break;
    await delay(50);
  }
  trackedRunnerPid = meta.runner_pid;
  trackedWorkerPid = meta.pid;
  assert.ok(trackedRunnerPid && isProcessAlive(trackedRunnerPid));
  assert.ok(trackedWorkerPid && isProcessAlive(trackedWorkerPid));

  // Shut down MCP server 1 (simulating host AGY restart).
  await mcp1.close();
  await delay(150);
  assert.equal(isProcessAlive(trackedRunnerPid), true, "detached runner must survive MCP exit");
  assert.equal(isProcessAlive(trackedWorkerPid), true, "worker process must survive MCP exit");

  // Start a fresh MCP server 2 and re-attach to the running job.
  const mcp2 = await connectMcp(mcpEnv);
  t.after(() => mcp2.close());

  const { body: liveStatus } = await mcp2.call("worker_status", { job_id: running.job_id });
  assert.equal(liveStatus.status, "running");
  assert.equal(liveStatus.await_command, running.await_command);
  assert.ok(liveStatus.commands_run?.some((c: string) => c.includes("pytest tests/sim.py")), JSON.stringify(liveStatus));

  // Busy guard still protects the workspace/conversation across restart.
  const { res: busyRes, body: busyBody } = await mcp2.call("worker_send", {
    conversation_id: "marathon",
    cwd: repoDir,
    message: "competing turn",
    async: true,
  });
  assert.equal(busyRes.isError, true);
  assert.match(busyBody.error, /active turn/);

  // Release the gate so the worker finishes cleanly.
  fs.writeFileSync(gateFile, "go\n");
  const [{ stdout: waitStdout }, { body: waited }] = await Promise.all([
    waiter,
    mcp2.call("worker_wait", { job_id: running.job_id, wait_seconds: 10 }),
  ]);

  const waitBrief = JSON.parse(waitStdout);
  assert.equal(waitBrief.status, "completed");
  assert.equal(waited.status, "completed");
  assert.equal(waited.session_id, "sess-detached-1");
  assert.equal(waited.turn_number, 1);
  assert.equal(waited.resumed_session, false);
  assert.match(waited.last_message, /run ablation/);

  // Immediately send Turn 2 on MCP server 2 to verify lock release and session resume.
  const { body: turn2 } = await mcp2.call("worker_send", {
    conversation_id: "marathon",
    cwd: repoDir,
    message: "follow-up turn",
    wait_seconds: 10,
  });
  assert.equal(turn2.status, "completed");
  assert.equal(turn2.turn_number, 2);
  assert.equal(turn2.resumed_session, true);
  assert.equal(turn2.session_id, "sess-detached-1");
  assert.deepEqual(turn2.turn_usage, tokens(50, 40, 5));
});

test("a peer MCP started before the job keeps cancellation pending until the worker and its descendants exit", {
  timeout: 15000, skip: process.platform === "win32",
}, async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v12-detach-cancel-")));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir);
  const workerBin = createGateCodexScript(dir);
  const baseProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  const mcpEnv: Record<string, string> = {
    ...baseProcessEnv,
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_RUNS_DIR: path.join(dir, "runs"),
    COMMANDCODEX_BINDINGS_FILE: path.join(dir, "bindings.json"),
    COMMANDCODEX_CONFIG_FILE: path.join(dir, "config.json"),
    COMMANDCODEX_GUARD_DIR: path.join(dir, "guards"),
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_CODEX_BIN: workerBin,
    COMMANDCODEX_WORKERS_FILE: path.join(dir, "absent.json"),
    COMMANDCODEX_WORKERS_JSON: "",
    COMMANDCODEX_EXECUTOR_CHARTER: "off",
    COMMANDCODEX_DETACH_JOBS: "true",
  };
  let trackedRunnerPid: number | undefined;
  let trackedWorkerPid: number | undefined;
  t.after(() => {
    for (const pid of [trackedWorkerPid, trackedRunnerPid]) {
      if (pid && isProcessGroupAlive(pid)) {
        try { process.kill(-pid, "SIGKILL"); } catch {}
      }
      if (pid && isProcessAlive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const mcp1 = await connectMcp(mcpEnv);
  t.after(() => mcp1.close());
  const mcp2 = await connectMcp(mcpEnv);
  t.after(() => mcp2.close());
  const { body: stuck } = await mcp1.call("worker_send", {
    conversation_id: "cancel-pair",
    cwd: repoDir,
    message: `CANCEL_DIR=${dir}`,
    async: true,
  });
  const store = new RunStore(path.join(dir, "runs"));
  const descendantFile = path.join(dir, "descendant.pid");
  for (let i = 0; i < 60; i++) {
    const meta = store.getMeta(stuck.job_id);
    trackedRunnerPid = meta?.runner_pid;
    trackedWorkerPid = meta?.pid;
    if (trackedWorkerPid && trackedRunnerPid && fs.existsSync(descendantFile)) break;
    await delay(50);
  }
  assert.ok(trackedRunnerPid && isProcessAlive(trackedRunnerPid));
  assert.ok(trackedWorkerPid && isProcessAlive(trackedWorkerPid));
  const descendantPid = Number(fs.readFileSync(descendantFile, "utf8"));
  assert.equal(isProcessAlive(descendantPid), true);

  await mcp1.close();

  const cancellation = mcp2.call("worker_cancel", { job_id: stuck.job_id });
  let afterSignal: JobMeta | undefined;
  for (let i = 0; i < 80; i++) {
    afterSignal = store.getMeta(stuck.job_id);
    if (afterSignal?.usage?.input_tokens === 123) break;
    await delay(20);
  }
  const workerStillRunning = isProcessAlive(trackedWorkerPid);
  const summaryBeforeExit = store.getSummary(stuck.job_id);
  fs.writeFileSync(path.join(dir, "exit.gate"), "");
  const { body: cancelled } = await cancellation;
  assert.equal(afterSignal?.usage?.input_tokens, 123, "worker output was persisted after SIGTERM");
  assert.equal(workerStillRunning, true);
  assert.equal(afterSignal?.status, "running");
  assert.equal(afterSignal?.error, undefined);
  assert.equal(summaryBeforeExit, undefined);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(isProcessAlive(trackedWorkerPid), false);
  assert.equal(isProcessAlive(descendantPid), false);
  assert.equal(isProcessGroupAlive(trackedWorkerPid), false);
  assert.equal(isProcessAlive(trackedRunnerPid), false);
  assert.deepEqual(fs.readdirSync(path.join(store.runsDir, ".locks")), []);

  // Follow-up turn succeeds immediately and gets a strictly higher turn_number.
  const { body: recovered } = await mcp2.call("worker_send", {
    conversation_id: "cancel-pair",
    cwd: repoDir,
    message: "after cancel",
    wait_seconds: 10,
  });
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.turn_number, 2);
});

test("cancel, shutdown, and both timeouts persist their status only after the worker exits", { timeout: 7000 }, async (t) => {
  const cases = [
    { cause: "cancel", options: {}, status: "cancelled", error: /Cancelled by supervisor/ },
    { cause: "shutdown", options: {}, status: "cancelled", error: /Server shutting down/ },
    { cause: "timeout", options: { timeoutSeconds: 1 }, status: "timed_out", error: /^Timed out after 1s$/ },
    { cause: "idle", options: { idleTimeoutSeconds: 0.05 }, status: "timed_out", error: /of inactivity/ },
  ];
  for (const { cause, options, status, error } of cases) {
    const f = fixture(t);
    const driver = f.registry.get("codex");
    let stopRequested = false;
    f.registry.register({
      ...driver,
      start(req, cb) {
        const handle = driver.start(req, cb);
        return { ...handle, cancel: () => { stopRequested = true; } };
      },
    });
    const running = await f.manager.send({ cwd: f.cwd, message: cause, ...options });
    const cancel = cause === "cancel" ? f.manager.cancel(running.job_id) : undefined;
    const shutdown = cause === "shutdown" ? f.manager.shutdown(1000) : undefined;
    for (let i = 0; i < 150 && !stopRequested; i++) await delay(20);
    assert.equal(stopRequested, true, cause);

    f.emit(running, { type: "turn.completed", usage: tokens(12, 0, 1) });
    const persisted = f.store.getMeta(running.job_id);
    assert.equal(persisted?.usage?.input_tokens, 12, cause);
    assert.equal(persisted?.status, "running", cause);
    assert.equal(persisted?.error, undefined, cause);
    assert.equal(f.store.getSummary(running.job_id), undefined, cause);

    f.callbacks.get(running.job_id)!.onExit({ exitCode: null, signal: "SIGTERM" });
    const done = await f.manager.wait(running.job_id, 3);
    await Promise.all([cancel, shutdown]);
    assert.equal(done.status, status, cause);
    assert.match(done.error ?? "", error);
    assert.equal(f.store.getMeta(running.job_id)?.status, status, cause);
  }
});

test("relative programmatic config reaches the runner, including worker config and lock paths", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const relative = (file: string) => path.relative(process.cwd(), file);
  const fromHome = loadConfig({ COMMANDCODEX_HOME: relative(f.dir) });
  assert.equal(fromHome.runsDir, f.config.runsDir);
  assert.equal(fromHome.bindingsFile, f.config.bindingsFile);
  assert.equal(fromHome.workersFile, f.config.workersFile);
  assert.equal(fromHome.codexBin, "codex");

  const worker = {
    name: "relative-worker", command: process.execPath,
    args: ["-e", 'console.log(JSON.stringify({ type: "thread.started", thread_id: "relative-session" }))'],
  };
  fs.writeFileSync(f.config.workersFile!, JSON.stringify([worker]));
  f.registry.register(new GenericExecDriver(worker));
  const config = {
    ...f.config,
    runsDir: relative(f.config.runsDir),
    bindingsFile: relative(f.config.bindingsFile),
    waitDir: relative(f.config.waitDir!),
    workersFile: relative(f.config.workersFile!),
  };
  const manager = new JobManager(config, new RunStore(config.runsDir), new BindingStore(config.bindingsFile), f.registry, {
    detachedRunnerEntry: path.resolve(import.meta.dirname, "../..", "dist/index.js"),
  });
  t.after(() => manager.shutdown(100));
  const done = await manager.send({ cwd: f.cwd, conversationId: "relative", worker: worker.name, message: "run", waitSeconds: 5 });
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.equal(f.bindings.get("relative")?.session_id, "relative-session");
  const waiter = await exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), done.job_id, "--timeout", "3"]);
  assert.equal(JSON.parse(waiter.stdout).status, "completed");
  assert.deepEqual(fs.readdirSync(path.join(f.config.runsDir, ".locks")), []);
});

test("detached runner appends a real bootstrap failure to the job stderr artifact", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const worker = "missing-from-runner-registry";
  f.registry.register({ ...f.registry.get("codex"), name: worker });
  const createRun = f.store.createRun.bind(f.store);
  t.mock.method(f.store, "createRun", (meta: JobMeta, prompt: string) => {
    createRun(meta, prompt);
    fs.appendFileSync(f.store.artifactPath(meta.job_id, "stderr.log"), "existing stderr\n");
  });
  const manager = new JobManager({ ...f.config, workersJson: "[]" }, f.store, f.bindings, f.registry, {
    detachedRunnerEntry: path.resolve(import.meta.dirname, "../..", "dist/index.js"),
  });
  t.after(() => manager.shutdown(100));
  const failed = await manager.send({ cwd: f.cwd, worker, message: "fail during runner setup", waitSeconds: 5 });
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /Unknown worker driver "missing-from-runner-registry"/);
  const { stdout: waitOut } = await exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), failed.job_id], { timeout: 3000 });
  const waitBrief = JSON.parse(waitOut);
  assert.equal(waitBrief.status, "failed");
  assert.match(waitBrief.error ?? "", /Unknown worker driver "missing-from-runner-registry"/);
  const stderr = fs.readFileSync(f.store.artifactPath(failed.job_id, "stderr.log"), "utf8");
  assert.match(stderr, /^existing stderr\nError: Unknown worker driver "missing-from-runner-registry"/);
});

test("a Linux zombie-only group no longer reserves its file lock", {
  skip: process.platform !== "linux", timeout: 6000,
}, async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v12-zombie-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const exited = once(child, "exit");
  try {
    const pid = child.pid;
    assert.ok(pid);
    assert.equal(isProcessGroupAlive(pid), true);
    child.kill("SIGKILL");
    const deadline = Date.now() + 3000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    // Keep libuv from reaping the child until the lock contender has inspected it.
    while (Date.now() < deadline && isProcessAlive(pid)) Atomics.wait(wait, 0, 0, 5);
    assert.match(fs.readFileSync(`/proc/${pid}/stat`, "utf8"), /\) Z /);
    assert.doesNotThrow(() => process.kill(-pid, 0));
    assert.equal(isProcessGroupAlive(pid), false);
    for (const invalid of [undefined, 0, -pid, 1.5]) assert.equal(isProcessGroupAlive(invalid), false);

    const file = path.join(dir, "zombie.lock");
    fs.writeFileSync(file, JSON.stringify({ pid, worker_pid: pid, token: "old" }));
    const reclaimed = acquireFileLock(file, 0);
    assert.notEqual(reclaimed.token, "old");
    reclaimed.release();
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
});

test("stale lock reclamation serializes contenders and recovers an expired reclaim guard", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v12-reclaim-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "held.lock");
  const guard = `${file}.reclaim`;
  fs.writeFileSync(file, JSON.stringify({ pid: 2147483647, token: "stale" }));
  fs.writeFileSync(guard, JSON.stringify({ pid: process.pid, pid_identity: readProcessIdentity(process.pid) }));
  assert.throws(() => acquireFileLock(file, 0), /Resource is busy/);
  const expired = new Date(Date.now() - 6000);
  fs.utimesSync(guard, expired, expired);
  assert.throws(() => acquireFileLock(file, 0), /Resource is busy/);
  fs.writeFileSync(guard, "{incomplete");
  fs.utimesSync(guard, expired, expired);

  const rename = fs.renameSync;
  let attempted = false;
  let blocked: unknown;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (from === file && !attempted) {
      attempted = true;
      try { acquireFileLock(file, 0); }
      catch (err) { blocked = err; }
    }
    rename(from, to);
  });
  const owner = acquireFileLock(file, 0);
  assert.equal(attempted, true);
  assert.match(String(blocked), /Resource is busy/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).token, owner.token);
  assert.equal(fs.existsSync(guard), false);
  owner.release();
});

test("Linux PID reuse cannot hold a stale lease or signal the replacement process", {
  skip: process.platform !== "linux", timeout: 8000,
}, async (t) => {
  const f = fixture(t);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(async () => { child.kill("SIGKILL"); await exited; });
  const pid = child.pid;
  const identity = readProcessIdentity(pid);
  assert.ok(pid && identity);
  const [boot, start] = identity.split(":");
  const reused = `${boot}:${Number(start) - 1}`;
  assert.equal(isProcessAlive(pid, identity), true);
  assert.equal(isProcessGroupAlive(pid, identity), true);
  for (const stale of [reused, `older-boot:${start}`]) {
    assert.equal(isProcessAlive(pid, stale), false);
    assert.equal(isProcessGroupAlive(pid, stale), false);
  }

  const file = path.join(f.dir, "reused.lock");
  fs.writeFileSync(file, JSON.stringify({ pid, pid_identity: reused, worker_pid: pid, worker_identity: reused, token: "old" }));
  const reclaimed = acquireFileLock(file, 0);
  assert.notEqual(reclaimed.token, "old");
  reclaimed.release();

  const meta = storeJob(f, "reused-pid", {
    owner_pid: pid, owner_identity: reused, runner_pid: pid, runner_identity: reused,
    pid, pgid: pid, pid_identity: reused,
  });
  const brief = await f.manager.cancel(meta.job_id);
  assert.equal(brief.status, "failed");
  assert.match(brief.error ?? "", /no longer alive/);
  assert.equal(isProcessAlive(pid, identity), true);
});

test("lock owner updates replace an intact file and a partial write leaves the old owner usable", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v12-atomic-lock-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "active.lock");
  const lock = acquireFileLock(file, 0);
  const readOwner = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const original = readOwner();
  const writeFile = fs.writeFileSync;
  const failure = t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, _data: string, options?: fs.WriteFileOptions) => {
    writeFile(target, "", options);
    throw new Error("partial lock write");
  });
  try { assert.throws(() => lock.transferTo(process.pid + 1), /partial lock write/); }
  finally { failure.mock.restore(); }
  assert.deepEqual(readOwner(), original);
  assert.deepEqual(fs.readdirSync(dir), ["active.lock"]);

  const renameFile = fs.renameSync;
  const oldOwners: typeof original[] = [];
  t.mock.method(fs, "renameSync", (temp: fs.PathLike, target: fs.PathLike) => {
    assert.equal(target, file);
    assert.equal(path.dirname(String(temp)), dir);
    assert.notEqual(temp, file);
    if (process.platform !== "win32") assert.equal(fs.statSync(temp).mode & 0o777, 0o600);
    oldOwners.push(readOwner());
    renameFile(temp, target);
  });
  const workerIdentity = readProcessIdentity(process.pid);
  const withWorker = { ...original, worker_pid: process.pid, ...(workerIdentity ? { worker_identity: workerIdentity } : {}) };
  const transferred = { ...withWorker, pid: 2147483647 };
  delete transferred.pid_identity;
  lock.setWorkerPid(process.pid);
  lock.transferTo(transferred.pid);
  const adopted = adoptFileLock(file, lock.token);
  assert.deepEqual(oldOwners, [original, withWorker, transferred]);
  assert.deepEqual(readOwner(), withWorker);
  assert.deepEqual(fs.readdirSync(dir), ["active.lock"]);
  adopted.release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("orphan reconciliation preserves terminal metadata committed after its first read", async (t) => {
  const f = fixture(t);
  const job = await f.manager.send({ cwd: f.cwd, message: "finishing" });
  const stale = { ...f.store.getMeta(job.job_id)!, owner_pid: undefined };
  const completed = await f.finish(job);
  const completedMeta = f.store.getMeta(job.job_id)!;
  const getMeta = f.store.getMeta.bind(f.store);
  for (const status of ["completed", "cancelled", "timed_out", "failed"] as const) {
    const terminalMeta = { ...completedMeta, status };
    const terminalSummary = { ...completed, status };
    f.store.writeMeta(stale);
    f.store.writeSummary(job.job_id, terminalSummary);
    let reads = 0;
    const mock = t.mock.method(f.store, "getMeta", (jobId: string) => {
      const snapshot = getMeta(jobId);
      if (++reads === 2) f.store.writeMeta(terminalMeta);
      return snapshot;
    });
    const recovered = new JobManager(f.config, f.store, f.bindings, f.registry);
    mock.mock.restore();
    await recovered.shutdown(100);
    assert.equal(reads, 3);
    assert.deepEqual(getMeta(job.job_id), terminalMeta);
    assert.equal(f.store.getSummary(job.job_id)?.status, status);
  }
});

test("wait, status, and session discover jobs launched after a peer started", { timeout: 7000 }, async (t) => {
  const f = fixture(t);
  const peers = Array.from({ length: 6 }, () => new JobManager(f.config, f.store, f.bindings, f.registry));
  t.after(async () => { await Promise.all(peers.map((peer) => peer.shutdown(100))); });
  const [waiter, statusPeer, sessionPeer, resetPeer, bindPeer, idPeer] = peers;
  const conversationId = "late-job";
  const job = await f.manager.send({ cwd: f.cwd, conversationId, message: "start after peers" });
  const progress: string[] = [];
  const waited = waiter.wait(job.job_id, 3, conversationId, (brief) => { progress.push(brief.status); });
  const status = statusPeer.status(undefined, 10, conversationId);
  assert.ok("jobs" in status);
  assert.equal(status.active_job_id, job.job_id);
  assert.equal(status.jobs[0].status, "running");
  assert.equal(sessionPeer.session({ action: "get", conversationId }).active_job_id, job.job_id);
  assert.throws(() => resetPeer.session({ action: "reset", conversationId }), /Cannot reset binding while job/);
  assert.throws(() => bindPeer.session({ action: "bind", conversationId, cwd: f.cwd, sessionId: "other" }), /Cannot rebind while job/);

  const interrupted = storeJob(f, "late-interrupted", { conversation_id: "other" });
  assert.equal((idPeer.status(interrupted.job_id) as JobBrief).status, "failed");
  assert.equal(f.store.getMeta(interrupted.job_id)?.current_activity, "interrupted");
  await f.finish(job);
  assert.equal((await waited).status, "completed");
  assert.deepEqual(progress, ["running"]);
});

test("orphan crash recovery persists commands_run, recent_activity (last 15), stderr_tail (last 15), and monotonic turn_number", async (t) => {
  const f = fixture(t, {}, "cumulative");
  const turn1 = await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "turn 1" });
  f.emit(turn1, { type: "thread.started", thread_id: "paired-mono" });
  f.emit(turn1, { type: "turn.completed", usage: tokens(100, 80, 10) });
  await f.finish(turn1);

  const turn2 = await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "turn 2 long ablation" });
  assert.equal(turn2.turn_number, 2);
  const cb2 = f.callbacks.get(turn2.job_id)!;
  for (let i = 1; i <= 18; i++) {
    cb2.onStdoutLine(JSON.stringify({
      type: "item.completed",
      item: { id: `cmd-${i}`, type: "command_execution", command: `python sim.py --case ${i}`, exit_code: i === 18 ? 1 : 0 },
    }));
  }
  cb2.onStdoutLine(JSON.stringify({ type: "error", message: "transient stream disconnect" }));
  cb2.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Completed 16/30 cases before disconnect" } }));
  for (let i = 1; i <= 20; i++) {
    cb2.onStderrChunk(`stderr line ${i}\n`);
  }

  // Snapshot the disk state left by an abrupt supervisor+worker death.
  const launchBinding = f.bindings.get("pair")!;
  const launchMeta = f.store.getMeta(turn2.job_id)!;
  await f.manager.cancel(turn2.job_id);
  f.bindings.set(launchBinding);
  f.store.writeMeta({ ...launchMeta, status: "running", owner_pid: undefined, pid: undefined, pgid: undefined });
  fs.rmSync(f.store.artifactPath(turn2.job_id, "summary.json"), { force: true });

  const recovered = new JobManager(f.config, f.store, new BindingStore(f.config.bindingsFile), f.registry);
  t.after(() => recovered.shutdown(100));

  const interrupted = recovered.status(turn2.job_id) as JobBrief;
  assert.equal(interrupted.status, "failed");
  assert.equal(interrupted.current_activity, "interrupted");
  assert.equal(interrupted.commands_run?.length, 8);
  assert.match(interrupted.commands_run![7], /python sim\.py --case 18 \(exit 1\)/);
  assert.equal(interrupted.recent_activity?.length, 15);
  assert.equal(interrupted.stderr_tail?.length, 15);
  assert.equal(interrupted.stderr_tail![0], "stderr line 6");
  assert.equal(interrupted.stderr_tail![14], "stderr line 20");
  assert.equal(interrupted.last_message, "Completed 16/30 cases before disconnect");
  assert.deepEqual(interrupted.errors, ["transient stream disconnect"]);

  const compact = projectBriefForMcp(interrupted, "compact");
  assert.equal(compact.commands_run?.length, 3);
  assert.equal(compact.stderr_tail?.length, 15);
  assert.equal(compact.recent_activity?.length, 15);

  // Recovery send MUST advance to turn_number 3 and link parent_job_id to turn 2 (never repeat turn_number 2).
  const turn3 = await recovered.send({ cwd: f.cwd, conversationId: "pair", message: "resume remaining cases" });
  assert.equal(turn3.turn_number, 3);
  assert.equal(turn3.parent_job_id, turn2.job_id);
  f.emit(turn3, { type: "turn.completed", usage: tokens(220, 180, 22) });
  f.callbacks.get(turn3.job_id)!.onExit({ exitCode: 0, signal: null });
  const done3 = await recovered.wait(turn3.job_id, 3);
  assert.equal(done3.turn_number, 3);
  assert.equal(done3.turn_usage, undefined);
  assert.deepEqual(done3.session_usage, tokens(220, 180, 22));
});

test("sandbox boundary notice injects only for restricted modes and stays silent for inherit and bypass", async (t) => {
  const f = fixture(t);
  const t1 = await f.manager.send({
    cwd: f.cwd,
    conversationId: "sandbox-pair",
    message: "turn1",
    permissionMode: "workspace-write",
    networkAccess: false,
  });
  f.emit(t1, { type: "thread.started", thread_id: "sess-sb" });
  await f.finish(t1);
  assert.ok(f.requests[0].prompt.startsWith(DEFAULT_EXECUTOR_CHARTER));
  assert.match(f.requests[0].prompt, /\[Sandbox environment: mode=workspace-write, writable_root=/);
  assert.match(f.requests[0].prompt, /network=disabled \(127\.0\.0\.1 bind fails with EPERM\)/);
  assert.doesNotMatch(f.requests[0].prompt, /loopback GPU/);
  assert.ok(f.requests[0].prompt.endsWith("turn1"));

  // Turn 2 keeps identical permissionMode and networkAccess -> no redundant notice.
  const t2 = await f.manager.send({
    cwd: f.cwd,
    conversationId: "sandbox-pair",
    message: "turn2",
    permissionMode: "workspace-write",
    networkAccess: false,
  });
  await f.finish(t2);
  assert.equal(f.requests[1].prompt, "turn2");

  // Turn 3 enables network -> injects updated boundary notice.
  const t3 = await f.manager.send({
    cwd: f.cwd,
    conversationId: "sandbox-pair",
    message: "turn3",
    permissionMode: "workspace-write",
    networkAccess: true,
  });
  await f.finish(t3);
  assert.match(f.requests[2].prompt, /^\[Sandbox environment updated: mode=workspace-write,.*network=enabled \(general \+ 127\.0\.0\.1 loopback\)/);
  assert.ok(f.requests[2].prompt.endsWith("turn3"));

  // Inherit and bypass modes stay noise-free (no sandbox notice injected).
  for (const permissionMode of ["inherit", "bypass"] as const) {
    const clean = fixture(t);
    const job = await clean.manager.send({
      cwd: clean.cwd,
      conversationId: `clean-${permissionMode}`,
      message: "full access work",
      permissionMode,
    });
    await clean.finish(job);
    assert.ok(clean.requests[0].prompt.startsWith(DEFAULT_EXECUTOR_CHARTER));
    assert.doesNotMatch(clean.requests[0].prompt, /\[Sandbox environment/);
  }

  // Charter disabled -> no sandbox notice injected.
  const raw = fixture(t, { COMMANDCODEX_EXECUTOR_CHARTER: "off" });
  const plain = await raw.manager.send({
    cwd: raw.cwd,
    conversationId: "raw-pair",
    message: "plain",
    permissionMode: "workspace-write",
    networkAccess: false,
  });
  await raw.finish(plain);
  assert.equal(raw.requests[0].prompt, "plain");
});

test("per-turn contract injects on fresh and resumed sends, validates via MCP, and never leaks into reviews", async (t) => {
  assert.equal(formatTurnContract({}), undefined);
  assert.equal(formatTurnContract({ acceptance_criteria: ["  "], verify_commands: [] }), undefined);
  const formatted = formatTurnContract({
    acceptance_criteria: ["movedF1 === 1.0", "StrictSR catches false positive"],
    verify_commands: ["pytest tests/test_spatial.py"],
    on_failure: "diagnose_and_fix",
  })!;
  assert.match(formatted, /^\[Turn contract\]/);
  assert.match(formatted, /- movedF1 === 1\.0/);
  assert.match(formatted, /- pytest tests\/test_spatial\.py/);
  assert.match(formatted, /On failure: diagnose_and_fix/);
  assert.match(formatted, /without stopping halfway.*no bureaucratic hedging/);
  assert.match(formatTurnContract({ on_failure: "report" })!, /On failure: report/);
  const longContract = formatTurnContract({
    acceptance_criteria: ["x".repeat(4100)],
    verify_commands: ["npm test"],
    on_failure: "report",
  })!;
  assert.match(longContract, /- npm test/);
  assert.match(longContract, /On failure: report/);
  assert.ok(formatTurnContract({ acceptance_criteria: ["x".repeat(5000)] }, 200)!.length <= 200);

  const f = fixture(t);
  const first = await f.manager.send({
    cwd: f.cwd,
    conversationId: "contract-pair",
    message: "fix geometry",
    allowedPaths: ["src/spatial.py"],
    acceptanceCriteria: ["movedF1 === 1.0"],
    verifyCommands: ["pytest -q"],
    onFailure: "diagnose_and_fix",
  });
  f.emit(first, { type: "thread.started", thread_id: "sess-contract" });
  await f.finish(first);
  assert.ok(f.requests[0].prompt.startsWith("[Scope guardrail: Only modify files within allowed_paths: src/spatial.py."));
  assert.match(f.requests[0].prompt, /\[Turn contract\]/);
  assert.match(f.requests[0].prompt, /movedF1 === 1\.0/);

  const second = await f.manager.send({
    cwd: f.cwd,
    conversationId: "contract-pair",
    message: "tune threshold",
    acceptanceCriteria: ["no threshold shadowing"],
    onFailure: "report",
  });
  await f.finish(second);
  assert.equal(f.requests[1].resume, true);
  assert.match(f.requests[1].prompt, /\[Turn contract\]/);
  assert.match(f.requests[1].prompt, /no threshold shadowing/);
  assert.match(f.requests[1].prompt, /On failure: report/);

  const review = await f.manager.review({ cwd: f.cwd, conversationId: "contract-pair" });
  await f.finish(review);
  assert.doesNotMatch(f.requests[2].prompt, /\[Turn contract\]/);
  assert.match(f.requests[2].prompt, /PRAGMATIC READ-ONLY CODE REVIEW/);

  const adversarialReview = await f.manager.review({ cwd: f.cwd, conversationId: "contract-pair", mode: "adversarial" });
  await f.finish(adversarialReview);
  assert.doesNotMatch(f.requests[3].prompt, /\[Turn contract\]/);
  assert.match(f.requests[3].prompt, /Degenerate parameters, mutually shadowing thresholds/);

  // MCP tool schema validation & forwarding.
  const calls: SendInput[] = [];
  const stubBrief: JobBrief = {
    job_id: "stub", cwd: f.cwd, worker: "codex", kind: "send", status: "running",
    turn_number: 1, duration_ms: 0, watch_command: "watch", artifacts_dir: f.dir, await_command: "wait",
  };
  t.mock.method(f.manager, "send", async (input: SendInput) => { calls.push(input); return stubBrief; });
  const server = createMcpServer(f.manager);
  const client = new Client({ name: "contract-mcp", version: "1.2.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  t.after(async () => { await client.close(); await server.close(); });

  const listed = await client.listTools();
  for (const name of ["worker_send", "worker_review"]) {
    const tool = listed.tools.find((item) => item.name === name)!;
    const props = tool.inputSchema.properties as Record<string, { anyOf?: Array<Record<string, unknown>> }>;
    for (const field of ["timeout_seconds", "idle_timeout_seconds"]) {
      assert.ok(Array.isArray(props[field]?.anyOf), `${name}.${field} should expose union schema`);
      assert.ok(props[field].anyOf!.some((b) => b.const === 0));
      assert.ok(props[field].anyOf!.some((b) => b.minimum === 10 && b.maximum === 86400));
    }
  }

  const bad = await client.callTool({
    name: "worker_send",
    arguments: { cwd: f.cwd, message: "bad", on_failure: "retry_forever" },
  });
  assert.equal(bad.isError, true);

  const good = await client.callTool({
    name: "worker_send",
    arguments: {
      cwd: f.cwd,
      message: "run",
      reasoning_effort: "max",
      acceptance_criteria: ["F1 >= 0.95"],
      verify_commands: ["npm test"],
      on_failure: "diagnose_and_fix",
    },
  });
  assert.notEqual(good.isError, true);
  assert.equal(calls.at(-1)?.reasoningEffort, "max");
  assert.deepEqual(calls.at(-1)?.acceptanceCriteria, ["F1 >= 0.95"]);
  assert.deepEqual(calls.at(-1)?.verifyCommands, ["npm test"]);
  assert.equal(calls.at(-1)?.onFailure, "diagnose_and_fix");
});

test("boundary-aware truncation preserves Markdown tables and links and surfaces last_message_file", async (t) => {
  // Paragraph boundary preferred in trailing 35%.
  const para = `${"A".repeat(420)}\n\n| case | score |\n| --- | --- |\n${"| c1 | 1.0 |\n".repeat(30)}`;
  const cutPara = truncateHeadAtBoundary(para, 500);
  assert.equal(cutPara.truncated, true);
  assert.equal(cutPara.content, "A".repeat(420));

  // Line boundary preserves complete Markdown table rows without slicing mid-row.
  const rows = Array.from({ length: 40 }, (_, i) => `| case-${i} | [trace-${i}](file:///tmp/case-${i}.json) | PASS |`);
  const table = rows.join("\n");
  const cutTable = truncateHeadAtBoundary(table, 600);
  assert.equal(cutTable.truncated, true);
  assert.ok(cutTable.content.length <= 600);
  assert.ok(cutTable.content.endsWith("| PASS |"), `Expected complete row, got tail: ${cutTable.content.slice(-40)}`);

  // Single long line with a Markdown link straddling maxChars avoids slicing inside [text](url).
  const singleLine = `${"Summary text ".repeat(35)}see [detailed report](https://example.com/long/path/to/report.md) for more`;
  const cutLink = truncateHeadAtBoundary(singleLine, 480);
  assert.equal(cutLink.truncated, true);
  assert.doesNotMatch(cutLink.content, /\[detailed/);
  assert.ok(cutLink.content.endsWith("see"));

  const earlyLink = `[report](https://example.test/[trace]/${"x".repeat(60)})`;
  assert.deepEqual(truncateHeadAtBoundary(`See ${earlyLink}`, 48), { content: "See", truncated: true });
  assert.deepEqual(truncateHeadAtBoundary(earlyLink, 48), { content: earlyLink.slice(0, 48), truncated: true });
  assert.deepEqual(truncateHeadAtBoundary(`See ${earlyLink} next`, 4 + earlyLink.length), {
    content: `See ${earlyLink}`, truncated: true,
  });
  const nestedParens = "See [report](https://example.test/path(with-parentheses))";
  assert.deepEqual(truncateHeadAtBoundary(nestedParens, 56), { content: "See", truncated: true });
  assert.deepEqual(truncateHeadAtBoundary(nestedParens, nestedParens.length), { content: nestedParens, truncated: false });
  const beforeEmoji = "E".repeat(4799);
  assert.deepEqual(truncateHeadAtBoundary(`${beforeEmoji}😀`, 4800), { content: beforeEmoji, truncated: true });
  assert.deepEqual(truncateHeadAtBoundary("😀", 0), { content: "", truncated: true });

  // Continuous string without boundaries falls back to exact maxChars.
  const solid = truncateHeadAtBoundary("R".repeat(1200), 500);
  assert.equal(solid.truncated, true);
  assert.equal(solid.content.length, 500);

  // Manager attaches last_message_file + hint when truncated, and omits it when writeLastMessage fails.
  const f = fixture(t, { COMMANDCODEX_MAX_BRIEF_CHARS: "500" });
  const job = await f.manager.send({ cwd: f.cwd, conversationId: "trunc", message: "scorecard" });
  f.emit(job, { type: "item.completed", item: { type: "agent_message", text: table } });
  const done = await f.finish(job);
  assert.equal(done.last_message_truncated, true);
  assert.equal(done.last_message_file, f.store.artifactPath(job.job_id, "last-message.md"));
  assert.ok(done.last_message!.endsWith("| PASS |"));
  assert.match(done.hint ?? "", /last-message\.md/);
  assert.equal(projectBriefForMcp(done, "compact").last_message_file, done.last_message_file);

  const fErr = fixture(t, { COMMANDCODEX_MAX_BRIEF_CHARS: "500" });
  fErr.store.writeLastMessage = () => { throw new Error("disk full"); };
  t.mock.method(console, "error", () => {});
  const jobErr = await fErr.manager.send({ cwd: fErr.cwd, conversationId: "trunc-err", message: "scorecard" });
  fErr.emit(jobErr, { type: "item.completed", item: { type: "agent_message", text: table } });
  const doneErr = await fErr.finish(jobErr);
  assert.equal(doneErr.last_message_truncated, true);
  assert.equal(doneErr.last_message_file, undefined);
  assert.doesNotMatch(doneErr.hint ?? "", /full reply saved at/);
});

test("images pass-through validates files, emits --image= on exec and resume, and forwards through MCP", async (t) => {
  const f = fixture(t);
  const shot1 = path.join(f.cwd, "ui-before.png");
  const shot2 = path.join(f.dir, "design-ref.png");
  fs.writeFileSync(shot1, "png-bytes-1");
  fs.writeFileSync(shot2, "png-bytes-2");
  const realShot1 = fs.realpathSync.native(shot1);
  const realShot2 = fs.realpathSync.native(shot2);

  // buildCodexArgs uses --image=<path> so clap cannot greedily swallow sessionId or '-'.
  const freshArgs = buildCodexArgs({
    jobId: "img1", kind: "send", cwd: f.cwd, prompt: "fix ui",
    permissionMode: "inherit", images: [realShot1, realShot2], extraArgs: [],
  });
  assert.ok(freshArgs.includes(`--image=${realShot1}`));
  assert.ok(freshArgs.includes(`--image=${realShot2}`));
  assert.equal(freshArgs.at(-1), "-");

  const resumeArgs = buildCodexArgs({
    jobId: "img2", kind: "send", resume: true, sessionId: "sess-ui", cwd: f.cwd, prompt: "tweak spacing",
    permissionMode: "bypass", images: [realShot1], extraArgs: [],
  });
  assert.equal(resumeArgs[1], "resume");
  assert.ok(resumeArgs.includes(`--image=${realShot1}`));
  assert.equal(resumeArgs.at(-2), "sess-ui");
  assert.equal(resumeArgs.at(-1), "-");

  // Comma paths rejected clearly (Codex CLI uses value_delimiter=',').
  assert.throws(() => buildCodexArgs({
    jobId: "bad", kind: "send", cwd: f.cwd, prompt: "p", permissionMode: "inherit",
    images: ["/tmp/a,b.png"], extraArgs: [],
  }), /commas/);

  // Manager resolves relative paths, deduplicates, and rejects missing files or directories.
  const sent = await f.manager.send({
    cwd: f.cwd,
    conversationId: "ui-pair",
    message: "fix layout from screenshot",
    images: ["ui-before.png", shot1, shot2],
  });
  assert.deepEqual(f.requests.at(-1)?.images, [realShot1, realShot2]);
  await f.finish(sent);

  const reviewed = await f.manager.review({
    cwd: f.cwd,
    conversationId: "ui-pair",
    images: [shot1],
  });
  assert.deepEqual(f.requests.at(-1)?.images, [realShot1]);
  await f.finish(reviewed);

  await assert.rejects(
    f.manager.send({ cwd: f.cwd, message: "missing", images: ["does-not-exist.png"] }),
    /Image file not found/,
  );
  await assert.rejects(
    f.manager.send({ cwd: f.cwd, message: "dir", images: [f.cwd] }),
    /not a regular file/,
  );

  // Generic drivers without image capability reject cleanly.
  f.registry.register(new GenericExecDriver({ name: "plain-generic", command: process.execPath }));
  await assert.rejects(
    f.manager.send({ cwd: f.cwd, worker: "plain-generic", message: "img", images: [shot1] }),
    /does not support image attachments/,
  );

  // MCP forwards images on both worker_send and worker_review.
  const sendCalls: SendInput[] = [];
  const reviewCalls: ReviewInput[] = [];
  const stubBrief: JobBrief = {
    job_id: "img-stub", cwd: f.cwd, worker: "codex", kind: "send", status: "running",
    turn_number: 1, duration_ms: 0, watch_command: "watch", artifacts_dir: f.dir, await_command: "wait",
  };
  t.mock.method(f.manager, "send", async (input: SendInput) => { sendCalls.push(input); return stubBrief; });
  t.mock.method(f.manager, "review", async (input: ReviewInput) => { reviewCalls.push(input); return stubBrief; });
  const server = createMcpServer(f.manager);
  const client = new Client({ name: "img-mcp", version: "1.2.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  t.after(async () => { await client.close(); await server.close(); });

  const sRes = await client.callTool({ name: "worker_send", arguments: { cwd: f.cwd, message: "ui", images: [shot1] } });
  assert.notEqual(sRes.isError, true);
  assert.deepEqual(sendCalls.at(-1)?.images, [shot1]);

  const rRes = await client.callTool({ name: "worker_review", arguments: { cwd: f.cwd, images: [shot2] } });
  assert.notEqual(rRes.isError, true);
  assert.deepEqual(reviewCalls.at(-1)?.images, [shot2]);
});

test("compact status lists preview terminal replies and cap review scope while full and single-job details remain available", async (t) => {
  const f = fixture(t);
  const files = Array.from({ length: 25 }, (_, i) => `file-${i}.ts`);
  const brief: JobBrief = {
    job_id: "compact-review", cwd: f.cwd, worker: "codex", kind: "review", status: "completed", turn_number: 1,
    duration_ms: 10, watch_command: "watch", artifacts_dir: f.dir,
    last_message: "First line\n\tSecond line ".repeat(24), last_message_file: path.join(f.dir, "last-message.md"),
    review_scope: { scope_files: files }, git_evidence: { is_git_repo: true, turn_diff_stat: "full diff stat" },
  };
  const running: JobBrief = { ...brief, job_id: "live-review", status: "running" };
  const smallScope = { scope_files: files.slice(0, 20) };
  assert.equal(projectBriefForMcp({ ...brief, review_scope: smallScope }).review_scope, smallScope);
  const emojiEdge = { ...brief, last_message: "a".repeat(236) + "😀 tail" };
  assert.equal(projectBriefForMcp(emojiEdge, "compact", { listRow: true }).last_message, "a".repeat(236) + "...");
  t.mock.method(f.manager, "status", (jobId?: string) => jobId ? brief : { binding: null, active_job_id: running.job_id, jobs: [brief, running] });
  const client = new Client({ name: "status-compact", version: "1" });
  const server = createMcpServer(f.manager);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  t.after(async () => { await client.close(); await server.close(); });
  const status = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "worker_status", arguments: args });
    assert.notEqual(result.isError, true);
    return JSON.parse((result.content as Array<{ text: string }>)[0].text);
  };

  const compact = await status({});
  const row = compact.jobs[0];
  assert.equal(row.last_message.length, 240);
  assert.doesNotMatch(row.last_message, /\s{2,}|[\r\n\t]/);
  assert.equal(row.last_message_truncated, undefined);
  assert.equal(row.last_message_file, brief.last_message_file);
  assert.equal(row.git_evidence.turn_diff_stat, undefined);
  assert.deepEqual(row.review_scope, { scope_files: files.slice(0, 20), scope_files_count: 25 });
  assert.equal(compact.jobs[1].last_message, running.last_message);
  assert.equal(compact.jobs[1].git_evidence.turn_diff_stat, "full diff stat");
  const single = await status({ job_id: brief.job_id });
  assert.equal(single.last_message, brief.last_message);
  assert.equal(single.git_evidence.turn_diff_stat, "full diff stat");
  assert.deepEqual((await status({ detail: "full" })).jobs, [brief, running]);
});

test("GC leaves live leases and other dot directories outside the retention count", (t) => {
  const f = fixture(t);
  const job = storeJob(f, "eligible", { status: "completed" });
  const lockPath = path.join(f.store.runsDir, ".locks", "active.lock");
  const lock = acquireFileLock(lockPath, 0);
  t.after(() => lock.release());
  const hidden = path.join(f.store.runsDir, ".future");
  fs.mkdirSync(hidden);
  const newer = new Date(Date.now() + 60_000);
  fs.utimesSync(hidden, newer, newer);
  t.mock.method(console, "log", () => {});
  assert.equal(runGc(f.config, { keep: 1 }), 0);
  assert.equal(fs.existsSync(f.store.runDir(job.job_id)), true);
  assert.equal(runGc(f.config, { keep: 0 }), 0);
  assert.equal(fs.existsSync(f.store.runDir(job.job_id)), false);
  assert.equal(fs.existsSync(hidden), true);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, lock.token);
});

test("dirty fingerprints survive a new stash timestamp and detect worktree and index edits", { timeout: 8000 }, async (t) => {
  const f = fixture(t);
  const tracked = path.join(f.cwd, "tracked.txt");
  const git = (args: string[]) => exec("git", ["-C", f.cwd, ...args]);
  await git(["init", "-q"]);
  fs.writeFileSync(tracked, "base\n");
  await git(["add", "tracked.txt"]);
  await git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--no-gpg-sign", "-qm", "seed"]);
  fs.writeFileSync(tracked, "dirty one\n");
  const first = await collectWorkspaceSnapshot(f.cwd);
  await delay(1100);
  const repeated = await collectWorkspaceSnapshot(f.cwd);
  assert.ok(first.baseline && repeated.baseline);
  assert.notEqual(repeated.baseline, first.baseline);
  assert.deepEqual(fingerprintSnapshot(repeated), fingerprintSnapshot(first));

  fs.writeFileSync(tracked, "dirty two\n");
  const changed = await collectWorkspaceSnapshot(f.cwd);
  assert.notEqual(fingerprintSnapshot(changed)?.fingerprint, fingerprintSnapshot(first)?.fingerprint);
  await git(["add", "tracked.txt"]);
  fs.writeFileSync(tracked, "worktree stays here\n");
  const stagedFirst = await collectWorkspaceSnapshot(f.cwd);
  fs.writeFileSync(tracked, "a different staged version\n");
  await git(["add", "tracked.txt"]);
  fs.writeFileSync(tracked, "worktree stays here\n");
  const stagedSecond = await collectWorkspaceSnapshot(f.cwd);
  assert.ok(stagedFirst.worktreeTree && stagedFirst.indexTree && stagedSecond.indexTree);
  assert.equal(stagedFirst.worktreeTree, stagedSecond.worktreeTree);
  assert.equal(stagedFirst.status, stagedSecond.status);
  assert.notEqual(stagedFirst.indexTree, stagedSecond.indexTree);
  assert.notEqual(fingerprintSnapshot(stagedFirst)?.fingerprint, fingerprintSnapshot(stagedSecond)?.fingerprint);
});

test("both worker drivers settle after the leader exits with stdout and stderr inherited by a descendant", {
  skip: process.platform === "win32", timeout: 7000,
}, async (t) => {
  const f = fixture(t);
  const bin = path.join(f.dir, "worker-pipes.mjs");
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    'import fs from "node:fs";',
    'import { spawn } from "node:child_process";',
    'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5500)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });',
    'fs.writeSync(1, String(child.pid) + "\\n");',
    'fs.writeSync(2, "leader stderr");',
    'child.unref();',
    'process.exit(0);',
  ].join("\n"), { mode: 0o755 });
  for (const driver of [new CodexExecDriver(bin), new GenericExecDriver({ name: "generic", command: bin })]) {
    let descendant: number | undefined;
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    t.after(() => { if (descendant && isProcessAlive(descendant)) process.kill(descendant, "SIGKILL"); });
    const exit = new Promise<number | null>((resolve) => {
      driver.start({ jobId: "pipe-drain", cwd: f.cwd, kind: "send", prompt: "", permissionMode: "inherit", extraArgs: [] }, {
        onStdoutLine: (line) => { descendant = Number(line); },
        onStderrChunk: (chunk) => { stderr += chunk; },
        onExit: ({ exitCode }) => resolve(exitCode),
      });
    });
    try {
      const timed = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${driver.name} kept waiting for inherited pipes`)), 2000); });
      assert.equal(await Promise.race([exit, timed]), 0);
      assert.equal(stderr, "leader stderr");
      assert.ok(descendant && isProcessAlive(descendant));
    } finally { clearTimeout(timer); }
  }
});

test("review JSON accepts literal backticks in findings and rejects text after the final fence", () => {
  const review = { verdict: "REQUEST_CHANGES", findings: [{ severity: "medium", issue: "Fence detection", suggestion: "Use ```ts\ncode\n```" }] };
  const json = JSON.stringify(review, null, 2);
  const fenced = `Review notes\r\n\`\`\`JSON \r\n${json}\r\n\`\`\`\t\r\n`;
  assert.deepEqual(parseReviewResult(fenced), review);
  assert.deepEqual(parseReviewResult(json), review);
  assert.equal(parseReviewResult(`${fenced}unexpected text`).verdict, "INCOMPLETE");
});

test("installer resolves state paths and doctor reports only allowlisted installed env values", async (t) => {
  const f = fixture(t);
  const bin = path.join(f.dir, "bin");
  fs.mkdirSync(bin);
  const preload = path.join(f.dir, "home.mjs");
  fs.writeFileSync(preload, 'import os from "node:os"; os.homedir = () => process.env.CC_TEST_HOME;');
  const installedPath = path.join(f.dir, "installed.json");
  fs.writeFileSync(path.join(bin, "agy"), `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2), root = process.env.CC_TEST_HOME;
if (args[1] === "install") fs.copyFileSync(path.join(args[2], "mcp_config.json"), path.join(root, "installed.json"));
`, { mode: 0o755 });

  const baseEnv: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COMMANDCODEX_"))),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    NODE_OPTIONS: `--import=${preload}`,
    CC_TEST_HOME: f.dir,
  };

  // Default install keeps 'inherit' (no forced COMMANDCODEX_PERMISSION_MODE override).
  await exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs")], { env: baseEnv });
  let savedConfig = JSON.parse(fs.readFileSync(installedPath, "utf8")).mcpServers.commandcodex;
  assert.equal(savedConfig.env, undefined);

  // Direct --permission-mode bypass works without extra confirmation flags and persists env vars.
  await exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs"), "--permission-mode", "bypass"], {
    env: {
      ...baseEnv,
      COMMANDCODEX_MAX_BRIEF_CHARS: "5000",
      COMMANDCODEX_DETACH_JOBS: "true",
      COMMANDCODEX_CODEX_BIN: "./custom/codex",
      COMMANDCODEX_HOME: " ./state ",
      COMMANDCODEX_RUNS_DIR: "./state/runs",
      COMMANDCODEX_BINDINGS_FILE: "./state/bindings.json",
      COMMANDCODEX_WAIT_DIR: "~/wait",
      COMMANDCODEX_WORKERS_FILE: "./state/workers.json",
      COMMANDCODEX_DEFAULT_MODEL: "gpt-6.2-sol",
    },
  });
  savedConfig = JSON.parse(fs.readFileSync(installedPath, "utf8")).mcpServers.commandcodex;
  assert.equal(savedConfig.env.COMMANDCODEX_PERMISSION_MODE, "bypass");
  assert.equal(savedConfig.env.COMMANDCODEX_MAX_BRIEF_CHARS, "5000");
  assert.equal(savedConfig.env.COMMANDCODEX_DETACH_JOBS, "true");
  assert.equal(savedConfig.env.COMMANDCODEX_CODEX_BIN, path.resolve("custom/codex"));
  assert.equal(savedConfig.env.COMMANDCODEX_HOME, path.resolve("state"));
  assert.equal(savedConfig.env.COMMANDCODEX_RUNS_DIR, path.resolve("state/runs"));
  assert.equal(savedConfig.env.COMMANDCODEX_BINDINGS_FILE, path.resolve("state/bindings.json"));
  assert.equal(savedConfig.env.COMMANDCODEX_WAIT_DIR, path.join(f.dir, "wait"));
  assert.equal(savedConfig.env.COMMANDCODEX_WORKERS_FILE, path.resolve("state/workers.json"));
  assert.equal(savedConfig.env.COMMANDCODEX_DEFAULT_MODEL, "gpt-6.2-sol");

  await exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs")], { env: { ...baseEnv, COMMANDCODEX_CODEX_BIN: "codex" } });
  savedConfig = JSON.parse(fs.readFileSync(installedPath, "utf8")).mcpServers.commandcodex;
  assert.deepEqual(savedConfig.env, { COMMANDCODEX_CODEX_BIN: "codex" });

  // doctor inspects top-level non-secret keys in ~/.codex/config.toml and ignores nested sections/secrets.
  const codexDir = path.join(f.dir, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, "config.toml"), [
    '# user defaults',
    'model = "gpt-5.3-codex"',
    'sandbox_mode = "danger-full-access"',
    'approval_policy = "never"',
    'model_reasoning_effort = "high"',
    'api_key = "super-secret-must-not-appear"',
    '[profiles.restricted]',
    'sandbox_mode = "read-only"',
  ].join("\n"));
  t.mock.method(os, "homedir", () => f.dir);
  const origCodexHome = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  t.after(() => {
    if (origCodexHome !== undefined) process.env.CODEX_HOME = origCodexHome;
  });

  const pluginDir = path.join(f.dir, ".gemini", "config", "plugins", "commandcodex");
  fs.mkdirSync(pluginDir, { recursive: true });
  const privateEnv = {
    OPENAI_API_KEY: "secret-api-key-fixture",
    COMMANDCODEX_WORKERS_JSON: "secret-worker-fixture",
    COMMANDCODEX_EXTRA_ARGS: "secret-extra-args-fixture",
    COMMANDCODEX_EXECUTOR_CHARTER: "secret-charter-fixture",
  };
  fs.writeFileSync(path.join(pluginDir, "mcp_config.json"), JSON.stringify({
    mcpServers: { commandcodex: { env: { ...privateEnv, COMMANDCODEX_MAX_BRIEF_CHARS: "5000" } } },
  }));
  let stdout = "";
  t.mock.method(console, "log", (line: string) => { stdout = line; });
  assert.equal(await runDoctor(f.config, f.registry), 0);
  const report = JSON.parse(stdout);
  assert.equal(report.default_workspace_network, false);
  assert.equal(report.detach_jobs, true);
  assert.equal(report.max_brief_chars, 3000);
  assert.equal(report.codex_config_exists, true);
  assert.equal(report.codex_config_path, path.join(codexDir, "config.toml"));
  assert.deepEqual(report.codex_config, {
    model: "gpt-5.3-codex",
    sandbox_mode: "danger-full-access",
    approval_policy: "never",
    model_reasoning_effort: "high",
  });
  assert.deepEqual(report.installed_mcp_env_keys, [
    "COMMANDCODEX_EXECUTOR_CHARTER",
    "COMMANDCODEX_EXTRA_ARGS",
    "COMMANDCODEX_MAX_BRIEF_CHARS",
    "COMMANDCODEX_WORKERS_JSON",
    "OPENAI_API_KEY",
  ]);
  assert.deepEqual(report.installed_mcp_env, { COMMANDCODEX_MAX_BRIEF_CHARS: "5000" });
  for (const secret of ["super-secret-must-not-appear", ...Object.values(privateEnv)]) {
    assert.equal(stdout.includes(secret), false);
  }
});

test("comprehensive hardening: corrupt sequence recovery, 4MB codex JSONL, tilde paths, compact bindings, cross-process busy, gc refs, and CLI help", async (t) => {
  const f = fixture(t, { COMMANDCODEX_MAX_BRIEF_CHARS: "500" });

  // 1. Corrupt .sequence recovers cleanly to max recorded sequence + 1 instead of bricking jobs.
  f.store.ensureReady();
  const baseNow = new Date().toISOString();
  const seedMeta: JobMeta = {
    job_id: "seed-seq", worker: "codex", kind: "send", cwd: f.cwd, status: "completed",
    permission_mode: "inherit", turn_number: 1, read_only: false, created_at: baseNow, updated_at: baseNow,
  };
  f.store.createRun(seedMeta, "seed");
  const seqBefore = seedMeta.timeline_sequence!;
  fs.writeFileSync(path.join(f.config.runsDir, ".sequence"), "not-a-number");
  t.mock.method(console, "error", () => {});
  const nextMeta: JobMeta = { ...seedMeta, job_id: "after-corrupt" };
  f.store.createRun(nextMeta, "after");
  assert.equal(nextMeta.timeline_sequence, seqBefore + 1);

  // 2. CodexExecDriver handles >256KB single-line JSONL event without corrupting JSON.
  const fakeCodex = path.join(f.dir, "big-codex.mjs");
  fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
const big = "X".repeat(350 * 1024);
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: big } }) + "\\n");
`, { mode: 0o755 });
  const codexDriver = new CodexExecDriver(fakeCodex);
  const bigLines: string[] = [];
  await new Promise<void>((resolve, reject) => {
    codexDriver.start(
      { jobId: "big-line", kind: "send", cwd: f.cwd, prompt: "hi", permissionMode: "inherit", extraArgs: [] },
      {
        onStdoutLine: (line) => bigLines.push(line),
        onStderrChunk: () => {},
        onExit: (res) => res.exitCode === 0 ? resolve() : reject(new Error(res.error ?? `exit ${res.exitCode}`)),
      },
    );
  });
  assert.equal(bigLines.length, 1);
  assert.equal(JSON.parse(bigLines[0]).item.text.length, 350 * 1024);

  // 3. Tilde expansion works for cwd and image paths, and status()/session(list) strip last_git_files.
  const subRepo = path.join(f.dir, "tilde-repo");
  fs.mkdirSync(subRepo);
  const shot = path.join(f.dir, "tilde-shot.png");
  fs.writeFileSync(shot, "png");
  t.mock.method(os, "homedir", () => f.dir);
  const tildeJob = await f.manager.send({
    cwd: "~/tilde-repo",
    conversationId: "tilde-pair",
    message: "look at image",
    images: ["~/tilde-shot.png"],
  });
  f.emit(tildeJob, { type: "thread.started", thread_id: "sess-tilde" });
  await f.finish(tildeJob);
  assert.equal(f.requests.at(-1)?.cwd, fs.realpathSync.native(subRepo));
  assert.deepEqual(f.requests.at(-1)?.images, [fs.realpathSync.native(shot)]);

  const savedBinding = f.bindings.get("tilde-pair")!;
  f.bindings.set({
    ...savedBinding,
    last_git_files: ["a.ts", "b.ts", "c.ts"],
    last_session_turn_job_id: "after-corrupt",
    last_session_usage_job_id: "seed-seq",
  });
  const statusView = f.manager.status(undefined, 5, "tilde-pair") as unknown as { binding: Record<string, unknown> };
  assert.equal(statusView.binding.last_git_files, undefined);
  assert.equal(statusView.binding.last_git_files_count, 3);
  const listView = f.manager.session({ action: "list" }) as { bindings: Record<string, unknown>[] };
  assert.equal(listView.bindings[0].last_git_files, undefined);
  assert.equal(listView.bindings[0].last_git_files_count, 3);

  // 4. Orphan crash recovery persists last-message.md + last_message_file when partial reply exceeds maxBriefChars.
  const longJob = await f.manager.send({ cwd: f.cwd, conversationId: "crash-msg", message: "big partial" });
  const longText = "Line of output\n".repeat(5000);
  f.emit(longJob, { type: "item.completed", item: { type: "agent_message", text: longText } });
  const crashMeta = f.store.getMeta(longJob.job_id)!;
  await f.manager.cancel(longJob.job_id);
  f.store.writeMeta({ ...crashMeta, status: "running", owner_pid: undefined, pid: undefined, pgid: undefined });
  fs.rmSync(f.store.artifactPath(longJob.job_id, "summary.json"), { force: true });
  fs.rmSync(f.store.artifactPath(longJob.job_id, "last-message.md"), { force: true });
  const recovered = new JobManager(f.config, f.store, new BindingStore(f.config.bindingsFile), f.registry);
  t.after(() => recovered.shutdown(100));
  const crashedBrief = recovered.status(longJob.job_id) as JobBrief;
  assert.equal(crashedBrief.last_message_truncated, true);
  assert.equal(crashedBrief.last_message_file, f.store.artifactPath(longJob.job_id, "last-message.md"));
  assert.equal(fs.readFileSync(crashedBrief.last_message_file!, "utf8"), longText);

  // 5. Cross-process slot contention discovers the live job and reports actionable await_command.
  const peer = new JobManager(f.config, f.store, new BindingStore(f.config.bindingsFile), f.registry);
  t.after(() => peer.shutdown(100));
  const activeJob = await f.manager.send({ cwd: f.cwd, conversationId: "busy-pair", message: "hold slot" });
  await assert.rejects(
    peer.send({ cwd: f.cwd, conversationId: "other-pair", message: "contend" }),
    new RegExp(`already has an active turn running \\(job: ${activeJob.job_id}\\).*await_command:`),
  );
  await f.finish(activeJob);

  // 6. gc protects last_session_turn_job_id and last_session_usage_job_id.
  t.mock.method(console, "log", () => {});
  assert.equal(runGc(f.config, { keep: 0 }), 0);
  assert.equal(fs.existsSync(f.store.runDir("seed-seq")), true);
  assert.equal(fs.existsSync(f.store.runDir("after-corrupt")), true);

  // 7. CLI subcommand --help exits 0 cleanly and invalid list arg exits non-zero.
  for (const sub of ["watch", "history", "gc", "takeover", "list", "diff", "doctor"]) {
    const res = await exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "dist/index.js"), sub, "--help"]);
    assert.match(res.stderr, /Usage:/);
  }
  await assert.rejects(exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "dist/index.js"), "list", "not-a-number"]));

  // 8. SessionStart falls back to ../mcp_config.json env when process.env lacks COMMANDCODEX_HOME.
  const stagedPlugin = path.join(f.dir, "staged-plugin");
  fs.mkdirSync(path.join(stagedPlugin, "hooks"), { recursive: true });
  fs.copyFileSync(path.resolve(import.meta.dirname, "../..", "plugin/hooks/session-start.mjs"), path.join(stagedPlugin, "hooks", "session-start.mjs"));
  fs.writeFileSync(path.join(stagedPlugin, "mcp_config.json"), JSON.stringify({
    mcpServers: { commandcodex: { command: process.execPath, args: ["dist/index.js", "mcp"], env: { COMMANDCODEX_HOME: f.dir } } },
  }));
  const hookOut = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(stagedPlugin, "hooks", "session-start.mjs")], {
      env: { ...process.env, COMMANDCODEX_HOME: "", COMMANDCODEX_BINDINGS_FILE: "", COMMANDCODEX_RUNS_DIR: "", COMMANDCODEX_WAIT_DIR: "" },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", (code) => code === 0 ? resolve(out) : reject(new Error(`exit ${code}`)));
    child.stdin.end(JSON.stringify({ conversationId: "tilde-pair" }));
  });
  assert.match(JSON.parse(hookOut).injectSteps[0].systemMessage.systemMessage, /sess-tilde/);
});
