import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { DEFAULT_EXECUTOR_CHARTER, loadConfig, loadRolesConfig, saveRoleConfig } from "../src/config.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JobManager, projectBriefForMcp } from "../src/jobs/manager.js";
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
  assert.deepEqual(loadRolesConfig(rolesPath), { path: rolesPath, exists: false, roles: {} });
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
  const env = { ...process.env, COMMANDCODEX_HOME: dir };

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
