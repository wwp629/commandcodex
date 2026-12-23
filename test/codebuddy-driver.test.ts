import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig, saveRoleConfig } from "../src/config.js";
import { buildCodeBuddyArgs, CodeBuddyExecDriver, filterCodeBuddyReadOnlyArgs } from "../src/drivers/codebuddy.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JsonlStreamParser } from "../src/drivers/jsonl-parser.js";
import { JobManager } from "../src/jobs/manager.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, WorkerDriver, WorkerRunRequest } from "../src/types.js";

test("buildCodeBuddyArgs constructs stream-json, effort, permission, and resume flags safely", () => {
  const execArgs = buildCodeBuddyArgs({
    jobId: "j1",
    kind: "send",
    cwd: "/repo",
    prompt: "hello",
    model: "deepseek-v4.1-flash",
    reasoningEffort: "high",
    permissionMode: "inherit",
    extraArgs: [],
  });
  assert.deepEqual(execArgs, [
    "-p",
    "--output-format",
    "stream-json",
    "--model",
    "deepseek-v4.1-flash",
    "--effort",
    "high",
    "--permission-mode",
    "bypassPermissions",
    "-y",
  ]);

  const readOnlyArgs = buildCodeBuddyArgs({
    jobId: "j2",
    kind: "review",
    cwd: "/repo",
    prompt: "review",
    permissionMode: "read-only",
    resume: true,
    sessionId: "cb-sess-1",
    extraArgs: [],
  });
  assert.deepEqual(readOnlyArgs, [
    "-p",
    "--output-format",
    "stream-json",
    "--permission-mode",
    "plan",
    "--disallowedTools",
    "Write,Edit,NotebookEdit",
    "-r",
    "cb-sess-1",
  ]);

  assert.throws(
    () => buildCodeBuddyArgs({
      jobId: "j3", kind: "review", cwd: "/repo", prompt: "x",
      permissionMode: "read-only", extraArgs: ["-y"],
    }),
    /Refusing unsafe extra_args in read-only mode/,
  );
  assert.throws(
    () => buildCodeBuddyArgs({
      jobId: "j4", kind: "send", cwd: "/repo", prompt: "x",
      permissionMode: "inherit", extraArgs: ["--resume", "abc"],
    }),
    /Reserved structural extra_args flag/,
  );
  assert.throws(
    () => buildCodeBuddyArgs({
      jobId: "j5", kind: "send", cwd: "/repo", prompt: "x",
      model: "deepseek-v4.1-flash", permissionMode: "inherit", extraArgs: ["--model=other"],
    }),
    /Duplicate CodeBuddy model selector/,
  );

  assert.deepEqual(
    filterCodeBuddyReadOnlyArgs(["--verbose", "--permission-mode", "bypassPermissions", "-y", "--tools=Bash"]),
    ["--verbose"],
  );
});

test("CodeBuddyExecDriver resolves lowmem binary with fallback to codebuddy and checks health", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-cb-drv-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const origAccessSync = fs.accessSync.bind(fs);
  t.mock.method(fs, "accessSync", (target: fs.PathLike, mode?: number) => {
    const p = String(target);
    if (p === "/opt/homebrew/bin/codebuddy-lowmem" || p === "/opt/homebrew/bin/codebuddy" ||
        p === "/usr/local/bin/codebuddy-lowmem" || p === "/usr/local/bin/codebuddy") {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return origAccessSync(target, mode);
  });

  const cbPath = path.join(dir, "codebuddy");
  fs.writeFileSync(cbPath, `#!/bin/sh\necho "2.191.3"\n`, { mode: 0o755 });
  const driver = new CodeBuddyExecDriver("codebuddy-lowmem");
  const fallbackHealth = await driver.checkHealth({ PATH: `${dir}:/usr/bin:/bin` });
  assert.equal(fallbackHealth.ok, true);
  assert.equal(fallbackHealth.binPath, cbPath);
  assert.equal(fallbackHealth.version, "2.191.3");
  assert.equal(driver.takeoverCommand("sess 1", "/tmp/work dir"), "cd '/tmp/work dir' && codebuddy -r 'sess 1'");

  const customDriver = new CodeBuddyExecDriver("/opt/custom/codebuddy-special");
  assert.equal(customDriver.takeoverCommand("sess-2"), "/opt/custom/codebuddy-special -r sess-2");

  const lowmemPath = path.join(dir, "codebuddy-lowmem");
  fs.writeFileSync(lowmemPath, `#!/bin/sh\necho "2.191.3-lowmem"\n`, { mode: 0o755 });
  const lowmemHealth = await driver.checkHealth({ PATH: `${dir}:/usr/bin:/bin` });
  assert.equal(lowmemHealth.ok, true);
  assert.equal(lowmemHealth.binPath, lowmemPath);
});

test("JsonlStreamParser parses CodeBuddy stream-json events without leaking thinking into rawTail", () => {
  const parser = new JsonlStreamParser();
  const events = [
    ...parser.push(JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: "01a2887e-cb",
      model: "deepseek-v4.1-flash",
    }) + "\n"),
    ...parser.push(JSON.stringify({
      type: "system",
      subtype: "usage_update",
      session_id: "01a2887e-cb",
      _meta: { "codebuddy.ai/turnUsage": { total: { usage: { input_tokens: 999 } } } },
    }) + "\n"),
    ...parser.push(JSON.stringify({
      type: "assistant",
      uuid: "u-think",
      session_id: "01a2887e-cb",
      message: { id: "m1", content: [{ type: "thinking", thinking: "secret internal reasoning" }] },
    }) + "\n"),
    ...parser.push(JSON.stringify({
      type: "assistant",
      uuid: "u-edit",
      session_id: "01a2887e-cb",
      message: { id: "m1", content: [{ type: "tool_use", id: "call_edit", name: "Edit", input: { file_path: "src/app.ts" } }] },
    }) + "\n"),
    ...parser.push(JSON.stringify({
      type: "user",
      session_id: "01a2887e-cb",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_edit", is_error: false, content: "Edited" }] },
    }) + "\n"),
    ...parser.push(JSON.stringify({
      type: "assistant",
      uuid: "u-bash",
      session_id: "01a2887e-cb",
      message: { id: "m2", content: [{ type: "tool_use", id: "call_bash", name: "Bash", input: { command: "npm test" } }] },
    }) + "\n"),
    ...parser.push(JSON.stringify({
      type: "user",
      session_id: "01a2887e-cb",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "call_bash",
          is_error: false,
          content: [{ type: "text", text: "Stdout: pass\nExit Code: 0" }],
          _meta: { rawResponse: { exitCode: 0 } },
        }],
      },
    }) + "\n"),
    ...parser.push(JSON.stringify({
      type: "assistant",
      uuid: "u-text",
      session_id: "01a2887e-cb",
      message: { id: "m3", content: [{ type: "text", text: "PASS — done" }] },
    }) + "\n"),
    ...parser.push(JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "PASS — done",
      session_id: "01a2887e-cb",
      usage: { input_tokens: 49902, output_tokens: 96, cache_read_input_tokens: 49536 },
    }) + "\n"),
    ...parser.push(JSON.stringify({
      type: "ai-title",
      aiTitle: "Test title",
      session_id: "01a2887e-cb",
    }) + "\n"),
  ];

  assert.equal(events[0].kind, "thread_started");
  assert.equal(events[0].sessionId, "01a2887e-cb");
  assert.equal(events[5].kind, "command");
  assert.equal(events[6].kind, "command");
  assert.equal(events[6].exitCode, 0);

  const snap = parser.getSnapshot();
  assert.equal(snap.sessionId, "01a2887e-cb");
  assert.equal(snap.turnCompleted, true);
  assert.equal(snap.turnFailed, false);
  assert.equal(snap.lastAgentMessage, "PASS — done");
  assert.deepEqual(snap.filesTouched, ["src/app.ts"]);
  assert.deepEqual(snap.commandsRun, ["npm test (exit 0)"]);
  assert.deepEqual(snap.reasoningBlocks, ["secret internal reasoning"]);
  assert.ok(!snap.rawTailLines.some((line) => line.includes("secret internal reasoning")));
  assert.deepEqual(snap.usage, {
    input_tokens: 49902,
    cached_input_tokens: 49536,
    output_tokens: 96,
  });
});

test("JobManager routes heterogeneous dual-engine plan review, sends, and code review with separate persistent caches", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-dual-mgr-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "5",
    COMMANDCODEX_DETACH_JOBS: "false",
  });
  saveRoleConfig(config.rolesConfigFile!, "review", {
    worker: "codex",
    model: "gpt-6.3-astra",
    reasoning_effort: "medium",
  });
  saveRoleConfig(config.rolesConfigFile!, "execute", {
    worker: "codebuddy",
    model: "deepseek-v4.1-flash",
    reasoning_effort: "high",
  });

  const store = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const codexReqs: WorkerRunRequest[] = [];
  const cbReqs: WorkerRunRequest[] = [];

  const codexDriver: WorkerDriver = {
    name: "codex",
    capabilities: { resume: true, readOnly: true, images: true, model: true, reasoningEffort: true, requireTurnCompleted: true, usageMode: "cumulative" },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(req, cb: DriverCallbacks) {
      codexReqs.push(req);
      const sessionId = req.sessionId ?? "codex-sess-1";
      const totalIn = req.resume ? 900 : 500;
      const totalCached = req.resume ? 750 : 400;
      const totalOut = req.resume ? 50 : 20;
      queueMicrotask(() => {
        cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
        cb.onStdoutLine(JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: '```json\n{"verdict":"APPROVE","summary":"ok","findings":[]}\n```' },
        }));
        cb.onStdoutLine(JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: totalIn, cached_input_tokens: totalCached, output_tokens: totalOut },
        }));
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel() {} };
    },
  };

  const cbDriver: WorkerDriver = {
    name: "codebuddy",
    capabilities: { resume: true, readOnly: true, images: false, model: true, reasoningEffort: true, requireTurnCompleted: true, usageMode: "cumulative" },
    checkHealth: async () => ({ ok: true, worker: "codebuddy" }),
    takeoverCommand: (id) => `codebuddy -r ${id}`,
    start(req, cb: DriverCallbacks) {
      cbReqs.push(req);
      const sessionId = req.sessionId ?? "cb-sess-1";
      const totalIn = req.resume ? 75000 : 25000;
      const totalCached = req.resume ? 49500 : 0;
      const totalOut = req.resume ? 120 : 40;
      queueMicrotask(() => {
        cb.onStdoutLine(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }));
        cb.onStdoutLine(JSON.stringify({
          type: "assistant",
          uuid: "a1",
          session_id: sessionId,
          message: { id: "m1", content: [{ type: "tool_use", id: "bash1", name: "Bash", input: { command: "npm run build:test" } }] },
        }));
        cb.onStdoutLine(JSON.stringify({
          type: "user",
          session_id: sessionId,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "bash1", is_error: false, content: "ok", _meta: { rawResponse: { exitCode: 0 } } }],
          },
        }));
        cb.onStdoutLine(JSON.stringify({
          type: "assistant",
          uuid: "a2",
          session_id: sessionId,
          message: { id: "m2", content: [{ type: "text", text: "executed" }] },
        }));
        cb.onStdoutLine(JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "executed",
          session_id: sessionId,
          usage: { input_tokens: totalIn, cache_read_input_tokens: totalCached, output_tokens: totalOut },
        }));
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel() {} };
    },
  };

  registry.register(codexDriver);
  registry.register(cbDriver);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => {
    await manager.shutdown(100);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Plan review routes to Codex and seeds turn_count=0 + review slot.
  const planRev = await manager.review({ cwd, conversationId: "dual", target: "plan", plan: "1. Edit a.ts" });
  assert.equal(planRev.worker, "codex");
  assert.equal(planRev.role, "review");
  assert.equal(planRev.model, "gpt-6.3-astra");
  assert.equal(planRev.reasoning_effort, "medium");
  assert.equal(planRev.resumed_session, false);
  assert.equal(bindings.get("dual")?.turn_count, 0);
  assert.equal(bindings.get("dual")?.review_session_id, "codex-sess-1");
  assert.equal(bindings.get("dual")?.review_worker, "codex");

  // 2. First send routes to CodeBuddy, starts fresh with Charter, verifies command cleanly, and keeps Codex review slot.
  const send1 = await manager.send({
    cwd,
    conversationId: "dual",
    message: "implement a.ts",
    verifyCommands: ["npm run build:test"],
  });
  assert.equal(send1.worker, "codebuddy");
  assert.equal(send1.role, "execute");
  assert.equal(send1.model, "deepseek-v4.1-flash");
  assert.equal(send1.reasoning_effort, "high");
  assert.equal(send1.resumed_session, false);
  assert.equal(send1.warnings, undefined);
  assert.match(cbReqs[0].prompt, /\[Executor charter:/);
  assert.equal(bindings.get("dual")?.worker, "codebuddy");
  assert.equal(bindings.get("dual")?.session_id, "cb-sess-1");
  assert.equal(bindings.get("dual")?.turn_count, 1);
  assert.equal(bindings.get("dual")?.review_session_id, "codex-sess-1");
  assert.equal(bindings.get("dual")?.review_worker, "codex");

  // 3. Second send resumes CodeBuddy cb-sess-1 and computes per-turn delta accurately.
  const send2 = await manager.send({
    cwd,
    conversationId: "dual",
    message: "add test",
    verifyCommands: ["npm run build:test"],
  });
  assert.equal(send2.worker, "codebuddy");
  assert.equal(send2.session_id, "cb-sess-1");
  assert.equal(send2.resumed_session, true);
  assert.equal(send2.warnings, undefined);
  assert.deepEqual(send2.turn_usage, { input_tokens: 50000, cached_input_tokens: 49500, output_tokens: 80 });
  assert.equal(bindings.get("dual")?.turn_count, 2);

  // 4. Code review routes to Codex, automatically resumes codex-sess-1, and preserves CodeBuddy main binding.
  const codeRev = await manager.review({ cwd, conversationId: "dual", target: "code", paths: ["a.ts"] });
  assert.equal(codeRev.worker, "codex");
  assert.equal(codeRev.session_id, "codex-sess-1");
  assert.equal(codeRev.resumed_session, true);
  assert.equal(codexReqs[1].sessionId, "codex-sess-1");
  assert.equal(codexReqs[1].resume, true);
  assert.deepEqual(codeRev.turn_usage, { input_tokens: 400, cached_input_tokens: 350, output_tokens: 30 });
  assert.equal(bindings.get("dual")?.worker, "codebuddy");
  assert.equal(bindings.get("dual")?.session_id, "cb-sess-1");
  assert.equal(bindings.get("dual")?.latest_review_job_id, codeRev.job_id);
});

test("stream assistant.message.usage recovers turn_usage when cumulative result output_tokens regresses", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-cb-usage-fb-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let round = 0;
  const driver: WorkerDriver = {
    name: "codebuddy",
    capabilities: { resume: true, readOnly: true, images: false, model: true, reasoningEffort: true, requireTurnCompleted: true, usageMode: "cumulative" },
    checkHealth: async () => ({ ok: true, worker: "codebuddy" }),
    takeoverCommand: (id) => `codebuddy -r ${id}`,
    start(req, cb: DriverCallbacks) {
      round++;
      const sid = req.sessionId ?? "cb-reg-1";
      queueMicrotask(() => {
        cb.onStdoutLine(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
        if (round === 1) {
          cb.onStdoutLine(JSON.stringify({
            type: "result",
            session_id: sid,
            result: "turn 1",
            usage: { input_tokens: 1000, cache_read_input_tokens: 200, output_tokens: 500 },
          }));
        } else if (round === 2) {
          // Streaming assistant message usage (same id overwrites earlier 0-output packet)
          cb.onStdoutLine(JSON.stringify({
            type: "assistant",
            message: { id: "msg-1", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 300, cache_read_input_tokens: 200, output_tokens: 0 } },
          }));
          cb.onStdoutLine(JSON.stringify({
            type: "assistant",
            message: { id: "msg-1", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 300, cache_read_input_tokens: 200, output_tokens: 45 } },
          }));
          // Regressed cumulative output_tokens (300 < 500)
          cb.onStdoutLine(JSON.stringify({
            type: "result",
            session_id: sid,
            result: "turn 2",
            usage: { input_tokens: 1500, cache_read_input_tokens: 400, output_tokens: 300 },
          }));
        } else {
          // No streaming assistant usage + regressed cumulative output_tokens -> keep usage_baseline_mismatch
          cb.onStdoutLine(JSON.stringify({
            type: "result",
            session_id: sid,
            result: "turn 3",
            usage: { input_tokens: 1600, cache_read_input_tokens: 400, output_tokens: 100 },
          }));
        }
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel() {} };
    },
  };

  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DETACH_JOBS: "false",
    COMMANDCODEX_DEFAULT_WORKER: "codebuddy",
  });
  saveRoleConfig(config.rolesConfigFile!, "execute", { worker: "codebuddy" });
  const registry = new DriverRegistry();
  registry.register(driver);
  const manager = new JobManager(config, new RunStore(config.runsDir), new BindingStore(config.bindingsFile), registry);

  const t1 = await manager.send({ cwd, conversationId: "cb-reg", message: "t1" });
  assert.equal(t1.status, "completed");

  const t2 = await manager.send({ cwd, conversationId: "cb-reg", message: "t2" });
  assert.equal(t2.status, "completed");
  assert.equal(t2.turn_usage_unavailable_reason, undefined);
  assert.deepEqual(t2.turn_usage, { input_tokens: 300, cached_input_tokens: 200, output_tokens: 45 });

  const t3 = await manager.send({ cwd, conversationId: "cb-reg", message: "t3" });
  assert.equal(t3.status, "completed");
  assert.equal(t3.turn_usage_unavailable_reason, "usage_baseline_mismatch");

  // Negative stream usage must be rejected by JsonlStreamParser and recordUsage
  const negParser = new JsonlStreamParser();
  negParser.parseLine(JSON.stringify({
    type: "assistant",
    message: { id: "neg-1", content: [{ type: "text", text: "bad" }], usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: -5 } },
  }));
  assert.equal(negParser.getSnapshot().turnUsage, undefined);
});
