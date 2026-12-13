import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JobManager } from "../src/jobs/manager.js";
import { createProgressReporter } from "../src/mcp/progress.js";
import { createMcpServer } from "../src/mcp/server.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, WorkerDriver, WorkerRunRequest } from "../src/types.js";

test("MCP progress honors token zero, throttles, swallows send failures, and closes without stdout writes", async (t) => {
  let now = 1000;
  const messages: { token: string | number; progress: number }[] = [];
  const reporter = createProgressReporter({ _meta: { progressToken: 0 }, sendNotification: async (message) => {
    messages.push({ token: message.params.progressToken, progress: message.params.progress });
  } }, () => now);
  const brief = { job_id: "job", status: "running", current_activity: "running npm test", idle_seconds: 2 } as JobBrief;
  const stdout = t.mock.method(process.stdout, "write", () => true);
  reporter.onProgress!(brief);
  now += 1000;
  reporter.onProgress!(brief);
  now += 500;
  reporter.onProgress!(brief);
  await reporter.close();
  now += 2000;
  reporter.onProgress!(brief);
  const writes = stdout.mock.callCount();
  stdout.mock.restore();
  assert.equal(writes, 0);
  assert.deepEqual(messages, [{ token: 0, progress: 1 }, { token: 0, progress: 2 }]);
  const noToken = createProgressReporter({ sendNotification: async () => { throw new Error("must not send"); } });
  assert.equal(noToken.onProgress, undefined);
  const failed = createProgressReporter({ _meta: { progressToken: "failed" }, sendNotification: async () => { throw new Error("disconnected"); } });
  failed.onProgress!(brief);
  await failed.close();
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = createProgressReporter({ _meta: { progressToken: "cancelled" }, signal: aborted.signal,
    sendNotification: async () => { assert.fail("must not notify an aborted request"); } });
  cancelled.onProgress!(brief);
  await cancelled.close();
});

test("MCP send/review/wait integrate progress, typed inputs, artifacts and compact usage history", { timeout: 15000 }, async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-mcp-v05-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const exec = promisify(execFile);
  await exec("git", ["init", "-q"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.ts"), "before\n");
  await exec("git", ["add", "."], { cwd });
  await exec("git", ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "initial"], { cwd });
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_PERMISSION_MODE: "workspace-write" });
  let callbacks!: DriverCallbacks;
  const requests: WorkerRunRequest[] = [];
  const registry = new DriverRegistry();
  const message = (cb: DriverCallbacks, text: string) => cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
  const driver: WorkerDriver = {
    name: "codex", capabilities: { readOnly: true, resume: true }, takeoverCommand: (id) => `codex resume ${id}`,
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    start(req, cb) {
      callbacks = cb; requests.push(req);
      cb.onStdoutLine('{"type":"thread.started","thread_id":"paired"}');
      if (req.kind === "review") queueMicrotask(() => {
        cb.onStdoutLine('{"type":"item.completed","item":{"id":"r","type":"reasoning","text":"Checked the pinned diff"}}');
        message(cb, '```json\n{"verdict":"APPROVE","summary":"Reviewed","findings":[]}\n```');
        cb.onStdoutLine('{"type":"turn.completed","usage":{"input_tokens":200,"cached_input_tokens":100,"output_tokens":20}}');
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
    },
  };
  registry.register(driver);
  const store = new RunStore(config.runsDir);
  const manager = new JobManager(config, store, new BindingStore(config.bindingsFile), registry);
  const server = createMcpServer(manager);
  const client = new Client({ name: "v05-integration", version: "0.4.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await manager.shutdown(100);
    await client.close();
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const decode = (result: Awaited<ReturnType<typeof client.callTool>>) => {
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  const sendProgress: number[] = [];
  const waitProgress: number[] = [];
  const reviewProgress: number[] = [];
  const stdout = t.mock.method(process.stdout, "write", () => true);
  let writes: number;
  try {
    const sent = decode(await client.callTool({ name: "worker_send", arguments: { cwd, conversation_id: "pair", message: "implement",
      context_packet: { goal: "Keep the contract" }, reasoning_effort: "high", allowed_paths: ["src"], permission_mode: "workspace-write", wait_seconds: 0,
    } }, undefined, { onprogress: (progress) => { sendProgress.push(progress.progress); } }));
    assert.equal(sent.status, "running");
    assert.equal(requests[0].reasoningEffort, "high");
    assert.match(requests[0].prompt, /Keep the contract/);
    assert.ok(sendProgress.length > 0);
    const sendCount = sendProgress.length;
    now += 2000;
    callbacks.onStderrChunk("activity after deferral");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sendProgress.length, sendCount);
    const pending = client.callTool({ name: "worker_wait", arguments: { job_id: sent.job_id, conversation_id: "pair", wait_seconds: 5 } }, undefined,
      { onprogress: (progress) => { waitProgress.push(progress.progress); } });
    for (let i = 0; i < 100 && !waitProgress.length; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(waitProgress.length);
    now += 2000;
    callbacks.onStderrChunk("new observed activity");
    callbacks.onStderrChunk("a burst is throttled");
    fs.writeFileSync(path.join(cwd, "app.ts"), "after\n");
    message(callbacks, "implemented");
    callbacks.onStdoutLine('{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":50,"output_tokens":10}}');
    callbacks.onExit({ exitCode: 0, signal: null });
    const completed = decode(await pending);
    assert.equal(completed.has_turn_diff, true);
    assert.deepEqual(completed.git_evidence.unexpected_changed_files, ["app.ts"]);
    assert.ok(waitProgress.length <= 2);
    const patch = decode(await client.callTool({ name: "worker_inspect", arguments: { job_id: sent.job_id, section: "turn_diff" } }));
    assert.match(patch.content, /\+after/);
    const reviewed = decode(await client.callTool({ name: "worker_review", arguments: { cwd, conversation_id: "pair", base_ref: "HEAD",
      reasoning_effort: "low", structured: true, wait_seconds: 3,
    } }, undefined, { onprogress: (progress) => { reviewProgress.push(progress.progress); } }));
    assert.equal(reviewed.review_result.verdict, "APPROVE");
    assert.ok(reviewed.review_scope.head_sha);
    assert.ok(reviewProgress.length);
    assert.equal(waitProgress.length <= 2, true);
    const reasoning = decode(await client.callTool({ name: "worker_inspect", arguments: { job_id: reviewed.job_id, section: "reasoning" } }));
    assert.equal(reasoning.content, "Checked the pinned diff");
    const history = decode(await client.callTool({ name: "worker_session", arguments: { action: "history", conversation_id: "pair", limit: 1 } }));
    assert.equal(history.jobs.length, 1);
    assert.equal(history.jobs[0].last_message, undefined);
    assert.equal(history.usage_totals.total_input_tokens, 300);
    assert.equal(history.usage_totals.cache_hit_rate, 0.5);
    const verbose = decode(await client.callTool({ name: "worker_session", arguments: { action: "history", conversation_id: "pair", verbose: true } }));
    assert.ok(verbose.jobs[0].last_message);
    writes = stdout.mock.callCount();
  } finally { stdout.mock.restore(); }
  assert.equal(writes!, 0);
});
