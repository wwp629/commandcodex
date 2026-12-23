import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BUILTIN_ROLE_PRESETS, loadRolesConfig, saveRoleConfig } from "../src/config.js";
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
  assert.deepEqual(snap.usage, { input_tokens: 175, cached_input_tokens: 55, output_tokens: 20 });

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

  const toolParser = new JsonlStreamParser();
  const fullCmd = "npm run build && node --test dist-test/test/agy-fallback.test.js --reporter=spec";
  const truncCmd = "npm run build && node --test dist-test/test/agy-fallback.test.js …";
  const evCmdActive = toolParser.parseLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "agy-tool-1",
      step_type: "tool",
      step_index: 10,
      state: "ACTIVE",
      tool_name: "run_command",
      tool_info: { parameters: { CommandLine: fullCmd } },
    },
  }));
  const evCmdDone = toolParser.parseLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "agy-tool-1",
      step_type: "tool",
      step_index: 10,
      state: "DONE",
      tool_name: "run_command",
      tool_info: { parameters: { CommandLine: truncCmd }, output: "ok\nCommand exited with code 0\n" },
    },
  }));
  const evCmdFail = toolParser.parseLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "agy-tool-1",
      step_type: "tool",
      step_index: 11,
      state: "DONE",
      tool_name: "run_command",
      tool_info: { parameters: { CommandLine: "node bad.js" }, output: "boom\nCommand exited with code 2\n" },
    },
  }));
  const evCmdErr = toolParser.parseLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "agy-tool-1",
      step_type: "tool",
      step_index: 12,
      state: "ERROR",
      tool_name: "run_command",
      tool_info: { parameters: { CommandLine: "node crash.js" }, error: { message: "spawn ENOENT" } },
    },
  }));
  toolParser.parseLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "agy-tool-1",
      step_type: "tool",
      step_index: 20,
      state: "ACTIVE",
      tool_name: "edit_file",
      tool_info: { parameters: { Path: "/repo/src/ok.ts" } },
    },
  }));
  const evEditDone = toolParser.parseLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "agy-tool-1",
      step_type: "tool",
      step_index: 20,
      state: "DONE",
      tool_name: "edit_file",
      tool_info: { parameters: { Path: "/repo/src/ok.ts" } },
    },
  }));
  toolParser.parseLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "agy-tool-1",
      step_type: "tool",
      step_index: 21,
      state: "ACTIVE",
      tool_name: "edit_file",
      tool_info: { parameters: { Path: "/repo/src/fail.ts" } },
    },
  }));
  const evEditErr = toolParser.parseLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "agy-tool-1",
      step_type: "tool",
      step_index: 21,
      state: "ERROR",
      tool_name: "edit_file",
      tool_info: { error: { message: "target not found" } },
    },
  }));

  assert.equal(evCmdActive.kind, "command");
  assert.equal(evCmdActive.status, "in_progress");
  assert.equal(evCmdDone.kind, "command");
  assert.equal(evCmdDone.status, "completed");
  assert.equal(evCmdDone.command, fullCmd);
  assert.equal(evCmdDone.exitCode, 0);
  assert.equal(evCmdFail.kind, "command");
  assert.equal(evCmdFail.exitCode, 2);
  assert.equal(evCmdErr.kind, "command");
  assert.equal(evCmdErr.status, "failed");
  assert.equal(evEditDone.kind, "file_change");
  assert.equal(evEditDone.status, "completed");
  assert.equal(evEditErr.kind, "file_change");
  assert.equal(evEditErr.status, "failed");

  const toolSnap = toolParser.getSnapshot();
  assert.ok(toolSnap.commandsRun.includes(`${fullCmd} (exit 0)`));
  assert.ok(toolSnap.commandsRun.includes("node bad.js (exit 2)"));
  assert.ok(toolSnap.commandsRun.includes("node crash.js"));
  assert.deepEqual(toolSnap.filesTouched, ["/repo/src/ok.ts"]);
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
    "--permission-mode", "bypass",
    "--fallback-worker", "agy",
    "--fallback-model", "gemini-helium-high",
    "--fallback-permission-mode", "bypass",
  ], { encoding: "utf8", env });
  assert.equal(setWithFb.status, 0, setWithFb.stderr);
  const setWithFbRole = JSON.parse(setWithFb.stdout).roles.execute;
  assert.equal(setWithFbRole.permission_mode, "bypass");
  assert.deepEqual(setWithFbRole.fallback, {
    worker: "agy",
    model: "gemini-helium-high",
    permission_mode: "bypass",
  });

  const setPreserve = spawnSync(process.execPath, [
    CLI_ENTRY, "config", "set", "execute", "deepseek-v4.2",
    "--worker", "codebuddy",
  ], { encoding: "utf8", env });
  assert.equal(setPreserve.status, 0, setPreserve.stderr);
  const setPreserveRole = JSON.parse(setPreserve.stdout).roles.execute;
  assert.equal(setPreserveRole.model, "deepseek-v4.2");
  assert.equal(setPreserveRole.permission_mode, "bypass");
  assert.deepEqual(setPreserveRole.fallback, {
    worker: "agy",
    model: "gemini-helium-high",
    permission_mode: "bypass",
  });

  const setClear = spawnSync(process.execPath, [
    CLI_ENTRY, "config", "set", "execute", "deepseek-v4.2",
    "--worker", "codebuddy",
    "--clear-fallback",
  ], { encoding: "utf8", env });
  assert.equal(setClear.status, 0, setClear.stderr);
  const setClearRole = JSON.parse(setClear.stdout).roles.execute;
  assert.equal(setClearRole.permission_mode, "bypass");
  assert.equal(setClearRole.fallback, undefined);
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

function initTempGitRepo(t: test.TestContext, prefix: string) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  return { dir, repoDir };
}

test("AgyExecDriver cumulative usage delta, verify_commands matching, and inspect failed_commands", async (t) => {
  const { dir, repoDir } = initTempGitRepo(t, "cc-agy-cum-");
  const mockBin = path.join(dir, "mock-agy.mjs");
  const counterFile = path.join(dir, "count.txt");
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import fs from "node:fs";
const count = fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, "utf8")) + 1 : 1;
fs.writeFileSync(${JSON.stringify(counterFile)}, String(count));
console.log(JSON.stringify({ event: "init", conversation_id: "agy-cum-s1" }));
if (count === 1) {
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy-cum-s1", step_type: "tool", step_index: 1, state: "ACTIVE", tool_name: "run_command", tool_info: { parameters: { CommandLine: "npm run lint" } } } }));
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy-cum-s1", step_type: "tool", step_index: 1, state: "DONE", tool_name: "run_command", tool_info: { parameters: { CommandLine: "npm run lint" }, output: "lint fail\\nCommand exited with code 2\\n" } } }));
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy-cum-s1", step_type: "tool", step_index: 2, state: "DONE", tool_name: "run_command", tool_info: { parameters: { CommandLine: "npm run build" }, output: "ok\\nCommand exited with code 0\\n" } } }));
  console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy-cum-s1", status: "SUCCESS", response: "turn 1 done", usage: { input_tokens: 100, cache_read_tokens: 40, output_tokens: 10 } } }));
} else {
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy-cum-s1", step_type: "tool", step_index: 3, state: "DONE", tool_name: "run_command", tool_info: { parameters: { CommandLine: "node fail-step.js" }, output: "err\\nCommand exited with code 3\\n" } } }));
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy-cum-s1", step_type: "tool", step_index: 4, state: "DONE", tool_name: "run_command", tool_info: { parameters: { CommandLine: "npm run build" }, output: "ok\\nCommand exited with code 0\\n" } } }));
  console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy-cum-s1", status: "SUCCESS", response: "turn 2 done", usage: { input_tokens: 160, cache_read_tokens: 110, output_tokens: 25 } } }));
}
`,
    { mode: 0o755 },
  );

  const configFile = path.join(dir, "config.json");
  saveRoleConfig(configFile, "execute", { worker: "agy", permission_mode: "bypass" });
  const config: AppConfig = {
    waitDir: path.join(dir, "wait"),
    defaultWorkspaceNetwork: false,
    detachJobs: false,
    codexBin: "codex",
    runsDir: path.join(dir, "runs"),
    bindingsFile: path.join(dir, "bindings.json"),
    rolesConfigFile: configFile,
    maxLogBytes: 1024 * 1024,
    defaultWorker: "agy",
    defaultPermissionMode: "bypass",
    extraArgs: [],
    defaultWaitSeconds: 10,
    maxWaitSeconds: 55,
    defaultTimeoutSeconds: 30,
    defaultIdleTimeoutSeconds: 0,
  };
  const registry = new DriverRegistry();
  registry.register(new AgyExecDriver(mockBin));
  const manager = new JobManager(
    config,
    new RunStore(config.runsDir, config.maxLogBytes),
    new BindingStore(config.bindingsFile),
    registry,
  );

  const t1 = await manager.send({
    conversationId: "conv-agy-cum",
    cwd: repoDir,
    message: "turn 1",
    verifyCommands: ["npm run build"],
    waitSeconds: 10,
  });
  assert.equal(t1.status, "completed");
  assert.ok(!t1.warnings?.includes("verify_commands_unverified"));
  assert.deepEqual(t1.usage, { input_tokens: 140, cached_input_tokens: 40, output_tokens: 10 });
  const f1 = await manager.inspect(t1.job_id, "failed_commands");
  assert.equal(f1.count, 1);
  assert.equal((f1.commands as Array<{ command: string; exit_code: number }>)[0].command, "npm run lint");
  assert.equal((f1.commands as Array<{ command: string; exit_code: number }>)[0].exit_code, 2);

  const t2 = await manager.send({
    conversationId: "conv-agy-cum",
    cwd: repoDir,
    message: "turn 2",
    verifyCommands: ["npm run build"],
    waitSeconds: 10,
  });
  assert.equal(t2.status, "completed");
  assert.ok(!t2.warnings?.includes("verify_commands_unverified"));
  assert.deepEqual(t2.turn_usage, { input_tokens: 130, cached_input_tokens: 70, output_tokens: 15 });
  assert.ok(t2.turn_usage!.cached_input_tokens! <= t2.turn_usage!.input_tokens!);
  const f2 = await manager.inspect(t2.job_id, "failed_commands");
  assert.equal(f2.count, 1);
  assert.equal((f2.commands as Array<{ command: string; exit_code: number }>)[0].command, "node fail-step.js");
  assert.equal((f2.commands as Array<{ command: string; exit_code: number }>)[0].exit_code, 3);
});

test("429 fallback switches permission_mode to bypass and persists fallback_from, warnings, and hint on terminal and running briefs", async (t) => {
  const { dir, repoDir } = initTempGitRepo(t, "cc-fb-persist-");
  const primaryModes: string[] = [];
  const fallbackModes: string[] = [];
  let releaseFallback!: () => void;
  let holdFallback = false;
  let fbSeq = 0;

  const primary = makeMockDriver("primary", (req, emit) => {
    primaryModes.push(req.permissionMode);
    emit({ type: "result", is_error: true, result: "429 超出频率限制" });
    return { exitCode: 1 };
  });
  const fallback: WorkerDriver = {
    name: "agy",
    capabilities: {
      resume: true,
      readOnly: true,
      images: false,
      model: true,
      reasoningEffort: true,
      requireTurnCompleted: true,
      usageMode: "cumulative",
    },
    start(req, callbacks) {
      fallbackModes.push(req.permissionMode);
      const sid = req.sessionId ?? `agy-fb-${++fbSeq}`;
      const emit = (obj: unknown) => callbacks.onStdoutLine(JSON.stringify(obj));
      const finish = () => {
        emit({ event: "result", result: { conversation_id: sid, status: "SUCCESS", response: "fallback done" } });
        callbacks.onExit({ exitCode: 0, signal: null });
      };
      queueMicrotask(() => {
        callbacks.onSpawned?.(process.pid);
        emit({ event: "init", conversation_id: sid });
        if (holdFallback) {
          releaseFallback = finish;
        } else {
          finish();
        }
      });
      return { pid: process.pid, cancel: () => false };
    },
    async checkHealth() {
      return { ok: true, worker: "agy", version: "mock" };
    },
    takeoverCommand(sessionId: string) {
      return `agy -r ${sessionId}`;
    },
  };

  const configFile = path.join(dir, "config.json");
  saveRoleConfig(configFile, "execute", {
    worker: "primary",
    model: "p-model",
    permission_mode: "workspace-write",
    fallback: { worker: "agy", model: "fb-model", permission_mode: "bypass" },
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
    defaultWorker: "primary",
    defaultPermissionMode: "workspace-write",
    extraArgs: [],
    defaultWaitSeconds: 10,
    maxWaitSeconds: 55,
    defaultTimeoutSeconds: 30,
    defaultIdleTimeoutSeconds: 0,
  };
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const registry = new DriverRegistry();
  registry.register(primary);
  registry.register(fallback);
  const manager = new JobManager(config, store, new BindingStore(config.bindingsFile), registry);

  const brief = await manager.send({ conversationId: "conv-fb-p1", cwd: repoDir, message: "run", waitSeconds: 10 });
  assert.equal(brief.status, "completed");
  assert.deepEqual(primaryModes, ["workspace-write"]);
  assert.deepEqual(fallbackModes, ["bypass"]);
  assert.ok(brief.warnings?.includes("role_fallback_activated"));
  assert.equal(brief.fallback_from?.worker, "primary");
  assert.equal(brief.fallback_from?.model, "p-model");
  assert.ok(brief.fallback_from?.job_id);
  assert.match(brief.hint ?? "", /Primary primary\/p-model hit rate limit \(429\); auto-fell back to agy\/fb-model\./);

  const storedSummary = store.getSummary(brief.job_id);
  const storedMeta = store.getMeta(brief.job_id);
  assert.ok(storedSummary?.warnings?.includes("role_fallback_activated"));
  assert.deepEqual(storedSummary?.fallback_from, brief.fallback_from);
  assert.match(storedSummary?.hint ?? "", /Primary primary\/p-model hit rate limit \(429\); auto-fell back to agy\/fb-model\./);
  assert.ok(storedMeta?.warnings?.includes("role_fallback_activated"));
  assert.deepEqual(storedMeta?.fallback_from, brief.fallback_from);

  // Trigger a running fallback brief via send with a primary that exits immediately and a held fallback
  holdFallback = true;
  const asyncSendPromise = manager.send({
    conversationId: "conv-fb-p2",
    cwd: repoDir,
    message: "run async",
    waitSeconds: 0.1,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const statusRes = manager.status(undefined, 10, "conv-fb-p2") as { jobs: Array<{ job_id: string; status: string; hint?: string; fallback_from?: { worker: string } }> };
  const runningFb = statusRes.jobs.find((j) => j.status === "running" && j.fallback_from?.worker === "primary");
  assert.ok(runningFb, "expected running fallback brief");
  assert.match(runningFb.hint ?? "", /Primary primary\/p-model hit rate limit \(429\); auto-fell back to agy\/fb-model\./);
  const singleRunning = manager.status(runningFb.job_id) as { hint?: string };
  assert.match(singleRunning.hint ?? "", /Primary primary\/p-model hit rate limit \(429\); auto-fell back to agy\/fb-model\./);
  releaseFallback();
  const asyncSendBrief = await asyncSendPromise;
  const finishedFb = asyncSendBrief.status === "running"
    ? await manager.wait(asyncSendBrief.job_id, 10)
    : asyncSendBrief;
  assert.equal(finishedFb.status, "completed");
  assert.match(finishedFb.hint ?? "", /Primary primary\/p-model hit rate limit \(429\); auto-fell back to agy\/fb-model\./);
});

test("review blocking_count persists and Review gate injects previous_review_job only while latest code review is REQUEST_CHANGES", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_GUARD_DIR;
  t.after(() => {
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
  });
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-rev-gate-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const distTestDir = path.join(REPO_ROOT, "dist-test");
  fs.mkdirSync(distTestDir, { recursive: true });
  const repoDir = fs.realpathSync.native(fs.mkdtempSync(path.join(distTestDir, "cc-rev-gate-repo-")));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  let reviewRound = 0;
  let sendRound = 0;
  const worker = makeMockDriver("coder", (req, emit) => {
    if (req.kind === "review") {
      reviewRound++;
      const payload = reviewRound === 1
        ? {
            verdict: "REQUEST_CHANGES",
            summary: "needs fix",
            findings: [{ severity: "high", file: "a.ts", line: 1, issue: "bug" }],
          }
        : {
            verdict: "APPROVE",
            summary: "looks good",
            findings: [],
          };
      emit({ type: "item.completed", item: { id: `r-${reviewRound}`, type: "agent_message", text: JSON.stringify(payload) } });
      emit({ type: "turn.completed" });
      return { exitCode: 0 };
    }
    sendRound++;
    fs.writeFileSync(path.join(req.cwd, "a.ts"), `export const a = ${sendRound + 1};\n`);
    emit({ type: "item.completed", item: { id: `s-${sendRound}`, type: "agent_message", text: "updated" } });
    emit({ type: "turn.completed" });
    return { exitCode: 0 };
  });

  const configFile = path.join(dir, "config.json");
  saveRoleConfig(configFile, "execute", { worker: "coder" });
  saveRoleConfig(configFile, "review", { worker: "coder" });
  const config: AppConfig = {
    waitDir: path.join(dir, "wait"),
    defaultWorkspaceNetwork: false,
    detachJobs: false,
    codexBin: "codex",
    runsDir: path.join(dir, "runs"),
    bindingsFile: path.join(dir, "bindings.json"),
    rolesConfigFile: configFile,
    maxLogBytes: 1024 * 1024,
    defaultWorker: "coder",
    defaultPermissionMode: "workspace-write",
    extraArgs: [],
    defaultWaitSeconds: 10,
    maxWaitSeconds: 55,
    defaultTimeoutSeconds: 30,
    defaultIdleTimeoutSeconds: 0,
  };
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const registry = new DriverRegistry();
  registry.register(worker);
  const manager = new JobManager(config, store, new BindingStore(config.bindingsFile), registry);

  const rev1 = await manager.review({ conversationId: "conv-rg", cwd: repoDir, sessionMode: "paired", waitSeconds: 10 });
  assert.equal(rev1.status, "completed");
  assert.equal(rev1.review_result?.verdict, "REQUEST_CHANGES");
  assert.equal(store.getSummary(rev1.job_id)?.review_result?.blocking_count, 1);

  const send1 = await manager.send({ conversationId: "conv-rg", cwd: repoDir, message: "fix bug", waitSeconds: 10 });
  assert.equal(send1.status, "completed");
  assert.match(send1.hint ?? "", new RegExp(`previous_review_job=${JSON.stringify(rev1.job_id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  const rev2 = await manager.review({ conversationId: "conv-rg", cwd: repoDir, sessionMode: "paired", waitSeconds: 10 });
  assert.equal(rev2.status, "completed");
  assert.equal(rev2.review_result?.verdict, "APPROVE");
  assert.equal(store.getSummary(rev2.job_id)?.review_result?.blocking_count, 0);

  const send2 = await manager.send({ conversationId: "conv-rg", cwd: repoDir, message: "next change", waitSeconds: 10 });
  assert.equal(send2.status, "completed");
  assert.ok(!(send2.hint ?? "").includes("previous_review_job="));
});

test("isolated 429 fallback rejects bypass escalation, inherits primary read-only when omitted, and inspect recovers truncated/top-level AGY failed commands", async (t) => {
  const { dir, repoDir } = initTempGitRepo(t, "cc-fb-iso-");
  const configFile = path.join(dir, "config.json");
  const config: AppConfig = {
    waitDir: path.join(dir, "wait"),
    defaultWorkspaceNetwork: false,
    detachJobs: false,
    codexBin: "codex",
    runsDir: path.join(dir, "runs"),
    bindingsFile: path.join(dir, "bindings.json"),
    rolesConfigFile: configFile,
    maxLogBytes: 1024 * 1024,
    defaultWorker: "primary",
    defaultPermissionMode: "workspace-write",
    extraArgs: [],
    defaultWaitSeconds: 10,
    maxWaitSeconds: 55,
    defaultTimeoutSeconds: 30,
    defaultIdleTimeoutSeconds: 0,
  };

  // (a) isolated send with primary read-only and fallback bypass must reject without invoking fallback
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
    saveRoleConfig(configFile, "execute", {
      worker: "primary",
      permission_mode: "read-only",
      fallback: { worker: "agy", permission_mode: "bypass" },
    });
    const registry = new DriverRegistry();
    registry.register(primary);
    registry.register(fallback);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), new BindingStore(config.bindingsFile), registry);

    const rejected = await manager.send({ conversationId: "conv-iso-reject", cwd: repoDir, isolated: true, message: "inspect", waitSeconds: 10 });
    assert.equal(rejected.status, "failed");
    assert.match(rejected.error ?? "", /isolated send fallback requires read-only/);
    assert.equal(fbCalls, 0);
  }

  // (b) fallback omitting permission_mode inherits primary read-only; inspect handles top-level exit_code + truncated CommandLine + su.command
  {
    const seenFbModes: string[] = [];
    const fullTruncatedCmd = "node scripts/check-very-long-command.mjs --strict --verbose";
    const truncatedCmd = "node scripts/check-very-long-command.mjs …";
    const primary = makeMockDriver("primary", (_req, emit) => {
      emit({ type: "result", is_error: true, result: "429 超出频率限制" });
      return { exitCode: 1 };
    });
    const fallback = makeMockDriver("agy", (req, emit) => {
      seenFbModes.push(req.permissionMode);
      emit({
        event: "step_update",
        step_update: {
          step_type: "tool",
          step_index: 5,
          state: "ACTIVE",
          tool_name: "run_command",
          tool_info: { parameters: { CommandLine: fullTruncatedCmd } },
        },
      });
      emit({
        event: "step_update",
        step_update: {
          step_type: "tool",
          step_index: 5,
          state: "DONE",
          tool_name: "run_command",
          exit_code: 2,
          tool_info: { parameters: { CommandLine: truncatedCmd }, output: "check failed" },
        },
      });
      emit({
        event: "step_update",
        step_update: {
          step_type: "tool",
          step_index: 6,
          state: "ERROR",
          tool_name: "run_command",
          command: "npm run top-level-cmd",
          tool_info: { error: { message: "boom" } },
        },
      });
      emit({
        event: "step_update",
        step_update: {
          step_type: "tool",
          step_index: 7,
          state: "DONE",
          tool_name: "run_command",
          exit_code: 4,
          tool_info: { output: "no command at all" },
        },
      });
      emit({ event: "result", result: { conversation_id: "agy-iso-1", status: "SUCCESS", response: "ok" } });
      return { exitCode: 0 };
    });
    saveRoleConfig(configFile, "execute", {
      worker: "primary",
      permission_mode: "read-only",
      fallback: { worker: "agy" },
    });
    const registry = new DriverRegistry();
    registry.register(primary);
    registry.register(fallback);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), new BindingStore(config.bindingsFile), registry);

    const brief = await manager.send({ conversationId: "conv-iso-inherit", cwd: repoDir, isolated: true, message: "inspect", waitSeconds: 10 });
    assert.equal(brief.status, "completed");
    assert.equal(brief.permission_mode, "read-only");
    assert.deepEqual(seenFbModes, ["read-only"]);

    const inspected = await manager.inspect(brief.job_id, "failed_commands");
    assert.equal(inspected.count, 2);
    assert.deepEqual(inspected.commands, [
      { command: fullTruncatedCmd, exit_code: 2, output_tail: "check failed" },
      { command: "npm run top-level-cmd", exit_code: 1, output_tail: "boom" },
    ]);
  }
});

test("BUILTIN_ROLE_PRESETS review fallback uses gemini-helium-high and parseAgyEvent flags denied_actions empty success", () => {
  for (const name of ["daily", "deep", "codex"] as const) {
    assert.equal(BUILTIN_ROLE_PRESETS[name].roles.review?.fallback?.worker, "agy");
    assert.equal(BUILTIN_ROLE_PRESETS[name].roles.review?.fallback?.model, "gemini-helium-high");
  }

  const p = new JsonlStreamParser();
  p.parseLine(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "agy-denied-1",
      status: "SUCCESS",
      response: "   ",
      denied_actions: [{ action: "run_command" }, { display_name: "write_file" }],
    },
  }));
  const snap = p.getSnapshot();
  assert.ok(snap.warnings.includes("agy_headless_permission_denied"));
  assert.ok(snap.errors.some((e) => e.includes("run_command") && e.includes("write_file")));
});

test("in-place async 429/out-of-credits fallback, detached runner handoff, concurrency lock, launch failure recovery, and cooldown bypass", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_GUARD_DIR;
  t.after(() => {
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
  });

  // (a) In-proc async:true out-of-credits fallback + concurrent send denied while fallback runs + cooldown bypass (incl. #lane)
  {
    const { dir, repoDir } = initTempGitRepo(t, "cc-fb-async-");
    let primaryCalls = 0;
    let releaseFb!: () => void;
    let holdFb = true;
    const primary = makeMockDriver("primary", (_req, emit) => {
      primaryCalls++;
      emit({ type: "result", is_error: true, result: "Your workspace is out of credits" });
      return { exitCode: 1 };
    });
    const fallback: WorkerDriver = {
      name: "agy",
      capabilities: { resume: true, readOnly: true, images: true, model: true, reasoningEffort: true, requireTurnCompleted: true, usageMode: "cumulative" },
      start(req, callbacks) {
        const emit = (obj: unknown) => callbacks.onStdoutLine(JSON.stringify(obj));
        const finish = () => {
          emit({ event: "result", result: { conversation_id: req.sessionId ?? "agy-async-1", status: "SUCCESS", response: "fallback async ok" } });
          callbacks.onExit({ exitCode: 0, signal: null });
        };
        queueMicrotask(() => {
          callbacks.onSpawned?.(process.pid);
          emit({ event: "init", conversation_id: req.sessionId ?? "agy-async-1" });
          if (holdFb) releaseFb = finish;
          else finish();
        });
        return { pid: process.pid, cancel: () => false };
      },
      async checkHealth() { return { ok: true, worker: "agy" }; },
      takeoverCommand(id) { return `agy -r ${id}`; },
    };

    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "execute", {
      worker: "primary",
      model: "p-credits",
      fallback: { worker: "agy", model: "gemini-helium-high", permission_mode: "bypass" },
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
      defaultWorker: "primary",
      defaultPermissionMode: "workspace-write",
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const registry = new DriverRegistry();
    registry.register(primary);
    registry.register(fallback);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), new BindingStore(config.bindingsFile), registry);

    const started = await manager.send({ conversationId: "conv-async-fb", cwd: repoDir, message: "go", async: true });
    assert.equal(started.status, "running");
    await new Promise((r) => setTimeout(r, 150));

    // Concurrent send while fallback is running must be rejected
    await assert.rejects(
      () => manager.send({ conversationId: "conv-async-fb", cwd: repoDir, message: "dup", async: true }),
      /already has an active turn running|Resource is busy/,
    );
    releaseFb();
    const done = await manager.wait(started.job_id, 10);
    assert.equal(done.job_id, started.job_id);
    assert.equal(done.status, "completed");
    assert.equal(done.worker, "agy");
    assert.ok(done.warnings?.includes("role_fallback_activated"));
    assert.equal(primaryCalls, 1);

    // Cooldown bypass on next wave including #lane
    holdFb = false;
    const laneBrief = await manager.send({ conversationId: "conv-async-fb", lane: "ios", cwd: repoDir, message: "wave 2", waitSeconds: 10 });
    assert.equal(laneBrief.status, "completed");
    assert.equal(laneBrief.worker, "agy");
    assert.equal(primaryCalls, 1, "primary should be skipped during cooldown");

    // Changing route clears cooldown
    manager.session({ action: "route", scope: "session", conversationId: "conv-async-fb", clear: true });
    const afterClear = await manager.send({ conversationId: "conv-async-fb", cwd: repoDir, message: "wave 3", waitSeconds: 10 });
    assert.equal(afterClear.status, "completed");
    assert.equal(primaryCalls, 2, "primary should be retried after route change clears cooldown");
  }

  // (b) Fallback launch failure recovers to failed and releases locks
  {
    const { dir, repoDir } = initTempGitRepo(t, "cc-fb-fail-");
    const primary = makeMockDriver("primary", (_req, emit) => {
      emit({ type: "result", is_error: true, result: "429 rate limit" });
      return { exitCode: 1 };
    });
    const brokenFallback: WorkerDriver = {
      name: "agy",
      capabilities: { resume: true, readOnly: true, images: false, model: true, reasoningEffort: true, requireTurnCompleted: true },
      start() { throw new Error("spawn ENOENT"); },
      async checkHealth() { return { ok: false, worker: "agy" }; },
      takeoverCommand(id) { return `agy -r ${id}`; },
    };
    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "execute", {
      worker: "primary",
      model: "p-1",
      fallback: { worker: "agy", model: "fb-1", permission_mode: "bypass" },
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
      defaultWorker: "primary",
      defaultPermissionMode: "workspace-write",
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const registry = new DriverRegistry();
    registry.register(primary);
    registry.register(brokenFallback);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), new BindingStore(config.bindingsFile), registry);

    const brief = await manager.send({ conversationId: "conv-fb-broken", cwd: repoDir, message: "hi", waitSeconds: 10 });
    assert.equal(brief.status, "failed");
    assert.match(brief.error ?? "", /Fallback launch failed \(agy\): spawn ENOENT/);

    // Lock must be released so a subsequent job can run immediately
    manager.session({ action: "route", scope: "session", conversationId: "conv-fb-broken", targetRole: "execute", worker: "primary", clearFallback: true });
    const retry = await manager.send({ conversationId: "conv-fb-broken", cwd: repoDir, message: "retry", waitSeconds: 10 });
    assert.equal(retry.status, "failed");
    assert.doesNotMatch(retry.error ?? "", /Resource is busy/);
  }

  // (c) Detached runner handoff after delayed 429 (detachJobs: true)
  {
    const { dir, repoDir } = initTempGitRepo(t, "cc-fb-det-");
    const mockCb = path.join(dir, "mock-cb.mjs");
    const mockAgy = path.join(dir, "mock-agy.mjs");
    fs.writeFileSync(mockCb, `#!/usr/bin/env node
setTimeout(() => {
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cb-det-1" }));
  console.log(JSON.stringify({ type: "result", is_error: true, result: "429 rate limit exceeded" }));
  process.exit(1);
}, 300);
`, { mode: 0o755 });
    fs.writeFileSync(mockAgy, `#!/usr/bin/env node
console.log(JSON.stringify({ event: "init", conversation_id: "agy-det-1" }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy-det-1", status: "SUCCESS", response: "detached fallback ok" } }));
`, { mode: 0o755 });

    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "execute", {
      worker: "codebuddy",
      model: "deepseek-v4.1-flash",
      fallback: { worker: "agy", model: "gemini-helium-high", permission_mode: "bypass" },
    });
    const config: AppConfig = {
      waitDir: path.join(dir, "wait"),
      defaultWorkspaceNetwork: false,
      detachJobs: true,
      codexBin: "codex",
      codebuddyBin: mockCb,
      agyBin: mockAgy,
      runsDir: path.join(dir, "runs"),
      bindingsFile: path.join(dir, "bindings.json"),
      rolesConfigFile: configFile,
      maxLogBytes: 1024 * 1024,
      defaultWorker: "codebuddy",
      defaultPermissionMode: "workspace-write",
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const { createDriverRegistry } = await import("../src/drivers/registry.js");
    const registry = createDriverRegistry(config);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), new BindingStore(config.bindingsFile), registry, {
      detachedRunnerEntry: CLI_ENTRY,
    });
    const started = await manager.send({ conversationId: "conv-det-fb", cwd: repoDir, message: "detached go", waitSeconds: 0.05 });
    assert.equal(started.status, "running");
    const done = await manager.wait(started.job_id, 15);
    assert.equal(done.status, "completed");
    assert.equal(done.worker, "agy");
    assert.equal(done.last_message, "detached fallback ok");
    assert.ok(done.warnings?.includes("role_fallback_activated"));
  }
});

test("cross-worker fallback avoids session_id mixup, skips stale Codex cwd binding, passes images, and injects AGY review constraint", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_GUARD_DIR;
  t.after(() => {
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
  });

  // (a) Fallback returning no sessionId must not retain primary session_id; images must pass through
  {
    const { dir, repoDir } = initTempGitRepo(t, "cc-fb-sid-");
    const imgPath = path.join(repoDir, "shot.png");
    fs.writeFileSync(imgPath, "png");
    let seenImages: string[] | undefined;
    const primary: WorkerDriver = {
      name: "primary",
      capabilities: { resume: true, readOnly: true, images: true, model: true, reasoningEffort: true, requireTurnCompleted: true },
      start(_req, callbacks) {
        queueMicrotask(() => {
          callbacks.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: "primary-sid-999" }));
          callbacks.onStdoutLine(JSON.stringify({ type: "result", is_error: true, result: "429 rate limit" }));
          callbacks.onExit({ exitCode: 1, signal: null });
        });
        return { pid: process.pid, cancel: () => false };
      },
      async checkHealth() { return { ok: true, worker: "primary" }; },
      takeoverCommand(id) { return id; },
    };
    const fallback: WorkerDriver = {
      name: "fb",
      capabilities: { resume: true, readOnly: true, images: true, model: true, reasoningEffort: true, requireTurnCompleted: true },
      start(req, callbacks) {
        seenImages = req.images;
        queueMicrotask(() => {
          callbacks.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }));
          callbacks.onStdoutLine(JSON.stringify({ type: "turn.completed" }));
          callbacks.onExit({ exitCode: 0, signal: null });
        });
        return { pid: process.pid, cancel: () => false };
      },
      async checkHealth() { return { ok: true, worker: "fb" }; },
      takeoverCommand(id) { return id; },
    };
    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "execute", { worker: "primary", fallback: { worker: "fb" } });
    const config: AppConfig = {
      waitDir: path.join(dir, "wait"),
      defaultWorkspaceNetwork: false,
      detachJobs: false,
      codexBin: "codex",
      runsDir: path.join(dir, "runs"),
      bindingsFile: path.join(dir, "bindings.json"),
      rolesConfigFile: configFile,
      maxLogBytes: 1024 * 1024,
      defaultWorker: "primary",
      defaultPermissionMode: "workspace-write",
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const registry = new DriverRegistry();
    registry.register(primary);
    registry.register(fallback);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), new BindingStore(config.bindingsFile), registry);

    const brief = await manager.send({ conversationId: "conv-no-sid", cwd: repoDir, images: [imgPath], message: "with image", waitSeconds: 10 });
    assert.equal(brief.status, "completed");
    assert.equal(brief.worker, "fb");
    assert.equal(brief.session_id, undefined, "must not inherit primary session_id");
    assert.deepEqual(seenImages, [imgPath]);
  }

  // (b) Codex fallback does not resume binding created in a different cwd
  {
    const { dir, repoDir } = initTempGitRepo(t, "cc-fb-codex-cwd-");
    const otherRepo = path.join(dir, "other-repo");
    fs.mkdirSync(otherRepo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: otherRepo });
    const primary = makeMockDriver("primary", (_req, emit) => {
      emit({ type: "result", is_error: true, result: "429 rate limit" });
      return { exitCode: 1 };
    });
    let codexReq: WorkerRunRequest | undefined;
    const codexFb = makeMockDriver("codex", (req, emit) => {
      codexReq = req;
      emit({ type: "item.completed", item: { type: "agent_message", text: "codex ok" } });
      emit({ type: "turn.completed" });
      return { exitCode: 0 };
    });
    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "execute", { worker: "primary", fallback: { worker: "codex" } });
    const bindings = new BindingStore(path.join(dir, "bindings.json"));
    bindings.set({
      conversation_id: "conv-codex-cwd",
      worker: "codex",
      session_id: "old-codex-other-cwd",
      cwd: otherRepo,
      turn_count: 2,
      last_job_id: "j-old",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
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
      defaultWorker: "primary",
      defaultPermissionMode: "workspace-write",
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const registry = new DriverRegistry();
    registry.register(primary);
    registry.register(codexFb);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), bindings, registry);

    const brief = await manager.send({ conversationId: "conv-codex-cwd", cwd: repoDir, message: "run", waitSeconds: 10 });
    assert.equal(brief.status, "completed");
    assert.equal(codexReq?.resume, false);
    assert.equal(codexReq?.sessionId, undefined);
  }

  // (c) AGY review prompt (including followup) injects headless no-run_command constraint
  {
    const { dir, repoDir } = initTempGitRepo(t, "cc-agy-rev-tip-");
    const prompts: string[] = [];
    const agyRev: WorkerDriver = {
      name: "agy",
      capabilities: { resume: true, readOnly: true, images: false, model: true, reasoningEffort: true, requireTurnCompleted: true, usageMode: "cumulative" },
      start(req, callbacks) {
        prompts.push(req.prompt);
        queueMicrotask(() => {
          callbacks.onStdoutLine(JSON.stringify({ event: "init", conversation_id: req.sessionId ?? "agy-rev-1" }));
          callbacks.onStdoutLine(JSON.stringify({ event: "result", result: { conversation_id: req.sessionId ?? "agy-rev-1", status: "SUCCESS", response: JSON.stringify({ verdict: "APPROVE", summary: "ok", findings: [] }) } }));
          callbacks.onExit({ exitCode: 0, signal: null });
        });
        return { pid: process.pid, cancel: () => false };
      },
      async checkHealth() { return { ok: true, worker: "agy" }; },
      takeoverCommand(id) { return `agy -r ${id}`; },
    };
    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "review", { worker: "agy", model: "gemini-helium-high" });
    const config: AppConfig = {
      waitDir: path.join(dir, "wait"),
      defaultWorkspaceNetwork: false,
      detachJobs: false,
      codexBin: "codex",
      runsDir: path.join(dir, "runs"),
      bindingsFile: path.join(dir, "bindings.json"),
      rolesConfigFile: configFile,
      maxLogBytes: 1024 * 1024,
      defaultWorker: "agy",
      defaultPermissionMode: "inherit",
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const registry = new DriverRegistry();
    registry.register(agyRev);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), new BindingStore(config.bindingsFile), registry);

    const r1 = await manager.review({ conversationId: "conv-agy-rev", cwd: repoDir, target: "code", waitSeconds: 10 });
    assert.match(prompts[0], /HEADLESS PLAN-MODE CONSTRAINT/);
    assert.match(prompts[0], /Do NOT call run_command/);
    await manager.review({ conversationId: "conv-agy-rev", cwd: repoDir, target: "code", previousReviewJob: r1.job_id, waitSeconds: 10 });
    assert.match(prompts[1], /HEADLESS PLAN-MODE CONSTRAINT/);
    assert.match(prompts[1], /Do NOT call run_command/);
  }
});

test("review regressions: cancel during finalize blocks fallback, read-only->bypass requires git proof, same-worker resume preserves parent_job_id, and prompt refreshes charter/sandbox", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_GUARD_DIR;
  t.after(() => {
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
  });

  // (1) Cancel/shutdown during finalizeJob async git collection prevents launching fallback and persists cancelled
  {
    const { dir, repoDir } = initTempGitRepo(t, "cc-fb-cancel-");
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
    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "execute", {
      worker: "primary",
      model: "p-1",
      fallback: { worker: "agy", model: "fb-1", permission_mode: "bypass" },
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
      defaultWorker: "primary",
      defaultPermissionMode: "workspace-write",
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const registry = new DriverRegistry();
    registry.register(primary);
    registry.register(fallback);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), new BindingStore(config.bindingsFile), registry);

    const started = await manager.send({ conversationId: "conv-fb-cancel", cwd: repoDir, message: "run", async: true });
    // Trigger shutdown immediately so closing is true before/during finalizeJob git evidence collection
    await manager.shutdown(200);
    const terminal = await manager.wait(started.job_id, 10);
    assert.equal(terminal.status, "cancelled");
    assert.equal(fbCalls, 0);
  }

  // (2) read-only primary -> bypass writable fallback in non-git dir must NOT launch writable fallback
  {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-fb-ro-nongit-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const nonGitDir = path.join(dir, "nongit");
    fs.mkdirSync(nonGitDir, { recursive: true });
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
    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "execute", {
      worker: "primary",
      permission_mode: "read-only",
      fallback: { worker: "agy", permission_mode: "bypass" },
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
      defaultWorker: "primary",
      defaultPermissionMode: "read-only",
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const registry = new DriverRegistry();
    registry.register(primary);
    registry.register(fallback);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), new BindingStore(config.bindingsFile), registry);

    const brief = await manager.send({ conversationId: "conv-ro-bypass-ng", cwd: nonGitDir, message: "hi", waitSeconds: 10 });
    assert.equal(brief.status, "failed");
    assert.equal(fbCalls, 0);
  }

  // (3) Same-worker turn-2 fallback with different model preserves parent_job_id (no self-reference) and turn_number === 2
  {
    const { dir, repoDir } = initTempGitRepo(t, "cc-fb-same-parent-");
    let call = 0;
    const worker = makeMockDriver("codex", (req, emit) => {
      call++;
      if (call === 2) {
        emit({ type: "result", is_error: true, result: "429 rate limit" });
        return { exitCode: 1 };
      }
      emit({ type: "item.completed", item: { id: `m-${call}`, type: "agent_message", text: `ok-${req.model}` } });
      emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 3 } });
      return { exitCode: 0 };
    });
    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "execute", {
      worker: "codex",
      model: "model-a",
      fallback: { worker: "codex", model: "model-b" },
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
      defaultWorker: "codex",
      defaultPermissionMode: "workspace-write",
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const registry = new DriverRegistry();
    registry.register(worker);
    const bindings = new BindingStore(config.bindingsFile);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), bindings, registry);

    const t1 = await manager.send({ conversationId: "conv-same-p", cwd: repoDir, message: "t1", waitSeconds: 10 });
    assert.equal(t1.status, "completed");
    assert.equal(t1.turn_number, 1);

    const t2 = await manager.send({ conversationId: "conv-same-p", cwd: repoDir, message: "t2", waitSeconds: 10 });
    assert.equal(t2.status, "completed");
    assert.equal(t2.worker, "codex");
    assert.equal(t2.model, "model-b");
    assert.equal(t2.turn_number, 2);
    assert.notEqual(t2.parent_job_id, t2.job_id);
    assert.equal(t2.parent_job_id, t1.job_id);
    assert.equal(bindings.get("conv-same-p")?.turn_count, 2);

    const t3 = await manager.send({ conversationId: "conv-same-p", cwd: repoDir, message: "t3", waitSeconds: 10 });
    assert.equal(t3.status, "completed");
    assert.equal(t3.turn_number, 3);
  }

  // (4) Fallback refreshes prompt.md: strips workspace-write sandbox note when switching to bypass and injects executorCharter for fresh cross-worker session
  {
    const { dir, repoDir } = initTempGitRepo(t, "cc-fb-prompt-refresh-");
    let primaryCall = 0;
    const primary = makeMockDriver("primary", (_req, emit) => {
      primaryCall++;
      if (primaryCall === 1) {
        emit({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "t1 ok" } });
        emit({ type: "turn.completed" });
        return { exitCode: 0 };
      }
      emit({ type: "result", is_error: true, result: "429 rate limit" });
      return { exitCode: 1 };
    });
    let fbPrompt = "";
    const fallback = makeMockDriver("agy", (req, emit) => {
      fbPrompt = req.prompt;
      emit({ type: "item.completed", item: { id: "m2", type: "agent_message", text: "fb ok" } });
      emit({ type: "turn.completed" });
      return { exitCode: 0 };
    });
    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "execute", {
      worker: "primary",
      model: "p-1",
      permission_mode: "workspace-write",
      fallback: { worker: "agy", model: "fb-1", permission_mode: "bypass" },
    });
    const charterText = "[Executor charter: test charter]";
    const config: AppConfig = {
      waitDir: path.join(dir, "wait"),
      defaultWorkspaceNetwork: false,
      detachJobs: false,
      codexBin: "codex",
      runsDir: path.join(dir, "runs"),
      bindingsFile: path.join(dir, "bindings.json"),
      rolesConfigFile: configFile,
      maxLogBytes: 1024 * 1024,
      defaultWorker: "primary",
      defaultPermissionMode: "workspace-write",
      executorCharter: charterText,
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const store = new RunStore(config.runsDir, config.maxLogBytes);
    const registry = new DriverRegistry();
    registry.register(primary);
    registry.register(fallback);
    const manager = new JobManager(config, store, new BindingStore(config.bindingsFile), registry);

    // Turn 1 succeeds on primary (creates binding)
    const t1 = await manager.send({ conversationId: "conv-prompt-rf", cwd: repoDir, message: "turn 1", waitSeconds: 10 });
    assert.equal(t1.status, "completed");

    // Turn 2 resumes primary (no charter originally), hits 429, falls back to fresh agy with bypass
    const t2 = await manager.send({ conversationId: "conv-prompt-rf", cwd: repoDir, message: "turn 2", waitSeconds: 10 });
    assert.equal(t2.status, "completed");
    assert.equal(t2.worker, "agy");
    assert.ok(fbPrompt.includes(charterText), "fresh cross-worker fallback must inject executorCharter");
    assert.ok(!fbPrompt.includes("mode=workspace-write"), "bypass fallback must not retain workspace-write sandbox note");
    const savedPrompt = fs.readFileSync(store.artifactPath(t2.job_id, "prompt.md"), "utf8");
    assert.ok(savedPrompt.includes(charterText));
    assert.ok(!savedPrompt.includes("mode=workspace-write"));
  }
});

test("fallback boundary isolates orphan recovery logs and isolated send allows healthy primary with bypass fallback", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_GUARD_DIR;
  t.after(() => {
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
  });

  // (a) Orphan recovery after in-place fallback reads only events after commandcodex.fallback_boundary
  {
    const { dir, repoDir } = initTempGitRepo(t, "cc-fb-boundary-");
    let holdFb = true;
    const primary = makeMockDriver("primary", (_req, emit) => {
      emit({ type: "thread.started", thread_id: "primary-s1" });
      emit({ type: "item.completed", item: { id: "pm1", type: "agent_message", text: "primary msg" } });
      emit({ type: "result", is_error: true, result: "429 rate limit" });
      return { exitCode: 1 };
    });
    const fallback: WorkerDriver = {
      name: "agy",
      capabilities: { resume: true, readOnly: true, images: false, model: true, reasoningEffort: true, requireTurnCompleted: true, usageMode: "cumulative" },
      start(_req, callbacks) {
        queueMicrotask(() => {
          callbacks.onSpawned?.(process.pid);
          callbacks.onStdoutLine(JSON.stringify({ event: "init", conversation_id: "agy-fb-2" }));
          callbacks.onStdoutLine(JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy-fb-2", step_type: "agent_response", step_index: 1, text_delta: "agy partial msg", state: "DONE" } }));
          if (!holdFb) {
            callbacks.onStdoutLine(JSON.stringify({ event: "result", result: { conversation_id: "agy-fb-2", status: "SUCCESS", response: "done" } }));
            callbacks.onExit({ exitCode: 0, signal: null });
          }
        });
        return { pid: process.pid, cancel: () => false };
      },
      async checkHealth() { return { ok: true, worker: "agy" }; },
      takeoverCommand(id) { return `agy -r ${id}`; },
    };
    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "execute", {
      worker: "primary",
      model: "p-1",
      fallback: { worker: "agy", model: "fb-1", permission_mode: "bypass" },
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
      defaultWorker: "primary",
      defaultPermissionMode: "workspace-write",
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const store = new RunStore(config.runsDir, config.maxLogBytes);
    const bindings = new BindingStore(config.bindingsFile);
    const registry = new DriverRegistry();
    registry.register(primary);
    registry.register(fallback);
    const manager = new JobManager(config, store, bindings, registry);

    const started = await manager.send({ conversationId: "conv-fb-bnd", cwd: repoDir, message: "run", async: true });
    await new Promise((r) => setTimeout(r, 200));

    // Simulate supervisor crash by writing a dead owner_pid and recovering from a fresh JobManager
    const meta = store.getMeta(started.job_id)!;
    assert.equal(meta.fallback_from?.worker, "primary");
    assert.equal(fs.existsSync(store.artifactPath(started.job_id, "last-message.md")), false);
    const liveEvents = fs.readFileSync(store.artifactPath(started.job_id, "events.jsonl"), "utf8");
    assert.ok(liveEvents.includes("commandcodex.fallback_boundary"));
    holdFb = false;
    await manager.shutdown(100);

    // Simulate supervisor crash on a standalone unlocked job directory and recover via fresh JobManager
    const crashedId = "job-crashed-fb";
    fs.mkdirSync(path.join(config.runsDir, crashedId), { recursive: true });
    const crashedMeta = {
      ...meta,
      job_id: crashedId,
      session_id: undefined,
      status: "running" as const,
      owner_pid: 999999,
      owner_identity: "dead-proc",
      pid: 999999,
      pid_identity: "dead-proc",
      fallback_from: { worker: "primary", model: "p-1" },
    };
    store.writeMeta(crashedMeta);
    fs.writeFileSync(store.artifactPath(crashedId, "events.jsonl"), liveEvents, "utf8");

    const recoverMgr = new JobManager(config, store, bindings, registry);
    const recovered = recoverMgr.status(crashedId) as { status?: string; session_id?: string; last_message?: string };
    assert.equal(recovered.status, "failed");
    assert.equal(recovered.session_id, "agy-fb-2");
    assert.notEqual(recovered.session_id, "primary-s1");
    assert.match(recovered.last_message ?? "", /agy partial msg/);
    assert.doesNotMatch(recovered.last_message ?? "", /primary msg/);

    // Extreme case: fallback_from is set without a boundary line -> do not leak primary session/message
    const noBndDir = path.join(config.runsDir, "job-no-bnd");
    fs.mkdirSync(noBndDir, { recursive: true });
    const noBndMeta = {
      ...crashedMeta,
      job_id: "job-no-bnd",
      session_id: undefined,
      fallback_from: { worker: "primary", model: "p-1" },
    };
    store.writeMeta(noBndMeta);
    store.appendEventLine("job-no-bnd", JSON.stringify({ type: "thread.started", thread_id: "primary-leak" }));
    store.appendEventLine("job-no-bnd", JSON.stringify({ type: "item.completed", item: { id: "x", type: "agent_message", text: "primary leak msg" } }));
    const leakMgr = new JobManager(config, store, bindings, registry);
    const leakStatus = leakMgr.status("job-no-bnd") as { session_id?: string; last_message?: string };
    assert.equal(leakStatus.session_id, undefined);
    assert.equal(leakStatus.last_message, undefined);
  }

  // (b) Healthy isolated read-only primary succeeds even if fallback is bypass; 429 & cooldown reject bypass escalation
  {
    const { dir, repoDir } = initTempGitRepo(t, "cc-iso-bypass-ok-");
    let hit429 = false;
    let fbCalls = 0;
    const primary = makeMockDriver("primary", (_req, emit) => {
      if (hit429) {
        emit({ type: "result", is_error: true, result: "429 rate limit" });
        return { exitCode: 1 };
      }
      emit({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "isolated ok" } });
      emit({ type: "turn.completed" });
      return { exitCode: 0 };
    });
    const fallback = makeMockDriver("agy", (_req, emit) => {
      fbCalls++;
      emit({ type: "turn.completed" });
      return { exitCode: 0 };
    });
    const configFile = path.join(dir, "config.json");
    saveRoleConfig(configFile, "execute", {
      worker: "primary",
      permission_mode: "read-only",
      fallback: { worker: "agy", permission_mode: "bypass" },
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
      defaultWorker: "primary",
      defaultPermissionMode: "workspace-write",
      extraArgs: [],
      defaultWaitSeconds: 10,
      maxWaitSeconds: 55,
      defaultTimeoutSeconds: 30,
      defaultIdleTimeoutSeconds: 0,
    };
    const registry = new DriverRegistry();
    registry.register(primary);
    registry.register(fallback);
    const manager = new JobManager(config, new RunStore(config.runsDir, config.maxLogBytes), new BindingStore(config.bindingsFile), registry);

    const healthy = await manager.send({ conversationId: "conv-iso-healthy", cwd: repoDir, isolated: true, message: "read", waitSeconds: 10 });
    assert.equal(healthy.status, "completed");
    assert.equal(healthy.last_message, "isolated ok");
    assert.equal(fbCalls, 0);

    hit429 = true;
    const failed = await manager.send({ conversationId: "conv-iso-healthy", cwd: repoDir, isolated: true, message: "read 429", waitSeconds: 10 });
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /isolated send fallback requires read-only/);
    assert.equal(fbCalls, 0);

    // Cooldown bypass path must also reject immediately
    await assert.rejects(
      () => manager.send({ conversationId: "conv-iso-healthy", cwd: repoDir, isolated: true, message: "read cooldown", waitSeconds: 10 }),
      /isolated send fallback requires read-only/,
    );
    assert.equal(fbCalls, 0);
  }
});
