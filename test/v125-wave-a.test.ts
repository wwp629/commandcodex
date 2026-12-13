import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runGc } from "../src/cli/watch.js";
import { loadConfig } from "../src/config.js";
import { shellQuote } from "../src/drivers/shell-quote.js";
import { WaitBridge, isJobHeartbeatAlive, readTerminalWaitBrief } from "../src/jobs/wait-bridge.js";
import { BindingStore } from "../src/store/binding-store.js";
import { acquireFileLock, readProcessIdentity } from "../src/store/file-lock.js";
import { RunStore } from "../src/store/run-store.js";
import type { JobBrief, JobMeta, SessionBinding } from "../src/types.js";

const deadPid = 2147483647;
const stamp = "2026-01-01T00:00:00.000Z";

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-wave-a-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const waitDir = path.join(dir, "wait ' dir");
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_WAIT_DIR: waitDir });
  const store = new RunStore(config.runsDir);
  const meta = (id: string, overrides: Partial<JobMeta> = {}): JobMeta => ({
    job_id: id, cwd: dir, worker: "codex", kind: "send", status: "completed", turn_number: 1,
    conversation_id: "pair", session_id: "session", permission_mode: "inherit", read_only: false,
    created_at: stamp, updated_at: stamp, ...overrides,
  });
  return { dir, waitDir, config, store, meta };
}

function writeJson(file: string, payload: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(payload));
}

test("GC skips unidentified directories and rechecks terminal metadata before deletion", (t) => {
  const { config, store, meta } = fixture(t);
  store.createRun(meta("eligible"), "");
  store.createRun(meta("restarted"), "");
  store.createRun(meta("active", { status: "running" }), "");
  const artifact = (id: string) => store.artifactPath(id, "meta.json");
  fs.mkdirSync(store.runDir("source"));
  fs.mkdirSync(artifact("unreadable"), { recursive: true });
  writeJson(artifact("mismatch"), meta("other"));
  writeJson(artifact("no-status"), { job_id: "no-status", created_at: stamp });
  writeJson(artifact("bad-status"), { job_id: "bad-status", status: "draft", created_at: stamp });
  writeJson(artifact("no-date"), { job_id: "no-date", status: "completed" });
  writeJson(artifact("broken"), null);
  fs.writeFileSync(artifact("broken"), "{");
  const directories = () => fs.readdirSync(config.runsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const before = directories();
  const output: string[] = [];
  t.mock.method(console, "log", (line: string) => output.push(line));
  assert.equal(runGc(config, { keep: 0, dryRun: true }), 0);
  assert.match(output.pop()!, /Would remove 2 old run/);
  assert.deepEqual(directories(), before);
  const read = RunStore.prototype.getMeta;
  let reads = 0;
  t.mock.method(RunStore.prototype, "getMeta", function (this: RunStore, id: string) {
    if (id === "restarted" && ++reads === 2) this.writeMeta(meta(id, { status: "running" }));
    return read.call(this, id);
  });
  assert.equal(runGc(config, { keep: 0 }), 0);
  assert.match(output.pop()!, /Removed 1 old run/);
  assert.deepEqual(directories(), before.filter((id) => id !== "eligible"));
});

test("reclaim guards distinguish live, dead and incomplete owners regardless of the lock's age", (t) => {
  const { dir } = fixture(t);
  const file = path.join(dir, "turn.lock"), guard = file + ".reclaim";
  const old = new Date(Date.now() - 6000);
  writeJson(file, { pid: deadPid, token: "stale" });
  const live = { pid: process.pid, pid_identity: readProcessIdentity(process.pid), token: "live-guard" };
  writeJson(guard, live);
  fs.utimesSync(guard, old, old);
  assert.throws(() => acquireFileLock(file, 0), /Resource is busy/);
  assert.equal(JSON.parse(fs.readFileSync(guard, "utf8")).token, live.token);
  writeJson(guard, { pid: deadPid, token: "dead-guard" });
  acquireFileLock(file, 0).release();
  for (const incomplete of ["{", "{}"]) {
    writeJson(file, { pid: deadPid, token: "stale" });
    fs.writeFileSync(guard, incomplete);
    assert.throws(() => acquireFileLock(file, 0), /Resource is busy/);
    fs.utimesSync(guard, old, old);
    acquireFileLock(file, 0).release();
    assert.equal(fs.existsSync(guard), false);
  }
});

test("binding mutations preserve healthy rows and back up the damaged map once", (t) => {
  const { dir, config } = fixture(t);
  const bindings = new BindingStore(config.bindingsFile);
  const row = (id: string): SessionBinding => ({ conversation_id: id, session_id: "s-" + id, worker: "codex", cwd: dir,
    turn_count: 1, last_job_id: "last", created_at: stamp, updated_at: stamp });
  const healthy = Array.from({ length: 14 }, (_, i) => row("pair-" + i));
  const original = Object.fromEntries(healthy.map((b) => [b.conversation_id, b]));
  writeJson(bindings.filePath, { ...original, wrong: row("mismatched") });
  const before = fs.readFileSync(bindings.filePath, "utf8");
  const stderr = t.mock.method(console, "error", () => {});
  assert.deepEqual(bindings.list(), healthy);
  assert.deepEqual(fs.readdirSync(dir), ["bindings.json"]);
  bindings.set(row("new"));
  bindings.update("new", (b) => ({ ...b, turn_count: 2 }));
  assert.deepEqual(bindings.list().slice(0, 14), healthy);
  assert.equal(bindings.get("new")!.turn_count, 2);
  const backups = fs.readdirSync(dir).filter((name) => name.startsWith("bindings.json.corrupt-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), before);
  assert.equal(stderr.mock.callCount(), 2);
});

test("binding reads can fail without allowing set, update or delete to replace the file", (t) => {
  const { config, dir } = fixture(t);
  const bindings = new BindingStore(config.bindingsFile);
  const b: SessionBinding = { conversation_id: "pair", session_id: "session", worker: "codex", cwd: dir,
    turn_count: 1, last_job_id: "last", created_at: stamp, updated_at: stamp };
  bindings.set(b);
  const read = fs.readFileSync;
  const before = read(bindings.filePath, "utf8");
  const failure = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (args[0] === bindings.filePath) throw Object.assign(new Error("read error"), { code: "EIO" });
    return read(...args);
  });
  t.mock.method(console, "error", () => {});
  assert.deepEqual(bindings.list(), []);
  assert.equal(bindings.get("pair"), undefined);
  for (const mutate of [() => bindings.set(b), () => bindings.update("pair", () => b), () => bindings.delete("pair")]) {
    assert.throws(mutate, { code: "EIO" });
  }
  failure.mock.restore();
  assert.equal(read(bindings.filePath, "utf8"), before);
  assert.deepEqual(fs.readdirSync(dir), ["bindings.json"]);
});

test("a missing timeline counter resumes after the highest persisted sequence", (t) => {
  const { store, meta } = fixture(t);
  const first = meta("first"), second = meta("second");
  store.createRun(first, "");
  assert.equal(first.timeline_sequence, 1);
  store.writeMeta({ ...first, timeline_sequence: 19 });
  fs.unlinkSync(path.join(store.runsDir, ".sequence"));
  new RunStore(store.runsDir).createRun(second, "");
  assert.equal(second.timeline_sequence, 20);
  assert.equal(fs.readFileSync(path.join(store.runsDir, ".sequence"), "utf8"), "20");
});

test("wait setup failure leaves the directory, jobs and heartbeat alone", (t) => {
  const { dir, waitDir, meta } = fixture(t);
  const stderr = t.mock.method(console, "error", () => {});
  const blocked = path.join(dir, "file");
  fs.writeFileSync(blocked, "keep");
  assert.equal(new WaitBridge(blocked).awaitCommand("test"), undefined);
  fs.mkdirSync(waitDir, { mode: 0o755 });
  const heartbeat = path.join(waitDir, `supervisor-${process.pid}.hb`);
  fs.writeFileSync(heartbeat, "keep");
  if (process.getuid) {
    const uid = process.getuid();
    t.mock.method(process as { getuid(): number }, "getuid", () => uid + 1);
  }
  const chmod = t.mock.method(fs, "chmodSync");
  const bridge = new WaitBridge(waitDir);
  assert.equal(bridge.awaitCommand("test"), undefined);
  bridge.writeRunning(meta("test", { status: "running" }));
  bridge.writeDetachedRunning(meta("test"), deadPid);
  bridge.close();
  assert.equal(chmod.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(waitDir), [path.basename(heartbeat)]);
  assert.equal(fs.readFileSync(heartbeat, "utf8"), "keep");
  assert.equal(stderr.mock.callCount(), 2);
});

test("wait cleanup removes only old matching terminal records and supervisor heartbeats", (t) => {
  const { waitDir, meta } = fixture(t);
  const bridge = new WaitBridge(waitDir);
  t.after(() => bridge.close());
  const jobs = path.join(waitDir, "jobs");
  const old = new Date(Date.now() - 2 * 86400_000);
  for (const [id, record] of Object.entries({
    expired: { job_id: "expired", status: "failed" }, active: { job_id: "active", status: "running" },
    other: { job_id: "different", status: "completed" }, unrelated: { status: "completed" }, missingStatus: { job_id: "missingStatus" },
  })) {
    const file = path.join(jobs, id + ".json");
    writeJson(file, record);
    fs.utimesSync(file, old, old);
  }
  const stale = `supervisor-${deadPid}.hb`, own = `supervisor-${process.pid}.hb`;
  for (const name of [stale, own, "other-service.hb", "supervisor-old.hb"]) {
    const file = path.join(waitDir, name);
    fs.writeFileSync(file, "");
    fs.utimesSync(file, old, old);
  }
  const future = Date.now() + 7200_000;
  t.mock.method(Date, "now", () => future);
  bridge.writeRunning(meta("new", { status: "running" }));
  assert.deepEqual(fs.readdirSync(jobs).sort(), ["active.json", "missingStatus.json", "new.json", "other.json", "unrelated.json"]);
  assert.equal(fs.existsSync(path.join(waitDir, stale)), false);
  for (const name of [own, "other-service.hb", "supervisor-old.hb"]) assert.ok(fs.existsSync(path.join(waitDir, name)));
});

test("a shared wait root or a failed wait-script installation never advertises a command", (t) => {
  const { dir, waitDir } = fixture(t);
  t.mock.method(console, "error", () => {});
  fs.mkdirSync(waitDir);
  fs.chmodSync(waitDir, 0o1777);
  const shared = new WaitBridge(waitDir);
  assert.equal(shared.awaitCommand("job"), undefined);
  assert.equal(fs.statSync(waitDir).mode & 0o7777, 0o1777);
  assert.deepEqual(fs.readdirSync(waitDir), []);
  const blocked = path.join(dir, "blocked");
  fs.mkdirSync(path.join(blocked, "wait.mjs"), { recursive: true });
  const failed = new WaitBridge(blocked);
  assert.ok(fs.statSync(path.join(blocked, "jobs")).isDirectory());
  assert.equal(failed.awaitCommand("job"), undefined);
});

test("bridge readers check record identity, heartbeat filename, TTL and terminal brief format", (t) => {
  const { waitDir, meta } = fixture(t);
  const id = "reader", record = path.join(waitDir, "jobs", id + ".json");
  const heartbeat = "supervisor-12345.hb";
  const running = { job_id: id, status: "running", heartbeat_file: heartbeat, heartbeat_ttl_ms: 500 };
  const alive = () => isJobHeartbeatAlive(waitDir, id);
  assert.equal(readTerminalWaitBrief(waitDir, id), undefined);
  assert.equal(alive(), false);
  writeJson(record, running);
  assert.equal(alive(), false);
  fs.writeFileSync(path.join(waitDir, heartbeat), "");
  const time = fs.statSync(path.join(waitDir, heartbeat)).mtimeMs;
  let now = time + 500;
  t.mock.method(Date, "now", () => now);
  assert.ok(alive());
  now++;
  assert.equal(alive(), false);
  writeJson(record, { ...running, heartbeat_ttl_ms: 0 });
  assert.ok(alive());
  assert.equal(readTerminalWaitBrief(waitDir, id), undefined);
  for (const name of ["unrelated.hb", "../supervisor-12345.hb"]) {
    fs.writeFileSync(path.join(waitDir, name), "");
    writeJson(record, { ...running, heartbeat_file: name });
    assert.equal(alive(), false);
  }
  writeJson(record, { ...running, job_id: "wrong", heartbeat_ttl_ms: 60000 });
  assert.equal(alive(), false);
  const brief: JobBrief = { ...meta(id), duration_ms: 17, exit_code: 0, artifacts_dir: waitDir, watch_command: "watch" };
  writeJson(record, { job_id: "wrong", status: "completed", brief });
  assert.equal(readTerminalWaitBrief(waitDir, id), undefined);
  for (const terminal of [{ job_id: id, status: "completed", brief }, brief]) {
    writeJson(record, terminal);
    assert.deepEqual(readTerminalWaitBrief(waitDir, id), brief);
    assert.equal(alive(), false);
  }
  const bridge = new WaitBridge(waitDir);
  const command = bridge.awaitCommand(id);
  assert.ok(command);
  const child = spawnSync("/bin/sh", ["-c", command], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 3000 });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), brief);
  fs.writeFileSync(record, "{broken");
  assert.equal(readTerminalWaitBrief(waitDir, id), undefined);
  assert.equal(alive(), false);
});

test("watch and takeover use terminal bridge evidence, dead PIDs and cross-namespace heartbeats", (t) => {
  const { dir, config, waitDir, store, meta } = fixture(t);
  const id = "stale";
  const job = meta(id, { status: "running", owner_pid: deadPid, pid: deadPid });
  store.createRun(job, "test");
  const record = path.join(waitDir, "jobs", id + ".json");
  const cli = (...args: string[]) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../..", "dist/index.js"), ...args], {
    encoding: "utf8", timeout: 5000, env: { ...process.env, COMMANDCODEX_HOME: dir, COMMANDCODEX_RUNS_DIR: config.runsDir,
      COMMANDCODEX_BINDINGS_FILE: config.bindingsFile, COMMANDCODEX_WAIT_DIR: waitDir, COMMANDCODEX_CODEX_BIN: "codex" },
  });
  const watch = () => {
    const result = cli("watch", id, "--once");
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout;
  };
  assert.match(watch(), /\[failed\] job=stale/);
  assert.equal(cli("takeover", id).status, 0);
  const heartbeat = `supervisor-${deadPid}.hb`;
  writeJson(record, { job_id: id, status: "running", heartbeat_file: heartbeat });
  fs.writeFileSync(path.join(waitDir, heartbeat), "");
  assert.equal(cli("takeover", id).status, 1);
  store.writeMeta({ ...job, owner_pid: process.pid });
  const brief = { job_id: id, status: "timed_out", duration_ms: 4321, exit_code: 23 };
  writeJson(record, { job_id: id, status: brief.status, brief });
  assert.match(watch(), /\[timed_out\] job=stale duration=4321ms exit=23/);
  assert.equal(cli("takeover", id).status, 0);
  assert.equal(store.getMeta(id)!.status, "running");
});

test("the installer stages runnable hooks for a minimal PATH and preserves an existing regular executable", (t) => {
  const { dir } = fixture(t);
  const bin = path.join(dir, "bin"), installed = path.join(dir, "installed");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "agy"), '#!/bin/sh\nif [ "$2" = install ]; then cp -R "$3" "$CC_WAVE_A_STAGED"; fi\n', { mode: 0o755 });
  const node = path.join(bin, "node ' stable");
  fs.symlinkSync(process.execPath, node);
  const preload = "import os from 'node:os'; os.homedir = () => process.env.CC_WAVE_A_HOME;" +
    "Object.defineProperty(process, 'execPath', {value: process.env.CC_WAVE_A_NODE});";
  const env = { ...process.env, CC_WAVE_A_HOME: dir, CC_WAVE_A_NODE: node, CC_WAVE_A_STAGED: installed,
    NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(preload), PATH: bin + path.delimiter + process.env.PATH };
  const install = () => spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs")], { env, encoding: "utf8", timeout: 5000 });
  const result = install();
  assert.equal(result.status, 0, result.stderr);
  const hooks = JSON.parse(fs.readFileSync(path.join(installed, "hooks.json"), "utf8"))["commandcodex-conversation-bind"];
  const pre = hooks.PreToolUse[0].hooks[0].command, start = hooks.SessionStart[0].command;
  for (const [command, script] of [[pre, "inject-conversation.mjs"], [start, "session-start.mjs"]]) {
    assert.equal(command, shellQuote(node) + " ./hooks/" + script);
    const hook = spawnSync("/bin/sh", ["-c", command], { cwd: installed, input: JSON.stringify({
      conversationId: "pair", toolCall: { name: "worker_status", args: {} },
    }), env: { PATH: "/usr/bin:/bin", COMMANDCODEX_HOME: dir }, encoding: "utf8", timeout: 3000 });
    assert.equal(hook.status, 0, hook.stderr);
    assert.deepEqual(JSON.parse(hook.stdout), command === pre ? { decision: "allow", overwrite: { conversation_id: "pair" } } : {});
  }
  const link = path.join(dir, ".local", "bin", "commandcodex");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  fs.unlinkSync(link);
  fs.writeFileSync(link, "existing executable", { mode: 0o755 });
  const conflict = install();
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Refusing to overwrite.*non-symlink/);
  assert.equal(fs.readFileSync(link, "utf8"), "existing executable");
});

test("SessionStart restores the newest running job before binding creation or pointer updates", (t) => {
  const { dir, config, waitDir, store, meta } = fixture(t);
  const bridge = new WaitBridge(waitDir);
  t.after(() => bridge.close());
  for (const [id, created_at, timeline_sequence] of [
    ["newest-z", "2026-02-01T00:00:00Z", 4], ["newest-a", "2026-02-01T00:00:00Z", 5], ["older", stamp, 99],
  ] as const) {
    store.writeMeta(meta(id, { created_at, timeline_sequence, status: "running", session_id: undefined }));
  }
  store.writeMeta(meta("elsewhere", { conversation_id: "other", created_at: "2026-03-01T00:00:00Z", status: "running" }));
  const id = "newest-a";
  const notice = () => {
    const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../..", "plugin/hooks/session-start.mjs")], { encoding: "utf8", timeout: 3000,
      input: JSON.stringify({ conversationId: "pair" }), env: { ...process.env, COMMANDCODEX_HOME: dir,
        COMMANDCODEX_BINDINGS_FILE: config.bindingsFile, COMMANDCODEX_RUNS_DIR: config.runsDir, COMMANDCODEX_WAIT_DIR: waitDir } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).injectSteps[0].systemMessage.systemMessage as string;
  };
  assert.match(notice(), /worker_wait\(job_id="newest-a"\)/);
  assert.equal(fs.existsSync(config.bindingsFile), false);
  bridge.writeRunning(store.getMeta(id)!);
  const command = bridge.awaitCommand(id);
  assert.ok(command?.startsWith(shellQuote(process.execPath) + " "));
  assert.ok(notice().includes("Resume waiting with await_command: " + command));
  writeJson(config.bindingsFile, { pair: { conversation_id: "pair", session_id: "s", cwd: dir, latest_job_id: "finished" } });
  store.writeMeta(meta("finished"));
  const restored = notice();
  assert.ok(restored.includes("last job: " + id + " (send, running)"));
  assert.ok(restored.includes("Resume waiting with await_command: " + command));
});
