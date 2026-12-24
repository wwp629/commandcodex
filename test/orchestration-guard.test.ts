import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JobManager } from "../src/jobs/manager.js";
import { BindingStore } from "../src/store/binding-store.js";
import { canonicalizeGuardPath, GuardStore, isManagedTestFile } from "../src/store/guard-store.js";
import { RunStore } from "../src/store/run-store.js";
import { WaitBridge } from "../src/jobs/wait-bridge.js";
import type { AppConfig, DriverCallbacks, JobMeta, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const HOOK_SCRIPT = path.join(REPO_ROOT, "plugin", "hooks", "orchestration-guard.mjs");
const SYNTHETIC_REPO = "/Users/wwp629/fake-repo";

interface GuardEnv {
  stateDir: string;
  bindingsFile: string;
  guardDir: string;
  runsDir: string;
  waitDir: string;
  env: Record<string, string>;
}

function createGuardEnv(t: test.TestContext): GuardEnv {
  const stateDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-guard-state-")));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const bindingsFile = path.join(stateDir, "bindings.json");
  const guardDir = path.join(stateDir, "guards");
  const runsDir = path.join(stateDir, "runs");
  const waitDir = path.join(stateDir, "wait");
  fs.mkdirSync(guardDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(waitDir, { recursive: true });
  return {
    stateDir,
    bindingsFile,
    guardDir,
    runsDir,
    waitDir,
    env: {
      COMMANDCODEX_HOME: stateDir,
      COMMANDCODEX_BINDINGS_FILE: bindingsFile,
      COMMANDCODEX_GUARD_DIR: guardDir,
      COMMANDCODEX_RUNS_DIR: runsDir,
      COMMANDCODEX_WAIT_DIR: waitDir,
      COMMANDCODEX_GUARD_MODE: "",
    },
  };
}

function runGuardHook(
  mode: "pre-tool" | "stop" | "pre-invocation",
  input: Record<string, unknown>,
  env: Record<string, string>,
): Record<string, unknown> {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT, mode], {
    input: JSON.stringify(input),
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, ...env },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "");
  return JSON.parse(res.stdout) as Record<string, unknown>;
}

function createManagedRepo(t: test.TestContext): string {
  const base = path.join(REPO_ROOT, "dist-test");
  fs.mkdirSync(base, { recursive: true });
  const repoDir = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "guard-repo-")));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(repoDir, "src", "b.ts"), "export const b = 2;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  return repoDir;
}

function createFakeDriver(
  name: string,
  handler: (req: WorkerRunRequest, emit: (obj: unknown) => void) => string | undefined,
): WorkerDriver {
  return {
    name,
    capabilities: {
      resume: true,
      readOnly: true,
      images: false,
      model: true,
      reasoningEffort: true,
      requireTurnCompleted: true,
      usageMode: "turn",
    },
    start(req: WorkerRunRequest, callbacks: DriverCallbacks) {
      const sid = req.sessionId ?? `${name}-sess-1`;
      queueMicrotask(() => {
        callbacks.onSpawned?.(process.pid);
        const emit = (obj: unknown) => callbacks.onStdoutLine(JSON.stringify(obj));
        emit({ type: "thread.started", thread_id: sid });
        emit({ type: "turn.started" });
        const reply = handler(req, emit);
        if (reply !== undefined) {
          emit({ type: "item.completed", item: { id: "m1", type: "agent_message", text: reply } });
        }
        emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 5 } });
        callbacks.onExit({ exitCode: 0, signal: null });
      });
      return {
        pid: process.pid,
        cancel() {
          return false;
        },
      };
    },
    async checkHealth() {
      return { ok: true, worker: name, version: "mock" };
    },
    takeoverCommand(sessionId: string) {
      return `${name} resume ${sessionId}`;
    },
  };
}

function createManagerEnv(
  t: test.TestContext,
  driver: WorkerDriver,
): { manager: JobManager; guardStore: GuardStore; guardEnv: GuardEnv; repoDir: string; store: RunStore; bindingStore: BindingStore } {
  const guardEnv = createGuardEnv(t);
  const repoDir = createManagedRepo(t);
  const config: AppConfig = {
    waitDir: guardEnv.waitDir,
    defaultWorkspaceNetwork: false,
    detachJobs: false,
    codexBin: "codex",
    runsDir: guardEnv.runsDir,
    bindingsFile: guardEnv.bindingsFile,
    rolesConfigFile: path.join(guardEnv.stateDir, "config.json"),
    maxLogBytes: 1024 * 1024,
    defaultWorker: driver.name,
    defaultPermissionMode: "workspace-write",
    extraArgs: [],
    defaultWaitSeconds: 10,
    maxWaitSeconds: 55,
    defaultTimeoutSeconds: 30,
    defaultIdleTimeoutSeconds: 0,
  };
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindingStore = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  registry.register(driver);
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  process.env.COMMANDCODEX_GUARD_DIR = guardEnv.guardDir;
  t.after(() => {
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
  });
  const manager = new JobManager(config, store, bindingStore, registry);
  const guardStore = new GuardStore(guardEnv.guardDir);
  return { manager, guardStore, guardEnv, repoDir, store, bindingStore };
}

test("exit_plan_mode allows explicit markers, dual-engine plans, and doc-only plans", (t) => {
  const { env } = createGuardEnv(t);

  assert.equal(
    runGuardHook("pre-tool", {
      conversationId: "conv-plan-1",
      cwd: SYNTHETIC_REPO,
      toolName: "exit_plan_mode",
      args: { plan: "分析 src/app.ts 的问题\n[NO_SOURCE_EDIT]" },
    }, env).decision,
    "allow",
  );

  assert.equal(
    runGuardHook("pre-tool", {
      conversationId: "conv-plan-1",
      cwd: SYNTHETIC_REPO,
      toolName: "exit_plan_mode",
      args: { plan: "先 worker_review(target='plan')，再 worker_send 修改 src/app.ts，最后 worker_review(target='code')" },
    }, env).decision,
    "allow",
  );

  assert.equal(
    runGuardHook("pre-tool", {
      conversationId: "conv-plan-1",
      cwd: SYNTHETIC_REPO,
      toolName: "exit_plan_mode",
      args: { plan: "使用 worker_review 审阅 src/app.ts，不做本地修改" },
    }, env).decision,
    "allow",
  );

  assert.equal(
    runGuardHook("pre-tool", {
      conversationId: "conv-plan-1",
      cwd: SYNTHETIC_REPO,
      toolName: "exit_plan_mode",
      args: { plan: "更新 README.md 并运行 npm run build" },
    }, env).decision,
    "allow",
  );
});

test("exit_plan_mode handles DIRECT_PATCH persistence, 3-file denial, and unmarked source edits", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const guardStore = new GuardStore(guardDir);

  const allowed = runGuardHook("pre-tool", {
    conversationId: "conv-dp",
    cwd: SYNTHETIC_REPO,
    lastUserInput: "修一个小 bug",
    toolName: "exit_plan_mode",
    args: { plan: "[DIRECT_PATCH: src/a.ts, src/b.ts]\n调整导出" },
  }, env);
  assert.equal(allowed.decision, "allow");

  const saved = guardStore.get("conv-dp");
  assert.equal(saved?.direct_patch?.granted_by, "exit_plan_mode");
  assert.deepEqual(saved?.direct_patch?.allowed_files, [
    canonicalizeGuardPath("src/a.ts", SYNTHETIC_REPO),
    canonicalizeGuardPath("src/b.ts", SYNTHETIC_REPO),
  ]);

  const tooMany = runGuardHook("pre-tool", {
    conversationId: "conv-dp-3",
    cwd: SYNTHETIC_REPO,
    toolName: "exit_plan_mode",
    args: { plan: "[DIRECT_PATCH: src/a.ts, src/b.ts, src/c.ts]\n改三个文件" },
  }, env);
  assert.equal(tooMany.decision, "deny");
  assert.equal(guardStore.get("conv-dp-3"), undefined);

  const unmarked = runGuardHook("pre-tool", {
    conversationId: "conv-unmarked",
    cwd: SYNTHETIC_REPO,
    toolName: "exit_plan_mode",
    args: { plan: "修改 src/app.ts 中的逻辑" },
  }, env);
  assert.equal(unmarked.decision, "deny");
  assert.equal(guardStore.get("conv-unmarked"), undefined);
});

test("PreToolUse enforces first-write gate across Kettu/AGY schemas and honors exemptions", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const artifactDir = path.join(SYNTHETIC_REPO, "artifacts");

  const deniedCalls: Array<{ toolName: string; args: Record<string, unknown> }> = [
    { toolName: "edit_file", args: { Path: `${SYNTHETIC_REPO}/src/a.ts`, Target: "a", Replacement: "b" } },
    { toolName: "edit_file", args: { Path: `${SYNTHETIC_REPO}/src/a.ts`, Edits: [{ Target: "a", Replacement: "b" }] } },
    { toolName: "write_file", args: { Path: `${SYNTHETIC_REPO}/src/a.ts`, Content: "export const a = 1;\n" } },
    { toolName: "write_to_file", args: { TargetFile: `${SYNTHETIC_REPO}/src/a.ts`, CodeContent: "export const a = 1;\n" } },
    { toolName: "replace_file_content", args: { TargetFile: `${SYNTHETIC_REPO}/src/a.ts`, TargetContent: "a", ReplacementContent: "b" } },
    { toolName: "multi_replace_file_content", args: { TargetFile: `${SYNTHETIC_REPO}/src/a.ts`, ReplacementChunks: [{ TargetContent: "a", ReplacementContent: "b" }] } },
  ];

  for (const call of deniedCalls) {
    const res = runGuardHook("pre-tool", {
      conversationId: "conv-first-write",
      cwd: SYNTHETIC_REPO,
      toolName: call.toolName,
      args: call.args,
    }, env);
    assert.equal(res.decision, "deny", `${call.toolName} should be denied without ticket`);
  }
  assert.equal(new GuardStore(guardDir).get("conv-first-write"), undefined);

  const exemptPaths = [
    `${SYNTHETIC_REPO}/README.md`,
    `${SYNTHETIC_REPO}/notes.txt`,
    `${artifactDir}/report.json`,
    `/Users/wwp629/.gemini/config/settings.json`,
    `${SYNTHETIC_REPO}/.agent-tmp/scratch.ts`,
  ];
  for (const target of exemptPaths) {
    const res = runGuardHook("pre-tool", {
      conversationId: "conv-exempt",
      cwd: SYNTHETIC_REPO,
      artifactDirectoryPath: artifactDir,
      toolName: "write_file",
      args: { Path: target, Content: "ok\n" },
    }, env);
    assert.equal(res.decision, "allow", `${target} should be exempt`);
  }

  assert.equal(
    runGuardHook("pre-tool", {
      conversationId: "conv-env-off",
      cwd: SYNTHETIC_REPO,
      toolName: "write_file",
      args: { Path: `${SYNTHETIC_REPO}/src/a.ts`, Content: "ok\n" },
    }, { ...env, COMMANDCODEX_GUARD_MODE: "off" }).decision,
    "allow",
  );

  for (const userInput of ["请直接修改 src/a.ts", "small fix, skip review"]) {
    assert.equal(
      runGuardHook("pre-tool", {
        conversationId: "conv-user-override",
        cwd: SYNTHETIC_REPO,
        lastUserInput: userInput,
        toolName: "edit_file",
        args: { Path: `${SYNTHETIC_REPO}/src/a.ts`, Target: "a", Replacement: "b" },
      }, env).decision,
      "allow",
    );
  }
});

test("direct_patch enforces whitelist and strips common prefix/suffix lines in countChangedLines", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const guardStore = new GuardStore(guardDir);
  const fileA = canonicalizeGuardPath("src/a.ts", SYNTHETIC_REPO);
  const fileB = canonicalizeGuardPath("src/b.ts", SYNTHETIC_REPO);
  const fileC = canonicalizeGuardPath("src/c.ts", SYNTHETIC_REPO);

  guardStore.grantDirectPatch("conv-budget", SYNTHETIC_REPO, [fileA, fileB], "worker_session", 50);

  const prefix = Array.from({ length: 19 }, (_, i) => `const pre${i} = ${i};`).join("\n");
  const suffix = Array.from({ length: 19 }, (_, i) => `const suf${i} = ${i};`).join("\n");
  const before = `${prefix}\nconst x = 1;\nconst y = 2;\n${suffix}`;
  const after = `${prefix}\nconst x = 10;\nconst y = 20;\n${suffix}`;

  assert.equal(
    runGuardHook("pre-tool", {
      conversationId: "conv-budget",
      cwd: SYNTHETIC_REPO,
      lastUserInput: "turn-1",
      toolName: "edit_file",
      args: { Path: fileA, Target: before, Replacement: after },
    }, env).decision,
    "allow",
  );
  assert.equal(guardStore.get("conv-budget")?.direct_patch?.used_lines, 2);

  assert.equal(
    runGuardHook("pre-tool", {
      conversationId: "conv-budget",
      cwd: SYNTHETIC_REPO,
      lastUserInput: "turn-1",
      toolName: "replace_file_content",
      args: { TargetFile: fileC, TargetContent: "1", ReplacementContent: "2" },
    }, env).decision,
    "deny",
  );

  assert.equal(
    runGuardHook("pre-tool", {
      conversationId: "conv-budget",
      cwd: SYNTHETIC_REPO,
      lastUserInput: "turn-1",
      toolName: "write_to_file",
      args: { TargetFile: fileB, CodeContent: Array.from({ length: 54 }, (_, i) => `line ${i}`).join("\n") },
    }, env).decision,
    "deny",
  );
  assert.equal(guardStore.get("conv-budget")?.direct_patch?.used_lines, 2);
});

test("changing lastUserInput invalidates old turn tickets while fresh unbound direct_patch binds", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const guardStore = new GuardStore(guardDir);
  const fileA = canonicalizeGuardPath("src/a.ts", SYNTHETIC_REPO);

  assert.equal(
    runGuardHook("pre-tool", {
      conversationId: "conv-turn",
      cwd: SYNTHETIC_REPO,
      lastUserInput: "first request",
      toolName: "exit_plan_mode",
      args: { plan: "[DIRECT_PATCH: src/a.ts]" },
    }, env).decision,
    "allow",
  );

  guardStore.recordSendCompleted("conv-turn", {
    sendJobId: "job-prev",
    cwd: SYNTHETIC_REPO,
    changedSourceFiles: [fileA],
  });
  const afterSend = guardStore.get("conv-turn")!;
  assert.equal(afterSend.closeout_window?.turn_key, afterSend.turn_key);

  const staleTurn = runGuardHook("pre-tool", {
    conversationId: "conv-turn",
    cwd: SYNTHETIC_REPO,
    lastUserInput: "brand new request",
    toolName: "edit_file",
    args: { Path: fileA, Target: "a", Replacement: "b" },
  }, env);
  assert.equal(staleTurn.decision, "deny");
  const afterInvalidate = guardStore.get("conv-turn")!;
  assert.equal(afterInvalidate.direct_patch, undefined);
  assert.equal(afterInvalidate.closeout_window, undefined);

  guardStore.grantDirectPatch("conv-turn", SYNTHETIC_REPO, [fileA], "worker_session", 50);
  assert.equal(guardStore.get("conv-turn")?.direct_patch?.turn_key, undefined);

  const boundToNewTurn = runGuardHook("pre-tool", {
    conversationId: "conv-turn",
    cwd: SYNTHETIC_REPO,
    lastUserInput: "third request",
    toolName: "edit_file",
    args: { Path: fileA, Target: "a", Replacement: "b" },
  }, env);
  assert.equal(boundToNewTurn.decision, "allow");
  const boundState = guardStore.get("conv-turn")!;
  assert.equal(boundState.direct_patch?.turn_key, boundState.turn_key);
});

test("worker_session direct_patch validates 1-2 files, exposes guard_state, and reset clears it", (t) => {
  const driver = createFakeDriver("mock-sess", () => "ok");
  const { manager, repoDir } = createManagerEnv(t, driver);

  const granted = manager.session({
    action: "direct_patch",
    conversationId: "conv-ws",
    cwd: repoDir,
    paths: ["src/a.ts", "src/b.ts"],
  });
  assert.equal(granted.granted, true);
  assert.equal((granted.allowed_files as string[]).length, 2);
  assert.equal(granted.max_lines, 50);

  assert.throws(
    () =>
      manager.session({
        action: "direct_patch",
        conversationId: "conv-ws-3",
        cwd: repoDir,
        paths: ["src/a.ts", "src/b.ts", "src/c.ts"],
      }),
    /1-2 non-exempt source files/,
  );

  const view = manager.session({ action: "get", conversationId: "conv-ws", cwd: repoDir });
  assert.ok(view.guard_state);
  assert.equal((view.guard_state as { direct_patch?: { max_lines: number } }).direct_patch?.max_lines, 50);

  manager.session({ action: "reset", conversationId: "conv-ws", cwd: repoDir });
  const cleared = manager.session({ action: "get", conversationId: "conv-ws", cwd: repoDir });
  assert.equal(cleared.guard_state, null);
});

test("JobManager send opens closeout_window and review gate; oversized scope warns; partial/full review clears gate", async (t) => {
  let reviewMode: "approve" = "approve";
  const driver = createFakeDriver("mock-jm", (req) => {
    if (req.kind === "send") {
      fs.writeFileSync(path.join(req.cwd, "src", "a.ts"), "export const a = 10;\n");
      fs.writeFileSync(path.join(req.cwd, "src", "b.ts"), "export const b = 20;\n");
      return "Updated src/a.ts and src/b.ts";
    }
    return JSON.stringify({ verdict: reviewMode === "approve" ? "APPROVE" : "INCOMPLETE", summary: "ok", findings: [] });
  });

  const { manager, guardStore, guardEnv, repoDir } = createManagerEnv(t, driver);
  const fileA = canonicalizeGuardPath("src/a.ts", repoDir);
  const fileB = canonicalizeGuardPath("src/b.ts", repoDir);

  const sendBrief = await manager.send({
    conversationId: "conv-jm",
    cwd: repoDir,
    message: "update a and b",
    allowedPaths: Array.from({ length: 9 }, (_, i) => `src/f${i}.ts`),
    waitSeconds: 10,
  });
  assert.equal(sendBrief.status, "completed");
  assert.ok(sendBrief.warnings?.includes("oversized_wave_scope"));

  const stateAfterSend = guardStore.get("conv-jm");
  assert.ok(stateAfterSend?.closeout_window);
  assert.equal(stateAfterSend?.code_review_gate?.needs_review, true);
  assert.equal(stateAfterSend?.code_review_gate?.send_job_id, sendBrief.job_id);
  assert.deepEqual(new Set(stateAfterSend?.code_review_gate?.changed_source_files), new Set([fileA, fileB]));

  // closeout window allows <=2 files and <=30/35 lines
  assert.equal(
    runGuardHook("pre-tool", {
      conversationId: "conv-jm",
      cwd: repoDir,
      toolName: "edit_file",
      args: { Path: fileA, Target: "10", Replacement: "11" },
    }, guardEnv.env).decision,
    "allow",
  );
  assert.equal(
    runGuardHook("pre-tool", {
      conversationId: "conv-jm",
      cwd: repoDir,
      toolName: "write_file",
      args: { Path: fileB, Content: Array.from({ length: 36 }, (_, i) => `l${i}`).join("\n") },
    }, guardEnv.env).decision,
    "deny",
  );

  // Partial review of fileA leaves fileB pending
  const partialReview = await manager.review({
    conversationId: "conv-jm",
    cwd: repoDir,
    target: "code",
    paths: ["src/a.ts"],
    waitSeconds: 10,
  });
  assert.equal(partialReview.status, "completed");
  const afterPartial = guardStore.get("conv-jm");
  assert.equal(afterPartial?.code_review_gate?.needs_review, true);
  assert.deepEqual(afterPartial?.code_review_gate?.changed_source_files, [fileB]);

  // Reviewing remaining fileB clears gate
  const remainingReview = await manager.review({
    conversationId: "conv-jm",
    cwd: repoDir,
    target: "code",
    paths: ["src/b.ts"],
    waitSeconds: 10,
  });
  assert.equal(remainingReview.status, "completed");
  assert.equal(guardStore.get("conv-jm")?.code_review_gate, undefined);

  // Full review (no paths filter) also clears gate
  guardStore.recordSendCompleted("conv-jm", {
    sendJobId: "job-full",
    cwd: repoDir,
    changedSourceFiles: [fileA, fileB],
  });
  const fullReview = await manager.review({
    conversationId: "conv-jm",
    cwd: repoDir,
    target: "code",
    waitSeconds: 10,
  });
  assert.equal(fullReview.status, "completed");
  assert.equal(guardStore.get("conv-jm")?.code_review_gate, undefined);
});

test("Stop hook reminds once per unreviewed job including lanes and respects guard conditions", (t) => {
  const { env, guardDir, bindingsFile, runsDir } = createGuardEnv(t);
  const guardStore = new GuardStore(guardDir);
  const fileA = canonicalizeGuardPath("src/a.ts", SYNTHETIC_REPO);

  guardStore.recordSendCompleted("host-1#lane:worker1", {
    sendJobId: "send-lane-1",
    cwd: SYNTHETIC_REPO,
    changedSourceFiles: [fileA],
  });

  // Non-NO_TOOL_CALL / not idle / continuationActive allow without consuming reminder
  for (const extra of [
    { terminationReason: "MAX_TOKENS", fullyIdle: true, continuationActive: false },
    { terminationReason: "NO_TOOL_CALL", fullyIdle: false, continuationActive: false },
    { terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: true },
  ]) {
    const res = runGuardHook("stop", { conversationId: "host-1", ...extra }, env);
    assert.deepEqual(res, { decision: "allow" });
    assert.deepEqual(Object.keys(res), ["decision"]);
  }

  // Live running job on a lane suppresses reminder without consuming it
  const runningJobId = "live-lane-job";
  fs.mkdirSync(path.join(runsDir, runningJobId), { recursive: true });
  fs.writeFileSync(
    path.join(runsDir, runningJobId, "meta.json"),
    JSON.stringify({
      job_id: runningJobId,
      conversation_id: "host-1#lane:worker1",
      status: "running",
      owner_pid: process.pid,
    }),
  );
  fs.writeFileSync(
    bindingsFile,
    JSON.stringify({
      "host-1#lane:worker1": { active_job_id: runningJobId, latest_job_id: runningJobId },
    }),
  );
  assert.deepEqual(
    runGuardHook("stop", {
      conversationId: "host-1",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    }, env),
    { decision: "allow" },
  );

  // Clear live job -> Stop hook fires continue with exact {decision, reason} keys
  fs.writeFileSync(
    path.join(runsDir, runningJobId, "meta.json"),
    JSON.stringify({
      job_id: runningJobId,
      conversation_id: "host-1#lane:worker1",
      status: "completed",
      owner_pid: process.pid,
    }),
  );
  const firstStop = runGuardHook("stop", {
    conversationId: "host-1",
    terminationReason: "NO_TOOL_CALL",
    fullyIdle: true,
    continuationActive: false,
  }, env);
  assert.equal(firstStop.decision, "continue");
  assert.equal(typeof firstStop.reason, "string");
  assert.match(String(firstStop.reason), /host-1#lane:worker1/);
  assert.deepEqual(Object.keys(firstStop).sort(), ["decision", "reason"]);

  // Second trigger for the same send_job_id returns allow (anti-loop)
  const secondStop = runGuardHook("stop", {
    conversationId: "host-1",
    terminationReason: "NO_TOOL_CALL",
    fullyIdle: true,
    continuationActive: false,
  }, env);
  assert.deepEqual(secondStop, { decision: "allow" });

  // After code review clears gate, a new stop check returns allow
  guardStore.recordSendCompleted("host-1#lane:worker1", {
    sendJobId: "send-lane-2",
    cwd: SYNTHETIC_REPO,
    changedSourceFiles: [fileA],
  });
  guardStore.clearCodeReviewGate("host-1#lane:worker1", {
    cwd: SYNTHETIC_REPO,
    coversAll: true,
  });
  assert.deepEqual(
    runGuardHook("stop", {
      conversationId: "host-1",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    }, env),
    { decision: "allow" },
  );
});

test("PreToolUse blocks traversal/symlink exemption bypasses, cross-workspace closeout, and preserves sibling-dir review gates", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const workDir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-sec-")),
  );
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const pkgA = path.join(workDir, "pkg-a");
  const pkgB = path.join(workDir, "pkg-b");
  const otherRepo = path.join(workDir, "other-repo");
  fs.mkdirSync(path.join(pkgA, ".agent-tmp"), { recursive: true });
  fs.mkdirSync(pkgB, { recursive: true });
  fs.mkdirSync(otherRepo, { recursive: true });
  const srcMain = path.join(pkgA, "main.ts");
  const srcB = path.join(pkgB, "helper.ts");
  const srcOther = path.join(otherRepo, "evil.ts");
  const docLink = path.join(pkgA, "README.md");
  fs.writeFileSync(srcMain, "export const m = 1;\n");
  fs.writeFileSync(srcB, "export const h = 1;\n");
  fs.writeFileSync(srcOther, "export const e = 1;\n");
  fs.symlinkSync(srcMain, docLink);

  // Traversal out of .agent-tmp into managed source must be denied
  const traversal = runGuardHook("pre-tool", {
    conversationId: "conv-sec",
    cwd: pkgA,
    lastUserInput: "turn-sec",
    toolName: "write_file",
    args: { Path: path.join(pkgA, ".agent-tmp", "..", "main.ts"), Content: "x\n" },
  }, env);
  assert.equal(traversal.decision, "deny");

  // Doc-named symlink pointing to managed source must be denied
  const symlinkBypass = runGuardHook("pre-tool", {
    conversationId: "conv-sec",
    cwd: pkgA,
    lastUserInput: "turn-sec",
    toolName: "write_file",
    args: { Path: docLink, Content: "x\n" },
  }, env);
  assert.equal(symlinkBypass.decision, "deny");

  // Closeout window from pkg-a must not authorize edits in other-repo
  const guardStore = new GuardStore(guardDir);
  guardStore.recordSendCompleted("conv-cw", {
    sendJobId: "send-pkg-a",
    cwd: pkgA,
    repoRoot: workDir,
    changedSourceFiles: [srcMain],
  });
  const crossWs = runGuardHook("pre-tool", {
    conversationId: "conv-cw",
    cwd: otherRepo,
    toolName: "edit_file",
    args: { Path: srcOther, Target: "1", Replacement: "2" },
  }, env);
  assert.equal(crossWs.decision, "deny");

  // Consecutive sends in sibling subdirs of the same repo preserve both pending files
  guardStore.recordSendCompleted("conv-cw", {
    sendJobId: "send-pkg-b",
    cwd: pkgB,
    repoRoot: workDir,
    changedSourceFiles: [srcB],
  });
  const partial = guardStore.clearCodeReviewGate("conv-cw", {
    cwd: pkgA,
    repoRoot: workDir,
    reviewedPaths: [srcMain],
    coversAll: false,
  });
  assert.equal(partial.cleared, false);
  assert.deepEqual(partial.remaining, [canonicalizeGuardPath(srcB)]);
});

test("orchestration-guard does not steal an old live lock and safely reclaims a dead lock", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  fs.mkdirSync(guardDir, { recursive: true });
  const guardStore = new GuardStore(guardDir);
  const lockFile = `${guardStore.fileFor("conv-lock")}.lock`;
  const liveToken = "live-owner-token";
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: liveToken }));
  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(lockFile, oldTime, oldTime);

  // Guard hook must fail open rather than stealing a live process's lock even when older than 30s
  const blocked = runGuardHook("pre-tool", {
    conversationId: "conv-lock",
    cwd: SYNTHETIC_REPO,
    lastUserInput: "t1",
    toolName: "exit_plan_mode",
    args: { plan: "[DIRECT_PATCH: src/a.ts]" },
  }, env);
  assert.equal(blocked.decision, "allow");
  assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).token, liveToken);

  // Dead PID stale lock is reclaimed safely and direct_patch is written
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, token: "dead-token" }));
  const reclaimed = runGuardHook("pre-tool", {
    conversationId: "conv-lock",
    cwd: SYNTHETIC_REPO,
    lastUserInput: "t2",
    toolName: "exit_plan_mode",
    args: { plan: "[DIRECT_PATCH: src/a.ts]" },
  }, env);
  assert.equal(reclaimed.decision, "allow");
  assert.equal(guardStore.get("conv-lock")?.direct_patch?.allowed_files.length, 1);
  assert.equal(fs.existsSync(lockFile), false);
});

test("cross-lane closeout window binds turn_key via worker_send PreToolUse and strictly enforces turn and repo scope", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const workDir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-w2-lane-")),
  );
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const laneRepo = path.join(workDir, "lane-repo");
  const otherRepo = path.join(workDir, "other-repo");
  fs.mkdirSync(path.join(laneRepo, "src"), { recursive: true });
  fs.mkdirSync(path.join(otherRepo, "src"), { recursive: true });
  const laneFileA = path.join(laneRepo, "src", "a.ts");
  const otherFile = path.join(otherRepo, "src", "other.ts");
  fs.writeFileSync(laneFileA, "export const a = 1;\n");
  fs.writeFileSync(otherFile, "export const o = 1;\n");

  const guardStore = new GuardStore(guardDir);
  const hostId = "host-w2";
  const laneId = `${hostId}#lane:feat1`;

  // 1. PreToolUse for mcp_kettu_call_kettu_tool worker_send records turn_key on host AND lane state
  const preSend = runGuardHook("pre-tool", {
    conversationId: hostId,
    cwd: laneRepo,
    lastUserInput: "turn-1-fix",
    toolName: "mcp_kettu_call_kettu_tool",
    args: {
      server: "commandcodex",
      tool: "worker_send",
      arguments: { cwd: laneRepo, message: "implement", lane: "feat1" },
    },
  }, env);
  assert.deepEqual(preSend, { decision: "allow" });
  const hostState = guardStore.get(hostId);
  const laneStateAfterSend = guardStore.get(laneId);
  assert.ok(hostState?.turn_key);
  assert.equal(laneStateAfterSend?.turn_key, hostState.turn_key);

  // 2. recordSendCompleted persists turn_key on lane closeout_window
  guardStore.recordSendCompleted(laneId, {
    sendJobId: "send-lane-w2",
    cwd: laneRepo,
    changedSourceFiles: [laneFileA],
  });
  assert.equal(guardStore.get(laneId)?.closeout_window?.turn_key, hostState.turn_key);

  // 3. Cross-repo host edit_file is denied
  const crossRepoEdit = runGuardHook("pre-tool", {
    conversationId: hostId,
    cwd: otherRepo,
    lastUserInput: "turn-1-fix",
    toolName: "edit_file",
    args: { Path: otherFile, Target: "1", Replacement: "2" },
  }, env);
  assert.equal(crossRepoEdit.decision, "deny");

  // 4. Same-turn host edit_file inside laneRepo inherits lane closeout_window and sets require_review on lane gate
  const sameTurnEdit = runGuardHook("pre-tool", {
    conversationId: hostId,
    cwd: laneRepo,
    lastUserInput: "turn-1-fix",
    toolName: "edit_file",
    args: { Path: laneFileA, Target: "1", Replacement: "2" },
  }, env);
  assert.deepEqual(sameTurnEdit, { decision: "allow" });
  assert.equal(
    (guardStore.get(laneId)?.code_review_gate as { require_review?: boolean } | undefined)?.require_review,
    true,
  );

  // Stop hook catches the lane review gate (even on repeated trigger while require_review is true)
  const stop1 = runGuardHook("stop", {
    conversationId: hostId,
    terminationReason: "NO_TOOL_CALL",
    fullyIdle: true,
    continuationActive: false,
  }, env);
  assert.equal(stop1.decision, "continue");
  assert.match(String(stop1.reason), /host-w2#lane:feat1/);
  const stop2 = runGuardHook("stop", {
    conversationId: hostId,
    terminationReason: "NO_TOOL_CALL",
    fullyIdle: true,
    continuationActive: false,
  }, env);
  assert.equal(stop2.decision, "continue");

  // 5. Next turn with new lastUserInput strictly denies inheriting previous turn's lane closeout_window
  const nextTurnEdit = runGuardHook("pre-tool", {
    conversationId: hostId,
    cwd: laneRepo,
    lastUserInput: "turn-2-unrelated",
    toolName: "edit_file",
    args: { Path: laneFileA, Target: "2", Replacement: "3" },
  }, env);
  assert.equal(nextTurnEdit.decision, "deny");

  // 6. Bare lane closeout_window without turn_key is denied when host edit carries lastUserInput
  const bareLaneId = `${hostId}#lane:bare`;
  guardStore.recordSendCompleted(bareLaneId, {
    sendJobId: "send-bare",
    cwd: laneRepo,
    changedSourceFiles: [laneFileA],
  });
  const bareFile = guardStore.fileFor(bareLaneId);
  const bareState = JSON.parse(fs.readFileSync(bareFile, "utf8")) as {
    turn_key?: string;
    closeout_window: { turn_key?: string };
  };
  delete bareState.turn_key;
  delete bareState.closeout_window.turn_key;
  fs.writeFileSync(bareFile, JSON.stringify(bareState, null, 2));

  const bareEdit = runGuardHook("pre-tool", {
    conversationId: hostId,
    cwd: laneRepo,
    lastUserInput: "turn-3-check",
    toolName: "edit_file",
    args: { Path: laneFileA, Target: "2", Replacement: "4" },
  }, env);
  assert.equal(bareEdit.decision, "deny");

  // 7. Missing or empty lastUserInput denies cross-lane inheritance even with valid lane closeout_window
  const keyedLaneId = `${hostId}#lane:keyed`;
  guardStore.recordSendCompleted(keyedLaneId, {
    sendJobId: "send-keyed",
    cwd: laneRepo,
    changedSourceFiles: [laneFileA],
  });
  const missingInputWithKeyed = runGuardHook("pre-tool", {
    conversationId: hostId,
    cwd: laneRepo,
    toolName: "edit_file",
    args: { Path: laneFileA, Target: "2", Replacement: "5" },
  }, env);
  assert.equal(missingInputWithKeyed.decision, "deny");

  const emptyInputWithBare = runGuardHook("pre-tool", {
    conversationId: hostId,
    cwd: laneRepo,
    lastUserInput: "   ",
    toolName: "edit_file",
    args: { Path: laneFileA, Target: "2", Replacement: "6" },
  }, env);
  assert.equal(emptyInputWithBare.decision, "deny");
});

test("recordSendCompleted preserves require_review=true across same-workspace merges until cleared", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const workDir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-w2-reqrev-")),
  );
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const fileA = path.join(workDir, "src", "a.ts");
  const fileB = path.join(workDir, "src", "b.ts");
  fs.mkdirSync(path.dirname(fileA), { recursive: true });
  fs.writeFileSync(fileA, "export const a = 1;\n");
  fs.writeFileSync(fileB, "export const b = 1;\n");

  const guardStore = new GuardStore(guardDir);
  const convId = "conv-reqrev";
  guardStore.recordSendCompleted(convId, {
    sendJobId: "send-1",
    cwd: workDir,
    changedSourceFiles: [fileA],
  });
  const closeoutEdit = runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: workDir,
    toolName: "edit_file",
    args: { Path: fileA, Target: "1", Replacement: "2" },
  }, env);
  assert.deepEqual(closeoutEdit, { decision: "allow" });
  assert.equal(
    (guardStore.get(convId)?.code_review_gate as { require_review?: boolean } | undefined)?.require_review,
    true,
  );

  // Subsequent same-workspace send merges fileB and MUST keep require_review=true
  guardStore.recordSendCompleted(convId, {
    sendJobId: "send-2",
    cwd: workDir,
    changedSourceFiles: [fileB],
  });
  assert.equal(
    (guardStore.get(convId)?.code_review_gate as { require_review?: boolean } | undefined)?.require_review,
    true,
  );

  const stop1 = runGuardHook("stop", {
    conversationId: convId,
    terminationReason: "NO_TOOL_CALL",
    fullyIdle: true,
    continuationActive: false,
  }, env);
  assert.equal(stop1.decision, "continue");
  const stop2 = runGuardHook("stop", {
    conversationId: convId,
    terminationReason: "NO_TOOL_CALL",
    fullyIdle: true,
    continuationActive: false,
  }, env);
  assert.equal(stop2.decision, "continue");

  guardStore.clearCodeReviewGate(convId, { cwd: workDir, coversAll: true });
  assert.deepEqual(
    runGuardHook("stop", {
      conversationId: convId,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    }, env),
    { decision: "allow" },
  );
});

test("direct_patch grants 80+5 line quota for JS/Java/ObjC test files and keeps 50+5 for non-test files", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const workDir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-w2-testquota-")),
  );
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const makeLines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");
  const testPaths = [
    path.join(workDir, "scripts", "run-wave5a-tests.mjs"),
    path.join(workDir, "app", "src", "test", "java", "FooTest.java"),
    path.join(workDir, "ElectronicHealthTests", "BarTests.m"),
  ];
  const nonTestPaths = [
    path.join(workDir, "src", "latest.ts"),
    path.join(workDir, "src", "contest.java"),
  ];

  for (const p of testPaths) assert.equal(isManagedTestFile(p), true, `expected test file: ${p}`);
  for (const p of nonTestPaths) assert.equal(isManagedTestFile(p), false, `expected non-test file: ${p}`);

  const guardStore = new GuardStore(guardDir);
  for (let i = 0; i < testPaths.length; i++) {
    const file = testPaths[i];
    const conv = `conv-test-quota-${i}`;
    const dp = guardStore.grantDirectPatch(conv, workDir, [file]);
    assert.equal(dp.direct_patch?.max_lines, 80);

    const ok75 = runGuardHook("pre-tool", {
      conversationId: conv,
      cwd: workDir,
      lastUserInput: `turn-t-${i}`,
      toolName: "write_file",
      args: { Path: file, Content: makeLines(75) },
    }, env);
    assert.deepEqual(ok75, { decision: "allow" }, `75 lines should pass for ${file}`);

    const convDeny = `conv-test-quota-deny-${i}`;
    guardStore.grantDirectPatch(convDeny, workDir, [file]);
    const deny90 = runGuardHook("pre-tool", {
      conversationId: convDeny,
      cwd: workDir,
      lastUserInput: `turn-td-${i}`,
      toolName: "write_file",
      args: { Path: file, Content: makeLines(90) },
    }, env);
    assert.equal(deny90.decision, "deny", `90 lines should be denied for ${file}`);
    assert.match(String(deny90.reason), /80\+5 buffer/);
  }

  for (let i = 0; i < nonTestPaths.length; i++) {
    const file = nonTestPaths[i];
    const conv = `conv-src-quota-${i}`;
    const dp = guardStore.grantDirectPatch(conv, workDir, [file]);
    assert.equal(dp.direct_patch?.max_lines, 50);

    const deny75 = runGuardHook("pre-tool", {
      conversationId: conv,
      cwd: workDir,
      lastUserInput: `turn-s-${i}`,
      toolName: "write_file",
      args: { Path: file, Content: makeLines(75) },
    }, env);
    assert.equal(deny75.decision, "deny", `75 lines should be denied for non-test ${file}`);
    assert.match(String(deny75.reason), /50\+5 buffer/);
  }
});

test("Stop hook auto-reattaches unwatched WaitBridge jobs up to 2 times, honors live waiters, and rejects symlink wait.mjs", async (t) => {
  const { env, runsDir, waitDir } = createGuardEnv(t);
  const bridge = new WaitBridge(waitDir);
  t.after(() => bridge.close());

  const makeMeta = (jobId: string, convId: string): JobMeta => ({
    job_id: jobId,
    worker: "codex",
    kind: "send",
    status: "running",
    cwd: SYNTHETIC_REPO,
    conversation_id: convId,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    owner_pid: process.pid,
    phase: "executing",
    permission_mode: "workspace-write",
    read_only: false,
    turn_number: 1,
    reconnect_count: 0,
  });

  const writeRunningJob = (jobId: string, convId: string) => {
    const jobDir = path.join(runsDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const meta = makeMeta(jobId, convId);
    fs.writeFileSync(path.join(jobDir, "meta.json"), JSON.stringify(meta));
    bridge.writeRunning(meta);
    return meta;
  };

  const stopCall = (conversationId: string) =>
    runGuardHook("stop", {
      conversationId,
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      continuationActive: false,
    }, env);

  // (a) Unwatched #lane job: first 2 Stop calls return continue with wait.mjs command, 3rd returns allow
  const laneJobId = "job-unwatched-lane";
  writeRunningJob(laneJobId, "host-wait#lane:bg1");
  const s1 = stopCall("host-wait");
  assert.equal(s1.decision, "continue");
  assert.match(String(s1.reason), /wait\.mjs/);
  assert.match(String(s1.reason), new RegExp(laneJobId));
  const s2 = stopCall("host-wait");
  assert.equal(s2.decision, "continue");
  assert.match(String(s2.reason), new RegExp(laneJobId));
  const s3 = stopCall("host-wait");
  assert.deepEqual(s3, { decision: "allow" });

  // Finish lane job so subsequent checks focus on the next job
  fs.writeFileSync(path.join(runsDir, laneJobId, "meta.json"), JSON.stringify({ ...makeMeta(laneJobId, "host-wait#lane:bg1"), status: "completed" }));
  bridge.writeTerminal({ ...makeMeta(laneJobId, "host-wait#lane:bg1"), status: "completed" } as never);

  // (b) Live wait.mjs creates waiter file and suppresses Stop; terminal exit cleans up waiter file
  const watchedJobId = "job-watched-live";
  writeRunningJob(watchedJobId, "host-wait");
  const waitScript = path.join(waitDir, "wait.mjs");
  const waitersDir = path.join(waitDir, "waiters");
  const waitProc = spawn(process.execPath, [waitScript, watchedJobId], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => { try { waitProc.kill("SIGKILL"); } catch {} });
  const waitFile = path.join(waitersDir, `${watchedJobId}-${waitProc.pid}.json`);
  const waitDeadline = Date.now() + 3000;
  while (!fs.existsSync(waitFile) && Date.now() < waitDeadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(fs.existsSync(waitFile), "expected waiter file while wait.mjs is running");
  assert.deepEqual(stopCall("host-wait"), { decision: "allow" });

  const exited = new Promise<number | null>((resolve) => waitProc.once("exit", (code) => resolve(code)));
  fs.writeFileSync(path.join(runsDir, watchedJobId, "meta.json"), JSON.stringify({ ...makeMeta(watchedJobId, "host-wait"), status: "completed" }));
  bridge.writeTerminal({ ...makeMeta(watchedJobId, "host-wait"), status: "completed" } as never);
  assert.equal(await exited, 0);
  assert.equal(fs.existsSync(waitFile), false, "waiter file must be removed on terminal exit");

  // SIGKILL leaves orphan waiter file; dead PID must trigger continue again
  const orphanJobId = "job-orphan-waiter";
  writeRunningJob(orphanJobId, "host-wait");
  const orphanProc = spawn(process.execPath, [waitScript, orphanJobId], { stdio: "ignore" });
  const orphanWaitFile = path.join(waitersDir, `${orphanJobId}-${orphanProc.pid}.json`);
  const orphanDeadline = Date.now() + 3000;
  while (!fs.existsSync(orphanWaitFile) && Date.now() < orphanDeadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(fs.existsSync(orphanWaitFile));
  const orphanExited = new Promise<void>((resolve) => orphanProc.once("exit", () => resolve()));
  orphanProc.kill("SIGKILL");
  await orphanExited;
  assert.ok(fs.existsSync(orphanWaitFile), "SIGKILL leaves orphan waiter file");
  const afterKill = stopCall("host-wait");
  assert.equal(afterKill.decision, "continue");
  assert.match(String(afterKill.reason), new RegExp(orphanJobId));

  fs.writeFileSync(path.join(runsDir, orphanJobId, "meta.json"), JSON.stringify({ ...makeMeta(orphanJobId, "host-wait"), status: "completed" }));
  bridge.writeTerminal({ ...makeMeta(orphanJobId, "host-wait"), status: "completed" } as never);

  // (b2) Relative COMMANDCODEX_WAIT_DIR resolves to an absolute wait.mjs path in await_command
  const relJobId = "job-relative-wait-dir";
  writeRunningJob(relJobId, "host-rel");
  const relWaitDir = path.relative(process.cwd(), waitDir);
  const relRes = runGuardHook("stop", {
    conversationId: "host-rel",
    terminationReason: "NO_TOOL_CALL",
    fullyIdle: true,
    continuationActive: false,
  }, { ...env, COMMANDCODEX_WAIT_DIR: relWaitDir });
  assert.equal(relRes.decision, "continue");
  assert.ok(String(relRes.reason).includes(path.resolve(waitDir, "wait.mjs")), `expected absolute wait.mjs path, got: ${String(relRes.reason)}`);
  fs.writeFileSync(path.join(runsDir, relJobId, "meta.json"), JSON.stringify({ ...makeMeta(relJobId, "host-rel"), status: "completed" }));
  bridge.writeTerminal({ ...makeMeta(relJobId, "host-rel"), status: "completed" } as never);

  // (c) Symlink wait.mjs fails trust check and returns allow without emitting await_command
  const symJobId = "job-symlink-wait";
  writeRunningJob(symJobId, "host-wait");
  const realTarget = path.join(waitDir, "real-wait.mjs");
  fs.renameSync(waitScript, realTarget);
  fs.symlinkSync(realTarget, waitScript);
  assert.deepEqual(stopCall("host-wait"), { decision: "allow" });
});

test("review rework lock blocks local edits/direct_patch/exit_plan_mode, survives parse errors, and clears only on valid review or same-workspace send", async (t) => {
  let reply = "ok";
  const driver = createFakeDriver("mock-rework", () => reply);
  const { manager, guardStore, guardEnv, repoDir } = createManagerEnv(t, driver);
  const env = guardEnv.env;
  const fileA = canonicalizeGuardPath("src/a.ts", repoDir);
  const convId = "conv-rw";

  guardStore.recordSendCompleted(convId, {
    sendJobId: "send-rw-1",
    cwd: repoDir,
    changedSourceFiles: [fileA],
  });
  reply = JSON.stringify({
    verdict: "REQUEST_CHANGES",
    summary: "blocking issue",
    findings: [{ severity: "high", file: "src/a.ts", line: 1, issue: "fix it", in_scope: true }],
  });
  const rev = await manager.review({ conversationId: convId, cwd: repoDir, target: "code", waitSeconds: 10 });
  assert.equal(rev.status, "completed");
  const revState = guardStore.get(convId);
  assert.equal(revState?.review_rework_required?.review_job_id, rev.job_id);
  assert.equal(revState?.review_rework_required?.blocking_count, 1);
  assert.equal(revState?.closeout_window, undefined);
  assert.match(String(rev.hint ?? ""), /\[Review rework\]/);

  const blockedEdit = runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: repoDir,
    toolName: "edit_file",
    args: { Path: fileA, Target: "1", Replacement: "2" },
  }, env);
  assert.equal(blockedEdit.decision, "deny");
  assert.match(String(blockedEdit.reason), /requested changes.*worker_send/);

  assert.throws(
    () => guardStore.grantDirectPatch(convId, repoDir, [fileA]),
    /Cannot grant direct_patch while code review/,
  );
  const blockedPlan = runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: repoDir,
    toolName: "exit_plan_mode",
    args: { plan: "[DIRECT_PATCH: src/a.ts]" },
  }, env);
  assert.equal(blockedPlan.decision, "deny");

  // Different-workspace direct_patch grant keeps the active review rework lock.
  const otherRepo = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-rw-other-")),
  );
  t.after(() => fs.rmSync(otherRepo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(otherRepo, "src"), { recursive: true });
  const otherFile = path.join(otherRepo, "src", "c.ts");
  fs.writeFileSync(otherFile, "export const c = 1;\n");
  const otherGrant = guardStore.grantDirectPatch(convId, otherRepo, [otherFile], "worker_session", 50);
  assert.equal(otherGrant.review_rework_required?.review_job_id, rev.job_id);
  assert.deepEqual(otherGrant.direct_patch?.allowed_files, [otherFile]);

  // Cross-lane active review rework blocks host edits and exit_plan_mode direct_patch without any closeout window.
  const laneHost = "conv-rw-lane-host";
  guardStore.recordReviewChangesRequested(`${laneHost}#lane:w2`, {
    reviewJobId: "rev-lane-w2",
    cwd: repoDir,
    repoRoot: repoDir,
    blockingCount: 2,
  });
  const laneHostEdit = runGuardHook("pre-tool", {
    conversationId: laneHost,
    cwd: repoDir,
    toolName: "edit_file",
    args: { Path: fileA, Target: "1", Replacement: "2" },
  }, env);
  assert.equal(laneHostEdit.decision, "deny");
  assert.match(String(laneHostEdit.reason), /rev-lane-w2/);
  const laneHostPlan = runGuardHook("pre-tool", {
    conversationId: laneHost,
    cwd: repoDir,
    toolName: "exit_plan_mode",
    args: { plan: "[DIRECT_PATCH: src/a.ts]" },
  }, env);
  assert.equal(laneHostPlan.decision, "deny");

  // parse_error and INCOMPLETE reviews must not clear the rework lock.
  reply = "not valid json";
  await manager.review({ conversationId: convId, cwd: repoDir, target: "code", waitSeconds: 10 });
  assert.equal(guardStore.get(convId)?.review_rework_required?.review_job_id, rev.job_id);
  reply = JSON.stringify({ verdict: "INCOMPLETE", summary: "need more", findings: [] });
  await manager.review({ conversationId: convId, cwd: repoDir, target: "code", waitSeconds: 10 });
  assert.equal(guardStore.get(convId)?.review_rework_required?.review_job_id, rev.job_id);

  // Valid APPROVE clears the lock.
  reply = JSON.stringify({ verdict: "APPROVE", summary: "ok", findings: [] });
  await manager.review({ conversationId: convId, cwd: repoDir, target: "code", waitSeconds: 10 });
  assert.equal(guardStore.get(convId)?.review_rework_required, undefined);

  // Same-workspace send clears the lock as well.
  reply = JSON.stringify({
    verdict: "REQUEST_CHANGES",
    summary: "one blocking",
    findings: [{ severity: "critical", file: "src/a.ts", line: 1, issue: "bug", in_scope: true }],
  });
  await manager.review({ conversationId: convId, cwd: repoDir, target: "code", waitSeconds: 10 });
  assert.ok(guardStore.get(convId)?.review_rework_required);
  guardStore.recordSendCompleted(convId, {
    sendJobId: "send-rw-2",
    cwd: repoDir,
    changedSourceFiles: [fileA],
  });
  assert.equal(guardStore.get(convId)?.review_rework_required, undefined);
  assert.ok(guardStore.get(convId)?.closeout_window);

  // copyForTransfer migrates active review_rework_required but not read_budget/turn_context_guard/context_hygiene.
  const srcConv = "conv-transfer-rw-src";
  guardStore.recordReviewChangesRequested(srcConv, {
    reviewJobId: "rev-transfer",
    cwd: repoDir,
    repoRoot: repoDir,
    blockingCount: 3,
  });
  const srcFile = guardStore.fileFor(srcConv);
  const srcState = JSON.parse(fs.readFileSync(srcFile, "utf8"));
  srcState.read_budget = { calls: 1, lines: 10, unique_files: [fileA], updated_at: new Date().toISOString() };
  srcState.turn_context_guard = { turn_start_tokens: 1000, warned_delta: false, updated_at: new Date().toISOString() };
  srcState.context_hygiene = { last_warned_host_tokens: 190000, updated_at: new Date().toISOString() };
  fs.writeFileSync(srcFile, JSON.stringify(srcState, null, 2));
  const copied = guardStore.copyForTransfer(srcConv, "conv-transfer-rw-dst");
  assert.equal(copied.copied, true);
  const dstState = guardStore.get("conv-transfer-rw-dst");
  assert.equal(dstState?.review_rework_required?.review_job_id, "rev-transfer");
  assert.equal(dstState?.read_budget, undefined);
  assert.equal(dstState?.turn_context_guard, undefined);
  assert.equal(dstState?.context_hygiene, undefined);
});

test("exhausted closeout windows persist across turn changes and block direct_patch and exit_plan_mode for host and lanes", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const store = new GuardStore(guardDir);
  const repoCwd = "/synthetic/exhausted-repo";
  const fileA = `${repoCwd}/src/a.ts`;
  const convId = "conv-exhausted";
  store.recordSendCompleted(convId, {
    sendJobId: "send-exhausted-1",
    cwd: repoCwd,
    changedSourceFiles: [fileA],
  });
  const overLong = Array.from({ length: 26 }, (_, i) => `line ${i}`).join("\n");
  const exceed = runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: repoCwd,
    lastUserInput: "turn-ex-1",
    toolName: "write_file",
    args: { Path: fileA, Content: overLong },
  }, env);
  assert.equal(exceed.decision, "deny");
  assert.match(String(exceed.reason), /worker_send/);
  assert.doesNotMatch(String(exceed.reason), /obtain a direct_patch ticket/);
  assert.equal(store.get(convId)?.closeout_window?.exhausted, true);
  assert.throws(
    () => store.grantDirectPatch(convId, repoCwd, [fileA]),
    /Post-send closeout window was already exhausted/,
  );
  const planBlocked = runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: repoCwd,
    lastUserInput: "turn-ex-1",
    toolName: "exit_plan_mode",
    args: { plan: "[DIRECT_PATCH: src/a.ts]" },
  }, env);
  assert.equal(planBlocked.decision, "deny");

  // New turn_key must not drop the exhausted evidence and must keep blocking.
  const nextTurn = runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: repoCwd,
    lastUserInput: "turn-ex-2",
    toolName: "edit_file",
    args: { Path: fileA, Target: "a", Replacement: "b" },
  }, env);
  assert.equal(nextTurn.decision, "deny");
  const afterNext = store.get(convId);
  assert.equal(afterNext?.closeout_window?.exhausted, true);
  assert.notEqual(afterNext?.closeout_window?.turn_key, afterNext?.turn_key);
  assert.throws(
    () => store.grantDirectPatch(convId, repoCwd, [fileA]),
    /already exhausted/,
  );

  // Cross-lane exhausted closeout blocks host direct_patch and exit_plan_mode.
  const hostId = "conv-ex-lane-host";
  const laneId = `${hostId}#lane:feat`;
  store.recordSendCompleted(laneId, {
    sendJobId: "send-lane-exhausted",
    cwd: repoCwd,
    changedSourceFiles: [fileA],
  });
  const laneFile = store.fileFor(laneId);
  const laneState = JSON.parse(fs.readFileSync(laneFile, "utf8"));
  laneState.closeout_window.exhausted = true;
  laneState.closeout_window.turn_key = "old-lane-turn";
  fs.writeFileSync(laneFile, JSON.stringify(laneState, null, 2));
  assert.throws(
    () => store.grantDirectPatch(hostId, repoCwd, [fileA]),
    /already exhausted/,
  );
  const hostPlan = runGuardHook("pre-tool", {
    conversationId: hostId,
    cwd: repoCwd,
    lastUserInput: "host-turn",
    toolName: "exit_plan_mode",
    args: { plan: "[DIRECT_PATCH: src/a.ts]" },
  }, env);
  assert.equal(hostPlan.decision, "deny");
});

test("invoke_subagent research defaults to flash overwrite while preserving all original args", (t) => {
  const { env } = createGuardEnv(t);
  const baseArgs = { TypeName: "research", Prompt: "inspect code", Role: "explorer", Extra: { k: 1 } };
  const implicit = runGuardHook("pre-tool", {
    conversationId: "conv-sub-1",
    toolName: "invoke_subagent",
    args: baseArgs,
  }, env);
  assert.deepEqual(implicit, {
    decision: "allow",
    overwrite: { ...baseArgs, Model: "flash" },
  });
  const inherit = runGuardHook("pre-tool", {
    toolName: "invoke_subagent",
    args: { ...baseArgs, Model: "inherit" },
  }, env);
  assert.deepEqual(inherit, {
    decision: "allow",
    overwrite: { ...baseArgs, Model: "flash" },
  });
  const empty = runGuardHook("pre-tool", {
    toolName: "invoke_subagent",
    args: { ...baseArgs, Model: "  " },
  }, env);
  assert.deepEqual(empty, {
    decision: "allow",
    overwrite: { ...baseArgs, Model: "flash" },
  });
  const explicit = runGuardHook("pre-tool", {
    toolName: "invoke_subagent",
    args: { ...baseArgs, Model: "pro" },
  }, env);
  assert.deepEqual(explicit, { decision: "allow" });
  const disabled = runGuardHook("pre-tool", {
    toolName: "invoke_subagent",
    args: baseArgs,
  }, { ...env, COMMANDCODEX_READ_GUARD: "off" });
  assert.deepEqual(disabled, { decision: "allow" });
});

test("read_file guard blocks oversized output.txt and wide reads, exempts media/rules/artifacts, and enforces turn budgets", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const guardStore = new GuardStore(guardDir);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-read-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const writeBig = (rel: string, size: number) => {
    const full = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "x".repeat(size));
    return full;
  };

  const outputTxt = writeBig(".system_generated/steps/step1/output.txt", 12_000);
  const outputNoSlice = runGuardHook("pre-tool", {
    conversationId: "rf-output-1",
    cwd: workspace,
    toolName: "read_file",
    args: { Path: outputTxt },
  }, env);
  assert.equal(outputNoSlice.decision, "deny");
  assert.match(String(outputNoSlice.reason), /output\.txt/);
  const outputSlice = runGuardHook("pre-tool", {
    conversationId: "rf-output-2",
    cwd: workspace,
    toolName: "read_file",
    args: { Path: outputTxt, StartLine: 1, EndLine: 100 },
  }, env);
  assert.equal(outputSlice.decision, "allow");

  const bigLines = Array.from({ length: 600 }, (_, i) => `export const v${i} = "${"y".repeat(40)}";`).join("\n");
  const bigTs = path.join(workspace, "src", "big.ts");
  fs.mkdirSync(path.dirname(bigTs), { recursive: true });
  fs.writeFileSync(bigTs, bigLines);
  assert.ok(fs.statSync(bigTs).size > 20_480);
  const wide = runGuardHook("pre-tool", {
    conversationId: "rf-wide-1",
    cwd: workspace,
    toolName: "read_file",
    args: { Path: bigTs },
  }, env);
  assert.equal(wide.decision, "deny");
  const sliceOk = runGuardHook("pre-tool", {
    conversationId: "rf-wide-2",
    cwd: workspace,
    toolName: "read_file",
    args: { Path: bigTs, StartLine: 1, EndLine: 200 },
  }, env);
  assert.equal(sliceOk.decision, "allow");
  const sliceTooBig = runGuardHook("pre-tool", {
    conversationId: "rf-wide-3",
    cwd: workspace,
    toolName: "read_file",
    args: { Path: bigTs, StartLine: 1, EndLine: 300 },
  }, env);
  assert.equal(sliceTooBig.decision, "deny");

  const exemptPaths = [
    writeBig("photo.png", 30_000),
    writeBig("doc.pdf", 30_000),
    writeBig("SKILL.md", 30_000),
    writeBig("AGENTS.md", 30_000),
    writeBig(".gemini/config/plugins/plugin.ts", 30_000),
    writeBig(".commandcodex/config.json", 30_000),
  ];
  const artifactDir = path.join(workspace, "artifacts");
  exemptPaths.push(writeBig("artifacts/report.json", 30_000));
  for (const target of exemptPaths) {
    const res = runGuardHook("pre-tool", {
      conversationId: "rf-exempt",
      cwd: workspace,
      artifactDirectoryPath: artifactDir,
      toolName: "read_file",
      args: { Path: target },
    }, env);
    assert.deepEqual(res, { decision: "allow" }, `${target} should be exempt`);
  }
  assert.equal(guardStore.get("rf-exempt"), undefined);
  const artifactOutput = writeBig("artifacts/.system_generated/steps/2/output.txt", 15_000);
  const artifactOutputBlocked = runGuardHook("pre-tool", {
    conversationId: "rf-artifact-output",
    cwd: workspace,
    artifactDirectoryPath: artifactDir,
    toolName: "read_file",
    args: { Path: artifactOutput },
  }, env);
  assert.equal(artifactOutputBlocked.decision, "deny");

  // 8 calls per turn succeeds; 9th denied; new turn resets budget.
  const smallPath = path.join(workspace, "small.txt");
  fs.writeFileSync(smallPath, Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n"));
  for (let i = 0; i < 8; i++) {
    const res = runGuardHook("pre-tool", {
      conversationId: "rf-calls",
      cwd: workspace,
      lastUserInput: "same-turn",
      toolName: "read_file",
      args: { Path: smallPath },
    }, env);
    assert.equal(res.decision, "allow", `call ${i + 1} should be allowed`);
  }
  const ninth = runGuardHook("pre-tool", {
    conversationId: "rf-calls",
    cwd: workspace,
    lastUserInput: "same-turn",
    toolName: "read_file",
    args: { Path: smallPath },
  }, env);
  assert.equal(ninth.decision, "deny");
  assert.match(String(ninth.reason), /budget exceeded/);
  const nextTurn = runGuardHook("pre-tool", {
    conversationId: "rf-calls",
    cwd: workspace,
    lastUserInput: "next-turn",
    toolName: "read_file",
    args: { Path: smallPath },
  }, env);
  assert.equal(nextTurn.decision, "allow");

  // 1600 lines per turn with calls disabled: eight 200-line slices fit, ninth exceeds.
  const lineEnv = { ...env, COMMANDCODEX_READ_GUARD_MAX_CALLS: "0" };
  for (let i = 0; i < 8; i++) {
    const res = runGuardHook("pre-tool", {
      conversationId: "rf-lines",
      cwd: workspace,
      lastUserInput: "lines-turn",
      toolName: "read_file",
      args: { Path: bigTs, StartLine: 1, EndLine: 200 },
    }, lineEnv);
    assert.equal(res.decision, "allow", `line slice ${i + 1} should be allowed`);
  }
  const lineNinth = runGuardHook("pre-tool", {
    conversationId: "rf-lines",
    cwd: workspace,
    lastUserInput: "lines-turn",
    toolName: "read_file",
    args: { Path: bigTs, StartLine: 1, EndLine: 200 },
  }, lineEnv);
  assert.equal(lineNinth.decision, "deny");

  const guardOff = runGuardHook("pre-tool", {
    conversationId: "rf-off",
    cwd: workspace,
    toolName: "read_file",
    args: { Path: bigTs },
  }, { ...env, COMMANDCODEX_READ_GUARD: "off" });
  assert.deepEqual(guardOff, { decision: "allow" });
  const modeOff = runGuardHook("pre-tool", {
    conversationId: "rf-mode-off",
    cwd: workspace,
    toolName: "read_file",
    args: { Path: bigTs },
  }, { ...env, COMMANDCODEX_GUARD_MODE: "off" });
  assert.deepEqual(modeOff, { decision: "allow" });
});

test("pre-invocation protocol always emits {} on non-injection and injects one turn delta warning", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const guardStore = new GuardStore(guardDir);
  const transcript = path.join(guardDir, "..", "pre-invocation-transcript.jsonl");
  const writeTokens = (tokens: number) => {
    fs.writeFileSync(transcript, `${JSON.stringify({
      type: "PLANNER_RESPONSE",
      input_tokens: tokens,
      cache_read_tokens: 0,
    })}\n`);
  };
  const invokeRaw = (raw: string, extraEnv: Record<string, string> = env) => {
    const res = spawnSync(process.execPath, [HOOK_SCRIPT, "pre-invocation"], {
      input: raw,
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, ...extraEnv },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "");
    return JSON.parse(res.stdout) as Record<string, unknown>;
  };
  const invokeInput = (input: Record<string, unknown>, extraEnv: Record<string, string> = env) =>
    invokeRaw(JSON.stringify(input), extraEnv);

  for (const raw of ["", "not json", "[]", "null"]) {
    const out = invokeRaw(raw);
    assert.deepEqual(out, {});
    assert.equal("decision" in out, false);
  }
  writeTokens(100_000);
  const baseInput = {
    conversationId: "conv-pi",
    lastUserInput: "turn one",
    invocationNum: 0,
    transcriptPath: transcript,
  };
  assert.deepEqual(invokeInput(baseInput, { ...env, COMMANDCODEX_GUARD_MODE: "off" }), {});
  assert.deepEqual(invokeInput(baseInput, { ...env, COMMANDCODEX_READ_GUARD: "off" }), {});

  assert.deepEqual(invokeInput(baseInput), {});
  const afterBaseline = guardStore.get("conv-pi");
  assert.equal(afterBaseline?.turn_context_guard?.turn_start_tokens, 100_000);
  assert.equal(afterBaseline?.turn_context_guard?.warned_delta, false);

  writeTokens(136_000);
  const warned = invokeInput({ ...baseInput, invocationNum: 1 });
  assert.equal("decision" in warned, false);
  assert.equal(warned.terminationBehavior, "");
  const steps = warned.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>;
  assert.equal(steps.length, 1);
  assert.match(String(steps[0]?.systemMessage?.systemMessage ?? ""), /Context Guard/);
  assert.equal(guardStore.get("conv-pi")?.turn_context_guard?.warned_delta, true);

  writeTokens(150_000);
  assert.deepEqual(invokeInput({ ...baseInput, invocationNum: 2 }), {});

  // New turn resets baseline and can warn again once.
  assert.deepEqual(invokeInput({ ...baseInput, lastUserInput: "turn two", invocationNum: 0 }), {});
  assert.equal(guardStore.get("conv-pi")?.turn_context_guard?.turn_start_tokens, 150_000);
  writeTokens(190_000);
  const warnedAgain = invokeInput({ ...baseInput, lastUserInput: "turn two", invocationNum: 1 });
  assert.equal(Array.isArray(warnedAgain.injectSteps), true);
  assert.equal((warnedAgain.injectSteps as unknown[]).length, 1);

  // No turn_key + invocationNum 0 resets baseline and clears read_budget.
  const noKeyConv = "conv-pi-nokey";
  const noKeyFile = guardStore.fileFor(noKeyConv);
  fs.writeFileSync(noKeyFile, JSON.stringify({
    conversation_id: noKeyConv,
    read_budget: { calls: 2, lines: 200, unique_files: [], updated_at: new Date().toISOString() },
    updated_at: new Date().toISOString(),
  }, null, 2));
  writeTokens(120_000);
  assert.deepEqual(invokeInput({
    conversationId: noKeyConv,
    invocationNum: 0,
    transcriptPath: transcript,
  }), {});
  const noKeyState = guardStore.get(noKeyConv);
  assert.equal(noKeyState?.read_budget, undefined);
  assert.equal(noKeyState?.turn_context_guard?.turn_start_tokens, 120_000);
  assert.equal(noKeyState?.turn_context_guard?.turn_key, undefined);

  // Disabled turn delta threshold returns {}.
  writeTokens(200_000);
  assert.deepEqual(invokeInput({
    conversationId: "conv-pi-disabled",
    lastUserInput: "turn",
    invocationNum: 0,
    transcriptPath: transcript,
  }, { ...env, COMMANDCODEX_TURN_DELTA_WARN_TOKENS: "0" }), {});
});

test("PreInvocation before read_file resets exhausted read_budget across consecutive turns", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-pi-rf-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const smallPath = path.join(workspace, "small.txt");
  fs.writeFileSync(smallPath, Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
  const transcript = path.join(workspace, "transcript.jsonl");
  fs.writeFileSync(transcript, `${JSON.stringify({
    type: "PLANNER_RESPONSE",
    input_tokens: 100_000,
    cache_read_tokens: 0,
  })}\n`);

  const convId = "conv-pi-rf";
  const preInvoke = (lastUserInput: string) => runGuardHook("pre-invocation", {
    conversationId: convId,
    lastUserInput,
    invocationNum: 0,
    transcriptPath: transcript,
  }, env);
  const readFile = (lastUserInput: string) => runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: workspace,
    lastUserInput,
    toolName: "read_file",
    args: { Path: smallPath },
  }, env);

  assert.deepEqual(preInvoke("turn-one"), {});
  for (let i = 0; i < 8; i++) {
    assert.equal(readFile("turn-one").decision, "allow", `turn-one read ${i + 1}`);
  }
  assert.equal(readFile("turn-one").decision, "deny");
  assert.equal(new GuardStore(guardDir).get(convId)?.read_budget?.calls, 8);

  assert.deepEqual(preInvoke("turn-two"), {});
  assert.equal(new GuardStore(guardDir).get(convId)?.read_budget, undefined);
  const nextFirst = readFile("turn-two");
  assert.equal(nextFirst.decision, "allow");
  assert.equal(new GuardStore(guardDir).get(convId)?.read_budget?.calls, 1);
});

test("PreInvocation resets same-text turn when user step_index increments", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-pi-step-reset-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const smallPath = path.join(workspace, "small.txt");
  fs.writeFileSync(smallPath, Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
  const transcript = path.join(workspace, "transcript.jsonl");
  const writeTranscript = (stepIndex: number, tokens: number) => {
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: "USER_INPUT", step_index: stepIndex, text: "继续" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: tokens, cache_read_tokens: 0 }),
    ].join("\n") + "\n");
  };
  const convId = "conv-pi-step-reset";
  const guardStore = new GuardStore(guardDir);
  const preInvoke = (invocationNum: number) => runGuardHook("pre-invocation", {
    conversationId: convId,
    lastUserInput: "继续",
    invocationNum,
    transcriptPath: transcript,
  }, env);

  writeTranscript(0, 100_000);
  assert.deepEqual(preInvoke(0), {});
  const initial = guardStore.get(convId);
  assert.equal(initial?.turn_context_guard?.user_step_index, 0);
  assert.equal(initial?.turn_context_guard?.turn_start_tokens, 100_000);
  const initialTurnKey = initial?.turn_key;

  writeTranscript(0, 136_000);
  const warned = preInvoke(1);
  assert.equal(Array.isArray(warned.injectSteps), true);
  assert.equal((warned.injectSteps as unknown[]).length, 1);
  assert.equal(runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: workspace,
    lastUserInput: "继续",
    toolName: "read_file",
    args: { Path: smallPath },
  }, env).decision, "allow");
  assert.equal(guardStore.get(convId)?.read_budget?.calls, 1);

  writeTranscript(1, 150_000);
  assert.deepEqual(preInvoke(0), {});
  const resetState = guardStore.get(convId);
  assert.equal(resetState?.turn_context_guard?.user_step_index, 1);
  assert.equal(resetState?.turn_context_guard?.turn_start_tokens, 150_000);
  assert.equal(resetState?.turn_context_guard?.warned_delta, false);
  assert.equal(resetState?.read_budget, undefined);
  assert.equal(resetState?.turn_key, initialTurnKey);
});

test("PreInvocation preserves turn state on same step_index subagent wake with invocationNum 0", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-pi-step-keep-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const smallPath = path.join(workspace, "small.txt");
  fs.writeFileSync(smallPath, Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
  const transcript = path.join(workspace, "transcript.jsonl");
  const writeTranscript = (tokens: number) => {
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: "USER_INPUT", step_index: 0, text: "继续" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: tokens, cache_read_tokens: 0 }),
    ].join("\n") + "\n");
  };
  const convId = "conv-pi-step-keep";
  const guardStore = new GuardStore(guardDir);
  const preInvoke = (invocationNum: number) => runGuardHook("pre-invocation", {
    conversationId: convId,
    lastUserInput: "继续",
    invocationNum,
    transcriptPath: transcript,
  }, env);

  writeTranscript(100_000);
  assert.deepEqual(preInvoke(0), {});
  assert.equal(runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: workspace,
    lastUserInput: "继续",
    toolName: "read_file",
    args: { Path: smallPath },
  }, env).decision, "allow");
  writeTranscript(136_000);
  const warned = preInvoke(1);
  assert.equal(Array.isArray(warned.injectSteps), true);

  writeTranscript(140_000);
  assert.deepEqual(preInvoke(0), {});
  const preserved = guardStore.get(convId);
  assert.equal(preserved?.turn_context_guard?.user_step_index, 0);
  assert.equal(preserved?.turn_context_guard?.turn_start_tokens, 100_000);
  assert.equal(preserved?.turn_context_guard?.warned_delta, true);
  assert.equal(preserved?.read_budget?.calls, 1);
});

test("PreInvocation backfills delayed first USER_INPUT without resetting turn state", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-pi-step-delay-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const smallPath = path.join(workspace, "small.txt");
  fs.writeFileSync(smallPath, Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
  const transcript = path.join(workspace, "transcript.jsonl");
  fs.writeFileSync(transcript, "");
  const convId = "conv-pi-step-delay";
  const guardStore = new GuardStore(guardDir);
  const preInvoke = (invocationNum: number) => runGuardHook("pre-invocation", {
    conversationId: convId,
    lastUserInput: "继续",
    invocationNum,
    transcriptPath: transcript,
  }, env);

  assert.deepEqual(preInvoke(0), {});
  assert.equal(guardStore.get(convId)?.turn_context_guard?.user_step_index, undefined);
  assert.equal(guardStore.get(convId)?.turn_context_guard?.turn_start_tokens, 0);
  assert.equal(runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: workspace,
    lastUserInput: "继续",
    toolName: "read_file",
    args: { Path: smallPath },
  }, env).decision, "allow");
  assert.equal(guardStore.get(convId)?.read_budget?.calls, 1);

  fs.writeFileSync(transcript, [
    JSON.stringify({ type: "USER_INPUT", step_index: 0, text: "继续" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 100_000, cache_read_tokens: 0 }),
  ].join("\n") + "\n");
  assert.deepEqual(preInvoke(0), {});
  const backfilled = guardStore.get(convId);
  assert.equal(backfilled?.turn_context_guard?.user_step_index, 0);
  assert.equal(backfilled?.turn_context_guard?.turn_start_tokens, 100_000);
  assert.equal(backfilled?.turn_context_guard?.warned_delta, false);
  assert.equal(backfilled?.read_budget?.calls, 1);
});

test("PreInvocation degraded no-USER_INPUT transcript keeps invocationNum 0 reset behavior", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-pi-degraded-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const smallPath = path.join(workspace, "small.txt");
  fs.writeFileSync(smallPath, Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
  const transcript = path.join(workspace, "transcript.jsonl");
  const writeTokens = (tokens: number) => {
    fs.writeFileSync(transcript, `${JSON.stringify({
      type: "PLANNER_RESPONSE",
      input_tokens: tokens,
      cache_read_tokens: 0,
    })}\n`);
  };
  const convId = "conv-pi-degraded";
  const guardStore = new GuardStore(guardDir);
  const preInvoke = (invocationNum: number) => runGuardHook("pre-invocation", {
    conversationId: convId,
    lastUserInput: "继续",
    invocationNum,
    transcriptPath: transcript,
  }, env);

  writeTokens(100_000);
  assert.deepEqual(preInvoke(0), {});
  assert.equal(guardStore.get(convId)?.turn_context_guard?.turn_start_tokens, 100_000);
  assert.equal(guardStore.get(convId)?.turn_context_guard?.user_step_index, undefined);
  assert.equal(runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: workspace,
    lastUserInput: "继续",
    toolName: "read_file",
    args: { Path: smallPath },
  }, env).decision, "allow");
  assert.equal(guardStore.get(convId)?.read_budget?.calls, 1);

  writeTokens(136_000);
  assert.deepEqual(preInvoke(0), {});
  const resetState = guardStore.get(convId);
  assert.equal(resetState?.turn_context_guard?.turn_start_tokens, 136_000);
  assert.equal(resetState?.turn_context_guard?.warned_delta, false);
  assert.equal(resetState?.read_budget, undefined);
  assert.equal(resetState?.turn_context_guard?.user_step_index, undefined);

  writeTokens(176_000);
  const warnedAgain = preInvoke(1);
  assert.equal(Array.isArray(warnedAgain.injectSteps), true);
  assert.equal((warnedAgain.injectSteps as unknown[]).length, 1);
});

test("PreInvocation and read_file keep shared turn_key while preserving direct_patch and closeout_window", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-pi-interleave-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const smallPath = path.join(workspace, "small.txt");
  fs.writeFileSync(smallPath, Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
  const transcript = path.join(workspace, "transcript.jsonl");
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: "USER_INPUT", step_index: 0, text: "继续" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 100_000, cache_read_tokens: 0 }),
  ].join("\n") + "\n");
  const convId = "conv-pi-interleave";
  const guardStore = new GuardStore(guardDir);

  assert.deepEqual(runGuardHook("pre-invocation", {
    conversationId: convId,
    lastUserInput: "继续",
    invocationNum: 0,
    transcriptPath: transcript,
  }, env), {});
  const initial = guardStore.get(convId)!;
  const initialTurnKey = initial.turn_key;
  assert.match(String(initialTurnKey), /^[0-9a-f]{16}$/);
  const fileA = canonicalizeGuardPath("src/a.ts", SYNTHETIC_REPO);
  guardStore.grantDirectPatch(convId, SYNTHETIC_REPO, [fileA], "worker_session", 50);
  guardStore.recordSendCompleted(convId, {
    sendJobId: "job-interleave",
    cwd: SYNTHETIC_REPO,
    changedSourceFiles: [fileA],
  });
  assert.ok(guardStore.get(convId)?.direct_patch);
  assert.ok(guardStore.get(convId)?.closeout_window);

  assert.equal(runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: workspace,
    lastUserInput: "继续",
    toolName: "read_file",
    args: { Path: smallPath },
  }, env).decision, "allow");
  assert.deepEqual(runGuardHook("pre-invocation", {
    conversationId: convId,
    lastUserInput: "继续",
    invocationNum: 0,
    transcriptPath: transcript,
  }, env), {});

  const afterInterleave = guardStore.get(convId)!;
  assert.equal(afterInterleave.turn_key, initialTurnKey);
  assert.ok(afterInterleave.direct_patch);
  assert.ok(afterInterleave.closeout_window);
  assert.equal(afterInterleave.closeout_window?.turn_key, initialTurnKey);
});

test("subagent sessions are exempt from PreInvocation, read_file, and run_command guards", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-subagent-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const logsDir = path.join(workspace, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcript = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", payload: "x".repeat(12_000) }),
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 200_000, cache_read_tokens: 0 }),
  ].join("\n") + "\n");
  assert.ok(fs.statSync(transcript).size > 10_240);
  const smallPath = path.join(workspace, "small.txt");
  fs.writeFileSync(smallPath, Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));

  const convId = "conv-subagent";
  const guardStore = new GuardStore(guardDir);
  const preTool = (input: Record<string, unknown>) => runGuardHook("pre-tool", {
    conversationId: convId,
    cwd: workspace,
    lastUserInput: "",
    transcriptPath: transcript,
    ...input,
  }, env);

  // PreInvocation does not warn on rapid growth and does not overwrite turn state.
  const stateFile = guardStore.fileFor("conv-subagent-pi");
  fs.writeFileSync(stateFile, JSON.stringify({
    conversation_id: "conv-subagent-pi",
    turn_context_guard: { turn_start_tokens: 100_000, warned_delta: false, updated_at: new Date().toISOString() },
    read_budget: { calls: 3, lines: 300, unique_files: [], updated_at: new Date().toISOString() },
    updated_at: new Date().toISOString(),
  }, null, 2));
  assert.deepEqual(runGuardHook("pre-invocation", {
    conversationId: "conv-subagent-pi",
    lastUserInput: "",
    invocationNum: 1,
    transcriptPath: transcript,
  }, env), {});
  const piState = guardStore.get("conv-subagent-pi");
  assert.equal(piState?.turn_context_guard?.turn_start_tokens, 100_000);
  assert.equal(piState?.turn_context_guard?.warned_delta, false);
  assert.equal(piState?.read_budget?.calls, 3);
  assert.deepEqual(runGuardHook("pre-invocation", {
    conversationId: "conv-subagent-fresh",
    lastUserInput: "",
    invocationNum: 0,
    transcriptPath: transcript,
  }, env), {});
  assert.equal(guardStore.get("conv-subagent-fresh"), undefined);

  // Oversized transcript read and repeated reads stay allowed despite >8-call budget.
  assert.equal(preTool({
    toolName: "read_file",
    args: { Path: transcript },
  }).decision, "allow");
  for (let i = 0; i < 9; i++) {
    assert.equal(preTool({
      toolName: "read_file",
      args: { Path: smallPath },
    }).decision, "allow", `subagent read ${i + 1}`);
  }
  assert.equal(guardStore.get(convId)?.read_budget, undefined);
  assert.equal(preTool({
    toolName: "run_command",
    args: { CommandLine: "git diff" },
  }).decision, "allow");

  // Explicit host subagent fields also enable the exemption.
  assert.equal(runGuardHook("pre-tool", {
    conversationId: "conv-subagent-explicit",
    cwd: workspace,
    lastUserInput: "继续",
    isSubagent: true,
    transcriptPath: transcript,
    toolName: "read_file",
    args: { Path: transcript },
  }, env).decision, "allow");
});

test("COMMANDCODEX_SUBAGENT_READ_GUARD=strict disables subagent exemptions", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const strictEnv = { ...env, COMMANDCODEX_SUBAGENT_READ_GUARD: "strict" };
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-subagent-strict-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const logsDir = path.join(workspace, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcript = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", payload: "x".repeat(12_000) }),
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 200_000, cache_read_tokens: 0 }),
  ].join("\n") + "\n");
  const smallPath = path.join(workspace, "small.txt");
  fs.writeFileSync(smallPath, Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
  const guardStore = new GuardStore(guardDir);

  const piFile = guardStore.fileFor("conv-subagent-strict-pi");
  fs.writeFileSync(piFile, JSON.stringify({
    conversation_id: "conv-subagent-strict-pi",
    turn_context_guard: { turn_start_tokens: 100_000, warned_delta: false, updated_at: new Date().toISOString() },
    updated_at: new Date().toISOString(),
  }, null, 2));
  const warned = runGuardHook("pre-invocation", {
    conversationId: "conv-subagent-strict-pi",
    lastUserInput: "",
    invocationNum: 1,
    transcriptPath: transcript,
  }, strictEnv);
  assert.equal(Array.isArray(warned.injectSteps), true);

  assert.equal(runGuardHook("pre-tool", {
    conversationId: "conv-subagent-strict",
    cwd: workspace,
    lastUserInput: "",
    transcriptPath: transcript,
    toolName: "read_file",
    args: { Path: transcript },
  }, strictEnv).decision, "deny");
  assert.equal(runGuardHook("pre-tool", {
    conversationId: "conv-subagent-strict",
    cwd: workspace,
    lastUserInput: "",
    transcriptPath: transcript,
    toolName: "run_command",
    args: { CommandLine: "git diff" },
  }, strictEnv).decision, "deny");
  for (let i = 0; i < 8; i++) {
    assert.equal(runGuardHook("pre-tool", {
      conversationId: "conv-subagent-strict-rb",
      cwd: workspace,
      lastUserInput: "",
      transcriptPath: transcript,
      toolName: "read_file",
      args: { Path: smallPath },
    }, strictEnv).decision, "allow", `strict read ${i + 1}`);
  }
  assert.equal(runGuardHook("pre-tool", {
    conversationId: "conv-subagent-strict-rb",
    cwd: workspace,
    lastUserInput: "",
    transcriptPath: transcript,
    toolName: "read_file",
    args: { Path: smallPath },
  }, strictEnv).decision, "deny");
});

test("main sessions missing lastUserInput but without subagent transcript are not exempt", (t) => {
  const { env } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-main-no-subagent-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const logsDir = path.join(workspace, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcript = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", payload: "x".repeat(12_000) }),
    JSON.stringify({ type: "USER_INPUT", step_index: 0, text: "继续" }),
  ].join("\n") + "\n");
  const input = {
    conversationId: "conv-main-no-subagent",
    cwd: workspace,
    lastUserInput: "",
    transcriptPath: transcript,
  };
  assert.equal(runGuardHook("pre-tool", {
    ...input,
    toolName: "read_file",
    args: { Path: transcript },
  }, env).decision, "deny");
  assert.equal(runGuardHook("pre-tool", {
    ...input,
    toolName: "run_command",
    args: { CommandLine: "git diff" },
  }, env).decision, "deny");
});

test("subagent edit_file source writes remain subject to the write gate", (t) => {
  const { env } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-subagent-edit-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  const sourcePath = path.join(workspace, "src", "a.ts");
  fs.writeFileSync(sourcePath, "export const a = 1;\n");
  const logsDir = path.join(workspace, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcript = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 100_000, cache_read_tokens: 0 }),
  ].join("\n") + "\n");

  const res = runGuardHook("pre-tool", {
    conversationId: "conv-subagent-edit",
    cwd: workspace,
    lastUserInput: "",
    transcriptPath: transcript,
    toolName: "edit_file",
    args: { Path: sourcePath, Target: "a = 1", Replacement: "a = 2" },
  }, env);
  assert.equal(res.decision, "deny");
  assert.match(String(res.reason), /Blocked direct edit/);
});

test("PreInvocation and read_file fail open without overwriting corrupt or mismatched guard files", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const store = new GuardStore(guardDir);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-strict-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const smallPath = path.join(workspace, "small.txt");
  fs.writeFileSync(smallPath, "line 1\nline 2\n");
  const transcript = path.join(workspace, "transcript.jsonl");
  fs.writeFileSync(transcript, `${JSON.stringify({
    type: "PLANNER_RESPONSE",
    input_tokens: 100_000,
    cache_read_tokens: 0,
  })}\n`);

  const cases = [
    { convId: "conv-strict-corrupt", raw: "{not valid json\n" },
    {
      convId: "conv-strict-mismatch",
      raw: `${JSON.stringify({
        conversation_id: "other-conversation",
        read_budget: { calls: 7, lines: 100, unique_files: [], updated_at: new Date().toISOString() },
        updated_at: new Date().toISOString(),
      }, null, 2)}\n`,
    },
  ];
  for (const item of cases) {
    const file = store.fileFor(item.convId);
    fs.writeFileSync(file, item.raw);
    const preInvocation = runGuardHook("pre-invocation", {
      conversationId: item.convId,
      lastUserInput: "turn",
      invocationNum: 0,
      transcriptPath: transcript,
    }, env);
    assert.deepEqual(preInvocation, {});
    assert.equal(fs.readFileSync(file, "utf8"), item.raw);
    const readFile = runGuardHook("pre-tool", {
      conversationId: item.convId,
      cwd: workspace,
      lastUserInput: "turn",
      toolName: "read_file",
      args: { Path: smallPath },
    }, env);
    assert.deepEqual(readFile, { decision: "allow" });
    assert.equal(fs.readFileSync(file, "utf8"), item.raw);
  }
});

test("read_file denies media-extension symlink that resolves to oversized output.txt", (t) => {
  const { env } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-media-link-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const outputPath = path.join(workspace, ".system_generated", "steps", "1", "output.txt");
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, "x".repeat(15_000));
  const linkPath = path.join(workspace, "fake.png");
  fs.symlinkSync(outputPath, linkPath);

  const result = runGuardHook("pre-tool", {
    conversationId: "rf-media-symlink",
    cwd: workspace,
    toolName: "read_file",
    args: { Path: linkPath },
  }, env);
  assert.equal(result.decision, "deny");
  assert.match(String(result.reason), /output\.txt/);
});

test("grantDirectPatch rejects absolute and symlink targets inside a locked workspace when cwd is elsewhere", (t) => {
  const { guardDir } = createGuardEnv(t);
  const store = new GuardStore(guardDir);
  const base = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-cross-ws-")),
  );
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspaceA = path.join(base, "repoA");
  const workspaceB = path.join(base, "repoB");
  fs.mkdirSync(path.join(workspaceA, "src"), { recursive: true });
  fs.mkdirSync(workspaceB, { recursive: true });
  const protectedFile = path.join(workspaceA, "src", "a.ts");
  fs.writeFileSync(protectedFile, "export const a = 1;\n");
  const symlinkFile = path.join(workspaceB, "link.ts");
  fs.symlinkSync(protectedFile, symlinkFile);

  const reworkConv = "conv-cross-ws-rr";
  store.recordReviewChangesRequested(reworkConv, {
    reviewJobId: "rev-cross-ws",
    cwd: workspaceA,
    repoRoot: workspaceA,
    blockingCount: 1,
  });
  assert.throws(
    () => store.grantDirectPatch(reworkConv, workspaceB, [protectedFile]),
    /Cannot grant direct_patch while code review "rev-cross-ws"/,
  );
  assert.throws(
    () => store.grantDirectPatch(reworkConv, workspaceB, [symlinkFile]),
    /Cannot grant direct_patch while code review "rev-cross-ws"/,
  );

  const exhaustedConv = "conv-cross-ws-ex";
  store.recordSendCompleted(exhaustedConv, {
    sendJobId: "send-cross-ws",
    cwd: workspaceA,
    changedSourceFiles: [protectedFile],
  });
  const exhaustedFile = store.fileFor(exhaustedConv);
  const exhaustedState = JSON.parse(fs.readFileSync(exhaustedFile, "utf8"));
  exhaustedState.closeout_window.exhausted = true;
  fs.writeFileSync(exhaustedFile, JSON.stringify(exhaustedState, null, 2));
  assert.throws(
    () => store.grantDirectPatch(exhaustedConv, workspaceB, [protectedFile]),
    /Post-send closeout window was already exhausted/,
  );
  assert.throws(
    () => store.grantDirectPatch(exhaustedConv, workspaceB, [symlinkFile]),
    /Post-send closeout window was already exhausted/,
  );
});

test("PreInvocation backfills zero baseline on a new-session first turn and warns once after delta >= 35k", (t) => {
  const { env, guardDir } = createGuardEnv(t);
  const guardStore = new GuardStore(guardDir);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-pi-backfill-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const transcript = path.join(workspace, "transcript.jsonl");
  const writeTokens = (tokens: number) => {
    fs.writeFileSync(transcript, `${JSON.stringify({
      type: "PLANNER_RESPONSE",
      input_tokens: tokens,
      cache_read_tokens: 0,
    })}\n`);
  };
  const convId = "conv-pi-backfill";
  const invoke = (invocationNum: number) => runGuardHook("pre-invocation", {
    conversationId: convId,
    lastUserInput: "继续",
    invocationNum,
    transcriptPath: transcript,
  }, env);

  // First-ever session turn has no PLANNER_RESPONSE yet, so invocationNum 0 stores a 0 baseline.
  assert.deepEqual(invoke(0), {});
  assert.equal(guardStore.get(convId)?.turn_context_guard?.turn_start_tokens, 0);

  writeTokens(20_000);
  assert.deepEqual(invoke(1), {});
  const backfilled = guardStore.get(convId)?.turn_context_guard;
  assert.equal(backfilled?.turn_start_tokens, 20_000);
  assert.equal(backfilled?.warned_delta, false);

  writeTokens(56_000);
  const warned = invoke(2);
  const steps = warned.injectSteps as Array<{ systemMessage?: { systemMessage?: string } }>;
  assert.equal(Array.isArray(steps), true);
  assert.equal(steps.length, 1);
  const message = String(steps[0]?.systemMessage?.systemMessage ?? "");
  assert.match(message, /This turn grew rapidly/);
  assert.match(message, /research/);
  assert.match(message, /flash/);
  assert.equal(guardStore.get(convId)?.turn_context_guard?.warned_delta, true);

  writeTokens(80_000);
  assert.deepEqual(invoke(3), {});
});

test("read_file blocks oversized transcripts before media/exempt checks and all guard prompts point to research flash", (t) => {
  const { env } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-transcript-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const writeBig = (rel: string, content: string) => {
    const full = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };
  const bigText = "x".repeat(12_000);
  const crossTranscript = writeBig("brain/other-host/.system_generated/logs/transcript.jsonl", bigText);
  const ownTranscriptFull = writeBig("brain/conv-tr-host/.system_generated/logs/transcript_full.jsonl", bigText);
  const linkPath = path.join(workspace, "fake.png");
  fs.symlinkSync(crossTranscript, linkPath);

  const read = (conversationId: string, target: string, extraArgs: Record<string, unknown> = {}) =>
    runGuardHook("pre-tool", {
      conversationId,
      cwd: workspace,
      toolName: "read_file",
      args: { Path: target, ...extraArgs },
    }, env);

  const cross = read("conv-tr-host", crossTranscript);
  assert.equal(cross.decision, "deny");
  assert.match(String(cross.reason), /historical transcript/);
  assert.match(String(cross.reason), /research/);
  assert.match(String(cross.reason), /flash/);

  const own = read("conv-tr-host", ownTranscriptFull);
  assert.equal(own.decision, "deny");
  assert.match(String(own.reason), /blocked oversized transcript/);
  assert.match(String(own.reason), /research/);
  assert.match(String(own.reason), /flash/);

  const symlink = read("conv-tr-host", linkPath);
  assert.equal(symlink.decision, "deny");
  assert.match(String(symlink.reason), /historical transcript/);
  assert.match(String(symlink.reason), /research/);
  assert.match(String(symlink.reason), /flash/);

  const narrow = read("conv-tr-host", crossTranscript, { StartLine: 1, EndLine: 120 });
  assert.equal(narrow.decision, "allow");

  const outputTxt = writeBig(".system_generated/steps/1/output.txt", bigText);
  const outputDenied = read("rf-msg-output", outputTxt);
  assert.equal(outputDenied.decision, "deny");
  assert.match(String(outputDenied.reason), /output\.txt/);
  assert.match(String(outputDenied.reason), /research/);
  assert.match(String(outputDenied.reason), /flash/);

  const bigTs = writeBig("big.ts", Array.from({ length: 600 }, (_, i) => `export const v${i} = "${"y".repeat(40)}";`).join("\n"));
  const wideDenied = read("rf-msg-wide", bigTs);
  assert.equal(wideDenied.decision, "deny");
  assert.match(String(wideDenied.reason), /wide read/);
  assert.match(String(wideDenied.reason), /research/);
  assert.match(String(wideDenied.reason), /flash/);

  const smallPath = writeBig("small.txt", Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
  let budgetDenied: Record<string, unknown> = {};
  for (let i = 0; i < 9; i++) {
    budgetDenied = runGuardHook("pre-tool", {
      conversationId: "rf-msg-budget",
      cwd: workspace,
      lastUserInput: "same-turn",
      toolName: "read_file",
      args: { Path: smallPath },
    }, env);
  }
  assert.equal(budgetDenied.decision, "deny");
  assert.match(String(budgetDenied.reason), /budget exceeded/);
  assert.match(String(budgetDenied.reason), /research/);
  assert.match(String(budgetDenied.reason), /flash/);
});

test("run_command guard blocks unbounded git/log dumps and large file reads while allowing bounded pipelines and heredocs", (t) => {
  const { env } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-run-command-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const bigTsContent = Array.from({ length: 600 }, (_, i) => `export const v${i} = "${"y".repeat(40)}";`).join("\n");
  const write = (rel: string, content: string) => {
    const full = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };
  write("big.ts", bigTsContent);
  write("subdir/big.ts", bigTsContent);
  write("big.log", Array.from({ length: 600 }, (_, i) => `log entry ${i} ${"z".repeat(40)}`).join("\n"));
  write("transcript.jsonl", "x".repeat(12_000));
  write("output.txt", "x".repeat(12_000));
  write("AGENTS.md", "a".repeat(30_000));

  const run = (
    commandLine: string,
    extraEnv: Record<string, string> = env,
    extraInput: Record<string, unknown> = {},
  ) => runGuardHook("pre-tool", {
    conversationId: "rc-conv",
    cwd: workspace,
    toolName: "run_command",
    args: { CommandLine: commandLine },
    ...extraInput,
  }, extraEnv);

  const deniedCommands = [
    "git diff",
    "git log -p",
    "git diff | head -n 450",
    "cat transcript.jsonl",
    "cat output.txt",
    "cat big.ts",
    "sed -n '1,300p' big.ts",
    "tail -n +1 big.log",
  ];
  for (const commandLine of deniedCommands) {
    const res = run(commandLine);
    assert.equal(res.decision, "deny", `${commandLine} should be denied`);
    assert.match(String(res.reason), /invoke_subagent\(TypeName="research", Model="flash"\)/, `${commandLine} guidance`);
  }

  const allowedCommands = [
    "git diff --stat",
    "git diff --name-only",
    "git diff --quiet",
    "git diff | head -n 120",
    "git diff | wc -l",
    "git diff > out.patch",
    "cd subdir && sed -n '1,50p' big.ts",
    "head -n 20 transcript.jsonl",
    "cat AGENTS.md",
  ];
  for (const commandLine of allowedCommands) {
    const res = run(commandLine);
    assert.equal(res.decision, "allow", `${commandLine} should be allowed: ${String(res.reason ?? "")}`);
  }

  const heredoc = "python3 - << 'PY'\nprint('git diff')\nprint('transcript.jsonl')\nPY";
  assert.deepEqual(run(heredoc), { decision: "allow" });
  assert.deepEqual(run("git diff", { ...env, COMMANDCODEX_READ_GUARD: "off" }), { decision: "allow" });
  assert.deepEqual(run("git diff", env, { lastUserInput: "直接修改" }), { decision: "allow" });
});

test("run_command guard covers redirect fds, git patch/suppress flags, head/tail windows, and sed expression bounds", (t) => {
  const { env } = createGuardEnv(t);
  const workspace = fs.realpathSync.native(
    fs.mkdtempSync(path.join(REPO_ROOT, "dist-test", "guard-run-command-edge-")),
  );
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const write = (rel: string, content: string) => {
    const full = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };
  write("big.ts", Array.from({ length: 600 }, (_, i) => `export const v${i} = "${"y".repeat(40)}";`).join("\n"));
  write("transcript.jsonl", "x".repeat(12_000));
  write("script.sed", "1,20p\n");

  const run = (commandLine: string) => runGuardHook("pre-tool", {
    conversationId: "rc-edge-conv",
    cwd: workspace,
    toolName: "run_command",
    args: { CommandLine: commandLine },
  }, env);

  const deniedCommands = [
    "git diff 2>>errors.log",
    "git diff &>>/dev/null",
    "git diff --exit-code",
    "git diff --stat -p",
    "git diff -s -p",
    "git diff -sp",
    "git diff --stat -U3",
    "git diff --stat -U 3",
    "git log -p --stat",
    "git log -p --name-only",
    "git log -p -Sstate",
    "git log -p -Istate",
    "git log -p -I state",
    "git log -pIstate",
    "git log -p -I -s",
    "git log -pI -s",
    "git log -U3",
    "git log -u",
    "git diff | head -c 1000000",
    "git diff | head -n 10K",
    "head -c 50000 big.ts",
    "tail -n 20K big.ts",
    "git diff | head -n 10 -c 1000000",
    "sed -n '1,20p;30,999p' transcript.jsonl",
    "sed -n -e '1,20p' -e '30,999p' transcript.jsonl",
    "sed -n '1,20p;p' transcript.jsonl",
    "sed -n '1,20p' -f script.sed transcript.jsonl",
    "sed -fscript.sed big.ts",
    "sed -ne '1,20p' -ne p big.ts",
  ];
  for (const commandLine of deniedCommands) {
    const res = run(commandLine);
    assert.equal(res.decision, "deny", `${commandLine} should be denied`);
    assert.match(String(res.reason), /invoke_subagent\(TypeName="research", Model="flash"\)/, `${commandLine} guidance`);
  }

  const allowedCommands = [
    "git diff >> out.patch",
    "git diff 1>> out.patch",
    "git diff &> out.patch",
    "git diff --quiet --exit-code",
    "git diff -p -s",
    "git diff -ps",
    "git diff --no-patch",
    "git diff -s",
    "git diff --stat",
    "git log -p --no-patch",
    "git log -p -s",
    "git log --oneline -Sstate",
    "git log -p -s -Sstate",
    "git log --oneline -Istate",
    "git log -p -s -Istate",
    "git diff | head -c 1024",
    "git diff | head -q -n 50",
    "sed -n '1,20p;40,60p' transcript.jsonl",
    "sed -n '1,20p;20q' transcript.jsonl",
    "sed -n '1,20p' big.ts",
    "sed -i 's/a/b/' big.ts",
  ];
  for (const commandLine of allowedCommands) {
    const res = run(commandLine);
    assert.equal(res.decision, "allow", `${commandLine} should be allowed: ${String(res.reason ?? "")}`);
  }
});
