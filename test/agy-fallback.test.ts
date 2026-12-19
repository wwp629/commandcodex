import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadRolesConfig, saveRoleConfig } from "../src/config.js";
import { AgyExecDriver, buildAgyArgs, filterAgyReadOnlyArgs } from "../src/drivers/agy.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JsonlStreamParser } from "../src/drivers/jsonl-parser.js";
import { JobManager } from "../src/jobs/manager.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { AppConfig, DriverCallbacks, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CLI_ENTRY = path.join(REPO_ROOT, "dist", "index.js");

function makeReq(overrides: Partial<WorkerRunRequest> = {}): WorkerRunRequest {
  return {
    jobId: "job-agy-1",
    kind: "send",
    cwd: "/repo",
    prompt: "hello agy",
    permissionMode: "inherit",
    extraArgs: [],
    ...overrides,
  };
}

test("buildAgyArgs builds read-only/write flags, effort deduplication, resume, and rejects unsafe args", () => {
  const writeArgs = buildAgyArgs(
    makeReq({
      permissionMode: "bypass",
      model: "gemini-helium",
      reasoningEffort: "high",
      resume: true,
      sessionId: "sess-agy-1",
    }),
  );
  assert.deepEqual(writeArgs, [
    "--print", "hello agy",
    "--output-format", "stream-json",
    "--no-server",
    "--model", "gemini-helium",
    "--effort", "high",
    "--dangerously-skip-permissions",
    "--resume", "sess-agy-1",
  ]);

  const inheritArgs = buildAgyArgs(makeReq({ permissionMode: "inherit" }));
  assert.ok(!inheritArgs.includes("--dangerously-skip-permissions"));
  assert.ok(!inheritArgs.includes("--mode"));

  assert.throws(
    () => buildAgyArgs(makeReq({ permissionMode: "workspace-write" })),
    /does not enforce workspace-write/,
  );

  for (const suffix of ["low", "medium", "high", "xhigh", "max"]) {
    const args = buildAgyArgs(
      makeReq({ model: `gemini-helium-${suffix}`, reasoningEffort: "high" }),
    );
    assert.ok(!args.includes("--effort"), `model ending in -${suffix} should omit --effort`);
  }

  const roArgs = buildAgyArgs(
    makeReq({ kind: "review", permissionMode: "read-only" }),
  );
  assert.ok(roArgs.includes("--mode"));
  assert.equal(roArgs[roArgs.indexOf("--mode") + 1], "plan");
  assert.ok(!roArgs.includes("--dangerously-skip-permissions"));

  assert.deepEqual(
    filterAgyReadOnlyArgs([
      "--dangerously-skip-permissions",
      "--mode", "acceptEdits",
      "--settings=/tmp/x.json",
      "--add-dir", "/etc",
      "--agent", "custom",
      "--sandbox",
      "--safe-flag", "val",
    ]),
    ["--safe-flag", "val"],
  );

  assert.throws(
    () => buildAgyArgs(makeReq({ permissionMode: "read-only", extraArgs: ["--mode", "auto"] })),
    /unsafe extra_args/,
  );
  assert.throws(
    () => buildAgyArgs(makeReq({ permissionMode: "read-only", extraArgs: ["--dangerously-skip-permissions"] })),
    /unsafe extra_args/,
  );
  assert.throws(
    () => buildAgyArgs(makeReq({ permissionMode: "read-only", networkAccess: true })),
    /network_access/,
  );
  assert.throws(
    () => buildAgyArgs(makeReq({ resume: true })),
    /sessionId/,
  );
});

test("AgyExecDriver.start injects COMMANDCODEX_GUARD_MODE=off", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-agy-driver-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mockBin = path.join(dir, "mock-agy.mjs");
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
console.log(JSON.stringify({ event: "init", conversation_id: "agy-env-1" }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy-env-1", status: "SUCCESS", response: "guard=" + (process.env.COMMANDCODEX_GUARD_MODE ?? "") } }));
`,
    { mode: 0o755 },
  );

  const driver = new AgyExecDriver(mockBin);
  const lines: string[] = [];
  await new Promise<void>((resolve, reject) => {
    driver.start(makeReq({ cwd: dir }), {
      onStdoutLine: (line) => lines.push(line),
      onStderrChunk: () => {},
      onExit: (res) => (res.exitCode === 0 ? resolve() : reject(new Error(String(res.error ?? res.exitCode)))),
    });
  });

  const parser = new JsonlStreamParser();
  for (const line of lines) parser.parseLine(line);
  const snap = parser.getSnapshot();
  assert.equal(snap.turnCompleted, true);
  assert.equal(snap.lastAgentMessage, "guard=off");
});

test("JsonlStreamParser handles agy stream-json deltas, cache_read_tokens, and CodeBuddy 429 errors", () => {
  const agyParser = new JsonlStreamParser();
  const events = agyParser.push([
    JSON.stringify({ event: "init", conversation_id: "agy-conv-1" }),
    JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy-conv-1", step_type: "agent_response", step_index: 1, text_delta: "Hello " } }),
    JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy-conv-1", step_type: "agent_response", step_index: 1, text_delta: "world", state: "DONE" } }),
    JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy-conv-1", step_type: "agent_response", step_index: 2, text_delta: "Final ", usage: { input_tokens: 100, cache_read_tokens: 40, output_tokens: 12 } } }),
    JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy-conv-1", step_type: "agent_response", step_index: 2, text_delta: "answer", state: "DONE" } }),
    JSON.stringify({ event: "result", result: { conversation_id: "agy-conv-1", status: "SUCCESS", response: "fallback text", usage: { input_tokens: 120, cache_read_tokens: 55, output_tokens: 20 } } }),
  ].join("\n") + "\n");
  assert.equal(events.at(0)?.kind, "thread_started");
  assert.equal(events.at(-1)?.kind, "turn_completed");
  const snap = agyParser.getSnapshot();
  assert.equal(snap.sessionId, "agy-conv-1");
  assert.equal(snap.lastAgentMessage, "Final answer");
  assert.equal(snap.turnCompleted, true);
  assert.equal(snap.turnFailed, false);
  assert.deepEqual(snap.usage, { input_tokens: 120, cached_input_tokens: 55, output_tokens: 20 });

  const agyFail = new JsonlStreamParser();
  agyFail.parseLine(JSON.stringify({
    event: "result",
    result: { conversation_id: "agy-conv-2", status: "FAILED", error: { message: "429 quota exceeded" } },
  }));
  assert.equal(agyFail.getSnapshot().turnFailed, true);
  assert.deepEqual(agyFail.getSnapshot().errors, ["429 quota exceeded"]);

  const cbNonEmpty = new JsonlStreamParser();
  cbNonEmpty.parseLine(JSON.stringify({
    type: "result",
    is_error: true,
    session_id: "cb-1",
    result: "API Error: 429 超出频率限制",
  }));
  assert.equal(cbNonEmpty.getSnapshot().turnFailed, true);
  assert.deepEqual(cbNonEmpty.getSnapshot().errors, ["API Error: 429 超出频率限制"]);

  const cbBlank = new JsonlStreamParser();
  cbBlank.parseLine(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "429 rate limit reached" }] },
  }));
  cbBlank.parseLine(JSON.stringify({
    type: "result",
    is_error: true,
    session_id: "cb-2",
    result: "   ",
  }));
  assert.equal(cbBlank.getSnapshot().turnFailed, true);
  assert.deepEqual(cbBlank.getSnapshot().errors, ["429 rate limit reached"]);
});

test("saveRoleConfig/loadRolesConfig and config CLI manage role fallback lifecycle", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-roles-fb-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, "config.json");

  saveRoleConfig(configFile, "execute", {
    worker: "codebuddy",
    model: "deepseek-v4.1-flash",
    fallback: { worker: "agy", model: "gemini-helium-high", reasoning_effort: "high" },
  });
  const loaded = loadRolesConfig(configFile);
  assert.deepEqual(loaded.roles.execute?.fallback, {
    worker: "agy",
    model: "gemini-helium-high",
    reasoning_effort: "high",
  });
  // Mutating returned object does not corrupt cache
  loaded.roles.execute!.fallback!.model = "mutated";
  assert.equal(loadRolesConfig(configFile).roles.execute?.fallback?.model, "gemini-helium-high");

  saveRoleConfig(configFile, "execute", {
    worker: "codebuddy",
    model: "deepseek-v4.1-flash",
  });
  assert.equal(loadRolesConfig(configFile).roles.execute?.fallback, undefined);

  const env = { ...process.env, COMMANDCODEX_HOME: dir, COMMANDCODEX_CONFIG_FILE: configFile };
  const setWithFb = spawnSync(process.execPath, [
    CLI_ENTRY, "config", "set", "execute", "deepseek-v4.1-flash",
    "--worker", "codebuddy",
    "--fallback-worker", "agy",
    "--fallback-model", "gemini-helium-high",
  ], { encoding: "utf8", env });
  assert.equal(setWithFb.status, 0, setWithFb.stderr);
  assert.deepEqual(JSON.parse(setWithFb.stdout).roles.execute.fallback, {
    worker: "agy",
    model: "gemini-helium-high",
  });

  const setPreserve = spawnSync(process.execPath, [
    CLI_ENTRY, "config", "set", "execute", "deepseek-v4.2",
    "--worker", "codebuddy",
  ], { encoding: "utf8", env });
  assert.equal(setPreserve.status, 0, setPreserve.stderr);
  assert.equal(JSON.parse(setPreserve.stdout).roles.execute.model, "deepseek-v4.2");
  assert.deepEqual(JSON.parse(setPreserve.stdout).roles.execute.fallback, {
    worker: "agy",
    model: "gemini-helium-high",
  });

  const setClear = spawnSync(process.execPath, [
    CLI_ENTRY, "config", "set", "execute", "deepseek-v4.2",
    "--worker", "codebuddy",
    "--clear-fallback",
  ], { encoding: "utf8", env });
  assert.equal(setClear.status, 0, setClear.stderr);
  assert.equal(JSON.parse(setClear.stdout).roles.execute.fallback, undefined);
});

function createFallbackFixture(
  t: test.TestContext,
  primary: WorkerDriver,
  fallback: WorkerDriver,
) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-fb-jm-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  const configFile = path.join(dir, "config.json");
  saveRoleConfig(configFile, "execute", {
    worker: primary.name,
    model: "primary-model",
    fallback: { worker: fallback.name, model: "fallback-model" },
  });

  const config: AppConfig = {
    waitDir: path.join(dir, "wait"),
    defaultWorkspaceNetwork: false,
    detachJobs: false,
    codexBin: "codex",
    runsDir: path.join(dir, "runs"),
    bindingsFile: path.join(dir, "bindings.json"),
    rolesConfigFile: configFile,
    maxLogBytes: 1024 * 1024,
    defaultWorker: primary.name,
    defaultPermissionMode: "workspace-write",
    extraArgs: [],
    defaultWaitSeconds: 10,
    maxWaitSeconds: 55,
    defaultTimeoutSeconds: 30,
    defaultIdleTimeoutSeconds: 0,
  };
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindingStore = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  registry.register(primary);
  registry.register(fallback);
  const manager = new JobManager(config, store, bindingStore, registry);
  return { manager, repoDir };
}

function makeMockDriver(
  name: string,
  run: (req: WorkerRunRequest, emit: (obj: unknown) => void) => { exitCode: number; error?: string },
): WorkerDriver {
  let seq = 0;
  return {
    name,
    capabilities: {
      resume: true,
      readOnly: true,
      images: false,
      model: true,
      reasoningEffort: true,
      requireTurnCompleted: true,
      usageMode: "turn",
    },
    start(req: WorkerRunRequest, callbacks: DriverCallbacks) {
      const sid = req.sessionId ?? `${name}-s${++seq}`;
      queueMicrotask(() => {
        callbacks.onSpawned?.(process.pid);
        const emit = (obj: unknown) => callbacks.onStdoutLine(JSON.stringify(obj));
        emit({ type: "thread.started", thread_id: sid });
        const result = run(req, emit);
        callbacks.onExit({ exitCode: result.exitCode, signal: null, error: result.error });
      });
      return { pid: process.pid, cancel: () => false };
    },
    async checkHealth() {
      return { ok: true, worker: name, version: "mock" };
    },
    takeoverCommand(sessionId: string) {
      return `${name} -r ${sessionId}`;
    },
  };
}

test("JobManager auto-falls back once on 429 rate limit with 0 changed files", async (t) => {
  const calls: string[] = [];
  const primary = makeMockDriver("primary", (_req, emit) => {
    calls.push("primary");
    emit({ type: "result", is_error: true, result: "429 超出频率限制" });
    return { exitCode: 1 };
  });
  const fallback = makeMockDriver("agy", (req, emit) => {
    calls.push(`agy:${req.model}`);
    emit({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "fallback succeeded" } });
    emit({ type: "turn.completed", usage: { input_tokens: 5, cached_input_tokens: 1, output_tokens: 3 } });
    return { exitCode: 0 };
  });

  const { manager, repoDir } = createFallbackFixture(t, primary, fallback);
  const brief = await manager.send({ conversationId: "conv-fb-ok", cwd: repoDir, message: "run task", waitSeconds: 10 });
  assert.equal(brief.status, "completed");
  assert.equal(brief.worker, "agy");
  assert.equal(brief.last_message, "fallback succeeded");
  assert.ok(brief.warnings?.includes("role_fallback_activated"));
  assert.deepEqual(calls, ["primary", "agy:fallback-model"]);
});

test("JobManager does not fall back on explicit override, non-429 failure, or dirty workspace", async (t) => {
  // (a) Explicit worker or model override
  {
    let fbCalls = 0;
    const primary = makeMockDriver("primary", (_req, emit) => {
      emit({ type: "result", is_error: true, result: "429 rate limit" });
      return { exitCode: 1 };
    });
    const fallback = makeMockDriver("agy", (_req, emit) => {
      fbCalls++;
      emit({ type: "turn.completed" });
      return { exitCode: 0 };
    });
    const { manager, repoDir } = createFallbackFixture(t, primary, fallback);
    const b1 = await manager.send({ conversationId: "c-ov-w", cwd: repoDir, worker: "primary", message: "hi", waitSeconds: 10 });
    const b2 = await manager.send({ conversationId: "c-ov-m", cwd: repoDir, model: "primary-model", message: "hi", waitSeconds: 10 });
    assert.equal(b1.status, "failed");
    assert.equal(b2.status, "failed");
    assert.equal(fbCalls, 0);
  }

  // (b) Non-rate-limit failure
  {
    let fbCalls = 0;
    const primary = makeMockDriver("primary", (_req, emit) => {
      emit({ type: "result", is_error: true, result: "SyntaxError: unexpected token" });
      return { exitCode: 1 };
    });
    const fallback = makeMockDriver("agy", (_req, emit) => {
      fbCalls++;
      emit({ type: "turn.completed" });
      return { exitCode: 0 };
    });
    const { manager, repoDir } = createFallbackFixture(t, primary, fallback);
    const brief = await manager.send({ conversationId: "c-syntax", cwd: repoDir, message: "hi", waitSeconds: 10 });
    assert.equal(brief.status, "failed");
    assert.equal(fbCalls, 0);
  }

  // (c) Primary modified files before hitting 429
  {
    let fbCalls = 0;
    const primary = makeMockDriver("primary", (req, emit) => {
      fs.writeFileSync(path.join(req.cwd, "a.ts"), "export const a = 999;\n");
      emit({ type: "result", is_error: true, result: "429 超出频率限制" });
      return { exitCode: 1 };
    });
    const fallback = makeMockDriver("agy", (_req, emit) => {
      fbCalls++;
      emit({ type: "turn.completed" });
      return { exitCode: 0 };
    });
    const { manager, repoDir } = createFallbackFixture(t, primary, fallback);
    const brief = await manager.send({ conversationId: "c-dirty", cwd: repoDir, message: "hi", waitSeconds: 10 });
    assert.equal(brief.status, "failed");
    assert.equal(fbCalls, 0);
  }

  // (d) Non-git workspace lacks complete zero-change proof -> must not retry writable turn
  {
    let fbCalls = 0;
    const nonGitDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-agy-nongit-")));
    t.after(() => fs.rmSync(nonGitDir, { recursive: true, force: true }));
    const primary = makeMockDriver("primary", (_req, emit) => {
      emit({ type: "result", is_error: true, result: "429 rate limit" });
      return { exitCode: 1 };
    });
    const fallback = makeMockDriver("agy", (_req, emit) => {
      fbCalls++;
      emit({ type: "turn.completed" });
      return { exitCode: 0 };
    });
    const { manager } = createFallbackFixture(t, primary, fallback);
    const brief = await manager.send({ conversationId: "c-nongit", cwd: nonGitDir, message: "hi", waitSeconds: 10 });
    assert.equal(brief.status, "failed");
    assert.equal(fbCalls, 0);
  }

  // (e) Ignored file edited before 429 -> must not retry writable turn
  {
    let fbCalls = 0;
    const primary = makeMockDriver("primary", (req, emit) => {
      fs.writeFileSync(path.join(req.cwd, ".gitignore"), "ignored.ts\n");
      execFileSync("git", ["add", ".gitignore"], { cwd: req.cwd });
      execFileSync("git", ["commit", "-q", "-m", "ignore"], { cwd: req.cwd });
      fs.writeFileSync(path.join(req.cwd, "ignored.ts"), "export const x = 1;\n");
      emit({ type: "file_change", item: { id: "fc1", type: "file_change", changes: [{ path: path.join(req.cwd, "ignored.ts") }] } });
      emit({ type: "result", is_error: true, result: "429 rate limit" });
      return { exitCode: 1 };
    });
    const fallback = makeMockDriver("agy", (_req, emit) => {
      fbCalls++;
      emit({ type: "turn.completed" });
      return { exitCode: 0 };
    });
    const { manager, repoDir } = createFallbackFixture(t, primary, fallback);
    const brief = await manager.send({ conversationId: "c-ignored-dirty", cwd: repoDir, message: "hi", waitSeconds: 10 });
    assert.equal(brief.status, "failed");
    assert.equal(fbCalls, 0);
  }
});

test("same-worker isolated review fallback forces a fresh session instead of resuming rate-limited reviewer", async (t) => {
  let callNum = 0;
  const seenSessions: Array<{ resume?: boolean; sessionId?: string; model?: string }> = [];
  const reviewer = makeMockDriver("reviewer", (req, emit) => {
    callNum++;
    seenSessions.push({ resume: req.resume, sessionId: req.sessionId, model: req.model });
    if (callNum === 2) {
      emit({ type: "result", is_error: true, result: "429 rate limit" });
      return { exitCode: 1 };
    }
    emit({
      type: "item.completed",
      item: {
        id: `m-${callNum}`,
        type: "agent_message",
        text: JSON.stringify({ verdict: "APPROVE", summary: "ok", findings: [] }),
      },
    });
    emit({ type: "turn.completed" });
    return { exitCode: 0 };
  });

  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-rev-fb-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  const configFile = path.join(dir, "config.json");
  saveRoleConfig(configFile, "review", {
    worker: "reviewer",
    model: "rev-primary",
    fallback: { worker: "reviewer", model: "rev-fallback" },
  });
  const config: AppConfig = {
    waitDir: path.join(dir, "wait"),
    defaultWorkspaceNetwork: false,
    detachJobs: false,
    codexBin: "codex",
    runsDir: path.join(dir, "runs"),
    bindingsFile: path.join(dir, "bindings.json"),
    rolesConfigFile: configFile,
    maxLogBytes: 1024 * 1024,
    defaultWorker: "reviewer",
    defaultPermissionMode: "inherit",
    extraArgs: [],
    defaultWaitSeconds: 10,
    maxWaitSeconds: 55,
    defaultTimeoutSeconds: 30,
    defaultIdleTimeoutSeconds: 0,
  };
  const registry = new DriverRegistry();
  registry.register(reviewer);
  const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), new BindingStore(config.bindingsFile), registry);

  const first = await manager.review({ conversationId: "conv-rev-iso", cwd: repoDir, sessionMode: "isolated", waitSeconds: 10 });
  assert.equal(first.status, "completed");
  const second = await manager.review({ conversationId: "conv-rev-iso", cwd: repoDir, sessionMode: "isolated", waitSeconds: 10 });
  assert.equal(second.status, "completed");
  assert.ok(second.warnings?.includes("role_fallback_activated"));
  assert.equal(seenSessions.length, 3);
  assert.equal(seenSessions[1].resume, true);
  assert.equal(seenSessions[2].resume, false);
  assert.equal(seenSessions[2].sessionId, undefined);
  assert.equal(seenSessions[2].model, "rev-fallback");
});
