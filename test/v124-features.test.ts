import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runWatch } from "../src/cli/watch.js";
import { loadConfig } from "../src/config.js";
import { CodexExecDriver, resolveEffectiveCodexModel } from "../src/drivers/codex.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JsonlStreamParser } from "../src/drivers/jsonl-parser.js";
import { JobManager, type SendInput } from "../src/jobs/manager.js";
import { createMcpServer } from "../src/mcp/server.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, HistoryRow, JobBrief, WorkerRunRequest } from "../src/types.js";

const exec = promisify(execFile);
const mismatch = "This session was recorded with model `old` but is resuming with `new`.";
const warning = "model_mismatch_on_resume";
const reconnect = "Reconnecting... waiting for network";
const itemError = (message: string) => ({ type: "item.completed", item: { type: "error", message } });

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v124-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const originalCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  const config = loadConfig({
    COMMANDCODEX_HOME: dir, COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"), COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
  });
  const store = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const driver = new CodexExecDriver("codex");
  let request: WorkerRunRequest;
  let callbacks: DriverCallbacks;
  driver.start = (req, cb) => {
    request = req;
    callbacks = cb;
    return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
  };
  registry.register(driver);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => {
    await manager.shutdown(100);
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, cwd, config, store, bindings, registry, driver, manager,
    get request() { return request; },
    send: (message: string, options: Partial<SendInput> = {}) => manager.send({ cwd, message, ...options }),
    emit: (event: unknown) => callbacks.onStdoutLine(JSON.stringify(event)),
    status: (job: JobBrief) => manager.status(job.job_id) as JobBrief,
    finish(job: JobBrief, exitCode = 0) {
      if (exitCode === 0) callbacks.onStdoutLine('{"type":"turn.completed"}');
      callbacks.onExit({ exitCode, signal: null });
      return manager.wait(job.job_id, 5);
    },
  };
}

test("wait.mjs returns the concurrently published terminal record on heartbeat expiry and ESRCH", async (t) => {
  const { config } = fixture(t);
  const script = path.join(config.waitDir!, "wait.mjs");
  const jobId = "race";
  const record = path.join(config.waitDir!, "jobs", jobId + ".json");
  const brief = { job_id: jobId, status: "completed", model: "fixture" };
  for (const [owner, terminal] of [
    [{ heartbeat_file: "expired.hb" }, { status: "completed", brief }],
    [{ owner_pid: 2147483647 }, brief],
  ] as const) {
    fs.writeFileSync(record, JSON.stringify({ status: "running", ...owner }));
    await assert.rejects(exec(process.execPath, [script, jobId], { timeout: 5000 }), { code: 2 });
    const resolvedRecord = fs.realpathSync(record);
    const publishAfterRead = `import fs from "node:fs";
const read = fs.readFileSync;
fs.readFileSync = (...args) => {
  const result = read(...args);
  if (args[0] === ${JSON.stringify(record)} || args[0] === ${JSON.stringify(resolvedRecord)}) {
    fs.readFileSync = read;
    fs.writeFileSync(args[0], JSON.stringify(${JSON.stringify(terminal)}));
  }
  return result;
};`;
    const preload = "data:text/javascript," + encodeURIComponent(publishAfterRead);
    const { stdout } = await exec(process.execPath, ["--import", preload, script, jobId], { timeout: 5000 });
    assert.deepEqual(JSON.parse(stdout), brief);
  }
});

test("JSONL distinguishes model advisories, stream warnings, reconnects and fatal errors", () => {
  const parser = new JsonlStreamParser();
  const parse = (event: unknown) => parser.parseLine(JSON.stringify(event));
  parse({ type: "item.completed", item: { type: "agent_message", text: "actual reply" } });
  for (const message of [mismatch, mismatch.toUpperCase()]) {
    const event = parse(itemError(message));
    assert.equal(event.kind, "warning");
    assert.equal(event.text, message);
    assert.equal(parser.getSnapshot().recentActivity.at(-1), "warning: " + message);
  }
  for (const [fields, text] of [[{ message: "log capped", text: "secondary" }, "log capped"],
    [{ text: "notice" }, "notice"], [{}, "worker warning"]] as const) {
    const event = parse({ type: "warning", ...fields });
    assert.equal(event.kind, "warning");
    assert.equal(event.text, text);
    assert.equal(parser.getSnapshot().recentActivity.at(-1), "warning: " + text);
  }
  assert.equal(parse(itemError(reconnect)).kind, "error");
  const snap = parser.getSnapshot();
  assert.deepEqual(snap.warnings, [warning]);
  assert.deepEqual(snap.errors, []);
  assert.equal(snap.reconnectCount, 1);
  assert.equal(snap.lastReconnectError, reconnect);
  assert.equal(snap.lastAgentMessage, "actual reply");
  assert.equal(snap.recentActivity.at(-1), "error: " + reconnect);
  parse(itemError("ordinary error"));
  assert.equal(parser.getSnapshot().recentActivity.at(-1), "error: ordinary error");
  assert.equal(parse({ type: "turn.failed", error: { message: reconnect } }).kind, "turn_failed");
  assert.deepEqual(parser.getSnapshot().errors, ["ordinary error", reconnect]);
  assert.equal(parser.getSnapshot().turnFailed, true);
});

test("live, replayed, terminal and recovered briefs agree on warnings and retain the worker reply", async (t) => {
  const f = fixture(t);
  const job = await f.send("work", { model: "worker-model", reasoningEffort: "high" });
  const peer = new JobManager(f.config, f.store, f.bindings, f.registry);
  t.after(() => peer.shutdown(100));
  const peerStatus = () => peer.status(job.job_id) as JobBrief;
  assert.match(job.hint!, /WaitMsBeforeAsync=500; omit NotificationTimeoutSeconds/);
  assert.equal(peerStatus().hint, job.hint);
  f.emit(itemError(mismatch));
  f.emit(itemError(mismatch));
  assert.deepEqual(f.store.getMeta(job.job_id)!.warnings, [warning]);
  assert.equal(f.status(job).last_error, undefined);
  assert.equal(f.status(job).errors, undefined);
  f.emit({ type: "item.completed", item: { type: "command_execution", command: "bwrap --ro-bind / / -- true", exit_code: 0 } });
  const warnings = [warning, "isolated_bwrap_run_detected"];
  const reply = "A line of the actual reply.\n".repeat(550);
  f.emit({ type: "item.completed", item: { type: "agent_message", text: reply } });
  f.emit({ type: "warning", message: "...(log truncated at 4096 bytes)" });
  f.emit(itemError(reconnect));
  assert.equal(f.status(job).last_error, reconnect);
  assert.deepEqual(f.status(job).warnings, warnings);
  assert.deepEqual(peerStatus().warnings, warnings);
  assert.equal(peerStatus().errors, undefined);
  const completed = await f.finish(job);
  const file = f.store.artifactPath(job.job_id, "last-message.md");
  const shown = completed.last_message!.length;
  const hint = `last_message truncated (${shown}/${reply.length} chars); call worker_inspect(job_id, section='last_message', offset=${shown}, max_chars=200000) to read more (full reply saved at ${file}).`;
  assert.ok(completed.hint!.startsWith(hint));
  assert.equal(completed.status, "completed");
  assert.equal(completed.errors, undefined);
  assert.equal(completed.last_error, undefined);
  assert.deepEqual(completed.warnings, warnings);
  const meta = f.store.getMeta(job.job_id)!;
  assert.equal(meta.last_error, undefined);
  assert.equal(peerStatus().last_error, undefined);
  assert.equal((await f.manager.inspect(job.job_id, "last_message", { maxChars: 50000 })).content, reply);

  const log = t.mock.method(console, "log", () => {});
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  try {
    assert.equal(await runWatch(f.config, job.job_id, f.registry, { once: true }), 0);
    const lines = log.mock.calls.map((call) => call.arguments[0]);
    assert.ok(lines.includes(`\x1b[33m[warning] ${mismatch}\x1b[0m`));
    assert.ok(lines.some((line: string) => line.includes("effort=high model=worker-model")));
  } finally {
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else Reflect.deleteProperty(process.stdout, "isTTY");
    log.mock.restore();
  }

  fs.unlinkSync(file);
  fs.unlinkSync(f.store.artifactPath(job.job_id, "summary.json"));
  f.store.writeMeta({ ...meta, status: "running", warnings: undefined, owner_pid: undefined });
  const recovered = peerStatus();
  assert.equal(recovered.status, "failed");
  assert.deepEqual(recovered.errors, [reconnect]);
  assert.deepEqual(recovered.warnings, warnings);
  assert.deepEqual(f.store.getMeta(job.job_id)!.warnings, warnings);
  assert.ok(recovered.hint!.includes(hint));
  assert.equal(fs.readFileSync(file, "utf8"), reply);
});

test("Codex model metadata follows explicit, last CLI and applicable user-config values", (t) => {
  const { dir } = fixture(t);
  const env = { CODEX_HOME: dir };
  const resolve = (args: string[], explicit?: string) => resolveEffectiveCodexModel(explicit, args, env);
  assert.equal(resolve([]), undefined);
  fs.writeFileSync(path.join(dir, "config.toml"), 'model = "base"\n[profiles.other]\nmodel = "profile"\n');
  assert.equal(resolve(["-c", 'model_reasoning_effort="high"']), "base");
  for (const args of [
    ["-m", "chosen"], ["-m=chosen"], ["--model", "chosen"], ["--model=chosen"],
    ["-c", "model=chosen"], ["--config", "model = 'chosen'"], ['-c=model="chosen"'], ["--config=model=chosen"],
  ]) {
    assert.equal(resolve(["--model=earlier", ...args]), "chosen");
    assert.equal(resolve([...args, "--config", "model=last"]), "last");
    assert.equal(resolve(args, "explicit"), "explicit");
  }
  for (const selector of [["--ignore-user-config"], ["-p", "other"], ["--profile", "other"], ["--profile=other"]]) {
    assert.equal(resolve(selector), undefined);
    assert.equal(resolve(["-m", "explicit-cli", ...selector]), "explicit-cli");
  }
});

test("running, terminal, wait and history output expose the model without setting an inherited launch override", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, "config.toml"), 'model = "from-file"\n');
  const send = await f.send("inherit");
  assert.equal(send.model, "from-file");
  assert.equal(f.store.getMeta(send.job_id)!.model, "from-file");
  assert.equal(f.request.model, undefined);
  assert.equal((await f.finish(send)).model, "from-file");
  const review = await f.manager.review({ cwd: f.cwd, extraArgs: ["--model=cli"], structured: false });
  assert.equal(review.model, "cli");
  assert.equal(f.request.model, undefined);
  assert.deepEqual(f.request.extraArgs, ["--model=cli"]);
  await f.finish(review);
  const { stdout } = await exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), review.job_id]);
  assert.equal(JSON.parse(stdout).model, "cli");
  for (const verbose of [false, true]) {
    const { jobs } = f.manager.session({ action: "history", cwd: f.cwd, verbose });
    assert.deepEqual((jobs as HistoryRow[]).map((row) => row.model), ["cli", "from-file"]);
  }
  const explicit = await f.send("override", { model: "explicit" });
  assert.equal(f.request.model, "explicit");
  assert.equal((await f.finish(explicit)).model, "explicit");
  f.registry.register({
    name: "python", start: f.driver.start, checkHealth: async () => ({ ok: true, worker: "python" }), takeoverCommand: () => "",
  });
  const generic = await f.send("generic", { worker: "python", extraArgs: ["-m", "unittest"] });
  assert.equal((await f.finish(generic)).model, undefined);
});

test("activity folds only in-workspace edits and displays shell payloads while preserving command evidence", async (t) => {
  const f = fixture(t);
  const job = await f.send("activity");
  const edit = (files: string[]) => {
    f.emit({ type: "item.completed", item: { type: "file_change", changes: files.map((file) => ({ path: file })) } });
    assert.equal(f.status(job).phase, "editing");
    return f.status(job).current_activity;
  };
  const outside = path.join(f.cwd + "-sibling", "external.ts");
  assert.equal(edit([]), "editing: files");
  assert.equal(edit(["src/a.ts", path.join(f.cwd, "src/a.ts")]), "editing: src/a.ts");
  assert.equal(edit([path.join(f.cwd, "src/a.ts"), "src/b.ts", "src/a.ts", outside]), "editing: src/a.ts (+2 more)");
  assert.equal(edit(["./local.ts"]), "editing: ./local.ts");
  assert.equal(edit([outside]), "editing: " + outside);
  const wrap = (command: string) => "/bin/bash -lc " + JSON.stringify(command);
  const python = ".venv/bin/python3.12 -B -m unittest discover";
  const nested = wrap(wrap(python));
  const payload = 'printf "%s" "a\\b"';
  const compound = "bash -lc 'echo one' && echo 'two'";
  for (const [command, display, phase] of [
    [nested, python, "testing"],
    [wrap(wrap(wrap(python))), wrap(python), "testing"],
    ["/usr/bin/zsh -lc ' py   -m unittest '", "py -m unittest", "testing"],
    ["sh -c 'rg unittest tests'", "rg unittest tests", "executing"],
    ["grep unittest tests", "grep unittest tests", "executing"],
    [wrap(payload), payload, "executing"],
    [compound, compound, "executing"],
  ]) {
    f.emit({ type: "item.started", item: { id: "cmd", type: "command_execution", command } });
    assert.equal(f.status(job).phase, phase, command);
    assert.equal(f.status(job).current_activity, "running: " + display);
    f.emit({ type: "item.completed", item: { id: "cmd", type: "command_execution", command, exit_code: 0 } });
  }
  const done = await f.finish(job);
  assert.ok(done.commands_run!.includes(nested + " (exit 0)"));
  const events = f.store.readArtifact(job.job_id, "events").content.trim().split("\n");
  assert.ok(events.some((line) => JSON.parse(line).item.command === nested));
});

test("read-only send filters inherited flags and sandbox notices follow the paired session across reviews", async (t) => {
  const f = fixture(t);
  f.config.extraArgs = ["--sandbox", "workspace-write", "-c", "model=safe"];
  const first = await f.send("discuss", { permissionMode: "read-only" });
  assert.deepEqual(f.request.extraArgs, ["-c", "model=safe"]);
  assert.match(f.request.prompt, /Sandbox environment: mode=read-only/);
  assert.match(f.request.prompt, /Avoid shell heredocs \(<<\)/);
  f.emit({ type: "thread.started", thread_id: "paired" });
  await f.finish(first);
  const next = await f.send("implement");
  assert.deepEqual(f.request.extraArgs, f.config.extraArgs);
  assert.equal(f.request.sessionId, "paired");
  assert.match(f.request.prompt, /^\[Sandbox environment updated: mode=inherit \(using configured permissions\)\.\]/);
  await f.finish(next);

  const binding = () => f.bindings.get(first.conversation_id!)!;
  const cold = await f.manager.review({ cwd: f.cwd, freshSession: true });
  assert.equal(binding().latest_job_id, cold.job_id);
  assert.equal(binding().last_permission_mode, "inherit");
  f.emit({ type: "thread.started", thread_id: "cold" });
  await f.finish(cold);
  assert.equal(binding().last_permission_mode, "inherit");
  const same = await f.send("same mode");
  assert.equal(f.request.prompt, "same mode");
  await f.finish(same);

  const review = await f.manager.review({ cwd: f.cwd });
  await f.finish(review);
  assert.equal(binding().last_permission_mode, "read-only");
  const bypass = await f.send("switch", { permissionMode: "bypass", extraArgs: [] });
  assert.match(f.request.prompt, /^\[Sandbox environment updated: mode=bypass \(full access\)\.\]/);
  await f.finish(bypass);
  const inherited = await f.send("restore");
  assert.match(f.request.prompt, /mode=inherit \(using configured permissions\)/);
  await f.finish(inherited);
  await assert.rejects(f.send("explicit conflict", { permissionMode: "read-only", extraArgs: f.config.extraArgs }), /Refusing unsafe extra_args/);
});

test("detached cold reviews preserve paired permissions and pass only explicit models to the CLI", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, "config.toml"), 'model = "from-file"\n');
  const send = await f.send("bind");
  f.emit({ type: "thread.started", thread_id: "paired" });
  await f.finish(send);
  f.config.codexBin = path.join(f.dir, "argv-codex.mjs");
  fs.writeFileSync(f.config.codexBin, `#!/usr/bin/env node
const args = process.argv.slice(2);
for await (const chunk of process.stdin) {}
console.log(JSON.stringify({ type: "thread.started", thread_id: args.includes("resume") ? args.at(-2) : "cold" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(args) } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`, { mode: 0o755 });
  const manager = new JobManager(f.config, f.store, f.bindings, f.registry, { detachedRunnerEntry: path.resolve(import.meta.dirname, "../..", "dist/index.js") });
  t.after(() => manager.shutdown(100));
  const binding = () => f.bindings.get(send.conversation_id!)!;
  const cold = await manager.review({ cwd: f.cwd, freshSession: true, structured: false, async: true });
  assert.equal(binding().latest_job_id, cold.job_id);
  assert.equal(binding().last_permission_mode, "inherit");
  const { stdout } = await exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), cold.job_id], { timeout: 10000 });
  const done = JSON.parse(stdout) as JobBrief;
  assert.equal(done.status, "completed");
  assert.equal(done.model, "from-file");
  assert.equal(done.session_id, "cold");
  assert.ok(!JSON.parse(done.last_message!).includes("-m"));
  assert.equal(binding().last_permission_mode, "inherit");
  const warm = await manager.review({ cwd: f.cwd, model: "explicit", structured: false, waitSeconds: 10 });
  assert.equal(warm.session_id, "paired");
  const args = JSON.parse(warm.last_message!) as string[];
  assert.equal(args[args.indexOf("-m") + 1], "explicit");
  assert.equal(binding().last_permission_mode, "read-only");
});

test("all seven MCP input schemas retain their constraints while optional nulls reach handlers as undefined", async (t) => {
  const f = fixture(t);
  const job = await f.finish(await f.send("existing job"));
  let sent!: SendInput;
  t.mock.method(f.manager, "send", async (input: SendInput) => { sent = input; return job; });
  t.mock.method(f.manager, "review", async () => job);
  const server = createMcpServer(f.manager);
  const client = new Client({ name: "schema-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  t.after(async () => { await client.close(); await server.close(); });
  assert.equal(client.getServerVersion()?.version, "2.0.0");
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });

  const string = { type: "string" }, nonempty = { type: "string", minLength: 1 }, bool = { type: "boolean" };
  const strings = { type: "array", items: string }, nonemptyStrings = { type: "array", items: nonempty };
  const choices = (...values: string[]) => ({ type: "string", enum: values });
  const integer = (minimum: number, maximum: number) => ({ type: "integer", minimum, maximum });
  const timeout = { anyOf: [{ type: "number", const: 0 }, { type: "number", minimum: 10, maximum: 86400 }] };
  const detail = choices("compact", "lean", "full");
  const lane = { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,31}$" };
  const prevReview = { type: "string", pattern: "^[a-zA-Z0-9_-]+$" };
  const control = { detail, job_id: string, conversation_id: string, lane };
  const launch = {
    detail, cwd: nonempty, conversation_id: string, lane, worker: string, role: choices("review", "execute", "fast"), model: string, extra_args: strings, images: nonemptyStrings,
    reasoning_effort: choices("low", "medium", "high", "xhigh", "max"), wait_seconds: { type: "number", minimum: 0, maximum: 300 },
    timeout_seconds: timeout, idle_timeout_seconds: timeout, async: bool,
  };
  const packet = { goal: string, decisions: strings, constraints: strings, files: strings, verify_commands: strings };
  const properties: Record<string, Record<string, unknown>> = {
    worker_send: { ...launch, message: nonempty, new_session: bool, isolated: bool, network_access: bool, allowed_paths: nonemptyStrings,
      permission_mode: choices("inherit", "read-only", "workspace-write", "bypass"), on_failure: choices("report", "diagnose_and_fix"),
      acceptance_criteria: nonemptyStrings, verify_commands: nonemptyStrings, context_packet: { type: "object", properties: packet, additionalProperties: false } },
    worker_review: { ...launch, base_ref: nonempty, target: choices("plan", "code"), plan: nonempty, non_goals: nonemptyStrings, paths: nonemptyStrings,
      structured: bool, fresh_session: bool, session_mode: choices("paired", "isolated", "fresh"),
      previous_review_job: prevReview, mode: choices("pragmatic", "adversarial", "standard"), scope_hint: string, focus: string },
    worker_session: { verbose: bool, action: choices("get", "reset", "bind", "list", "history", "direct_patch", "route", "handoff", "adopt"), conversation_id: string, lane,
      session_id: string, cwd: string, paths: nonemptyStrings, worker: string,
      scope: choices("session", "global"), preset: nonempty, target_role: choices("review", "execute", "fast"),
      model: nonempty, reasoning_effort: choices("low", "medium", "high", "xhigh", "max"),
      permission_mode: choices("inherit", "read-only", "workspace-write", "bypass"), profile: nonempty,
      fallback_worker: nonempty, fallback_model: nonempty,
      fallback_reasoning_effort: { $ref: "#/properties/reasoning_effort" },
      fallback_permission_mode: { $ref: "#/properties/permission_mode" },
      clear_fallback: bool, clear: bool,
      goal: string, next_steps: nonemptyStrings, decisions: nonemptyStrings, constraints: nonemptyStrings,
      handoff_id: nonempty, from_conversation_id: nonempty, force: bool,
      limit: integer(1, 200), offset: { type: "integer", minimum: 0 } },
    worker_status: { ...control, limit: integer(1, 50) }, worker_cancel: control,
    worker_wait: { ...control, wait_seconds: { type: "number", minimum: 1, maximum: 300 } },
    worker_inspect: { job_id: nonempty, conversation_id: string, lane,
      section: choices("summary", "last_message", "events", "stderr", "prompt", "diff", "reasoning", "turn_diff", "failed_commands"),
      tail_lines: integer(1, 1000), offset: { type: "integer", minimum: 0 }, max_chars: integer(500, 200000) },
  };
  const required: Record<string, Record<string, string>> = {
    worker_send: { message: "hello", cwd: f.cwd }, worker_review: { cwd: f.cwd }, worker_session: { action: "list" },
    worker_wait: {}, worker_status: {}, worker_cancel: {}, worker_inspect: { job_id: job.job_id, section: "summary" },
  };
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), Object.keys(properties).sort());
  for (const { name, inputSchema } of tools) {
    const shape = JSON.parse(JSON.stringify(inputSchema, (key, value) => key === "description" ? undefined : value));
    const keys = Object.keys(required[name]);
    assert.deepEqual(shape, { type: "object", properties: properties[name], additionalProperties: false,
      ...(keys.length ? { required: keys } : {}), $schema: "http://json-schema.org/draft-07/schema#" }, name);
    const nulls = Object.fromEntries(Object.keys(properties[name]).map((key) => [key, null]));
    const result = await call(name, { ...nulls, ...required[name] });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    for (const key of keys) {
      assert.equal((await call(name, { ...required[name], [key]: null })).isError, true, name + "." + key);
    }
  }
  assert.equal(sent.model, undefined);
  assert.equal(sent.contextPacket, undefined);
  const nested = Object.fromEntries(Object.keys(packet).map((key) => [key, null]));
  const result = await call("worker_send", { ...required.worker_send, context_packet: nested, async: false, timeout_seconds: 0, allowed_paths: [] });
  assert.notEqual(result.isError, true);
  assert.ok(sent.contextPacket);
  for (const value of Object.values(sent.contextPacket)) assert.equal(value, undefined);
  assert.equal(sent.async, false);
  assert.equal(sent.timeoutSeconds, 0);
  assert.deepEqual(sent.allowedPaths, []);
  for (const invalid of [{ images: [null] }, { context_packet: { files: [null] } }, { timeout_seconds: 1 }]) {
    assert.equal((await call("worker_send", { ...required.worker_send, ...invalid })).isError, true);
  }
});

test("COMMANDCODEX_DEFAULT_DETAIL=lean applies when MCP detail is omitted and yields to explicit args.detail", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_GUARD_DIR;
  t.after(() => {
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
  });
  const f = fixture(t);
  const leanConfig = loadConfig({
    COMMANDCODEX_HOME: f.dir,
    COMMANDCODEX_WAIT_DIR: path.join(f.dir, "wait-lean"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
    COMMANDCODEX_DEFAULT_DETAIL: "lean",
  });
  const leanManager = new JobManager(leanConfig, f.store, f.bindings, f.registry);
  t.after(() => leanManager.shutdown(100));
  const server = createMcpServer(leanManager);
  const client = new Client({ name: "lean-default-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  t.after(async () => { await client.close(); await server.close(); });

  const started = await leanManager.send({ cwd: f.cwd, conversationId: "lean-conv", message: "hello" });
  f.emit({ type: "thread.started", thread_id: "lean-sess-1" });
  f.emit({ type: "item.completed", item: { type: "agent_message", text: "done" } });
  f.emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 3 } });
  f.driver.start = f.driver.start;
  const finishPromise = f.finish(started, 0);
  const job = await Promise.race([leanManager.wait(started.job_id, 5), finishPromise]);
  await finishPromise;
  assert.equal(job.status, "completed");

  const readJson = (res: Awaited<ReturnType<typeof client.callTool>>) =>
    JSON.parse((res.content as Array<{ text: string }>)[0].text) as Record<string, unknown>;

  // Omitted detail -> uses defaultDetail="lean"
  const leanDefault = readJson(await client.callTool({
    name: "worker_status",
    arguments: { job_id: job.job_id, conversation_id: "lean-conv" },
  }));
  assert.equal(Object.hasOwn(leanDefault, "takeover_command"), false);
  assert.equal(Object.hasOwn(leanDefault, "last_message_file"), false);

  // Explicit detail="compact" overrides defaultDetail="lean"
  const compactOverride = readJson(await client.callTool({
    name: "worker_status",
    arguments: { job_id: job.job_id, conversation_id: "lean-conv", detail: "compact" },
  }));
  assert.ok("takeover_command" in compactOverride);
  assert.equal(compactOverride.takeover_command, job.takeover_command);
  if (job.last_message_file !== undefined) {
    assert.equal(compactOverride.last_message_file, job.last_message_file);
  }

  // List status with omitted detail still succeeds cleanly
  const listDefault = readJson(await client.callTool({
    name: "worker_status",
    arguments: { conversation_id: "lean-conv" },
  }));
  assert.ok(Array.isArray(listDefault.jobs));
  assert.equal(Object.hasOwn((listDefault.jobs as Array<Record<string, unknown>>)[0], "takeover_command"), false);
});
