import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexExecDriver } from "../src/drivers/codex.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JobManager } from "../src/jobs/manager.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { AppConfig, DriverCallbacks, WorkerDriver, WorkerRunRequest } from "../src/types.js";

function createMockCodexScript(dir: string): string {
  const scriptPath = path.join(dir, "mock-codex.mjs");
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", async () => {
  const isResume = args.includes("resume");
  const sessionId = isResume ? args[args.length - 2] : "sess-mock-" + process.pid + "-" + Math.random().toString(16).slice(2, 6);
  console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
  console.log(JSON.stringify({ type: "turn.started" }));

  if (input.includes("[SLOW]")) {
    await new Promise((r) => setTimeout(r, 1200));
  }
  if (input.includes("[SLEEP_FOREVER]")) {
    setInterval(() => {}, 1000);
    return;
  }
  if (input.includes("[IGNORE_SIGTERM]")) {
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    return;
  }

  console.log(JSON.stringify({
    type: "item.completed",
    item: { id: "m1", type: "agent_message", text: (isResume ? "RESUMED:" : "NEW:") + input.trim() }
  }));
  console.log(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 5 }
  }));
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

function makeConfig(mockBin: string, runsDir: string, bindingsFile: string): AppConfig {
  return {
    codexBin: mockBin,
    runsDir,
    bindingsFile,
    maxLogBytes: 10 * 1024 * 1024,
    defaultWorker: "codex",
    defaultPermissionMode: "inherit",
    defaultWorkspaceNetwork: false,
    detachJobs: false,
    extraArgs: [],
    defaultWaitSeconds: 5,
    maxWaitSeconds: 55,
    defaultTimeoutSeconds: 30,
    defaultIdleTimeoutSeconds: 0,
  };
}

function setupManager(tmpDir: string): {
  manager: JobManager;
  store: RunStore;
  bindingStore: BindingStore;
  registry: DriverRegistry;
  repoDir: string;
  config: AppConfig;
} {
  const mockBin = createMockCodexScript(tmpDir);
  const runsDir = path.join(tmpDir, "runs");
  const bindingsFile = path.join(tmpDir, "bindings.json");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const config = makeConfig(mockBin, runsDir, bindingsFile);
  const store = new RunStore(runsDir, config.maxLogBytes);
  const bindingStore = new BindingStore(bindingsFile);
  const registry = new DriverRegistry();
  registry.register(new CodexExecDriver(mockBin));
  const manager = new JobManager(config, store, bindingStore, registry);
  return { manager, store, bindingStore, registry, repoDir, config };
}

function setupCustomManager(
  tmpDir: string,
  driver: WorkerDriver,
  maxLogBytes = 4096,
): {
  manager: JobManager;
  store: RunStore;
  bindingStore: BindingStore;
  registry: DriverRegistry;
  config: AppConfig;
} {
  const config = {
    ...makeConfig("unused", path.join(tmpDir, "runs"), path.join(tmpDir, "bindings.json")),
    defaultWorker: driver.name,
    maxLogBytes,
  };
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindingStore = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  registry.register(driver);
  return {
    config,
    store,
    bindingStore,
    registry,
    manager: new JobManager(config, store, bindingStore, registry),
  };
}

function completingDriver(overrides: Partial<WorkerDriver> = {}): WorkerDriver {
  return {
    name: "custom",
    capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ ok: true, worker: "custom" }),
    takeoverCommand: (id) => `custom attach ${id}`,
    start: (_req, cb) => {
      queueMicrotask(() => {
        cb.onStdoutLine('{"type":"thread.started","thread_id":"custom-session"}');
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel: () => {} };
    },
    ...overrides,
  };
}

test("JobManager 1:1 paired lifecycle persists across turns, restarts (agy -c), new_session, and worker_session", async (t) => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-paired-")));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, store, bindingStore, registry, repoDir, config } = setupManager(tmpDir);

  // Turn 1 in conv-A creates a fresh session and binds it 1:1.
  const t1 = await manager.send({
    conversationId: "conv-A",
    message: "build module A",
    cwd: repoDir,
  });
  assert.equal(t1.status, "completed");
  assert.equal(t1.turn_number, 1);
  assert.equal(t1.resumed_session, false);
  assert.equal(t1.last_message, "NEW:build module A");
  assert.ok(t1.session_id);
  assert.ok(fs.existsSync(store.artifactPath(t1.job_id, "meta.json")));

  // Turns 2..5 auto-resume the exact same paired session without a 3-round block.
  let current = t1;
  for (let turn = 2; turn <= 5; turn++) {
    const activeMgr =
      turn === 4
        ? new JobManager(config, new RunStore(config.runsDir), new BindingStore(config.bindingsFile), registry)
        : manager;
    current = await activeMgr.send({
      conversationId: "conv-A",
      message: `turn ${turn}`,
      cwd: repoDir,
    });
    assert.equal(current.status, "completed");
    assert.equal(current.turn_number, turn);
    assert.equal(current.resumed_session, true);
    assert.equal(current.session_id, t1.session_id);
    assert.equal(current.last_message, `RESUMED:turn ${turn}`);
  }

  // Separate conversation conv-B gets its own independent Codex session (1:1 per conversation).
  const repoB = path.join(tmpDir, "repoB");
  fs.mkdirSync(repoB);
  const convB = await manager.send({
    conversationId: "conv-B",
    message: "other topic",
    cwd: repoB,
  });
  assert.equal(convB.resumed_session, false);
  assert.notEqual(convB.session_id, t1.session_id);

  // new_session=true starts a fresh session and updates the binding for conv-A.
  const fresh = await manager.send({
    conversationId: "conv-A",
    message: "start clean",
    cwd: repoDir,
    newSession: true,
  });
  assert.equal(fresh.resumed_session, false);
  assert.equal(fresh.turn_number, 1);
  assert.notEqual(fresh.session_id, t1.session_id);
  assert.equal(bindingStore.get("conv-A")?.session_id, fresh.session_id);

  // worker_session get/reset/bind/list
  const got = manager.session({ action: "get", conversationId: "conv-A" });
  assert.equal(got.bound, true);
  assert.equal(manager.session({ action: "list" }).bindings && (manager.session({ action: "list" }).bindings as unknown[]).length, 2);

  const resetRes = manager.session({ action: "reset", conversationId: "conv-A" });
  assert.equal(resetRes.reset, true);
  assert.equal(bindingStore.get("conv-A"), undefined);

  manager.session({
    action: "bind",
    conversationId: "conv-A",
    sessionId: "adopted-sess-99",
    cwd: repoDir,
  });
  const afterBind = await manager.send({
    conversationId: "conv-A",
    message: "continue adopted",
    cwd: repoDir,
  });
  assert.equal(afterBind.resumed_session, true);
  assert.equal(afterBind.session_id, "adopted-sess-99");
  assert.equal(afterBind.last_message, "RESUMED:continue adopted");
});

test("JobManager injects Workspace sync note only when git fingerprint drifts between paired turns", async (t) => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-drift-")));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, repoDir } = setupManager(tmpDir);

  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  await manager.send({
    conversationId: "conv-drift",
    message: "turn 1",
    cwd: repoDir,
  });

  // No changes -> no sync note injected.
  const t2 = await manager.send({
    conversationId: "conv-drift",
    message: "turn 2",
    cwd: repoDir,
  });
  assert.equal(t2.last_message, "RESUMED:turn 2");

  // External edit by user or Antigravity -> drift note injected on turn 3.
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 2;\n");
  const t3 = await manager.send({
    conversationId: "conv-drift",
    message: "turn 3",
    cwd: repoDir,
  });
  assert.match(t3.last_message ?? "", /^RESUMED:\[Workspace sync note:.*app\.ts/);
  assert.match(t3.last_message ?? "", /turn 3$/);
});

test("isolated review_session resumes across managers and previous_review_job includes only bounded findings", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-review-session-")));
  const requests: WorkerRunRequest[] = [];
  const driver = completingDriver({
    start(req, cb) {
      requests.push(req);
      const id = req.sessionId ?? "thread-" + requests.length;
      const result = {
        verdict: "REQUEST_CHANGES", summary: "FULL REPORT ".repeat(1000),
        findings: Array.from({ length: 20 }, (_, index) => ({
          severity: "high", file: "src/api.ts", line: index + 1, issue: "problem-" + index, suggestion: "LONG SUGGESTION".repeat(100),
        })),
      };
      queueMicrotask(() => {
        cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: id }));
        cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(result) } }));
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel() {} };
    },
  });
  const { manager, store, bindingStore, registry, config } = setupCustomManager(dir, driver, 1024 * 1024);
  const peer = new JobManager(config, store, bindingStore, registry);
  t.after(async () => {
    await Promise.all([manager.shutdown(100), peer.shutdown(100)]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = { cwd: dir, conversationId: "pair" };
  const review = { ...base, sessionMode: "isolated" as const };
  const send = await manager.send({ ...base, message: "first" });
  const main = bindingStore.get("pair")!;
  const first = await manager.review(review);
  assert.equal(first.resumed_session, false);
  assert.notEqual(first.session_id, send.session_id);
  const paired = bindingStore.get("pair")!;
  assert.equal(paired.review_session_id, first.session_id);
  assert.equal(paired.review_worker, driver.name);
  assert.equal(paired.latest_review_job_id, first.job_id);
  for (const key of ["session_id", "turn_count", "turn_high_water", "last_session_turn_job_id"] as const) {
    assert.equal(paired[key], main[key]);
  }
  const next = await manager.send({ ...base, message: "continue" });
  assert.equal(next.turn_number, 2);
  assert.equal(next.session_id, send.session_id);
  const cold = await manager.review({ ...review, freshSession: true });
  assert.equal(cold.resumed_session, false);
  assert.equal(bindingStore.get("pair")!.review_session_id, first.session_id);
  const prior = store.getMeta(first.job_id)!;
  delete prior.review_result;
  store.writeMeta(prior);
  const second = await peer.review({ ...review, previousReviewJob: first.job_id });
  assert.equal(second.resumed_session, true);
  assert.equal(second.session_id, first.session_id);
  assert.equal(second.parent_job_id, first.job_id);
  assert.equal(second.turn_number, 2);
  assert.equal(bindingStore.get("pair")!.latest_review_job_id, second.job_id);
  const prompt = requests.at(-1)!.prompt;
  assert.match(prompt, /F1\. \[high\] src\/api\.ts:1 problem-0/);
  assert.match(prompt, /Showing 12 of 20/);
  assert.match(prompt, /Prior scope/);
  assert.doesNotMatch(prompt, /FULL REPORT|LONG SUGGESTION|problem-19/);
  assert.ok(Buffer.byteLength(prompt) < 4096);
  await assert.rejects(manager.review({ ...review, previousReviewJob: send.job_id }), /previous_review_job/);
  await assert.rejects(manager.review({ ...review, conversationId: "other", previousReviewJob: first.job_id }), /previous_review_job/);
  await assert.rejects(manager.review({ ...review, lane: "other", previousReviewJob: first.job_id }), /previous_review_job/);
  await assert.rejects(manager.review({ ...review, previousReviewJob: "../bad" }), /previous_review_job/);
  const fresh = await manager.review({ ...base, sessionMode: "fresh" });
  assert.notEqual(fresh.session_id, second.session_id);
  assert.equal(bindingStore.get("pair")!.latest_review_job_id, second.job_id);
  const normal = await manager.review(base);
  assert.equal(normal.session_id, send.session_id);
  assert.equal(bindingStore.get("pair")!.turn_count, 2);
  const unbound = { ...review, conversationId: "only-reviews" };
  const standalone = await manager.review(unbound);
  assert.equal((await peer.review(unbound)).session_id, standalone.session_id);
  assert.equal(bindingStore.get("only-reviews"), undefined);
});

test("isolated read-only send never writes a new or existing implementation binding", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-isolated-send-")));
  const { manager, repoDir, bindingStore } = setupManager(dir);
  t.after(async () => { await manager.shutdown(100); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = { cwd: repoDir, conversationId: "pair", message: "work" };
  const isolated = { ...base, isolated: true, permissionMode: "read-only" as const };
  await assert.rejects(manager.send({ ...base, isolated: true, permissionMode: "workspace-write" }), /read-only/);
  await manager.send(isolated);
  assert.equal(bindingStore.get("pair"), undefined);
  const main = await manager.send(base);
  const before = fs.readFileSync(bindingStore.filePath, "utf8");
  const job = await manager.send({ ...isolated, waitSeconds: 0 });
  assert.equal(fs.readFileSync(bindingStore.filePath, "utf8"), before);
  const done = await manager.wait(job.job_id, 5, "pair");
  assert.equal(done.resumed_session, false);
  assert.notEqual(done.session_id, main.session_id);
  assert.equal(fs.readFileSync(bindingStore.filePath, "utf8"), before);
  const resumed = await manager.send(base);
  assert.equal(resumed.session_id, main.session_id);
  assert.equal(resumed.turn_number, 2);
});

test("lane leases permit four concurrent Git worktrees and reject the same canonical root across managers", { timeout: 20000 }, async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-worktree-lanes-")));
  const { manager, repoDir, config, store, registry, bindingStore } = setupManager(dir);
  const peer = new JobManager(config, store, bindingStore, registry, { skipOrphanScan: true });
  t.after(async () => {
    await Promise.all([manager.shutdown(500), peer.shutdown(500)]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, timeout: 5000, stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "base");
  const roots = [repoDir];
  for (let i = 1; i < 5; i++) {
    roots.push(path.join(dir, "tree-" + i));
    git("worktree", "add", "--detach", "-q", roots[i], "HEAD");
  }
  const base = { conversationId: "parallel", message: "[SLEEP_FOREVER]", waitSeconds: 0, timeoutSeconds: 12 };
  for (const lane of ["", "-bad", "A", "../bad", "x".repeat(33)]) {
    await assert.rejects(manager.send({ ...base, lane, cwd: repoDir }), /lane/);
  }
  const jobs = await Promise.all(roots.slice(0, 4).map((cwd, index) =>
    manager.send({ ...base, cwd, lane: "lane-" + index })));
  for (const [i, job] of jobs.entries()) {
    assert.equal(job.status, "running");
    const meta = store.getMeta(job.job_id)!;
    assert.equal(meta.lane, "lane-" + i);
    assert.equal(meta.workspace_root, roots[i]);
    assert.equal(meta.conversation_id, "parallel#lane:lane-" + i);
    assert.equal((await manager.wait(undefined, 0, "parallel", undefined, meta.lane)).job_id, job.job_id);
    assert.equal(manager.session({ action: "get", conversationId: "parallel", lane: meta.lane }).active_job_id, job.job_id);
  }
  const nested = path.join(roots[1], "nested");
  const alias = path.join(dir, "alias");
  fs.mkdirSync(nested);
  fs.symlinkSync(nested, alias, "dir");
  await assert.rejects(peer.send({ ...base, cwd: alias, lane: "clash" }), /active turn|busy/);
  await assert.rejects(peer.send({ ...base, cwd: roots[4], lane: "extra" }), /limit.*4/);
  await assert.rejects(peer.send({ ...base, cwd: roots[4] }), /limit.*4/);
  assert.throws(() => manager.status(jobs[0].job_id, 10, "parallel", "lane-1"), /different conversation/);
  await assert.rejects(manager.cancel(jobs[0].job_id, "parallel", "lane-1"), /different conversation/);
  assert.equal((await manager.cancel(undefined, "parallel", "lane-0")).status, "cancelled");
  const replacement = await peer.send({ ...base, cwd: roots[4], lane: "extra", message: "ok", waitSeconds: 5 });
  assert.equal(replacement.status, "completed");
  await Promise.all(jobs.slice(1).map((job, index) => manager.cancel(job.job_id, "parallel", "lane-" + (index + 1))));
  assert.equal(bindingStore.get("parallel"), undefined);
  assert.deepEqual(fs.readdirSync(path.join(config.runsDir, ".locks")), []);
});

test("JobManager worker_review reuses paired session by default and isolates fresh_session=true", async (t) => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-review-")));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, bindingStore, repoDir } = setupManager(tmpDir);

  const t1 = await manager.send({
    conversationId: "conv-rev",
    message: "write code",
    cwd: repoDir,
  });

  const pairedReview = await manager.review({
    conversationId: "conv-rev",
    cwd: repoDir,
  });
  assert.equal(pairedReview.status, "completed");
  assert.equal(pairedReview.resumed_session, true);
  assert.equal(pairedReview.session_id, t1.session_id);
  // Read-only review must not increment send turn_count or overwrite session binding.
  assert.equal(bindingStore.get("conv-rev")?.turn_count, 1);

  const coldReview = await manager.review({
    conversationId: "conv-rev",
    cwd: repoDir,
    freshSession: true,
  });
  assert.equal(coldReview.status, "completed");
  assert.equal(coldReview.resumed_session, false);
  assert.notEqual(coldReview.session_id, t1.session_id);
  assert.equal(bindingStore.get("conv-rev")?.session_id, t1.session_id);
});

test("JobManager rejects unsupported read-only and resume capabilities cleanly", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-capabilities-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const driver = completingDriver({ capabilities: { resume: false, readOnly: false } });
  const start = t.mock.method(driver, "start");
  const { manager, store } = setupCustomManager(dir, driver);
  await assert.rejects(manager.review({ cwd: dir }), {
    message: 'Worker "custom" does not support read-only mode',
  });
  await assert.rejects(manager.send({ cwd: dir, message: "review", permissionMode: "read-only" }), /read-only mode/);
  assert.equal(start.mock.callCount(), 0);
  assert.deepEqual(store.listRuns(), []);

  // A driver without resume capability works for send, never resuming.
  const noResumeDriver = completingDriver({
    capabilities: { resume: false, readOnly: true },
  });
  const { manager: mgr2 } = setupCustomManager(dir, noResumeDriver);
  const first = await mgr2.send({ conversationId: "c1", cwd: dir, message: "one" });
  const second = await mgr2.send({ conversationId: "c1", cwd: dir, message: "two" });
  assert.equal(first.resumed_session, false);
  assert.equal(second.resumed_session, false);
});

test("JobManager delegates inherited review argument sanitization to the selected driver", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-sanitizer-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const requests: WorkerRunRequest[] = [];
  const base = completingDriver();
  const sanitize = t.mock.fn((args: string[]) => args.filter((arg) => arg !== "--custom-write"));
  const driver = completingDriver({
    sanitizeReadOnlyArgs: sanitize,
    start: (req, cb) => { requests.push(req); return base.start(req, cb); },
  });
  const { manager, config } = setupCustomManager(dir, driver);
  config.extraArgs = ["--custom-write", "--yolo", "--keep"];
  await manager.review({ cwd: dir });
  await manager.review({ cwd: dir, extraArgs: [] });
  await manager.review({ cwd: dir, extraArgs: ["--explicit"] });
  assert.equal(sanitize.mock.callCount(), 1);
  assert.deepEqual(requests.map((req) => req.extraArgs), [["--yolo", "--keep"], [], ["--explicit"]]);
  assert.ok(requests.every((req) => req.permissionMode === "read-only"));
  assert.deepEqual(config.extraArgs, ["--custom-write", "--yolo", "--keep"]);
});

test("JobManager restores takeover commands through the registry and tolerates unavailable drivers", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-takeover-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { manager, store, bindingStore, registry, config } = setupCustomManager(dir, completingDriver());
  const initial = await manager.send({ cwd: dir, message: "create stored session" });
  fs.rmSync(store.artifactPath(initial.job_id, "summary.json"));
  const restarted = new JobManager(config, new RunStore(config.runsDir), bindingStore, registry);
  const restored = restarted.status(initial.job_id);
  assert.ok("takeover_command" in restored);
  assert.equal(restored.takeover_command, "custom attach custom-session");
  assert.equal((await restarted.wait(initial.job_id)).takeover_command, restored.takeover_command);

  const missing = new JobManager(config, store, bindingStore, new DriverRegistry());
  const missingBrief = await missing.wait(initial.job_id);
  assert.equal(missingBrief.takeover_command, undefined);
  registry.register(completingDriver({ takeoverCommand: () => { throw new Error("unavailable"); } }));
  assert.equal((await restarted.wait(initial.job_id)).takeover_command, undefined);
});

for (const stream of ["events", "stderr"] as const) {
  test(`JobManager persists and surfaces ${stream} truncation once while continuing to parse output`, async (t) => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `cc-jm-cap-${stream}-`)));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let callbacks!: DriverCallbacks;
    const driver = completingDriver({
      start: (_req, cb) => {
        callbacks = cb;
        return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
      },
    });
    const { manager, store, bindingStore, config, registry } = setupCustomManager(dir, driver, 256);
    t.after(() => manager.shutdown(50));
    let flaggedWrites = 0;
    const writeMeta = store.writeMeta.bind(store);
    store.writeMeta = (meta) => { if (meta.logs_truncated) flaggedWrites++; writeMeta(meta); };
    const initial = await manager.send({ cwd: dir, message: "noisy output", waitSeconds: 0 });
    callbacks.onStdoutLine('{"type":"thread.started","thread_id":"session"}');
    for (let i = 0; i < 5; i++) {
      if (stream === "events") callbacks.onStdoutLine(JSON.stringify({ text: "x".repeat(1024) }));
      else callbacks.onStderrChunk("é".repeat(1024));
    }
    assert.equal(flaggedWrites, 1);
    assert.equal(store.getMeta(initial.job_id)?.logs_truncated, true);
    const running = manager.status(initial.job_id);
    assert.ok("logs_truncated" in running);
    assert.equal(running.logs_truncated, true);
    assert.equal((await manager.wait(initial.job_id, 0)).logs_truncated, true);

    callbacks.onStdoutLine(JSON.stringify({ type: "item.completed", item: {
      type: "agent_message", text: "still responding",
    } }));
    assert.equal(store.getMeta(initial.job_id)?.phase, "responding");
    assert.equal(flaggedWrites, 2);
    callbacks.onStdoutLine(JSON.stringify({ type: "item.completed", item: {
      type: "agent_message", text: "final message after the log cap",
    } }));
    assert.equal(flaggedWrites, 2);
    callbacks.onExit({ exitCode: 0, signal: null });
    const finished = await manager.wait(initial.job_id, 5);
    assert.equal(finished.status, "completed");
    assert.equal(finished.logs_truncated, true);
    assert.equal(finished.last_message, "final message after the log cap");
    assert.equal(store.getSummary(initial.job_id)?.logs_truncated, true);
    const restarted = new JobManager(
      config,
      new RunStore(config.runsDir, config.maxLogBytes),
      bindingStore,
      registry,
    );
    assert.equal((await restarted.wait(initial.job_id)).logs_truncated, true);
    fs.rmSync(store.artifactPath(initial.job_id, "summary.json"));
    assert.equal((await restarted.wait(initial.job_id)).logs_truncated, true);
  });
}

test("JobManager enforces serial execution, Auto-Async wait, and cancel", async (t) => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-async-")));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, repoDir } = setupManager(tmpDir);

  const running = await manager.send({
    conversationId: "conv-serial",
    message: "[SLOW] heavy task",
    cwd: repoDir,
    waitSeconds: 0,
  });
  assert.equal(running.status, "running");

  // Serial guard blocks concurrent send/review while turn is active.
  await assert.rejects(
    () => manager.send({ conversationId: "conv-serial", message: "second", cwd: repoDir }),
    /already has an active turn running/,
  );
  await assert.rejects(
    () => manager.review({ conversationId: "conv-serial", cwd: repoDir }),
    /already has an active turn running/,
  );

  // wait() can infer job from conversationId.
  const finished = await manager.wait(undefined, 5, "conv-serial");
  assert.equal(finished.status, "completed");
  assert.equal(finished.last_message, "NEW:[SLOW] heavy task");

  // cancel() can infer active job from conversationId.
  const stuck = await manager.send({
    conversationId: "conv-serial",
    message: "[SLEEP_FOREVER]",
    cwd: repoDir,
    waitSeconds: 0,
  });
  assert.equal(stuck.status, "running");
  const cancelled = await manager.cancel(undefined, "conv-serial");
  assert.equal(cancelled.status, "cancelled");
});

test("JobManager handles finalization I/O errors and synchronous spawn rollback without lock leaks", async (t) => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-err-")));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, store, repoDir } = setupManager(tmpDir);

  let unhandled: unknown;
  const onUnhandled = (err: unknown) => { unhandled = err; };
  process.on("unhandledRejection", onUnhandled);
  const origWriteSummary = store.writeSummary.bind(store);
  store.writeSummary = () => { throw new Error("simulated ENOSPC"); };

  try {
    const brief = await manager.send({
      conversationId: "conv-err",
      message: "write fails at summary",
      cwd: repoDir,
      waitSeconds: 5,
    });
    assert.equal(brief.status, "completed");
    assert.match(brief.error ?? "", /simulated ENOSPC/);
    assert.equal(unhandled, undefined);
  } finally {
    store.writeSummary = origWriteSummary;
    process.off("unhandledRejection", onUnhandled);
  }

  await assert.rejects(
    () => manager.send({ conversationId: "conv-err", message: "bad arg", cwd: repoDir, extraArgs: ["\0"] }),
    /null bytes/,
  );

  const next = await manager.send({
    conversationId: "conv-err",
    message: "recovered cleanly",
    cwd: repoDir,
  });
  assert.equal(next.status, "completed");
});

test("JobManager shutdown escalates to SIGKILL for SIGTERM-ignoring workers and cancel->shutdown orphans", async (t) => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-jm-shutdown-")));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { manager, repoDir } = setupManager(tmpDir);

  const stubborn = await manager.send({
    message: "[IGNORE_SIGTERM]",
    cwd: repoDir,
    waitSeconds: 0,
  });
  assert.equal(stubborn.status, "running");
  await manager.shutdown(400);
  const status = manager.status(stubborn.job_id);
  assert.ok("status" in status);
  assert.equal(status.status, "cancelled");

  // Also test cancel -> immediate shutdown semantics:
  // 1) settled cancellation with a dead/fake pid must not escalate to forceKill;
  const runsDir = path.join(tmpDir, "runs2");
  const config = makeConfig("mock", runsDir, path.join(tmpDir, "bindings2.json"));
  const registry = new DriverRegistry();
  let forceKillCalls = 0;
  registry.register({
    name: "codex",
    capabilities: { resume: true, readOnly: true },
    takeoverCommand: (id) => `codex resume ${id}`,
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    start: (_req, cb) => ({
      pid: 999999,
      cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }),
      forceKill: () => { forceKillCalls++; },
    }),
  });
  const mgr2 = new JobManager(config, new RunStore(runsDir), new BindingStore(config.bindingsFile), registry);
  const job2 = await mgr2.send({ message: "cancel then shutdown", cwd: repoDir, waitSeconds: 0 });
  await mgr2.cancel(job2.job_id);
  await mgr2.shutdown(200);
  assert.equal(forceKillCalls, 0);

  // 2) unsettled cancel still escalates to forceKill on immediate shutdown.
  const runsDir3 = path.join(tmpDir, "runs3");
  const config3 = makeConfig("mock", runsDir3, path.join(tmpDir, "bindings3.json"));
  const registry3 = new DriverRegistry();
  let unsettledForceKills = 0;
  registry3.register({
    name: "codex",
    capabilities: { resume: true, readOnly: true },
    takeoverCommand: (id) => `codex resume ${id}`,
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    start: (_req, cb) => ({
      pid: undefined,
      cancel: () => {},
      forceKill: () => {
        unsettledForceKills++;
        cb.onExit({ exitCode: null, signal: "SIGKILL" });
      },
    }),
  });
  const mgr3 = new JobManager(config3, new RunStore(runsDir3), new BindingStore(config3.bindingsFile), registry3);
  const job3 = await mgr3.send({ message: "unsettled cancel then shutdown", cwd: repoDir, waitSeconds: 0 });
  const pendingCancel = mgr3.cancel(job3.job_id);
  await mgr3.shutdown(100);
  assert.equal(unsettledForceKills, 1);
  assert.equal((await pendingCancel).status, "cancelled");
});
