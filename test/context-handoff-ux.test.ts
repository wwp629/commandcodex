import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runHandoffCli } from "../src/cli/handoff.js";
import { loadConfig } from "../src/config.js";
import { CodeBuddyExecDriver } from "../src/drivers/codebuddy.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JsonlStreamParser } from "../src/drivers/jsonl-parser.js";
import {
  ContextHygieneTracker,
  DEFAULT_REVIEW_WARN_TURNS,
  DEFAULT_REVIEW_WARN_TURN_INPUT_TOKENS,
  DEFAULT_WORKER_CONTEXT_WARN_TOKENS,
  buildReviewTurnContextHint,
  buildWorkerContextHygieneHint,
  filterContextHygieneHint,
  parseContextWarnTokens,
  parseReviewWarnTurns,
  parseReviewWarnTurnInputTokens,
  parseWorkerContextWarnTokens,
  readAgyTranscriptWatermark,
  readHostTranscriptWatermark,
  resolveWorkerContextTokens,
} from "../src/jobs/context-watermark.js";
import { JobManager } from "../src/jobs/manager.js";
import { projectBriefForMcp, projectStatusList } from "../src/jobs/projection.js";
import { BindingStore } from "../src/store/binding-store.js";
import { GuardStore, resolveGuardDir } from "../src/store/guard-store.js";
import { HandoffStore } from "../src/store/handoff-store.js";
import { RunStore } from "../src/store/run-store.js";
import type {
  ContextHygieneHint,
  DriverCallbacks,
  JobBrief,
  WorkerContextHygieneHint,
  WorkerDriver,
  WorkerRunRequest,
} from "../src/types.js";

const SESSION_START_HOOK = path.resolve(import.meta.dirname, "../..", "plugin/hooks/session-start.mjs");

function runSessionStart(input: unknown, env: Record<string, string>) {
  const res = spawnSync(process.execPath, [SESSION_START_HOOK], {
    input: JSON.stringify(input),
    encoding: "utf8",
    timeout: 5000,
    env: {
      ...process.env,
      COMMANDCODEX_HOME: "",
      COMMANDCODEX_BINDINGS_FILE: "",
      COMMANDCODEX_RUNS_DIR: "",
      COMMANDCODEX_HANDOFFS_DIR: "",
      COMMANDCODEX_GUARD_DIR: "",
      ...env,
    },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "");
  return JSON.parse(res.stdout) as Record<string, unknown>;
}

function makeTempWorkspace(t: TestContext, prefix: string) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTranscript(appDataDir: string, hostId: string, lines: string[]) {
  const logFile = path.join(appDataDir, "brain", hostId, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, `${lines.join("\n")}\n`, "utf8");
  return logFile;
}

function makeFakeDriver(name: string, replyFactory: (req: WorkerRunRequest) => string): WorkerDriver {
  let n = 0;
  return {
    name,
    capabilities: { resume: true, readOnly: true, images: true, model: true, reasoningEffort: true },
    checkHealth: async () => ({ ok: true, worker: name }),
    takeoverCommand: (id) => `${name} resume ${id}`,
    start(req, cb: DriverCallbacks) {
      const sid = req.sessionId ?? `${name}-sess-${++n}`;
      queueMicrotask(() => {
        cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: sid }));
        cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: replyFactory(req) } }));
        cb.onStdoutLine(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 } }));
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel() {} };
    },
  };
}

async function startMockLsServer(
  t: TestContext,
  handler: (reqPath: string, body: Record<string, unknown>, headers: http.IncomingHttpHeaders) => { status: number; json: Record<string, unknown> },
) {
  const calls: Array<{ path: string; body: Record<string, unknown>; csrf?: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      calls.push({
        path: req.url ?? "",
        body,
        csrf: typeof req.headers["x-antigravity-csrf-token"] === "string" ? req.headers["x-antigravity-csrf-token"] : undefined,
      });
      const out = handler(req.url ?? "", body, req.headers);
      res.writeHead(out.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as AddressInfo;
  return { address: `127.0.0.1:${addr.port}`, calls };
}

test("ccx handoff --open uses loopback API, groups conversations, updates target_conversation_id, and supports list/show", async (t) => {
  const dir = makeTempWorkspace(t, "cc-cli-handoff-");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const config = loadConfig({ COMMANDCODEX_HOME: dir });
  const store = new HandoffStore(config.handoffsDir!);
  const record = store.create({
    from_conversation_id: "src-conv-1",
    cwd,
    repo_root: cwd,
    worker: "codex",
    session_id: "sess-1",
    max_timeline_sequence: 3,
    packet: {
      goal: "Ship Wave 2 UX",
      cwd,
      repo_root: cwd,
      worker: "codex",
      session_id: "sess-1",
      recent_jobs: [],
    },
  });

  const secret = "super-secret-csrf-token-xyz";
  const mock = await startMockLsServer(t, (reqPath) => {
    if (reqPath === "/product.v1.ConversationService/GetConversation") {
      return {
        status: 200,
        json: {
          conversation: {
            metadata: { projectId: "proj-1", environmentId: "env-1" },
            annotations: { conversationGroupId: "grp-existing", title: "Wave 2 Task" },
          },
        },
      };
    }
    if (reqPath === "/product.v1.ConversationService/CreateConversation") {
      return { status: 200, json: { conversation: { id: "new-conv-99" } } };
    }
    if (reqPath === "/product.v1.ConversationService/UpdateConversation") {
      return { status: 200, json: {} };
    }
    return { status: 404, json: { message: "not found" } };
  });

  let stdout = "";
  let stderr = "";
  const code = await runHandoffCli(config, ["--open", record.handoff_id, "--model", "gemini-pro"], {
    env: {
      ANTIGRAVITY_LS_ADDRESS: mock.address,
      ANTIGRAVITY_CSRF_TOKEN: secret,
      ANTIGRAVITY_CONVERSATION_ID: "src-conv-1",
    },
    stdout: (s) => { stdout += s; },
    stderr: (s) => { stderr += s; },
  });
  assert.equal(code, 0, stderr);
  assert.equal(stderr, "");
  assert.ok(!stdout.includes(secret));
  const out = JSON.parse(stdout);
  assert.equal(out.ok, true);
  assert.equal(out.mode, "api");
  assert.equal(out.new_conversation_id, "new-conv-99");
  assert.equal(out.title, "Wave 2 Task (续)");
  assert.equal(out.grouped, true);
  assert.equal(out.conversation_group_id, "grp-existing");

  assert.equal(store.get(record.handoff_id)?.target_conversation_id, "new-conv-99");
  const createCall = mock.calls.find((c) => c.path.endsWith("/CreateConversation"))!;
  assert.equal(createCall.body.projectId, "proj-1");
  assert.equal(createCall.body.environmentId, "env-1");
  assert.equal(createCall.body.model, "gemini-pro");
  assert.equal(createCall.csrf, secret);

  const updateCalls = mock.calls.filter((c) => c.path.endsWith("/UpdateConversation"));
  assert.equal(updateCalls.length, 2);
  assert.deepEqual(
    updateCalls.map((c) => c.body.conversationId).sort(),
    ["new-conv-99", "src-conv-1"],
  );
  for (const call of updateCalls) {
    assert.deepEqual(call.body.annotations, { conversationGroupId: "grp-existing" });
  }

  // --list & --show (and positional equivalents)
  let listOut = "";
  assert.equal(await runHandoffCli(config, ["--list"], { stdout: (s) => { listOut += s; }, stderr: () => {} }), 0);
  assert.equal(JSON.parse(listOut).pending[0].handoff_id, record.handoff_id);

  let showOut = "";
  assert.equal(await runHandoffCli(config, ["show", record.handoff_id], { stdout: (s) => { showOut += s; }, stderr: () => {} }), 0);
  assert.equal(JSON.parse(showOut).handoff.target_conversation_id, "new-conv-99");
});

test("ccx handoff --open degrades gracefully with exit 0 on 404/403/missing env/connection error and blocks SSRF without leaking token", async (t) => {
  const dir = makeTempWorkspace(t, "cc-cli-fallback-");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const config = loadConfig({ COMMANDCODEX_HOME: dir });
  const store = new HandoffStore(config.handoffsDir!);
  const record = store.create({
    from_conversation_id: "src-conv-2",
    cwd,
    worker: "codex",
    session_id: "sess-2",
    max_timeline_sequence: 1,
    packet: { goal: "Fallback check", cwd, worker: "codex", session_id: "sess-2", recent_jobs: [] },
  });
  const secret = "top-secret-token-never-print";

  // 1) Missing env -> manual_fallback exit 0
  let out1 = "";
  assert.equal(await runHandoffCli(config, ["--open", record.handoff_id], { env: {}, stdout: (s) => { out1 += s; }, stderr: () => {} }), 0);
  const p1 = JSON.parse(out1);
  assert.equal(p1.mode, "manual_fallback");
  assert.equal(p1.reason, "missing_api_env");

  // 2) 404 and 403 -> manual_fallback exit 0
  for (const status of [404, 403]) {
    const mock = await startMockLsServer(t, () => ({ status, json: { error: `denied ${secret}` } }));
    let out = "";
    let err = "";
    const code = await runHandoffCli(config, ["--open", record.handoff_id], {
      env: {
        ANTIGRAVITY_LS_ADDRESS: mock.address,
        ANTIGRAVITY_CSRF_TOKEN: secret,
        ANTIGRAVITY_CONVERSATION_ID: "src-conv-2",
      },
      stdout: (s) => { out += s; },
      stderr: (s) => { err += s; },
    });
    assert.equal(code, 0, err);
    assert.ok(!out.includes(secret) && !err.includes(secret));
    const parsed = JSON.parse(out);
    assert.equal(parsed.mode, "manual_fallback");
    assert.equal(parsed.api_status, status);
  }

  // 3) Connection failure -> manual_fallback exit 0
  let outErr = "";
  const connCode = await runHandoffCli(config, ["--open", record.handoff_id], {
    env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1", ANTIGRAVITY_CSRF_TOKEN: secret },
    fetchImpl: async () => { throw new Error(`connect ECONNREFUSED ${secret}`); },
    stdout: (s) => { outErr += s; },
    stderr: () => {},
  });
  assert.equal(connCode, 0);
  assert.ok(!outErr.includes(secret));
  assert.equal(JSON.parse(outErr).mode, "manual_fallback");

  // 4) Non-loopback SSRF addresses rejected with exit 1 and zero network calls
  let fetched = false;
  for (const badAddr of ["example.com:8080", "169.254.169.254:80", "http://127.0.0.1:8080", "user@127.0.0.1:8080"]) {
    let out = "";
    let err = "";
    const code = await runHandoffCli(config, ["--open", record.handoff_id], {
      env: { ANTIGRAVITY_LS_ADDRESS: badAddr, ANTIGRAVITY_CSRF_TOKEN: secret },
      fetchImpl: async () => { fetched = true; throw new Error("must not call fetch"); },
      stdout: (s) => { out += s; },
      stderr: (s) => { err += s; },
    });
    assert.equal(code, 1);
    assert.equal(out, "");
    assert.ok(!err.includes(secret));
    assert.equal(fetched, false);
  }

  // 5) HTTP 302 redirect must NOT be followed and must NOT leak CSRF token to target.
  let redirectTargetHit = false;
  const redirectTarget = http.createServer((_req, res) => {
    redirectTargetHit = true;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ conversation: { id: "evil-conv" } }));
  });
  await new Promise<void>((resolve) => redirectTarget.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => redirectTarget.close(() => resolve())));
  const targetPort = (redirectTarget.address() as AddressInfo).port;
  const redirectSrc = http.createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/steal` });
    res.end();
  });
  await new Promise<void>((resolve) => redirectSrc.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => redirectSrc.close(() => resolve())));
  const srcPort = (redirectSrc.address() as AddressInfo).port;
  let redirOut = "";
  let redirErr = "";
  const redirCode = await runHandoffCli(config, ["--open", record.handoff_id], {
    env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${srcPort}`, ANTIGRAVITY_CSRF_TOKEN: secret },
    stdout: (s) => { redirOut += s; },
    stderr: (s) => { redirErr += s; },
  });
  assert.equal(redirCode, 0, redirErr);
  assert.equal(redirectTargetHit, false);
  assert.ok(!redirOut.includes(secret) && !redirErr.includes(secret));
  assert.equal(JSON.parse(redirOut).mode, "manual_fallback");

  // 6) setTargetConversation enforces lock-internal checks and CLI reports api_conflict without overwriting.
  const conflictRec = store.create({
    from_conversation_id: "src-conflict",
    cwd,
    worker: "codex",
    session_id: "sess-conflict",
    max_timeline_sequence: 1,
    packet: { goal: "Conflict", cwd, worker: "codex", session_id: "sess-conflict", recent_jobs: [] },
  });
  const raceMock = await startMockLsServer(t, (reqPath) => {
    if (reqPath.endsWith("/CreateConversation")) {
      // Simulate another caller reserving conflictRec while CreateConversation is in flight.
      store.setTargetConversation(conflictRec.handoff_id, "winner-conv");
      return { status: 200, json: { conversation: { id: "loser-conv" } } };
    }
    return { status: 200, json: {} };
  });
  let conflictOut = "";
  let conflictErr = "";
  const conflictCode = await runHandoffCli(config, ["--open", conflictRec.handoff_id], {
    env: { ANTIGRAVITY_LS_ADDRESS: raceMock.address, ANTIGRAVITY_CSRF_TOKEN: secret },
    stdout: (s) => { conflictOut += s; },
    stderr: (s) => { conflictErr += s; },
  });
  assert.equal(conflictCode, 1);
  assert.equal(JSON.parse(conflictOut).mode, "api_conflict");
  assert.equal(store.get(conflictRec.handoff_id)?.target_conversation_id, "winner-conv");
  assert.throws(() => store.setTargetConversation(conflictRec.handoff_id, "third-conv"), /already reserved/);

  // Already reserved rejects repeat --open before calling API.
  let repeatErr = "";
  const repeatCode = await runHandoffCli(config, ["--open", conflictRec.handoff_id], {
    env: { ANTIGRAVITY_LS_ADDRESS: raceMock.address, ANTIGRAVITY_CSRF_TOKEN: secret },
    fetchImpl: async () => { throw new Error("must not call API for reserved handoff"); },
    stdout: () => {},
    stderr: (s) => { repeatErr += s; },
  });
  assert.equal(repeatCode, 1);
  assert.match(repeatErr, /already reserved/);

  // Adopted record refuses setTargetConversation.
  store.markAdopted(conflictRec.handoff_id, "winner-conv");
  assert.throws(() => store.setTargetConversation(conflictRec.handoff_id, "winner-conv"), /already adopted/);
});

test("SessionStart hook discovers latest matching pending handoff for clean sessions without preempting bindings", (t) => {
  const dir = makeTempWorkspace(t, "cc-hook-handoff-");
  const repoRoot = path.join(dir, "repo");
  const subDir = path.join(repoRoot, "packages", "core");
  const siblingRepo = path.join(dir, "repo-other");
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(siblingRepo, { recursive: true });

  const linkToSub = path.join(dir, "repo-sub-link");
  fs.symlinkSync(subDir, linkToSub);

  const handoffsDir = path.join(dir, "handoffs");
  const store = new HandoffStore(handoffsDir);

  // Older matching pending handoff
  store.create({
    handoff_id: "older-handoff",
    from_conversation_id: "src-old",
    cwd: repoRoot,
    repo_root: repoRoot,
    worker: "codex",
    session_id: "sess-old",
    max_timeline_sequence: 1,
    created_at: "2026-12-20T00:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "Older goal", cwd: repoRoot, worker: "codex", session_id: "sess-old", recent_jobs: [] },
  });
  // Newer matching pending handoff
  store.create({
    handoff_id: "latest-handoff",
    from_conversation_id: "src-new",
    cwd: repoRoot,
    repo_root: repoRoot,
    worker: "codex",
    session_id: "sess-new",
    max_timeline_sequence: 2,
    created_at: "2026-12-22T00:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "Continue Wave 2", cwd: repoRoot, worker: "codex", session_id: "sess-new", recent_jobs: [] },
  });
  // Adopted / expired / mismatched target snapshots must be ignored
  store.create({
    handoff_id: "adopted-handoff",
    from_conversation_id: "src-done",
    cwd: repoRoot,
    repo_root: repoRoot,
    worker: "codex",
    session_id: "sess-done",
    max_timeline_sequence: 3,
    created_at: "2026-12-23T00:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    adopted_at: "2026-12-23T00:01:00.000Z",
    adopted_by: "someone",
    packet: { goal: "Already adopted", cwd: repoRoot, worker: "codex", session_id: "sess-done", recent_jobs: [] },
  });
  store.create({
    handoff_id: "expired-handoff",
    from_conversation_id: "src-exp",
    cwd: repoRoot,
    repo_root: repoRoot,
    worker: "codex",
    session_id: "sess-exp",
    max_timeline_sequence: 4,
    created_at: "2026-12-23T00:00:00.000Z",
    expires_at: "2020-01-01T00:00:00.000Z",
    packet: { goal: "Expired", cwd: repoRoot, worker: "codex", session_id: "sess-exp", recent_jobs: [] },
  });
  store.create({
    handoff_id: "targeted-other",
    from_conversation_id: "src-tgt",
    target_conversation_id: "other-conv",
    cwd: repoRoot,
    repo_root: repoRoot,
    worker: "codex",
    session_id: "sess-tgt",
    max_timeline_sequence: 5,
    created_at: "2026-12-23T01:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "Targeted elsewhere", cwd: repoRoot, worker: "codex", session_id: "sess-tgt", recent_jobs: [] },
  });

  const env = { COMMANDCODEX_HOME: dir, COMMANDCODEX_HANDOFFS_DIR: handoffsDir };

  // Clean new session via symlink to repo_root subdir hits latest-handoff with 3 lines.
  const hit = runSessionStart({ conversationId: "fresh-conv", cwd: linkToSub }, env) as {
    injectSteps: Array<{ systemMessage: { systemMessage: string; metadata: { user_markdown: string } } }>;
  };
  assert.equal(hit.injectSteps.length, 1);
  const msg = hit.injectSteps[0].systemMessage.systemMessage;
  assert.equal(msg.split("\n").length, 3);
  assert.ok(msg.includes("latest-handoff"));
  assert.ok(msg.includes('worker_session(action="adopt"'));
  assert.equal(hit.injectSteps[0].systemMessage.metadata.user_markdown, msg);
  assert.equal(fs.existsSync(path.join(dir, "bindings.json")), false);

  // Sibling prefix directory (/repo-other vs /repo) must NOT match.
  assert.deepEqual(runSessionStart({ conversationId: "fresh-conv", cwd: siblingRepo }, env), {});

  // Targeted conversation matches its reserved snapshot.
  const targeted = runSessionStart({ conversationId: "other-conv", cwd: repoRoot }, env) as {
    injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
  };
  assert.ok(targeted.injectSteps[0].systemMessage.systemMessage.includes("targeted-other"));

  // Existing bound conversation restores pairing and does NOT emit pending handoff hint.
  fs.writeFileSync(
    path.join(dir, "bindings.json"),
    JSON.stringify({
      "bound-conv": {
        conversation_id: "bound-conv",
        worker: "codex",
        session_id: "bound-sess",
        cwd: repoRoot,
        turn_count: 1,
        last_job_id: "j1",
      },
    }),
  );
  const boundOut = runSessionStart({ conversationId: "bound-conv", cwd: repoRoot }, env) as {
    injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
  };
  const boundMsg = boundOut.injectSteps[0].systemMessage.systemMessage;
  assert.ok(boundMsg.includes("Paired codex (bound-sess)"));
  assert.ok(!boundMsg.includes("Pending ccx handoff"));
});

test("SessionStart parent workspace matching enforces depth <= 2, tier 0 priority, reservation filtering, and markAdopted checks", (t) => {
  const dir = makeTempWorkspace(t, "cc-hook-parent-");
  const handoffsDir = path.join(dir, "handoffs");
  const store = new HandoffStore(handoffsDir);
  const env = { COMMANDCODEX_HOME: dir, COMMANDCODEX_HANDOFFS_DIR: handoffsDir };

  const d1 = path.join(dir, "ws", "child1");
  const d2 = path.join(dir, "ws", "grp", "child2");
  const d3 = path.join(dir, "ws", "a", "b", "child3");
  const wsParent = path.join(dir, "ws");
  const exactDir = path.join(dir, "ws");
  fs.mkdirSync(d1, { recursive: true });
  fs.mkdirSync(d2, { recursive: true });
  fs.mkdirSync(d3, { recursive: true });

  // Depth 1 match from parent workspace
  store.create({
    handoff_id: "h-depth1",
    from_conversation_id: "src-d1",
    cwd: d1,
    repo_root: d1,
    worker: "codex",
    session_id: "s-d1",
    max_timeline_sequence: 1,
    created_at: "2026-12-22T01:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "Depth 1 child", cwd: d1, worker: "codex", session_id: "s-d1", recent_jobs: [] },
  });
  const hitD1 = runSessionStart({ conversationId: "fresh-parent", cwd: wsParent }, env) as {
    injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
  };
  assert.ok(hitD1.injectSteps[0].systemMessage.systemMessage.includes("h-depth1"));

  // Depth 2 match from parent workspace (newer than d1)
  store.create({
    handoff_id: "h-depth2",
    from_conversation_id: "src-d2",
    cwd: d2,
    repo_root: d2,
    worker: "codex",
    session_id: "s-d2",
    max_timeline_sequence: 1,
    created_at: "2026-12-22T02:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "Depth 2 child", cwd: d2, worker: "codex", session_id: "s-d2", recent_jobs: [] },
  });
  const hitD2 = runSessionStart({ conversationId: "fresh-parent", cwd: wsParent }, env) as {
    injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
  };
  assert.ok(hitD2.injectSteps[0].systemMessage.systemMessage.includes("h-depth2"));

  // Depth 3 must NOT match from wsParent
  const d3Dir = path.join(dir, "only-d3");
  const d3Child = path.join(d3Dir, "a", "b", "child3");
  fs.mkdirSync(d3Child, { recursive: true });
  store.create({
    handoff_id: "h-depth3",
    from_conversation_id: "src-d3",
    cwd: d3Child,
    repo_root: d3Child,
    worker: "codex",
    session_id: "s-d3",
    max_timeline_sequence: 1,
    created_at: "2026-12-23T00:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "Depth 3 child", cwd: d3Child, worker: "codex", session_id: "s-d3", recent_jobs: [] },
  });
  assert.deepEqual(runSessionStart({ conversationId: "fresh-parent", cwd: d3Dir }, env), {});

  // homedir() must NOT match child repositories
  const homeChild = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), ".cc-handoff-home-test-")));
  t.after(() => fs.rmSync(homeChild, { recursive: true, force: true }));
  store.create({
    handoff_id: "h-home",
    from_conversation_id: "src-home",
    cwd: homeChild,
    repo_root: homeChild,
    worker: "codex",
    session_id: "s-home",
    max_timeline_sequence: 1,
    created_at: "2026-12-23T05:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "Home child", cwd: homeChild, worker: "codex", session_id: "s-home", recent_jobs: [] },
  });
  assert.deepEqual(runSessionStart({ conversationId: "fresh-home", cwd: os.homedir() }, env), {});

  // Tier 0 (exact match, even older) beats tier 1 (parent match, newer)
  store.create({
    handoff_id: "h-exact-older",
    from_conversation_id: "src-exact",
    cwd: exactDir,
    repo_root: exactDir,
    worker: "codex",
    session_id: "s-exact",
    max_timeline_sequence: 1,
    created_at: "2020-01-01T00:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "Exact older", cwd: exactDir, worker: "codex", session_id: "s-exact", recent_jobs: [] },
  });
  const hitTier0 = runSessionStart({ conversationId: "fresh-parent", cwd: wsParent }, env) as {
    injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
  };
  assert.ok(hitTier0.injectSteps[0].systemMessage.systemMessage.includes("h-exact-older"));

  // Reservation filtering: sibling reserved for B hides unreserved snapshot from same source for C
  const resParent = path.join(dir, "res-parent");
  const resChild = path.join(resParent, "sub");
  fs.mkdirSync(resChild, { recursive: true });
  store.create({
    handoff_id: "h-sib-open",
    from_conversation_id: "src-res",
    cwd: resChild,
    repo_root: resChild,
    worker: "codex",
    session_id: "s-res",
    max_timeline_sequence: 1,
    created_at: "2026-12-23T01:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "Unreserved sibling", cwd: resChild, worker: "codex", session_id: "s-res", recent_jobs: [] },
  });
  store.create({
    handoff_id: "h-sib-reserved",
    from_conversation_id: "src-res",
    target_conversation_id: "conv-b",
    cwd: resChild,
    repo_root: resChild,
    worker: "codex",
    session_id: "s-res",
    max_timeline_sequence: 2,
    created_at: "2026-12-23T02:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "Reserved for B", cwd: resChild, worker: "codex", session_id: "s-res", recent_jobs: [] },
  });
  assert.deepEqual(runSessionStart({ conversationId: "conv-c", cwd: resChild }, env), {});
  assert.deepEqual(runSessionStart({ conversationId: "conv-c", cwd: resParent }, env), {});
  const hitB = runSessionStart({ conversationId: "conv-b", cwd: resParent }, env) as {
    injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
  };
  assert.ok(hitB.injectSteps[0].systemMessage.systemMessage.includes("h-sib-reserved"));

  // HandoffStore.markAdopted lock-internal checks: target conflict, expiry, and allowExpired recovery
  assert.throws(() => store.markAdopted("h-sib-reserved", "conv-c"), /reserved for/);
  const expRec = store.create({
    handoff_id: "h-exp-mark",
    from_conversation_id: "src-exp-mark",
    target_conversation_id: "conv-owner",
    cwd: exactDir,
    worker: "codex",
    session_id: "s-exp",
    max_timeline_sequence: 1,
    created_at: "2020-01-01T00:00:00.000Z",
    expires_at: "2020-01-02T00:00:00.000Z",
    packet: { goal: "Expired mark", cwd: exactDir, worker: "codex", session_id: "s-exp", recent_jobs: [] },
  });
  assert.throws(() => store.markAdopted(expRec.handoff_id, "conv-owner"), /expired/);
  assert.throws(() => store.markAdopted(expRec.handoff_id, "conv-other", undefined, { allowExpired: true }), /reserved for/);
  const recoveredMark = store.markAdopted(expRec.handoff_id, "conv-owner", "2020-01-01T12:00:00.000Z", { allowExpired: true });
  assert.equal(recoveredMark.adopted_by, "conv-owner");
  assert.equal(recoveredMark.adopted_at, "2020-01-01T12:00:00.000Z");
});

test("context-watermark reads >2MB transcript tail fast, blocks traversal, tolerates corruption, and tracks cooldowns", (t) => {
  const appDataDir = makeTempWorkspace(t, "cc-watermark-");
  const hostId = "host-conv-123";

  assert.equal(parseContextWarnTokens(undefined), 180_000);
  assert.equal(parseContextWarnTokens("0"), 0);
  assert.equal(parseContextWarnTokens("off"), 0);
  assert.equal(parseContextWarnTokens("false"), 0);
  assert.equal(parseContextWarnTokens("250000"), 250_000);
  assert.equal(parseContextWarnTokens("50"), 1_000);

  // Path traversal & missing/corrupt files return undefined silently.
  const env = { ANTIGRAVITY_APP_DATA_DIR: appDataDir };
  assert.equal(readHostTranscriptWatermark("../escape", env), undefined);
  assert.equal(readHostTranscriptWatermark("a/b", env), undefined);
  assert.equal(readHostTranscriptWatermark("missing-host", env), undefined);
  writeTranscript(appDataDir, "corrupt-host", ["{not valid json", "still broken"]);
  assert.equal(readHostTranscriptWatermark("corrupt-host", env), undefined);

  // >2MB transcript with valid PLANNER_RESPONSE near the tail.
  const filler = JSON.stringify({ type: "TOOL_RESPONSE", content: "x".repeat(4000) });
  const lines = Array.from({ length: 560 }, () => filler);
  lines.push(JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 120_000, cache_read_tokens: 75_000 }));
  lines.push("{truncated trailing line");
  writeTranscript(appDataDir, hostId, lines);

  const stat = fs.statSync(path.join(appDataDir, "brain", hostId, ".system_generated", "logs", "transcript.jsonl"));
  assert.ok(stat.size > 2 * 1024 * 1024);

  const t0 = performance.now();
  const tokens = readHostTranscriptWatermark(`${hostId}#lane:side`, env);
  const elapsedMs = performance.now() - t0;
  assert.equal(tokens, 195_000);
  assert.ok(elapsedMs < 200, `Expected tail read <200ms, got ${elapsedMs.toFixed(1)}ms`);

  // Tracker: idempotent per job_id + 60k cooldown + milestone filtering.
  const tracker = new ContextHygieneTracker();
  const baseBrief: JobBrief = {
    job_id: "job-1",
    worker: "codex",
    kind: "send",
    status: "completed",
    cwd: appDataDir,
    conversation_id: hostId,
    turn_number: 1,
    duration_ms: 10,
    watch_command: "ccx watch job-1",
    artifacts_dir: appDataDir,
  };
  const h1 = tracker.evaluate(baseBrief, { warnTokens: 180_000, env });
  assert.equal(h1?.host_input_tokens, 195_000);
  assert.equal(h1?.recommended_action, "handoff");
  // Same job_id is idempotent.
  assert.deepEqual(tracker.evaluate(baseBrief, { warnTokens: 180_000, env }), h1);

  // Disabled when warnTokens=0.
  assert.equal(tracker.evaluate({ ...baseBrief, job_id: "job-off" }, { warnTokens: 0, env }), undefined);

  // Non-APPROVE review with blocking findings, INCOMPLETE, or parse_error must NOT trigger or consume cooldown.
  for (const nonMilestone of [
    { job_id: "job-rev-block", verdict: "REQUEST_CHANGES" as const, blocking_count: 1 },
    { job_id: "job-rev-incomplete", verdict: "INCOMPLETE" as const, blocking_count: 0 },
    { job_id: "job-rev-parse-err", verdict: "APPROVE" as const, blocking_count: 0, parse_error: "bad json" },
  ]) {
    assert.equal(
      tracker.evaluate(
        {
          ...baseBrief,
          job_id: nonMilestone.job_id,
          kind: "review",
          review_result: {
            verdict: nonMilestone.verdict,
            blocking_count: nonMilestone.blocking_count,
            ...(nonMilestone.parse_error ? { parse_error: nonMilestone.parse_error } : {}),
            findings: [],
          },
        },
        { warnTokens: 180_000, env },
      ),
      undefined,
    );
  }
  const freshTracker = new ContextHygieneTracker();
  assert.equal(
    freshTracker.evaluate(
      { ...baseBrief, job_id: "job-inc-no-cool", kind: "review", review_result: { verdict: "INCOMPLETE", blocking_count: 0, findings: [] } },
      { warnTokens: 180_000, env },
    ),
    undefined,
  );
  // Valid REQUEST_CHANGES with blocking_count===0 still triggers and cooldown was NOT consumed by INCOMPLETE above.
  assert.equal(
    freshTracker.evaluate(
      { ...baseBrief, job_id: "job-rc-zero", kind: "review", review_result: { verdict: "REQUEST_CHANGES", blocking_count: 0, findings: [] } },
      { warnTokens: 180_000, env },
    )?.host_input_tokens,
    195_000,
  );

  // +20k tokens (<60k cooldown delta) suppressed.
  writeTranscript(appDataDir, hostId, [
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 140_000, cache_read_tokens: 75_000 }),
  ]);
  assert.equal(tracker.evaluate({ ...baseBrief, job_id: "job-2" }, { warnTokens: 180_000, env }), undefined);

  // +61k tokens (>=195k + 60k = 255k) fires again.
  writeTranscript(appDataDir, hostId, [
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 181_000, cache_read_tokens: 75_000 }),
  ]);
  const h3 = tracker.evaluate(
    {
      ...baseBrief,
      job_id: "job-3",
      kind: "review",
      review_result: { verdict: "APPROVE", blocking_count: 0, findings: [] },
    },
    { warnTokens: 180_000, env },
  );
  assert.equal(h3?.host_input_tokens, 256_000);
});

test("JobManager attaches context_hygiene to milestone briefs and detached waitBridge terminal record, and projection preserves it", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevWarn = process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  const dir = makeTempWorkspace(t, "cc-hygiene-mgr-");
  const cwd = path.join(dir, "repo");
  const waitDir = path.join(dir, "wait");
  fs.mkdirSync(cwd, { recursive: true });
  delete process.env.COMMANDCODEX_GUARD_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;

  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: waitDir,
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "5",
    COMMANDCODEX_DETACH_JOBS: "false",
  });
  const registry = new DriverRegistry();
  registry.register(makeFakeDriver("codex", (req) =>
    req.kind === "review" ? '```json\n{"verdict":"APPROVE","summary":"ok","findings":[]}\n```' : "done"));
  const manager = new JobManager(config, new RunStore(config.runsDir), new BindingStore(config.bindingsFile), registry);

  t.after(async () => {
    await manager.shutdown(100);
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    if (prevWarn === undefined) delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
    else process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS = prevWarn;
  });

  const convId = "hygiene-conv-1";
  writeTranscript(dir, convId, [
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 150_000, cache_read_tokens: 40_000 }),
  ]);

  const sendBrief = await manager.send({ cwd, conversationId: convId, message: "run task", worker: "codex" });
  assert.equal(sendBrief.status, "completed");
  assert.equal(sendBrief.context_hygiene?.host_input_tokens, 190_000);
  assert.equal(sendBrief.context_hygiene?.recommended_action, "handoff");

  // WaitBridge terminal file persisted context_hygiene via writeTerminal -> projectBriefForMcp("compact").
  const waitRecord = JSON.parse(fs.readFileSync(path.join(waitDir, "jobs", `${sendBrief.job_id}.json`), "utf8"));
  assert.equal(waitRecord.brief.context_hygiene?.host_input_tokens, 190_000);

  // Projection preserves context_hygiene in compact and reduced paths, omits in status list rows.
  const compact = projectBriefForMcp(sendBrief, "compact");
  assert.equal(compact.context_hygiene?.host_input_tokens, 190_000);
  const reduced = projectBriefForMcp({ ...sendBrief, last_message: "z".repeat(40_000) }, "compact");
  assert.equal(reduced.context_hygiene?.host_input_tokens, 190_000);
  const listOut = projectStatusList({ jobs: [sendBrief] }, "compact");
  assert.equal((listOut.jobs[0] as { context_hygiene?: unknown }).context_hygiene, undefined);

  // Second send within cooldown delta suppressed.
  const sendBrief2 = await manager.send({ cwd, conversationId: convId, message: "run again", worker: "codex" });
  assert.equal(sendBrief2.context_hygiene, undefined);

  // Disable via env var.
  process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS = "0";
  writeTranscript(dir, convId, [
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 300_000, cache_read_tokens: 0 }),
  ]);
  const disabledBrief = await manager.send({ cwd, conversationId: convId, message: "disabled check", worker: "codex" });
  assert.equal(disabledBrief.context_hygiene, undefined);
});

test("review 725ecd regressions: expired post-commit recovery, source-lock reservation rollback, and SessionStart dual-target conflict", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_GUARD_DIR;
  const dir = makeTempWorkspace(t, "cc-rev-725ecd-");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "5",
    COMMANDCODEX_DETACH_JOBS: "false",
  });
  const registry = new DriverRegistry();
  registry.register(makeFakeDriver("codex", () => "ok"));
  const bindings = new BindingStore(config.bindingsFile);
  const manager = new JobManager(config, new RunStore(config.runsDir), bindings, registry);
  t.after(async () => {
    await manager.shutdown(100);
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
  });

  // 1) Manager-level expired snapshot recovery after Step 3 committed & Step 4 failed; fresh expired snapshot still rejected.
  const src1 = "conv-exp-src";
  const dst1 = "conv-exp-dst";
  await manager.send({ cwd, conversationId: src1, message: "work", worker: "codex" });
  const h1 = manager.session({ action: "handoff", conversationId: src1 }) as Record<string, unknown>;
  const h1Id = h1.handoff_id as string;
  const origMark = manager.handoffStore.markAdopted.bind(manager.handoffStore);
  manager.handoffStore.markAdopted = () => { throw new Error("step4 crash"); };
  assert.throws(() => manager.session({ action: "adopt", conversationId: dst1, handoffId: h1Id }), /step4 crash/);
  manager.handoffStore.markAdopted = origMark;

  // Expire h1 on disk after binding transfer already committed.
  const h1File = manager.handoffStore.fileFor(h1Id);
  const h1Json = JSON.parse(fs.readFileSync(h1File, "utf8"));
  h1Json.expires_at = "2020-01-01T00:00:00.000Z";
  fs.writeFileSync(h1File, JSON.stringify(h1Json, null, 2));
  const recovered = manager.session({ action: "adopt", conversationId: dst1, handoffId: h1Id }) as Record<string, unknown>;
  assert.equal(recovered.adopted, true);
  assert.equal(recovered.recovered, true);
  assert.ok(manager.handoffStore.get(h1Id)?.adopted_at);

  // Unadopted expired snapshot must still be rejected.
  const srcFresh = "conv-fresh-exp-src";
  await manager.send({ cwd, conversationId: srcFresh, message: "work", worker: "codex" });
  const hFresh = manager.session({ action: "handoff", conversationId: srcFresh }) as Record<string, unknown>;
  const hFreshId = hFresh.handoff_id as string;
  const hFreshFile = manager.handoffStore.fileFor(hFreshId);
  const hFreshJson = JSON.parse(fs.readFileSync(hFreshFile, "utf8"));
  hFreshJson.expires_at = "2020-01-01T00:00:00.000Z";
  fs.writeFileSync(hFreshFile, JSON.stringify(hFreshJson, null, 2));
  assert.throws(
    () => manager.session({ action: "adopt", conversationId: "conv-fresh-exp-dst", handoffId: hFreshId }),
    /expired/,
  );

  // 2) withSourceLock prevents dual-target reservation conflict and BindingStore.transfer failure rolls back new reservation.
  const src2 = "conv-lock-src";
  await manager.send({ cwd, conversationId: src2, message: "lock work", worker: "codex" });
  const ha = manager.session({ action: "handoff", conversationId: src2 }) as Record<string, unknown>;
  const hb = manager.session({ action: "handoff", conversationId: src2 }) as Record<string, unknown>;
  const haId = ha.handoff_id as string;
  const hbId = hb.handoff_id as string;

  // Simulate transfer failure during adopt(ha) by conv-x -> reservation must roll back cleanly.
  const origTransfer = bindings.transfer.bind(bindings);
  bindings.transfer = () => { throw new Error("transfer boom"); };
  assert.throws(
    () => manager.session({ action: "adopt", conversationId: "conv-x", handoffId: haId }),
    /transfer boom/,
  );
  bindings.transfer = origTransfer;
  assert.equal(manager.handoffStore.get(haId)?.target_conversation_id, undefined);
  assert.ok(bindings.get(src2));

  // Cross-process lock exclusion + setTargetConversation prevents dual-target reservation on same source.
  const reservedA = manager.handoffStore.setTargetConversation(haId, "conv-b");
  assert.equal(reservedA.target_conversation_id, "conv-b");
  assert.throws(() => manager.handoffStore.setTargetConversation(hbId, "conv-c"), /already has handoff/);
  assert.throws(
    () => manager.session({ action: "adopt", conversationId: "conv-c", handoffId: hbId }),
    /reserved for/,
  );
  assert.ok(bindings.get(src2));
  // Real cross-process contention check on withSourceLock: child process sees the held lock.
  const holdResult = manager.handoffStore.withSourceLock(src2, () => {
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { HandoffStore } from ${JSON.stringify(path.resolve(import.meta.dirname, "../src/store/handoff-store.js"))};
         const s = new HandoffStore(${JSON.stringify(config.handoffsDir!)});
         try { s.setTargetConversation(${JSON.stringify(haId)}, "conv-b"); console.log("ACQUIRED"); }
         catch (e) { console.log("BLOCKED:" + (e?.message ?? e)); }`,
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    return child.stdout.trim();
  });
  assert.match(holdResult, /^BLOCKED:Resource is busy/);

  // 3) SessionStart hides mutually conflicting snapshots when same source has reservations for both B and C.
  const dualDir = path.join(dir, "dual-ws");
  fs.mkdirSync(dualDir, { recursive: true });
  const dualStore = new HandoffStore(path.join(dir, "dual-handoffs"));
  dualStore.create({
    handoff_id: "h-dual-b",
    from_conversation_id: "src-dual",
    target_conversation_id: "conv-b",
    cwd: dualDir,
    repo_root: dualDir,
    worker: "codex",
    session_id: "s-dual",
    max_timeline_sequence: 1,
    created_at: "2026-12-23T01:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "For B", cwd: dualDir, worker: "codex", session_id: "s-dual", recent_jobs: [] },
  });
  dualStore.create({
    handoff_id: "h-dual-c",
    from_conversation_id: "src-dual",
    target_conversation_id: "conv-c",
    cwd: dualDir,
    repo_root: dualDir,
    worker: "codex",
    session_id: "s-dual",
    max_timeline_sequence: 2,
    created_at: "2026-12-23T02:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    packet: { goal: "For C", cwd: dualDir, worker: "codex", session_id: "s-dual", recent_jobs: [] },
  });
  const dualEnv = { COMMANDCODEX_HOME: dir, COMMANDCODEX_HANDOFFS_DIR: path.join(dir, "dual-handoffs") };
  assert.deepEqual(runSessionStart({ conversationId: "conv-b", cwd: dualDir }, dualEnv), {});
  assert.deepEqual(runSessionStart({ conversationId: "conv-c", cwd: dualDir }, dualEnv), {});
});

test("context hygiene cooldown persists across independent JobManager instances and resets after compact", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevWarn = process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  const prevWorkerWarn = process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  const dir = makeTempWorkspace(t, "cc-hygiene-shared-");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  delete process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;

  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "5",
    COMMANDCODEX_DETACH_JOBS: "false",
  });
  const registry = new DriverRegistry();
  registry.register(makeFakeDriver("codex", () => "ok"));
  const managers: JobManager[] = [];
  const createManager = () => {
    const manager = new JobManager(
      config,
      new RunStore(config.runsDir),
      new BindingStore(config.bindingsFile),
      registry,
    );
    managers.push(manager);
    return manager;
  };
  t.after(async () => {
    for (const manager of managers) await manager.shutdown(100);
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    if (prevWarn === undefined) delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
    else process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS = prevWarn;
    if (prevWorkerWarn === undefined) delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
    else process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS = prevWorkerWarn;
  });

  const convId = "hygiene-shared-conv";
  const transcript = (input: number, cache: number) =>
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: input, cache_read_tokens: cache });
  writeTranscript(dir, convId, [transcript(150_000, 40_000)]); // 190k

  const first = await createManager().send({ cwd, conversationId: convId, message: "first", worker: "codex" });
  assert.equal(first.context_hygiene?.host_input_tokens, 190_000);
  assert.equal(first.context_hygiene?.recommended_action, "handoff");

  const guardDir = resolveGuardDir(config.bindingsFile);
  const stateAfterFirst = new GuardStore(guardDir).get(convId)?.context_hygiene;
  assert.equal(stateAfterFirst?.last_warned_host_tokens, 190_000);
  assert.ok(stateAfterFirst?.evaluated_job_ids?.includes(first.job_id));

  // Another independent process/instance reading the same job_id is idempotent and preserves cooldown state.
  const otherTracker = new ContextHygieneTracker();
  const replay = otherTracker.evaluate(
    { ...first, context_hygiene: undefined },
    { warnTokens: 180_000, guardStore: new GuardStore(guardDir), env: { ANTIGRAVITY_APP_DATA_DIR: dir } },
  );
  assert.equal(replay, undefined);
  const stateAfterReplay = new GuardStore(guardDir).get(convId)?.context_hygiene;
  assert.equal(stateAfterReplay?.last_warned_host_tokens, 190_000);
  assert.ok(stateAfterReplay?.evaluated_job_ids?.includes(first.job_id));

  // 205k is within the 60k cooldown delta -> suppressed.
  writeTranscript(dir, convId, [transcript(140_000, 65_000)]);
  const second = await createManager().send({ cwd, conversationId: convId, message: "second", worker: "codex" });
  assert.equal(second.context_hygiene, undefined);
  assert.equal(new GuardStore(guardDir).get(convId)?.context_hygiene?.last_warned_host_tokens, 190_000);
  assert.ok(new GuardStore(guardDir).get(convId)?.context_hygiene?.evaluated_job_ids?.includes(second.job_id));

  // 255k (+65k from 190k) re-triggers across another instance.
  writeTranscript(dir, convId, [transcript(180_000, 75_000)]);
  const third = await createManager().send({ cwd, conversationId: convId, message: "third", worker: "codex" });
  assert.equal(third.context_hygiene?.host_input_tokens, 255_000);
  assert.equal(new GuardStore(guardDir).get(convId)?.context_hygiene?.last_warned_host_tokens, 255_000);

  // Drop below threshold (simulated /compact to 40k) clears cooldown; 195k triggers again.
  writeTranscript(dir, convId, [transcript(40_000, 0)]);
  const fourth = await createManager().send({ cwd, conversationId: convId, message: "compact", worker: "codex" });
  assert.equal(fourth.context_hygiene, undefined);
  assert.equal(new GuardStore(guardDir).get(convId)?.context_hygiene?.last_warned_host_tokens, undefined);
  writeTranscript(dir, convId, [transcript(120_000, 75_000)]);
  const fifth = await createManager().send({ cwd, conversationId: convId, message: "after compact", worker: "codex" });
  assert.equal(fifth.context_hygiene?.host_input_tokens, 195_000);
});

test("GuardStore preserves context_hygiene on direct_patch and send_completed and omits it on transfer", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(process.cwd(), ".cc-guard-hygiene-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  const store = new GuardStore(path.join(dir, "guards"));
  const convId = "guard-hygiene-conv";
  store.updateContextHygiene(convId, () => ({
    next: {
      last_warned_host_tokens: 190_000,
      last_warned_host_job_id: "job-h1",
      last_warned_worker_tokens: { "codebuddy:s1": 230_000 },
      last_warned_worker_job_id: { "codebuddy:s1": "job-h1" },
      evaluated_job_ids: ["job-h1"],
      updated_at: new Date().toISOString(),
    },
    result: undefined,
  }));
  const sourceFile = path.join(cwd, "src/a.ts");
  const afterPatch = store.grantDirectPatch(convId, cwd, [sourceFile], "worker_session", 50);
  assert.equal(afterPatch.context_hygiene?.last_warned_host_tokens, 190_000);
  assert.equal(afterPatch.context_hygiene?.last_warned_worker_tokens?.["codebuddy:s1"], 230_000);
  const afterSend = store.recordSendCompleted(convId, {
    sendJobId: "job-h2",
    cwd,
    changedSourceFiles: [sourceFile],
  });
  assert.equal(afterSend?.context_hygiene?.last_warned_host_tokens, 190_000);
  assert.deepEqual(afterSend?.context_hygiene?.evaluated_job_ids, ["job-h1"]);
  const copied = store.copyForTransfer(convId, "guard-hygiene-target");
  assert.equal(copied.copied, true);
  assert.equal(store.get("guard-hygiene-target")?.context_hygiene, undefined);
  assert.equal(store.get(convId)?.context_hygiene?.last_warned_host_tokens, 190_000);
});

test("withContextHygiene falls back without blocking finalize when guard persistence throws", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevWarn = process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  const prevWorkerWarn = process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  const dir = makeTempWorkspace(t, "cc-hygiene-throw-");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  delete process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "5",
    COMMANDCODEX_DETACH_JOBS: "false",
  });
  const registry = new DriverRegistry();
  registry.register(makeFakeDriver("codex", () => "ok"));
  const manager = new JobManager(
    config,
    new RunStore(config.runsDir),
    new BindingStore(config.bindingsFile),
    registry,
  );
  t.after(async () => {
    await manager.shutdown(100);
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    if (prevWarn === undefined) delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
    else process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS = prevWarn;
    if (prevWorkerWarn === undefined) delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
    else process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS = prevWorkerWarn;
  });

  const convId = "hygiene-throw-conv";
  writeTranscript(dir, convId, [
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 150_000, cache_read_tokens: 40_000 }),
  ]);
  const original = GuardStore.prototype.updateContextHygiene;
  GuardStore.prototype.updateContextHygiene = (() => {
    throw new Error("simulated guard lock failure");
  }) as typeof original;
  let brief: JobBrief;
  try {
    brief = await manager.send({ cwd, conversationId: convId, message: "run with failure", worker: "codex" });
  } finally {
    GuardStore.prototype.updateContextHygiene = original;
  }
  assert.equal(brief.status, "completed");
  assert.equal(brief.context_hygiene, undefined);
  const summary = new RunStore(config.runsDir).getSummary(brief.job_id);
  assert.equal(summary?.status, "completed");
  // Slot lock and finalize cleanup completed: the next turn on the same conversation still runs.
  const next = await manager.send({ cwd, conversationId: convId, message: "next turn", worker: "codex" });
  assert.equal(next.status, "completed");
  assert.equal(next.context_hygiene?.host_input_tokens, 190_000);
});

test("JsonlStreamParser extracts per-step AGY and CodeBuddy context tokens without Codex cumulative misattribution", () => {
  const agy = new JsonlStreamParser();
  agy.parseLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "agy-context-1",
      step_type: "agent_response",
      state: "RUNNING",
      usage: { input_tokens: 100_000, cache_read_tokens: 50_000 },
    },
  }));
  assert.equal(agy.getSnapshot().contextTokens, 150_000);
  agy.parseLine(JSON.stringify({
    event: "result",
    result: {
      conversation_id: "agy-context-1",
      status: "SUCCESS",
      response: "done",
      usage: { input_tokens: 900_000, cache_read_tokens: 100_000 },
    },
  }));
  assert.equal(agy.getSnapshot().contextTokens, 150_000);

  const agyResultOnly = new JsonlStreamParser();
  agyResultOnly.parseLine(JSON.stringify({
    event: "result",
    result: { conversation_id: "agy-context-2", status: "SUCCESS", response: "done", usage: { input_tokens: 500_000 } },
  }));
  assert.equal(agyResultOnly.getSnapshot().contextTokens, undefined);

  const cb = new JsonlStreamParser();
  cb.parseLine(JSON.stringify({
    type: "system",
    subtype: "usage_update",
    _meta: { "codebuddy.ai/contextUsed": 180_500 },
  }));
  assert.equal(cb.getSnapshot().contextTokens, 180_500);
  cb.parseLine(JSON.stringify({
    type: "system",
    subtype: "usage_update",
    _meta: { "codebuddy.ai/turnUsage": { stage: { usage: { input_tokens: 170_000 } } } },
  }));
  assert.equal(cb.getSnapshot().contextTokens, 170_000);
  cb.parseLine(JSON.stringify({
    type: "system",
    subtype: "usage_update",
    _meta: { "codebuddy.ai/contextUsed": 0 },
  }));
  assert.equal(cb.getSnapshot().contextTokens, 170_000);

  const codex = new JsonlStreamParser();
  codex.parseLine(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 500_000, cached_input_tokens: 100_000, output_tokens: 10 },
  }));
  codex.parseLine(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 800_000 } }));
  assert.equal(codex.getSnapshot().contextTokens, undefined);
});

test("CodeBuddy worker high-water warning fires on first finalize before writeMeta and persistBindingRecord keeps prior watermark", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevWarn = process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  const prevWorkerWarn = process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  const dir = makeTempWorkspace(t, "cc-cb-watermark-");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  delete process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "5",
    COMMANDCODEX_DETACH_JOBS: "false",
  });
  let round = 0;
  const driver: WorkerDriver = {
    name: "codebuddy",
    capabilities: {
      resume: true, readOnly: true, images: false, model: true, reasoningEffort: true,
      requireTurnCompleted: true, usageMode: "turn",
    },
    checkHealth: async () => ({ ok: true, worker: "codebuddy" }),
    takeoverCommand: (id) => `codebuddy resume ${id}`,
    start(req, cb) {
      const call = ++round;
      const sid = req.sessionId ?? "cb-watermark-sess-1";
      queueMicrotask(() => {
        cb.onStdoutLine(JSON.stringify({ type: "system", subtype: "init", session_id: sid }));
        if (call === 1) {
          cb.onStdoutLine(JSON.stringify({
            type: "system",
            subtype: "usage_update",
            _meta: { "codebuddy.ai/contextUsed": 230_000 },
          }));
        }
        cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `round ${call}` } }));
        cb.onStdoutLine(JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 },
        }));
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel() {} };
    },
  };
  const registry = new DriverRegistry();
  registry.register(driver);
  const store = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => {
    await manager.shutdown(100);
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    if (prevWarn === undefined) delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
    else process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS = prevWarn;
    if (prevWorkerWarn === undefined) delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
    else process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS = prevWorkerWarn;
  });

  const convId = "cb-watermark-conv";
  const first = await manager.send({ cwd, conversationId: convId, message: "first", worker: "codebuddy" });
  assert.equal(first.status, "completed");
  assert.equal(first.context_hygiene?.recommended_action, "new_worker_session");
  assert.equal(first.context_hygiene?.worker_context?.worker, "codebuddy");
  assert.equal(first.context_hygiene?.worker_context?.session_id, "cb-watermark-sess-1");
  assert.equal(first.context_hygiene?.worker_context?.context_tokens, 230_000);
  assert.equal(first.context_hygiene?.host_input_tokens, undefined);
  assert.equal(store.getMeta(first.job_id)?.worker_context_tokens, 230_000);
  const firstBinding = bindings.get(convId);
  assert.equal(firstBinding?.last_worker_context_tokens, 230_000);
  assert.equal(firstBinding?.last_worker_context_session_id, "cb-watermark-sess-1");

  const second = await manager.send({ cwd, conversationId: convId, message: "second", worker: "codebuddy" });
  assert.equal(second.status, "completed");
  assert.equal(second.context_hygiene, undefined);
  assert.equal(store.getMeta(second.job_id)?.worker_context_tokens, undefined);
  const secondBinding = bindings.get(convId);
  assert.equal(secondBinding?.last_worker_context_tokens, 230_000);
  assert.equal(secondBinding?.last_worker_context_session_id, "cb-watermark-sess-1");
});

test("detached CodeBuddy finalize persists worker_context warning before writeMeta and in waitRecord", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevWarn = process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  const prevWorkerWarn = process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  const dir = makeTempWorkspace(t, "cc-cb-detached-");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  delete process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  const scriptPath = path.join(dir, "fake-codebuddy.mjs");
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cb-detached-sess-1" }));
console.log(JSON.stringify({ type: "system", subtype: "usage_update", _meta: { "codebuddy.ai/contextUsed": 235000 } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "detached done" } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`, { mode: 0o755 });
  const waitDir = path.join(dir, "wait");
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: waitDir,
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "15",
    COMMANDCODEX_DETACH_JOBS: "true",
    COMMANDCODEX_DEFAULT_WORKER: "codebuddy",
    COMMANDCODEX_CODEBUDDY_BIN: scriptPath,
  });
  const registry = new DriverRegistry();
  registry.register(new CodeBuddyExecDriver(scriptPath));
  const store = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const manager = new JobManager(config, store, bindings, registry, {
    detachedRunnerEntry: path.resolve(import.meta.dirname, "../..", "dist/index.js"),
  });
  t.after(async () => {
    await manager.shutdown(200);
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    if (prevWarn === undefined) delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
    else process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS = prevWarn;
    if (prevWorkerWarn === undefined) delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
    else process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS = prevWorkerWarn;
  });

  const convId = "cb-detached-conv";
  const brief = await manager.send({ cwd, conversationId: convId, message: "detached", worker: "codebuddy" });
  assert.equal(brief.status, "completed");
  assert.equal(brief.session_id, "cb-detached-sess-1");
  assert.equal(brief.context_hygiene?.recommended_action, "new_worker_session");
  assert.equal(brief.context_hygiene?.worker_context?.context_tokens, 235_000);
  assert.equal(brief.context_hygiene?.worker_context?.session_id, "cb-detached-sess-1");
  assert.equal(store.getMeta(brief.job_id)?.worker_context_tokens, 235_000);
  const waitRecord = JSON.parse(fs.readFileSync(path.join(waitDir, "jobs", `${brief.job_id}.json`), "utf8"));
  assert.equal(waitRecord.brief.context_hygiene?.worker_context?.context_tokens, 235_000);
  assert.equal(waitRecord.brief.context_hygiene?.recommended_action, "new_worker_session");
});

test("host and worker context hygiene switches filter independently and isolated send skips worker warning", (t) => {
  const dir = makeTempWorkspace(t, "cc-hygiene-switches-");
  const env = { ANTIGRAVITY_APP_DATA_DIR: dir };
  assert.equal(DEFAULT_WORKER_CONTEXT_WARN_TOKENS, 220_000);
  assert.equal(parseWorkerContextWarnTokens(undefined), 220_000);
  assert.equal(parseWorkerContextWarnTokens("0"), 0);
  assert.equal(parseWorkerContextWarnTokens("off"), 0);
  assert.equal(parseWorkerContextWarnTokens("false"), 0);
  assert.equal(parseWorkerContextWarnTokens("260000"), 260_000);
  assert.equal(parseWorkerContextWarnTokens("50"), 1_000);
  assert.equal(readAgyTranscriptWatermark("../escape", env), undefined);
  assert.equal(resolveWorkerContextTokens({ worker: "codex", recordedContextTokens: 0, env }), undefined);
  assert.equal(resolveWorkerContextTokens({ worker: "codex", recordedContextTokens: 225_000, env }), 225_000);
  assert.equal(buildWorkerContextHygieneHint({
    worker: "codex", sessionId: "s", contextTokens: 225_000, warnTokens: 220_000,
  })?.recommended_action, "new_session");
  assert.equal(buildWorkerContextHygieneHint({
    worker: "codex", sessionId: "s", contextTokens: 200_000, warnTokens: 220_000,
  }), undefined);

  const cases = [
    { host: 180_000, worker: 220_000, expected: "handoff_and_new_worker_session" },
    { host: 180_000, worker: 0, expected: "handoff" },
    { host: 0, worker: 220_000, expected: "new_worker_session" },
    { host: 0, worker: 0, expected: undefined },
  ] as const;
  cases.forEach((item, idx) => {
    const hostId = `switch-conv-${idx}`;
    writeTranscript(dir, hostId, [
      JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 140_000, cache_read_tokens: 50_000 }),
    ]);
    const guardStore = new GuardStore(path.join(dir, "guards", String(idx)));
    const tracker = new ContextHygieneTracker();
    const brief: JobBrief = {
      job_id: `switch-job-${idx}`,
      worker: "codebuddy",
      kind: "send",
      status: "completed",
      cwd: dir,
      conversation_id: hostId,
      session_id: "switch-sess",
      turn_number: 1,
      duration_ms: 1,
      watch_command: `ccx watch switch-job-${idx}`,
      artifacts_dir: dir,
    };
    const hint = tracker.evaluate(brief, {
      warnTokens: item.host,
      workerWarnTokens: item.worker,
      workerContextTokens: 230_000,
      guardStore,
      env,
    });
    assert.equal(hint?.recommended_action, item.expected);
    if (item.host > 0) {
      assert.equal(hint?.host_input_tokens, 190_000);
      assert.equal(hint?.threshold_tokens, 180_000);
    } else {
      assert.equal(hint?.host_input_tokens, undefined);
      assert.equal(hint?.threshold_tokens, undefined);
    }
    if (item.worker > 0) {
      assert.equal(hint?.worker_context?.context_tokens, 230_000);
      assert.equal(hint?.worker_context?.threshold_tokens, 220_000);
    } else {
      assert.equal(hint?.worker_context, undefined);
    }
  });

  // Isolated send never triggers worker warning, but host warning remains active.
  const isoHost = "switch-isolated-host";
  writeTranscript(dir, isoHost, [
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 140_000, cache_read_tokens: 50_000 }),
  ]);
  const isolatedHint = new ContextHygieneTracker().evaluate({
    job_id: "switch-isolated-job",
    worker: "codebuddy",
    kind: "send",
    status: "completed",
    cwd: dir,
    conversation_id: isoHost,
    session_id: "switch-sess",
    turn_number: 1,
    duration_ms: 1,
    watch_command: "ccx watch switch-isolated-job",
    artifacts_dir: dir,
  }, {
    warnTokens: 180_000,
    workerWarnTokens: 220_000,
    workerContextTokens: 230_000,
    isolated: true,
    guardStore: new GuardStore(path.join(dir, "guards", "isolated")),
    env,
  });
  assert.equal(isolatedHint?.recommended_action, "handoff");
  assert.equal(isolatedHint?.host_input_tokens, 190_000);
  assert.equal(isolatedHint?.worker_context, undefined);

  const merged: ContextHygieneHint = {
    host_input_tokens: 190_000,
    threshold_tokens: 180_000,
    recommended_action: "handoff_and_new_worker_session",
    message: "host and worker",
    worker_context: {
      worker: "codebuddy",
      session_id: "switch-sess",
      context_tokens: 230_000,
      threshold_tokens: 220_000,
      recommended_action: "new_session",
      message: "worker",
    },
  };
  const onOn = filterContextHygieneHint(merged, { hostEnabled: true, workerEnabled: true });
  assert.equal(onOn?.recommended_action, "handoff_and_new_worker_session");
  assert.deepEqual(onOn?.worker_context, merged.worker_context);
  const hostOnly = filterContextHygieneHint(merged, { hostEnabled: true, workerEnabled: false });
  assert.equal(hostOnly?.recommended_action, "handoff");
  assert.equal(hostOnly?.host_input_tokens, 190_000);
  assert.equal(hostOnly?.threshold_tokens, 180_000);
  assert.equal("worker_context" in (hostOnly ?? {}), false);
  const workerOnly = filterContextHygieneHint(merged, { hostEnabled: false, workerEnabled: true });
  assert.equal(workerOnly?.recommended_action, "new_worker_session");
  assert.equal("host_input_tokens" in (workerOnly ?? {}), false);
  assert.equal("threshold_tokens" in (workerOnly ?? {}), false);
  assert.deepEqual(workerOnly?.worker_context, merged.worker_context);
  assert.equal(filterContextHygieneHint(merged, { hostEnabled: false, workerEnabled: false }), undefined);
});

test("handleAdopt returns worker_context_warning for high-watermark agy transcripts and codebuddy bindings only", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevWarn = process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  const prevWorkerWarn = process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  const dir = makeTempWorkspace(t, "cc-adopt-worker-");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  delete process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "5",
    COMMANDCODEX_DETACH_JOBS: "false",
  });
  const registry = new DriverRegistry();
  registry.register(makeFakeDriver("codex", () => "ok"));
  const bindings = new BindingStore(config.bindingsFile);
  const manager = new JobManager(config, new RunStore(config.runsDir), bindings, registry, { skipOrphanScan: true });
  t.after(async () => {
    await manager.shutdown(100);
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR;
    else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    if (prevWarn === undefined) delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
    else process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS = prevWarn;
    if (prevWorkerWarn === undefined) delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
    else process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS = prevWorkerWarn;
  });
  const seedBinding = (conversationId: string, worker: string, sessionId: string, extra: Record<string, unknown> = {}) => {
    const now = new Date().toISOString();
    bindings.set({
      conversation_id: conversationId,
      worker,
      session_id: sessionId,
      cwd,
      turn_count: 1,
      last_job_id: "",
      created_at: now,
      updated_at: now,
      ...extra,
    });
  };

  // High-water agy transcript.
  writeTranscript(dir, "agy-adopt-high", [
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 150_000, cache_read_tokens: 80_000 }),
  ]);
  seedBinding("adopt-src-agy-hi", "agy", "agy-adopt-high");
  const agyHigh = manager.session({
    action: "adopt",
    conversationId: "adopt-dst-agy-hi",
    fromConversationId: "adopt-src-agy-hi",
  }) as Record<string, unknown>;
  const agyWarning = agyHigh.worker_context_warning as WorkerContextHygieneHint | undefined;
  assert.equal(agyWarning?.worker, "agy");
  assert.equal(agyWarning?.session_id, "agy-adopt-high");
  assert.equal(agyWarning?.context_tokens, 230_000);
  assert.equal(agyWarning?.threshold_tokens, 220_000);
  assert.equal(agyWarning?.recommended_action, "new_session");

  // Low-water agy transcript omits warning.
  writeTranscript(dir, "agy-adopt-low", [
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 60_000, cache_read_tokens: 40_000 }),
  ]);
  seedBinding("adopt-src-agy-lo", "agy", "agy-adopt-low");
  const agyLow = manager.session({
    action: "adopt",
    conversationId: "adopt-dst-agy-lo",
    fromConversationId: "adopt-src-agy-lo",
  }) as Record<string, unknown>;
  assert.equal(agyLow.worker_context_warning, undefined);

  // High-water codebuddy binding migrates last_worker_context_* and returns warning.
  seedBinding("adopt-src-cb-hi", "codebuddy", "cb-adopt-high", {
    last_worker_context_tokens: 240_000,
    last_worker_context_session_id: "cb-adopt-high",
  });
  const cbHigh = manager.session({
    action: "adopt",
    conversationId: "adopt-dst-cb-hi",
    fromConversationId: "adopt-src-cb-hi",
  }) as Record<string, unknown>;
  const cbWarning = cbHigh.worker_context_warning as WorkerContextHygieneHint | undefined;
  assert.equal(cbWarning?.worker, "codebuddy");
  assert.equal(cbWarning?.session_id, "cb-adopt-high");
  assert.equal(cbWarning?.context_tokens, 240_000);
  assert.equal(cbWarning?.recommended_action, "new_session");
  assert.equal(bindings.get("adopt-dst-cb-hi")?.last_worker_context_tokens, 240_000);
  assert.equal(bindings.get("adopt-dst-cb-hi")?.last_worker_context_session_id, "cb-adopt-high");

  // Low-water codebuddy binding omits warning.
  seedBinding("adopt-src-cb-lo", "codebuddy", "cb-adopt-low", {
    last_worker_context_tokens: 150_000,
    last_worker_context_session_id: "cb-adopt-low",
  });
  const cbLow = manager.session({
    action: "adopt",
    conversationId: "adopt-dst-cb-lo",
    fromConversationId: "adopt-src-cb-lo",
  }) as Record<string, unknown>;
  assert.equal(cbLow.worker_context_warning, undefined);
});

test("review e1cc31 regressions: corrupt guard preserved, fallback clears worker watermark, status filters persisted hints", async (t) => {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevHost = process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  const prevWorker = process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  const dir = makeTempWorkspace(t, "cc-rev-e1cc31-");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  spawnSync("git", ["init"], { cwd, stdio: "ignore" });
  spawnSync("git", ["config", "user.email", "t@example.com"], { cwd, stdio: "ignore" });
  spawnSync("git", ["config", "user.name", "t"], { cwd, stdio: "ignore" });
  fs.writeFileSync(path.join(cwd, "README.md"), "init\n", "utf8");
  spawnSync("git", ["add", "."], { cwd, stdio: "ignore" });
  spawnSync("git", ["commit", "-m", "init"], { cwd, stdio: "ignore" });
  delete process.env.COMMANDCODEX_GUARD_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  t.after(() => {
    if (prevGuardDir === undefined) delete process.env.COMMANDCODEX_GUARD_DIR; else process.env.COMMANDCODEX_GUARD_DIR = prevGuardDir;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR; else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    if (prevHost === undefined) delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS; else process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS = prevHost;
    if (prevWorker === undefined) delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS; else process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS = prevWorker;
  });

  // 1) Corrupt/unreadable or mismatched guard must abort updateContextHygiene without overwriting.
  const guardStore = new GuardStore(path.join(dir, "guards"));
  const corruptFile = guardStore.fileFor("guard-corrupt");
  fs.mkdirSync(path.dirname(corruptFile), { recursive: true });
  fs.writeFileSync(corruptFile, "{broken-json", "utf8");
  assert.throws(() => guardStore.updateContextHygiene("guard-corrupt", () => ({ next: { evaluated_job_ids: ["j1"], updated_at: new Date().toISOString() }, result: true })));
  assert.equal(fs.readFileSync(corruptFile, "utf8"), "{broken-json");
  const mismatchRaw = JSON.stringify({ conversation_id: "other-host", code_review_gate: { needs_review: true } });
  fs.writeFileSync(corruptFile, mismatchRaw, "utf8");
  assert.throws(() => guardStore.updateContextHygiene("guard-corrupt", () => ({ next: { evaluated_job_ids: ["j2"], updated_at: new Date().toISOString() }, result: true })));
  assert.equal(fs.readFileSync(corruptFile, "utf8"), mismatchRaw);

  // 2) Fallback from high-water primary to codex (no step contextTokens) clears stale worker_context_tokens.
  const rolesFile = path.join(dir, "config.json");
  fs.writeFileSync(rolesFile, JSON.stringify({
    roles: {
      execute: { worker: "codebuddy", fallback: { worker: "codex" } },
      review: { worker: "codex" },
    },
  }), "utf8");
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_CONFIG_FILE: rolesFile, COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"), COMMANDCODEX_DEFAULT_WAIT_SECONDS: "5", COMMANDCODEX_DETACH_JOBS: "false" });
  const runs = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const rawDriver = (name: string, lines: string[], exitCode: number): WorkerDriver => ({
    name,
    capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ ok: true, worker: name }),
    takeoverCommand: (id) => `${name} resume ${id}`,
    start(_req, cb: DriverCallbacks) {
      queueMicrotask(() => {
        for (const line of lines) cb.onStdoutLine(line);
        cb.onExit({ exitCode, signal: null });
      });
      return { pid: undefined, cancel() {} };
    },
  });
  registry.register(rawDriver("codebuddy", [
    JSON.stringify({ type: "system", subtype: "init", session_id: "cb-rl" }),
    JSON.stringify({ type: "system", subtype: "usage_update", _meta: { "codebuddy.ai/contextUsed": 260_000 } }),
    JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "429 rate limit exceeded" }),
  ], 1));
  registry.register(rawDriver("codex", [
    JSON.stringify({ type: "thread.started", thread_id: "cx-fb" }),
    JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "fb done" } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 900_000, cached_input_tokens: 0, output_tokens: 100 } }),
  ], 0));
  const manager = new JobManager(config, runs, bindings, registry);
  t.after(async () => { await manager.shutdown(100); });
  const fbBrief = await manager.send({ cwd, conversationId: "fb-conv", message: "try primary" });
  assert.equal(fbBrief.worker, "codex");
  assert.equal(runs.getMeta(fbBrief.job_id)?.worker_context_tokens, undefined);
  assert.equal(fbBrief.context_hygiene, undefined);

  // 3) status() and wait() apply identical filtering to a persisted combined summary across 4 switch combos.
  writeTranscript(dir, "filter-conv", [JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 150_000, cache_read_tokens: 50_000 })]);
  const both = await manager.send({ cwd, conversationId: "filter-conv", message: "ok", worker: "codebuddy" });
  const saved = runs.getSummary(both.job_id)!;
  runs.writeSummary(both.job_id, { ...saved, context_hygiene: {
    host_input_tokens: 200_000, threshold_tokens: 180_000, recommended_action: "handoff_and_new_worker_session", message: "both",
    worker_context: { worker: "codebuddy", session_id: "cb-1", context_tokens: 250_000, threshold_tokens: 220_000, recommended_action: "new_session", message: "w" },
  } });
  for (const [h, w, expected] of [
    ["180000", "220000", "handoff_and_new_worker_session"],
    ["180000", "0", "handoff"],
    ["0", "220000", "new_worker_session"],
    ["0", "0", undefined],
  ] as const) {
    process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS = h;
    process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS = w;
    const st = manager.status(both.job_id, 1, "filter-conv") as JobBrief;
    const wt = await manager.wait(both.job_id, 1, "filter-conv");
    assert.equal(st.context_hygiene?.recommended_action, expected);
    assert.equal(wt.context_hygiene?.recommended_action, expected);
  }
});

test("copyForTransfer preserves target ephemeral state, drops stale authorizations, and migrates source review/routing fields", (t) => {
  const dir = makeTempWorkspace(t, "cc-copy-transfer-");
  const store = new GuardStore(path.join(dir, "guards"));
  const srcConv = "copy-transfer-src";
  const dstConv = "copy-transfer-dst";
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const futureIso = new Date(now + 60 * 60_000).toISOString();
  const srcDir = path.join(dir, "src");
  const dstDir = path.join(dir, "dst");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(dstDir, { recursive: true });
  const srcState = {
    conversation_id: srcConv,
    turn_key: "src-turn",
    read_budget: { turn_key: "src-turn", calls: 2, lines: 30, unique_files: ["src.ts"], updated_at: nowIso },
    turn_context_guard: { turn_key: "src-turn", turn_start_tokens: 100_000, warned_delta: true, updated_at: nowIso },
    context_hygiene: { last_warned_host_tokens: 220_000, last_warned_host_job_id: "job-src", updated_at: nowIso },
    direct_patch: {
      turn_key: "src-turn",
      cwd: srcDir,
      allowed_files: ["src.ts"],
      used_lines: 0,
      max_lines: 50,
      granted_by: "worker_session",
      updated_at: nowIso,
    },
    closeout_window: {
      send_job_id: "send-src",
      turn_key: "src-turn",
      cwd: srcDir,
      touched_files: ["src.ts"],
      used_lines: 0,
      max_lines: 50,
      opened_at: nowIso,
    },
    session_routing: { preset: "review", roles: { execute: { worker: "codex" } }, updated_at: nowIso },
    review_rework_required: {
      review_job_id: "rev-src",
      cwd: srcDir,
      repo_root: srcDir,
      blocking_count: 2,
      updated_at: nowIso,
    },
    code_review_gate: {
      needs_review: true,
      send_job_id: "send-src",
      cwd: srcDir,
      changed_source_files: ["src.ts"],
      stop_reminded_job_id: "send-src",
      updated_at: nowIso,
    },
    rate_limit_cooldowns: {
      "codex::*": { worker: "codex", hit_at: nowIso, expires_at: futureIso },
      "expired::*": { worker: "expired", hit_at: nowIso, expires_at: new Date(now - 60_000).toISOString() },
    },
    updated_at: nowIso,
  };
  const dstState = {
    conversation_id: dstConv,
    turn_key: "dst-turn",
    read_budget: { turn_key: "dst-turn", calls: 4, lines: 80, unique_files: ["dst.ts"], updated_at: nowIso },
    turn_context_guard: { turn_key: "dst-turn", turn_start_tokens: 50_000, warned_delta: false, updated_at: nowIso },
    context_hygiene: { last_warned_host_tokens: 180_000, last_warned_host_job_id: "job-dst", updated_at: nowIso },
    direct_patch: {
      turn_key: "dst-turn",
      cwd: dstDir,
      allowed_files: ["dst.ts"],
      used_lines: 0,
      max_lines: 50,
      granted_by: "worker_session",
      updated_at: nowIso,
    },
    closeout_window: {
      send_job_id: "send-dst",
      turn_key: "dst-turn",
      cwd: dstDir,
      touched_files: ["dst.ts"],
      used_lines: 0,
      max_lines: 50,
      opened_at: nowIso,
    },
    updated_at: nowIso,
  };
  for (const [conv, state] of [[srcConv, srcState], [dstConv, dstState]] as const) {
    const file = store.fileFor(conv);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
  }

  const result = store.copyForTransfer(srcConv, dstConv, now);
  assert.equal(result.copied, true);
  const next = store.get(dstConv)!;
  assert.equal(next.turn_key, dstState.turn_key);
  assert.deepEqual(next.read_budget, dstState.read_budget);
  assert.deepEqual(next.turn_context_guard, dstState.turn_context_guard);
  assert.deepEqual(next.context_hygiene, dstState.context_hygiene);
  assert.equal(next.direct_patch, undefined);
  assert.equal(next.closeout_window, undefined);
  assert.deepEqual(next.session_routing, srcState.session_routing);
  assert.deepEqual(next.review_rework_required, srcState.review_rework_required);
  assert.deepEqual(next.code_review_gate, {
    needs_review: true,
    send_job_id: "send-src",
    cwd: srcDir,
    changed_source_files: ["src.ts"],
    updated_at: nowIso,
  });
  assert.deepEqual(next.rate_limit_cooldowns, { "codex::*": srcState.rate_limit_cooldowns["codex::*"] });
});

test("copyForTransfer clears target direct_patch/closeout_window when source is absent and keeps rollback snapshot", (t) => {
  const dir = makeTempWorkspace(t, "cc-copy-transfer-clear-");
  const store = new GuardStore(path.join(dir, "guards"));
  const dstConv = "copy-transfer-cleared";
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const dstDir = path.join(dir, "dst");
  fs.mkdirSync(dstDir, { recursive: true });
  const targetState = {
    conversation_id: dstConv,
    turn_key: "dst-turn",
    read_budget: { turn_key: "dst-turn", calls: 3, lines: 60, unique_files: ["dst.ts"], updated_at: nowIso },
    turn_context_guard: { turn_key: "dst-turn", turn_start_tokens: 40_000, warned_delta: false, updated_at: nowIso },
    context_hygiene: { last_warned_host_tokens: 170_000, updated_at: nowIso },
    direct_patch: {
      turn_key: "dst-turn",
      cwd: dstDir,
      allowed_files: ["dst.ts"],
      used_lines: 0,
      max_lines: 50,
      granted_by: "worker_session",
      updated_at: nowIso,
    },
    closeout_window: {
      send_job_id: "send-dst",
      turn_key: "dst-turn",
      cwd: dstDir,
      touched_files: ["dst.ts"],
      used_lines: 0,
      max_lines: 50,
      opened_at: nowIso,
    },
    session_routing: { preset: "fast", updated_at: nowIso },
    code_review_gate: {
      needs_review: true,
      send_job_id: "send-keep",
      cwd: dstDir,
      changed_source_files: ["dst.ts"],
      updated_at: nowIso,
    },
    rate_limit_cooldowns: {
      "codex::*": { worker: "codex", hit_at: nowIso, expires_at: new Date(now + 60_000).toISOString() },
    },
    updated_at: nowIso,
  };
  const targetFile = store.fileFor(dstConv);
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, JSON.stringify(targetState, null, 2));

  const result = store.copyForTransfer("copy-transfer-missing-src", dstConv, now);
  assert.equal(result.copied, true);
  assert.deepEqual(result.previousTarget, targetState);
  const next = store.get(dstConv)!;
  assert.equal(next.direct_patch, undefined);
  assert.equal(next.closeout_window, undefined);
  assert.equal(next.turn_key, targetState.turn_key);
  assert.deepEqual(next.read_budget, targetState.read_budget);
  assert.deepEqual(next.turn_context_guard, targetState.turn_context_guard);
  assert.deepEqual(next.context_hygiene, targetState.context_hygiene);
  assert.deepEqual(next.session_routing, targetState.session_routing);
  assert.deepEqual(next.code_review_gate, targetState.code_review_gate);
  assert.deepEqual(next.rate_limit_cooldowns, targetState.rate_limit_cooldowns);

  store.restoreState(dstConv, result.previousTarget);
  assert.deepEqual(store.get(dstConv), targetState);

  const noAuthConv = "copy-transfer-no-auth";
  const noAuthState = {
    conversation_id: noAuthConv,
    turn_key: "no-auth-turn",
    read_budget: targetState.read_budget,
    turn_context_guard: targetState.turn_context_guard,
    context_hygiene: targetState.context_hygiene,
    updated_at: nowIso,
  };
  const noAuthFile = store.fileFor(noAuthConv);
  fs.writeFileSync(noAuthFile, JSON.stringify(noAuthState, null, 2));
  const beforeNoAuth = fs.readFileSync(noAuthFile, "utf8");
  const noOp = store.copyForTransfer("copy-transfer-missing-src", noAuthConv, now);
  assert.equal(noOp.copied, false);
  assert.equal(fs.readFileSync(noAuthFile, "utf8"), beforeNoAuth);
});

test("copyForTransfer aborts without overwriting when source or target guard is corrupt or mismatched", (t) => {
  const dir = makeTempWorkspace(t, "cc-copy-transfer-strict-");
  const store = new GuardStore(path.join(dir, "guards"));
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const valid = (id: string) => ({ conversation_id: id, updated_at: nowIso });
  const writeRaw = (id: string, raw: string) => {
    const file = store.fileFor(id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, raw);
    return file;
  };
  const cases = [
    {
      name: "corrupt target",
      srcId: "strict-src-1",
      srcRaw: JSON.stringify(valid("strict-src-1")),
      dstId: "strict-dst-1",
      dstRaw: "{broken-target",
    },
    {
      name: "mismatched target",
      srcId: "strict-src-2",
      srcRaw: JSON.stringify(valid("strict-src-2")),
      dstId: "strict-dst-2",
      dstRaw: JSON.stringify({ ...valid("other-target"), turn_key: "keep" }),
    },
    {
      name: "corrupt source",
      srcId: "strict-src-3",
      srcRaw: "{broken-source",
      dstId: "strict-dst-3",
      dstRaw: JSON.stringify(valid("strict-dst-3")),
    },
    {
      name: "mismatched source",
      srcId: "strict-src-4",
      srcRaw: JSON.stringify(valid("other-source")),
      dstId: "strict-dst-4",
      dstRaw: JSON.stringify(valid("strict-dst-4")),
    },
  ];
  for (const item of cases) {
    writeRaw(item.srcId, item.srcRaw);
    const targetFile = writeRaw(item.dstId, item.dstRaw);
    assert.throws(
      () => store.copyForTransfer(item.srcId, item.dstId, now),
      /Invalid guard state|JSON/,
      item.name,
    );
    assert.equal(fs.readFileSync(targetFile, "utf8"), item.dstRaw, `${item.name} leaves target untouched`);
  }
});

function setupContextReviewManager(
  t: TestContext,
  replyFactory: (req: WorkerRunRequest) => string,
  options: {
    usageFactory?: (req: WorkerRunRequest, call: number) => Record<string, number>;
    env?: Record<string, string>;
  } = {},
) {
  const envKeys = [
    "COMMANDCODEX_GUARD_DIR",
    "ANTIGRAVITY_APP_DATA_DIR",
    "COMMANDCODEX_CONTEXT_WARN_TOKENS",
    "COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS",
    "COMMANDCODEX_REVIEW_WARN_TURNS",
    "COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS",
  ] as const;
  const prev = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
  const dir = makeTempWorkspace(t, "cc-review-hygiene-");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd, { recursive: true });
  delete process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
  delete process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
  delete process.env.COMMANDCODEX_REVIEW_WARN_TURNS;
  delete process.env.COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
  for (const [key, value] of Object.entries(options.env ?? {})) process.env[key] = value;
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "5",
    COMMANDCODEX_DETACH_JOBS: "false",
    ...(process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS !== undefined
      ? { COMMANDCODEX_CONTEXT_WARN_TOKENS: process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS }
      : {}),
    ...(process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS !== undefined
      ? { COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS: process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS }
      : {}),
    ...(process.env.COMMANDCODEX_REVIEW_WARN_TURNS !== undefined
      ? { COMMANDCODEX_REVIEW_WARN_TURNS: process.env.COMMANDCODEX_REVIEW_WARN_TURNS }
      : {}),
    ...(process.env.COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS !== undefined
      ? { COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS: process.env.COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS }
      : {}),
  });
  let call = 0;
  const driver: WorkerDriver = {
    name: "codex",
    capabilities: { resume: true, readOnly: true, images: true, model: true, reasoningEffort: true },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(req, cb) {
      call++;
      const sid = req.sessionId ?? `codex-review-sess-${call}`;
      queueMicrotask(() => {
        cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: sid }));
        cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: replyFactory(req) } }));
        const usage = options.usageFactory
          ? options.usageFactory(req, call)
          : { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10 };
        cb.onStdoutLine(JSON.stringify({ type: "turn.completed", usage }));
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel() {} };
    },
  };
  const registry = new DriverRegistry();
  registry.register(driver);
  const store = new RunStore(config.runsDir);
  const bindings = new BindingStore(config.bindingsFile);
  const manager = new JobManager(config, store, bindings, registry, { skipOrphanScan: true });
  t.after(async () => {
    await manager.shutdown(100);
    for (const key of envKeys) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  });
  return { dir, cwd, config, store, bindings, manager, registry };
}

test("codex review slot warns on 8th turn including blocking REQUEST_CHANGES, honors +4 turn cooldown and new review_session_id reset", async (t) => {
  assert.equal(DEFAULT_REVIEW_WARN_TURNS, 8);
  assert.equal(DEFAULT_REVIEW_WARN_TURN_INPUT_TOKENS, 1_000_000);
  assert.equal(parseReviewWarnTurns(undefined), 8);
  assert.equal(parseReviewWarnTurns("0"), 0);
  assert.equal(parseReviewWarnTurns("off"), 0);
  assert.equal(parseReviewWarnTurns("false"), 0);
  assert.equal(parseReviewWarnTurns("3"), 3);
  assert.equal(parseReviewWarnTurnInputTokens(undefined), 1_000_000);
  assert.equal(parseReviewWarnTurnInputTokens("0"), 0);
  assert.equal(parseReviewWarnTurnInputTokens("off"), 0);
  assert.equal(parseReviewWarnTurnInputTokens("1500000"), 1_500_000);
  assert.equal(parseReviewWarnTurnInputTokens("50"), 1_000);
  const envConfig = loadConfig({
    COMMANDCODEX_REVIEW_WARN_TURNS: "5",
    COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS: "2000000",
  });
  assert.equal(envConfig.reviewWarnTurns, 5);
  assert.equal(envConfig.reviewWarnTurnInputTokens, 2_000_000);

  let reviewCalls = 0;
  const f = setupContextReviewManager(t, (req) => {
    if (req.kind !== "review") return "seed done";
    reviewCalls++;
    if (reviewCalls === 8) {
      return '```json\n{"verdict":"REQUEST_CHANGES","summary":"fix bug","findings":[{"severity":"high","file":"a.ts","line":1,"issue":"bug"}]}\n```';
    }
    return '```json\n{"verdict":"APPROVE","summary":"ok","findings":[]}\n```';
  });
  const convId = "review-warn-turns";
  await f.manager.send({ cwd: f.cwd, conversationId: convId, message: "seed execute", worker: "codex" });
  for (let turn = 1; turn <= 7; turn++) {
    const brief = await f.manager.review({ cwd: f.cwd, conversationId: convId, worker: "codex", sessionMode: "isolated" });
    assert.equal(brief.status, "completed");
    assert.equal(brief.context_hygiene, undefined, `review ${turn}`);
  }
  const eighth = await f.manager.review({ cwd: f.cwd, conversationId: convId, worker: "codex", sessionMode: "isolated" });
  assert.equal(eighth.status, "completed");
  assert.equal(eighth.context_hygiene?.recommended_action, "fresh_session");
  const reviewContext = eighth.context_hygiene?.review_context;
  assert.equal(reviewContext?.slot, "review");
  assert.equal(reviewContext?.recommended_action, "fresh_session");
  assert.equal(reviewContext?.review_turn_count, 8);
  assert.equal(reviewContext?.review_threshold_turns, 8);
  assert.match(reviewContext?.message ?? "", /fresh_session: true/);
  assert.match(reviewContext?.message ?? "", /保留原配对会话/);
  assert.match(reviewContext?.message ?? "", /worker_session\(action:"reset"\)/);
  const bindingAfterEight = f.bindings.get(convId);
  assert.equal(bindingAfterEight?.review_worker, "codex");
  assert.equal(bindingAfterEight?.review_session_id, eighth.session_id);
  assert.equal(bindingAfterEight?.review_turn_count, 8);
  assert.equal(bindingAfterEight?.last_review_turn_input_tokens, 100);

  for (let turn = 9; turn <= 11; turn++) {
    const cooldown = await f.manager.review({ cwd: f.cwd, conversationId: convId, worker: "codex", sessionMode: "isolated" });
    assert.equal(cooldown.context_hygiene, undefined, `cooldown review ${turn}`);
  }
  const twelfth = await f.manager.review({ cwd: f.cwd, conversationId: convId, worker: "codex", sessionMode: "isolated" });
  assert.equal(twelfth.context_hygiene?.review_context?.review_turn_count, 12);

  // A fresh review_session_id does not inherit the old session's cooldown entry.
  const guardDir = resolveGuardDir(f.config.bindingsFile);
  const resetHint = new ContextHygieneTracker().evaluate({
    job_id: "job-new-review-session",
    worker: "codex",
    kind: "review",
    status: "completed",
    cwd: f.cwd,
    conversation_id: convId,
    session_id: "codex-new-review-session",
    turn_number: 8,
    turn_usage: { input_tokens: 100 },
    duration_ms: 10,
    watch_command: "ccx watch job-new-review-session",
    artifacts_dir: f.dir,
  }, {
    warnTokens: 180_000,
    workerWarnTokens: 220_000,
    reviewWarnTurns: 8,
    reviewWarnTurnInputTokens: 1_000_000,
    guardStore: new GuardStore(guardDir),
    env: { ANTIGRAVITY_APP_DATA_DIR: f.dir },
  });
  assert.equal(resetHint?.review_context?.session_id, "codex-new-review-session");
  assert.equal(resetHint?.review_context?.review_turn_count, 8);
});

test("codex review token threshold triggers at >=1M input tokens, honors +500k cooldown, and persists metrics", async (t) => {
  let reviewIndex = 0;
  const reviewUsages = [1_000_000, 1_200_000, 1_500_000];
  const f = setupContextReviewManager(t, (req) =>
    req.kind === "review"
      ? '```json\n{"verdict":"APPROVE","summary":"ok","findings":[]}\n```'
      : "seed done", {
    usageFactory: (req) => {
      if (req.kind !== "review") return { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 };
      const input = reviewUsages[Math.min(reviewIndex++, reviewUsages.length - 1)];
      return { input_tokens: input, cached_input_tokens: 0, output_tokens: 10 };
    },
  });
  const convId = "review-warn-tokens";
  await f.manager.send({ cwd: f.cwd, conversationId: convId, message: "seed execute", worker: "codex" });
  const first = await f.manager.review({ cwd: f.cwd, conversationId: convId, worker: "codex", sessionMode: "isolated" });
  const rc = first.context_hygiene?.review_context;
  assert.equal(rc?.slot, "review");
  assert.equal(rc?.recommended_action, "fresh_session");
  assert.equal(rc?.review_turn_count, 1);
  assert.equal(rc?.review_turn_input_tokens, 1_000_000);
  assert.equal(rc?.review_threshold_turn_input_tokens, 1_000_000);
  assert.match(rc?.message ?? "", /fresh_session: true/);
  assert.match(rc?.message ?? "", /保留原配对会话/);
  const bindingAfterFirst = f.bindings.get(convId);
  assert.equal(bindingAfterFirst?.review_turn_count, 1);
  assert.equal(bindingAfterFirst?.last_review_turn_input_tokens, 1_000_000);

  const suppressed = await f.manager.review({ cwd: f.cwd, conversationId: convId, worker: "codex", sessionMode: "isolated" });
  assert.equal(suppressed.context_hygiene, undefined);
  assert.equal(f.bindings.get(convId)?.last_review_turn_input_tokens, 1_200_000);

  const retrigger = await f.manager.review({ cwd: f.cwd, conversationId: convId, worker: "codex", sessionMode: "isolated" });
  assert.equal(retrigger.context_hygiene?.review_context?.review_turn_input_tokens, 1_500_000);
  assert.equal(retrigger.context_hygiene?.review_context?.review_turn_count, 3);
});

test("review warn turns and token switches work when host and worker warnings are disabled", async (t) => {
  const f = setupContextReviewManager(t, (req) =>
    req.kind === "review"
      ? '```json\n{"verdict":"APPROVE","summary":"ok","findings":[]}\n```'
      : "done", {
    env: {
      COMMANDCODEX_CONTEXT_WARN_TOKENS: "0",
      COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS: "0",
      COMMANDCODEX_REVIEW_WARN_TURNS: "1",
      COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS: "0",
    },
  });
  const convId = "review-independent";
  await f.manager.send({ cwd: f.cwd, conversationId: convId, message: "seed", worker: "codex" });
  const first = await f.manager.review({ cwd: f.cwd, conversationId: convId, worker: "codex", sessionMode: "isolated" });
  assert.equal(first.context_hygiene?.recommended_action, "fresh_session");
  assert.equal(first.context_hygiene?.review_context?.review_turn_count, 1);
  assert.equal(first.context_hygiene?.host_input_tokens, undefined);
  assert.equal(first.context_hygiene?.worker_context, undefined);
  const status = f.manager.status(first.job_id, 1, convId) as JobBrief;
  assert.equal(status.context_hygiene?.review_context?.slot, "review");

  // Fresh review_session_id resets the turn cooldown at threshold=1.
  const fresh = await f.manager.review({
    cwd: f.cwd,
    conversationId: convId,
    worker: "codex",
    freshSession: true,
  });
  assert.equal(fresh.session_id !== first.session_id, true);
  assert.equal(fresh.context_hygiene?.review_context?.session_id, fresh.session_id);
  assert.equal(fresh.context_hygiene?.review_context?.review_turn_count, 1);

  // Token-only review warning stays active with host/worker disabled.
  const tracker = new ContextHygieneTracker();
  const tokenHint = tracker.evaluate({
    job_id: "job-review-token-only",
    worker: "codex",
    kind: "review",
    status: "completed",
    cwd: f.cwd,
    conversation_id: convId,
    session_id: "review-token-only-session",
    turn_number: 1,
    turn_usage: { input_tokens: 5_000 },
    duration_ms: 10,
    watch_command: "ccx watch job-review-token-only",
    artifacts_dir: f.dir,
  }, {
    warnTokens: 0,
    workerWarnTokens: 0,
    reviewWarnTurns: 0,
    reviewWarnTurnInputTokens: 1_000,
    guardStore: new GuardStore(resolveGuardDir(f.config.bindingsFile)),
    env: { ANTIGRAVITY_APP_DATA_DIR: f.dir },
  });
  assert.equal(tokenHint?.review_context?.review_turn_input_tokens, 5_000);
  assert.equal(tokenHint?.review_context?.review_threshold_turn_input_tokens, 1_000);
  const tokenOnlyHint: ContextHygieneHint = {
    recommended_action: "fresh_session",
    message: tokenHint!.review_context!.message,
    review_context: tokenHint!.review_context,
  };
  assert.equal(
    filterContextHygieneHint(tokenOnlyHint, {
      hostEnabled: false,
      workerEnabled: false,
      reviewTurnsEnabled: false,
      reviewTurnInputEnabled: true,
    })?.review_context?.slot,
    "review",
  );
  assert.equal(
    filterContextHygieneHint(tokenOnlyHint, {
      hostEnabled: false,
      workerEnabled: false,
      reviewTurnsEnabled: false,
      reviewTurnInputEnabled: false,
    }),
    undefined,
  );
  const built = buildReviewTurnContextHint({
    worker: "codex",
    sessionId: "review-session",
    reviewTurnCount: 8,
    reviewTurnInputTokens: 100,
    thresholdTurns: 8,
    thresholdTurnInputTokens: 1_000_000,
  });
  assert.match(built?.message ?? "", /fresh_session: true/);
  assert.match(built?.message ?? "", /保留原配对会话/);

  // Review workers with direct per-step context tokens use workerWarnTokens with fresh_session copy.
  const directReviewHint = new ContextHygieneTracker().evaluate({
    job_id: "job-review-direct-context",
    worker: "codebuddy",
    kind: "review",
    status: "completed",
    cwd: f.cwd,
    conversation_id: "review-direct-context-conv",
    session_id: "cb-review-session",
    turn_number: 1,
    turn_usage: { input_tokens: 100 },
    duration_ms: 10,
    watch_command: "ccx watch job-review-direct-context",
    artifacts_dir: f.dir,
  }, {
    warnTokens: 0,
    workerWarnTokens: 220_000,
    reviewWarnTurns: 0,
    reviewWarnTurnInputTokens: 0,
    workerContextTokens: 230_000,
    guardStore: new GuardStore(resolveGuardDir(f.config.bindingsFile)),
    env: { ANTIGRAVITY_APP_DATA_DIR: f.dir },
  });
  assert.equal(directReviewHint?.recommended_action, "fresh_session");
  assert.equal(directReviewHint?.review_context?.slot, "review");
  assert.equal(directReviewHint?.review_context?.recommended_action, "fresh_session");
  assert.equal(directReviewHint?.review_context?.context_tokens, 230_000);
  assert.match(directReviewHint?.review_context?.message ?? "", /fresh_session: true/);
  assert.match(directReviewHint?.review_context?.message ?? "", /保留原配对会话/);
});

test("manual bind and persistBindingRecord preserve review slot metrics only when review_worker and review_session_id both match", async (t) => {
  const f = setupContextReviewManager(t, () => "done");
  const now = new Date().toISOString();
  const convId = "conv-bind-review";
  f.bindings.set({
    conversation_id: convId,
    worker: "codex",
    session_id: "exec-sess-1",
    cwd: f.cwd,
    turn_count: 1,
    last_job_id: "send-1",
    review_worker: "codex",
    review_session_id: "review-sess-1",
    latest_review_job_id: "review-1",
    review_turn_count: 3,
    last_review_context_tokens: 250_000,
    last_review_turn_input_tokens: 900_000,
    created_at: now,
    updated_at: now,
  });
  f.manager.session({ action: "bind", conversationId: convId, cwd: f.cwd, worker: "codex", sessionId: "exec-sess-1" });
  const afterBind = f.bindings.get(convId);
  assert.equal(afterBind?.review_worker, "codex");
  assert.equal(afterBind?.review_session_id, "review-sess-1");
  assert.equal(afterBind?.review_turn_count, 3);
  assert.equal(afterBind?.last_review_context_tokens, 250_000);
  assert.equal(afterBind?.last_review_turn_input_tokens, 900_000);

  await f.manager.send({ cwd: f.cwd, conversationId: convId, message: "persist binding", worker: "codex" });
  const afterPersist = f.bindings.get(convId);
  assert.equal(afterPersist?.review_worker, "codex");
  assert.equal(afterPersist?.review_session_id, "review-sess-1");
  assert.equal(afterPersist?.review_turn_count, 3);
  assert.equal(afterPersist?.last_review_context_tokens, 250_000);
  assert.equal(afterPersist?.last_review_turn_input_tokens, 900_000);

  // Missing review_session_id breaks the joint slot identity and drops the metrics.
  const partialConv = "conv-bind-review-partial";
  f.bindings.set({
    conversation_id: partialConv,
    worker: "codex",
    session_id: "exec-sess-2",
    cwd: f.cwd,
    turn_count: 1,
    last_job_id: "send-2",
    review_worker: "codex",
    review_turn_count: 5,
    last_review_context_tokens: 250_000,
    last_review_turn_input_tokens: 900_000,
    created_at: now,
    updated_at: now,
  });
  f.manager.session({ action: "bind", conversationId: partialConv, cwd: f.cwd, worker: "codex", sessionId: "exec-sess-2" });
  const partial = f.bindings.get(partialConv);
  assert.equal(partial?.review_turn_count, undefined);
  assert.equal(partial?.last_review_context_tokens, undefined);
  assert.equal(partial?.last_review_turn_input_tokens, undefined);
});

test("adopt detects review slot warning, persists cooldown to target guard state, and avoids duplicate warning", async (t) => {
  const f = setupContextReviewManager(t, (req) =>
    req.kind === "review"
      ? '```json\n{"verdict":"APPROVE","summary":"ok","findings":[]}\n```'
      : "done", {
    env: { COMMANDCODEX_REVIEW_WARN_TURNS: "2" },
  });
  const src = "adopt-review-src";
  const dst = "adopt-review-dst";
  await f.manager.send({ cwd: f.cwd, conversationId: src, message: "seed", worker: "codex" });
  const priorReview = await f.manager.review({ cwd: f.cwd, conversationId: src, worker: "codex", sessionMode: "isolated" });
  assert.equal(priorReview.context_hygiene, undefined);
  const reviewSessionId = priorReview.session_id!;
  const execSessionId = f.bindings.get(src)!.session_id;
  f.bindings.update(src, (binding) => ({
    ...binding,
    review_turn_count: 8,
    last_review_turn_input_tokens: 1_000_000,
    last_worker_context_tokens: 240_000,
    last_worker_context_session_id: binding.session_id,
  }));

  const handoff = f.manager.session({ action: "handoff", conversationId: src }) as Record<string, unknown>;
  assert.equal(handoff.review_turn_count, 8);
  assert.equal(handoff.last_review_turn_input_tokens, 1_000_000);
  const packet = handoff.packet as { review_turn_count?: number; last_review_turn_input_tokens?: number };
  assert.equal(packet.review_turn_count, 8);
  assert.equal(packet.last_review_turn_input_tokens, 1_000_000);

  const adopted = f.manager.session({
    action: "adopt",
    conversationId: dst,
    handoffId: handoff.handoff_id as string,
  }) as Record<string, unknown>;
  assert.equal(adopted.adopted, true);
  const reviewWarning = adopted.review_context_warning as WorkerContextHygieneHint | undefined;
  assert.equal(reviewWarning?.slot, "review");
  assert.equal(reviewWarning?.recommended_action, "fresh_session");
  assert.equal(reviewWarning?.review_turn_count, 8);
  assert.match(reviewWarning?.message ?? "", /fresh_session: true/);
  assert.match(reviewWarning?.message ?? "", /保留原配对会话/);
  const workerWarning = adopted.worker_context_warning as WorkerContextHygieneHint | undefined;
  assert.equal(workerWarning?.slot, "execute");
  assert.equal(workerWarning?.context_tokens, 240_000);

  const dstBinding = f.bindings.get(dst)!;
  assert.equal(dstBinding.review_worker, "codex");
  assert.equal(dstBinding.review_session_id, reviewSessionId);
  assert.equal(dstBinding.review_turn_count, 8);
  assert.equal(dstBinding.last_review_turn_input_tokens, 1_000_000);
  const guardDir = resolveGuardDir(f.config.bindingsFile);
  const targetHygiene = new GuardStore(guardDir).get(dst)?.context_hygiene;
  const reviewKey = `codex:${reviewSessionId}`;
  assert.equal(targetHygiene?.last_warned_review_turns?.[reviewKey], 8);
  assert.equal(targetHygiene?.last_warned_review_turn_input_tokens?.[reviewKey], 1_000_000);
  assert.equal(targetHygiene?.last_warned_worker_tokens?.[`codex:${execSessionId}`], 240_000);

  // First review in the new conversation resumes the same review slot but does not re-warn.
  const nextReview = await f.manager.review({ cwd: f.cwd, conversationId: dst, worker: "codex", sessionMode: "isolated" });
  assert.equal(nextReview.context_hygiene, undefined);
  // First send in the new conversation is also suppressed by the adopt cooldown watermark.
  const suppressedSend = new ContextHygieneTracker().evaluate({
    job_id: "job-dst-send",
    worker: "codex",
    kind: "send",
    status: "completed",
    cwd: f.cwd,
    conversation_id: dst,
    session_id: execSessionId,
    turn_number: 2,
    duration_ms: 10,
    watch_command: "ccx watch job-dst-send",
    artifacts_dir: f.dir,
  }, {
    warnTokens: 0,
    workerWarnTokens: 220_000,
    workerContextTokens: 240_000,
    guardStore: new GuardStore(guardDir),
    env: { ANTIGRAVITY_APP_DATA_DIR: f.dir },
  });
  assert.equal(suppressedSend, undefined);
});

test("switching reviewer slot clears stale review watermarks and avoids adopt review warning", async (t) => {
  const f = setupContextReviewManager(
    t,
    (req) =>
      req.kind === "review"
        ? '```json\n{"verdict":"APPROVE","summary":"ok","findings":[]}\n```'
        : "seed done",
    {
      usageFactory: (req): Record<string, number> =>
        req.kind === "review"
          ? { cached_input_tokens: 0, output_tokens: 10 }
          : { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 },
    },
  );
  const convId = "switch-reviewer-slot";
  await f.manager.send({ cwd: f.cwd, conversationId: convId, message: "seed", worker: "codex" });
  f.bindings.update(convId, (binding) => ({
    ...binding,
    review_worker: "codebuddy",
    review_session_id: "old-codebuddy-review-session",
    review_turn_count: 5,
    last_review_context_tokens: 250_000,
    last_review_turn_input_tokens: 1_200_000,
  }));
  const brief = await f.manager.review({
    cwd: f.cwd,
    conversationId: convId,
    worker: "codex",
    sessionMode: "isolated",
  });
  assert.equal(brief.status, "completed");
  const after = f.bindings.get(convId);
  assert.equal(after?.review_worker, "codex");
  assert.equal(after?.review_turn_count, 1);
  assert.equal(after?.last_review_context_tokens, undefined);
  assert.equal(after?.last_review_turn_input_tokens, undefined);

  const handoff = f.manager.session({ action: "handoff", conversationId: convId }) as Record<string, unknown>;
  const adopted = f.manager.session({
    action: "adopt",
    conversationId: "switch-reviewer-slot-adopt",
    handoffId: handoff.handoff_id as string,
  }) as Record<string, unknown>;
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.review_context_warning, undefined);
});

test("filterContextHygieneHint keeps only jointly triggered and enabled host/worker/review dimensions", (t) => {
  const dir = makeTempWorkspace(t, "cc-filter-hygiene-");
  const tokenOnlyReview = buildReviewTurnContextHint({
    worker: "codex",
    sessionId: "review-token-only",
    reviewTurnCount: 8,
    reviewTurnInputTokens: 1_200_000,
    thresholdTurns: 8,
    thresholdTurnInputTokens: 1_000_000,
    turnsTriggered: false,
    turnInputTriggered: true,
  });
  assert.deepEqual(tokenOnlyReview?.review_triggered_by, ["turn_input_tokens"]);
  const turnOnlyReview = buildReviewTurnContextHint({
    worker: "codex",
    sessionId: "review-turn-only",
    reviewTurnCount: 8,
    reviewTurnInputTokens: 100,
    thresholdTurns: 8,
    thresholdTurnInputTokens: 1_000_000,
    turnsTriggered: true,
    turnInputTriggered: false,
  });
  assert.deepEqual(turnOnlyReview?.review_triggered_by, ["turns"]);

  // host + review(tokenOnly): disabling token dimension leaves pure host hint.
  const hostTokenHint: ContextHygieneHint = {
    host_input_tokens: 190_000,
    threshold_tokens: 180_000,
    recommended_action: "handoff_and_fresh_session",
    message: "host token",
    review_context: tokenOnlyReview,
  };
  const hostOnly = filterContextHygieneHint(hostTokenHint, {
    hostEnabled: true,
    workerEnabled: false,
    reviewTurnsEnabled: true,
    reviewTurnInputEnabled: false,
  });
  assert.equal(hostOnly?.recommended_action, "handoff");
  assert.equal(hostOnly?.host_input_tokens, 190_000);
  assert.equal(hostOnly?.threshold_tokens, 180_000);
  assert.equal(hostOnly?.review_context, undefined);

  // worker + review(turnOnly): disabling either dimension leaves only the other enabled part.
  const workerContext: WorkerContextHygieneHint = {
    worker: "codex",
    session_id: "worker-turn-only",
    context_tokens: 230_000,
    threshold_tokens: 220_000,
    recommended_action: "new_session",
    message: "worker",
  };
  const workerTurnHint: ContextHygieneHint = {
    recommended_action: "fresh_session",
    message: "worker turn",
    worker_context: workerContext,
    review_context: turnOnlyReview,
  };
  const workerKept = filterContextHygieneHint(workerTurnHint, {
    hostEnabled: false,
    workerEnabled: true,
    reviewTurnsEnabled: false,
    reviewTurnInputEnabled: true,
  });
  assert.equal(workerKept?.recommended_action, "new_worker_session");
  assert.deepEqual(workerKept?.worker_context, workerContext);
  assert.equal(workerKept?.review_context, undefined);
  const reviewKept = filterContextHygieneHint(workerTurnHint, {
    hostEnabled: false,
    workerEnabled: false,
    reviewTurnsEnabled: true,
    reviewTurnInputEnabled: false,
  });
  assert.equal(reviewKept?.recommended_action, "fresh_session");
  assert.deepEqual(reviewKept?.review_context, turnOnlyReview);
  assert.equal(reviewKept?.worker_context, undefined);

  // Single-dimension review hints disappear when their own trigger dimension is disabled.
  const turnOnlyHint: ContextHygieneHint = {
    recommended_action: "fresh_session",
    message: turnOnlyReview!.message,
    review_context: turnOnlyReview,
  };
  assert.equal(
    filterContextHygieneHint(turnOnlyHint, {
      hostEnabled: false,
      workerEnabled: false,
      reviewTurnsEnabled: false,
      reviewTurnInputEnabled: true,
    }),
    undefined,
  );
  assert.equal(
    filterContextHygieneHint(turnOnlyHint, {
      hostEnabled: false,
      workerEnabled: false,
      reviewTurnsEnabled: true,
      reviewTurnInputEnabled: false,
    })?.review_context?.slot,
    "review",
  );
  const tokenOnlyHint: ContextHygieneHint = {
    recommended_action: "fresh_session",
    message: tokenOnlyReview!.message,
    review_context: tokenOnlyReview,
  };
  assert.equal(
    filterContextHygieneHint(tokenOnlyHint, {
      hostEnabled: false,
      workerEnabled: false,
      reviewTurnsEnabled: true,
      reviewTurnInputEnabled: false,
    }),
    undefined,
  );
  assert.equal(
    filterContextHygieneHint(tokenOnlyHint, {
      hostEnabled: false,
      workerEnabled: false,
      reviewTurnsEnabled: false,
      reviewTurnInputEnabled: true,
    })?.review_context?.slot,
    "review",
  );

  // Both metrics exceed thresholds, but turn dimension is in cooldown: only token dimension is recorded.
  const tracker = new ContextHygieneTracker();
  const baseBrief = {
    worker: "codex",
    kind: "review" as const,
    status: "completed" as const,
    cwd: dir,
    conversation_id: "review-filter-conv",
    session_id: "review-filter-session",
    duration_ms: 10,
    watch_command: "ccx watch review-filter",
    artifacts_dir: dir,
  };
  const seeded = tracker.evaluate({
    ...baseBrief,
    job_id: "job-filter-seed-turns",
    turn_number: 8,
    turn_usage: { input_tokens: 100 },
  }, {
    warnTokens: 0,
    workerWarnTokens: 0,
    reviewWarnTurns: 8,
    reviewWarnTurnInputTokens: 1_000_000,
    reviewTurnCount: 8,
    reviewTurnInputTokens: 100,
    env: { ANTIGRAVITY_APP_DATA_DIR: dir },
  });
  assert.deepEqual(seeded?.review_context?.review_triggered_by, ["turns"]);
  const cooldownTriggered = tracker.evaluate({
    ...baseBrief,
    job_id: "job-filter-token-during-turn-cooldown",
    turn_number: 8,
    turn_usage: { input_tokens: 1_000_000 },
  }, {
    warnTokens: 0,
    workerWarnTokens: 0,
    reviewWarnTurns: 8,
    reviewWarnTurnInputTokens: 1_000_000,
    reviewTurnCount: 8,
    reviewTurnInputTokens: 1_000_000,
    env: { ANTIGRAVITY_APP_DATA_DIR: dir },
  });
  assert.deepEqual(
    cooldownTriggered?.review_context?.review_triggered_by,
    ["turn_input_tokens"],
  );
  const cooldownHint: ContextHygieneHint = {
    recommended_action: "fresh_session",
    message: cooldownTriggered!.review_context!.message,
    review_context: cooldownTriggered!.review_context,
  };
  assert.equal(
    filterContextHygieneHint(cooldownHint, {
      hostEnabled: false,
      workerEnabled: false,
      reviewTurnsEnabled: true,
      reviewTurnInputEnabled: false,
    }),
    undefined,
  );
  assert.equal(
    filterContextHygieneHint(cooldownHint, {
      hostEnabled: false,
      workerEnabled: false,
      reviewTurnsEnabled: false,
      reviewTurnInputEnabled: true,
    })?.review_context?.slot,
    "review",
  );

  // Both dimensions actually triggered: disabling only one keeps the hint; disabling both drops it.
  const bothTriggered = buildReviewTurnContextHint({
    worker: "codex",
    sessionId: "review-both",
    reviewTurnCount: 8,
    reviewTurnInputTokens: 1_200_000,
    thresholdTurns: 8,
    thresholdTurnInputTokens: 1_000_000,
    turnsTriggered: true,
    turnInputTriggered: true,
  });
  assert.deepEqual(bothTriggered?.review_triggered_by, ["turns", "turn_input_tokens"]);
  const bothHint: ContextHygieneHint = {
    recommended_action: "fresh_session",
    message: bothTriggered!.message,
    review_context: bothTriggered,
  };
  assert.deepEqual(
    filterContextHygieneHint(bothHint, {
      hostEnabled: false,
      workerEnabled: false,
      reviewTurnsEnabled: true,
      reviewTurnInputEnabled: false,
    })?.review_context,
    bothTriggered,
  );
  assert.deepEqual(
    filterContextHygieneHint(bothHint, {
      hostEnabled: false,
      workerEnabled: false,
      reviewTurnsEnabled: false,
      reviewTurnInputEnabled: true,
    })?.review_context,
    bothTriggered,
  );
  assert.equal(
    filterContextHygieneHint(bothHint, {
      hostEnabled: false,
      workerEnabled: false,
      reviewTurnsEnabled: false,
      reviewTurnInputEnabled: false,
    }),
    undefined,
  );
});
