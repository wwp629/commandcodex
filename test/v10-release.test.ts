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
import { runWatch } from "../src/cli/watch.js";
import { defaultWaitDir, loadConfig } from "../src/config.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { findUnexpectedChangedFiles, resolveGitRoot } from "../src/git/inspector.js";
import { JobManager } from "../src/jobs/manager.js";
import { WaitBridge } from "../src/jobs/wait-bridge.js";
import { createMcpServer } from "../src/mcp/server.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, JobMeta, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const exec = promisify(execFile);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v10-"))), cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"), COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0" });
  const store = new RunStore(config.runsDir), bindings = new BindingStore(config.bindingsFile), registry = new DriverRegistry();
  const callbacks = new Map<string, DriverCallbacks>(), requests: WorkerRunRequest[] = [];
  const driver: WorkerDriver = { name: "codex", capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ ok: true, worker: "codex" }), takeoverCommand: (id) => `codex resume ${id}`,
    start(req, cb) {
      requests.push(req); callbacks.set(req.jobId, cb);
      cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: `session-${req.jobId}` }));
      return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
    } };
  registry.register(driver);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => { await manager.shutdown(100); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, cwd, config, store, bindings, registry, manager, callbacks, requests,
    async finish(job: JobBrief) { callbacks.get(job.job_id)!.onExit({ exitCode: 0, signal: null }); return manager.wait(job.job_id, 3); } };
}

function runningMeta(cwd: string, overrides: Partial<JobMeta> = {}): JobMeta {
  const now = new Date().toISOString();
  return { job_id: "wait", cwd, worker: "codex", kind: "send", status: "running", permission_mode: "inherit",
    turn_number: 1, read_only: false, created_at: now, updated_at: now, ...overrides };
}

test("POSIX wait directory uses shared /tmp regardless of os.tmpdir", (t) => {
  if (process.platform === "win32") { assert.ok(defaultWaitDir().startsWith(os.tmpdir())); return; }
  t.mock.method(os, "tmpdir", () => "/var/folders/private-temp");
  assert.equal(defaultWaitDir(), `/tmp/commandcodex-${process.getuid?.() ?? "user"}`);
  assert.equal(loadConfig({}).waitDir, defaultWaitDir());
});

test("wait stderr is quiet for command flips, periodic after 60s, immediate for urgent phases", async (t) => {
  const f = fixture(t), bridge = new WaitBridge(f.config.waitDir);
  t.after(() => bridge.close());
  const base = runningMeta(f.cwd, { phase: "executing", current_activity: "first command" });
  bridge.writeRunning(base);
  const clockFile = path.join(f.dir, "clock");
  fs.writeFileSync(clockFile, "0");
  const preload = path.join(f.dir, "clock.mjs");
  fs.writeFileSync(preload, `import fs from "node:fs";
const now = Date.now, stat = fs.statSync;
const offset = () => Number(fs.readFileSync(process.env.CC_CLOCK, "utf8"));
Date.now = () => now() + offset();
fs.statSync = (...args) => { const result = stat(...args); if (String(args[0]).endsWith(".hb")) result.mtimeMs += offset(); return result; };
`);
  const child = spawn(process.execPath, ["--import", preload, path.join(f.config.waitDir!, "wait.mjs"), "wait"],
    { env: { ...process.env, CC_CLOCK: clockFile }, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  let stdout = "", stderr = "";
  child.stdout.on("data", (data) => { stdout += data; }); child.stderr.on("data", (data) => { stderr += data; });
  const closed = once(child, "close");
  const lines = () => stderr.trim().split("\n").filter(Boolean);
  async function until(count: number) {
    for (let i = 0; i < 100 && lines().length < count; i++) await delay(20);
    assert.equal(lines().length, count);
  }
  await delay(100);
  for (let i = 0; i < 6; i++) { bridge.writeRunning({ ...base, phase: i % 2 ? undefined : "executing", current_activity: `command-${i}` }); await delay(20); }
  assert.equal(stderr, ""); assert.equal(stdout, "");
  bridge.writeRunning({ ...base, current_activity: "x".repeat(150) });
  await delay(50);
  fs.writeFileSync(clockFile, "61000");
  bridge.writeRunning({ ...base, current_activity: "x".repeat(150) });
  await until(1);
  assert.match(lines()[0], new RegExp("phase=executing " + "x".repeat(120) + "$"));
  assert.doesNotMatch(lines()[0], /reconnects=0/);
  bridge.writeRunning({ ...base, phase: "reconnecting", current_activity: "network retry" });
  await until(2); assert.match(lines()[1], /phase=reconnecting/);
  bridge.writeRunning({ ...base, phase: "reconnecting", current_activity: "another retry" });
  await delay(100); assert.equal(lines().length, 2);
  bridge.writeRunning({ ...base, phase: "finalizing", current_activity: "saving" });
  await until(3); assert.match(lines()[2], /phase=finalizing/);
  bridge.writeTerminal({ ...base, status: "completed", duration_ms: 20, last_message: "done", watch_command: "watch", artifacts_dir: f.dir });
  assert.equal((await closed)[0], 0); assert.equal(JSON.parse(stdout).last_message, "done");
});

test("subdirectory allowed paths accept cwd and root prefixes while dot stays inside cwd", () => {
  const files = ["apps/web/src/a.ts", "apps/web/test/a.ts", "apps/api/a.ts", "README.md"];
  assert.deepEqual(findUnexpectedChangedFiles(files, ["src"], "apps/web"), files.slice(1).sort());
  assert.deepEqual(findUnexpectedChangedFiles(files, ["apps/web/src"], "apps/web"), files.slice(1).sort());
  assert.deepEqual(findUnexpectedChangedFiles(files, ["."], "apps/web"), ["README.md", "apps/api/a.ts"]);
  assert.deepEqual(findUnexpectedChangedFiles(files, ["apps/web"], "apps/web"), ["README.md", "apps/api/a.ts"]);
});

test("repo-root mutex covers root/subdirectory, separate managers, cleanup and older orphan metadata", async (t) => {
  const f = fixture(t), sub = path.join(f.cwd, "apps", "web");
  fs.mkdirSync(path.join(sub, "src"), { recursive: true });
  fs.writeFileSync(path.join(sub, "src", "a.ts"), "before\n");
  await exec("git", ["init", "-q"], { cwd: f.cwd }); await exec("git", ["add", "."], { cwd: f.cwd });
  await exec("git", ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "initial"], { cwd: f.cwd });
  assert.equal(await resolveGitRoot(sub), f.cwd);
  const rootJob = await f.manager.send({ cwd: f.cwd, message: "root" });
  await assert.rejects(f.manager.send({ cwd: sub, message: "sub" }), /active turn/);
  const other = new JobManager(f.config, f.store, f.bindings, f.registry);
  await assert.rejects(other.send({ cwd: sub, message: "other" }), /active turn/);
  await f.finish(rootJob);
  const subJob = await f.manager.send({ cwd: sub, message: "sub", allowedPaths: ["src"] });
  assert.equal(f.requests.at(-1)!.cwd, sub);
  assert.equal(f.store.getMeta(subJob.job_id)!.workspace_root, f.cwd);
  await assert.rejects(f.manager.review({ cwd: f.cwd }), /active turn/);
  const legacy = f.store.getMeta(subJob.job_id)!; delete legacy.workspace_root; f.store.writeMeta(legacy);
  const restarted = new JobManager(f.config, f.store, f.bindings, f.registry);
  await assert.rejects(restarted.send({ cwd: f.cwd, message: "old orphan" }), /active turn/);
  fs.writeFileSync(path.join(sub, "src", "a.ts"), "after\n");
  const done = await f.finish(subJob);
  assert.deepEqual(done.git_evidence?.unexpected_changed_files, []);
  assert.deepEqual(done.git_evidence?.turn_changed_files, ["apps/web/src/a.ts"]);
  const next = await other.send({ cwd: f.cwd, message: "released" });
  f.callbacks.get(next.job_id)!.onExit({ exitCode: 0, signal: null }); await other.wait(next.job_id, 3);
  await other.shutdown(100); await restarted.shutdown(100);
});

test("installer help is inert, invalid flags fail clearly and npx cache installation is refused", async (t) => {
  const f = fixture(t), preload = path.join(f.dir, "stdio.mjs");
  fs.writeFileSync(preload, `import fs from "node:fs"; import os from "node:os";
os.homedir = () => process.env.CC_TEST_HOME;
console.log = (...args) => fs.writeSync(1, args.join(" ") + "\\n");
console.error = (...args) => fs.writeSync(2, args.join(" ") + "\\n");`);
  const env = { ...process.env, CC_TEST_HOME: f.dir, NODE_OPTIONS: `--import=${preload}`, COMMANDCODEX_PERMISSION_MODE: "inherit" };
  for (const args of [[path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs"), "--help"], [path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs"), "-h"], [path.resolve(import.meta.dirname, "../..", "dist/index.js"), "install", "--help"]]) {
    assert.match((await exec(process.execPath, args, { env })).stdout, /Usage: commandcodex install/);
  }
  assert.equal(fs.existsSync(path.join(f.dir, ".local")), false);
  assert.equal(fs.existsSync(path.join(f.dir, ".gemini")), false);
  for (const [args, expected] of [[["--typo"], /Unknown/], [["--permission-mode", "invalid"], /Invalid --permission-mode/], [["--permission-mode"], /incomplete/]] as const) {
    await assert.rejects(exec(process.execPath, [path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs"), ...args], { env }), (err: unknown) => {
      assert.match((err as { stderr: string }).stderr, expected); return true;
    });
  }
  const cached = path.join(f.dir, "_npx", "cache", "node_modules", "commandcodex", "scripts"); fs.mkdirSync(cached, { recursive: true });
  const script = path.join(cached, "install-agy.mjs"); fs.copyFileSync(path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs"), script);
  await assert.rejects(exec(process.execPath, [script], { env }), (err: unknown) => {
    assert.match((err as { stderr: string }).stderr, /ephemeral npx cache.*npm i -g commandcodex/); return true;
  });
  assert.equal(JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../..", "package.json"), "utf8")).scripts.prepack, "npm run build");
});

test("MCP cancellation is compact and session binding view preserves persisted file list", async (t) => {
  const f = fixture(t), job = await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "hold" });
  const binding = f.bindings.get("pair")!; f.bindings.set({ ...binding, last_git_files: ["a", "b"] });
  const before = fs.readFileSync(f.config.bindingsFile, "utf8");
  const view = f.manager.session({ action: "get", conversationId: "pair" }).binding as Record<string, unknown>;
  assert.equal(view.last_git_files, undefined); assert.equal(view.last_git_files_count, 2);
  assert.equal(fs.readFileSync(f.config.bindingsFile, "utf8"), before);
  const server = createMcpServer(f.manager), client = new Client({ name: "v10", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await Promise.all([server.connect(st), client.connect(ct)]);
  t.after(async () => { await client.close(); await server.close(); });
  const full: JobBrief = { ...job, status: "cancelled", git_evidence: { is_git_repo: true, changed_files: ["a", "b"], diff_stat: "repo-wide" } };
  t.mock.method(f.manager, "cancel", async () => full);
  for (const detail of [undefined, "full"]) {
    const result = await client.callTool({ name: "worker_cancel", arguments: { job_id: job.job_id, detail } });
    const body = JSON.parse((result.content as { text: string }[])[0].text);
    assert.equal(body.git_evidence.diff_stat, detail === "full" ? "repo-wide" : undefined);
    assert.equal(body.git_evidence.changed_files?.length, detail === "full" ? 2 : undefined);
  }
  for (let i = 0; i < 20; i++) f.store.appendEventLine(job.job_id, JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: `failed ${i}`, exit_code: 1, aggregated_output: "tail".repeat(400) } }));
  for (const maxChars of [500, 12000]) {
    const failed = await f.manager.inspect(job.job_id, "failed_commands", { maxChars });
    assert.equal("content" in failed, false); assert.ok(JSON.stringify(failed.commands).length <= maxChars);
    assert.ok((failed.count as number) > 0 && (failed.count as number) <= 10); assert.equal(failed.truncated, true);
  }
  await f.finish(job);
});

test("watch replaces TTY status and clears it before events, HUD and footer", async (t) => {
  const f = fixture(t), meta = runningMeta(f.cwd, { phase: "executing", current_activity: "git status" });
  f.store.createRun(meta, "watch");
  const output: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  const write = t.mock.method(process.stdout, "write", (value: unknown, ...args: unknown[]) => {
    if (typeof value === "string" && value.startsWith("\r")) { output.push(value); return true; }
    return (originalWrite as (...args: unknown[]) => boolean)(value, ...args);
  });
  t.mock.method(console, "log", (line: string) => { output.push(line); });
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  t.after(() => { if (descriptor) Object.defineProperty(process.stdout, "isTTY", descriptor); else Reflect.deleteProperty(process.stdout, "isTTY"); });
  const watching = runWatch(f.config, meta.job_id, f.registry, { once: true, pollIntervalMs: 10 });
  t.after(async () => { if (fs.existsSync(f.store.runDir(meta.job_id))) f.store.writeMeta({ ...meta, status: "completed" }); await watching; });
  await delay(30);
  assert.ok(output.some((line) => line.startsWith("\r\x1b[2K[activity]")));
  f.store.appendEventLine(meta.job_id, JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "real reply" } }));
  await delay(30);
  const event = output.findIndex((line) => line.includes("real reply")); assert.ok(event > 0);
  assert.equal(output[event - 1], "\r\x1b[2K");
  f.store.writeMeta({ ...meta, phase: "finalizing" }); await delay(30);
  const hud = output.findIndex((line) => line.includes("[hud]") && line.includes("phase=finalizing"));
  assert.equal(output[hud - 1], "\r\x1b[2K");
  f.store.writeMeta({ ...meta, phase: undefined, status: "completed" });
  assert.equal(await watching, 0); write.mock.restore();
  assert.equal(output.some((line) => line.startsWith("[activity]")), false);
});

test("redirected watch repeats unchanged idle status only every 30 seconds", async (t) => {
  const f = fixture(t), meta = runningMeta(f.cwd, { current_activity: "working", last_activity_at: new Date().toISOString() });
  f.store.createRun(meta, "watch");
  const output: string[] = []; t.mock.method(console, "log", (line: string) => { output.push(line); });
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
  t.after(() => { if (descriptor) Object.defineProperty(process.stdout, "isTTY", descriptor); else Reflect.deleteProperty(process.stdout, "isTTY"); });
  let now = Date.now(); const clock = t.mock.method(Date, "now", () => now);
  const watch = runWatch(f.config, meta.job_id, f.registry, { once: true, pollIntervalMs: 10 });
  for (const seconds of [5, 10, 15, 20, 25]) { now = Date.parse(meta.last_activity_at!) + seconds * 1000; await delay(15); }
  assert.equal(output.filter((line) => line.startsWith("[activity]")).length, 1);
  now += 6000; await delay(20);
  assert.equal(output.filter((line) => line.startsWith("[activity]")).length, 2);
  f.store.writeMeta({ ...meta, status: "completed" }); await watch; clock.mock.restore();
});
