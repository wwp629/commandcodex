import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { loadConfig } from "../src/config.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JobManager, formatContextPacket, parseReviewResult } from "../src/jobs/manager.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { ConversationUsageStats, DriverCallbacks, HistoryRow, JobBrief, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const exec = promisify(execFile);
async function git(cwd: string, args: string[]): Promise<string> {
  return (await exec("git", args, { cwd, encoding: "utf8" })).stdout.trim();
}

async function setup(t: TestContext, repository = false) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v05-")));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  if (repository) {
    await git(cwd, ["init", "-q"]);
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "app.ts"), "committed\n");
    fs.writeFileSync(path.join(cwd, "README.md"), "committed\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "initial"]);
    await git(cwd, ["branch", "base"]);
  }
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_PERMISSION_MODE: "workspace-write", COMMANDCODEX_DEFAULT_WAIT_SECONDS: "3" });
  const store = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  let callbacks!: DriverCallbacks;
  let hold = false;
  const requests: WorkerRunRequest[] = [];
  const message = (cb: DriverCallbacks, text: string) => cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
  let behavior = (_req: WorkerRunRequest, cb: DriverCallbacks) => { message(cb, "completed"); };
  const driver: WorkerDriver = {
    name: "codex", capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ ok: true, worker: "codex" }), takeoverCommand: (id) => `codex resume ${id}`,
    start(req, cb) {
      requests.push(req); callbacks = cb;
      cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: req.sessionId ?? crypto.randomUUID() }));
      if (!hold) queueMicrotask(() => {
        behavior(req, cb);
        cb.onStdoutLine(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } }));
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
    },
  };
  registry.register(driver);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => { await manager.shutdown(100); fs.rmSync(dir, { recursive: true, force: true }); });
  return { cwd, dir, store, bindings, manager, requests, message,
    behavior: (fn: typeof behavior) => { behavior = fn; }, hold: () => { hold = true; },
    callbacks: () => callbacks, finish: () => callbacks.onExit({ exitCode: 0, signal: null }) };
}

test("context packets have a strict character budget and are injected on fresh sessions only", async (t) => {
  const f = await setup(t);
  const packet = { goal: "Implement the contract", decisions: ["one serial worker"], constraints: ["no schema migration"], files: ["src/app.ts"], verify_commands: ["npm test"] };
  assert.match(formatContextPacket(packet), /^\[Context handoff\]/);
  assert.match(formatContextPacket(packet), /one serial worker/);
  assert.match(formatContextPacket({ goal: "x".repeat(20000) }), /Goal: x/);
  assert.ok(formatContextPacket({ goal: "x".repeat(40000) }).length <= 32000);
  assert.match(formatContextPacket({ goal: "x".repeat(40000) }), /truncated/);
  assert.equal(formatContextPacket(packet, 0), "");
  await f.manager.send({ cwd: f.cwd, message: "first", contextPacket: packet, reasoningEffort: "high" });
  assert.match(f.requests[0].prompt, /Context handoff/);
  assert.match(f.requests[0].prompt, /npm test/);
  assert.equal(f.requests[0].reasoningEffort, "high");
  await f.manager.send({ cwd: f.cwd, message: "second", contextPacket: packet });
  assert.equal(f.requests[1].prompt, "second");
  await f.manager.send({ cwd: f.cwd, message: "fresh", contextPacket: packet, newSession: true });
  assert.match(f.requests[2].prompt, /Context handoff/);
});

test("review JSON is validated before brief clipping and worker reasoning is persisted and inspectable", async (t) => {
  const f = await setup(t);
  const result = { verdict: "REQUEST_CHANGES", summary: "Fix the missing check", findings: [
    { severity: "high", file: "src/app.ts", line: 12, issue: "Unchecked state", suggestion: "Validate before writing" },
  ] };
  f.behavior((_req, cb) => {
    cb.onStdoutLine(JSON.stringify({ type: "item.started", item: { id: "r", type: "reasoning", text: "Inspecting state" } }));
    cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { id: "r", type: "reasoning", text: "Inspected state and tests" } }));
    f.message(cb, "Detailed review prose.\n".repeat(500) + "\n```json\n" + JSON.stringify(result) + "\n```");
  });
  const brief = await f.manager.review({ cwd: f.cwd, reasoningEffort: "xhigh" });
  const expected = { ...result, blocking_count: 1 };
  assert.equal(brief.status, "completed");
  assert.equal(brief.last_message_truncated, true);
  assert.deepEqual(brief.review_result, expected);
  assert.equal(brief.reasoning_effort, "xhigh");
  assert.equal(brief.has_reasoning, true);
  assert.deepEqual(f.store.getMeta(brief.job_id)?.review_result, expected);
  assert.deepEqual(f.store.getSummary(brief.job_id)?.review_result, expected);
  const artifact = await f.manager.inspect(brief.job_id, "reasoning");
  assert.equal(artifact.content, "Inspected state and tests");
  assert.match(f.requests[0].prompt, /fenced ```json/);
});

test("missing/malformed/invalid verdicts are INCOMPLETE and structured=false preserves plain review behavior", async (t) => {
  for (const text of ["APPROVE", "```json\n{broken\n```", '{"verdict":"APPROVE"}',
    '{"verdict":"APPROVE","findings":[{"severity":"unknown","issue":"bad"}]}',
    '```json\n{"verdict":"APPROVE","findings":[]}\n```\nActually the review failed.']) {
    const result = parseReviewResult(text);
    assert.equal(result.verdict, "INCOMPLETE");
    assert.ok(result.parse_error);
  }
  const f = await setup(t);
  f.behavior((_req, cb) => f.message(cb, "Manual prose verdict"));
  const missing = await f.manager.review({ cwd: f.cwd });
  assert.equal(missing.review_result?.verdict, "INCOMPLETE");
  const plain = await f.manager.review({ cwd: f.cwd, structured: false });
  assert.equal(plain.review_result, undefined);
  assert.doesNotMatch(f.requests[1].prompt, /```json/);
});

test("turn.failed followed by exit zero is a failed job and cannot produce a successful review verdict", async (t) => {
  const f = await setup(t);
  f.behavior((_req, cb) => {
    f.message(cb, '```json\n{"verdict":"APPROVE","findings":[]}\n```');
    cb.onStdoutLine('{"type":"turn.failed","error":{"message":"worker protocol failure"}}');
  });
  const brief = await f.manager.review({ cwd: f.cwd });
  assert.equal(brief.status, "failed");
  assert.equal(brief.exit_code, 0);
  assert.match(brief.error ?? "", /worker protocol failure/);
  assert.equal(brief.review_result?.verdict, "INCOMPLETE");
});

test("turn patches retain dirty preimages, remain immutable, and report advisory scope violations", async (t) => {
  const f = await setup(t, true);
  fs.writeFileSync(path.join(f.cwd, "src", "app.ts"), "before this turn\n");
  const stashes = await git(f.cwd, ["stash", "list"]);
  f.behavior((_req, cb) => {
    fs.writeFileSync(path.join(f.cwd, "src", "app.ts"), "after this turn\n");
    fs.writeFileSync(path.join(f.cwd, "README.md"), "unexpected edit\n");
    f.message(cb, "changed two files");
  });
  const brief = await f.manager.send({ cwd: f.cwd, message: "edit", allowedPaths: ["src/"] });
  assert.deepEqual(brief.git_evidence?.unexpected_changed_files, ["README.md"]);
  assert.equal(brief.has_turn_diff, true);
  assert.ok(brief.turn_baseline_ref);
  assert.equal(brief.turn_baseline_ref, brief.git_evidence?.turn_baseline_ref);
  assert.match(brief.hint ?? "", /turn.patch.*git diff/);
  assert.equal(await git(f.cwd, ["stash", "list"]), stashes);
  const patch = (await f.manager.inspect(brief.job_id, "turn_diff")).content as string;
  assert.match(patch, /-before this turn/);
  assert.match(patch, /\+after this turn/);
  assert.equal(f.store.getMeta(brief.job_id)?.has_turn_diff, true);
  fs.writeFileSync(path.join(f.cwd, "src", "app.ts"), "subsequent change\n");
  assert.equal((await f.manager.inspect(brief.job_id, "turn_diff")).content, patch);
  assert.equal((await f.manager.inspect(brief.job_id, "diff")).live_workspace, true);
});

test("base_ref review pins its scope, invalid refs release reservations before a later send", async (t) => {
  const f = await setup(t, true);
  const base = await git(f.cwd, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(f.cwd, "src", "app.ts"), "branch commit\n");
  await git(f.cwd, ["add", "."]);
  await git(f.cwd, ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "branch"]);
  fs.writeFileSync(path.join(f.cwd, "untracked.txt"), "dirty\n");
  f.behavior((_req, cb) => f.message(cb, '```json\n{"verdict":"APPROVE","findings":[]}\n```'));
  const brief = await f.manager.review({ cwd: f.cwd, baseRef: "base", reasoningEffort: "high" });
  assert.equal(brief.review_scope?.base_sha, base);
  assert.equal(brief.review_scope?.merge_base_sha, base);
  assert.deepEqual(brief.review_scope?.scope_files, ["src/app.ts", "untracked.txt"]);
  assert.ok(f.requests[0].prompt.includes(base));
  assert.ok(f.requests[0].prompt.includes(brief.review_scope!.head_sha!));
  const count = f.requests.length;
  await assert.rejects(f.manager.review({ cwd: f.cwd, baseRef: "invalid-base" }), /Invalid base_ref/);
  assert.equal(f.requests.length, count);
  assert.equal((await f.manager.send({ cwd: f.cwd, message: "recover" })).status, "completed");
});

test("compact history and session get aggregate all usage before pagination and preserve verbose opt-in", async (t) => {
  const f = await setup(t);
  f.behavior((_req, cb) => f.message(cb, "long response ".repeat(1000)));
  await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "first" });
  await f.manager.send({ cwd: f.cwd, conversationId: "pair", message: "second", newSession: true });
  await f.manager.review({ cwd: f.cwd, conversationId: "pair" });
  const history = f.manager.session({ action: "history", conversationId: "pair", limit: 1, offset: 1 });
  const jobs = history.jobs as HistoryRow[];
  assert.equal(history.total, 3);
  assert.equal(jobs.length, 1);
  assert.ok(jobs[0].last_message_preview!.length <= 240);
  assert.equal("last_message" in jobs[0], false);
  assert.equal("git_evidence" in jobs[0], false);
  const stats = history.usage_totals as ConversationUsageStats;
  assert.equal(stats.total_input_tokens, 300);
  assert.equal(stats.cache_hit_rate, 0.4);
  assert.equal(stats.jobs_with_usage, 3);
  assert.equal(Object.keys(stats.by_session).length, 2);
  assert.deepEqual(f.manager.session({ action: "get", conversationId: "pair" }).usage_totals, stats);
  const verbose = f.manager.session({ action: "history", conversationId: "pair", verbose: true });
  assert.ok((verbose.jobs as JobBrief[])[0].last_message!.length > 240);
});

test("send/wait progress listeners stop at Auto-Async deferral and completion, including failed observers", async (t) => {
  const f = await setup(t);
  f.hold();
  const sendProgress: JobBrief[] = [];
  const running = await f.manager.send({ cwd: f.cwd, message: "hold", waitSeconds: 0, onProgress: (brief) => { sendProgress.push(brief); } });
  assert.ok(sendProgress.length > 0);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const sendCount = sendProgress.length;
  now += 2000;
  f.callbacks().onStderrChunk("later activity");
  assert.equal(sendProgress.length, sendCount);
  const waitProgress: JobBrief[] = [];
  await f.manager.wait(running.job_id, 0, undefined, (brief) => { waitProgress.push(brief); });
  const waitCount = waitProgress.length;
  now += 2000;
  f.callbacks().onStderrChunk("after wait deferral");
  assert.equal(waitProgress.length, waitCount);
  const completing: JobBrief[] = [];
  const pending = f.manager.wait(running.job_id, 3, undefined, (brief) => { completing.push(brief); });
  now += 2000;
  f.callbacks().onStderrChunk("observed activity");
  assert.ok(completing.length >= 2);
  const broken = f.manager.wait(running.job_id, 3, undefined, () => Promise.reject(new Error("observer unavailable")));
  f.finish();
  assert.equal((await pending).status, "completed");
  assert.equal((await broken).status, "completed");
});

test("artifact failures remain visible in persisted summaries without claiming unavailable reasoning or patch files", async (t) => {
  const f = await setup(t, true);
  f.behavior((_req, cb) => {
    cb.onStdoutLine('{"type":"item.completed","item":{"type":"reasoning","text":"worker reasoning"}}');
    fs.writeFileSync(path.join(f.cwd, "README.md"), "outside the allowed scope\n");
    f.message(cb, "done");
  });
  f.store.writeReasoning = () => { throw new Error("reasoning disk error"); };
  f.store.writeTurnPatch = () => { throw new Error("patch disk error"); };
  t.mock.method(console, "error", () => {});
  const result = await f.manager.send({ cwd: f.cwd, message: "edit", allowedPaths: ["src"] });
  assert.equal(result.status, "completed");
  assert.equal(result.has_turn_diff, undefined);
  assert.equal(result.has_reasoning, undefined);
  assert.match(result.error ?? "", /patch disk error/);
  assert.match(f.store.getSummary(result.job_id)?.error ?? "", /reasoning disk error/);
  assert.doesNotMatch(result.hint ?? "", /saved turn patch/);
});
