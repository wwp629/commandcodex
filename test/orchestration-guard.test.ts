import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JobManager } from "../src/jobs/manager.js";
import { BindingStore } from "../src/store/binding-store.js";
import { canonicalizeGuardPath, GuardStore } from "../src/store/guard-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { AppConfig, DriverCallbacks, WorkerDriver, WorkerRunRequest } from "../src/types.js";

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
