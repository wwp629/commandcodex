import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DEFAULT_EXECUTOR_CHARTER, loadConfig } from "../src/config.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JobManager } from "../src/jobs/manager.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, WorkerDriver, WorkerRunRequest } from "../src/types.js";

function setup(t: TestContext, envOverrides: Record<string, string> = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v06-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "3",
    ...envOverrides,
  });
  const store = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();

  const requests: WorkerRunRequest[] = [];
  let hold = false;
  let lastCallbacks!: DriverCallbacks;
  let turnBehavior = (req: WorkerRunRequest, cb: DriverCallbacks) => {
    cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `ok:${req.prompt.length}` } }));
  };

  const driver: WorkerDriver = {
    name: "codex",
    capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(req, cb) {
      requests.push(req);
      lastCallbacks = cb;
      cb.onSpawned?.(process.pid);
      cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: `sess-${requests.length}` }));
      turnBehavior(req, cb);
      if (!hold) {
        queueMicrotask(() => cb.onExit({ exitCode: 0, signal: null }));
      }
      return {
        pid: process.pid,
        cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }),
        forceKill: () => cb.onExit({ exitCode: null, signal: "SIGKILL" }),
      };
    },
  };
  registry.register(driver);

  return {
    cwd,
    config,
    store,
    manager: new JobManager(config, store, bindings, registry),
    requests,
    setHold(value: boolean) { hold = value; },
    setBehavior(fn: typeof turnBehavior) { turnBehavior = fn; },
    finishHeld() { lastCallbacks.onExit({ exitCode: 0, signal: null }); },
  };
}

test("executorCharter is injected on fresh sends only and can be disabled", async (t) => {
  const f = setup(t);
  await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "turn1" });
  await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "turn2" });
  await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "turn3", newSession: true });

  assert.ok(f.requests[0].prompt.startsWith(DEFAULT_EXECUTOR_CHARTER));
  assert.ok(f.requests[0].prompt.endsWith("turn1"));
  assert.equal(f.requests[1].prompt, "turn2");
  assert.ok(f.requests[2].prompt.startsWith(DEFAULT_EXECUTOR_CHARTER));

  const disabled = setup(t, { COMMANDCODEX_EXECUTOR_CHARTER: "off" });
  await disabled.manager.send({ cwd: disabled.cwd, conversationId: "pair", message: "plain" });
  assert.equal(disabled.requests[0].prompt, "plain");
});

test("running and completed briefs are slimmed without breaking full review parsing", async (t) => {
  const f = setup(t, { COMMANDCODEX_MAX_BRIEF_CHARS: "500" });
  f.setHold(true);
  f.setBehavior((_req, cb) => {
    for (let i = 0; i < 10; i++) {
      cb.onStdoutLine(JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", command: `/bin/bash -lc 'cmd-${i} ${"x".repeat(160)}'`, exit_code: 0 },
      }));
    }
  });

  const running = await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "long task", waitSeconds: 0 });
  assert.equal(running.status, "running");
  assert.equal(running.commands_run?.length, 3);
  assert.ok(running.commands_run?.every((c) => c.length <= 100));
  assert.ok((running.recent_activity?.length ?? 0) <= 3);
  assert.ok((running.current_activity?.length ?? 0) <= 120);
  f.finishHeld();
  await f.manager.wait(running.job_id, 5, "pair");

  f.setHold(false);
  f.setBehavior((_req, cb) => {
    const padding = "R".repeat(1200);
    const verdict = '\n```json\n{"verdict":"APPROVE","summary":"clean","findings":[]}\n```';
    cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: padding + verdict } }));
  });
  const review = await f.manager.review({ cwd: f.cwd, conversationId: "pair" });
  assert.equal(review.last_message?.length, 500);
  assert.equal(review.last_message_truncated, true);
  assert.equal(review.review_result?.verdict, "APPROVE");
  assert.ok(review.commands_run && review.commands_run.length <= 8);
});
