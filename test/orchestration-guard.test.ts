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
  mode: "pre-tool" | "stop",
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
