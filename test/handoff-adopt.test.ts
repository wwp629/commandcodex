import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { loadConfig, saveRoleConfig } from "../src/config.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { JobManager } from "../src/jobs/manager.js";
import { BindingStore } from "../src/store/binding-store.js";
import { GuardStore, resolveGuardDir } from "../src/store/guard-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const exec = promisify(execFile);

interface FakeDriverBehavior {
  onStart?: (req: WorkerRunRequest, cb: DriverCallbacks, callIndex: number) => { pid: number | undefined; cancel(): void } | void;
  sessionPrefix?: string;
}

function createFakeDriver(
  name: string,
  requests: WorkerRunRequest[],
  behavior: FakeDriverBehavior = {},
): WorkerDriver {
  let count = 0;
  return {
    name,
    capabilities: { resume: true, readOnly: true, images: true, model: true, reasoningEffort: true },
    checkHealth: async () => ({ ok: true, worker: name }),
    takeoverCommand: (id) => `${name} resume ${id}`,
    start(req, cb: DriverCallbacks) {
      requests.push(req);
      const callIndex = ++count;
      const custom = behavior.onStart?.(req, cb, callIndex);
      if (custom) return custom;
      const sessionId = req.sessionId ?? `${behavior.sessionPrefix ?? name}-sess-${callIndex}`;
      queueMicrotask(() => {
        cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
        const text = req.kind === "review"
          ? '```json\n{"verdict":"REQUEST_CHANGES","summary":"Found a blocking issue","findings":[{"severity":"high","file":"src/app.ts","line":10,"issue":"Missing guard check"}]}\n```'
          : `completed-${name}-${callIndex}`;
        cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
        cb.onStdoutLine(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 20 } }));
        cb.onExit({ exitCode: 0, signal: null });
      });
      return { pid: undefined, cancel() {} };
    },
  };
}

function setupFixture(t: TestContext, opts: { gitRepo?: boolean } = {}) {
  const prevGuardDir = process.env.COMMANDCODEX_GUARD_DIR;
  delete process.env.COMMANDCODEX_GUARD_DIR;
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-handoff-")));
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
  const codexDriver = createFakeDriver("codex", requests);
  const reviewDriver = createFakeDriver("codebuddy", requests);
  registry.register(codexDriver);
  registry.register(reviewDriver);

  const rolesFile = config.rolesConfigFile!;
  saveRoleConfig(rolesFile, "execute", { worker: "codex" });
  saveRoleConfig(rolesFile, "review", { worker: "codebuddy" });

  const manager = new JobManager(config, store, bindings, registry);
  const guardStore = new GuardStore(resolveGuardDir(config.bindingsFile));
  const handoffStore = manager.handoffStore;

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
    guardStore,
    handoffStore,
    requests,
    async initGit() {
      if (!opts.gitRepo) return;
      await exec("git", ["init", "-q"], { cwd });
      fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "src", "app.ts"), "export const a = 1;\n");
      await exec("git", ["add", "."], { cwd });
      await exec("git", ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "init"], { cwd });
    },
  };
}

test("handoff -> adopt migrates binding, review session, routing, gate, active cooldowns, and drops ephemeral tickets", async (t) => {
  const f = setupFixture(t, { gitRepo: true });
  await f.initGit();
  const srcConv = "conv-src";
  const dstConv = "conv-dst";

  const sendBrief = await f.manager.send({
    cwd: f.cwd,
    conversationId: srcConv,
    message: "implement feature A",
    worker: "codex",
  });
  assert.equal(sendBrief.status, "completed");

  const reviewBrief = await f.manager.review({
    cwd: f.cwd,
    conversationId: srcConv,
    target: "code",
  });
  assert.equal(reviewBrief.status, "completed");
  const reviewSessionId = reviewBrief.session_id;
  assert.ok(reviewSessionId?.startsWith("codebuddy-sess-"));

  // Seed an idle side lane so untransferred_lanes is reported.
  await f.manager.send({
    cwd: f.cwd,
    conversationId: srcConv,
    lane: "side",
    message: "side note",
    worker: "codex",
  });

  // Seed guard state with transferable + ephemeral fields + active/expired cooldowns.
  f.manager.session({
    action: "route",
    conversationId: srcConv,
    scope: "session",
    preset: "codex",
  });
  const srcGuardFile = f.guardStore.fileFor(srcConv);
  const rawGuard = JSON.parse(fs.readFileSync(srcGuardFile, "utf8"));
  rawGuard.code_review_gate = {
    needs_review: true,
    send_job_id: sendBrief.job_id,
    cwd: f.cwd,
    changed_source_files: [path.join(f.cwd, "src", "app.ts")],
    stop_reminded_job_id: sendBrief.job_id,
    updated_at: new Date().toISOString(),
  };
  rawGuard.direct_patch = {
    cwd: f.cwd,
    allowed_files: [path.join(f.cwd, "src", "app.ts")],
    used_lines: 0,
    max_lines: 50,
    granted_by: "worker_session",
    updated_at: new Date().toISOString(),
  };
  rawGuard.turn_key = "turn-ephemeral";
  rawGuard.closeout_window = {
    send_job_id: sendBrief.job_id,
    cwd: f.cwd,
    touched_files: ["src/app.ts"],
    used_lines: 5,
    max_lines: 30,
    opened_at: new Date().toISOString(),
  };
  const futureIso = new Date(Date.now() + 60_000).toISOString();
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  rawGuard.rate_limit_cooldowns = {
    "codebuddy::default": {
      worker: "codebuddy",
      reason: "429",
      recorded_at: new Date().toISOString(),
      expires_at: futureIso,
    },
    "old::default": {
      worker: "old",
      reason: "429",
      recorded_at: pastIso,
      expires_at: pastIso,
    },
  };
  fs.writeFileSync(srcGuardFile, JSON.stringify(rawGuard, null, 2));

  const handoff = f.manager.session({
    action: "handoff",
    conversationId: srcConv,
    goal: "Complete Wave 1 handoff",
    nextSteps: ["Adopt in new conversation", "Fix review finding"],
    decisions: ["Use single commit point"],
    constraints: ["Keep packet <= 4500 chars"],
  }) as Record<string, unknown>;

  const handoffId = handoff.handoff_id as string;
  assert.ok(handoffId);
  assert.equal(handoff.handoff_command, `ccx handoff --open ${handoffId}`);
  assert.deepEqual(handoff.untransferred_lanes, ["side"]);
  assert.ok(JSON.stringify(handoff.packet).length <= 4500);
  assert.equal((handoff.packet as { latest_review?: { job_id: string } }).latest_review?.job_id, reviewBrief.job_id);

  // Lane handoff/adopt must be rejected.
  assert.throws(
    () => f.manager.session({ action: "handoff", conversationId: srcConv, lane: "side" }),
    /main conversation/,
  );
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: dstConv, lane: "side", handoffId }),
    /main conversation/,
  );

  const adopted = f.manager.session({
    action: "adopt",
    conversationId: dstConv,
    handoffId,
  }) as Record<string, unknown>;

  assert.equal(adopted.adopted, true);
  assert.equal(adopted.recovered, false);
  assert.equal(adopted.from_conversation_id, srcConv);
  assert.equal(f.bindings.get(srcConv), undefined);
  assert.equal(f.guardStore.get(srcConv), undefined);

  const reloadedBindings = new BindingStore(f.config.bindingsFile);
  const dstBinding = reloadedBindings.get(dstConv);
  assert.ok(dstBinding);
  assert.equal(dstBinding.session_id, sendBrief.session_id);
  assert.equal(dstBinding.review_session_id, reviewSessionId);
  assert.equal(dstBinding.review_worker, "codebuddy");
  assert.equal(dstBinding.latest_review_job_id, reviewBrief.job_id);
  assert.equal(dstBinding.adopted_lineage?.length, 1);
  assert.equal(dstBinding.adopted_lineage?.[0].conversation_id, srcConv);

  const dstGuard = f.guardStore.get(dstConv);
  assert.ok(dstGuard);
  assert.equal(dstGuard.session_routing?.preset, "codex");
  assert.equal(dstGuard.code_review_gate?.needs_review, true);
  assert.equal(dstGuard.code_review_gate?.stop_reminded_job_id, undefined);
  assert.equal(dstGuard.turn_key, undefined);
  assert.equal(dstGuard.direct_patch, undefined);
  assert.equal(dstGuard.closeout_window, undefined);
  assert.ok(dstGuard.rate_limit_cooldowns?.["codebuddy::default"]);
  assert.equal(dstGuard.rate_limit_cooldowns?.["old::default"], undefined);

  const persistedHandoff = f.handoffStore.get(handoffId);
  assert.ok(persistedHandoff?.adopted_at);
  assert.equal(persistedHandoff?.adopted_by, dstConv);

  // Subsequent send on the same session must preserve adopted_lineage across BindingStore reload & persistBinding.
  await f.manager.send({
    cwd: f.cwd,
    conversationId: dstConv,
    message: "follow-up after adopt",
    worker: "codex",
  });
  const afterSend = new BindingStore(f.config.bindingsFile).get(dstConv);
  assert.equal(afterSend?.adopted_lineage?.length, 1);
  assert.equal(afterSend?.adopted_lineage?.[0].conversation_id, srcConv);
  assert.equal(afterSend?.adopted_lineage?.[0].max_timeline_sequence, dstBinding.adopted_lineage?.[0].max_timeline_sequence);

  // Follow-up review and update must also keep adopted_lineage.
  reloadedBindings.update(dstConv, (b) => ({ ...b, updated_at: new Date().toISOString() }));
  assert.equal(new BindingStore(f.config.bindingsFile).get(dstConv)?.adopted_lineage?.[0].conversation_id, srcConv);
});

test("handoff and adopt reject running main, isolated, and lane jobs and guard target conflicts", async (t) => {
  const f = setupFixture(t);
  let releaseBlocker!: () => void;
  const blockerPromise = new Promise<void>((resolve) => { releaseBlocker = resolve; });

  const slowDriver = createFakeDriver("slow", f.requests, {
    onStart(req, cb, callIndex) {
      const sid = req.sessionId ?? `slow-sess-${callIndex}`;
      let done = false;
      cb.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: sid }));
      void blockerPromise.then(() => {
        if (done) return;
        done = true;
        cb.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "finished" } }));
        cb.onExit({ exitCode: 0, signal: null });
      });
      return {
        pid: undefined,
        cancel() {
          if (done) return;
          done = true;
          cb.onExit({ exitCode: 1, signal: "SIGTERM" });
        },
      };
    },
  });
  f.registry.register(slowDriver);

  const srcConv = "conv-busy-src";
  const dstConv = "conv-busy-dst";

  // Seed idle source and target bindings.
  await f.manager.send({ cwd: f.cwd, conversationId: srcConv, message: "init src", worker: "codex" });
  await f.manager.send({ cwd: f.cwd, conversationId: dstConv, message: "init dst", worker: "codex" });

  // Target already bound: reject without force, allow with force when idle.
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: dstConv, fromConversationId: srcConv }),
    /already has a binding/,
  );

  // Running main job on source rejects handoff and adopt.
  const mainJob = await f.manager.send({ cwd: f.cwd, conversationId: srcConv, message: "long main", worker: "slow", async: true });
  assert.throws(() => f.manager.session({ action: "handoff", conversationId: srcConv }), /running|active/);
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: dstConv, fromConversationId: srcConv, force: true }),
    /running|active/,
  );
  await f.manager.cancel(mainJob.job_id, srcConv);

  // Re-bind source back to codex idle session for isolated/lane tests.
  await f.manager.send({ cwd: f.cwd, conversationId: srcConv, message: "idle again", worker: "codex" });

  // Running isolated job on source rejects handoff.
  const isoJob = await f.manager.send({
    cwd: f.cwd,
    conversationId: srcConv,
    message: "isolated probe",
    worker: "slow",
    permissionMode: "read-only",
    isolated: true,
    async: true,
  });
  assert.throws(() => f.manager.session({ action: "handoff", conversationId: srcConv }), /running|active/);
  await f.manager.cancel(isoJob.job_id, srcConv);

  // Running lane job on source rejects handoff.
  const laneJob = await f.manager.send({
    cwd: f.cwd,
    conversationId: srcConv,
    lane: "bg",
    message: "lane work",
    worker: "slow",
    async: true,
  });
  assert.throws(() => f.manager.session({ action: "handoff", conversationId: srcConv }), /running|active/);
  await f.manager.cancel(laneJob.job_id, srcConv, "bg");

  // Running job on target rejects force adopt.
  const dstJob = await f.manager.send({
    cwd: f.cwd,
    conversationId: dstConv,
    message: "dst running",
    worker: "slow",
    async: true,
  });
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: dstConv, fromConversationId: srcConv, force: true }),
    /running|active/,
  );
  await f.manager.cancel(dstJob.job_id, dstConv);
  releaseBlocker();

  // Force adopt succeeds once both sides are idle.
  const replaced = f.manager.session({
    action: "adopt",
    conversationId: dstConv,
    fromConversationId: srcConv,
    force: true,
  }) as Record<string, unknown>;
  assert.equal(replaced.adopted, true);
  assert.ok(replaced.replaced_conversation_session_id);
});

test("adopt rolls back target guard when BindingStore.transfer fails and recovers idempotently after Step 4 failure", async (t) => {
  const f = setupFixture(t);
  const srcConv = "conv-rec-src";
  const dstConv = "conv-rec-dst";

  await f.manager.send({ cwd: f.cwd, conversationId: srcConv, message: "src work", worker: "codex" });
  f.manager.session({ action: "route", conversationId: srcConv, scope: "session", preset: "deep" });
  f.manager.session({ action: "route", conversationId: dstConv, scope: "session", preset: "daily" });
  const prevDstGuard = f.guardStore.get(dstConv);
  assert.equal(prevDstGuard?.session_routing?.preset, "daily");

  const handoff = f.manager.session({ action: "handoff", conversationId: srcConv }) as Record<string, unknown>;
  const handoffId = handoff.handoff_id as string;

  // Simulate Step 3 BindingStore.transfer failure -> target guard must be restored.
  const origTransfer = f.bindings.transfer.bind(f.bindings);
  f.bindings.transfer = () => { throw new Error("simulated transfer failure"); };
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: dstConv, handoffId }),
    /simulated transfer failure/,
  );
  assert.equal(f.guardStore.get(dstConv)?.session_routing?.preset, "daily");
  assert.ok(f.bindings.get(srcConv));
  f.bindings.transfer = origTransfer;

  // Simulate Step 4 markAdopted failure -> retry adopt must recover idempotently.
  const origMarkAdopted = f.handoffStore.markAdopted.bind(f.handoffStore);
  f.handoffStore.markAdopted = () => { throw new Error("simulated step4 failure"); };
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: dstConv, handoffId }),
    /simulated step4 failure/,
  );
  assert.equal(f.bindings.get(srcConv), undefined);
  assert.ok(f.bindings.get(dstConv)?.adopted_lineage?.some((e) => e.conversation_id === srcConv));
  assert.equal(f.handoffStore.get(handoffId)?.adopted_at, undefined);

  // Restore and retry -> idempotent recovery completes Step 4.
  f.handoffStore.markAdopted = origMarkAdopted;
  const recovered = f.manager.session({ action: "adopt", conversationId: dstConv, handoffId }) as Record<string, unknown>;
  assert.equal(recovered.adopted, true);
  assert.equal(recovered.recovered, true);
  assert.equal(f.guardStore.get(srcConv), undefined);
  assert.ok(f.handoffStore.get(handoffId)?.adopted_at);
});

test("review regressions: reserved source cannot be hijacked, retry keeps post-adopt source guard, and adopt refreshes stale packet", async (t) => {
  const f = setupFixture(t, { gitRepo: true });
  await f.initGit();
  const convA = "conv-r-a";
  const convB = "conv-r-b";
  const convC = "conv-r-c";

  await f.manager.send({ cwd: f.cwd, conversationId: convA, message: "initial work", worker: "codex" });
  const handoff = f.manager.session({
    action: "handoff",
    conversationId: convA,
    goal: "Keep original goal",
    nextSteps: ["Finish review"],
  }) as Record<string, unknown>;
  const handoffId = handoff.handoff_id as string;

  // Reserve handoff for B; third conversation C must NOT hijack via cwd or fromConversationId.
  f.handoffStore.setTargetConversation(handoffId, convB);
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: convC, cwd: f.cwd }),
    /No pending handoff or idle session binding/,
  );
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: convC, fromConversationId: convA }),
    /reserved for/,
  );

  // Source runs a new turn AFTER handoff creation; B adopts and receives refreshed packet keeping original goal.
  const newerSend = await f.manager.send({ cwd: f.cwd, conversationId: convA, message: "extra turn after handoff", worker: "codex" });
  const adoptedB = f.manager.session({
    action: "adopt",
    conversationId: convB,
    handoffId,
  }) as Record<string, unknown>;
  assert.equal(adoptedB.adopted, true);
  assert.equal(adoptedB.packet_refreshed, true);
  const pkt = adoptedB.packet as { goal?: string; next_steps?: string[]; recent_jobs: Array<{ job_id: string }> };
  assert.equal(pkt.goal, "Keep original goal");
  assert.deepEqual(pkt.next_steps, ["Finish review"]);
  assert.equal(pkt.recent_jobs[0]?.job_id, newerSend.job_id);

  // After successful adopt, source creates a NEW guard state; B retrying adopt must NOT delete it.
  await new Promise((resolve) => setTimeout(resolve, 15));
  f.manager.session({ action: "route", conversationId: convA, scope: "session", preset: "daily" });
  assert.equal(f.guardStore.get(convA)?.session_routing?.preset, "daily");
  const retry = f.manager.session({
    action: "adopt",
    conversationId: convB,
    handoffId,
  }) as Record<string, unknown>;
  assert.equal(retry.adopted, true);
  assert.equal(retry.recovered, true);
  assert.equal(f.guardStore.get(convA)?.session_routing?.preset, "daily");

  // Partial-commit recovery (handoff unmarked) also preserves source guard created AFTER lineageEntry.adopted_at.
  const convD = "conv-r-d";
  const convE = "conv-r-e";
  await f.manager.send({ cwd: f.cwd, conversationId: convD, message: "d work", worker: "codex" });
  const h2 = f.manager.session({ action: "handoff", conversationId: convD }) as Record<string, unknown>;
  const h2Id = h2.handoff_id as string;
  const origMark = f.handoffStore.markAdopted.bind(f.handoffStore);
  f.handoffStore.markAdopted = () => { throw new Error("partial step4"); };
  assert.throws(() => f.manager.session({ action: "adopt", conversationId: convE, handoffId: h2Id }), /partial step4/);
  f.handoffStore.markAdopted = origMark;
  await new Promise((resolve) => setTimeout(resolve, 15));
  f.manager.session({ action: "route", conversationId: convD, scope: "session", preset: "codex" });
  const partialRetry = f.manager.session({ action: "adopt", conversationId: convE, handoffId: h2Id }) as Record<string, unknown>;
  assert.equal(partialRetry.recovered, true);
  assert.equal(f.guardStore.get(convD)?.session_routing?.preset, "codex");
  assert.ok(f.handoffStore.get(h2Id)?.adopted_at);
});

test("historical lineage boundary allows pre-transfer inspect/review continuation and blocks post-transfer source jobs and cancel", async (t) => {
  const f = setupFixture(t);
  const srcConv = "conv-hist-src";
  const dstConv = "conv-hist-dst";

  const srcSend = await f.manager.send({ cwd: f.cwd, conversationId: srcConv, message: "before adopt", worker: "codex" });
  const srcReview = await f.manager.review({ cwd: f.cwd, conversationId: srcConv, target: "code" });
  const originalReviewSession = srcReview.session_id!;

  const handoff = f.manager.session({ action: "handoff", conversationId: srcConv }) as Record<string, unknown>;
  f.manager.session({ action: "adopt", conversationId: dstConv, handoffId: handoff.handoff_id as string });

  // Historical inspect + status read are allowed.
  const inspected = await f.manager.inspect(srcReview.job_id, "summary", { conversationId: dstConv });
  assert.equal(inspected.job_id, srcReview.job_id);
  const statusBrief = f.manager.status(srcSend.job_id, 10, dstConv);
  assert.equal("job_id" in statusBrief ? statusBrief.job_id : "", srcSend.job_id);

  // Cancel is NEVER allowed for a non-current conversation job, even historical.
  await assert.rejects(
    () => f.manager.cancel(srcSend.job_id, dstConv),
    /belongs to a different conversation/,
  );

  // Paired review continuation seamlessly reuses original review_session_id and supports previous_review_job.
  const followupReview = await f.manager.review({
    cwd: f.cwd,
    conversationId: dstConv,
    target: "code",
    previousReviewJob: srcReview.job_id,
  });
  assert.equal(followupReview.status, "completed");
  assert.equal(followupReview.session_id, originalReviewSession);
  const reviewReq = f.requests.at(-1)!;
  assert.equal(reviewReq.sessionId, originalReviewSession);

  // 429 fallback path also reuses adopted review_session_id.
  let rateLimitedOnce = false;
  f.registry.register(createFakeDriver("primary-rev", f.requests, {
    onStart(_req, cb) {
      if (!rateLimitedOnce) {
        rateLimitedOnce = true;
        queueMicrotask(() => {
          cb.onStderrChunk("429 Too Many Requests: rate limit exceeded\n");
          cb.onExit({ exitCode: 1, signal: null });
        });
        return { pid: undefined, cancel() {} };
      }
      return undefined;
    },
  }));
  saveRoleConfig(f.config.rolesConfigFile!, "review", {
    worker: "primary-rev",
    fallback: { worker: "codebuddy" },
  });
  const fallbackReview = await f.manager.review({
    cwd: f.cwd,
    conversationId: dstConv,
    target: "code",
  });
  assert.equal(fallbackReview.status, "completed");
  assert.equal(fallbackReview.worker, "codebuddy");
  assert.equal(fallbackReview.session_id, originalReviewSession);
  assert.ok(fallbackReview.fallback_from);

  // A NEW job started in source AFTER transfer must be strictly invisible to dstConv.
  const postTransferSend = await f.manager.send({
    cwd: f.cwd,
    conversationId: srcConv,
    message: "started after adopt",
    worker: "codex",
  });
  const postTransferReview = await f.manager.review({
    cwd: f.cwd,
    conversationId: srcConv,
    target: "code",
    freshSession: true,
  });
  await assert.rejects(
    () => f.manager.inspect(postTransferSend.job_id, "summary", { conversationId: dstConv }),
    /belongs to a different conversation/,
  );
  assert.throws(
    () => f.manager.status(postTransferSend.job_id, 10, dstConv),
    /belongs to a different conversation/,
  );
  await assert.rejects(
    () => f.manager.cancel(postTransferSend.job_id, dstConv),
    /belongs to a different conversation/,
  );
  await assert.rejects(
    () => f.manager.review({
      cwd: f.cwd,
      conversationId: dstConv,
      target: "code",
      previousReviewJob: postTransferReview.job_id,
    }),
    /previous_review_job/,
  );
});

test("adopt falls back to idle binding by cwd, prunes expired TTL snapshots, guards path traversal, and caps packet <= 4500 chars", async (t) => {
  const f = setupFixture(t);
  const srcConv = "conv-cwd-src";
  const dstConv = "conv-cwd-dst";

  await f.manager.send({ cwd: f.cwd, conversationId: srcConv, message: "hello", worker: "codex" });

  // Oversized goal/decisions/constraints must be clipped to <= 4500 chars.
  const huge = "x".repeat(6000);
  const handoff = f.manager.session({
    action: "handoff",
    conversationId: srcConv,
    goal: huge,
    decisions: [huge, huge],
    constraints: [huge, huge],
    nextSteps: [huge, huge],
  }) as Record<string, unknown>;
  assert.ok(JSON.stringify(handoff.packet).length <= 4500);

  // Path traversal rejected by HandoffStore.
  assert.throws(() => f.handoffStore.fileFor("../escape"), /Invalid handoff_id/);
  assert.equal(f.handoffStore.get("../escape"), undefined);

  // TTL expiration & pruning.
  const expired = f.handoffStore.create({
    from_conversation_id: srcConv,
    cwd: f.cwd,
    worker: "codex",
    session_id: f.bindings.get(srcConv)!.session_id,
    max_timeline_sequence: 1,
    packet: { cwd: f.cwd, worker: "codex", session_id: "s", recent_jobs: [] },
    created_at: new Date(Date.now() - 10_000).toISOString(),
    expires_at: new Date(Date.now() - 1_000).toISOString(),
  });
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: dstConv, handoffId: expired.handoff_id }),
    /expired/,
  );
  assert.equal(f.handoffStore.pruneExpired(), 1);
  assert.equal(f.handoffStore.get(expired.handoff_id), undefined);

  // Remove the pending handoff file so adopt exercises cwd idle-binding fallback.
  fs.rmSync(f.handoffStore.fileFor(handoff.handoff_id as string));
  const fallbackAdopted = f.manager.session({
    action: "adopt",
    conversationId: dstConv,
    cwd: f.cwd,
  }) as Record<string, unknown>;
  assert.equal(fallbackAdopted.adopted, true);
  assert.equal(fallbackAdopted.handoff_id, null);
  assert.equal(fallbackAdopted.from_conversation_id, srcConv);
  assert.ok(JSON.stringify(fallbackAdopted.packet).length <= 4500);
});

test("multi-snapshot reservation blocks third party via unreserved sibling and Step 4 recovery refreshes stale packet", async (t) => {
  const f = setupFixture(t);
  const srcA = "conv-multi-a";
  const dstB = "conv-multi-b";
  const thirdC = "conv-multi-c";

  const first = await f.manager.send({ cwd: f.cwd, conversationId: srcA, message: "first", worker: "codex" });
  const hReserved = f.manager.session({ action: "handoff", conversationId: srcA, goal: "g1" }) as { handoff_id: string };
  f.handoffStore.setTargetConversation(hReserved.handoff_id, dstB);
  const hUnreserved = f.manager.session({ action: "handoff", conversationId: srcA, goal: "g2" }) as { handoff_id: string };

  assert.equal(f.handoffStore.findPendingForWorkspace(f.cwd, undefined, thirdC), undefined);
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: thirdC, cwd: f.cwd }),
    /No pending handoff|reserved/,
  );
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: thirdC, handoffId: hUnreserved.handoff_id }),
    /reserved for/,
  );

  // Source completes a newer job after handoff, then Step 4 markAdopted fails on first adopt by dstB.
  const newer = await f.manager.send({ cwd: f.cwd, conversationId: srcA, message: "second", worker: "codex" });
  const origMark = f.handoffStore.markAdopted.bind(f.handoffStore);
  let failOnce = true;
  f.handoffStore.markAdopted = (...args) => {
    if (failOnce) { failOnce = false; throw new Error("simulated step4 failure"); }
    return origMark(...args);
  };
  assert.throws(
    () => f.manager.session({ action: "adopt", conversationId: dstB, handoffId: hReserved.handoff_id }),
    /simulated step4 failure/,
  );
  // Source starts a post-transfer job which must NOT leak into dstB's recovered packet.
  const postTransfer = await f.manager.send({ cwd: f.cwd, conversationId: srcA, message: "after transfer", worker: "codex" });
  const recovered = f.manager.session({
    action: "adopt",
    conversationId: dstB,
    handoffId: hReserved.handoff_id,
  }) as { adopted: boolean; recovered: boolean; packet_refreshed?: boolean; packet: { goal?: string; recent_jobs: Array<{ job_id: string }> } };
  assert.equal(recovered.adopted, true);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.packet_refreshed, true);
  assert.equal(recovered.packet.goal, "g1");
  const ids = recovered.packet.recent_jobs.map((j) => j.job_id);
  assert.ok(ids.includes(newer.job_id));
  assert.ok(ids.includes(first.job_id));
  assert.ok(!ids.includes(postTransfer.job_id));
});
