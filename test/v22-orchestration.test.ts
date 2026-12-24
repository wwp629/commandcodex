import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { BUILTIN_ROLE_PRESETS, DEFAULT_EXECUTOR_CHARTER, loadConfig, loadRolesConfig, resolvePresetSpec, saveRoleConfig } from "../src/config.js";
import { JobManager, projectBriefForMcp } from "../src/jobs/manager.js";
import { COMPACT_BRIEF_MAX_BYTES } from "../src/jobs/projection.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { collectReviewDiffDigest, resolveReviewScope } from "../src/git/inspector.js";
import { describeUnverifiedCommands, trackCommandActivity } from "../src/jobs/verify-commands.js";
import { isKnownToolchainDaemonCommand, readProcessIdentity, setToolchainDaemonClassifierForTests } from "../src/store/process-identity.js";
import { GuardStore } from "../src/store/guard-store.js";
import { countBlockingFindings, formatReviewFollowup } from "../src/jobs/review.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const exec = promisify(execFile);
const CLI_ENTRY = path.resolve(import.meta.dirname, "../..", "dist/index.js");

async function git(cwd: string, args: string[]): Promise<string> {
  return (await exec("git", args, { cwd, encoding: "utf8" })).stdout.trim();
}

function setupFixture(t: TestContext, opts: { gitRepo?: boolean } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v22-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "5",
    COMMANDCODEX_DETACH_JOBS: "false",
  });
  const store = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const requests: WorkerRunRequest[] = [];
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_GUARD_DIR;
  let replyFactory = (req: WorkerRunRequest): string =>
    req.kind === "review" ? '```json\n{"verdict":"APPROVE","summary":"ok","findings":[]}\n```' : "done";

  const driver: WorkerDriver = {
    name: "codex",
    capabilities: { resume: true, readOnly: true, images: true, model: true, reasoningEffort: true },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(req, cb: DriverCallbacks) {
      requests.push(req);
      const sessionId = req.sessionId ?? `sess-${requests.length}`;
      queueMicrotask(() => {
        cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
        cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: replyFactory(req) } }));
        cb.onStdoutLine(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20 } }));
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel() {} };
    },
  };
  registry.register(driver);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => {
    await manager.shutdown(100);
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    cwd,
    config,
    store,
    bindings,
    registry,
    manager,
    requests,
    setReply(fn: typeof replyFactory) { replyFactory = fn; },
    async initGit() {
      if (!opts.gitRepo) return;
      await git(cwd, ["init", "-q"]);
      fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "src", "keep.ts"), "export const keep = 1;\n");
      fs.writeFileSync(path.join(cwd, "src", "other.ts"), "export const other = 1;\n");
      await git(cwd, ["add", "."]);
      await git(cwd, ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "init"]);
    },
  };
}

test("roles config hot-reloads by mtime, falls back safely when missing/invalid, and drives role routing", async (t) => {
  const f = setupFixture(t);
  const rolesPath = f.config.rolesConfigFile!;

  // Missing config file stays silent and injects no model/effort override into driver requests.
  assert.deepEqual(loadRolesConfig(rolesPath), { path: rolesPath, exists: false, roles: {}, presets: BUILTIN_ROLE_PRESETS });
  const initial = await f.manager.send({ cwd: f.cwd, conversationId: "role-pair", message: "no config" });
  assert.equal(initial.role, "execute");
  assert.equal(f.requests.at(-1)!.model, undefined);
  assert.equal(f.requests.at(-1)!.reasoningEffort, undefined);
  assert.equal(initial.reasoning_effort, undefined);

  // Configure roles and verify hot-reload without restarting JobManager.
  saveRoleConfig(rolesPath, "review", { model: "gpt-6.3-astra", reasoning_effort: "high" });
  saveRoleConfig(rolesPath, "execute", { model: "gpt-6.3-astra", reasoning_effort: "medium" });
  saveRoleConfig(rolesPath, "fast", { model: "gpt-6.2-sol", reasoning_effort: "medium", profile: "quick" });

  const rev = await f.manager.review({ cwd: f.cwd, conversationId: "role-pair" });
  assert.equal(rev.role, "review");
  assert.equal(rev.model, "gpt-6.3-astra");
  assert.equal(rev.reasoning_effort, "high");
  assert.equal(f.requests.at(-1)!.model, "gpt-6.3-astra");
  assert.equal(f.requests.at(-1)!.reasoningEffort, "high");

  const execTurn = await f.manager.send({ cwd: f.cwd, conversationId: "role-pair", message: "implement" });
  assert.equal(execTurn.role, "execute");
  assert.equal(execTurn.model, "gpt-6.3-astra");
  assert.equal(execTurn.reasoning_effort, "medium");

  const fastTurn = await f.manager.send({ cwd: f.cwd, conversationId: "role-pair", message: "quick fix", role: "fast" });
  assert.equal(fastTurn.role, "fast");
  assert.equal(fastTurn.model, "gpt-6.2-sol");
  assert.equal(fastTurn.reasoning_effort, "medium");
  assert.deepEqual(f.requests.at(-1)!.extraArgs.slice(0, 2), ["-p", "quick"]);

  // Hot-update execute model and ensure next turn picks it up immediately.
  saveRoleConfig(rolesPath, "execute", { model: "gpt-6.4-next", reasoning_effort: "high" });
  const upgraded = await f.manager.send({ cwd: f.cwd, conversationId: "role-pair", message: "after upgrade" });
  assert.equal(upgraded.model, "gpt-6.4-next");
  assert.equal(upgraded.reasoning_effort, "high");

  // Explicit extraArgs model selector avoids duplicate -m conflict when model is omitted.
  const cliModel = await f.manager.send({ cwd: f.cwd, conversationId: "role-pair", message: "cli flag", extraArgs: ["--model=cli-override"] });
  assert.equal(f.requests.at(-1)!.model, undefined);
  assert.equal(cliModel.model, "cli-override");

  // Corrupt JSON fails closed to empty roles with error diagnostic.
  fs.writeFileSync(rolesPath, "{invalid-json");
  const broken = loadRolesConfig(rolesPath);
  assert.equal(broken.exists, true);
  assert.deepEqual(broken.roles, {});
  assert.ok(broken.error);
});

test("commandcodex config CLI supports show, set, and unset subcommands", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v22-cli-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, COMMANDCODEX_HOME: dir, COMMANDCODEX_CONFIG_FILE: path.join(dir, "config.json") };

  const initial = await exec(process.execPath, [CLI_ENTRY, "config", "show"], { env });
  const initialJson = JSON.parse(initial.stdout);
  assert.equal(initialJson.exists, false);
  assert.deepEqual(initialJson.roles, {});

  await exec(process.execPath, [CLI_ENTRY, "config", "set", "review", "gpt-6.3-astra", "--worker", "codex", "--effort", "medium"], { env });
  await exec(process.execPath, [CLI_ENTRY, "config", "set", "execute", "deepseek-v4.1-flash", "--worker", "codebuddy", "--effort", "high"], { env });
  await exec(process.execPath, [CLI_ENTRY, "config", "set", "fast", "deepseek-v4.1-flash", "--worker", "codebuddy", "--effort", "medium"], { env });

  const shown = JSON.parse((await exec(process.execPath, [CLI_ENTRY, "config"], { env })).stdout);
  assert.equal(shown.exists, true);
  assert.deepEqual(shown.roles, {
    review: { worker: "codex", model: "gpt-6.3-astra", reasoning_effort: "medium" },
    execute: { worker: "codebuddy", model: "deepseek-v4.1-flash", reasoning_effort: "high" },
    fast: { worker: "codebuddy", model: "deepseek-v4.1-flash", reasoning_effort: "medium" },
  });

  await exec(process.execPath, [CLI_ENTRY, "config", "unset", "fast"], { env });
  const afterUnset = JSON.parse((await exec(process.execPath, [CLI_ENTRY, "config", "show"], { env })).stdout);
  assert.equal(afterUnset.roles.fast, undefined);
  assert.equal(afterUnset.roles.review.worker, "codex");
  assert.equal(afterUnset.roles.execute.worker, "codebuddy");
  assert.equal(afterUnset.roles.review.model, "gpt-6.3-astra");
});

test("plan review skips dirty scans, seeds turn_count=0 binding, and chains first send via resume in both in-proc and detached modes", async (t) => {
  for (const detached of [false, true]) {
    const f = setupFixture(t, { gitRepo: true });
    await f.initGit();
    fs.writeFileSync(path.join(f.cwd, "src", "other.ts"), "export const other = 999;\n");

    let manager = f.manager;
    if (detached) {
      f.config.detachJobs = true;
      f.config.codexBin = path.join(f.dir, "mock-codex.mjs");
      fs.writeFileSync(f.config.codexBin, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, "utf8");
const isResume = args.includes("resume");
const sessionId = isResume ? args.at(-2) : "detached-plan-session";
const isReview = prompt.includes("IMPLEMENTATION PLAN REVIEW");
const reply = isReview
  ? '\`\`\`json\\n{"verdict":"APPROVE","summary":"plan ok","findings":[]}\\n\`\`\`'
  : "implemented from cached plan";
console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: reply } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, cached_input_tokens: 90, output_tokens: 15 } }));
`, { mode: 0o755 });
      manager = new JobManager(f.config, f.store, f.bindings, f.registry, {
        detachedRunnerEntry: CLI_ENTRY,
      });
      t.after(() => manager.shutdown(100));
    }

    const planReview = await manager.review({
      cwd: f.cwd,
      conversationId: "plan-then-exec",
      target: "plan",
      plan: "Update src/keep.ts to export keep = 2.",
      nonGoals: ["Do not touch src/other.ts", "No unrelated refactors"],
      paths: ["src/keep.ts"],
    });
    assert.equal(planReview.status, "completed");
    assert.equal(planReview.review_target, "plan");
    assert.equal(planReview.review_result?.verdict, "APPROVE");
    // Unrelated dirty src/other.ts must NOT pollute target="plan" scope.
    assert.deepEqual(planReview.review_scope, { scope_files: ["src/keep.ts"] });

    const planPrompt = fs.readFileSync(f.store.artifactPath(planReview.job_id, "prompt.md"), "utf8");
    assert.match(planPrompt, /READ-ONLY IMPLEMENTATION PLAN REVIEW/);
    assert.match(planPrompt, /Update src\/keep\.ts to export keep = 2\./);
    assert.match(planPrompt, /Do not touch src\/other\.ts/);
    assert.match(planPrompt, /Restrict inspection strictly to paths: src\/keep\.ts/);

    const seededBinding = f.bindings.get("plan-then-exec");
    assert.ok(seededBinding);
    assert.equal(seededBinding.session_id, planReview.session_id);
    assert.equal(seededBinding.turn_count, 0);

    // First send must RESUME the plan session (cache reuse) AND still inject charter + contextPacket!
    const firstSend = await manager.send({
      cwd: f.cwd,
      conversationId: "plan-then-exec",
      message: "Apply the approved plan",
      contextPacket: {
        goal: "Set keep = 2",
        constraints: ["Keep diff minimal"],
        verify_commands: ["node -e 'process.exit(0)'"],
      },
    });
    assert.equal(firstSend.status, "completed");
    assert.equal(firstSend.resumed_session, true);
    assert.equal(firstSend.session_id, planReview.session_id);
    assert.equal(f.bindings.get("plan-then-exec")?.turn_count, 1);

    const firstSendPrompt = fs.readFileSync(f.store.artifactPath(firstSend.job_id, "prompt.md"), "utf8");
    assert.ok(firstSendPrompt.includes(DEFAULT_EXECUTOR_CHARTER));
    assert.match(firstSendPrompt, /\[Context handoff\]/);
    assert.match(firstSendPrompt, /Goal: Set keep = 2/);

    // Second send must resume the same session WITHOUT re-injecting charter or contextPacket.
    const secondSend = await manager.send({
      cwd: f.cwd,
      conversationId: "plan-then-exec",
      message: "Follow-up tweak",
      contextPacket: { goal: "Should not reinject" },
    });
    assert.equal(secondSend.resumed_session, true);
    assert.equal(secondSend.session_id, planReview.session_id);
    assert.equal(f.bindings.get("plan-then-exec")?.turn_count, 2);

    const secondSendPrompt = fs.readFileSync(f.store.artifactPath(secondSend.job_id, "prompt.md"), "utf8");
    assert.ok(!secondSendPrompt.includes(DEFAULT_EXECUTOR_CHARTER));
    assert.doesNotMatch(secondSendPrompt, /\[Context handoff\]/);
  }
});

test("code review paths filter, pragmatic default, blocking_count, and closed checklist followup", async (t) => {
  const f = setupFixture(t, { gitRepo: true });
  await f.initGit();
  fs.writeFileSync(path.join(f.cwd, "src", "keep.ts"), "export const keep = 2;\n");
  fs.writeFileSync(path.join(f.cwd, "src", "other.ts"), "export const other = 2;\n");

  f.setReply(() => JSON.stringify({
    verdict: "REQUEST_CHANGES",
    summary: "One blocking issue and two non-blocking suggestions",
    findings: [
      { severity: "high", file: "src/keep.ts", line: 1, issue: "Missing export check", in_scope: true },
      { severity: "high", file: "src/other.ts", line: 1, issue: "Unrelated file note", in_scope: false },
      { severity: "low", file: "src/keep.ts", line: 1, issue: "Prefer const naming", in_scope: true },
    ],
  }));

  const rev1 = await f.manager.review({
    cwd: f.cwd,
    conversationId: "code-rev",
    paths: ["src/keep.ts"],
    nonGoals: ["Do not refactor src/other.ts"],
  });
  assert.equal(rev1.review_target, "code");
  assert.deepEqual(rev1.review_scope?.scope_files, ["src/keep.ts"]);

  const prompt1 = fs.readFileSync(f.store.artifactPath(rev1.job_id, "prompt.md"), "utf8");
  assert.match(prompt1, /PRAGMATIC READ-ONLY CODE REVIEW/);
  assert.match(prompt1, /Restrict inspection strictly to paths: src\/keep\.ts/);
  assert.match(prompt1, /Do not refactor src\/other\.ts/);
  assert.match(prompt1, /Verdict rule: Return REQUEST_CHANGES ONLY/);

  assert.equal(countBlockingFindings(rev1.review_result!.findings), 1);
  const compact1 = projectBriefForMcp(rev1, "compact");
  assert.equal(compact1.review_result?.blocking_count, 1);
  assert.equal(compact1.role, "review");
  assert.equal(compact1.review_target, "code");

  // Non-blocking only -> blocking_count === 0.
  assert.equal(countBlockingFindings([
    { severity: "medium", issue: "Minor refactor" },
    { severity: "high", issue: "Out of scope", in_scope: false },
    { severity: "info", issue: "Note" },
  ]), 0);

  // Follow-up review emits closed checklist instructions.
  const followupText = formatReviewFollowup(rev1.job_id, rev1.review_result, rev1.review_scope);
  assert.match(followupText, /1 blocking/);
  assert.match(followupText, /Checklist verification ONLY/);
  assert.match(followupText, /Do NOT expand scope or add new nitpicks on unchanged code/);

  f.setReply(() => JSON.stringify({ verdict: "APPROVE", summary: "Blocking fixed", findings: [] }));
  const rev2 = await f.manager.review({
    cwd: f.cwd,
    conversationId: "code-rev",
    previousReviewJob: rev1.job_id,
  });
  const prompt2 = fs.readFileSync(f.store.artifactPath(rev2.job_id, "prompt.md"), "utf8");
  assert.match(prompt2, /Checklist verification ONLY/);
  assert.doesNotMatch(prompt2, /PRAGMATIC READ-ONLY CODE REVIEW/);
  assert.equal(projectBriefForMcp(rev2, "compact").review_result?.blocking_count, 0);
});

test("presets aliases, custom merge, CLI presets/use/save-preset, session/global routing, lane inheritance, and ccx guard exemption", async (t) => {
  // (a) Chinese/English aliases and custom preset merging
  assert.equal(resolvePresetSpec("日常档", BUILTIN_ROLE_PRESETS)?.name, "daily");
  assert.equal(resolvePresetSpec("攻坚档", BUILTIN_ROLE_PRESETS)?.name, "deep");
  assert.equal(resolvePresetSpec("深度档", BUILTIN_ROLE_PRESETS)?.name, "deep");
  assert.equal(resolvePresetSpec("重载档", BUILTIN_ROLE_PRESETS)?.name, "deep");
  assert.equal(resolvePresetSpec("heavy", BUILTIN_ROLE_PRESETS)?.name, "deep");
  assert.equal(resolvePresetSpec("全codex", BUILTIN_ROLE_PRESETS)?.name, "codex");

  const f = setupFixture(t, { gitRepo: true });
  await f.initGit();
  const rolesPath = f.config.rolesConfigFile!;
  fs.writeFileSync(
    rolesPath,
    JSON.stringify({
      roles: { execute: { worker: "codex", model: "custom-exec-model" } },
      presets: {
        daily: {
          description: "我的日常档",
          aliases: ["my-daily"],
          roles: { execute: { worker: "codex", model: "custom-daily-model", reasoning_effort: "low" } },
        },
      },
    }, null, 2),
    "utf8",
  );
  const loadedMerged = loadRolesConfig(rolesPath);
  assert.equal(loadedMerged.presets.daily.description, "我的日常档");
  assert.equal(loadedMerged.presets.daily.roles.execute?.model, "custom-daily-model");
  assert.ok(loadedMerged.presets.daily.aliases?.includes("日常"));
  assert.ok(loadedMerged.presets.daily.aliases?.includes("my-daily"));
  assert.equal(resolvePresetSpec("my-daily", loadedMerged.presets)?.name, "daily");

  // (b) CLI use / presets / save-preset
  const cliEnv = { ...process.env, COMMANDCODEX_HOME: f.dir, COMMANDCODEX_CONFIG_FILE: rolesPath };
  const useRes = spawnSync(process.execPath, [CLI_ENTRY, "use", "攻坚档"], { env: cliEnv, encoding: "utf8" });
  assert.equal(useRes.status, 0, useRes.stderr);
  assert.equal(JSON.parse(useRes.stdout).active_preset, "deep");

  const presetsRes = spawnSync(process.execPath, [CLI_ENTRY, "presets"], { env: cliEnv, encoding: "utf8" });
  assert.equal(presetsRes.status, 0, presetsRes.stderr);
  assert.equal(JSON.parse(presetsRes.stdout).active_preset, "deep");
  assert.ok(JSON.parse(presetsRes.stdout).presets.daily);

  const saveRes = spawnSync(process.execPath, [CLI_ENTRY, "config", "save-preset", "my-custom", "--description", "自定义"], { env: cliEnv, encoding: "utf8" });
  assert.equal(saveRes.status, 0, saveRes.stderr);
  assert.equal(JSON.parse(saveRes.stdout).presets["my-custom"].description, "自定义");

  // (d) worker_session action=route scope=global without conversationId
  const globalRoute = f.manager.session({ action: "route", scope: "global", preset: "日常档" });
  assert.equal(globalRoute.scope, "global");
  assert.equal(globalRoute.active_preset, "daily");
  assert.equal((globalRoute.effective_roles as { execute: { model?: string } }).execute.model, "custom-daily-model");

  // (c) session route affects only target conversation + child #lane, survives direct_patch and send, and clears cleanly
  const registerMock = (name: string) => {
    const drv: WorkerDriver = {
      name,
      capabilities: { resume: true, readOnly: true, images: true, model: true, reasoningEffort: true },
      checkHealth: async () => ({ ok: true, worker: name }),
      takeoverCommand: (id) => `${name} resume ${id}`,
      start(req, cb) {
        f.requests.push(req);
        const sid = req.sessionId ?? `${name}-s-${f.requests.length}`;
        queueMicrotask(() => {
          if (req.prompt.includes("run deep")) {
            fs.writeFileSync(path.join(req.cwd, "src", "keep.ts"), "export const keep = 2;\n");
          }
          cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: sid }));
          cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }));
          cb.onStdoutLine(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }));
          cb.onExit({ exitCode: 0, signal: null });
        });
        return { pid: undefined, cancel() {} };
      },
    };
    f.registry.register(drv);
  };
  registerMock("agy");
  registerMock("codebuddy");

  const sessRoute = f.manager.session({
    action: "route",
    scope: "session",
    conversationId: "conv-deep",
    preset: "攻坚档",
  });
  assert.equal(sessRoute.scope, "session");
  assert.equal((sessRoute.session_routing as { preset?: string }).preset, "deep");
  assert.equal((sessRoute.effective_roles as { execute: { worker?: string; model?: string } }).execute.worker, "agy");

  const laneGet = f.manager.session({ action: "get", conversationId: "conv-deep", lane: "w1", cwd: f.cwd });
  assert.equal((laneGet.session_routing as { preset?: string }).preset, "deep");
  assert.equal((laneGet.effective_roles as { execute: { worker?: string } }).execute.worker, "agy");

  const otherGet = f.manager.session({ action: "get", conversationId: "conv-daily", cwd: f.cwd });
  assert.equal(otherGet.session_routing, null);
  assert.equal((otherGet.effective_roles as { execute: { model?: string } }).execute.model, "custom-daily-model");

  const distTestDir = path.resolve(import.meta.dirname, "..");
  fs.mkdirSync(distTestDir, { recursive: true });
  const managedRepo = fs.realpathSync.native(fs.mkdtempSync(path.join(distTestDir, "cc-v22-route-repo-")));
  t.after(() => fs.rmSync(managedRepo, { recursive: true, force: true }));
  await git(managedRepo, ["init", "-q"]);
  fs.mkdirSync(path.join(managedRepo, "src"), { recursive: true });
  const deepDir = path.join(managedRepo, "src", "keep.ts");
  fs.writeFileSync(deepDir, "export const keep = 1;\n");
  await git(managedRepo, ["add", "."]);
  await git(managedRepo, ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "init"]);

  f.manager.session({ action: "direct_patch", conversationId: "conv-deep", cwd: managedRepo, paths: [deepDir] });
  const deepSend = await f.manager.send({ conversationId: "conv-deep", cwd: managedRepo, message: "run deep" });
  assert.equal(deepSend.status, "completed");
  assert.equal(deepSend.worker, "agy");
  assert.equal(deepSend.model, "gemini-helium-high");

  const afterSendGet = f.manager.session({ action: "get", conversationId: "conv-deep", cwd: managedRepo });
  assert.equal((afterSendGet.session_routing as { preset?: string }).preset, "deep");

  const parallelSend = await f.manager.send({ conversationId: "conv-daily", cwd: managedRepo, message: "run daily" });
  assert.equal(parallelSend.status, "completed");
  assert.equal(parallelSend.worker, "codex");
  assert.equal(parallelSend.model, "custom-daily-model");

  const cleared = f.manager.session({ action: "route", scope: "session", conversationId: "conv-deep", clear: true });
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.session_routing, null);
  assert.equal((cleared.effective_roles as { execute: { model?: string } }).execute.model, "custom-daily-model");

  // (e) orchestration-guard exempts "这次不走 ccx" but NOT "不用 ccxt，改用原生 API"
  const hookScript = path.resolve(import.meta.dirname, "../..", "plugin/hooks/orchestration-guard.mjs");
  const guardEnv = {
    ...process.env,
    COMMANDCODEX_HOME: f.dir,
    COMMANDCODEX_BINDINGS_FILE: f.config.bindingsFile,
    COMMANDCODEX_GUARD_DIR: path.join(f.dir, "guards"),
    COMMANDCODEX_GUARD_MODE: "",
  };
  const exemptRes = spawnSync(process.execPath, [hookScript, "pre-tool"], {
    input: JSON.stringify({
      conversationId: "conv-exempt-ccx",
      cwd: "/synthetic/repo",
      lastUserInput: "这次不走 ccx",
      toolName: "edit_file",
      args: { Path: "/synthetic/repo/src/a.ts", Target: "a", Replacement: "b" },
    }),
    encoding: "utf8",
    env: guardEnv,
  });
  assert.equal(exemptRes.status, 0, exemptRes.stderr);
  assert.equal(JSON.parse(exemptRes.stdout).decision, "allow");

  const nonExemptRes = spawnSync(process.execPath, [hookScript, "pre-tool"], {
    input: JSON.stringify({
      conversationId: "conv-no-exempt-ccxt",
      cwd: "/synthetic/repo",
      lastUserInput: "不用 ccxt，改用原生 API",
      toolName: "edit_file",
      args: { Path: "/synthetic/repo/src/a.ts", Target: "a", Replacement: "b" },
    }),
    encoding: "utf8",
    env: guardEnv,
  });
  assert.equal(nonExemptRes.status, 0, nonExemptRes.stderr);
  assert.equal(JSON.parse(nonExemptRes.stdout).decision, "deny");
});

test("route review regressions: spaced aliases, session override inheritance, atomic global validation, and lane clear inheritance", (t) => {
  // (a) Spaced Chinese/English aliases match codex
  assert.equal(resolvePresetSpec("全 Codex 档", BUILTIN_ROLE_PRESETS)?.name, "codex");
  assert.equal(resolvePresetSpec(" 全  codex ", BUILTIN_ROLE_PRESETS)?.name, "codex");

  const f = setupFixture(t);
  const rolesPath = f.config.rolesConfigFile!;
  saveRoleConfig(rolesPath, "execute", {
    worker: "codex",
    model: "global-exec-model",
    permission_mode: "read-only",
    fallback: { worker: "agy", model: "fallback-exec-model" },
  });

  // (b) Session-level single-slot override inherits effective worker/permission_mode/fallback
  const modelOnly = f.manager.session({
    action: "route",
    scope: "session",
    conversationId: "conv-inherit-ro",
    targetRole: "execute",
    model: "session-exec-model",
  });
  const modelOnlyExec = (modelOnly.effective_roles as {
    execute: { worker?: string; model?: string; permissionMode?: string; fallback?: { worker?: string; model?: string } };
  }).execute;
  assert.equal(modelOnlyExec.worker, "codex");
  assert.equal(modelOnlyExec.model, "session-exec-model");
  assert.equal(modelOnlyExec.permissionMode, "read-only");
  assert.deepEqual(modelOnlyExec.fallback, { worker: "agy", model: "fallback-exec-model" });

  const clearedFb = f.manager.session({
    action: "route",
    scope: "session",
    conversationId: "conv-inherit-ro",
    targetRole: "execute",
    clearFallback: true,
  });
  const clearedFbExec = (clearedFb.effective_roles as {
    execute: { worker?: string; model?: string; permissionMode?: string; fallback?: unknown };
  }).execute;
  assert.equal(clearedFbExec.worker, "codex");
  assert.equal(clearedFbExec.model, "session-exec-model");
  assert.equal(clearedFbExec.permissionMode, "read-only");
  assert.equal(clearedFbExec.fallback, undefined);

  // Incomplete preset + single-slot model override falls back to global read-only role.
  const partialCfg = JSON.parse(fs.readFileSync(rolesPath, "utf8")) as Record<string, unknown>;
  partialCfg.presets = {
    reviewOnly: {
      roles: { review: { worker: "codex", model: "rev-only-model" } },
    },
  };
  fs.writeFileSync(rolesPath, JSON.stringify(partialCfg, null, 2));
  const partialOverride = f.manager.session({
    action: "route",
    scope: "session",
    conversationId: "conv-inherit-partial-preset",
    preset: "reviewOnly",
    targetRole: "execute",
    model: "partial-exec-model",
  });
  const partialExec = (partialOverride.effective_roles as {
    execute: { worker?: string; model?: string; permissionMode?: string };
  }).execute;
  assert.equal(partialExec.worker, "codex");
  assert.equal(partialExec.model, "partial-exec-model");
  assert.equal(partialExec.permissionMode, "read-only");

  // (c) Global route validates preset + targetRole before writing config.json
  const beforeConfigRaw = fs.readFileSync(rolesPath, "utf8");
  assert.throws(
    () =>
      f.manager.session({
        action: "route",
        scope: "global",
        preset: "custom-no-fb",
      }),
    /Unknown preset/,
  );
  saveRoleConfig(rolesPath, "review", { model: "rev-m" });
  fs.writeFileSync(
    rolesPath,
    JSON.stringify({
      roles: {
        execute: { worker: "codex", model: "keep-model", permission_mode: "read-only" },
      },
      presets: {
        "no-fb-preset": {
          description: "无回退预设",
          roles: {
            execute: { worker: "codex", model: "preset-model" },
          },
        },
      },
    }, null, 2),
    "utf8",
  );
  const snapshotBeforeBadGlobal = fs.readFileSync(rolesPath, "utf8");
  assert.throws(
    () =>
      f.manager.session({
        action: "route",
        scope: "global",
        preset: "no-fb-preset",
        targetRole: "execute",
        fallbackPermissionMode: "bypass",
      }),
    /at least fallback_worker or fallback_model/,
  );
  assert.equal(fs.readFileSync(rolesPath, "utf8"), snapshotBeforeBadGlobal);
  assert.ok(beforeConfigRaw.includes("global-exec-model"));

  // (d) Clearing a child #lane override returns the routing inherited from host conversation
  f.manager.session({ action: "route", scope: "session", conversationId: "conv-host", preset: "deep" });
  f.manager.session({
    action: "route",
    scope: "session",
    conversationId: "conv-host",
    lane: "w1",
    targetRole: "execute",
    model: "lane-custom-model",
  });
  const afterLaneClear = f.manager.session({
    action: "route",
    scope: "session",
    conversationId: "conv-host",
    lane: "w1",
    clear: true,
  });
  assert.equal(afterLaneClear.cleared, true);
  assert.equal((afterLaneClear.session_routing as { preset?: string }).preset, "deep");
  assert.equal(
    (afterLaneClear.effective_roles as { execute: { worker?: string; model?: string } }).execute.worker,
    "agy",
  );
  assert.equal(
    (afterLaneClear.effective_roles as { execute: { worker?: string; model?: string } }).execute.model,
    "gemini-helium-high",
  );
});

test("review diff digest handles subdir cwd, staged/branch/untracked changes, and omits plan/followup prompts", async (t) => {
  const f = setupFixture(t, { gitRepo: true });
  await f.initGit();
  const subDir = path.join(f.cwd, "src");

  // Commit a branch change on top of main/base
  await git(f.cwd, ["branch", "-M", "main"]);
  await git(f.cwd, ["checkout", "-qb", "feat"]);
  fs.writeFileSync(path.join(subDir, "keep.ts"), "export const keep = 1;\nexport const committed = 2;\n");
  await git(f.cwd, ["add", "src/keep.ts"]);
  await git(f.cwd, ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "feat commit"]);

  // Add a staged-only change and an untracked file
  fs.writeFileSync(path.join(subDir, "other.ts"), "export const other = 1;\nexport const staged = 2;\n");
  await git(f.cwd, ["add", "src/other.ts"]);
  fs.writeFileSync(path.join(subDir, "newfile.ts"), "export const added = 1;\n");

  const scope = await resolveReviewScope(subDir, "main");
  const digest = await collectReviewDiffDigest(subDir, scope);
  assert.ok(digest);
  assert.match(digest, /- src\/keep\.ts: lines 2/);
  assert.match(digest, /- src\/other\.ts: lines 2/);
  assert.match(digest, /- src\/newfile\.ts: \(untracked file\)/);

  const codeRev = await f.manager.review({ cwd: subDir, conversationId: "digest-conv", target: "code", baseRef: "main" });
  const codePrompt = fs.readFileSync(f.store.artifactPath(codeRev.job_id, "prompt.md"), "utf8");
  assert.match(codePrompt, /Changed hunks map/);
  assert.match(codePrompt, /src\/keep\.ts: lines 2/);
  assert.match(codePrompt, /src\/other\.ts: lines 2/);
  assert.match(codePrompt, /src\/newfile\.ts: \(untracked file\)/);

  const planRev = await f.manager.review({ cwd: subDir, conversationId: "digest-conv", target: "plan", plan: "Do X" });
  const planPrompt = fs.readFileSync(f.store.artifactPath(planRev.job_id, "prompt.md"), "utf8");
  assert.doesNotMatch(planPrompt, /Changed hunks map/);

  f.setReply(() => JSON.stringify({
    verdict: "REQUEST_CHANGES",
    summary: "one blocking",
    findings: [{ severity: "high", file: "src/keep.ts", line: 2, issue: "fix me", in_scope: true }],
  }));
  const reqRev = await f.manager.review({ cwd: subDir, conversationId: "digest-conv-2", target: "code", baseRef: "main" });
  f.setReply(() => JSON.stringify({ verdict: "APPROVE", summary: "ok", findings: [] }));
  const followupRev = await f.manager.review({
    cwd: subDir,
    conversationId: "digest-conv-2",
    target: "code",
    previousReviewJob: reqRev.job_id,
  });
  const followupPrompt = fs.readFileSync(f.store.artifactPath(followupRev.job_id, "prompt.md"), "utf8");
  assert.doesNotMatch(followupPrompt, /Changed hunks map/);
});

test("closeout_window separates tightened test quota (<=2 files, <=25 lines) from source quota (<=2 files, <=20 lines), marks exhausted, and enforces require_review", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v22-cw-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const guardDir = path.join(dir, "guards");
  const bindingsFile = path.join(dir, "bindings.json");
  const hookScript = path.resolve(import.meta.dirname, "../..", "plugin/hooks/orchestration-guard.mjs");
  const repoCwd = "/synthetic/cw-repo";
  const guardEnv = {
    ...process.env,
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_BINDINGS_FILE: bindingsFile,
    COMMANDCODEX_GUARD_DIR: guardDir,
    COMMANDCODEX_RUNS_DIR: path.join(dir, "runs"),
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_GUARD_MODE: "",
  };
  const guardStore = new GuardStore(guardDir);
  const runHook = (mode: "pre-tool" | "stop", payload: Record<string, unknown>) => {
    const res = spawnSync(process.execPath, [hookScript, mode], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: guardEnv,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout) as { decision: string; reason?: string };
  };
  const seedCloseout = (convId: string) => guardStore.recordSendCompleted(convId, {
    sendJobId: `job-${convId}`,
    cwd: repoCwd,
    changedSourceFiles: [`${repoCwd}/src/base.ts`],
  });

  // 2 test files allowed without consuming non-test source quota; 3rd rejected and marks exhausted.
  const convTests = "conv-cw-test-quota";
  seedCloseout(convTests);
  for (let i = 1; i <= 2; i++) {
    const out = runHook("pre-tool", {
      conversationId: convTests,
      cwd: repoCwd,
      toolName: "edit_file",
      args: { Path: `${repoCwd}/test/t${i}.test.ts`, Target: "old", Replacement: "new" },
    });
    assert.equal(out.decision, "allow", `test file ${i} should be allowed`);
  }
  const thirdTest = runHook("pre-tool", {
    conversationId: convTests,
    cwd: repoCwd,
    toolName: "edit_file",
    args: { Path: `${repoCwd}/test/t3.test.ts`, Target: "old", Replacement: "new" },
  });
  assert.equal(thirdTest.decision, "deny");
  assert.match(String(thirdTest.reason), /3\/2.*25\+5 buffer/);
  assert.equal(guardStore.get(convTests)?.closeout_window?.exhausted, true);

  // Test lines >25+5 buffer rejected and marks exhausted.
  const convTestLines = "conv-cw-test-lines";
  seedCloseout(convTestLines);
  const overTestLines = runHook("pre-tool", {
    conversationId: convTestLines,
    cwd: repoCwd,
    toolName: "write_file",
    args: {
      Path: `${repoCwd}/test/big.test.ts`,
      Content: Array.from({ length: 31 }, (_, i) => `line ${i}`).join("\n"),
    },
  });
  assert.equal(overTestLines.decision, "deny");
  assert.equal(guardStore.get(convTestLines)?.closeout_window?.exhausted, true);

  // 2 non-test source files allowed; 3rd rejected and marks exhausted.
  const convSrc = "conv-cw-source-quota";
  seedCloseout(convSrc);
  for (let i = 1; i <= 2; i++) {
    const out = runHook("pre-tool", {
      conversationId: convSrc,
      cwd: repoCwd,
      toolName: "edit_file",
      args: { Path: `${repoCwd}/src/s${i}.ts`, Target: "old", Replacement: "new" },
    });
    assert.equal(out.decision, "allow", `source file ${i} should be allowed`);
  }
  const thirdSrc = runHook("pre-tool", {
    conversationId: convSrc,
    cwd: repoCwd,
    toolName: "edit_file",
    args: { Path: `${repoCwd}/src/s3.ts`, Target: "old", Replacement: "new" },
  });
  assert.equal(thirdSrc.decision, "deny");
  assert.match(String(thirdSrc.reason), /3\/2.*20\+5 buffer/);
  assert.equal(guardStore.get(convSrc)?.closeout_window?.exhausted, true);

  // Non-test source lines >20+5 buffer rejected and marks exhausted.
  const convSrcLines = "conv-cw-source-lines";
  seedCloseout(convSrcLines);
  const overSrcLines = runHook("pre-tool", {
    conversationId: convSrcLines,
    cwd: repoCwd,
    toolName: "write_file",
    args: {
      Path: `${repoCwd}/src/big.ts`,
      Content: Array.from({ length: 26 }, (_, i) => `line ${i}`).join("\n"),
    },
  });
  assert.equal(overSrcLines.decision, "deny");
  assert.equal(guardStore.get(convSrcLines)?.closeout_window?.exhausted, true);

  // Repeated Stop hooks MUST continue blocking until code_review_gate is cleared.
  const stop1 = runHook("stop", { conversationId: convTests, terminationReason: "NO_TOOL_CALL", fullyIdle: true });
  const stop2 = runHook("stop", { conversationId: convTests, terminationReason: "NO_TOOL_CALL", fullyIdle: true });
  assert.equal(stop1.decision, "continue");
  assert.equal(stop2.decision, "continue");

  // Once cleared by completed code review, Stop allows ending.
  guardStore.clearCodeReviewGate(convTests, { cwd: repoCwd, coversAll: true });
  const stopAfterClear = runHook("stop", { conversationId: convTests, terminationReason: "NO_TOOL_CALL", fullyIdle: true });
  assert.equal(stopAfterClear.decision, "allow");
});

test("review diff digest ignores +++ content lines inside hunks, preserves Chinese paths, and closeout denies during active jobs", async (t) => {
  // (a) collectReviewDiffDigest ignores "+++ x;" inside a hunk and preserves Chinese filenames
  const f = setupFixture(t, { gitRepo: true });
  await f.initGit();
  const chineseRel = "src/中文模块.ts";
  fs.writeFileSync(path.join(f.cwd, chineseRel), "export const v = 1;\n");
  fs.writeFileSync(path.join(f.cwd, "src", "inc.ts"), "let x = 0;\nconst a = 1;\nconst b = 2;\nconst c = 3;\n");
  await git(f.cwd, ["add", "."]);
  await git(f.cwd, ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "add files"]);

  fs.writeFileSync(path.join(f.cwd, chineseRel), "export const v = 1;\nexport const w = 2;\n");
  fs.writeFileSync(
    path.join(f.cwd, "src", "inc.ts"),
    "let x = 0;\n++ x;\nconst a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n",
  );
  const scope = await resolveReviewScope(f.cwd);
  const digest = await collectReviewDiffDigest(f.cwd, scope);
  assert.ok(digest);
  assert.match(digest, /- src\/中文模块\.ts: lines 2/);
  assert.match(digest, /- src\/inc\.ts: lines 2, 6/);
  assert.doesNotMatch(digest, /^- x;:/m);

  // (b) closeout_window denies edits while a live job exists for the host conversation
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v22-cw-live-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const guardDir = path.join(dir, "guards");
  const runsDir = path.join(dir, "runs");
  const bindingsFile = path.join(dir, "bindings.json");
  const hookScript = path.resolve(import.meta.dirname, "../..", "plugin/hooks/orchestration-guard.mjs");
  const repoCwd = "/synthetic/cw-live-repo";
  const convId = "conv-cw-live";
  const guardStore = new GuardStore(guardDir);
  guardStore.recordSendCompleted(convId, {
    sendJobId: "job-send-old",
    cwd: repoCwd,
    changedSourceFiles: [`${repoCwd}/src/a.ts`],
  });
  const liveRunDir = path.join(runsDir, "job-rev-running");
  fs.mkdirSync(liveRunDir, { recursive: true });
  fs.writeFileSync(
    path.join(liveRunDir, "meta.json"),
    JSON.stringify({
      job_id: "job-rev-running",
      conversation_id: convId,
      status: "running",
      owner_pid: process.pid,
      created_at: new Date().toISOString(),
    }),
    "utf8",
  );
  const stateBefore = guardStore.get(convId);

  const res = spawnSync(process.execPath, [hookScript, "pre-tool"], {
    input: JSON.stringify({
      conversationId: convId,
      cwd: repoCwd,
      toolName: "edit_file",
      args: { Path: `${repoCwd}/src/b.ts`, Target: "old", Replacement: "new" },
    }),
    encoding: "utf8",
    env: {
      ...process.env,
      COMMANDCODEX_HOME: dir,
      COMMANDCODEX_BINDINGS_FILE: bindingsFile,
      COMMANDCODEX_GUARD_DIR: guardDir,
      COMMANDCODEX_RUNS_DIR: runsDir,
      COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
      COMMANDCODEX_GUARD_MODE: "",
    },
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout) as { decision: string; reason?: string };
  assert.equal(parsed.decision, "deny");
  assert.match(parsed.reason ?? "", /actively running/);
  assert.deepEqual(guardStore.get(convId)?.closeout_window, stateBefore?.closeout_window);
  assert.deepEqual(guardStore.get(convId)?.code_review_gate, stateBefore?.code_review_gate);
});

test("#lane single-role override inherits host preset and read-only instead of global bypass", (t) => {
  const f = setupFixture(t);
  saveRoleConfig(f.config.rolesConfigFile!, "execute", {
    worker: "codex",
    model: "global-model",
    permission_mode: "bypass",
  });
  f.manager.session({
    action: "route",
    scope: "session",
    conversationId: "conv-host-ro",
    preset: "daily",
  });
  f.manager.session({
    action: "route",
    scope: "session",
    conversationId: "conv-host-ro",
    targetRole: "execute",
    worker: "codex",
    model: "host-ro-model",
    permissionMode: "read-only",
  });
  const laneRes = f.manager.session({
    action: "route",
    scope: "session",
    conversationId: "conv-host-ro",
    lane: "ios",
    targetRole: "execute",
    model: "lane-model",
  });
  const laneRouting = laneRes.session_routing as { preset?: string; roles?: { execute?: { permission_mode?: string; model?: string } } };
  const laneExec = (laneRes.effective_roles as { execute: { permissionMode?: string; model?: string; worker?: string } }).execute;
  assert.equal(laneRouting.preset, "daily");
  assert.equal(laneExec.worker, "codex");
  assert.equal(laneExec.model, "lane-model");
  assert.equal(laneExec.permissionMode, "read-only");
});

test("verify_commands compound AND matching enforces order, single-consumption, and safe chaining", () => {
  const runCheck = (verifyCommands: string[], actualCmd: string) => {
    const state = {
      anonCommandSeq: 0,
      activeCommands: new Map(),
      verifyCommands,
      verifyOutcomes: new Map(),
      commandRepeatCount: 0,
    };
    trackCommandActivity(
      state,
      { kind: "command", timestamp: new Date().toISOString(), command: actualCmd, exitCode: 0, status: "completed" },
      actualCmd,
      Date.now(),
    );
    return describeUnverifiedCommands(state);
  };

  assert.equal(runCheck(["node a.mjs && node b.mjs"], "cd /repo && node a.mjs && node b.mjs"), undefined);
  assert.match(runCheck(["node a.mjs && node b.mjs"], "cd /repo && node b.mjs && node a.mjs") ?? "", /missing/i);
  assert.match(runCheck(["node a.mjs && node a.mjs"], "node a.mjs") ?? "", /missing/i);
  assert.match(runCheck(["node a.mjs && node b.mjs"], "cd /repo && node a.mjs || node b.mjs") ?? "", /unverified chaining/i);
});

test("plan review follow-up requires revised content and injects Revised plan and scopeHint", async (t) => {
  const f = setupFixture(t);
  f.setReply(() => JSON.stringify({
    verdict: "REQUEST_CHANGES",
    summary: "clarify step 2",
    findings: [{ severity: "high", file: "src/a.ts", line: 1, issue: "missing check", in_scope: true }],
  }));
  const rev1 = await f.manager.review({
    cwd: f.cwd,
    conversationId: "plan-fu",
    target: "plan",
    plan: "Initial plan",
  });

  await assert.rejects(
    () => f.manager.review({ cwd: f.cwd, conversationId: "plan-fu", target: "plan", previousReviewJob: rev1.job_id }),
    /requires revised "plan" text/,
  );

  f.setReply(() => JSON.stringify({ verdict: "APPROVE", summary: "ok", findings: [] }));
  const rev2 = await f.manager.review({
    cwd: f.cwd,
    conversationId: "plan-fu",
    target: "plan",
    previousReviewJob: rev1.job_id,
    plan: "Updated plan with check",
    scopeHint: "Focus on step 2",
  });
  const p2 = fs.readFileSync(f.store.artifactPath(rev2.job_id, "prompt.md"), "utf8");
  assert.match(p2, /Revised plan to verify:\nUpdated plan with check/);
  assert.match(p2, /Review scope: Focus on step 2\./);

  const rev3 = await f.manager.review({
    cwd: f.cwd,
    conversationId: "plan-fu",
    target: "plan",
    previousReviewJob: rev1.job_id,
    scopeHint: "Verify revised section only",
  });
  const p3 = fs.readFileSync(f.store.artifactPath(rev3.job_id, "prompt.md"), "utf8");
  assert.match(p3, /Review scope: Verify revised section only\./);
});

test("isKnownToolchainDaemonCommand classifies JVM/Xcode/Hvigor daemons strictly", () => {
  assert.equal(isKnownToolchainDaemonCommand("/usr/bin/java -Xmx2g -cp gradle.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.7"), true);
  assert.equal(isKnownToolchainDaemonCommand("/Library/Java/JavaVirtualMachines/jdk/bin/java -cp kotlin.jar org.jetbrains.kotlin.daemon.KotlinCompileDaemon"), true);
  assert.equal(isKnownToolchainDaemonCommand("/Applications/Xcode.app/Contents/Developer/usr/bin/ibtoold --agent"), true);
  assert.equal(isKnownToolchainDaemonCommand("/Applications/Xcode-16.app/Contents/SharedFrameworks/SwiftBuild.framework/Versions/A/PlugIns/SWBBuildService.bundle/Contents/MacOS/SWBBuildService"), true);
  assert.equal(isKnownToolchainDaemonCommand("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/XPCServices/CoreSimulatorService"), true);
  assert.equal(isKnownToolchainDaemonCommand("/opt/hvigor/node_modules/@ohos/hvigor/bin/hvigor-daemon.js --daemon"), true);
  assert.equal(isKnownToolchainDaemonCommand("node --max-old-space-size=4096 /opt/hvigor/node_modules/@ohos/hvigor/bin/hvigor-daemon.js"), true);
  assert.equal(isKnownToolchainDaemonCommand("node /opt/hvigor/node_modules/@ohos/hvigor/src/daemon/server.js"), true);

  assert.equal(isKnownToolchainDaemonCommand("node server.js"), false);
  assert.equal(isKnownToolchainDaemonCommand("node /tmp/hvigor-daemon.js"), false);
  assert.equal(isKnownToolchainDaemonCommand("node server.js --log-dir=/tmp/@ohos/hvigor/daemon"), false);
  assert.equal(isKnownToolchainDaemonCommand("python3 -m http.server"), false);
  assert.equal(isKnownToolchainDaemonCommand("python3 app.py @ohos/hvigor daemon"), false);
  assert.equal(isKnownToolchainDaemonCommand("/bin/sh -c sleep 10"), false);
  assert.equal(isKnownToolchainDaemonCommand('/bin/sh -c "echo @ohos/hvigor daemon"'), false);
  assert.equal(isKnownToolchainDaemonCommand("node -r ./evil.js /opt/hvigor/node_modules/@ohos/hvigor/bin/hvigor-daemon.js"), false);
  assert.equal(isKnownToolchainDaemonCommand("/tmp/fake/ibtoold --agent"), false);
  assert.equal(isKnownToolchainDaemonCommand("/usr/bin/java -jar app.jar"), false);
});

test("benign detached toolchain daemon exempts lock on clean completion but retains lock on cancel", async (t) => {
  setToolchainDaemonClassifierForTests((cmd) => cmd.includes("cc-benign-daemon-marker"));
  t.after(() => setToolchainDaemonClassifierForTests(undefined));

  const spawnDetachedDaemonWorker = (tCtx: TestContext, markerFile: string, delayBeforeExitMs = 150) => {
    const childPids: number[] = [];
    tCtx.after(() => {
      for (const pid of childPids) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    });
    const drv: WorkerDriver = {
      name: "codex",
      capabilities: { resume: true, readOnly: true, images: false, model: true, reasoningEffort: true, requireTurnCompleted: true },
      checkHealth: async () => ({ ok: true, worker: "codex" }),
      takeoverCommand: (id) => `codex resume ${id}`,
      start(_req, cb) {
        const daemon = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)", "cc-benign-daemon-marker"], {
          detached: true,
          stdio: "ignore",
        });
        const daemonPid = daemon.pid!;
        childPids.push(daemonPid);
        daemon.unref();
        const leader = spawn(process.execPath, [
          "-e",
          `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(markerFile)}, String(${daemonPid})); setTimeout(() => process.exit(0), ${delayBeforeExitMs});`,
        ], { detached: true, stdio: "ignore" });
        const leaderPid = leader.pid!;
        childPids.push(leaderPid);
        queueMicrotask(() => {
          const identity = readProcessIdentity(leaderPid);
          cb.onSpawned?.(leaderPid, identity);
          cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: `daemon-s-${leaderPid}` }));
          cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }));
          cb.onStdoutLine(JSON.stringify({ type: "turn.completed" }));
          leader.once("exit", (code, signal) => {
            cb.onExit({ exitCode: code, signal });
          });
        });
        return {
          pid: leaderPid,
          cancel() {
            try { process.kill(-leaderPid, "SIGKILL"); } catch {}
            return true;
          },
        };
      },
    };
    return { drv, childPids };
  };

  // (1) Clean exit 0 with detached benign daemon releases lock without live_descendants_retained_lock
  {
    const f = setupFixture(t, { gitRepo: true });
    await f.initGit();
    const markerFile = path.join(f.dir, "daemon-pid-1.txt");
    const { drv, childPids } = spawnDetachedDaemonWorker(t, markerFile, 120);
    f.registry.register(drv);
    const mgr = new JobManager(f.config, f.store, f.bindings, f.registry);
    const origRead = readProcessIdentity;
    // Use real manager send, inject daemon member into activeJobs right after launch
    const sendPromise = mgr.send({ cwd: f.cwd, conversationId: "conv-daemon-ok", message: "build" });
    await new Promise((r) => setTimeout(r, 40));
    const activeMap = (mgr as unknown as { activeJobs: Map<string, { knownGroupMembers?: Array<{ pid: number; identity: string }> }> }).activeJobs;
    const daemonPid = Number(fs.readFileSync(markerFile, "utf8"));
    const daemonIdentity = origRead(daemonPid)!;
    assert.ok(daemonIdentity);
    for (const active of activeMap.values()) {
      active.knownGroupMembers = [...(active.knownGroupMembers ?? []), { pid: daemonPid, identity: daemonIdentity }];
    }
    const brief = await sendPromise;
    assert.equal(brief.status, "completed");
    assert.ok(!brief.warnings?.includes("live_descendants_retained_lock"));
    // Workspace lock must be released immediately so a follow-up job can start
    const locksDir = path.join(f.config.runsDir, ".locks");
    const lockFiles = fs.existsSync(locksDir) ? fs.readdirSync(locksDir) : [];
    assert.equal(lockFiles.filter((name) => name.endsWith(".lock")).length, 0);
    for (const pid of childPids) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }

  // (2) Cancelled during finalizeJob async git collection retains lock and emits live_descendants_retained_lock even for benign daemon
  {
    const f = setupFixture(t, { gitRepo: true });
    await f.initGit();
    const markerFile = path.join(f.dir, "daemon-pid-2.txt");
    const { drv, childPids } = spawnDetachedDaemonWorker(t, markerFile, 120);
    f.registry.register(drv);
    const mgr = new JobManager(f.config, f.store, f.bindings, f.registry);
    const sendPromise = mgr.send({ cwd: f.cwd, conversationId: "conv-daemon-cancel", message: "build", async: true });
    const started = await sendPromise;
    await new Promise((r) => setTimeout(r, 40));
    const activeMap = (mgr as unknown as {
      activeJobs: Map<string, {
        knownGroupMembers?: Array<{ pid: number; identity: string }>;
        finalizing?: boolean;
        pendingTerminalStatus?: string;
        pendingTerminalError?: string;
      }>;
    }).activeJobs;
    const daemonPid = Number(fs.readFileSync(markerFile, "utf8"));
    const daemonIdentity = readProcessIdentity(daemonPid)!;
    const active = activeMap.get(started.job_id)!;
    active.knownGroupMembers = [...(active.knownGroupMembers ?? []), { pid: daemonPid, identity: daemonIdentity }];
    // Wait until finalizeJob enters async git evidence collection (after initial exit=0 check), then inject cancel
    const waitFinalizingDeadline = Date.now() + 3000;
    while (!active.finalizing && Date.now() < waitFinalizingDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    active.pendingTerminalStatus = "cancelled";
    active.pendingTerminalError = "Cancelled during finalize";
    const brief = await mgr.wait(started.job_id, 5);
    assert.equal(brief.status, "cancelled");
    assert.ok(brief.warnings?.includes("live_descendants_retained_lock"));
    const locksDir = path.join(f.config.runsDir, ".locks");
    const lockFiles = fs.existsSync(locksDir) ? fs.readdirSync(locksDir) : [];
    assert.ok(lockFiles.filter((name) => name.endsWith(".lock")).length > 0, "workspace lock must stay retained on cancel");
    for (const pid of childPids) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
});

test("#lane defaults to <=2s wait cap and returns running with await_command", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v22-lane-wait-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "45",
    COMMANDCODEX_DETACH_JOBS: "false",
  });
  let finishSlow!: () => void;
  const slowDriver: WorkerDriver = {
    name: "codex",
    capabilities: { resume: true, readOnly: true, images: false, model: true, reasoningEffort: true, requireTurnCompleted: true },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(_req, cb) {
      const timer = setTimeout(() => {
        cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "slow done" } }));
        cb.onStdoutLine(JSON.stringify({ type: "turn.completed" }));
        cb.onExit({ exitCode: 0, signal: null });
      }, 3200);
      finishSlow = () => {
        clearTimeout(timer);
        cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "slow done" } }));
        cb.onStdoutLine(JSON.stringify({ type: "turn.completed" }));
        cb.onExit({ exitCode: 0, signal: null });
      };
      queueMicrotask(() => {
        cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: "lane-slow-1" }));
      });
      return { pid: undefined, cancel: () => { clearTimeout(timer); return true; } };
    },
  };
  const registry = new DriverRegistry();
  registry.register(slowDriver);
  const manager = new JobManager(config, new RunStore(config.runsDir), new BindingStore(config.bindingsFile), registry);
  t.after(async () => {
    await manager.shutdown(100);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const t0 = Date.now();
  const brief = await manager.send({ cwd, conversationId: "conv-lane-cap", lane: "ios", message: "slow lane" });
  const elapsed = Date.now() - t0;
  assert.equal(brief.status, "running");
  assert.ok(brief.await_command, "expected await_command on running lane brief");
  assert.ok(elapsed < 2800, `expected lane wait <=2s cap, got ${elapsed}ms`);
  finishSlow();
  const done = await manager.wait(brief.job_id, 5);
  assert.equal(done.status, "completed");
});

test("verify_commands allows leading pipeline segment before && target while rejecting unsafe chaining", () => {
  const runCheck = (verifyCommands: string[], actualCmd: string) => {
    const state = {
      anonCommandSeq: 0,
      activeCommands: new Map(),
      verifyCommands,
      verifyOutcomes: new Map(),
      commandRepeatCount: 0,
    };
    trackCommandActivity(
      state,
      { kind: "command", timestamp: new Date().toISOString(), command: actualCmd, exitCode: 0, status: "completed" },
      actualCmd,
      Date.now(),
    );
    return describeUnverifiedCommands(state);
  };

  assert.equal(
    runCheck(
      ["bash scripts/run_logic_tests.sh"],
      "cd /repo && grep -n foo a.m | head -20 && bash scripts/run_logic_tests.sh",
    ),
    undefined,
  );
  assert.match(runCheck(["bash scripts/run_logic_tests.sh"], "bash scripts/run_logic_tests.sh | head -20") ?? "", /unverified chaining/i);
  assert.match(runCheck(["bash scripts/run_logic_tests.sh"], "false || bash scripts/run_logic_tests.sh") ?? "", /unverified chaining/i);
  assert.match(runCheck(["bash scripts/run_logic_tests.sh"], "bash scripts/run_logic_tests.sh; true") ?? "", /unverified chaining/i);
  assert.match(runCheck(["bash scripts/run_logic_tests.sh"], "false | exit 0 && bash scripts/run_logic_tests.sh") ?? "", /unverified chaining/i);
});

test("projectBriefForMcp preserves running hint on non-list compact and reduced briefs within size cap", () => {
  const hint =
    "REQUIRED BEFORE ENDING TURN: Immediately run await_command in background via run_command (WaitMsBeforeAsync=500; omit NotificationTimeoutSeconds) to attach wakeup listener; ending your turn without attaching await_command will strand this job.";
  const runningBrief: JobBrief = {
    job_id: "job-running-hint",
    worker: "codex",
    kind: "send",
    status: "running",
    cwd: "/repo",
    conversation_id: "conv-hint",
    turn_number: 1,
    resumed_session: false,
    duration_ms: 1200,
    commands_run: [],
    watch_command: "ccx watch job-running-hint",
    artifacts_dir: "/tmp/cc/runs/job-running-hint",
    await_command: "node /tmp/cc/wait.mjs job-running-hint",
    hint,
  };

  // (a) Non-list compact preserves RUNNING_HINT
  const compact = projectBriefForMcp(runningBrief, "compact");
  assert.equal(compact.hint, hint);
  assert.match(String(compact.hint), /REQUIRED BEFORE ENDING TURN/);
  assert.match(String(compact.hint), /WaitMsBeforeAsync=500; omit NotificationTimeoutSeconds/);

  // (b) listRow omits hint for clean running brief without warnings
  const listRow = projectBriefForMcp(runningBrief, "compact", { listRow: true });
  assert.equal(listRow.hint, undefined);

  // (c) Reduced brief keeps await_command and running hint within COMPACT_BRIEF_MAX_BYTES
  const oversizedRunning: JobBrief = {
    ...runningBrief,
    last_message: "x".repeat(COMPACT_BRIEF_MAX_BYTES + 2048),
  };
  const reduced = projectBriefForMcp(oversizedRunning, "compact");
  assert.equal(reduced.await_command, runningBrief.await_command);
  assert.equal(reduced.hint, hint);
  assert.ok(Buffer.byteLength(JSON.stringify(reduced)) <= COMPACT_BRIEF_MAX_BYTES);

  // (d) Oversized running listRow still omits hint when warnings are empty
  const reducedListRow = projectBriefForMcp(oversizedRunning, "compact", { listRow: true });
  assert.equal(reducedListRow.await_command, runningBrief.await_command);
  assert.equal(reducedListRow.hint, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(reducedListRow)) <= COMPACT_BRIEF_MAX_BYTES);
});

test("review_rework_required clears bidirectionally across host and #lane for recordSendCompleted and clearReviewRework", (t) => {
  const base = path.join(path.resolve(import.meta.dirname, "../.."), "dist-test");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "cc-rework-clear-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 1;\n");
  const store = new GuardStore(path.join(dir, "guards"));
  const host = "conv-rework-host";
  const lane = "conv-rework-host#lane:w1";
  const seed = (convId: string, jobId: string, updatedAt: string) => {
    const file = store.fileFor(convId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      conversation_id: convId,
      review_rework_required: {
        review_job_id: jobId,
        cwd,
        repo_root: cwd,
        blocking_count: 1,
        updated_at: updatedAt,
      },
      updated_at: updatedAt,
    }, null, 2));
  };

  // recordSendCompleted(host) clears lane sibling.
  seed(host, "rev-h1", new Date().toISOString());
  seed(lane, "rev-l1", new Date().toISOString());
  store.recordSendCompleted(host, {
    sendJobId: "send-host-1",
    cwd,
    repoRoot: cwd,
    changedSourceFiles: [path.join(cwd, "src", "a.ts")],
  });
  assert.equal(store.get(host)?.review_rework_required, undefined);
  assert.equal(store.get(lane)?.review_rework_required, undefined);

  // recordSendCompleted(lane) clears host sibling.
  seed(host, "rev-h2", new Date().toISOString());
  seed(lane, "rev-l2", new Date().toISOString());
  store.recordSendCompleted(lane, {
    sendJobId: "send-lane-2",
    cwd,
    repoRoot: cwd,
    changedSourceFiles: [path.join(cwd, "src", "a.ts")],
  });
  assert.equal(store.get(host)?.review_rework_required, undefined);
  assert.equal(store.get(lane)?.review_rework_required, undefined);

  // clearReviewRework(host) clears lane sibling.
  seed(host, "rev-h3", new Date().toISOString());
  seed(lane, "rev-l3", new Date().toISOString());
  store.clearReviewRework(host, { cwd, repoRoot: cwd });
  assert.equal(store.get(host)?.review_rework_required, undefined);
  assert.equal(store.get(lane)?.review_rework_required, undefined);

  // clearReviewRework(lane) clears host sibling.
  seed(host, "rev-h4", new Date().toISOString());
  seed(lane, "rev-l4", new Date().toISOString());
  store.clearReviewRework(lane, { cwd, repoRoot: cwd });
  assert.equal(store.get(host)?.review_rework_required, undefined);
  assert.equal(store.get(lane)?.review_rework_required, undefined);
});

test("GuardStore ignores mismatched lane guard files during host rework clearing and send recording", (t) => {
  const base = path.join(path.resolve(import.meta.dirname, "../.."), "dist-test");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "cc-rework-mismatch-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  const sourceFile = path.join(cwd, "src", "a.ts");
  fs.writeFileSync(sourceFile, "export const a = 1;\n");
  const store = new GuardStore(path.join(dir, "guards"));
  const host = "conv-rework-mismatch-host";
  const laneW1 = `${host}#lane:w1`;
  const mismatchedFile = store.fileFor(laneW1);
  const updatedAt = new Date().toISOString();
  const raw = JSON.stringify({
    conversation_id: `${host}#lane:w2`,
    review_rework_required: {
      review_job_id: "rev-w2",
      cwd,
      repo_root: cwd,
      blocking_count: 1,
      updated_at: updatedAt,
    },
    updated_at: updatedAt,
  }, null, 2);
  fs.mkdirSync(path.dirname(mismatchedFile), { recursive: true });
  fs.writeFileSync(mismatchedFile, raw);
  const before = fs.readFileSync(mismatchedFile, "utf8");

  store.clearReviewRework(host, { cwd, repoRoot: cwd });
  assert.equal(fs.readFileSync(mismatchedFile, "utf8"), before);

  const state = store.recordSendCompleted(host, {
    sendJobId: "send-mismatch-1",
    cwd,
    repoRoot: cwd,
    changedSourceFiles: [sourceFile],
  });
  assert.equal(state?.review_rework_required, undefined);
  assert.equal(fs.readFileSync(mismatchedFile, "utf8"), before);

  const granted = store.grantDirectPatch(host, cwd, [sourceFile], "worker_session", 50);
  assert.deepEqual(granted.direct_patch?.allowed_files, [sourceFile]);
  assert.equal(fs.readFileSync(mismatchedFile, "utf8"), before);
});

test("review_rework_required sibling concurrent REQUEST_CHANGES between CAS phases is preserved", async (t) => {
  const base = path.join(path.resolve(import.meta.dirname, "../.."), "dist-test");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "cc-rework-cas-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a = 1;\n");
  const store = new GuardStore(path.join(dir, "guards"));
  const fileLockModule = path.resolve(import.meta.dirname, "../src/store/file-lock.js");

  const waitForFile = async (file: string, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!fs.existsSync(file)) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const spawnContender = (convId: string, nextJobId: string, readyFile: string) => {
    const siblingFile = store.fileFor(convId);
    const lockFile = `${siblingFile}.lock`;
    const nextState = {
      conversation_id: convId,
      review_rework_required: {
        review_job_id: nextJobId,
        cwd,
        repo_root: cwd,
        blocking_count: 2,
        updated_at: new Date().toISOString(),
      },
      updated_at: new Date().toISOString(),
    };
    const script = `
      import fs from "node:fs";
      import { acquireFileLock } from ${JSON.stringify(fileLockModule)};
      const lock = acquireFileLock(${JSON.stringify(lockFile)}, 5000);
      fs.writeFileSync(${JSON.stringify(readyFile)}, "1");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      fs.writeFileSync(${JSON.stringify(siblingFile)}, JSON.stringify(${JSON.stringify(nextState)}, null, 2));
      lock.release();
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const done = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    return { readyFile, done, stderr: () => stderr };
  };

  const seed = (convId: string, jobId: string) => {
    const file = store.fileFor(convId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      conversation_id: convId,
      review_rework_required: {
        review_job_id: jobId,
        cwd,
        repo_root: cwd,
        blocking_count: 1,
        updated_at: new Date().toISOString(),
      },
      updated_at: new Date().toISOString(),
    }, null, 2));
  };

  // clearReviewRework: host clears itself, sibling lane gets a newer REQUEST_CHANGES during CAS.
  const host1 = "conv-cas-host-1";
  const lane1 = "conv-cas-host-1#lane:w1";
  seed(host1, "rev-host-old");
  seed(lane1, "rev-lane-old");
  const ready1 = path.join(dir, "cas-ready-1");
  const contender1 = spawnContender(lane1, "rev-lane-new", ready1);
  await waitForFile(ready1);
  store.clearReviewRework(host1, { cwd, repoRoot: cwd });
  assert.equal(await contender1.done, 0, contender1.stderr());
  assert.equal(store.get(host1)?.review_rework_required, undefined);
  assert.equal(store.get(lane1)?.review_rework_required?.review_job_id, "rev-lane-new");
  assert.equal(store.get(lane1)?.review_rework_required?.blocking_count, 2);

  // recordSendCompleted: sibling lane gets a newer REQUEST_CHANGES during CAS.
  const host2 = "conv-cas-host-2";
  const lane2 = "conv-cas-host-2#lane:w1";
  seed(host2, "rev-host-old-2");
  seed(lane2, "rev-lane-old-2");
  const ready2 = path.join(dir, "cas-ready-2");
  const contender2 = spawnContender(lane2, "rev-lane-new-2", ready2);
  await waitForFile(ready2);
  store.recordSendCompleted(host2, {
    sendJobId: "send-cas-2",
    cwd,
    repoRoot: cwd,
    changedSourceFiles: [path.join(cwd, "src", "a.ts")],
  });
  assert.equal(await contender2.done, 0, contender2.stderr());
  assert.equal(store.get(host2)?.review_rework_required, undefined);
  assert.equal(store.get(lane2)?.review_rework_required?.review_job_id, "rev-lane-new-2");
});
