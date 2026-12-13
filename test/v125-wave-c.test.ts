import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config.js";
import { CodexExecDriver } from "../src/drivers/codex.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { GenericExecDriver } from "../src/drivers/generic.js";
import { JobManager } from "../src/jobs/manager.js";
import { readTerminalWaitBrief } from "../src/jobs/wait-bridge.js";
import { createProgressReporter } from "../src/mcp/progress.js";
import { BindingStore } from "../src/store/binding-store.js";
import { isProcessAlive } from "../src/store/file-lock.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, JobMeta, WorkerRunRequest } from "../src/types.js";

function fixture(t: TestContext, bridge = true) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-wave-c-")));
  const cwd = path.join(dir, "repo");
  const waitDir = path.join(dir, "wait");
  fs.mkdirSync(cwd);
  if (!bridge) fs.writeFileSync(waitDir, "");
  const config = loadConfig({
    COMMANDCODEX_HOME: dir, COMMANDCODEX_WAIT_DIR: waitDir, COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
    COMMANDCODEX_DEFAULT_MODEL: "default-model",
  });
  const store = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const callbacks = new Map<string, DriverCallbacks>();
  const requests: WorkerRunRequest[] = [];
  const driver = new CodexExecDriver(process.execPath);
  driver.start = (req, cb) => {
    requests.push(req);
    callbacks.set(req.jobId, cb);
    return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
  };
  registry.register(driver);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => { await manager.shutdown(100); fs.rmSync(dir, { recursive: true, force: true }); });
  const emit = (job: JobBrief, event: unknown) => callbacks.get(job.job_id)!.onStdoutLine(JSON.stringify(event));
  return {
    dir, cwd, waitDir, config, store, bindings, registry, callbacks, requests, manager, emit,
    status: (job: JobBrief) => manager.status(job.job_id) as JobBrief,
    send: (conversationId = "pair") => manager.send({ cwd, conversationId, message: "work", async: true }),
    finish(job: JobBrief, session?: string) {
      if (session) emit(job, { type: "thread.started", thread_id: session });
      emit(job, { type: "turn.completed" });
      callbacks.get(job.job_id)!.onExit({ exitCode: 0, signal: null });
      return manager.wait(job.job_id, 5);
    },
    storeJob(jobId: string, fields: Partial<JobMeta> = {}) {
      const now = new Date().toISOString();
      const meta: JobMeta = {
        job_id: jobId, cwd, worker: "codex", kind: "send", status: "running", permission_mode: "inherit",
        read_only: false, turn_number: 1, conversation_id: "pair", created_at: now, updated_at: now, ...fields,
      };
      store.createRun(meta, "fixture");
      return meta;
    },
  };
}

test("Codex rejects both cross-cwd resume paths before launch and releases the conversation and workspace locks", async (t) => {
  const f = fixture(t);
  const nested = path.join(f.cwd, "nested");
  fs.mkdirSync(nested);
  await f.finish(await f.send(), "paired");
  const binding = f.bindings.get("pair");
  for (const kind of ["send", "review"] as const) {
    const flag = kind === "review" ? "fresh_session=true" : "new_session=true";
    await assert.rejects(f.manager[kind]({ cwd: nested, conversationId: "pair", message: "move" }), {
      message: 'Paired session "paired" is bound to "' + f.cwd + '", but cwd is "' + nested +
        '". Codex resume stays in its original cwd; pass cwd="' + f.cwd + '", or pass ' + flag + ' to start a new session.',
    });
    assert.deepEqual(f.bindings.get("pair"), binding);
    assert.deepEqual(fs.readdirSync(path.join(f.config.runsDir, ".locks")), []);
  }
  assert.equal(f.requests.length, 1);
  assert.equal(f.store.listRuns().length, 1);
  const review = await f.manager.review({ cwd: nested, conversationId: "pair", freshSession: true });
  assert.equal((await f.finish(review, "cold")).resumed_session, false);
  assert.equal(f.bindings.get("pair")!.session_id, "paired");
  const send = await f.manager.send({ cwd: nested, conversationId: "pair", newSession: true, message: "new" });
  assert.equal((await f.finish(send, "replacement")).status, "completed");
  assert.equal(f.bindings.get("pair")!.cwd, nested);
});

test("warm reviews advance session turn numbers while only sends advance the binding count", async (t) => {
  const f = fixture(t);
  const first = await f.finish(await f.send(), "paired");
  const review = await f.manager.review({ cwd: f.cwd, conversationId: "pair" });
  await f.finish(review);
  assert.equal(f.bindings.get("pair")!.turn_count, 1);
  const third = await f.finish(await f.send());
  assert.deepEqual([first.turn_number, review.turn_number, third.turn_number], [1, 2, 3]);
  assert.equal(f.bindings.get("pair")!.turn_count, 2);
  assert.equal(third.parent_job_id, review.job_id);
  assert.deepEqual(f.store.queryRuns({ sessionId: "paired" }).map((m) => m.turn_number), [3, 2, 1]);
});

test("completion markers, exit codes, JSON errors and bounded stderr determine the terminal result", async (t) => {
  const f = fixture(t);
  const exit = (job: JobBrief, exitCode: number) => {
    f.callbacks.get(job.job_id)!.onExit({ exitCode, signal: null });
    return f.manager.wait(job.job_id, 5);
  };
  const missing = await f.send();
  f.emit(missing, { type: "item.completed", item: { type: "agent_message", text: "partial reply" } });
  const incomplete = await exit(missing, 0);
  assert.equal(incomplete.status, "failed");
  assert.equal(incomplete.error, "Worker exited 0 without completing a turn");
  assert.equal(f.store.getSummary(missing.job_id)!.last_message, "partial reply");
  const failed = await f.send();
  const tail = "first\n" + "x".repeat(410) + "\ninvalid profile";
  f.callbacks.get(failed.job_id)!.onStderrChunk("omit me\n" + tail + "\n\n");
  const brief = await exit(failed, 2);
  assert.equal(brief.status, "failed");
  assert.equal(brief.error, tail.slice(-400));
  assert.equal(f.store.getMeta(failed.job_id)!.error, brief.error);
  const longLine = await f.send();
  const diagnostic = "x".repeat(70000) + "invalid model";
  f.callbacks.get(longLine.job_id)!.onStderrChunk(diagnostic + "\n");
  assert.equal((await exit(longLine, 2)).error, diagnostic.slice(-400));
  const structured = await f.send();
  f.emit(structured, { type: "turn.failed", error: { message: "worker diagnostic" } });
  f.callbacks.get(structured.job_id)!.onStderrChunk("secondary message");
  assert.equal((await exit(structured, 1)).error, "worker diagnostic");
  assert.equal((await f.finish(await f.send())).status, "completed");
});

test("unscoped controls count historical runs and idle bindings as well as the active conversation", async (t) => {
  const f = fixture(t);
  const job = await f.send();
  assert.equal((await f.manager.wait(undefined, 0)).job_id, job.job_id);
  const other = path.join(f.dir, "other");
  fs.mkdirSync(other);
  f.manager.session({ action: "bind", conversationId: "second", cwd: other, sessionId: "idle" });
  const ambiguous = { message: "job_id or conversation_id is required when multiple conversations exist." };
  await assert.rejects(f.manager.cancel(), ambiguous);
  await assert.rejects(f.manager.wait(), ambiguous);
  assert.equal(f.status(job).status, "running");
  f.manager.session({ action: "reset", conversationId: "second" });
  assert.equal((await f.manager.cancel()).job_id, job.job_id);
  assert.equal((await f.manager.wait()).status, "cancelled");
  f.storeJob("historical", { status: "completed", conversation_id: "third" });
  await assert.rejects(f.manager.wait(), ambiguous);
  await assert.rejects(f.manager.cancel(), ambiguous);
  assert.equal((await f.manager.wait(undefined, 0, "pair")).job_id, job.job_id);
});

test("cross-namespace heartbeat keeps reservations and only an expired heartbeat permits crash recovery", async (t) => {
  const f = fixture(t);
  const dead = 2147483647;
  const job = f.storeJob("orphan", { pid: dead, owner_pid: dead });
  const heartbeat = "supervisor-" + dead + ".hb";
  const hbPath = path.join(f.waitDir, heartbeat);
  fs.writeFileSync(hbPath, "");
  const record = path.join(f.waitDir, "jobs", job.job_id + ".json");
  fs.writeFileSync(record, JSON.stringify({ job_id: job.job_id, status: "running", heartbeat_file: heartbeat, heartbeat_ttl_ms: 60000 }));
  assert.equal((await f.manager.wait(job.job_id, 0)).status, "running");
  await assert.rejects(f.send(), /already has an active turn/);
  await assert.rejects(f.manager.cancel(job.job_id), /live supervisor/);
  f.store.appendEventLine(job.job_id, JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "short reply" } }));
  fs.utimesSync(hbPath, new Date(0), new Date(0));
  const failed = await f.manager.wait(job.job_id, 0);
  assert.equal(failed.status, "failed");
  assert.equal(failed.last_message, "short reply");
  assert.equal(failed.last_message_file, undefined);
  assert.equal(failed.last_message_truncated, undefined);
  assert.equal(failed.hint, undefined);
  assert.equal(fs.readFileSync(f.store.artifactPath(job.job_id, "last-message.md"), "utf8"), "short reply");
  assert.equal(readTerminalWaitBrief(f.waitDir, job.job_id)?.status, "failed");
});

test("recovery retains the latest owner handoff and reserves its canonical workspace", async (t) => {
  const f = fixture(t);
  const alias = path.join(f.dir, "alias");
  fs.symlinkSync(f.cwd, alias, "dir");
  const job = f.storeJob("handoff");
  const getMeta = f.store.getMeta.bind(f.store);
  let reads = 0;
  const mock = t.mock.method(f.store, "getMeta", (id: string) => {
    const meta = getMeta(id);
    if (++reads === 2) f.store.writeMeta({ ...job, owner_pid: process.pid, cwd: alias, conversation_id: "new-owner" });
    return meta;
  });
  const peer = new JobManager(f.config, f.store, f.bindings, f.registry);
  mock.mock.restore();
  t.after(() => peer.shutdown(100));
  assert.equal(getMeta(job.job_id)!.status, "running");
  assert.equal(f.store.getSummary(job.job_id), undefined);
  await assert.rejects(peer.send({ cwd: f.cwd, conversationId: "other", message: "busy" }), /Working directory .*already has an active turn/);
  assert.equal(peer.session({ action: "get", conversationId: "new-owner" }).active_job_id, job.job_id);
});

test("recovery adopts published terminal summaries, repairs stale running records, and preserves clean bridge records", async (t) => {
  const f = fixture(t);
  for (const status of ["completed", "cancelled", "timed_out", "failed"] as const) {
    const job = f.storeJob(status, { last_error: "stale", phase: "preparing" });
    const finished = new Date(Date.parse(job.created_at) + 125).toISOString();
    const summary = {
      ...job, status, exit_code: status === "completed" ? 0 : 2, duration_ms: 125, error: status === "failed" ? "reason" : undefined,
      session_id: "recovered", warnings: ["model_mismatch_on_resume"], finished_at: finished, last_error: undefined,
      phase: undefined, last_message: "saved", watch_command: "watch", artifacts_dir: f.store.runDir(job.job_id),
    };
    f.store.writeSummary(job.job_id, summary);
    const saved = fs.readFileSync(f.store.artifactPath(job.job_id, "summary.json"), "utf8");
    const recovered = await f.manager.wait(job.job_id, 0);
    assert.equal(recovered.status, status);
    assert.equal(recovered.last_message, "saved");
    assert.equal(recovered.last_error, undefined);
    const meta = f.store.getMeta(job.job_id)!;
    for (const key of ["status", "exit_code", "duration_ms", "error", "session_id", "warnings", "finished_at"] as const) {
      assert.deepEqual(meta[key], summary[key]);
    }
    assert.equal(fs.readFileSync(f.store.artifactPath(job.job_id, "summary.json"), "utf8"), saved);
    const record = path.join(f.waitDir, "jobs", job.job_id + ".json");
    fs.writeFileSync(record, JSON.stringify({ job_id: job.job_id, status: "running" }));
    await f.manager.wait(job.job_id, 0);
    assert.equal(readTerminalWaitBrief(f.waitDir, job.job_id)?.last_message, "saved");
    const clean = fs.readFileSync(record, "utf8") + "\n";
    fs.writeFileSync(record, clean);
    await f.manager.wait(job.job_id, 0);
    assert.equal(fs.readFileSync(record, "utf8"), clean);
  }
});

test("activity reads command positions across quotes, shell lists, assignments and wrappers", async (t) => {
  const f = fixture(t);
  const job = await f.send();
  for (const [phase, commands] of [
    ["executing", ['rg "vitest"', "rg --files", "grep -e 'npm test; pytest' .", 'echo "a | jest && cargo test"',
      "command -v pytest", "python3 script.py -m unittest", 'node -e "require(\'node:test\')"',
      "rg apply_patch", "printf 'hello\\n' # ; pnpm test"]],
    ["testing", ["ENV=1 vitest run", "python3 -m unittest", "/tmp/venv/bin/python3.12 -B -W ignore -m unittest",
      "git status && npm test", "true || cargo test", "echo start; pnpm test", "cat file | go test ./...",
      "/bin/bash -lc 'pwd\nnode --test'", "env -u OLD VALUE='a b' timeout -k 1 3s nice -n 2 nohup exec command time -p ./bin/pytest -q",
      "jest", "playwright test", "mocha", "ava", "tap", "bun test", "yarn test"]],
  ] as const) {
    for (const command of commands) {
      const item = { id: "cmd", type: "command_execution", command };
      f.emit(job, { type: "item.started", item });
      assert.equal(f.status(job).phase, phase, command);
      f.emit(job, { type: "item.completed", item: { ...item, exit_code: 0 } });
    }
  }
  await f.finish(job);
});

test("parallel MCP calls and shell commands with the same ID retain their own activity", async (t) => {
  const f = fixture(t);
  const job = await f.send();
  const cmd = { id: "1", type: "command_execution", command: "npm test" };
  const tool = { id: "1", type: "mcp_tool_call", server: "docs", tool: "search" };
  const other = { type: "mcp_tool_call", tool: "lookup" };
  f.emit(job, { type: "item.started", item: cmd });
  f.emit(job, { type: "item.started", item: tool });
  assert.equal(f.status(job).phase, "executing");
  assert.equal(f.status(job).current_activity, "mcp: docs/search");
  f.emit(job, { type: "item.completed", item: { type: "reasoning", text: "waiting for search" } });
  assert.equal(f.status(job).current_activity, "mcp: docs/search");
  f.emit(job, { type: "item.started", item: other });
  assert.equal(f.status(job).current_activity, "mcp: lookup");
  f.emit(job, { type: "item.completed", item: { ...other, error: "offline" } });
  assert.equal(f.status(job).current_activity, "mcp: docs/search");
  f.emit(job, { type: "item.completed", item: tool });
  assert.equal(f.status(job).phase, "testing");
  assert.equal(f.status(job).current_activity, "running: npm test");
  f.emit(job, { type: "item.started", item: other });
  f.emit(job, { type: "item.completed", item: { type: "command_execution", exit_code: 0 } });
  assert.equal(f.status(job).current_activity, "mcp: lookup");
  f.emit(job, { type: "item.completed", item: other });
  assert.equal(f.status(job).phase, "thinking");
  await f.finish(job);
});

test("a clipped generic worker line persists a warning and omits unsupported model and effort", async (t) => {
  const f = fixture(t);
  const driver = new GenericExecDriver({
    name: "generic", command: process.execPath, args: ["-e", [
      'console.log(JSON.stringify({text:"x".repeat(300000)}));',
      'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"done"}}));',
    ].join("\n")],
  }, 256 * 1024);
  f.registry.register(driver);
  const job = await f.manager.send({ cwd: f.cwd, worker: driver.name, message: "noisy", reasoningEffort: "high", waitSeconds: 5 });
  assert.equal(job.status, "completed");
  assert.equal(job.last_message, "done");
  assert.equal(job.logs_truncated, true);
  const meta = JSON.parse(fs.readFileSync(f.store.artifactPath(job.job_id, "meta.json"), "utf8"));
  assert.equal(meta.logs_truncated, true);
  assert.equal(Object.hasOwn(meta, "model"), false);
  assert.equal(Object.hasOwn(meta, "reasoning_effort"), false);
  const lines = fs.readFileSync(f.store.artifactPath(job.job_id, "events.jsonl"), "utf8").trimEnd().split("\n");
  assert.deepEqual(JSON.parse(lines[0]), { type: "warning", message: "...(oversized JSONL line truncated)" });
  assert.deepEqual(JSON.parse(lines[1]), { type: "item.completed", item: { type: "agent_message", text: "done" } });

  for (const capabilities of [undefined, { resume: false, readOnly: false, model: true, reasoningEffort: true }]) {
    f.registry.register({ name: "custom", capabilities, checkHealth: () => driver.checkHealth(),
      takeoverCommand: () => "", start: driver.start.bind(driver) });
    const custom = await f.manager.send({ cwd: f.cwd, worker: "custom", message: "run", reasoningEffort: "high", waitSeconds: 5 });
    assert.equal(custom.model, "default-model");
    assert.equal(custom.reasoning_effort, "high");
  }
});

test("Git evidence accepts absolute paths outside the worker subdirectory and reports a missing baseline", async (t) => {
  const f = fixture(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("config", "user.name", "test");
  git("config", "user.email", "test@local");
  git("config", "commit.gpgsign", "false");
  const nested = path.join(f.cwd, "module");
  const file = path.join(f.cwd, "tracked");
  fs.mkdirSync(nested);
  fs.writeFileSync(file, "before\n");
  git("add", "tracked");
  git("commit", "-qm", "base");
  const job = await f.manager.send({ cwd: nested, message: "edit", allowedPaths: [file] });
  fs.writeFileSync(file, "after\n");
  const done = await f.finish(job);
  assert.deepEqual(done.git_evidence?.turn_changed_files, ["tracked"]);
  assert.deepEqual(done.git_evidence?.unexpected_changed_files, []);
  const missing = await f.send();
  assert.ok(missing.turn_baseline_ref);
  assert.notEqual(missing.turn_baseline_ref, git("rev-parse", "HEAD").trim());
  fs.writeFileSync(file, "changed again\n");
  git("prune", "--expire=now");
  assert.throws(() => git("cat-file", "-e", missing.turn_baseline_ref!));
  const evidence = (await f.finish(missing)).git_evidence!;
  assert.equal(evidence.turn_changed_files, undefined);
  assert.match(evidence.error!, /git diff --no-renames --name-only/);
  assert.ok(evidence.error!.includes(missing.turn_baseline_ref!));
});

test("an unavailable wait bridge returns actionable live, stored and busy responses", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = fixture(t, false);
  const job = await f.send();
  const peer = new JobManager(f.config, f.store, f.bindings, f.registry);
  t.after(() => peer.shutdown(100));
  for (const brief of [job, f.status(job), await peer.wait(job.job_id, 0)]) {
    assert.equal(Object.hasOwn(brief, "await_command"), false);
    assert.equal(brief.hint, "Still running. Wait with worker_wait(job_id) or inspect worker_status(job_id).");
  }
  for (const conversationId of ["pair", "other"]) {
    await assert.rejects(f.send(conversationId), (err: Error) => {
      assert.ok(err.message.includes(job.job_id));
      assert.match(err.message, /worker_wait/);
      assert.doesNotMatch(err.message, /await_command|undefined/);
      return true;
    });
  }
  await f.finish(job);
});

test("detached cancellation kills the worker first and lets the runner publish after a slow finalization", { timeout: 18000 }, async (t) => {
  const f = fixture(t);
  f.config.codexBin = path.join(f.dir, "worker.mjs");
  fs.writeFileSync(f.config.codexBin, [
    "#!/usr/bin/env node", 'process.on("SIGTERM", () => {});',
    'console.log(JSON.stringify({ type:"thread.started", thread_id:"slow-finalize" }));',
    'console.log(JSON.stringify({ type:"item.completed", item:{type:"agent_message",text:"published by runner"} }));',
    'setInterval(() => {}, 1000);',
  ].join("\n"), { mode: 0o755 });
  const entry = path.join(f.dir, "runner.mjs");
  const moduleUrl = (file: string) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../..", "dist", file)).href);
  fs.writeFileSync(entry, [
    "import { CodexExecDriver } from " + moduleUrl("drivers/codex.js") + ";",
    "import { RunStore } from " + moduleUrl("store/run-store.js") + ";",
    "const start = CodexExecDriver.prototype.start;",
    "CodexExecDriver.prototype.start = function(...args) { return { ...start.apply(this, args), cancel() {} }; };",
    "const publish = RunStore.prototype.writeSummary;",
    "RunStore.prototype.writeSummary = function(...args) {",
    "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3700);",
    "  return publish.apply(this, args);",
    "};",
    "await import(" + moduleUrl("index.js") + ");",
  ].join("\n"));
  const supervisor = new JobManager(f.config, f.store, f.bindings, f.registry, { detachedRunnerEntry: entry });
  const job = await supervisor.send({ cwd: f.cwd, conversationId: "detached", message: "work", async: true });
  let meta = f.store.getMeta(job.job_id)!;
  try {
    const deadline = Date.now() + 5000;
    while (!meta.session_id && Date.now() < deadline) {
      await delay(25);
      meta = f.store.getMeta(job.job_id)!;
    }
    assert.equal(meta.session_id, "slow-finalize");
    assert.ok(meta.pid && meta.runner_pid);
    const started = Date.now();
    const brief = await supervisor.cancel(job.job_id);
    assert.ok(Date.now() - started >= 7000);
    assert.equal(isProcessAlive(meta.pid), false);
    assert.equal(brief.status, "cancelled");
    assert.equal(brief.last_message, "published by runner");
    assert.equal(f.store.getMeta(job.job_id)?.signal, "SIGKILL");
    assert.equal(f.store.getSummary(job.job_id)?.last_message, brief.last_message);
    const exitDeadline = Date.now() + 1500;
    while (isProcessAlive(meta.runner_pid) && Date.now() < exitDeadline) await delay(20);
    assert.equal(isProcessAlive(meta.runner_pid), false);
    assert.equal(readTerminalWaitBrief(f.waitDir, job.job_id)?.last_message, brief.last_message);
    assert.deepEqual(fs.readdirSync(path.join(f.config.runsDir, ".locks")), []);
  } finally {
    for (const pid of [meta.pid, meta.runner_pid]) {
      if (pid && isProcessAlive(pid)) process.kill(-pid, "SIGKILL");
    }
    await supervisor.shutdown(100);
  }
});

test("MCP progress closes synchronously to new updates and returns with a notification still pending", async () => {
  let now = 0, sends = 0;
  const reporter = createProgressReporter({
    _meta: { progressToken: 0 },
    sendNotification: () => { sends++; return new Promise(() => {}); },
  }, () => now);
  const brief = { job_id: "slow", status: "running" } as JobBrief;
  reporter.onProgress!(brief);
  const closing = reporter.close();
  now += 2000;
  reporter.onProgress!(brief);
  assert.equal(sends, 1);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([closing, new Promise<void>((_, reject) => {
      timer = setTimeout(() => reject(new Error("progress.close exceeded 500ms")), 500);
    })]);
  } finally { clearTimeout(timer); }
});
