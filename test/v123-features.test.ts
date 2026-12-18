import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DEFAULT_EXECUTOR_CHARTER, loadConfig } from "../src/config.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { isIsolatedBwrapCommand, JsonlStreamParser } from "../src/drivers/jsonl-parser.js";
import { JobManager, projectBriefForMcp } from "../src/jobs/manager.js";
import { WaitBridge } from "../src/jobs/wait-bridge.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, JobMeta, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v123-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
  });
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const callbacks = new Map<string, DriverCallbacks>();
  const requests: WorkerRunRequest[] = [];
  const driver: WorkerDriver = {
    name: "codex",
    capabilities: { resume: true, readOnly: true, images: true, usageMode: "cumulative" },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(req, cb) {
      requests.push(req);
      callbacks.set(req.jobId, cb);
      cb.onSpawned?.(undefined);
      return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
    },
  };
  registry.register(driver);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => {
    await manager.shutdown(100);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, cwd, config, store, bindings, registry, manager, callbacks, requests,
    emit(job: JobBrief, event: unknown) { callbacks.get(job.job_id)!.onStdoutLine(JSON.stringify(event)); },
    status(job: JobBrief) { return manager.status(job.job_id) as JobBrief; },
    async finish(job: JobBrief, exitCode = 0) {
      callbacks.get(job.job_id)!.onExit({ exitCode, signal: null });
      return manager.wait(job.job_id, 3);
    },
  };
}

test("isIsolatedBwrapCommand detects isolated bwrap wrappers accurately across shell forms without false positives", () => {
  const positives: Array<string | string[]> = [
    "bwrap --ro-bind / / --dev-bind /dev /dev --proc /proc --tmpfs /tmp -- vite build",
    'bwrap --bind / / --dev-bind /dev /dev --ro-bind "$PWD" "$PWD" --tmpfs "$PWD/dist" -- node scripts/build-server.mjs',
    'bwrap --bind / / --remount-ro "$PWD" -- vite build',
    `/bin/bash -lc 'cd /repo && FOO=1 /usr/bin/bwrap --bind / / --tmpfs "$PWD/dist" -- npm run build'`,
    `bash -o pipefail -lc 'timeout 120 env CI=1 bwrap --bind / / --overlay-src "$PWD" --tmp-overlay "$PWD" -- vite build'`,
    `sh -c 'if true; then (bwrap --ro-bind-try / / -- npm test); fi'`,
    `bash -lc 'out=$(bwrap --ro-bind / / -- vite build)'`,
    `bash -lc 'out="$(bwrap --bind / / --tmpfs /tmp -- true)"'`,
    "env --unset FOO bwrap --tmpfs /tmp -- true",
    "timeout --kill-after 1s 2s bwrap --ro-bind / / -- true",
    "gtimeout 120 bwrap --ro-bind / / -- true",
    "/usr/bin/perl -e 'alarm 120; exec @ARGV' bwrap --ro-bind / / -- true",
    "exec -ca custom bwrap --ro-bind / / -- true",
    "bash -c -- 'bwrap --tmpfs /tmp -- true'",
    'bwrap --bind / / --setenv SEP -- --ro-bind / / -- true',
    "cat <<EOF\n$(bwrap --tmpfs /tmp -- true)\nEOF",
    ["/bin/bash", "-lc", 'bwrap --ro-bind / / --tmpfs /tmp -- vite build'],
  ];
  for (const cmd of positives) {
    assert.equal(isIsolatedBwrapCommand(cmd), true, `Expected positive match for: ${JSON.stringify(cmd)}`);
  }

  const negatives: Array<string | string[]> = [
    'rg "bwrap --ro-bind" src/',
    `/bin/bash -lc 'rg "foo; bwrap --ro-bind / /" src/'`,
    `/bin/bash -lc 'git log --grep="bwrap --ro-bind"'`,
    `echo "a && bwrap --ro-bind / / --tmpfs /tmp"`,
    `node -e 'console.log("bwrap --tmpfs /tmp")'`,
    "bwrap --version",
    "bwrap --version --ro-bind / /",
    "bwrap --ro-bind / / --help",
    "bwrap --bind / / -- echo --ro-bind",
    "bwrap --bind / / printf %s --tmpfs",
    "bwrap --bind / / --setenv MODE --tmpfs -- true",
    "command -v bwrap --tmpfs /tmp",
    "bash -nc 'bwrap --tmpfs /tmp -- true'",
    "bash -o noexec -c 'bwrap --tmpfs /tmp -- true'",
    "true # ; bwrap --tmpfs /tmp -- true",
    "cat <<'EOF'\nbwrap --ro-bind / / --tmpfs /tmp -- vite build\nEOF",
    "cat <<EOF\nbwrap --ro-bind / / --tmpfs /tmp -- vite build\nEOF",
    "which bwrap",
    "node scripts/build-server.mjs && vite build",
    ["/bin/bash", "-lc", 'rg "bwrap --ro-bind" src/'],
  ];
  for (const cmd of negatives) {
    assert.equal(isIsolatedBwrapCommand(cmd), false, `Unexpected match for: ${JSON.stringify(cmd)}`);
  }
});

test("JsonlStreamParser flags bwrap across >30 commands, started->completed item IDs, and compound exit 127", () => {
  const parser = new JsonlStreamParser();
  parser.parseLine(JSON.stringify({
    type: "item.completed",
    item: { id: "r1", type: "reasoning", text: "Do not use bwrap --ro-bind / /" },
  }));
  parser.parseLine(JSON.stringify({
    type: "item.completed",
    item: { id: "m1", type: "agent_message", text: "Avoided bwrap --ro-bind / /" },
  }));
  parser.parseLine(JSON.stringify({
    type: "item.completed",
    item: { id: "c0", type: "command_execution", command: "bwrap --ro-bind / / -- vite build", exit_code: 127 },
  }));
  parser.parseLine(JSON.stringify({
    type: "item.completed",
    item: { id: "c0b", type: "command_execution", command: "bwrap --ro-bind / / -- true; echo hi", aggregated_output: "bash: bwrap: command not found", exit_code: 127 },
  }));
  parser.parseLine(JSON.stringify({
    type: "item.completed",
    item: { id: "c1", type: "command_execution", aggregated_output: "bwrap --ro-bind / /", exit_code: 0 },
  }));
  assert.equal(parser.getSnapshot().isolatedBwrapDetected, false);

  // item.started provides command, item.completed omits command and shares only item.id.
  const idParser = new JsonlStreamParser();
  idParser.parseLine(JSON.stringify({
    type: "item.started",
    item: { id: "split-1", type: "command_execution", command: "bwrap --ro-bind / / --tmpfs /tmp -- vite build" },
  }));
  assert.equal(idParser.getSnapshot().isolatedBwrapDetected, true);
  idParser.parseLine(JSON.stringify({
    type: "item.completed",
    item: { id: "split-1", type: "command_execution", exit_code: 0 },
  }));
  assert.equal(idParser.getSnapshot().isolatedBwrapDetected, true);

  // Compound command exiting 127 after bwrap ran still flags isolation.
  const compoundParser = new JsonlStreamParser();
  compoundParser.parseLine(JSON.stringify({
    type: "item.completed",
    item: { id: "comp-1", type: "command_execution", command: "bwrap --bind / / --tmpfs /tmp -- true; exit 127", exit_code: 127 },
  }));
  assert.equal(compoundParser.getSnapshot().isolatedBwrapDetected, true);

  parser.parseLine(JSON.stringify({
    type: "item.completed",
    item: {
      id: "c2",
      type: "command_execution",
      command: `/bin/bash -lc 'bwrap --bind / / --ro-bind "$PWD" "$PWD" --tmpfs "$PWD/dist" -- vite build'`,
      exit_code: 0,
    },
  }));
  for (let i = 0; i < 40; i++) {
    parser.parseLine(JSON.stringify({
      type: "item.completed",
      item: { id: `n-${i}`, type: "command_execution", command: `echo step-${i}`, exit_code: 0 },
    }));
  }
  const snap = parser.getSnapshot();
  assert.equal(snap.commandsRun.length, 30);
  assert.equal(snap.isolatedBwrapDetected, true);
});

test("JobManager persists isolated_bwrap_run_detected in meta across >512KB logs, empty allowed_paths, and recovery hints", async (t) => {
  const f = fixture(t);

  // Explicit empty allowed_paths emits no-edits scope guardrail + bwrap prohibition.
  const clean = await f.manager.send({
    cwd: f.cwd,
    conversationId: "bwrap-pair",
    message: "build only",
    allowedPaths: [],
  });
  assert.ok(f.requests[0].prompt.includes(DEFAULT_EXECUTOR_CHARTER));
  assert.match(f.requests[0].prompt, /\[Scope guardrail: No manual file edits are allowed/);
  assert.match(f.requests[0].prompt, /never wrap them in read-only bwrap overlays/i);
  f.emit(clean, { type: "thread.started", thread_id: "sess-bwrap" });
  f.emit(clean, { type: "item.completed", item: { id: "c1", type: "command_execution", command: "npm run build", exit_code: 0 } });
  const cleanDone = await f.finish(clean);
  assert.equal(cleanDone.warnings, undefined);
  assert.equal(projectBriefForMcp(cleanDone, "compact").warnings, undefined);

  // Resumed turn receives [Scope guardrail], persists warning in meta.json, and survives >600KB events.jsonl.
  const isolated = await f.manager.send({
    cwd: f.cwd,
    conversationId: "bwrap-pair",
    message: "rebuild frontend",
    allowedPaths: ["web/src"],
  });
  assert.equal(f.requests[1].resume, true);
  assert.match(f.requests[1].prompt, /\[Scope guardrail: Only modify files within allowed_paths: web\/src\./);
  assert.match(f.requests[1].prompt, /never wrap them in read-only bwrap overlays/i);

  f.emit(isolated, {
    type: "item.completed",
    item: {
      id: "b1",
      type: "command_execution",
      command: `/bin/bash -lc 'bwrap --ro-bind / / --dev-bind /dev /dev --proc /proc --tmpfs "$PWD/dist" -- vite build'`,
      exit_code: 0,
    },
  });
  // Emit >600KB of subsequent events so b1 falls out of the 512KB detached tail replay window.
  const filler = "x".repeat(64 * 1024);
  for (let i = 0; i < 10; i++) {
    f.emit(isolated, { type: "item.completed", item: { id: `pad-${i}`, type: "agent_message", text: filler } });
  }
  const runningBrief = f.status(isolated);
  assert.deepEqual(runningBrief.warnings, ["isolated_bwrap_run_detected"]);
  assert.match(runningBrief.hint ?? "", /isolated bwrap execution/i);
  assert.deepEqual(f.store.getMeta(isolated.job_id)?.warnings, ["isolated_bwrap_run_detected"]);

  // Peer supervisor reading meta.json (simulating detached status) retains warning + hint despite >512KB tail.
  const peer = new JobManager(f.config, f.store, new BindingStore(f.config.bindingsFile), f.registry);
  t.after(() => peer.shutdown(100));
  const peerRunning = peer.status(isolated.job_id) as JobBrief;
  assert.deepEqual(peerRunning.warnings, ["isolated_bwrap_run_detected"]);
  assert.match(peerRunning.hint ?? "", /isolated bwrap execution/i);

  const done = await f.finish(isolated);
  assert.deepEqual(done.warnings, ["isolated_bwrap_run_detected"]);
  assert.match(done.hint ?? "", /isolated bwrap execution/i);
  const compact = projectBriefForMcp(done, "compact");
  assert.deepEqual(compact.warnings, ["isolated_bwrap_run_detected"]);
  assert.match(compact.hint ?? "", /real workspace/i);

  // Terminal brief without summary.json still surfaces meta.warnings and hint.
  fs.rmSync(f.store.artifactPath(isolated.job_id, "summary.json"), { force: true });
  const withoutSummary = peer.status(isolated.job_id) as JobBrief;
  assert.deepEqual(withoutSummary.warnings, ["isolated_bwrap_run_detected"]);
  assert.match(withoutSummary.hint ?? "", /isolated bwrap execution/i);

  // Crash recovery (even if meta.warnings was absent as in an older run) recovers warning + hint from events.jsonl.
  const meta = f.store.getMeta(isolated.job_id)!;
  f.store.writeMeta({ ...meta, warnings: undefined, status: "running", owner_pid: undefined, pid: undefined, pgid: undefined });
  fs.rmSync(f.store.artifactPath(isolated.job_id, "summary.json"), { force: true });
  const recovered = new JobManager(f.config, f.store, new BindingStore(f.config.bindingsFile), f.registry);
  t.after(() => recovered.shutdown(100));
  const crashed = recovered.status(isolated.job_id) as JobBrief;
  assert.equal(crashed.status, "failed");
  assert.deepEqual(crashed.warnings, ["isolated_bwrap_run_detected"]);
  assert.match(crashed.hint ?? "", /isolated bwrap execution/i);
});

test("wait.mjs heartbeats show exact idle seconds, reject non-string timestamps, and never leak reasoning", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const bridge = new WaitBridge(f.config.waitDir);
  t.after(() => bridge.close());

  const baseMs = 1_760_000_000_000;
  const running: JobMeta = {
    job_id: "hb-idle",
    cwd: f.cwd,
    worker: "codex",
    kind: "send",
    status: "running",
    permission_mode: "inherit",
    turn_number: 1,
    read_only: false,
    created_at: new Date(baseMs).toISOString(),
    updated_at: new Date(baseMs).toISOString(),
    last_activity_at: new Date(baseMs).toISOString(),
    phase: "reconnecting",
    current_activity: "reconnecting",
  };
  bridge.writeRunning(running);
  const recordFile = path.join(f.config.waitDir!, "jobs", `${running.job_id}.json`);
  let record: Record<string, unknown> = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  const publish = (patch: Record<string, unknown>) => {
    record = { ...record, ...patch };
    const tmp = `${recordFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record));
    fs.renameSync(tmp, recordFile);
  };

  const clockFile = path.join(f.dir, "clock");
  const preload = path.join(f.dir, "clock.mjs");
  fs.writeFileSync(clockFile, "0");
  fs.writeFileSync(preload, `import fs from "node:fs";
const stat = fs.statSync;
const base = ${baseMs};
const offset = () => Number(fs.readFileSync(process.env.CC_CLOCK, "utf8"));
Date.now = () => base + offset();
fs.statSync = (...args) => { const result = stat(...args); if (String(args[0]).endsWith(".hb")) result.mtimeMs = base + offset(); return result; };
`);

  const child = spawn(process.execPath, ["--import", preload, path.join(f.config.waitDir!, "wait.mjs"), running.job_id], {
    env: { ...process.env, CC_CLOCK: clockFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const closed = once(child, "close");
  const lines = () => stderr.trim().split("\n").filter(Boolean);
  const until = async (count: number) => {
    for (let i = 0; i < 100 && lines().length < count; i++) await delay(20);
    assert.equal(lines().length, count, stderr);
  };
  const advance = async (ms: number, count: number) => {
    fs.writeFileSync(clockFile, String(ms));
    publish({});
    await until(count);
  };

  await until(1);
  assert.equal(lines()[0], "[commandcodex] 0s phase=reconnecting reconnecting");

  publish({ phase: "thinking", current_activity: "thinking" });
  await advance(61_000, 2);
  assert.equal(lines()[1], "[commandcodex] 61s phase=thinking thinking");

  // Active thinking: last_activity_at refreshed 4s before heartbeat -> exact idle 4s.
  publish({ last_activity_at: new Date(baseMs + 118_000).toISOString() });
  await advance(122_000, 3);
  assert.equal(lines()[2], "[hb] 122s thinking (idle 4s)");

  // Silent thinking: no refresh for 182s -> exact idle 182s, no stall warning before 600s.
  await advance(300_000, 4);
  assert.equal(lines()[3], "[hb] 300s thinking (idle 182s)");

  // Non-string last_activity_at (number 0 or string[]) must NOT coerce via Date.parse.
  publish({ last_activity_at: 0 });
  await advance(361_000, 5);
  assert.equal(lines()[4], "[hb] 361s thinking");

  publish({ last_activity_at: [new Date(baseMs + 420_000).toISOString()] });
  await advance(422_000, 6);
  assert.equal(lines()[5], "[hb] 422s thinking");

  bridge.writeTerminal({
    ...running,
    status: "completed",
    duration_ms: 422_000,
    watch_command: "watch",
    artifacts_dir: f.dir,
    last_message: "ok",
  });
  assert.equal((await closed)[0], 0);
});
