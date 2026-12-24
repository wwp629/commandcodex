import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_EXECUTOR_CHARTER, loadConfig, loadGenericWorkerConfigs } from "../src/config.js";
import { CodexExecDriver } from "../src/drivers/codex.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { createDriverRegistry } from "../src/drivers/registry.js";
import { JobManager } from "../src/jobs/manager.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";

test("loadConfig supplies bounded log limits and worker configuration sources", () => {
  const defaults = loadConfig({});
  assert.equal(defaults.maxLogBytes, 50 * 1024 * 1024);
  assert.equal(defaults.workersFile, path.join(os.homedir(), ".commandcodex", "workers.json"));
  assert.equal(defaults.workersJson, undefined);
  assert.equal(loadConfig({ COMMANDCODEX_MAX_LOG_BYTES: "1" }).maxLogBytes, 4096);
  assert.equal(loadConfig({ COMMANDCODEX_MAX_LOG_BYTES: "9999999999" }).maxLogBytes, 500 * 1024 * 1024);
  assert.equal(loadConfig({ COMMANDCODEX_MAX_LOG_BYTES: "invalid" }).maxLogBytes, defaults.maxLogBytes);
  const custom = loadConfig({
    COMMANDCODEX_MAX_LOG_BYTES: "8192",
    COMMANDCODEX_WORKERS_FILE: "~/custom/workers.json",
    COMMANDCODEX_WORKERS_JSON: "[]",
  });
  assert.equal(custom.maxLogBytes, 8192);
  assert.equal(custom.workersFile, path.join(os.homedir(), "custom", "workers.json"));
  assert.equal(custom.workersJson, "[]");
});

test("loadGenericWorkerConfigs combines validated file and inline workers", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-config-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workersFile = path.join(dir, "workers.json");
  const fileWorker = { name: "file-worker", command: "file-bin", args: ["--base"] };
  const inlineWorker = {
    name: "inline-worker", command: "inline-bin", readOnlyArgs: ["--read-only"],
    resumeArgs: ["resume", "{{session_id}}"], versionArgs: [], takeoverTemplate: "attach {{session_id}}",
  };
  fs.writeFileSync(workersFile, JSON.stringify([fileWorker]));
  assert.deepEqual(loadGenericWorkerConfigs({
    ...loadConfig({}), workersFile, workersJson: JSON.stringify([inlineWorker]),
  }), [fileWorker, inlineWorker]);
});

test("missing worker files are silent and do not prevent inline configuration", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-config-missing-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = { ...loadConfig({}), workersFile: path.join(dir, "missing.json") };
  const stdout = t.mock.method(process.stdout, "write", () => true);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  try {
    assert.deepEqual(loadGenericWorkerConfigs(config), []);
    assert.deepEqual(loadGenericWorkerConfigs({
      ...config, workersJson: '[{"name":"inline","command":"worker"}]',
    }), [{ name: "inline", command: "worker" }]);
  } finally {
    stdout.mock.restore();
    stderr.mock.restore();
  }
  assert.equal(stdout.mock.callCount(), 0);
  assert.equal(stderr.mock.callCount(), 0);
});

test("malformed worker JSON, invalid shapes, and file errors warn only on stderr", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-config-invalid-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = { ...loadConfig({}), workersFile: undefined };
  const stdout = t.mock.method(process.stdout, "write", () => true);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  let attempts = 0;
  try {
    for (const workersJson of ["{broken", "null", "{}", '[{"name":"missing-command"}]',
      '[{"name":"bad-args","command":"bin","args":"--flag"}]']) {
      assert.deepEqual(loadGenericWorkerConfigs({ ...config, workersJson }), []);
      attempts++;
    }
    const workersFile = path.join(dir, "bad.json");
    fs.writeFileSync(workersFile, "[broken");
    assert.deepEqual(loadGenericWorkerConfigs({
      ...config, workersFile, workersJson: '[{"name":"valid","command":"bin"}]',
    }), []);
    attempts++;
    assert.deepEqual(loadGenericWorkerConfigs({ ...config, workersFile: dir }), []);
    attempts++;
  } finally {
    stdout.mock.restore();
    stderr.mock.restore();
  }
  assert.equal(stdout.mock.callCount(), 0);
  assert.equal(stderr.mock.callCount(), attempts);
  assert.ok(stderr.mock.calls.every((call) => String(call.arguments[0]).includes("Failed to load generic workers")));
});

test("configured registries retain Codex and skip duplicate names with stderr warnings", (t) => {
  const config = {
    ...loadConfig({}), workersFile: undefined,
    workersJson: JSON.stringify([
      { name: "codex", command: "should-not-replace-codex" },
      { name: "custom", command: process.execPath, takeoverTemplate: "first {{session_id}}" },
      { name: "custom", command: "duplicate", takeoverTemplate: "second {{session_id}}" },
    ]),
  };
  const stdout = t.mock.method(process.stdout, "write", () => true);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  try {
    const registry = createDriverRegistry(config);
    assert.deepEqual(registry.list(), ["codex", "codebuddy", "agy", "custom"]);
    assert.ok(registry.get("codex") instanceof CodexExecDriver);
    assert.equal(registry.get("custom").takeoverCommand("sess"), "first sess");
  } finally {
    stdout.mock.restore();
    stderr.mock.restore();
  }
  assert.equal(stdout.mock.callCount(), 0);
  assert.equal(stderr.mock.callCount(), 2);
});
test("workspace-write and shared state-home configuration are explicit", () => {
  const config = loadConfig({ COMMANDCODEX_HOME: "/tmp/cc-home", COMMANDCODEX_PERMISSION_MODE: "workspace-write" });
  assert.equal(config.defaultPermissionMode, "workspace-write");
  assert.equal(config.bindingsFile, "/tmp/cc-home/bindings.json");
  assert.equal(config.runsDir, "/tmp/cc-home/runs");
});

test("v0.6 charter, maxBriefChars, and maxWaitSeconds (up to 300s) bounds", () => {
  const defaults = loadConfig({});
  assert.equal(defaults.executorCharter, DEFAULT_EXECUTOR_CHARTER);
  assert.match(defaults.executorCharter!, /architect's specified paths and plan/);
  assert.match(defaults.executorCharter!, /allowed_paths, including gitignored local docs\/configs/);
  assert.match(defaults.executorCharter!, /gitignored build\/test\/cache outputs.*do NOT count as allowed_paths violations/i);
  assert.match(defaults.executorCharter!, /NEVER wrap builds or tests in read-only bwrap overlays/);
  assert.match(defaults.executorCharter!, /Stop once requested edits and specified verification commands pass/);
  assert.match(defaults.executorCharter!, /No hedging or shallow 'undetermined'/);
  assert.match(defaults.executorCharter!, /Never stop halfway/);
  assert.match(defaults.executorCharter!, /paper-trail\/explanatory comments/);
  assert.match(defaults.executorCharter!, /outside allowed_paths or contradicts actual source signatures/);
  assert.doesNotMatch(defaults.executorCharter!, /Sanity-check fitted parameters/);
  assert.match(defaults.executorCharter!, /never copy node_modules/);
  assert.match(defaults.executorCharter!, /ONE batched command/);
  assert.match(defaults.executorCharter!, /avoid shell heredocs/);
  assert.match(defaults.executorCharter!, /NEVER run the full test suite/);
  assert.match(defaults.executorCharter!, /except at final release closeout or for explicitly requested final acceptance/);
  assert.match(defaults.executorCharter!, /non-Git isolation fixtures.*outside all \.git ancestors/);
  assert.match(defaults.executorCharter!, /realpathSync\.native/);
  assert.match(defaults.executorCharter!, /Keep the final reply concise \(target <=1500 chars\)/);
  assert.equal(defaults.maxBriefChars, 3000);
  assert.equal(defaults.contextWarnTokens, 180_000);
  assert.equal(defaults.workerContextWarnTokens, 220_000);
  assert.equal(defaults.defaultDetail, "compact");
  assert.equal(defaults.waitQuietHb, false);
  assert.equal(defaults.detachJobs, true);
  assert.equal(loadConfig({ COMMANDCODEX_DETACH_JOBS: "false" }).detachJobs, false);
  assert.equal(loadConfig({ COMMANDCODEX_DETACH_JOBS: "0" }).detachJobs, false);
  assert.equal(loadConfig({ COMMANDCODEX_DETACH_JOBS: "off" }).detachJobs, false);
  assert.equal(defaults.maxWaitSeconds, 55);

  for (const offVal of ["off", "FALSE", "none", "0", "   "]) {
    assert.equal(loadConfig({ COMMANDCODEX_EXECUTOR_CHARTER: offVal }).executorCharter, undefined);
  }

  const custom = loadConfig({
    COMMANDCODEX_EXECUTOR_CHARTER: "Keep diffs minimal.",
    COMMANDCODEX_MAX_BRIEF_CHARS: "1200",
    COMMANDCODEX_MAX_WAIT_SECONDS: "180",
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "120",
  });
  assert.equal(custom.executorCharter, "Keep diffs minimal.");
  assert.equal(custom.maxBriefChars, 1200);
  assert.equal(custom.maxWaitSeconds, 180);
  assert.equal(custom.defaultWaitSeconds, 120);

  const clamped = loadConfig({
    COMMANDCODEX_MAX_WAIT_SECONDS: "999",
    COMMANDCODEX_MAX_BRIEF_CHARS: "50",
  });
  assert.equal(clamped.maxWaitSeconds, 300);
  assert.equal(clamped.maxBriefChars, 500);
  assert.equal(loadConfig({ COMMANDCODEX_MAX_BRIEF_CHARS: "60000" }).maxBriefChars, 50000);
});

test("execution and idle timeout configuration accepts zero and bounds valid integers", () => {
  for (const [envName, field, fallback] of [
    ["COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS", "defaultTimeoutSeconds", 3600],
    ["COMMANDCODEX_DEFAULT_IDLE_TIMEOUT_SECONDS", "defaultIdleTimeoutSeconds", 0],
  ] as const) {
    assert.equal(loadConfig({})[field], fallback);
    for (const raw of ["", " ", "invalid", "12s", "-1", "1.5", "Infinity"]) {
      assert.equal(loadConfig({ [envName]: raw })[field], fallback, raw);
    }
    for (const [raw, expected] of [["0", 0], ["1", 10], ["9", 10], ["10", 10], ["600", 600], ["86400", 86400], ["86401", 86400]] as const) {
      assert.equal(loadConfig({ [envName]: raw })[field], expected, raw);
    }
  }
});

test("Wave 3 config flags, lean brief projection, and wait.mjs --quiet-hb combinations", async (t) => {
  const { spawn } = await import("node:child_process");
  const { projectBriefForMcp, projectStatusList } = await import("../src/jobs/projection.js");
  const { WaitBridge } = await import("../src/jobs/wait-bridge.js");

  assert.equal(loadConfig({ COMMANDCODEX_MAX_BRIEF_CHARS: "6000" }).maxBriefChars, 6000);
  assert.equal(loadConfig({ COMMANDCODEX_CONTEXT_WARN_TOKENS: "0" }).contextWarnTokens, 0);
  assert.equal(loadConfig({ COMMANDCODEX_CONTEXT_WARN_TOKENS: "off" }).contextWarnTokens, 0);
  assert.equal(loadConfig({ COMMANDCODEX_CONTEXT_WARN_TOKENS: "false" }).contextWarnTokens, 0);
  assert.equal(loadConfig({ COMMANDCODEX_CONTEXT_WARN_TOKENS: "240000" }).contextWarnTokens, 240_000);
  assert.equal(loadConfig({ COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS: "0" }).workerContextWarnTokens, 0);
  assert.equal(loadConfig({ COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS: "off" }).workerContextWarnTokens, 0);
  assert.equal(loadConfig({ COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS: "false" }).workerContextWarnTokens, 0);
  assert.equal(loadConfig({ COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS: "260000" }).workerContextWarnTokens, 260_000);
  assert.equal(loadConfig({ COMMANDCODEX_DEFAULT_DETAIL: "lean" }).defaultDetail, "lean");
  assert.equal(loadConfig({ COMMANDCODEX_DEFAULT_DETAIL: "FULL" }).defaultDetail, "full");
  assert.equal(loadConfig({ COMMANDCODEX_DEFAULT_DETAIL: "invalid" }).defaultDetail, "compact");
  assert.equal(loadConfig({ COMMANDCODEX_WAIT_QUIET_HB: "true" }).waitQuietHb, true);
  assert.equal(loadConfig({ COMMANDCODEX_WAIT_QUIET_HB: "1" }).waitQuietHb, true);
  assert.equal(loadConfig({ COMMANDCODEX_WAIT_QUIET_HB: "on" }).waitQuietHb, true);
  assert.equal(loadConfig({ COMMANDCODEX_WAIT_QUIET_HB: "false" }).waitQuietHb, false);

  const sampleBrief = {
    job_id: "j-lean-1",
    worker: "codex",
    kind: "send" as const,
    status: "completed" as const,
    cwd: "/repo",
    turn_number: 2,
    duration_ms: 1200,
    takeover_command: "codex resume sess-1",
    last_message_file: "/runs/j-lean-1/last-message.md",
    last_message: "done",
    usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20 },
    turn_usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20 },
    warnings: ["warn-a"],
    context_hygiene: {
      host_input_tokens: 190_000,
      threshold_tokens: 180_000,
      recommended_action: "handoff" as const,
      message: "handoff soon",
    },
    git_evidence: {
      is_git_repo: true,
      branch: "main",
      turn_changed_files: ["src/a.ts"],
      unexpected_changed_files: ["src/b.ts"],
      turn_baseline_ref: "refs/ccx/base",
    },
    watch_command: "ccx watch j-lean-1",
    artifacts_dir: "/runs/j-lean-1",
    hint: "ok",
  };

  // compact keeps 100% existing fields
  const compact = projectBriefForMcp(sampleBrief, "compact");
  assert.equal(compact.takeover_command, "codex resume sess-1");
  assert.equal(compact.last_message_file, "/runs/j-lean-1/last-message.md");
  assert.equal(compact.git_evidence?.turn_baseline_ref, "refs/ccx/base");
  assert.deepEqual(compact.usage, sampleBrief.usage);

  // lean trims redundant fields while preserving verdict-critical fields
  const lean = projectBriefForMcp(sampleBrief, "lean");
  assert.equal(Object.hasOwn(lean, "takeover_command"), false);
  assert.equal(Object.hasOwn(lean, "last_message_file"), false);
  assert.equal(Object.hasOwn(lean, "usage"), false);
  assert.equal(Object.hasOwn(lean.git_evidence ?? {}, "turn_baseline_ref"), false);
  assert.deepEqual(lean.turn_usage, sampleBrief.turn_usage);
  assert.deepEqual(lean.git_evidence?.turn_changed_files, ["src/a.ts"]);
  assert.deepEqual(lean.git_evidence?.unexpected_changed_files, ["src/b.ts"]);
  assert.deepEqual(lean.warnings, ["warn-a"]);
  assert.deepEqual(lean.context_hygiene, sampleBrief.context_hygiene);
  assert.equal(lean.hint, "ok");

  // lean retains takeover_command / last_message_file when error or truncated
  const errLean = projectBriefForMcp({ ...sampleBrief, status: "failed", error: "boom", last_message_truncated: true }, "lean");
  assert.equal(errLean.takeover_command, "codex resume sess-1");
  assert.equal(errLean.last_message_file, "/runs/j-lean-1/last-message.md");
  assert.equal(projectStatusList({ jobs: [sampleBrief] }, "lean").jobs.length, 1);

  // WaitBridge quietHb flag + wait.mjs argument order + [hb] suppression
  const waitDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-quiet-hb-")));
  t.after(() => fs.rmSync(waitDir, { recursive: true, force: true }));
  const normalBridge = new WaitBridge(path.join(waitDir, "normal"));
  const quietBridge = new WaitBridge(path.join(waitDir, "quiet"), { quietHb: true });
  t.after(() => { normalBridge.close(); quietBridge.close(); });
  assert.equal(normalBridge.awaitCommand("job-1")?.includes("--quiet-hb"), false);
  assert.equal(quietBridge.awaitCommand("job-1")?.endsWith(" --quiet-hb"), true);

  const scriptPath = path.join(waitDir, "quiet", "wait.mjs");
  const jobsDir = path.join(waitDir, "quiet", "jobs");
  const hbPath = path.join(waitDir, "quiet", "supervisor-test.hb");
  fs.writeFileSync(hbPath, `${Date.now()}\n`);
  const jobId = "job-hb-1";
  const baseRecord = {
    job_id: jobId,
    status: "running",
    owner_pid: process.pid,
    heartbeat_file: "supervisor-test.hb",
    heartbeat_ttl_ms: 60_000,
    started_at: Date.now() - 120_000,
    phase: "executing",
    current_activity: "running step",
  };
  fs.writeFileSync(path.join(jobsDir, `${jobId}.json`), JSON.stringify(baseRecord));

  // Verify --quiet-hb works in any order with --timeout and --pretty and suppresses pure [hb] while keeping phase change & notes.
  const runWait = (argv: string[], mutate: () => void) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...argv], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let closed = false;
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    const mutateTimer = setTimeout(() => { if (!closed) mutate(); }, 150);
    child.on("close", (code) => {
      closed = true;
      clearTimeout(mutateTimer);
      resolve({ code, stdout, stderr });
    });
  });

  let completeTimer: NodeJS.Timeout | undefined;
  const out1 = await runWait(["--timeout", "5", "--pretty", "--quiet-hb", jobId], () => {
    fs.writeFileSync(path.join(jobsDir, `${jobId}.json`), JSON.stringify({
      ...baseRecord,
      phase: "verifying",
      current_activity: "verify tests",
      command_started_at: Date.now() - 700_000,
    }));
    completeTimer = setTimeout(() => {
      fs.writeFileSync(path.join(jobsDir, `${jobId}.json`), JSON.stringify({
        ...baseRecord,
        status: "completed",
        brief: { job_id: jobId, status: "completed" },
      }));
    }, 150);
  });
  if (completeTimer) clearTimeout(completeTimer);
  assert.equal(out1.code, 0, out1.stderr);
  assert.match(out1.stderr, /\[commandcodex\] .*phase=verifying/);
  assert.match(out1.stderr, /same cmd 11m/);
  assert.match(out1.stdout, /\n  "status": "completed"/); // --pretty active

  // Verify pure [hb] with realistic last_activity_at (idle < 600s) is suppressed when quietHb is active,
  // while idle >= 600s (stall) still emits even with --quiet-hb.
  const clockFile = path.join(waitDir, "sim-clock.txt");
  const pureHbScript = path.join(waitDir, "pure-hb-preload.mjs");
  fs.writeFileSync(pureHbScript, `
    import fs from "node:fs";
    const origin = Date.now();
    Date.now = () => origin + (Number(fs.readFileSync(${JSON.stringify(clockFile)}, "utf8").trim()) || 0);
  `);
  const runPureHb = (extraArgs: string[], recordOverrides: Record<string, unknown> = {}) =>
    new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      fs.writeFileSync(clockFile, "0");
      fs.writeFileSync(hbPath, `${Date.now()}\n`);
      const record = {
        ...baseRecord,
        heartbeat_ttl_ms: 60 * 60_000,
        last_activity_at: new Date().toISOString(),
        ...recordOverrides,
      };
      const jobFile = path.join(jobsDir, `${jobId}.json`);
      fs.writeFileSync(jobFile, JSON.stringify(record));
      const child = spawn(process.execPath, ["--import", pureHbScript, scriptPath, jobId, ...extraArgs], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "", closed = false, stepped = false;
      const timers: NodeJS.Timeout[] = [];
      const triggerSteps = () => {
        if (stepped || closed) return;
        stepped = true;
        fs.writeFileSync(clockFile, "70000");
        fs.writeFileSync(jobFile, JSON.stringify(record) + " ");
        timers.push(setTimeout(() => { if (!closed) { fs.writeFileSync(clockFile, "140000"); fs.writeFileSync(jobFile, JSON.stringify(record) + "  "); } }, 120));
        timers.push(setTimeout(() => { if (!closed) fs.writeFileSync(jobFile, JSON.stringify({ ...record, status: "completed", brief: { job_id: jobId, status: "completed" } })); }, 260));
      };
      child.stderr.on("data", (d) => { stderr += d; if (stderr.includes("[commandcodex]")) triggerSteps(); });
      child.on("error", reject);
      timers.push(setTimeout(triggerSteps, 1500));
      child.on("close", (code) => {
        closed = true;
        for (const timer of timers) clearTimeout(timer);
        resolve({ code, stderr });
      });
    });
  const noisy = await runPureHb(["--timeout", "3600"]);
  assert.equal(noisy.code, 0, noisy.stderr);
  assert.match(noisy.stderr, /\[commandcodex\] .*phase=executing/);
  assert.match(noisy.stderr, /\[hb\] .*idle \d+s/);

  const quiet = await runPureHb(["--quiet-hb", "--timeout", "3600"]);
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.match(quiet.stderr, /\[commandcodex\] .*phase=executing/);
  assert.doesNotMatch(quiet.stderr, /\[hb\] /);

  const quietStall = await runPureHb(["--quiet-hb", "--timeout", "3600"], {
    last_activity_at: new Date(Date.now() - 700_000).toISOString(),
  });
  assert.equal(quietStall.code, 0, quietStall.stderr);
  assert.match(quietStall.stderr, /\[hb\] .*possible stall/);
});

test("loadConfig guardDir ignores ambient COMMANDCODEX_GUARD_DIR and isolates JobManager guard writes", (t) => {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-config-guard-")));
  const externalDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-config-external-")));
  t.after(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(externalDir, { recursive: true, force: true });
  });
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  process.env.COMMANDCODEX_GUARD_DIR = externalDir;
  t.after(() => {
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
  });

  const config = loadConfig({ COMMANDCODEX_HOME: homeDir });
  assert.equal(config.guardDir, path.join(homeDir, "guards"));

  const workspaceBase = path.join(path.resolve(import.meta.dirname, "../.."), "dist-test");
  fs.mkdirSync(workspaceBase, { recursive: true });
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(workspaceBase, "cc-config-guard-ws-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "src", "a.ts"), "export const a = 1;\n");
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindingStore = new BindingStore(config.bindingsFile);
  const manager = new JobManager(config, store, bindingStore, new DriverRegistry(), { skipOrphanScan: true });
  manager.session({
    action: "direct_patch",
    conversationId: "conv-guard-isolation",
    cwd: workspace,
    paths: ["src/a.ts"],
  });
  const localGuardFile = path.join(homeDir, "guards", "conv-guard-isolation.json");
  assert.equal(fs.existsSync(localGuardFile), true);
  assert.deepEqual(fs.readdirSync(externalDir), []);

  const customDir = path.join(homeDir, "custom-guards");
  const customConfig = loadConfig({ COMMANDCODEX_HOME: homeDir, COMMANDCODEX_GUARD_DIR: customDir });
  assert.equal(customConfig.guardDir, customDir);
  assert.equal(
    loadConfig({ COMMANDCODEX_HOME: homeDir, COMMANDCODEX_GUARD_DIR: "~/custom-guards" }).guardDir,
    path.join(os.homedir(), "custom-guards"),
  );
  const customStore = new RunStore(customConfig.runsDir, customConfig.maxLogBytes);
  const customBindings = new BindingStore(customConfig.bindingsFile);
  const customManager = new JobManager(
    customConfig,
    customStore,
    customBindings,
    new DriverRegistry(),
    { skipOrphanScan: true },
  );
  customManager.session({
    action: "direct_patch",
    conversationId: "conv-guard-custom",
    cwd: workspace,
    paths: ["src/a.ts"],
  });
  assert.equal(fs.existsSync(path.join(customDir, "conv-guard-custom.json")), true);
  assert.equal(fs.existsSync(path.join(homeDir, "guards", "conv-guard-custom.json")), false);
});
