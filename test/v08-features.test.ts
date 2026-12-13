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
import { runDoctor, runWatch } from "../src/cli/watch.js";
import { loadConfig } from "../src/config.js";
import { buildCodexArgs } from "../src/drivers/codex.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { collectTurnPatch } from "../src/git/inspector.js";
import { JobManager } from "../src/jobs/manager.js";
import { WaitBridge } from "../src/jobs/wait-bridge.js";
import { createMcpServer } from "../src/mcp/server.js";
import { BindingStore } from "../src/store/binding-store.js";
import { computeRecentTrend, RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, JobMeta, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const exec = promisify(execFile);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v08-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"), COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0" });
  const store = new RunStore(config.runsDir);
  const registry = new DriverRegistry();
  const requests: WorkerRunRequest[] = [];
  let cb!: DriverCallbacks;
  const driver: WorkerDriver = { name: "codex", capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ ok: true, worker: "codex" }), takeoverCommand: (id) => `codex resume ${id}`,
    start(req, callbacks) {
      cb = callbacks; requests.push(req);
      return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
    } };
  registry.register(driver);
  const manager = new JobManager(config, store, new BindingStore(config.bindingsFile), registry);
  t.after(async () => { await manager.shutdown(100); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, cwd, config, store, registry, manager, requests,
    emit(event: unknown) { cb.onStdoutLine(JSON.stringify(event)); },
    async finish(job: JobBrief) { cb.onExit({ exitCode: 0, signal: null }); return manager.wait(job.job_id, 3); } };
}

function meta(cwd: string, job_id = "job", overrides: Partial<JobMeta> = {}): JobMeta {
  const now = new Date().toISOString();
  return { job_id, cwd, worker: "codex", kind: "send", status: "running", permission_mode: "workspace-write",
    conversation_id: "pair", turn_number: 1, read_only: false, created_at: now, updated_at: now, ...overrides };
}

test("network true/false override CLI config while undefined inherits, including manager defaults", async (t) => {
  const f = fixture(t);
  const base: WorkerRunRequest = { jobId: "net", cwd: f.cwd, kind: "send", prompt: "test", permissionMode: "workspace-write", extraArgs: [] };
  for (const value of [true, false, undefined]) {
    const args = buildCodexArgs({ ...base, networkAccess: value });
    assert.deepEqual(args.filter((arg) => arg.startsWith("sandbox_workspace_write.network_access=")), value === undefined ? [] : [`sandbox_workspace_write.network_access=${value}`]);
    const job = await f.manager.send({ cwd: f.cwd, message: "test", permissionMode: "workspace-write", networkAccess: value });
    assert.equal(f.requests.at(-1)!.networkAccess, value);
    await f.finish(job);
  }
  const args = buildCodexArgs({ ...base, extraArgs: ["-c", "sandbox_workspace_write.network_access=true"], networkAccess: false });
  assert.ok(args.indexOf("sandbox_workspace_write.network_access=false") > args.indexOf("sandbox_workspace_write.network_access=true"));
  f.config.defaultWorkspaceNetwork = true;
  for (const value of [undefined, false]) {
    const job = await f.manager.send({ cwd: f.cwd, message: "test", permissionMode: "workspace-write", networkAccess: value });
    assert.equal(f.requests.at(-1)!.networkAccess, value === undefined ? true : false);
    await f.finish(job);
  }
  const readOnly = await f.manager.send({ cwd: f.cwd, message: "test", permissionMode: "read-only" });
  assert.equal(f.requests.at(-1)!.networkAccess, undefined);
  await f.finish(readOnly);
});

test("turn patch skips pre-existing untracked files and reverse apply preserves them", async (t) => {
  const f = fixture(t);
  await exec("git", ["init", "-q"], { cwd: f.cwd });
  fs.writeFileSync(path.join(f.cwd, "tracked"), "before\n");
  await exec("git", ["add", "."], { cwd: f.cwd });
  await exec("git", ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "initial"], { cwd: f.cwd });
  fs.writeFileSync(path.join(f.cwd, "existing"), "user preimage\n");
  const job = await f.manager.send({ cwd: f.cwd, message: "edit" });
  const baseline = f.store.getMeta(job.job_id)!.turn_baseline_ref;
  fs.writeFileSync(path.join(f.cwd, "existing"), "changed user data\n");
  fs.writeFileSync(path.join(f.cwd, "tracked"), "after\n");
  fs.writeFileSync(path.join(f.cwd, "new"), "new data\n");
  await f.finish(job);
  const patch = fs.readFileSync(f.store.artifactPath(job.job_id, "turn.patch"), "utf8");
  assert.match(patch, /# skipped pre-existing untracked file \(no saved preimage\): existing/);
  assert.doesNotMatch(patch, /diff --git a\/existing/);
  assert.match(patch, /\+after/); assert.match(patch, /\+new data/);
  const patchFile = path.join(f.dir, "turn.patch"); fs.writeFileSync(patchFile, patch);
  await exec("git", ["apply", "-R", patchFile], { cwd: f.cwd });
  assert.equal(fs.readFileSync(path.join(f.cwd, "existing"), "utf8"), "changed user data\n");
  assert.equal(fs.readFileSync(path.join(f.cwd, "tracked"), "utf8"), "before\n");
  assert.equal(fs.existsSync(path.join(f.cwd, "new")), false);
  const short = await collectTurnPatch(f.cwd, baseline, ["existing"], 35, { existing: "before" });
  assert.ok(Buffer.byteLength(short) <= 35);
});

test("wait script limits stderr to important phases, keeps stdout pure, and leaves waiting unlimited", async (t) => {
  const f = fixture(t);
  const bridge = new WaitBridge(f.config.waitDir);
  t.after(() => bridge.close());
  const running = meta(f.cwd, "progress", { phase: "thinking", current_activity: "thinking", reconnect_count: 2 });
  bridge.writeRunning(running);
  const awaitCmd = bridge.awaitCommand("progress");
  assert.ok(awaitCmd && !awaitCmd.includes("--timeout"));
  const record = JSON.parse(fs.readFileSync(path.join(f.config.waitDir!, "jobs", "progress.json"), "utf8"));
  assert.equal(record.started_at, Date.parse(running.created_at));
  assert.equal(record.heartbeat_ttl_ms, 60000);
  const child = spawn(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), "progress"], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  let stdout = "", stderr = "";
  child.stdout.on("data", (data) => { stdout += data; });
  child.stderr.on("data", (data) => { stderr += data; });
  const closed = once(child, "close");
  async function until(pattern: RegExp) {
    for (let i = 0; i < 100 && !pattern.test(stderr); i++) await delay(20);
    assert.match(stderr, pattern);
  }
  await delay(100);
  assert.equal(stderr, "");
  bridge.writeRunning({ ...running, phase: "reconnecting", current_activity: "waiting for network" });
  await until(/phase=reconnecting.*reconnects=2/);
  bridge.writeRunning({ ...running, phase: "executing", current_activity: "git status\n--short" });
  await delay(100);
  assert.equal(stderr.trim().split("\n").length, 1);
  bridge.writeRunning({ ...running, phase: "finalizing", current_activity: "saving result" });
  await until(/phase=finalizing.*saving result/);
  assert.equal(stdout, "");
  bridge.writeTerminal({ ...running, status: "completed", duration_ms: 20, watch_command: "watch", artifacts_dir: f.dir, last_message: "done" });
  assert.equal((await closed)[0], 0);
  assert.equal(JSON.parse(stdout).last_message, "done");
  assert.ok(stderr.split("\n").filter(Boolean).every((line) => /^\[commandcodex\] \d+s phase=/.test(line)));
  const job = await f.manager.send({ cwd: f.cwd, message: "long", timeoutSeconds: 3600 });
  assert.ok(!job.await_command!.includes("--timeout"));
  await f.finish(job);
});

test("expired heartbeat and wait timeout report uncertainty accurately", async (t) => {
  const f = fixture(t);
  const hb = path.join(f.config.waitDir!, "expired.hb"); fs.writeFileSync(hb, "");
  fs.utimesSync(hb, new Date(0), new Date(0));
  const record = path.join(f.config.waitDir!, "jobs", "expired.json");
  fs.writeFileSync(record, JSON.stringify({ job_id: "expired", status: "running", heartbeat_file: "expired.hb" }));
  await assert.rejects(exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), "expired"]), (err: unknown) => {
    const e = err as { code: number; stdout: string };
    assert.equal(e.code, 2);
    assert.equal(JSON.parse(e.stdout).error, "Supervisor heartbeat expired (process may have exited or suspended)"); return true;
  });
  fs.writeFileSync(record, JSON.stringify({ job_id: "expired", status: "running", owner_pid: process.pid }));
  await assert.rejects(exec(process.execPath, [path.join(f.config.waitDir!, "wait.mjs"), "expired", "--timeout", "0.01"]), (err: unknown) => {
    const e = err as { code: number; stdout: string };
    assert.equal(e.code, 124);
    assert.match(JSON.parse(e.stdout).error, /job may still be running/); return true;
  });
});

test("bridge activity writes are throttled, phase changes are immediate, busy errors are actionable", async (t) => {
  const f = fixture(t);
  const job = await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "hold" });
  for (const conversationId of ["pair", "other"]) {
    await assert.rejects(f.manager.send({ cwd: f.cwd, conversationId, message: "duplicate" }), (err: unknown) => {
      assert.ok(String(err).includes(job.job_id)); assert.ok(String(err).includes(job.await_command!)); return true;
    });
  }
  let now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  const command = (text: string) => f.emit({ type: "item.started", item: { type: "command_execution", command: text } });
  const read = () => JSON.parse(fs.readFileSync(path.join(f.config.waitDir!, "jobs", `${job.job_id}.json`), "utf8"));
  command("git status"); assert.equal(read().phase, "executing");
  command("git diff"); assert.match(read().current_activity, /git status/);
  now += 1000; command("git diff"); assert.match(read().current_activity, /git diff/);
  command("npm test"); assert.equal(read().phase, "testing");
  clock.mock.restore();
  await f.finish(job);
});

test("failed_commands inspects recent nonzero command results with bounded output via MCP", async (t) => {
  const f = fixture(t);
  const job = await f.manager.send({ cwd: f.cwd, message: "commands" });
  for (let i = 0; i < 14; i++) f.emit({ type: "item.completed", item: { id: `${i}`, type: "command_execution", command: `cmd-${i}`, exit_code: 1, aggregated_output: "x".repeat(2000) + `tail-${i}` } });
  f.emit({ type: "item.completed", item: { type: "command_execution", command: "success", exit_code: 0 } });
  f.store.appendEventLine(job.job_id, "malformed");
  const server = createMcpServer(f.manager), client = new Client({ name: "v08", version: "0.8.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  t.after(async () => { await client.close(); await server.close(); });
  const response = await client.callTool({ name: "worker_inspect", arguments: { job_id: job.job_id, section: "failed_commands", max_chars: 40000 } });
  assert.notEqual(response.isError, true);
  const data = JSON.parse((response.content as { text: string }[])[0].text);
  assert.equal(data.count, 14); assert.equal(data.commands[0].command, "cmd-0");
  assert.equal(data.commands[13].command, "cmd-13");
  assert.equal(data.commands[13].output_tail.length, 2007); assert.ok(data.commands[13].output_tail.endsWith("tail-13"));
  assert.equal(data.content, undefined); assert.equal(data.truncated, false);
  const capped = await f.manager.inspect(job.job_id, "failed_commands", { maxChars: 20000 });
  assert.ok(JSON.stringify(capped.commands).length <= 20000); assert.equal(capped.truncated, true);
  const bounded = await f.manager.inspect(job.job_id, "failed_commands", { maxChars: 500 });
  assert.ok(JSON.stringify(bounded.commands).length <= 500); assert.equal(bounded.truncated, true);
  await f.finish(job);
});

test("recent trend samples latest five completed/failed runs and session get/history expose it", async (t) => {
  const f = fixture(t);
  const runs: JobMeta[] = [];
  for (let i = 1; i <= 7; i++) {
    const row = meta(f.cwd, `trend-${i}`, { status: i % 2 ? "completed" : "failed", created_at: new Date(i * 1000).toISOString(),
      duration_ms: i * 100, usage: { input_tokens: 100, cached_input_tokens: i * 10, output_tokens: i } });
    f.store.createRun(row, "test"); runs.unshift(row);
  }
  const running = meta(f.cwd, "live", { usage: { input_tokens: 999 }, duration_ms: 999 });
  const trend = computeRecentTrend([running, ...runs]);
  assert.deepEqual(trend, { turns_sampled: 5, avg_duration_ms: 500, last_input_tokens: 100, last_uncached_input_tokens: 30, last_output_tokens: 7, recent_cache_hit_rate: 0.5 });
  for (const action of ["get", "history"] as const) assert.deepEqual(f.manager.session({ action, conversationId: "pair" }).recent_trend, trend);
  assert.equal(computeRecentTrend([]).turns_sampled, 0);
  assert.equal(computeRecentTrend([]).recent_cache_hit_rate, null);
});

test("watch caches historical totals during a live turn, then prints turn stat/cache and optional TTY bell", async (t) => {
  const f = fixture(t);
  const old = meta(f.cwd, "old", { status: "completed", created_at: "2020-01-01T00:00:00Z", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 } });
  f.store.createRun(old, "old");
  const live = meta(f.cwd, "live", { usage: { input_tokens: 200, cached_input_tokens: 100, output_tokens: 20 } });
  f.store.createRun(live, "live");
  const output: string[] = [], written: string[] = [];
  t.mock.method(console, "log", (line: string) => { output.push(line); });
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const stdout = t.mock.method(process.stdout, "write", (value: unknown, ...rest: unknown[]) => {
    if (typeof value === "string" && (value === "\x07" || value.startsWith("\r"))) { written.push(value); return true; }
    return (origStdoutWrite as (...args: unknown[]) => boolean)(value, ...rest);
  });
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  t.after(() => { if (descriptor) Object.defineProperty(process.stdout, "isTTY", descriptor); else Reflect.deleteProperty(process.stdout, "isTTY"); });
  const original = RunStore.prototype.queryRuns;
  let scans = 0;
  t.mock.method(RunStore.prototype, "queryRuns", function (this: RunStore, ...args: Parameters<typeof original>) { scans++; return original.apply(this, args); });
  const watch = runWatch(f.config, "live", f.registry, { once: true, bell: true, pollIntervalMs: 10 });
  await delay(60);
  assert.ok(scans <= 2, `unexpected historical rescans: ${scans}`);
  assert.match(output.join("\n"), /tokens=330/);
  f.store.writeSummary("live", { ...live, status: "completed", duration_ms: 10, git_evidence: { is_git_repo: true, turn_diff_stat: "a.ts | 1 +" }, watch_command: "watch", artifacts_dir: f.dir });
  f.store.writeMeta({ ...live, status: "completed", duration_ms: 10 });
  assert.equal(await watch, 0);
  stdout.mock.restore();
  assert.equal(scans, 3); assert.match(output.join("\n"), /Turn cache: 50\.0%/); assert.match(output.join("\n"), /a\.ts \| 1 \+/);
  assert.deepEqual(written.filter((value) => value === "\x07"), ["\x07"]);
});

test("doctor reports wait directory and installed plugin versions without requiring AGY", async (t) => {
  const f = fixture(t);
  t.mock.method(os, "homedir", () => f.dir);
  const plugin = path.join(f.dir, ".gemini", "config", "plugins", "commandcodex"); fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, "plugin.json"), '{"version":"2.0.0"}'); fs.writeFileSync(path.join(plugin, "hooks.json"), "{}");
  let report: Record<string, unknown> = {};
  t.mock.method(console, "log", (line: string) => { report = JSON.parse(line); });
  assert.equal(await runDoctor(f.config, f.registry), 0);
  assert.equal(report.wait_dir, f.config.waitDir); assert.equal(report.wait_dir_writable, true);
  assert.equal(report.repo_version, "2.0.0"); assert.equal(report.plugin_version_match, true);
  assert.equal(report.plugin_installed, true); assert.equal(report.hooks_file_exists, true); assert.equal(typeof report.agy_ok, "boolean");
  fs.writeFileSync(path.join(plugin, "plugin.json"), '{"version":"old"}');
  const blocked = path.join(f.dir, "blocked"); fs.writeFileSync(blocked, "file");
  assert.equal(await runDoctor({ ...f.config, waitDir: blocked }, f.registry), 1);
  assert.equal(report.plugin_version, "old"); assert.equal(report.plugin_version_match, false); assert.equal(report.wait_dir_writable, false);
});

test("installer validates before replacing a CLI link and commandcodex install persists supported env", async (t) => {
  const f = fixture(t);
  const bin = path.join(f.dir, "bin"); fs.mkdirSync(bin);
  const local = path.join(f.dir, ".local", "bin"); fs.mkdirSync(local, { recursive: true });
  const link = path.join(local, "commandcodex"); fs.symlinkSync("/old/commandcodex", link);
  const preload = path.join(f.dir, "home.mjs"); fs.writeFileSync(preload, 'import os from "node:os"; os.homedir = () => process.env.CC_TEST_HOME;');
  const calls = path.join(f.dir, "calls.jsonl"), installed = path.join(f.dir, "installed.json");
  fs.writeFileSync(path.join(bin, "agy"), `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2), root = process.env.CC_TEST_HOME;
fs.appendFileSync(path.join(root, "calls.jsonl"), JSON.stringify({ args, link: fs.readlinkSync(path.join(root, ".local/bin/commandcodex")) }) + "\\n");
if (args[1] === "validate" && process.env.CC_VALIDATE_FAIL) process.exit(17);
if (args[1] === "install") fs.copyFileSync(path.join(args[2], "mcp_config.json"), path.join(root, "installed.json"));
`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, NODE_OPTIONS: `--import=${preload}`, CC_TEST_HOME: f.dir,
    COMMANDCODEX_PERMISSION_MODE: "workspace-write", COMMANDCODEX_EXTRA_ARGS: "[]", COMMANDCODEX_WORKSPACE_NETWORK: "true", COMMANDCODEX_WAIT_DIR: f.config.waitDir!,
    COMMANDCODEX_HOME: f.dir, COMMANDCODEX_DEFAULT_WAIT_SECONDS: "3", COMMANDCODEX_MAX_WAIT_SECONDS: "100",
    COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS: "0", COMMANDCODEX_DEFAULT_IDLE_TIMEOUT_SECONDS: "600" };
  await assert.rejects(exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs")], { env: { ...env, CC_VALIDATE_FAIL: "1" } }));
  assert.equal(fs.readlinkSync(link), "/old/commandcodex"); assert.equal(fs.existsSync(installed), false);
  fs.unlinkSync(calls);
  await exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "dist/index.js"), "install"], { env });
  const stages = fs.readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(stages.map((stage) => stage.args[1]), ["validate", "install"]);
  assert.ok(stages.every((stage) => stage.link === "/old/commandcodex"));
  assert.equal(fs.readlinkSync(link), path.resolve(import.meta.dirname, "../..", "dist/index.js"));
  const saved = JSON.parse(fs.readFileSync(installed, "utf8")).mcpServers.commandcodex.env;
  for (const name of ["COMMANDCODEX_PERMISSION_MODE", "COMMANDCODEX_EXTRA_ARGS", "COMMANDCODEX_WORKSPACE_NETWORK", "COMMANDCODEX_WAIT_DIR", "COMMANDCODEX_HOME", "COMMANDCODEX_DEFAULT_WAIT_SECONDS", "COMMANDCODEX_MAX_WAIT_SECONDS", "COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS", "COMMANDCODEX_DEFAULT_IDLE_TIMEOUT_SECONDS"]) {
    assert.equal(saved[name], env[name as keyof typeof env]);
  }
});
