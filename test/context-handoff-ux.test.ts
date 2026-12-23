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
import { DriverRegistry } from "../src/drivers/driver.js";
import {
  ContextHygieneTracker,
  parseContextWarnTokens,
  readHostTranscriptWatermark,
} from "../src/jobs/context-watermark.js";
import { JobManager } from "../src/jobs/manager.js";
import { projectBriefForMcp, projectStatusList } from "../src/jobs/projection.js";
import { BindingStore } from "../src/store/binding-store.js";
import { HandoffStore } from "../src/store/handoff-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, WorkerDriver, WorkerRunRequest } from "../src/types.js";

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
