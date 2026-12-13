import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GenericExecDriver } from "../src/drivers/generic.js";
import type { GenericWorkerConfig } from "../src/drivers/generic.js";
import type { DriverExitResult, WorkerHandle, WorkerRunRequest } from "../src/types.js";

const ECHO_SCRIPT = `
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    input, args: process.argv.slice(1), cwd: process.cwd(), marker: process.env.WORKER_TEST_MARKER
  }) + "\\n");
  process.stderr.write("worker diagnostic\\n");
});`;

function nodeDriver(overrides: Partial<GenericWorkerConfig> = {}, maxLineBytes?: number): GenericExecDriver {
  return new GenericExecDriver({
    name: "generic", command: process.execPath,
    args: ["-e", ECHO_SCRIPT, "--", "base argument"], ...overrides,
  }, maxLineBytes);
}

function request(overrides: Partial<WorkerRunRequest> = {}): WorkerRunRequest {
  return {
    jobId: "generic-test", kind: "send", cwd: os.tmpdir(), prompt: "test prompt",
    permissionMode: "inherit", extraArgs: [], ...overrides,
  };
}

async function runDriver(
  driver: GenericExecDriver,
  req: WorkerRunRequest = request(),
  onLine?: (line: string, handle: WorkerHandle) => void,
): Promise<{ lines: string[]; stderr: string; result: DriverExitResult; spawned?: number }> {
  const lines: string[] = [];
  let stderr = "";
  let spawned: number | undefined;
  let handle: WorkerHandle | undefined;
  let timer: NodeJS.Timeout | undefined;
  const exited = new Promise<DriverExitResult>((resolve) => {
    handle = driver.start(req, {
      onSpawned: (pid) => { spawned = pid; },
      onStdoutLine: (line) => { lines.push(line); onLine?.(line, handle!); },
      onStderrChunk: (chunk) => { stderr += chunk; },
      onExit: resolve,
    });
  });
  try {
    const result = await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("worker did not finish within 5s")), 5000);
      }),
    ]);
    return { lines, stderr, result, spawned };
  } catch (err) {
    if (!handle) throw err;
    const killed = handle.forceKill?.();
    clearTimeout(timer);
    const stopped = await Promise.race([
      exited,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 6500); }),
    ]);
    if (!stopped || killed === false) {
      throw new Error(`Worker ${spawned} cleanup: forceKill=${killed}, exit confirmed=${Boolean(stopped)}`, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

test("GenericExecDriver delivers the exact prompt on stdin, preserves argv, cwd, and env without a shell", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-generic-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sentinel = path.join(dir, "shell-was-used");
  const literal = `$(touch '${sentinel}'); echo unsafe`;
  const prompt = "quotes '\" $()\n中文🙂\n".repeat(5000);
  const run = await runDriver(nodeDriver(), request({
    cwd: dir, prompt, extraArgs: [literal], model: "must-not-be-injected",
    env: { ...process.env, WORKER_TEST_MARKER: "custom env" },
  }));
  // Keep the echoed JSON below the line limit so the exact stdin can be checked.
  assert.deepEqual(run.result, { exitCode: 0, signal: null, error: undefined });
  assert.ok(run.spawned && run.spawned > 0);
  assert.equal(run.lines.length, 1);
  assert.deepEqual(JSON.parse(run.lines[0]), {
    input: prompt, args: ["base argument", literal], cwd: dir, marker: "custom env",
  });
  assert.equal(run.stderr, "worker diagnostic\n");
  assert.equal(fs.existsSync(sentinel), false);
});

test("GenericExecDriver appends read-only and resume arguments only for their requested modes", async () => {
  const driver = nodeDriver({
    readOnlyArgs: ["--read-only"],
    resumeArgs: ["resume", "{{session_id}}", "id={{session_id}}/{{session_id}}"],
  });
  assert.deepEqual(driver.capabilities, { resume: true, readOnly: true });
  const initial = await runDriver(driver);
  assert.deepEqual(JSON.parse(initial.lines[0]).args, ["base argument"]);
  const review = await runDriver(driver, request({ kind: "review", permissionMode: "read-only" }));
  assert.deepEqual(JSON.parse(review.lines[0]).args, ["base argument", "--read-only"]);
  const sessionId = "session $& ; ' quoted";
  const resumed = await runDriver(driver, request({
    kind: "send", resume: true, permissionMode: "read-only", sessionId,
    extraArgs: ["--extra", "literal value"], model: "ignored-generic-model",
  }));
  assert.deepEqual(JSON.parse(resumed.lines[0]).args, [
    "base argument", "--read-only", "resume", sessionId, `id=${sessionId}/${sessionId}`,
    "--extra", "literal value",
  ]);
  assert.throws(() => driver.start(request({ kind: "send", resume: true }), {
    onStdoutLine() {}, onStderrChunk() {}, onExit() {},
  }), /sessionId/);
});

test("GenericExecDriver advertises configured capabilities and quotes takeover session IDs", () => {
  const bare = nodeDriver();
  assert.deepEqual(bare.capabilities, { resume: false, readOnly: false });
  assert.equal(bare.takeoverCommand("id"), "");
  assert.deepEqual(nodeDriver({ readOnlyArgs: [], resumeArgs: [] }).capabilities, bare.capabilities);
  const driver = nodeDriver({ takeoverTemplate: "worker attach {{session_id}} --id={{session_id}}" });
  assert.equal(driver.takeoverCommand("$&"), "worker attach '$&' --id='$&'");
  const literal = "session $(printf replaced); ' &";
  const printer = nodeDriver({ takeoverTemplate: "printf '%s\\n' {{session_id}} \"{{session_id}}\"" });
  const output = spawnSync("/bin/sh", ["-c", printer.takeoverCommand(literal)], { encoding: "utf8", timeout: 1000 });
  assert.equal(output.status, 0, output.stderr);
  assert.equal(output.stdout, literal + "\n" + literal + "\n");
  for (const invalid of ["next\ncommand", "x\ry", "x\0y", "x\u001by"]) {
    assert.throws(() => driver.takeoverCommand(invalid), /control character/);
  }
});

test("GenericExecDriver validates capability and read-only overrides before spawn", () => {
  const bare = nodeDriver();
  assert.throws(() => bare.validateRequest(request({ permissionMode: "read-only" })), /readOnlyArgs/);
  assert.throws(() => bare.validateRequest(request({ resume: true, sessionId: "id" })), /resumeArgs/);
  assert.throws(() => bare.validateRequest(request({ images: ["/tmp/image.png"] })), /images/);
  assert.throws(() => bare.validateRequest(request({ cwd: "bad\0cwd" })), /null bytes/);
  assert.throws(() => bare.validateRequest(request({ extraArgs: ["bad\0arg"] })), /null bytes/);
  const reader = nodeDriver({ readOnlyArgs: ["--read-only"], resumeArgs: ["resume", "{{session_id}}"] });
  assert.throws(() => reader.validateRequest(request({ resume: true, sessionId: " " })), /sessionId/);
  const unsafe = [
    ["-sworkspace-write"], ["--sandbox", "workspace-write"], ["--permission-mode=bypass"],
    ["--dangerously-skip-permissions"], ["-c", "sandbox_mode=workspace-write"], ["--allowedTools", "Bash"],
  ];
  for (const extraArgs of unsafe) {
    assert.throws(() => reader.validateRequest(request({ permissionMode: "read-only", extraArgs })), /forbidden in read-only/);
    assert.deepEqual(reader.sanitizeReadOnlyArgs(["--extra", "value", ...extraArgs]), ["--extra", "value"]);
  }
  assert.throws(() => reader.start(request({ permissionMode: "read-only", extraArgs: unsafe[0] }), {
    onStdoutLine() {}, onStderrChunk() {}, onExit() {},
  }), /forbidden in read-only/);
});

test("GenericExecDriver bounds oversized output lines and recovers for subsequent lines", async () => {
  const script = `process.stdin.resume(); process.stdin.on("end", () => {
    process.stdout.write("x".repeat(2 * 1024 * 1024) + "\\r\\nnext\\n" + "y".repeat(512 * 1024));
  });`;
  const run = await runDriver(nodeDriver({ args: ["-e", script] }, 256 * 1024));
  assert.equal(run.result.exitCode, 0);
  assert.deepEqual(run.lines, [
    "x".repeat(256 * 1024) + "...(line truncated)",
    "next",
    "y".repeat(256 * 1024) + "...(line truncated)",
  ]);
});

test("GenericExecDriver flushes an unterminated final stdout line before onExit", async () => {
  const run = await runDriver(nodeDriver({ args: ["-e", 'process.stdout.write("final line")'] }));
  assert.deepEqual(run.lines, ["final line"]);
  assert.equal(run.result.exitCode, 0);
});

test("GenericExecDriver health uses default or configured version args and captures stderr", async () => {
  const health = await nodeDriver().checkHealth();
  assert.equal(health.ok, true);
  assert.equal(health.worker, "generic");
  assert.equal(health.binPath, process.execPath);
  assert.equal(health.version, process.version);
  const custom = await nodeDriver({
    versionArgs: ["-e", 'process.stderr.write("custom-version")'],
  }).checkHealth();
  assert.equal(custom.ok, true);
  assert.equal(custom.version, "custom-version");
});

test("GenericExecDriver health reports missing executables and failing version commands", async () => {
  const missing = path.join(os.tmpdir(), `cc-missing-${process.pid}`, "not-a-worker");
  const absent = await nodeDriver({ command: missing }).checkHealth();
  assert.equal(absent.ok, false);
  assert.match(absent.error ?? "", /not found in PATH/);
  const failed = await nodeDriver({ versionArgs: ["-e", "process.exit(7)"] }).checkHealth();
  assert.equal(failed.ok, false);
  assert.ok(failed.error);
});

test("GenericExecDriver reports spawn failure and tolerates a closed stdin with a large prompt", async () => {
  const missing = path.join(os.tmpdir(), `cc-missing-${process.pid}`, "not-a-worker");
  const failed = await runDriver(nodeDriver({ command: missing }), request({ prompt: "x".repeat(1024 * 1024) }));
  assert.equal(failed.result.exitCode, null);
  assert.match(failed.result.error ?? "", /Failed to spawn worker/);
  const earlyExit = await runDriver(nodeDriver({ args: ["-e", "process.exit(0)"] }), request({
    prompt: "x".repeat(2 * 1024 * 1024),
  }));
  assert.equal(earlyExit.result.exitCode, 0);
});

test("GenericExecDriver cancel terminates a worker process group", async () => {
  const run = await runDriver(nodeDriver({ args: ["-e", `
    process.stdout.write("ready\\n"); setTimeout(() => process.exit(0), 10000);
  `] }), request(), (line, handle) => {
    if (line === "ready") handle.cancel(50);
  });
  assert.equal(run.result.signal, "SIGTERM");
});

test("GenericExecDriver cancel escalates for a worker ignoring SIGTERM", async () => {
  const run = await runDriver(nodeDriver({ args: ["-e", `
    process.on("SIGTERM", () => {});
    process.stdout.write("ready\\n"); setTimeout(() => process.exit(0), 10000);
  `] }), request(), (line, handle) => {
    if (line === "ready") handle.cancel(50);
  });
  assert.equal(run.result.signal, "SIGKILL");
});

test("GenericExecDriver forceKill immediately terminates a worker process group", async () => {
  const run = await runDriver(nodeDriver({ args: ["-e", `
    process.stdout.write("ready\\n"); setTimeout(() => process.exit(0), 10000);
  `] }), request(), (line, handle) => {
    if (line === "ready") handle.forceKill?.();
  });
  assert.equal(run.result.signal, "SIGKILL");
});
