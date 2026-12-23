import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildAugmentedEnv, DEFAULT_EXECUTOR_CHARTER, loadConfig } from "../src/config.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { GenericExecDriver } from "../src/drivers/generic.js";
import { forceKillProcessGroup, LINE_TRUNCATED_SUFFIX } from "../src/drivers/process-group.js";
import { canonicalizeExistingPath, collectTouchedIgnoredFiles, findUnexpectedChangedFiles } from "../src/git/inspector.js";
import { JobManager, projectBriefForMcp, type SendInput } from "../src/jobs/manager.js";
import { COMPACT_BRIEF_MAX_BYTES } from "../src/jobs/projection.js";
import { formatReviewFollowup } from "../src/jobs/review.js";
import { createMcpServer } from "../src/mcp/server.js";
import {
  acquireFileLock,
  darwinGroupIdentityStatus,
  darwinGroupMatchesIdentity,
  darwinProcessIdentityStatus,
  darwinProcessMatchesIdentity,
  darwinStrictIdentityNotice,
  evaluateLinuxProcessGroup,
  isDarwinNativeProbeAvailable,
  isProcessAlive,
  isProcessGroupAlive,
  readProcessIdentity,
  setDarwinBackendForTests,
  snapshotProcessGroupMembers,
} from "../src/store/file-lock.js";
import { BindingStore } from "../src/store/binding-store.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverCallbacks, DriverExitResult, JobBrief, JobMeta, WorkerDriver, WorkerRunRequest } from "../src/types.js";

const exec = promisify(execFile);

test("previous_review_job distinguishes empty findings from missing or malformed evidence", () => {
  assert.throws(() => formatReviewFollowup("old", undefined), /structured review findings/);
  assert.throws(() => formatReviewFollowup("old", {
    verdict: "INCOMPLETE", findings: [], parse_error: "bad JSON",
  }), /structured review findings/);
  const clean = formatReviewFollowup("old", { verdict: "APPROVE", findings: [] });
  assert.match(clean, /APPROVE, 0 findings/);
  assert.doesNotMatch(clean, /F1\./);
  assert.match(clean, /current pinned scope/);
});

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function managerFixture(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v21-")));
  const cwd = path.join(dir, "workspace");
  const waitDir = path.join(dir, "wait");
  fs.mkdirSync(cwd);
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: waitDir,
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
  });
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const requests: WorkerRunRequest[] = [];
  const callbacks = new Map<string, DriverCallbacks>();
  const driver: WorkerDriver = {
    name: "codex",
    capabilities: { resume: true, readOnly: true, usageMode: "cumulative" },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(req, cb) {
      requests.push(req);
      callbacks.set(req.jobId, cb);
      return { pid: undefined, cancel: () => cb.onExit({ exitCode: null, signal: "SIGTERM" }) };
    },
  };
  registry.register(driver);
  const manager = new JobManager(config, store, bindings, registry);
  t.after(async () => {
    await manager.shutdown(100);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const send = (input: Partial<SendInput> = {}) =>
    manager.send({ cwd, conversationId: "pair", message: "work", waitSeconds: 0, ...input });
  const emitLine = (job: JobBrief, line: string, truncated?: boolean) =>
    callbacks.get(job.job_id)!.onStdoutLine(line, truncated);
  const emit = (job: JobBrief, event: unknown) => emitLine(job, JSON.stringify(event));
  const finish = (job: JobBrief, exit: DriverExitResult = { exitCode: 0, signal: null }) => {
    callbacks.get(job.job_id)!.onExit(exit);
    return manager.wait(job.job_id, 5);
  };
  return { dir, cwd, config, store, bindings, registry, manager, requests, send, emit, emitLine, finish };
}

test("legacy turn numbering migrates once, includes reviews, and recovers an orphan high water", async (t) => {
  const f = managerFixture(t);
  const now = new Date().toISOString();
  const meta: JobMeta = {
    job_id: "legacy-turn", worker: "codex", kind: "send", cwd: f.cwd, status: "completed",
    permission_mode: "inherit", read_only: false, turn_number: 7, conversation_id: "pair", session_id: "paired",
    created_at: now, updated_at: now,
  };
  f.store.createRun(meta, "legacy");
  f.bindings.set({
    conversation_id: "pair", worker: "codex", session_id: "paired", cwd: f.cwd,
    turn_count: 1, last_job_id: meta.job_id, created_at: now, updated_at: now,
  });
  const queryRuns = f.store.queryRuns.bind(f.store);
  let sessionScans = 0;
  t.mock.method(f.store, "queryRuns", (query: Parameters<typeof queryRuns>[0]) => {
    if (query?.sessionId === "paired" && query.limit === Infinity) sessionScans++;
    return queryRuns(query);
  });
  const migrated = await f.send();
  assert.equal(migrated.turn_number, 8);
  assert.equal(f.bindings.get("pair")?.turn_high_water, 8);
  await f.finish(migrated);
  const review = await f.manager.review({ cwd: f.cwd, conversationId: "pair", waitSeconds: 0 });
  assert.equal(review.turn_number, 9);
  await f.finish(review);
  assert.equal(f.bindings.get("pair")?.turn_high_water, 9);
  assert.equal(f.bindings.get("pair")?.turn_count, 2);
  const resumed = await f.send();
  assert.equal(resumed.turn_number, 10);
  await f.finish(resumed);
  assert.equal(sessionScans, 1);

  f.store.createRun({ ...meta, job_id: "unreserved-orphan", status: "running", turn_number: 20 }, "orphan");
  const peer = new JobManager(f.config, f.store, f.bindings, f.registry);
  t.after(() => peer.shutdown(100));
  assert.equal((peer.status("unreserved-orphan") as JobBrief).status, "failed");
  assert.equal(f.bindings.get("pair")?.turn_high_water, 20);
  const after = await f.send();
  assert.equal(after.turn_number, 21);
  await f.finish(after);
  assert.equal(sessionScans, 2);
});

test("an external wait ignores unrelated writes and wakes on the target terminal metadata", async (t) => {
  const f = managerFixture(t);
  const now = new Date().toISOString();
  const meta: JobMeta = {
    job_id: "watched", worker: "codex", kind: "send", cwd: f.cwd, status: "running",
    permission_mode: "inherit", read_only: false, turn_number: 1, created_at: now, updated_at: now,
    owner_pid: process.pid,
  };
  f.store.createRun(meta, "watched");
  f.store.createRun({ ...meta, job_id: "unrelated", cwd: f.dir }, "unrelated");
  const peer = new JobManager(f.config, f.store, f.bindings, f.registry);
  t.after(() => peer.shutdown(100));
  const reads = new Map<string, number>();
  const getMeta = f.store.getMeta.bind(f.store);
  t.mock.method(f.store, "getMeta", (id: string) => {
    reads.set(id, (reads.get(id) ?? 0) + 1);
    return getMeta(id);
  });
  const result = peer.wait("watched", 4);
  const initial = reads.get("watched");
  for (let i = 0; i < 4; i++) f.store.appendEventLine("watched", "unrelated output");
  f.store.writeMeta({ ...meta, job_id: "unrelated", cwd: f.dir });
  await delay(220);
  assert.equal(reads.get("watched"), initial);
  assert.equal(reads.get("unrelated"), undefined);
  f.store.writeMeta({ ...meta, status: "completed", duration_ms: 100 });
  assert.equal((await withTimeout(result, 1000, "target watcher")).status, "completed");
  assert.equal(reads.get("unrelated"), undefined);
});

test("buildAugmentedEnv prioritizes and deduplicates managed PATH entries on macOS and Linux", () => {
  for (const { platform, homeDir, managed, inputs } of [
    {
      platform: "darwin",
      homeDir: "/Users/dev",
      managed: ["/opt/homebrew/bin", "/usr/local/bin", "/Users/dev/.npm-global/bin", "/Users/dev/.local/bin"],
      inputs: [
        ["/usr/bin:/bin", "/usr/bin", "/bin"],
        ["/usr/bin:/bin:/usr/local/bin", "/usr/bin", "/bin"],
        ["/usr/local/bin:/opt/homebrew/bin:/usr/bin", "/usr/bin"],
      ],
    },
    {
      platform: "linux",
      homeDir: "/home/dev",
      managed: ["/usr/local/bin", "/home/dev/.npm-global/bin", "/home/dev/.local/bin"],
      inputs: [
        ["/usr/bin", "/usr/bin"],
        ["/home/dev/.local/bin:/usr/bin:/usr/local/bin", "/usr/bin"],
      ],
    },
  ] as const) {
    for (const [input, ...remaining] of inputs) {
      const expected = [...managed, ...remaining].join(path.delimiter);
      const augmented = buildAugmentedEnv({ PATH: input }, homeDir, platform);
      assert.equal(augmented.PATH, expected, input);
      assert.equal(buildAugmentedEnv(augmented, homeDir, platform).PATH, expected, input);
      const repeated = [input, ...managed, ...managed].join(path.delimiter);
      assert.equal(buildAugmentedEnv({ PATH: repeated }, homeDir, platform).PATH, expected, repeated);
    }
  }

  assert.match(DEFAULT_EXECUTOR_CHARTER, /Never run git commit, git push, destructive git history rewrites/);
  assert.match(DEFAULT_EXECUTOR_CHARTER, /without custom perl\/python timeout wrappers/);
});

test("macOS process identity detects PID reuse, handles nonexistent PIDs, and reclaims stale locks", {
  skip: process.platform !== "darwin",
  timeout: 8000,
}, async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v21-lock-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(readProcessIdentity(2147483647), undefined);

  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(async () => {
    try { child.kill("SIGKILL"); } catch {}
    await exited;
  });
  const pid = child.pid!;
  const identity = readProcessIdentity(pid);
  assert.ok(
    identity && /^\d+:(?:s)?\d+$/.test(identity),
    `unexpected identity: ${identity}`,
  );
  assert.equal(readProcessIdentity(pid), identity);
  assert.equal(isProcessAlive(pid, identity), true);
  assert.equal(isProcessGroupAlive(pid, identity), true);

  const [boot, rawStart] = identity.split(":");
  const isNativeUsec = !rawStart.startsWith("s");
  let staleIdentity: string;
  if (isNativeUsec) {
    const startUsec = Number(rawStart);
    assert.ok(startUsec >= 1e12);
    const startSec = Math.floor(startUsec / 1e6);
    const sameSecStale = startUsec % 1e6 === 0 ? startUsec + 1 : startUsec - 1;
    assert.equal(Math.floor(sameSecStale / 1e6), startSec);
    assert.equal(Math.abs(sameSecStale - startUsec), 1);
    staleIdentity = `${boot}:${sameSecStale}`;
    for (const compatible of [`${boot}:${startSec}`, `${boot}:s${startSec}`, `${boot}:u${startUsec}`]) {
      assert.equal(isProcessAlive(pid, compatible), true);
      assert.equal(isProcessGroupAlive(pid, compatible), true);
    }
  } else {
    const startSec = Number(rawStart.slice(1));
    staleIdentity = `${boot}:s${startSec - 10}`;
  }
  for (const stale of [staleIdentity, `0:${rawStart}`]) {
    assert.equal(isProcessAlive(pid, stale), false);
    assert.equal(isProcessGroupAlive(pid, stale), false);
  }

  const lockFile = path.join(dir, "slot.lock");
  fs.writeFileSync(lockFile, JSON.stringify({
    pid,
    pid_identity: staleIdentity,
    worker_pid: pid,
    worker_identity: staleIdentity,
    token: "stale",
  }));
  const lock = acquireFileLock(lockFile, 0);
  assert.notEqual(lock.token, "stale");
  lock.release();
});

function formatUtcLstart(sec: number): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, " ")} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

test("darwin process identity evaluation handles ps fallback bounds and subsecond ambiguity", () => {
  const expectedSec = 1_797_094_054;
  const expectedUsec = expectedSec * 1_000_000 + 286_130;
  const usecExpected = { value: expectedUsec, unit: "usec" as const };
  const secExpected = { value: expectedSec, unit: "sec" as const };

  assert.equal(darwinProcessIdentityStatus({ exists: true, state: "R", startUsec: expectedUsec }, usecExpected), "match");
  assert.equal(darwinProcessMatchesIdentity({ exists: true, state: "R", startUsec: expectedUsec }, usecExpected, false, { strictIdentity: true }), true);
  assert.equal(darwinProcessIdentityStatus({ exists: true, state: "R", startSec: expectedSec }, usecExpected), "uncertain");
  assert.equal(darwinProcessMatchesIdentity({ exists: true, state: "R", startSec: expectedSec }, usecExpected), true);
  assert.equal(darwinProcessMatchesIdentity({ exists: true, state: "R", startSec: expectedSec }, usecExpected, false, { strictIdentity: true }), false);
  assert.equal(darwinProcessIdentityStatus({ exists: true, state: "R", startSec: expectedSec + 3600 }, usecExpected), "mismatch");
  assert.equal(darwinProcessMatchesIdentity({ exists: true, state: "R", startSec: expectedSec + 3600 }, usecExpected), false);
  assert.equal(darwinProcessIdentityStatus({ exists: true, state: "R", startSec: expectedSec }, secExpected), "uncertain");
  assert.equal(darwinProcessMatchesIdentity({ exists: true, state: "R", startSec: expectedSec }, secExpected), true);
  assert.equal(darwinProcessMatchesIdentity({ exists: true, state: "R", startSec: expectedSec }, secExpected, false, { strictIdentity: true }), false);
  assert.equal(darwinProcessIdentityStatus({ exists: true, state: "R", startUsec: expectedUsec + 500_000 }, secExpected), "uncertain");
  assert.equal(darwinProcessMatchesIdentity({ exists: true, state: "R", startUsec: expectedUsec + 500_000 }, secExpected), true);
  assert.equal(darwinProcessMatchesIdentity({ exists: true, state: "R", startUsec: expectedUsec + 500_000 }, secExpected, false, { strictIdentity: true }), false);
  assert.equal(darwinProcessIdentityStatus({ exists: true, state: "R", startSec: expectedSec + 3600 }, secExpected), "mismatch");
  assert.equal(darwinProcessMatchesIdentity({ exists: true, state: "R", startSec: expectedSec + 3600 }, secExpected), false);

  const laterLeader = { exists: true, state: "R", startSec: expectedSec + 3600 };
  const laterMembers = [{ state: "R", startSec: expectedSec + 3600 }];
  assert.equal(darwinGroupIdentityStatus(laterLeader, laterMembers, usecExpected), "mismatch");
  assert.equal(darwinGroupMatchesIdentity(laterLeader, laterMembers, usecExpected), false);
  assert.equal(darwinGroupIdentityStatus(laterLeader, laterMembers, secExpected), "mismatch");
  assert.equal(darwinGroupMatchesIdentity(laterLeader, laterMembers, secExpected), false);

  const sameSecLeader = { exists: true, state: "R", startUsec: expectedUsec + 500_000 };
  const sameSecMembers = [{ state: "R", startUsec: expectedUsec + 500_000 }];
  assert.equal(darwinGroupIdentityStatus(sameSecLeader, sameSecMembers, secExpected), "uncertain");
  assert.equal(darwinGroupMatchesIdentity(sameSecLeader, sameSecMembers, secExpected), true);
  assert.equal(darwinGroupMatchesIdentity(sameSecLeader, sameSecMembers, secExpected, { strictIdentity: true }), false);

  assert.equal(
    darwinGroupIdentityStatus({ exists: true, state: "R", startSec: expectedSec }, [{ state: "R", startSec: expectedSec }], usecExpected),
    "uncertain",
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: true, state: "R", startSec: expectedSec }, [{ state: "R", startSec: expectedSec }], usecExpected),
    true,
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: true, state: "R", startSec: expectedSec }, [{ state: "R", startSec: expectedSec }], usecExpected, { strictIdentity: true }),
    false,
  );
  assert.equal(
    darwinGroupIdentityStatus({ exists: false }, [{ state: "R", startSec: expectedSec }], usecExpected),
    "uncertain",
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: false }, [{ state: "R", startSec: expectedSec }], usecExpected),
    true,
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: false }, [{ state: "R", startSec: expectedSec }], usecExpected, { strictIdentity: true }),
    false,
  );

  assert.equal(
    darwinGroupIdentityStatus({ exists: false }, [{ state: "R", startSec: expectedSec + 2 }], usecExpected),
    "uncertain",
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: false }, [{ state: "R", startSec: expectedSec + 2 }], usecExpected),
    true,
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: false }, [{ state: "R", startSec: expectedSec + 2 }], usecExpected, { strictIdentity: true }),
    false,
  );
  assert.equal(
    darwinGroupIdentityStatus({ exists: false }, [{ state: "R", startUsec: expectedUsec + 500 }], usecExpected),
    "uncertain",
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: false }, [{ state: "R", startUsec: expectedUsec + 500 }], usecExpected),
    true,
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: false }, [{ state: "R", startUsec: expectedUsec + 500 }], usecExpected, { strictIdentity: true }),
    false,
  );
  assert.equal(
    darwinGroupIdentityStatus({ exists: false }, [{ state: "R", startSec: expectedSec }], secExpected),
    "uncertain",
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: false }, [{ state: "R", startSec: expectedSec }], secExpected),
    true,
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: false }, [{ state: "R", startSec: expectedSec }], secExpected, { strictIdentity: true }),
    false,
  );
  assert.equal(
    darwinGroupIdentityStatus({ exists: false }, [{ state: "R", startSec: expectedSec + 2 }], secExpected),
    "uncertain",
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: false }, [{ state: "R", startSec: expectedSec + 2 }], secExpected),
    true,
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: false }, [{ state: "R", startSec: expectedSec + 2 }], secExpected, { strictIdentity: true }),
    false,
  );
  assert.equal(
    darwinGroupIdentityStatus({ exists: true, state: "Z", startUsec: expectedUsec }, [{ state: "R", startUsec: expectedUsec + 500 }], usecExpected),
    "match",
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: true, state: "Z", startUsec: expectedUsec }, [{ state: "R", startUsec: expectedUsec + 500 }], usecExpected, { strictIdentity: true }),
    true,
  );
  assert.equal(
    darwinGroupIdentityStatus({ exists: true, state: "Z", startUsec: expectedUsec }, [{ state: "R", startSec: expectedSec + 2 }], usecExpected),
    "match",
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: true, state: "Z", startUsec: expectedUsec }, [{ state: "R", startSec: expectedSec + 2 }], usecExpected, { strictIdentity: true }),
    true,
  );
  assert.equal(
    darwinGroupIdentityStatus({ exists: true, state: "R", startUsec: expectedUsec + 2_000_000 }, [{ state: "R", startUsec: expectedUsec + 500 }], usecExpected),
    "uncertain",
  );
  assert.equal(
    darwinGroupMatchesIdentity({ exists: true, state: "R", startUsec: expectedUsec + 2_000_000 }, [{ state: "R", startUsec: expectedUsec + 500 }], usecExpected, { strictIdentity: true }),
    false,
  );
});

test("darwin public process identity API preserves live locks on ps fallback while blocking uncertain signals", async (t) => {
  if (process.platform !== "darwin") return;
  const f = managerFixture(t);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const closed = once(child, "close");
  t.after(() => {
    setDarwinBackendForTests(undefined);
    try { child.kill("SIGKILL"); } catch {}
  });
  const childPid = child.pid!;
  const expectedSec = 1_797_094_054;
  const expectedUsec = expectedSec * 1_000_000 + 286_130;
  const lockPath = path.join(f.dir, "native-live.lock");

  try {
    const nativeCalls: string[] = [];
    let nativePsCalls = 0;
    let nativeLeaderPresent = true;
    let bootAvailable = true;
    setDarwinBackendForTests({
      readBootId: () => (bootAvailable ? "1700000001" : null),
      queryNative: (kind, id) => {
        if (id !== childPid) return undefined;
        nativeCalls.push(kind);
        if (kind === "process") {
          return nativeLeaderPresent
            ? { exists: true, state: "R", startUsec: expectedUsec }
            : { exists: false };
        }
        return [{ state: "R", startUsec: expectedUsec + 500 }];
      },
      runPs: () => {
        nativePsCalls++;
        return undefined;
      },
    });

    const nativeId = readProcessIdentity(childPid);
    assert.equal(nativeId, `1700000001:${expectedUsec}`);
    assert.equal(isProcessAlive(childPid, nativeId), true);
    assert.equal(isProcessAlive(childPid, nativeId, { strictIdentity: true }), true);
    assert.equal(isProcessGroupAlive(childPid, nativeId, { strictIdentity: true }), true);

    // Absent native leader preserves non-strict group lock without calling ps, while strict refuses unanchored groups.
    // A zombie leader with matching microsecond identity anchors the group and permits strict signaling.
    nativeLeaderPresent = false;
    assert.equal(isProcessGroupAlive(childPid, nativeId), true);
    assert.equal(isProcessGroupAlive(childPid, nativeId, { strictIdentity: true }), false);
    assert.ok(nativeCalls.includes("group"));
    assert.equal(nativePsCalls, 0);
    setDarwinBackendForTests({
      readBootId: () => "1700000001",
      queryNative: (kind, id) => {
        if (id !== childPid) return undefined;
        return kind === "process"
          ? { exists: true, state: "Z", startUsec: expectedUsec }
          : [{ state: "R", startUsec: expectedUsec + 500 }];
      },
    });
    assert.equal(isProcessGroupAlive(childPid, nativeId, { strictIdentity: true }), true);
    setDarwinBackendForTests({
      readBootId: () => (bootAvailable ? "1700000001" : null),
      queryNative: (kind, id) => {
        if (id !== childPid) return undefined;
        nativeCalls.push(kind);
        if (kind === "process") {
          return nativeLeaderPresent
            ? { exists: true, state: "R", startUsec: expectedUsec }
            : { exists: false };
        }
        return [{ state: "R", startUsec: expectedUsec + 500 }];
      },
      runPs: () => {
        nativePsCalls++;
        return undefined;
      },
    });
    nativeLeaderPresent = true;

    fs.writeFileSync(lockPath, JSON.stringify({
      pid: childPid,
      pid_identity: nativeId,
      worker_pid: childPid,
      worker_identity: nativeId,
      token: "native-owner",
    }));

    // Missing Darwin boot ID preserves live lock, but strict signaling must refuse.
    bootAvailable = false;
    assert.equal(isProcessAlive(childPid, nativeId), true);
    assert.equal(isProcessGroupAlive(childPid, nativeId), true);
    assert.equal(isProcessAlive(childPid, nativeId, { strictIdentity: true }), false);
    assert.equal(isProcessGroupAlive(childPid, nativeId, { strictIdentity: true }), false);
    assert.throws(() => acquireFileLock(lockPath, 0), /Resource is busy/);
    bootAvailable = true;

    // Missing expectedIdentity keeps non-strict lock protection but refuses strict signaling.
    assert.equal(isProcessAlive(childPid, undefined), true);
    assert.equal(isProcessGroupAlive(childPid, undefined), true);
    assert.equal(isProcessAlive(childPid, undefined, { strictIdentity: true }), false);
    assert.equal(isProcessGroupAlive(childPid, undefined, { strictIdentity: true }), false);

    // Second-resolution identity preserves non-strict lock but blocks strict signaling even against native same-second probe.
    const secId = `1700000001:s${expectedSec}`;
    setDarwinBackendForTests({
      readBootId: () => "1700000001",
      queryNative: (kind, id) => {
        if (id !== childPid) return undefined;
        return kind === "process"
          ? { exists: true, state: "R", startUsec: expectedUsec + 500_000 }
          : [{ state: "R", startUsec: expectedUsec + 500_000 }];
      },
    });
    assert.equal(isProcessAlive(childPid, secId), true);
    assert.equal(isProcessGroupAlive(childPid, secId), true);
    assert.equal(isProcessAlive(childPid, secId, { strictIdentity: true }), false);
    assert.equal(isProcessGroupAlive(childPid, secId, { strictIdentity: true }), false);

    // Degrade from native probe returning undefined to /bin/ps in the same integer second (real lstart parsing).
    let psSec = expectedSec;
    let psExitOne = false;
    const nativeFallbackCalls: string[] = [];
    setDarwinBackendForTests({
      readBootId: () => "1700000001",
      queryNative: (kind) => {
        nativeFallbackCalls.push(kind);
        return undefined;
      },
      runPs: (args) => {
        if (psExitOne) throw Object.assign(new Error("ps exited 1"), { status: 1 });
        const lstart = formatUtcLstart(psSec);
        if (args.includes("-p")) return `S  ${lstart}\n`;
        return `${childPid} S ${lstart}\n`;
      },
    });

    assert.equal(isProcessAlive(childPid, nativeId), true);
    assert.equal(isProcessAlive(childPid, nativeId, { strictIdentity: true }), false);
    assert.equal(isProcessGroupAlive(childPid, nativeId), true);
    assert.equal(isProcessGroupAlive(childPid, nativeId, { strictIdentity: true }), false);
    assert.ok(nativeFallbackCalls.includes("process"));
    assert.ok(nativeFallbackCalls.includes("group"));
    assert.throws(() => acquireFileLock(lockPath, 0), /Resource is busy/);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, "native-owner");

    // ps status=1 while kill(pid, 0) proves PID is live must remain uncertain and keep the live lock.
    psExitOne = true;
    assert.equal(isProcessAlive(childPid, nativeId), true);
    assert.equal(isProcessAlive(childPid, nativeId, { strictIdentity: true }), false);
    assert.throws(() => acquireFileLock(lockPath, 0), /Resource is busy/);
    psExitOne = false;

    const job = await f.manager.send({ cwd: f.cwd, conversationId: "uncertain-cancel", message: "hold", waitSeconds: 0 });
    f.store.createRun({
      ...f.store.getMeta(job.job_id)!,
      job_id: "uncertain-orphan",
      status: "running",
      owner_pid: childPid,
      owner_identity: nativeId,
      runner_pid: undefined,
      runner_identity: undefined,
      pid: childPid,
      pgid: childPid,
      pid_identity: nativeId,
    }, "work");
    await assert.rejects(() => f.manager.cancel("uncertain-orphan"), /still alive/);
    assert.equal(isProcessAlive(childPid, nativeId), true);

    f.store.createRun({
      ...f.store.getMeta(job.job_id)!,
      job_id: "missing-id-orphan",
      status: "running",
      owner_pid: childPid,
      owner_identity: undefined,
      runner_pid: undefined,
      runner_identity: undefined,
      pid: childPid,
      pgid: childPid,
      pid_identity: undefined,
    }, "work");
    await assert.rejects(() => f.manager.cancel("missing-id-orphan"), /still alive/);
    assert.equal(isProcessAlive(childPid, undefined), true);

    // Replacement leader 1 hour later via /bin/ps: stale lock is reclaimed cleanly.
    psSec = expectedSec + 3600;
    assert.equal(isProcessAlive(childPid, nativeId), false);
    assert.equal(isProcessGroupAlive(childPid, nativeId), false);
    const reclaimed = acquireFileLock(lockPath, 0);
    assert.notEqual(reclaimed.token, "native-owner");
    reclaimed.release();
    await f.finish(job);

    // Exact native match denied with EPERM by process.kill(0) must surface EPERM diagnostic rather than fallback notice.
    setDarwinBackendForTests({
      readBootId: () => "1700000001",
      queryNative: (kind, id) => {
        if (id === process.pid) {
          return kind === "process"
            ? { exists: true, pgid: process.pid, state: "R", startUsec: expectedUsec }
            : [];
        }
        if (id !== childPid) return undefined;
        return kind === "process"
          ? { exists: true, pgid: childPid, state: "R", startUsec: expectedUsec }
          : [{ pid: childPid, pgid: childPid, state: "R", startUsec: expectedUsec }];
      },
    });
    const origKill = process.kill;
    const killMock = t.mock.method(process, "kill", ((target: number, sig?: string | number) => {
      if ((sig === 0 || sig === undefined) && (target === childPid || target === -childPid)) {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }
      return origKill.call(process, target, sig as never);
    }) as typeof process.kill);
    try {
      assert.equal(isProcessAlive(childPid, nativeId), true);
      assert.equal(isProcessAlive(childPid, nativeId, { strictIdentity: true }), false);
      const pidEpermNotice = darwinStrictIdentityNotice(nativeId, `worker pid ${childPid}`, { pid: childPid }) ?? "";
      assert.match(pidEpermNotice, /EPERM/i);
      assert.doesNotMatch(pidEpermNotice, /second-resolution/i);
      assert.equal(isProcessGroupAlive(childPid, nativeId), true);
      assert.equal(isProcessGroupAlive(childPid, nativeId, { strictIdentity: true }), false);
      const pgidEpermNotice = darwinStrictIdentityNotice(nativeId, `worker pgid ${childPid}`, { pgid: childPid }) ?? "";
      assert.match(pgidEpermNotice, /EPERM/i);
      assert.doesNotMatch(pgidEpermNotice, /second-resolution/i);
    } finally {
      killMock.mock.restore();
    }
  } finally {
    setDarwinBackendForTests(undefined);
  }
  child.kill("SIGKILL");
  await withTimeout(closed, 4000, "darwin-public-api-close");
});

test("linux group liveness rejects unreadable procfs and missing boot id in strict mode while preserving locks", () => {
  const eacces = () => Object.assign(new Error("EACCES"), { code: "EACCES" });
  const statFields = (pgid: number, state: string, start: string): string[] => {
    const fields = new Array(20).fill("0");
    fields[0] = state;
    fields[2] = String(pgid);
    fields[19] = start;
    return fields;
  };

  // Unreadable leader stat and /proc directory: preserve non-strict lock, refuse strict signal.
  const unreadableOps = {
    readBootId: () => "boot-1",
    readStat: () => { throw eacces(); },
    listProcPids: () => { throw eacces(); },
    leaderAlive: (_pgid: number, _id?: string, opts?: { strictIdentity?: boolean }) => !opts?.strictIdentity,
    permissionDenied: false,
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, unreadableOps), true);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, unreadableOps), false);

  // Also ensure listProcPids catch branch rejects strictIdentity even if leaderAlive returned false.
  const fallbackOps = {
    ...unreadableOps,
    leaderAlive: () => false,
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, fallbackOps), true);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, fallbackOps), false);

  // Missing boot ID: preserve non-strict lock, refuse strict signal.
  const noBootOps = {
    readBootId: () => null,
    readStat: (pid: number | string) => {
      if (Number(pid) === 56) return statFields(55, "S", "105");
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    listProcPids: () => ["56"],
    leaderAlive: () => false,
    permissionDenied: false,
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, noBootOps), true);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, noBootOps), false);

  // Confirmed boot ID and matching live member without leader preserve non-strict lock but refuse strict signal.
  // Zombie leader matching expectedIdentity anchors the group and satisfies strict check.
  const validOps = {
    ...noBootOps,
    readBootId: () => "boot-1",
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, validOps), true);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, validOps), false);
  assert.equal(evaluateLinuxProcessGroup(55, undefined, undefined, { ...validOps, leaderAlive: () => true }), true);
  assert.equal(evaluateLinuxProcessGroup(55, undefined, { strictIdentity: true }, validOps), false);
  const zombieAnchoredOps = {
    ...validOps,
    readStat: (pid: number | string) => {
      if (Number(pid) === 55) return statFields(55, "Z", "100");
      return statFields(55, "S", "105");
    },
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, zombieAnchoredOps), true);

  // TOCTOU: zombie leader disappears or PGID is reused between initial check and post-scan revalidation.
  let recheckReads = 0;
  const zombieReapedMidScanOps = {
    ...validOps,
    readStat: (pid: number | string) => {
      if (Number(pid) === 55) {
        return ++recheckReads === 1 ? statFields(55, "Z", "100") : statFields(55, "S", "200");
      }
      return statFields(55, "S", "105");
    },
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, zombieReapedMidScanOps), false);
  assert.equal(recheckReads, 2);

  // knownMembers continuity: absent leader with a verified live pre-captured member passes strict check,
  // while an exited or reused member fails strict check.
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", {
    strictIdentity: true,
    knownMembers: [{ pid: 56, identity: "boot-1:105" }],
  }, validOps), true);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", {
    strictIdentity: true,
    knownMembers: [{ pid: 56, identity: "boot-1:104" }],
  }, validOps), false);

  // hidepid=2 (both EPERM and signal-zero success): preserve non-strict lock when procfs hides the group,
  // refuse strict signaling, and allow reclaiming zombie-only groups.
  const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  const hidepidOps = {
    readBootId: () => "boot-1",
    readStat: () => { throw enoent(); },
    listProcPids: () => [],
    leaderAlive: () => false,
    permissionDenied: true,
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, hidepidOps), true);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, hidepidOps), false);
  const hidepidSignalZeroOps = {
    ...hidepidOps,
    permissionDenied: false,
    groupSignalExists: () => true,
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, hidepidSignalZeroOps), true);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, hidepidSignalZeroOps), false);
  const zombieOnlyWithSignalOps = {
    readBootId: () => "boot-1",
    readStat: (pid: number | string) => Number(pid) === 56 ? statFields(55, "Z", "105") : (() => { throw enoent(); })(),
    listProcPids: () => ["56"],
    leaderAlive: () => false,
    permissionDenied: false,
    groupSignalExists: () => true,
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, zombieOnlyWithSignalOps), false);
  const restrictedMixedZombieOps = {
    ...zombieOnlyWithSignalOps,
    procVisibilityRestricted: true,
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, restrictedMixedZombieOps), true);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, restrictedMixedZombieOps), false);
  // Unrestricted procfs with EPERM and only readable zombies is not treated as restricted/live.
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, {
    ...zombieOnlyWithSignalOps,
    procVisibilityRestricted: false,
    permissionDenied: true,
    groupSignalExists: undefined,
  }), false);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, {
    ...zombieOnlyWithSignalOps,
    procVisibilityRestricted: false,
    permissionDenied: true,
    groupSignalExists: undefined,
  }), false);
  // Explicitly restricted procfs (hidepid) with EPERM and a visible zombie preserves the lock.
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, {
    ...zombieOnlyWithSignalOps,
    procVisibilityRestricted: true,
    permissionDenied: true,
    groupSignalExists: undefined,
  }), true);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, {
    ...zombieOnlyWithSignalOps,
    procVisibilityRestricted: true,
    permissionDenied: true,
    groupSignalExists: undefined,
  }), false);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, {
    ...hidepidOps,
    procVisibilityRestricted: true,
    readStat: () => statFields(55, "S", "200"),
  }), false);

  // Unreadable leader stat (EACCES) with a readable newer member: preserve non-strict lock, refuse strict signal.
  const unreadableLeaderOps = {
    readBootId: () => "boot-1",
    readStat: (pid: number | string) => {
      if (Number(pid) === 55) throw eacces();
      return statFields(55, "S", "105");
    },
    listProcPids: () => ["56"],
    leaderAlive: () => false,
    permissionDenied: false,
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, unreadableLeaderOps), true);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, unreadableLeaderOps), false);

  // Confirmed dead leader (ENOENT) with unreadable /proc member stat (EACCES): preserve non-strict lock, refuse strict signal.
  const unreadableMemberOps = {
    readBootId: () => "boot-1",
    readStat: (pid: number | string) => {
      if (Number(pid) === 55) throw enoent();
      throw eacces();
    },
    listProcPids: () => ["56"],
    leaderAlive: () => false,
    permissionDenied: false,
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, unreadableMemberOps), true);
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", { strictIdentity: true }, unreadableMemberOps), false);

  // Confirmed dead leader and member (ENOENT) can reclaim stale lock even in non-strict mode.
  const exitedMemberOps = {
    ...unreadableMemberOps,
    readStat: () => { throw enoent(); },
  };
  assert.equal(evaluateLinuxProcessGroup(55, "boot-1:100", undefined, exitedMemberOps), false);
});

test("verify_commands tracking flags missing, failed, or bypassed checks and passes on clean or && chained runs", async (t) => {
  const f = managerFixture(t);

  // 1. All verifyCommands pass cleanly (including started -> completed with command omitted on completed).
  const clean = await f.send({ conversationId: "v-clean", verifyCommands: ["npm run build", "npm test"] });
  f.emit(clean, { type: "thread.started", thread_id: "s-clean" });
  f.emit(clean, { type: "item.started", item: { type: "command_execution", id: "c1", command: "npm run build" } });
  f.emit(clean, { type: "item.completed", item: { type: "command_execution", id: "c1", exit_code: 0 } });
  f.emit(clean, { type: "item.completed", item: { type: "command_execution", id: "c2", command: "npm test", exit_code: 0 } });
  f.emit(clean, { type: "turn.completed" });
  const cleanDone = await f.finish(clean);
  assert.equal(cleanDone.status, "completed");
  assert.equal(cleanDone.warnings, undefined);

  // 2. Missing one verify command triggers warning while preserving status="completed" and persisted hint.
  const missing = await f.send({ conversationId: "v-missing", verifyCommands: ["npm run build", "npm test"] });
  f.emit(missing, { type: "thread.started", thread_id: "s-missing" });
  f.emit(missing, { type: "item.completed", item: { type: "command_execution", id: "m1", command: "npm run build", exit_code: 0 } });
  f.emit(missing, { type: "turn.completed" });
  const missingDone = await f.finish(missing);
  assert.equal(missingDone.status, "completed");
  assert.ok(missingDone.warnings?.includes("verify_commands_unverified"));
  assert.match(missingDone.hint ?? "", /missing: npm test/);
  fs.rmSync(f.store.artifactPath(missing.job_id, "summary.json"), { force: true });
  const reloadedMissing = f.manager.status(missing.job_id) as JobBrief;
  assert.match(reloadedMissing.hint ?? "", /verify_commands were not observed completing cleanly/);

  // 3. Failed then fixed within same turn (diagnose_and_fix) clears warning.
  const healed = await f.send({ conversationId: "v-healed", verifyCommands: ["npm test"] });
  f.emit(healed, { type: "thread.started", thread_id: "s-healed" });
  f.emit(healed, { type: "item.completed", item: { type: "command_execution", id: "h1", command: "npm test", exit_code: 1 } });
  f.emit(healed, { type: "item.completed", item: { type: "command_execution", id: "h2", command: "npm test", exit_code: 0 } });
  f.emit(healed, { type: "turn.completed" });
  const healedDone = await f.finish(healed);
  assert.equal(healedDone.status, "completed");
  assert.equal(healedDone.warnings, undefined);

  // 4. Bypassing exit code via `|| true`, `; true`, or newline compound scripts is flagged as unverified.
  for (const sneaky of ["npm test || true", "npm test; true", "npm test\ntrue", "npm test > out.log\ntrue"]) {
    const conv = `v-sneaky-${Buffer.from(sneaky).toString("hex")}`;
    const bypassed = await f.send({ conversationId: conv, verifyCommands: ["npm test"] });
    f.emit(bypassed, { type: "thread.started", thread_id: `s-${conv}` });
    f.emit(bypassed, { type: "item.completed", item: { type: "command_execution", id: "b1", command: sneaky, exit_code: 0 } });
    f.emit(bypassed, { type: "turn.completed" });
    const bypassedDone = await f.finish(bypassed);
    assert.equal(bypassedDone.status, "completed");
    assert.ok(bypassedDone.warnings?.includes("verify_commands_unverified"), `expected warning for ${JSON.stringify(sneaky)}`);
    assert.match(bypassedDone.hint ?? "", /unverified chaining/);
  }

  // 4b. Arbitrary arguments (e.g. `pytest --version`) cannot satisfy verification; I/O redirections remain valid.
  const argBypass = await f.send({ conversationId: "v-arg-bypass", verifyCommands: ["pytest"] });
  f.emit(argBypass, { type: "thread.started", thread_id: "s-arg-bypass" });
  f.emit(argBypass, { type: "item.completed", item: { type: "command_execution", id: "a1", command: "pytest --version", exit_code: 0 } });
  f.emit(argBypass, { type: "turn.completed" });
  const argBypassDone = await f.finish(argBypass);
  assert.equal(argBypassDone.status, "completed");
  assert.ok(argBypassDone.warnings?.includes("verify_commands_unverified"));
  assert.match(argBypassDone.hint ?? "", /missing: pytest/);

  const redirected = await f.send({ conversationId: "v-redirect", verifyCommands: ["pytest"] });
  f.emit(redirected, { type: "thread.started", thread_id: "s-redirect" });
  f.emit(redirected, { type: "item.completed", item: { type: "command_execution", id: "r1", command: "CI=1 pytest > out.log 2>&1", exit_code: 0 } });
  f.emit(redirected, { type: "turn.completed" });
  const redirectedDone = await f.finish(redirected);
  assert.equal(redirectedDone.status, "completed");
  assert.equal(redirectedDone.warnings, undefined);

  // 5. Pure && chaining satisfies all matched verifyCommands when exit_code === 0.
  const chained = await f.send({ conversationId: "v-chained", verifyCommands: ["npm run build", "npm test"] });
  f.emit(chained, { type: "thread.started", thread_id: "s-chained" });
  f.emit(chained, { type: "item.completed", item: { type: "command_execution", id: "ch1", command: "npm run build && npm test", exit_code: 0 } });
  f.emit(chained, { type: "turn.completed" });
  const chainedDone = await f.finish(chained);
  assert.equal(chainedDone.status, "completed");
  assert.equal(chainedDone.warnings, undefined);
});

test("verify_commands checks shell execution flags and redirection boundaries", async (t) => {
  const f = managerFixture(t);
  const cases = [
    ["bash -nc 'npm test'", false],
    ["bash -c 'npm test'", true],
    ["bash -lc 'npm test'", true],
    ["zsh -lc 'npm test'", true],
    ["bash -euc 'npm test'", true],
    ["npm test2>log", false],
    ["npm test2>&1", false],
    ["npm test>log", true],
    ["npm test 2>log", true],
    ["npm test 2>&1", true],
    ["npm test < /dev/null", true],
    ["npm test 0< /dev/null", true],
    ["npm test </dev/null", true],
    ["npm test >(true)", false],
    ["npm test <(true)", false],
    ["npm test 0<(true)", false],
    ["npm test &>/dev/null --version", false],
    ["npm test &>>/dev/null", true],
    ["npm test # ignored && exit 1", true],
    ["npm test # ignored\ntrue", false],
    ["npm \t test", true],
    ["bash -c 'exit 0 && npm test'", false],
    ["return 0 && npm test", false],
    ["exec npm test", true],
    ["command exec npm test", true],
    ["/tmp/exec npm test", false],
    ["/bin/command npm test", false],
    ["env exec npm test", false],
    ["timeout 5 exec npm test", false],
    ["exec exec npm test", false],
    ["command -p exec npm test", false],
    ["exec npm test && true", false],
    ["true && exec npm test", false],
    ["exec true && npm test", false],
    ["exec >/dev/null && npm test", false],
    ["command exec true && npm test", false],
    ["CI+=1 npm test", true],
    ["/usr/bin/env CI+=1 npm test", true],
    ["MODE=1 eval 'exit 0' && npm test", false],
    [". ./setup && npm test", false],
    ["source ./setup && npm test", false],
    ["(true) && npm test", false],
    ["{ true; } && npm test", false],
    ["if true; then :; fi && npm test", false],
    ["for x in a; do :; done && npm test", false],
    ["while false; do :; done && npm test", false],
    ["until true; do :; done && npm test", false],
    ["case x in x) :;; esac && npm test", false],
    ["! false && npm test", false],
    ["exit>/dev/null && npm test", false],
    [">/dev/null exit 0 && npm test", false],
    ["2>/dev/null FOO=1 exit 0 && npm test", false],
    ["2>&1 exit 0 && npm test", false],
    ["set -n && npm test", false],
    ["set -o noexec && npm test", false],
    ["builtin exit 0 && npm test", false],
    ["exit2>/dev/null && npm test", true],
    ["env -i --unset=FOO -- npm test", true],
    ["timeout --foreground --signal=TERM 5 npm test", true],
    ["gtimeout --foreground --signal=TERM 5 npm test", true],
    ["gtimeout 5 exec npm test", false],
    ["/usr/bin/perl -e 'alarm 120; exec @ARGV' npm test", true],
    ["perl -e 'alarm(60); exec(@ARGV);' -- npm test", true],
    ["/bin/zsh -lc \"/usr/bin/perl -e 'alarm 120; exec @ARGV' /bin/zsh -c 'npm test'\"", true],
    ["perl -e 'alarm 120; exec @ARGV' -e 'exit 0' npm test", false],
    ["perl -e 'alarm 120; exec @ARGV' exec npm test", false],
    ["perl -e 'alarm 120; system @ARGV' npm test", false],
    ['perl -e "alarm 120; $(exit 0); exec @ARGV" npm test', false],
    ["command -v npm test", false],
    ["ex\\\nit 0 && npm test", false],
    ["bash -c 'ex\\\nit 0 && npm test'", false],
    ["npm \\\ntest", true],
    ["bash -c 'npm \\\ntest'", true],
    ["bash -c 'echo '\\''npm \\\ntest'\\'' && false'", false],
    ['"$(printf exit)" 0 && npm test', false],
    ["`printf exit` 0 && npm test", false],
    ["e\\xit 0 && npm test", false],
    ["env $(printf exit) 0 && npm test", false],
  ] as const;
  for (const [index, [command, verified]] of cases.entries()) {
    const conversationId = "shell-verification-" + index;
    const job = await f.send({ conversationId, verifyCommands: ["npm test"] });
    f.emit(job, { type: "thread.started", thread_id: conversationId });
    f.emit(job, { type: "item.completed", item: { type: "command_execution", command, exit_code: 0 } });
    f.emit(job, { type: "turn.completed" });
    const done = await f.finish(job);
    assert.equal(done.status, "completed", command);
    assert.equal(done.warnings?.includes("verify_commands_unverified") ?? false, !verified, command);
  }
});

test("verify_commands preserves shell argument boundaries and matches redirected chains", async (t) => {
  const f = managerFixture(t);
  const cases: Array<{
    item: { command?: string; cmd?: string[] };
    verifyCommands: string[];
    verified: boolean;
  }> = [
    { item: { command: "npm test 2>&1 && npm run build" }, verifyCommands: ["npm test", "npm run build"], verified: true },
    { item: { command: 'verify --label "a  b"' }, verifyCommands: ['verify --label "a b"'], verified: false },
    { item: { command: 'verify --label "a && b # c"' }, verifyCommands: ['verify --label "a && b # c"'], verified: true },
    { item: { command: "echo 0</dev/null" }, verifyCommands: ["echo 0"], verified: false },
    { item: { command: "echo 2>/dev/null" }, verifyCommands: ["echo 2"], verified: false },
    { item: { command: "echo 2 >/dev/null" }, verifyCommands: ["echo 2"], verified: true },
    { item: { command: "echo x\\ 0</dev/null" }, verifyCommands: ["echo x\\ 0"], verified: true },
    { item: { command: "echo \\\\ 0</dev/null" }, verifyCommands: ["echo \\\\ 0"], verified: false },
    { item: { command: "$(printf exit) 0 && printf verified" }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "printf '%s' a\\\r\n" }, verifyCommands: ["printf '%s' a"], verified: false },
    { item: { command: "printf '%s' a\\\r\nnpm test" }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "verify --label a\\  b" }, verifyCommands: ["verify --label a\\ b"], verified: false },
    { item: { cmd: ["printf", "%s", "&&", "npm", "test"] }, verifyCommands: ["npm test"], verified: false },
    { item: { cmd: ["npm", "test"] }, verifyCommands: ["npm test"], verified: true },
    { item: { cmd: ["/bin/bash", "-lc", "npm test"] }, verifyCommands: ["npm test"], verified: true },
    { item: { cmd: ["bash", "-nc", "npm test"] }, verifyCommands: ["npm test"], verified: false },
    { item: { cmd: ["env", "bash", "-c", "npm test"] }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "npm test", cmd: ["npm", "test", "--version"] }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "npm test", cmd: ["npm", "test"] }, verifyCommands: ["npm test"], verified: true },
    { item: { command: "/bin/bash -lc 'npm test'", cmd: ["/bin/bash", "-lc", "npm test"] }, verifyCommands: ["npm test"], verified: true },
    { item: { command: "exit 0 && npm test", cmd: ["npm", "test"] }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "echo $(true && false && true)" }, verifyCommands: ["false"], verified: false },
    { item: { command: "echo $(false && printf should-not-run && true)" }, verifyCommands: ["printf should-not-run"], verified: false },
    { item: { command: 'echo "$(false && npm test && true)"' }, verifyCommands: ["npm test"], verified: false },
    { item: { command: 'echo "$(true && true)" && npm test' }, verifyCommands: ["npm test"], verified: true },
    { item: { command: "(false && npm test && true)" }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "{ false && npm test && true; }" }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "echo `false && npm test && true`" }, verifyCommands: ["npm test"], verified: false },
    { item: { command: 'echo "`false && npm test && true`"' }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "npm test && echo $(true" }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "exit>/dev/null && printf should-not-run" }, verifyCommands: ["printf should-not-run"], verified: false },
    { item: { command: ">/dev/null exit 0 && printf should-not-run" }, verifyCommands: ["printf should-not-run"], verified: false },
    { item: { command: "set -n && printf should-not-run" }, verifyCommands: ["printf should-not-run"], verified: false },
    { item: { command: "set -o noexec && printf should-not-run" }, verifyCommands: ["printf should-not-run"], verified: false },
    { item: { command: "builtin exit 0 && printf should-not-run" }, verifyCommands: ["printf should-not-run"], verified: false },
    { item: { command: "/usr/bin/env -Strue false" }, verifyCommands: ["false"], verified: false },
    { item: { command: "/usr/bin/env --split-string=true false" }, verifyCommands: ["false"], verified: false },
    { item: { command: "bash -c \"printf '%s' '$HOME'\"" }, verifyCommands: ["printf '%s' '$HOME'"], verified: false },
    { item: { command: "bash -c \"printf '%s' '\\$HOME'\"" }, verifyCommands: ["printf '%s' '$HOME'"], verified: true },
    { item: { command: "bash -c \"printf '%s' '`true`'\"" }, verifyCommands: ["printf '%s' '`true`'"], verified: false },
    { item: { command: "bash -c \"printf '%s' 'literal'\"" }, verifyCommands: ["printf '%s' 'literal'"], verified: true },
    { item: { cmd: ["/bin/bash", "-c", "printf '%s' '$HOME'"] }, verifyCommands: ["printf '%s' '$HOME'"], verified: true },
    { item: { cmd: ["verify", "a b"] }, verifyCommands: ["verify 'a b'", 'verify "a b"', "verify a\\ b"], verified: true },
    { item: { cmd: ["verify", "$HOME"] }, verifyCommands: ['verify "$HOME"'], verified: false },
    { item: { command: ": ${UNSET:-hello && printf verified && world}" }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: 'echo "${UNSET:-hello && printf verified}"' }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: ": ${UNSET:-${INNER:-a && printf verified}}" }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: ": ${VAR#(} && printf verified" }, verifyCommands: ["printf verified"], verified: true },
    { item: { command: ": ${UNSET:-foo # bar} && printf verified" }, verifyCommands: ["printf verified"], verified: true },
    { item: { command: "true &&\n printf verified" }, verifyCommands: ["printf verified"], verified: true },
    { item: { command: "true && # note\n\n printf verified" }, verifyCommands: ["printf verified"], verified: true },
    { item: { command: "true &&\nprintf verified\ntrue" }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "printf verified &&\n" }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: ": ${UNSET:-{a,b} && printf verified && true}" }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "/bin/zsh -fc ': ${UNSET:-{a,b} && printf verified && true}'" }, verifyCommands: ["printf verified"], verified: false },
    { item: { cmd: ["/bin/zsh", "-fc", ": ${UNSET:-{a,b} && printf verified && true}"] }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "bash -c ': ${UNSET:-{a,b} && printf verified'" }, verifyCommands: ["printf verified"], verified: true },
    { item: { cmd: ["/bin/bash", "-c", ": ${UNSET:-{a,b} && printf verified"] }, verifyCommands: ["printf verified"], verified: true },
    { item: { command: "/bin/zsh -fc ': ${UNSET:-{a,b} && printf verified'" }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "/bin/zsh -fc 'setopt NO_EXEC && printf verified'" }, verifyCommands: ["printf verified"], verified: false },
    { item: { cmd: ["/bin/zsh", "-fc", "setopt NO_EXEC && printf verified"] }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "/bin/zsh -fc 'unsetopt EXEC && printf verified'" }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "true &&\nprintf verified\n" }, verifyCommands: ["printf verified"], verified: true },
    { item: { command: "true &&\nprintf verified # ok\n" }, verifyCommands: ["printf verified"], verified: true },
    { item: { command: "true &&\nprintf verified\n# trailing\n" }, verifyCommands: ["printf verified"], verified: true },
    { item: { command: "true && printf verified\n" }, verifyCommands: ["true && printf verified"], verified: true },
    { item: { command: "true &&\nprintf verified\n" }, verifyCommands: ["true && printf verified"], verified: true },
    { item: { command: "true && printf verified # done\n" }, verifyCommands: ["true && printf verified"], verified: true },
    { item: { command: "true && printf verified &&\n" }, verifyCommands: ["true && printf verified"], verified: false },
    { item: { command: "true && printf verified\ntrue" }, verifyCommands: ["true && printf verified"], verified: false },
    { item: { command: "/bin/zsh -fc 'noglob setopt NO_EXEC && printf verified'" }, verifyCommands: ["printf verified"], verified: false },
    { item: { cmd: ["/bin/zsh", "-fc", "noglob setopt NO_EXEC && printf verified"] }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "/bin/zsh -fc 'nocorrect unsetopt EXEC && printf verified'" }, verifyCommands: ["printf verified"], verified: false },
    { item: { cmd: ["/bin/zsh", "-fc", "nocorrect unsetopt EXEC && printf verified"] }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "/bin/zsh -fc 'noglob - setopt NO_EXEC && printf verified'" }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "/bin/zsh -fc ': ${UNSET:-{a,b} && printf verified # }'" }, verifyCommands: ["bash -c ': ${UNSET:-{a,b} && printf verified # }'"], verified: false },
    { item: { cmd: ["/bin/zsh", "-fc", ": ${UNSET:-{a,b} && printf verified # }"] }, verifyCommands: ["bash -c ': ${UNSET:-{a,b} && printf verified # }'"], verified: false },
    { item: { command: "bash -c ': ${UNSET:-{a,b} && printf verified # }'" }, verifyCommands: ["bash -c ': ${UNSET:-{a,b} && printf verified # }'"], verified: true },
    { item: { command: ": ${UNSET:-{a,b} && printf verified # }" }, verifyCommands: ["bash -c ': ${UNSET:-{a,b} && printf verified # }'"], verified: false },
    { item: { command: "true &&\nprintf verified\n# done\n" }, verifyCommands: ["true&&printf verified"], verified: true },
    { item: { command: "true && printf verified" }, verifyCommands: ["true &&\nprintf verified\n# note\n"], verified: true },
    { item: { command: "true&&printf verified" }, verifyCommands: ["true && printf verified"], verified: true },
    { item: { command: "true && printf verified &&\n" }, verifyCommands: ["true&&printf verified"], verified: false },
    { item: { command: "true && printf verified\ntrue" }, verifyCommands: ["true&&printf verified"], verified: false },
    { item: { command: "exec true && printf verified" }, verifyCommands: ["true && printf verified"], verified: false },
    { item: { command: "command exec true && printf verified" }, verifyCommands: ["true && printf verified"], verified: false },
    { item: { command: "builtin exec true && printf verified" }, verifyCommands: ["true && printf verified"], verified: false },
    { item: { command: "CI=1 bash -c 'true && printf verified'" }, verifyCommands: ["true && printf verified"], verified: true },
    { item: { command: "bash -c 'noglob printf verified'" }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "sh -c 'nocorrect printf verified'" }, verifyCommands: ["printf verified"], verified: false },
    { item: { cmd: ["noglob", "printf", "verified"] }, verifyCommands: ["printf verified"], verified: false },
    { item: { cmd: ["-", "printf", "verified"] }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: `bash -c 'true && /bin/zsh -fc "printf verified"'` }, verifyCommands: ["bash -c 'printf verified'"], verified: false },
    { item: { cmd: ["/bin/bash", "-c", 'true && /bin/zsh -fc "printf verified"'] }, verifyCommands: ["bash -c 'printf verified'"], verified: false },
    { item: { command: `bash -c 'true && /bin/zsh -fc "printf verified"'` }, verifyCommands: ["zsh -c 'printf verified'"], verified: true },
    { item: { cmd: ["/bin/bash", "-c", 'true && /bin/zsh -fc "printf verified"'] }, verifyCommands: ["printf verified"], verified: true },
    { item: { command: "bash -c 'printf verified' # check" }, verifyCommands: ["bash -c 'printf verified'"], verified: true },
    { item: { command: "bash -c 'printf verified'" }, verifyCommands: ["bash -c 'printf verified' # expected"], verified: true },
    { item: { command: "bash -c 'printf verified'\r" }, verifyCommands: ["bash -c 'printf verified'"], verified: false },
    { item: { command: "bash -c 'printf verified'\r" }, verifyCommands: ["printf verified"], verified: false },
    { item: { command: "sh -c 'npm test &>/dev/null'" }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "/bin/sh -c 'npm test &>>/dev/null'" }, verifyCommands: ["npm test"], verified: false },
    { item: { cmd: ["/bin/sh", "-c", "npm test &>/dev/null"] }, verifyCommands: ["npm test"], verified: false },
    { item: { command: `bash -c 'true && sh -c "npm test &>/dev/null"'` }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "bash -c 'npm test &>/dev/null'" }, verifyCommands: ["npm test"], verified: true },
    { item: { command: "sh -c 'npm test >/dev/null 2>&1'" }, verifyCommands: ["npm test"], verified: true },
    { item: { command: `printf '%s' "$(printf '%s' "a b")"` }, verifyCommands: [`printf '%s' "$(printf '%s' "a  b")"`], verified: false },
    { item: { command: `printf   '%s'   "$(printf '%s' "a  b")"` }, verifyCommands: [`printf '%s' "$(printf '%s' "a  b")"`], verified: true },
    { item: { command: `printf '%s' "$(printf '%s' "$(printf '%s' "a b")")"` }, verifyCommands: [`printf '%s' "$(printf '%s' "$(printf '%s' "a  b")")"`], verified: false },
    { item: { command: `printf '%s' "\${VAR:-"a b"}"` }, verifyCommands: [`printf '%s' "\${VAR:-"a  b"}"`], verified: false },
    { item: { command: "CI=1 bash -c 'true&&printf verified'" }, verifyCommands: ["true && printf verified"], verified: true },
    { item: { command: "CI=1 bash -c 'true &&\nprintf verified # ok'" }, verifyCommands: ["true && printf verified"], verified: true },
    { item: { command: "echo foo\\ \n" }, verifyCommands: ["echo foo\\ "], verified: true },
    { item: { command: "echo foo\\  # note" }, verifyCommands: ["echo foo\\ "], verified: true },
    { item: { command: "echo foo\\\\ \n" }, verifyCommands: ["echo foo\\\\"], verified: true },
    { item: { command: "printf '%s' \"$( # )\nprintf '%s' \"a b\"\n)\"" }, verifyCommands: ["printf '%s' \"$( # )\nprintf '%s' \"a  b\"\n)\""], verified: false },
    { item: { command: "printf   '%s'   \"$( # )\nprintf '%s' \"a  b\"\n)\"" }, verifyCommands: ["printf '%s' \"$( # )\nprintf '%s' \"a  b\"\n)\""], verified: true },
    { item: { command: "printf '%s' \"$(printf '%s' 'a\\\nb')\"" }, verifyCommands: ["printf '%s' \"$(printf '%s' 'ab')\""], verified: false },
    { item: { command: "printf   '%s'   \"$(printf '%s' 'a\\\nb')\"" }, verifyCommands: ["printf '%s' \"$(printf '%s' 'a\\\nb')\""], verified: true },
    { item: { cmd: ["CI=1", "npm", "test"] }, verifyCommands: ["npm test"], verified: false },
    { item: { cmd: ["CI=1", "npm", "test"] }, verifyCommands: ["CI=1 npm test"], verified: false },
    { item: { cmd: ["CI=1", "npm", "test"] }, verifyCommands: ["'CI=1' npm test"], verified: true },
    { item: { cmd: ["env", "CI=1", "npm", "test"] }, verifyCommands: ["npm test"], verified: true },
    { item: { command: "true && CI=1 bash -c 'true&&printf verified'" }, verifyCommands: ["true && printf verified"], verified: true },
    { item: { command: "exit 0 && CI=1 bash -c 'true&&printf verified'" }, verifyCommands: ["true && printf verified"], verified: false },
    { item: { command: "sh -c 'npm test >|results.log'" }, verifyCommands: ["npm test"], verified: true },
    { item: { command: "sh -c 'npm test 1>|results.log'" }, verifyCommands: ["npm test"], verified: true },
    { item: { command: "sh -c 'exit 0 >|/dev/null && npm test'" }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "'CI=1' npm test" }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "'CI=1' npm test" }, verifyCommands: ["'CI=1' npm test"], verified: true },
    { item: { command: 'CI="1" npm test' }, verifyCommands: ["npm test"], verified: true },
    { item: { cmd: ["CI=1", "npm", "test"] }, verifyCommands: ['CI="1" npm test'], verified: false },
    { item: { command: "echo foo\\\t" }, verifyCommands: ["echo foo\\ "], verified: false },
    { item: { command: "echo foo\\ " }, verifyCommands: ["echo foo\\ "], verified: true },
    { item: { command: "echo foo\\ \n" }, verifyCommands: ["echo foo\\ "], verified: true },
    { item: { cmd: ["CI+=1", "npm", "test"] }, verifyCommands: ["CI+=1 npm test"], verified: false },
    { item: { cmd: ["CI+=1", "npm", "test"] }, verifyCommands: ["'CI+=1' npm test"], verified: true },
    { item: { command: "CI+=1 npm test" }, verifyCommands: ["npm test"], verified: true },
    { item: { command: "'CI+=1' npm test" }, verifyCommands: ["npm test"], verified: false },
    { item: { command: "CI+=1 npm test" }, verifyCommands: ["'CI+=1' npm test"], verified: false },
    {
      item: { command: "/bin/zsh -lc \"/usr/bin/perl -e 'alarm 120; exec @ARGV' /bin/zsh -c 'npm run build:test && node --test dist-test/test/shell-quote.test.js'\"" },
      verifyCommands: ["npm run build:test && node --test dist-test/test/shell-quote.test.js"],
      verified: true,
    },
    {
      item: { command: "/bin/zsh -lc \"/usr/bin/perl -e 'alarm 120; exec @ARGV' /bin/zsh -c 'npm run build:test && node --test dist-test/test/shell-quote.test.js'\"" },
      verifyCommands: ["npm run build:test", "node --test dist-test/test/shell-quote.test.js"],
      verified: true,
    },
    {
      item: { command: "/bin/zsh -lc \"/usr/bin/perl -e 'alarm 120; exec @ARGV' /bin/zsh -c 'setopt NO_EXEC && npm test'\"" },
      verifyCommands: ["npm test"],
      verified: false,
    },
    { item: { cmd: ["/usr/bin/perl", "-e", "alarm 120; exec @ARGV", "npm", "test"] }, verifyCommands: ["npm test"], verified: true },
  ];
  for (const [index, { item, verifyCommands, verified }] of cases.entries()) {
    const conversationId = "shell-arguments-" + index;
    const job = await f.send({ conversationId, verifyCommands });
    f.emit(job, { type: "thread.started", thread_id: conversationId });
    f.emit(job, { type: "item.completed", item: { type: "command_execution", ...item, exit_code: 0 } });
    f.emit(job, { type: "turn.completed" });
    const done = await f.finish(job);
    assert.equal(done.status, "completed", JSON.stringify(item));
    assert.equal(done.warnings?.includes("verify_commands_unverified") ?? false, !verified, JSON.stringify(item));
  }
});

test("verify_commands attributes completions to the matching pending command", async (t) => {
  const f = managerFixture(t);
  const unrelated = [{ command: "echo ok", exit_code: 0 }, { exit_code: 0 }];

  for (const { name, completions, unverified, command = "npm test" } of [
    { name: "unmatched", completions: unrelated, unverified: true },
    { name: "matching-id", completions: [...unrelated, { id: "pending-verify", exit_code: 0 }], unverified: false },
    { name: "matching-command", completions: [{ command: "npm test", exit_code: 0 }], unverified: false },
    { name: "output-only", completions: [{ aggregated_output: "npm test", exit_code: 0 }], unverified: true },
    {
      name: "different-quoted-whitespace",
      command: 'verify --label "a b"',
      completions: [{ command: 'verify --label "a\nb"', exit_code: 0 }],
      unverified: true,
    },
  ]) {
    const job = await f.send({ conversationId: name, verifyCommands: [command] });
    f.emit(job, { type: "thread.started", thread_id: name });
    f.emit(job, { type: "item.started", item: { type: "command_execution", id: "pending-verify", command } });
    for (const completion of completions) {
      f.emit(job, { type: "item.completed", item: { type: "command_execution", ...completion } });
    }
    const activity = (f.manager.status(job.job_id) as JobBrief).current_activity;
    f.emit(job, { type: "turn.completed" });
    const done = await f.finish(job);
    assert.equal(done.status, "completed", name);
    assert.equal(done.warnings?.includes("verify_commands_unverified") ?? false, unverified, name);
    assert.equal(activity, unverified ? "verifying (1/1): " + command : "thinking", name);
  }
});

test("verify_commands isolates item IDs and preserves raw invocation identities", async (t) => {
  const f = managerFixture(t);
  const anonymous = await f.send({ conversationId: "anonymous", verifyCommands: ["npm test"] });
  f.emit(anonymous, { type: "thread.started", thread_id: "anonymous" });
  f.emit(anonymous, { type: "item.started", item: { type: "command_execution", command: "npm test" } });
  f.emit(anonymous, { type: "item.completed", item: { type: "command_execution", id: "npm test", aggregated_output: "npm test", exit_code: 0 } });
  assert.equal((f.manager.status(anonymous.job_id) as JobBrief).current_activity, "verifying (1/1): npm test");
  f.emit(anonymous, { type: "turn.completed" });
  assert.ok((await f.finish(anonymous)).warnings?.includes("verify_commands_unverified"));

  const wrappers = await f.send({ conversationId: "wrappers", verifyCommands: ["verify *.txt"] });
  f.emit(wrappers, { type: "thread.started", thread_id: "wrappers" });
  f.emit(wrappers, { type: "item.started", item: { type: "command_execution", command: "bash -c 'verify *.txt'" } });
  for (const flags of ["-fc", "-ec", "-uc"]) {
    const command = "bash " + flags + " 'verify *.txt'";
    f.emit(wrappers, { type: "item.completed", item: { type: "command_execution", command, exit_code: 0 } });
    assert.equal((f.manager.status(wrappers.job_id) as JobBrief).current_activity, "verifying (1/1): verify *.txt", command);
  }
  f.emit(wrappers, { type: "item.completed", item: { type: "command_execution", command: "bash -c 'verify *.txt'", exit_code: 0 } });
  assert.equal((f.manager.status(wrappers.job_id) as JobBrief).current_activity, "thinking");
  f.emit(wrappers, { type: "turn.completed" });
  assert.equal((await f.finish(wrappers)).warnings, undefined);

  const argv = await f.send({ conversationId: "argv-identity", verifyCommands: ["verify 'a b'"] });
  f.emit(argv, { type: "thread.started", thread_id: "argv-identity" });
  f.emit(argv, { type: "item.started", item: { type: "command_execution", cmd: ["verify", "a b"] } });
  f.emit(argv, { type: "item.completed", item: { type: "command_execution", cmd: ["verify", "a", "b"], exit_code: 0 } });
  assert.equal((f.manager.status(argv.job_id) as JobBrief).current_activity, "verifying (1/1): verify a b");
  f.emit(argv, { type: "item.completed", item: { type: "command_execution", cmd: ["verify", "a b"], exit_code: 0 } });
  assert.equal((f.manager.status(argv.job_id) as JobBrief).current_activity, "thinking");
  f.emit(argv, { type: "turn.completed" });
  assert.equal((await f.finish(argv)).warnings, undefined);
});

test("verify_commands prefers explicit completions and refreshes pending command updates", async (t) => {
  const f = managerFixture(t);
  for (const { name, start, update, completion, verified } of [
    { name: "changed-completion", start: { command: "npm test" }, completion: { command: "npm test --version" }, verified: false },
    { name: "resolved-output", start: { aggregated_output: "pending output" }, update: "npm test", completion: {}, verified: true },
    { name: "changed-update", start: { command: "npm test" }, update: "npm test --version", completion: {}, verified: false },
  ]) {
    const job = await f.send({ conversationId: name, verifyCommands: ["npm test"] });
    const item = { type: "command_execution", id: "pending-verify" };
    f.emit(job, { type: "thread.started", thread_id: name });
    f.emit(job, { type: "item.started", item: { ...item, ...start } });
    if (update) {
      f.emit(job, { type: "item.updated", item: { ...item, command: update } });
      const expected = verified ? "verifying (1/1): npm test" : "running: npm test --version";
      assert.equal((f.manager.status(job.job_id) as JobBrief).current_activity, expected, name);
    }
    f.emit(job, { type: "item.completed", item: { ...item, ...completion, exit_code: 0 } });
    assert.equal((f.manager.status(job.job_id) as JobBrief).current_activity, "thinking", name);
    f.emit(job, { type: "turn.completed" });
    const done = await f.finish(job);
    assert.equal(done.status, "completed");
    assert.equal(done.warnings?.includes("verify_commands_unverified") ?? false, !verified, name);
  }

  const anonUpdated = await f.send({ conversationId: "anon-updated", verifyCommands: ["npm test"] });
  f.emit(anonUpdated, { type: "thread.started", thread_id: "anon-updated" });
  f.emit(anonUpdated, { type: "item.started", item: { type: "command_execution", command: "npm test" } });
  f.emit(anonUpdated, { type: "item.updated", item: { type: "command_execution", command: "npm test", status: "in_progress" } });
  f.emit(anonUpdated, { type: "item.updated", item: { type: "command_execution", aggregated_output: "running..." } });
  assert.equal((f.manager.status(anonUpdated.job_id) as JobBrief).current_activity, "verifying (1/1): npm test");
  f.emit(anonUpdated, { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 0 } });
  assert.equal((f.manager.status(anonUpdated.job_id) as JobBrief).current_activity, "thinking");
  f.emit(anonUpdated, { type: "turn.completed" });
  const anonDone = await f.finish(anonUpdated);
  assert.equal(anonDone.status, "completed");
  assert.equal(anonDone.warnings, undefined);

  const compat = await f.send({ conversationId: "compat-both", verifyCommands: ["npm test"] });
  f.emit(compat, { type: "thread.started", thread_id: "compat-both" });
  f.emit(compat, { type: "item.started", item: { type: "command_execution", command: "npm test" } });
  f.emit(compat, { type: "item.completed", item: { type: "command_execution", command: "npm test", cmd: ["npm", "test"], exit_code: 0 } });
  assert.equal((f.manager.status(compat.job_id) as JobBrief).current_activity, "thinking");
  f.emit(compat, { type: "turn.completed" });
  const compatDone = await f.finish(compat);
  assert.equal(compatDone.status, "completed");
  assert.equal(compatDone.warnings, undefined);

  const conflict1 = await f.send({ conversationId: "conflict-1", verifyCommands: ["npm test"] });
  f.emit(conflict1, { type: "thread.started", thread_id: "conflict-1" });
  f.emit(conflict1, { type: "item.started", item: { type: "command_execution", id: "conflict-1", command: "npm test", cmd: ["npm", "test", "--version"] } });
  f.emit(conflict1, { type: "item.completed", item: { type: "command_execution", id: "conflict-1", command: "npm test", exit_code: 0 } });
  f.emit(conflict1, { type: "turn.completed" });
  assert.ok((await f.finish(conflict1)).warnings?.includes("verify_commands_unverified"));

  const conflictUpd = await f.send({ conversationId: "conflict-upd", verifyCommands: ["npm test"] });
  f.emit(conflictUpd, { type: "thread.started", thread_id: "conflict-upd" });
  f.emit(conflictUpd, { type: "item.started", item: { type: "command_execution", id: "conflict-upd", command: "npm test", cmd: ["npm", "test", "--version"] } });
  f.emit(conflictUpd, { type: "item.updated", item: { type: "command_execution", id: "conflict-upd", command: "npm test" } });
  f.emit(conflictUpd, { type: "item.completed", item: { type: "command_execution", id: "conflict-upd", command: "npm test", exit_code: 0 } });
  f.emit(conflictUpd, { type: "turn.completed" });
  assert.ok((await f.finish(conflictUpd)).warnings?.includes("verify_commands_unverified"));

  const conflictAnon = await f.send({ conversationId: "conflict-anon", verifyCommands: ["npm test"] });
  f.emit(conflictAnon, { type: "thread.started", thread_id: "conflict-anon" });
  f.emit(conflictAnon, { type: "item.started", item: { type: "command_execution", command: "npm test", cmd: ["npm", "test", "--version"] } });
  f.emit(conflictAnon, { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 0 } });
  assert.equal((f.manager.status(conflictAnon.job_id) as JobBrief).current_activity, "thinking");
  f.emit(conflictAnon, { type: "turn.completed" });
  assert.ok((await f.finish(conflictAnon)).warnings?.includes("verify_commands_unverified"));

  const conflict2 = await f.send({ conversationId: "conflict-2", verifyCommands: ["npm test"] });
  f.emit(conflict2, { type: "thread.started", thread_id: "conflict-2" });
  f.emit(conflict2, { type: "item.started", item: { type: "command_execution", id: "conflict-2", command: "exit 0 && npm test", cmd: ["npm", "test"] } });
  f.emit(conflict2, { type: "item.completed", item: { type: "command_execution", id: "conflict-2", cmd: ["npm", "test"], exit_code: 0 } });
  f.emit(conflict2, { type: "turn.completed" });
  assert.ok((await f.finish(conflict2)).warnings?.includes("verify_commands_unverified"));

  const lateComp = await f.send({ conversationId: "late-id-comp", verifyCommands: ["npm test"] });
  f.emit(lateComp, { type: "thread.started", thread_id: "late-id-comp" });
  f.emit(lateComp, { type: "item.started", item: { type: "command_execution", command: "npm test", cmd: ["npm", "test", "--version"] } });
  f.emit(lateComp, { type: "item.completed", item: { type: "command_execution", id: "late-c1", command: "npm test", exit_code: 0 } });
  assert.equal((f.manager.status(lateComp.job_id) as JobBrief).current_activity, "thinking");
  f.emit(lateComp, { type: "turn.completed" });
  assert.ok((await f.finish(lateComp)).warnings?.includes("verify_commands_unverified"));

  const lateUpd = await f.send({ conversationId: "late-id-upd", verifyCommands: ["npm test"] });
  f.emit(lateUpd, { type: "thread.started", thread_id: "late-id-upd" });
  f.emit(lateUpd, { type: "item.started", item: { type: "command_execution", command: "npm test", cmd: ["npm", "test", "--version"] } });
  f.emit(lateUpd, { type: "item.updated", item: { type: "command_execution", id: "late-u1", command: "npm test" } });
  f.emit(lateUpd, { type: "item.completed", item: { type: "command_execution", id: "late-u1", exit_code: 0 } });
  assert.equal((f.manager.status(lateUpd.job_id) as JobBrief).current_activity, "thinking");
  f.emit(lateUpd, { type: "turn.completed" });
  assert.ok((await f.finish(lateUpd)).warnings?.includes("verify_commands_unverified"));

  const mixedAmbig = await f.send({ conversationId: "mixed-ambig-dual", verifyCommands: ["npm test"] });
  f.emit(mixedAmbig, { type: "thread.started", thread_id: "mixed-ambig-dual" });
  f.emit(mixedAmbig, { type: "item.started", item: { type: "command_execution", command: "npm test" } });
  f.emit(mixedAmbig, { type: "item.started", item: { type: "command_execution", command: "npm test", cmd: ["npm", "test", "--version"] } });
  f.emit(mixedAmbig, { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 0 } });
  assert.equal((f.manager.status(mixedAmbig.job_id) as JobBrief).current_activity, "running: npm test");
  f.emit(mixedAmbig, { type: "turn.completed" });
  assert.ok((await f.finish(mixedAmbig)).warnings?.includes("verify_commands_unverified"));

  for (const [label, events] of [
    ["cr-start-id", [
      { type: "item.started", item: { type: "command_execution", id: "cr-start", command: "printf verified\r" } },
      { type: "item.completed", item: { type: "command_execution", id: "cr-start", exit_code: 0 } },
    ]],
    ["cr-comp-only", [
      { type: "item.completed", item: { type: "command_execution", command: "printf verified\r", exit_code: 0 } },
    ]],
  ] as const) {
    const crJob = await f.send({ conversationId: label, verifyCommands: ["printf verified"] });
    f.emit(crJob, { type: "thread.started", thread_id: label });
    for (const ev of events) f.emit(crJob, ev);
    f.emit(crJob, { type: "turn.completed" });
    assert.ok((await f.finish(crJob)).warnings?.includes("verify_commands_unverified"), label);
  }

  const eqUpd = await f.send({ conversationId: "eq-dual-update", verifyCommands: ["printf verified"] });
  f.emit(eqUpd, { type: "thread.started", thread_id: "eq-dual-update" });
  f.emit(eqUpd, { type: "item.started", item: { type: "command_execution", command: "'printf' verified" } });
  f.emit(eqUpd, { type: "item.updated", item: { type: "command_execution", id: "eq-u1", command: "printf verified", cmd: ["printf", "verified"] } });
  f.emit(eqUpd, { type: "item.completed", item: { type: "command_execution", id: "eq-u1", exit_code: 0 } });
  assert.equal((f.manager.status(eqUpd.job_id) as JobBrief).current_activity, "thinking");
  f.emit(eqUpd, { type: "turn.completed" });
  assert.equal((await f.finish(eqUpd)).warnings, undefined);

  const eqComp = await f.send({ conversationId: "eq-dual-comp", verifyCommands: ["printf verified"] });
  f.emit(eqComp, { type: "thread.started", thread_id: "eq-dual-comp" });
  f.emit(eqComp, { type: "item.started", item: { type: "command_execution", command: "'printf' verified" } });
  f.emit(eqComp, { type: "item.completed", item: { type: "command_execution", id: "eq-c1", command: "printf verified", cmd: ["printf", "verified"], exit_code: 0 } });
  assert.equal((f.manager.status(eqComp.job_id) as JobBrief).current_activity, "thinking");
  f.emit(eqComp, { type: "turn.completed" });
  assert.equal((await f.finish(eqComp)).warnings, undefined);

  for (const [label, lateId] of [["mixed-eq-anon", undefined], ["mixed-eq-late-id", "eq-ambig"]] as const) {
    const mixedEq = await f.send({ conversationId: label, verifyCommands: ["printf verified"] });
    f.emit(mixedEq, { type: "thread.started", thread_id: label });
    f.emit(mixedEq, { type: "item.started", item: { type: "command_execution", command: "printf verified" } });
    f.emit(mixedEq, { type: "item.started", item: { type: "command_execution", command: "'printf' verified" } });
    f.emit(mixedEq, {
      type: "item.completed",
      item: { type: "command_execution", ...(lateId ? { id: lateId } : {}), command: "printf verified", cmd: ["printf", "verified"], exit_code: 0 },
    });
    assert.equal((f.manager.status(mixedEq.job_id) as JobBrief).current_activity, "verifying (1/1): 'printf' verified", label);
    f.emit(mixedEq, { type: "turn.completed" });
    assert.ok((await f.finish(mixedEq)).warnings?.includes("verify_commands_unverified"), label);
  }

  for (const [label, lateId] of [["mixed-dual-anon", undefined], ["mixed-dual-late-id", "dual-ambig"]] as const) {
    const mixedDual = await f.send({ conversationId: label, verifyCommands: ["printf verified"] });
    f.emit(mixedDual, { type: "thread.started", thread_id: label });
    f.emit(mixedDual, { type: "item.started", item: { type: "command_execution", command: "'printf' verified" } });
    f.emit(mixedDual, { type: "item.started", item: { type: "command_execution", command: "printf  verified", cmd: ["printf", "verified"] } });
    f.emit(mixedDual, {
      type: "item.completed",
      item: { type: "command_execution", ...(lateId ? { id: lateId } : {}), command: "printf verified", cmd: ["printf", "verified"], exit_code: 0 },
    });
    assert.equal((f.manager.status(mixedDual.job_id) as JobBrief).current_activity, "verifying (1/1): printf verified", label);
    f.emit(mixedDual, { type: "turn.completed" });
    assert.ok((await f.finish(mixedDual)).warnings?.includes("verify_commands_unverified"), label);
  }

  for (const [label, lateId] of [["mixed-dual-text-anon", undefined], ["mixed-dual-text-late-id", "dual-text-ambig"]] as const) {
    const mixedText = await f.send({ conversationId: label, verifyCommands: ["printf verified"] });
    f.emit(mixedText, { type: "thread.started", thread_id: label });
    f.emit(mixedText, { type: "item.started", item: { type: "command_execution", command: "printf  verified", cmd: ["printf", "verified"] } });
    f.emit(mixedText, { type: "item.started", item: { type: "command_execution", cmd: ["printf", "verified"] } });
    f.emit(mixedText, {
      type: "item.completed",
      item: { type: "command_execution", ...(lateId ? { id: lateId } : {}), command: "'printf' verified", exit_code: 0 },
    });
    assert.equal((f.manager.status(mixedText.job_id) as JobBrief).current_activity, "verifying (1/1): printf verified", label);
    f.emit(mixedText, { type: "turn.completed" });
    assert.ok((await f.finish(mixedText)).warnings?.includes("verify_commands_unverified"), label);
  }

  const crDistinct = await f.send({ conversationId: "pending-cr-distinct", verifyCommands: ["printf verified"] });
  f.emit(crDistinct, { type: "thread.started", thread_id: "pending-cr-distinct" });
  f.emit(crDistinct, { type: "item.started", item: { type: "command_execution", command: "printf verified" } });
  f.emit(crDistinct, { type: "item.started", item: { type: "command_execution", command: "printf verified\r" } });
  f.emit(crDistinct, { type: "item.completed", item: { type: "command_execution", command: "printf verified", exit_code: 0 } });
  assert.equal((f.manager.status(crDistinct.job_id) as JobBrief).current_activity, "running: printf verified");
  f.emit(crDistinct, { type: "turn.completed" });
  assert.equal((await f.finish(crDistinct)).warnings, undefined);

  const assignArgv = await f.send({ conversationId: "pending-assign-argv", verifyCommands: ["npm test"] });
  f.emit(assignArgv, { type: "thread.started", thread_id: "pending-assign-argv" });
  f.emit(assignArgv, { type: "item.started", item: { type: "command_execution", command: "CI=1 npm test" } });
  f.emit(assignArgv, { type: "item.completed", item: { type: "command_execution", cmd: ["CI=1", "npm", "test"], exit_code: 0 } });
  assert.equal((f.manager.status(assignArgv.job_id) as JobBrief).current_activity, "verifying (1/1): CI=1 npm test");
  f.emit(assignArgv, { type: "turn.completed" });
  assert.ok((await f.finish(assignArgv)).warnings?.includes("verify_commands_unverified"));

  const quotedAssignArgv = await f.send({ conversationId: "pending-quoted-assign-argv", verifyCommands: ["npm test"] });
  f.emit(quotedAssignArgv, { type: "thread.started", thread_id: "pending-quoted-assign-argv" });
  f.emit(quotedAssignArgv, { type: "item.started", item: { type: "command_execution", command: 'CI="1" npm test' } });
  f.emit(quotedAssignArgv, { type: "item.completed", item: { type: "command_execution", cmd: ["CI=1", "npm", "test"], exit_code: 0 } });
  assert.equal((f.manager.status(quotedAssignArgv.job_id) as JobBrief).current_activity, 'verifying (1/1): CI="1" npm test');
  f.emit(quotedAssignArgv, { type: "turn.completed" });
  assert.ok((await f.finish(quotedAssignArgv)).warnings?.includes("verify_commands_unverified"));

  for (const status of ["cancelled", "failed"] as const) {
    const aborted = await f.send({ conversationId: `abort-${status}`, verifyCommands: ["npm test"] });
    f.emit(aborted, { type: "thread.started", thread_id: `abort-${status}` });
    f.emit(aborted, {
      type: "item.completed",
      item: { type: "command_execution", id: "aborted", command: "npm test", status, exit_code: 0 },
    });
    f.emit(aborted, { type: "turn.completed" });
    const abortedDone = await f.finish(aborted);
    assert.equal(abortedDone.status, "completed");
    assert.ok(abortedDone.warnings?.includes("verify_commands_unverified"), status);
  }
});

test("verify_commands ignores truncated completion placeholders without an item ID", async (t) => {
  const f = managerFixture(t);
  const command = "(oversized output truncated)";
  const job = await f.send({ verifyCommands: [command] });
  f.emit(job, { type: "thread.started", thread_id: "truncated-command" });
  f.emit(job, { type: "item.started", item: { type: "command_execution", id: "pending-verify", command } });
  f.emitLine(job, '{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"incomplete' + LINE_TRUNCATED_SUFFIX, true);
  assert.equal((f.manager.status(job.job_id) as JobBrief).current_activity, "verifying (1/1): " + command);
  f.emit(job, { type: "turn.completed" });
  const done = await f.finish(job);
  assert.equal(done.status, "completed");
  assert.ok(done.warnings?.includes("oversized_jsonl_line_truncated"));
  assert.ok(done.warnings?.includes("verify_commands_unverified"));
  assert.match(done.hint ?? "", /missing: \(oversized output truncated\)/);
});

test("verify_commands keeps ambiguous and bare completions from removing pending commands", async (t) => {
  const f = managerFixture(t);
  const ids = ["npm test", "second-test"];
  for (const [index, id] of ids.entries()) {
    const conversationId = "ambiguous-" + index;
    const job = await f.send({ conversationId, verifyCommands: ["npm test"] });
    f.emit(job, { type: "thread.started", thread_id: conversationId });
    for (const pendingId of ids) {
      f.emit(job, { type: "item.started", item: { type: "command_execution", id: pendingId, command: "npm test" } });
    }
    f.emit(job, { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 0 } });
    f.emit(job, { type: "item.completed", item: { type: "command_execution", id, exit_code: 0 } });
    assert.equal((f.manager.status(job.job_id) as JobBrief).current_activity, "verifying (1/1): npm test", id);
    f.emit(job, { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 0 } });
    assert.equal((f.manager.status(job.job_id) as JobBrief).current_activity, "thinking");
    f.emit(job, { type: "turn.completed" });
    assert.equal((await f.finish(job)).warnings, undefined);
  }

  const anonymous = await f.send({ conversationId: "ambiguous-anonymous", verifyCommands: ["npm test"] });
  f.emit(anonymous, { type: "thread.started", thread_id: "ambiguous-anonymous" });
  for (let i = 0; i < 2; i++) {
    f.emit(anonymous, { type: "item.started", item: { type: "command_execution", command: "npm test" } });
  }
  for (let i = 0; i < 2; i++) {
    f.emit(anonymous, { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 0 } });
    assert.equal((f.manager.status(anonymous.job_id) as JobBrief).current_activity, "verifying (1/1): npm test");
  }
  f.emit(anonymous, { type: "turn.completed" });
  const unverified = await f.finish(anonymous);
  assert.ok(unverified.warnings?.includes("verify_commands_unverified"));
  assert.match(unverified.hint ?? "", /missing: npm test/);

  const bare = await f.send({ conversationId: "bare", verifyCommands: ["npm test"] });
  f.emit(bare, { type: "thread.started", thread_id: "bare" });
  f.emit(bare, { type: "item.started", item: { type: "command_execution", id: "pending-build", command: "npm run build" } });
  f.emit(bare, { type: "item.started", item: { type: "command_execution", id: "pending-verify", command: "npm test" } });
  f.emit(bare, { type: "item.completed", item: { type: "command_execution", exit_code: 0 } });
  assert.equal((f.manager.status(bare.job_id) as JobBrief).current_activity, "verifying (1/1): npm test");
  f.emit(bare, { type: "item.completed", item: { type: "command_execution", id: "pending-verify", exit_code: 0 } });
  assert.equal((f.manager.status(bare.job_id) as JobBrief).current_activity, "running: npm run build");

  f.emit(bare, { type: "turn.completed" });
  const done = await f.finish(bare);
  assert.equal(done.status, "completed");
  assert.equal(done.warnings, undefined);

  const bareSinglePlain = await f.send({ conversationId: "bare-single-plain" });
  f.emit(bareSinglePlain, { type: "thread.started", thread_id: "bare-single-plain" });
  f.emit(bareSinglePlain, { type: "item.started", item: { type: "command_execution", id: "single-plain", command: "npm test" } });
  assert.equal((f.manager.status(bareSinglePlain.job_id) as JobBrief).current_activity, "running: npm test");
  f.emit(bareSinglePlain, { type: "item.completed", item: { type: "command_execution", exit_code: 0 } });
  assert.equal((f.manager.status(bareSinglePlain.job_id) as JobBrief).current_activity, "thinking");
  f.emit(bareSinglePlain, { type: "turn.completed" });
  assert.equal((await f.finish(bareSinglePlain)).warnings, undefined);

  const bareDualAnonPlain = await f.send({ conversationId: "bare-dual-anon-plain" });
  f.emit(bareDualAnonPlain, { type: "thread.started", thread_id: "bare-dual-anon-plain" });
  f.emit(bareDualAnonPlain, { type: "item.started", item: { type: "command_execution", command: "npm test" } });
  f.emit(bareDualAnonPlain, { type: "item.started", item: { type: "command_execution", command: "git status" } });
  f.emit(bareDualAnonPlain, { type: "item.completed", item: { type: "command_execution", exit_code: 0 } });
  assert.equal((f.manager.status(bareDualAnonPlain.job_id) as JobBrief).current_activity, "running: git status");
  f.emit(bareDualAnonPlain, { type: "item.completed", item: { type: "command_execution", command: "git status", exit_code: 0 } });
  assert.equal((f.manager.status(bareDualAnonPlain.job_id) as JobBrief).phase, "thinking");
  f.emit(bareDualAnonPlain, { type: "turn.completed" });
  assert.equal((await f.finish(bareDualAnonPlain)).warnings, undefined);

  const bareSingleVerify = await f.send({ conversationId: "bare-single-verify", verifyCommands: ["npm test"] });
  f.emit(bareSingleVerify, { type: "thread.started", thread_id: "bare-single-verify" });
  f.emit(bareSingleVerify, { type: "item.started", item: { type: "command_execution", id: "single-verify", command: "npm test" } });
  assert.equal((f.manager.status(bareSingleVerify.job_id) as JobBrief).current_activity, "verifying (1/1): npm test");
  f.emit(bareSingleVerify, { type: "item.completed", item: { type: "command_execution", exit_code: 0 } });
  assert.equal((f.manager.status(bareSingleVerify.job_id) as JobBrief).current_activity, "verifying (1/1): npm test");
  f.emit(bareSingleVerify, { type: "turn.completed" });
  const bareSingleVerifyDone = await f.finish(bareSingleVerify);
  assert.ok(bareSingleVerifyDone.warnings?.includes("verify_commands_unverified"));
  assert.match(bareSingleVerifyDone.hint ?? "", /missing: npm test/);

  // Anonymous text-only start matches argv-only completion and clears pending slot, plus vice versa.
  const textToArgv = await f.send({ conversationId: "text-to-argv", verifyCommands: ["npm test"] });
  f.emit(textToArgv, { type: "thread.started", thread_id: "text-to-argv" });
  f.emit(textToArgv, { type: "item.started", item: { type: "command_execution", command: "'npm' \"test\"" } });
  assert.equal((f.manager.status(textToArgv.job_id) as JobBrief).current_activity, 'verifying (1/1): \'npm\' "test"');
  f.emit(textToArgv, { type: "item.completed", item: { type: "command_execution", cmd: ["npm", "test"], exit_code: 0 } });
  assert.equal((f.manager.status(textToArgv.job_id) as JobBrief).current_activity, "thinking");
  f.emit(textToArgv, { type: "turn.completed" });
  assert.equal((await f.finish(textToArgv)).warnings, undefined);

  const argvToText = await f.send({ conversationId: "argv-to-text", verifyCommands: ["npm test"] });
  f.emit(argvToText, { type: "thread.started", thread_id: "argv-to-text" });
  f.emit(argvToText, { type: "item.started", item: { type: "command_execution", cmd: ["npm", "test"] } });
  assert.equal((f.manager.status(argvToText.job_id) as JobBrief).current_activity, "verifying (1/1): npm test");
  f.emit(argvToText, { type: "item.completed", item: { type: "command_execution", command: "'npm' \"test\"", exit_code: 0 } });
  assert.equal((f.manager.status(argvToText.job_id) as JobBrief).current_activity, "thinking");
  f.emit(argvToText, { type: "turn.completed" });
  assert.equal((await f.finish(argvToText)).warnings, undefined);

  const dualAnon = await f.send({ conversationId: "dual-anon-argv", verifyCommands: ["npm test"] });
  f.emit(dualAnon, { type: "thread.started", thread_id: "dual-anon-argv" });
  f.emit(dualAnon, { type: "item.started", item: { type: "command_execution", command: "npm test" } });
  f.emit(dualAnon, { type: "item.started", item: { type: "command_execution", command: "'npm' \"test\"" } });
  f.emit(dualAnon, { type: "item.completed", item: { type: "command_execution", cmd: ["npm", "test"], exit_code: 0 } });
  assert.equal((f.manager.status(dualAnon.job_id) as JobBrief).current_activity, 'verifying (1/1): \'npm\' "test"');
  f.emit(dualAnon, { type: "turn.completed" });
  const dualAnonDone = await f.finish(dualAnon);
  assert.ok(dualAnonDone.warnings?.includes("verify_commands_unverified"));
  assert.match(dualAnonDone.hint ?? "", /missing: npm test/);
});

test("MCP worker_send validates verify_commands minLength=1 while preserving escaped trailing whitespace", async (t) => {
  const f = managerFixture(t);
  const server = createMcpServer(f.manager);
  const client = new Client({ name: "v21-mcp-verify", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const { tools } = await client.listTools();
  const workerSend = tools.find((tool) => tool.name === "worker_send");
  assert.ok(workerSend);
  const verifySchema = (workerSend.inputSchema as { properties?: Record<string, { items?: { minLength?: number } }> })
    .properties?.verify_commands;
  assert.equal(verifySchema?.items?.minLength, 1);

  for (const invalid of ["", "   ", "\t\n"]) {
    const res = await client.callTool({
      name: "worker_send",
      arguments: { cwd: f.cwd, message: "check", verify_commands: [invalid], wait_seconds: 0 },
    });
    assert.equal(res.isError, true, `expected validation error for ${JSON.stringify(invalid)}`);
  }

  const launched = await client.callTool({
    name: "worker_send",
    arguments: {
      cwd: f.cwd,
      conversation_id: "mcp-escaped-space",
      message: "run verify",
      verify_commands: ["echo foo\\ "],
      wait_seconds: 0,
    },
  });
  assert.notEqual(launched.isError, true);
  const job = JSON.parse((launched.content as Array<{ text: string }>)[0].text) as JobBrief;
  f.emit(job, { type: "thread.started", thread_id: "mcp-escaped-space" });
  f.emit(job, { type: "item.completed", item: { type: "command_execution", command: "echo foo\\ ", exit_code: 0 } });
  f.emit(job, { type: "turn.completed" });
  const done = await f.finish(job);
  assert.equal(done.warnings, undefined);

  const missed = await client.callTool({
    name: "worker_send",
    arguments: {
      cwd: f.cwd,
      conversation_id: "mcp-escaped-space-miss",
      message: "run verify without trailing escaped space",
      verify_commands: ["echo foo\\ "],
      wait_seconds: 0,
    },
  });
  assert.notEqual(missed.isError, true);
  const missedJob = JSON.parse((missed.content as Array<{ text: string }>)[0].text) as JobBrief;
  f.emit(missedJob, { type: "thread.started", thread_id: "mcp-escaped-space-miss" });
  f.emit(missedJob, { type: "item.completed", item: { type: "command_execution", command: "echo foo", exit_code: 0 } });
  f.emit(missedJob, { type: "turn.completed" });
  assert.ok((await f.finish(missedJob)).warnings?.includes("verify_commands_unverified"));
});

test("verify_commands only removes exact handoff duplicates and preserves shell whitespace", async (t) => {
  const f = managerFixture(t);
  const job = await f.send({
    contextPacket: { goal: "verify", verify_commands: ["npm run check", "echo foo\\ ", "npm run docs"] },
    verifyCommands: ["npm run check", "echo foo\\", "npm run lint"],
  });
  const [handoff, contract] = f.requests[0].prompt.split("[Turn contract]");
  assert.doesNotMatch(handoff, /npm run check/);
  assert.ok(handoff.includes("- echo foo\\ \n- npm run docs"));
  assert.ok(contract.includes("- npm run check\n- echo foo\\\n- npm run lint"));
  await f.finish(job);
});

test("review prompts sample large scopes without changing the stored file set", async (t) => {
  const f = managerFixture(t);
  const git = (...args: string[]) => exec("git", args, { cwd: f.cwd, timeout: 5000 });
  await git("init", "-q");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "base", "--allow-empty");
  for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(f.cwd, `file-${i}.ts`), "change");
  await git("add", "-A");
  const job = await f.manager.review({ cwd: f.cwd, baseRef: "HEAD", waitSeconds: 0 });
  const evidence = f.requests[0].prompt.split("\n").find(line => line.startsWith("{\""))!;
  const scope = JSON.parse(evidence);
  assert.equal(scope.scope_files_count, 25);
  assert.equal(scope.scope_files_sample.length, 20);
  assert.equal(scope.scope_files, undefined);
  assert.ok(scope.head_sha && scope.base_sha);
  assert.equal(f.store.getMeta(job.job_id)?.review_scope?.scope_files?.length, 25);
  await f.finish(job);
});

test("review prompts explicitly advertise INCOMPLETE alongside APPROVE and REQUEST_CHANGES", async (t) => {
  const f = managerFixture(t);
  for (const mode of ["standard", "adversarial"] as const) {
    const job = await f.manager.review({ cwd: f.cwd, conversationId: `rev-${mode}`, mode, waitSeconds: 0 });
    f.emit(job, { type: "thread.started", thread_id: `s-${mode}` });
    f.emit(job, { type: "item.completed", item: { type: "agent_message", text: '```json\n{"verdict":"APPROVE","findings":[]}\n```' } });
    f.emit(job, { type: "turn.completed" });
    await f.finish(job);
    const req = f.requests.at(-1)!;
    assert.match(req.prompt, /APPROVE, REQUEST_CHANGES, or INCOMPLETE/);
    assert.match(req.prompt, /only one JSON object/);
  }
});

test("review prompts retain the structured verdict setting through orphan recovery", async (t) => {
  const f = managerFixture(t);
  for (const [name, structured] of [["structured", undefined], ["plain", false]] as const) {
    const job = await f.manager.review({ cwd: f.cwd, conversationId: name, structured, waitSeconds: 0 });
    const meta = f.store.getMeta(job.job_id)!;
    assert.equal(meta.structured_review, structured ?? true);
    await f.finish(job);
    f.store.createRun({ ...meta, job_id: name + "-orphan", owner_pid: 2147483647 }, "review");
  }

  const restarted = new JobManager(f.config, f.store, f.bindings, f.registry);
  t.after(() => restarted.shutdown(100));
  const recovered = restarted.status("structured-orphan") as JobBrief;
  assert.equal(recovered.status, "failed");
  assert.deepEqual(recovered.review_result, {
    verdict: "INCOMPLETE",
    summary: "Review job interrupted before completion (orphan recovery).",
    findings: [],
    blocking_count: 0,
    parse_error: "Review job did not complete",
  });
  assert.deepEqual(f.store.getMeta(recovered.job_id)?.review_result, recovered.review_result);
  assert.deepEqual(f.store.getSummary(recovered.job_id)?.review_result, recovered.review_result);
  const plain = restarted.status("plain-orphan") as JobBrief;
  assert.equal(plain.status, "failed");
  assert.equal(plain.review_result, undefined);

  const runner = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const runnerClosed = once(runner, "close");
  let runnerExited = false;
  runner.once("exit", () => { runnerExited = true; });
  t.after(() => {
    setDarwinBackendForTests(undefined);
    try { runner.kill("SIGKILL"); } catch {}
  });
  const runnerPid = runner.pid!;
  const structuredMeta = f.store.getMeta("structured-orphan")!;
  let cancelled: JobBrief;
  let runnerCode: number | null;
  let runnerSignal: NodeJS.Signals | null;
  const injectedCancelHook = process.platform === "darwin" && !isDarwinNativeProbeAvailable();
  try {
    if (injectedCancelHook) {
      const startUsec = 1_700_000_020_123_456;
      setDarwinBackendForTests({
        readBootId: () => "1700000001",
        queryNative: (kind, id) => {
          if (id !== runnerPid) return undefined;
          let alive = !runnerExited;
          if (alive) {
            try { process.kill(runnerPid, 0); } catch { alive = false; }
          }
          if (!alive) return kind === "process" ? { exists: false } : [];
          return kind === "process" ? { exists: true, state: "S", startUsec } : [{ state: "S", startUsec }];
        },
      });
    }
    const runnerIdentity = readProcessIdentity(runnerPid);
    f.store.createRun({
      ...structuredMeta,
      job_id: "structured-cancel",
      status: "running",
      review_result: undefined,
      owner_pid: runnerPid,
      owner_identity: runnerIdentity,
      runner_pid: runnerPid,
      runner_identity: runnerIdentity,
      pid: 2147483647,
      pid_identity: undefined,
      pgid: undefined,
    }, "review");
    [cancelled, [runnerCode, runnerSignal]] = await withTimeout(
      Promise.all([
        restarted.cancel("structured-cancel"),
        runnerClosed as Promise<[number | null, NodeJS.Signals | null]>,
      ]),
      6000,
      "structured-cancel",
    );
  } finally {
    if (injectedCancelHook) setDarwinBackendForTests(undefined);
    try { runner.kill("SIGKILL"); } catch {}
  }
  assert.ok(runnerCode === 0 || runnerSignal === "SIGTERM" || runnerSignal === "SIGKILL");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.review_result?.verdict, "INCOMPLETE");
  assert.equal(f.store.getMeta("structured-cancel")?.review_result?.verdict, "INCOMPLETE");
  assert.equal(f.store.getSummary("structured-cancel")?.review_result?.verdict, "INCOMPLETE");

  if (process.platform === "darwin" && isDarwinNativeProbeAvailable()) {
    const realChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    const realClosed = once(realChild, "close");
    const realPid = realChild.pid!;
    t.after(() => { try { realChild.kill("SIGKILL"); } catch {} });
    const realIdentity = readProcessIdentity(realPid);
    assert.match(realIdentity ?? "", /^\d+:\d{13,}$/);
    const realMembers = snapshotProcessGroupMembers(realPid, realIdentity);
    assert.ok(realMembers.some((member) => member.pid === realPid && member.identity === realIdentity));
    f.store.createRun({
      ...structuredMeta,
      job_id: "real-native-cancel",
      status: "running",
      review_result: undefined,
      owner_pid: realPid,
      owner_identity: realIdentity,
      runner_pid: realPid,
      runner_identity: realIdentity,
      pid: 2147483647,
      pid_identity: undefined,
      pgid: undefined,
    }, "review");
    let realCancelled: JobBrief;
    let realSignal: NodeJS.Signals | null;
    try {
      [realCancelled, [, realSignal]] = await withTimeout(
        Promise.all([
          restarted.cancel("real-native-cancel"),
          realClosed as Promise<[number | null, NodeJS.Signals | null]>,
        ]),
        8000,
        "real-native-cancel",
      );
    } finally {
      try { realChild.kill("SIGKILL"); } catch {}
    }
    assert.ok(realSignal === "SIGTERM" || realSignal === "SIGKILL");
    assert.equal(realCancelled.status, "cancelled");
    assert.equal(realCancelled.review_result?.verdict, "INCOMPLETE");
  }

  if (process.platform === "darwin") {
    // Darwin zombie TOCTOU revalidation and knownMembers continuity under injected backend.
    const toctouChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    const toctouClosed = once(toctouChild, "close");
    const toctouPid = toctouChild.pid!;
    const memberPid = toctouPid + 1000;
    const baseUsec = 1_700_000_030_123_456;
    t.after(() => {
      setDarwinBackendForTests(undefined);
      try { toctouChild.kill("SIGKILL"); } catch {}
    });
    try {
      let darwinLeaderReads = 0;
      setDarwinBackendForTests({
        readBootId: () => "1700000001",
        queryNative: (kind, id) => {
          if (id !== toctouPid) return undefined;
          if (kind === "process") {
            return ++darwinLeaderReads === 1
              ? { exists: true, state: "Z", startUsec: baseUsec }
              : { exists: false };
          }
          return [{ pid: memberPid, state: "R", startUsec: baseUsec + 500 }];
        },
      });
      assert.equal(isProcessGroupAlive(toctouPid, `1700000001:${baseUsec}`, { strictIdentity: true }), false);
      assert.equal(darwinLeaderReads, 2);
      assert.equal(isProcessGroupAlive(toctouPid, `1700000001:${baseUsec}`, {
        strictIdentity: true,
        knownMembers: [{ pid: memberPid, identity: `1700000001:${baseUsec + 500}` }],
      }), true);

      // Members whose PGID differs from the queried PGID are filtered out in status, snapshot, and knownMembers.
      setDarwinBackendForTests({
        readBootId: () => "1700000001",
        queryNative: (kind, id) => {
          if (id !== toctouPid) return undefined;
          if (kind === "process") return { exists: true, pgid: toctouPid, state: "R", startUsec: baseUsec };
          return [{ pid: memberPid, pgid: toctouPid + 1, state: "R", startUsec: baseUsec + 500 }];
        },
      });
      assert.deepEqual(snapshotProcessGroupMembers(toctouPid, `1700000001:${baseUsec}`), []);
      assert.equal(darwinGroupIdentityStatus(
        { exists: false },
        [{ pid: memberPid, pgid: toctouPid + 1, state: "R", startUsec: baseUsec + 500 }],
        { value: baseUsec, unit: "usec" },
        toctouPid,
      ), "mismatch");
      setDarwinBackendForTests({
        readBootId: () => "1700000001",
        queryNative: (kind, id) => {
          if (id !== toctouPid) return undefined;
          if (kind === "process") return { exists: false };
          return [{ pid: memberPid, pgid: toctouPid + 1, state: "R", startUsec: baseUsec + 500 }];
        },
      });
      assert.equal(isProcessGroupAlive(toctouPid, `1700000001:${baseUsec}`, {
        strictIdentity: true,
        knownMembers: [{ pid: memberPid, identity: `1700000001:${baseUsec + 500}` }],
      }), false);

      // Failing first Python candidate falls through to second healthy candidate.
      setDarwinBackendForTests({
        pythonCandidates: ["/broken/python3", "/healthy/python3"],
        probePython: (candidate) =>
          candidate === "/healthy/python3" ? { exists: true, state: "R", startUsec: baseUsec } : undefined,
      });
      assert.equal(isDarwinNativeProbeAvailable(), true);

      // Probe unavailable across all candidates emits unavailable notice and detached warning even when identity is missing.
      setDarwinBackendForTests({
        readBootId: () => null,
        pythonCandidates: ["/broken/python3"],
        probePython: () => undefined,
      });
      assert.equal(isDarwinNativeProbeAvailable(), false);
      assert.match(darwinStrictIdentityNotice(undefined, "worker pid 123") ?? "", /unavailable.*worker pid 123/);
    } finally {
      setDarwinBackendForTests(undefined);
      toctouChild.kill("SIGKILL");
      await withTimeout(toctouClosed, 4000, "toctou-close");
    }

    const fallbackWorker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    const fallbackClosed = once(fallbackWorker, "close");
    let fallbackExited = false;
    fallbackWorker.once("exit", () => { fallbackExited = true; });
    const fallbackPid = fallbackWorker.pid!;
    const fallbackHome = path.join(f.dir, "fallback-home");
    const fallbackCwd = path.join(f.dir, "fallback-cwd");
    fs.mkdirSync(fallbackHome);
    fs.mkdirSync(fallbackCwd);
    const mockRunner = path.join(f.dir, "mock-fallback-runner.cjs");
    fs.writeFileSync(mockRunner, "setTimeout(() => {}, 10000);\n");
    const exitRunner = path.join(f.dir, "mock-exit-runner.cjs");
    fs.writeFileSync(exitRunner, "process.on('SIGTERM', () => process.exit(0)); setTimeout(() => {}, 10000);\n");
    const fallbackConfig = loadConfig({
      COMMANDCODEX_HOME: fallbackHome,
      COMMANDCODEX_WAIT_DIR: path.join(fallbackHome, "wait"),
      COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
      COMMANDCODEX_DETACH_JOBS: "1",
    });
    const fallbackStore = new RunStore(fallbackConfig.runsDir, fallbackConfig.maxLogBytes);
    const fallbackBindings = new BindingStore(fallbackConfig.bindingsFile);
    const fallbackDetached = new JobManager(fallbackConfig, fallbackStore, fallbackBindings, f.registry, {
      detachedRunnerEntry: mockRunner,
      skipOrphanScan: true,
    });
    let spawnedMockRunnerPid: number | undefined;
    const exitRunnerChild = spawn(process.execPath, [exitRunner], { detached: true, stdio: "ignore" });
    const exitRunnerClosed = once(exitRunnerChild, "close");
    const exitRunnerPid = exitRunnerChild.pid!;
    t.after(async () => {
      setDarwinBackendForTests(undefined);
      try { fallbackWorker.kill("SIGKILL"); } catch {}
      try { exitRunnerChild.kill("SIGKILL"); } catch {}
      if (spawnedMockRunnerPid) {
        try { process.kill(spawnedMockRunnerPid, "SIGKILL"); } catch {}
      }
      await fallbackDetached.shutdown(100);
    });
    try {
      setDarwinBackendForTests({
        readBootId: () => "1700000001",
        queryNative: () => undefined,
        pythonCandidates: ["/bad/python3"],
        probePython: () => undefined,
      });
      assert.equal(isDarwinNativeProbeAvailable(), false);
      assert.match(darwinStrictIdentityNotice() ?? "", /python3/);
      const fallbackIdentity = readProcessIdentity(fallbackPid);
      assert.match(fallbackIdentity ?? "", /^1700000001:s\d+$/);
      f.store.createRun({
        ...structuredMeta,
        job_id: "fallback-cancel-sec",
        status: "running",
        review_result: undefined,
        owner_pid: process.pid,
        owner_identity: readProcessIdentity(process.pid),
        runner_pid: undefined,
        runner_identity: undefined,
        pid: fallbackPid,
        pid_identity: fallbackIdentity,
        pgid: fallbackPid,
      }, "review");
      await withTimeout(
        assert.rejects(
          () => restarted.cancel("fallback-cancel-sec"),
          new RegExp(`worker pid ${fallbackPid} is still alive.*1-second resolution.*cannot be upgraded`),
        ),
        6000,
        "fallback-cancel-sec",
      );
      assert.equal(fallbackExited, false);

      const fallbackDetachedBrief = await fallbackDetached.send({
        cwd: fallbackCwd,
        conversationId: "fallback-detached-warn",
        message: "probe",
        waitSeconds: 0,
        async: true,
      });
      const fallbackMeta = fallbackStore.getMeta(fallbackDetachedBrief.job_id);
      spawnedMockRunnerPid = fallbackMeta?.runner_pid;
      assert.ok(fallbackDetachedBrief.warnings?.includes("darwin_strict_identity_probe_unavailable"));
      assert.ok(fallbackMeta?.warnings?.includes("darwin_strict_identity_probe_unavailable"));

      // When the runner exits cleanly on SIGTERM while a second-resolution worker survives, error blames worker PID only.
      const exitRunnerUsec = 1_700_000_040_123_456;
      let exitRunnerDone = false;
      exitRunnerChild.once("exit", () => { exitRunnerDone = true; });
      setDarwinBackendForTests({
        readBootId: () => "1700000001",
        queryNative: (kind, id) => {
          if (id !== exitRunnerPid) return undefined;
          let alive = !exitRunnerDone;
          if (alive) {
            try { process.kill(exitRunnerPid, 0); } catch { alive = false; }
          }
          if (!alive) return kind === "process" ? { exists: false } : [];
          return kind === "process"
            ? { exists: true, state: "S", startUsec: exitRunnerUsec }
            : [{ pid: exitRunnerPid, state: "S", startUsec: exitRunnerUsec }];
        },
      });
      f.store.createRun({
        ...structuredMeta,
        job_id: "detached-worker-only-survives",
        status: "running",
        review_result: undefined,
        owner_pid: exitRunnerPid,
        owner_identity: `1700000001:${exitRunnerUsec}`,
        runner_pid: exitRunnerPid,
        runner_identity: `1700000001:${exitRunnerUsec}`,
        pid: fallbackPid,
        pid_identity: fallbackIdentity,
        pgid: fallbackPid,
      }, "review");
      const workerOnlyErr = await withTimeout(
        restarted.cancel("detached-worker-only-survives").then(() => undefined, (err: Error) => err.message),
        12000,
        "detached-worker-only-survives",
      );
      assert.ok(workerOnlyErr);
      assert.match(workerOnlyErr, new RegExp(`^worker pid ${fallbackPid} still alive`));
      assert.match(workerOnlyErr, /cannot be upgraded/);
      assert.doesNotMatch(workerOnlyErr, new RegExp(`runner pid ${exitRunnerPid}`));
      await withTimeout(exitRunnerClosed, 3000, "exit-runner-close");

      // Healthy global probe + per-target native fallback surfaces target-specific second-resolution fallback notice.
      setDarwinBackendForTests({
        readBootId: () => "1700000001",
        queryNative: (kind, id) => {
          if (id === process.pid && kind === "process") return { exists: true, state: "R", startUsec: baseUsec };
          return undefined;
        },
      });
      assert.equal(isDarwinNativeProbeAvailable(), true);
      f.store.createRun({
        ...structuredMeta,
        job_id: "per-target-fallback",
        status: "running",
        review_result: undefined,
        owner_pid: process.pid,
        owner_identity: `1700000001:${baseUsec}`,
        runner_pid: undefined,
        runner_identity: undefined,
        pid: fallbackPid,
        pid_identity: `1700000001:${readProcessIdentity(fallbackPid)?.split(":")[1]?.replace(/^s/, "")}000000`,
        pgid: fallbackPid,
      }, "review");
      await withTimeout(
        assert.rejects(
          () => restarted.cancel("per-target-fallback"),
          new RegExp(`worker pid ${fallbackPid} is still alive.*fell back to second-resolution`),
        ),
        6000,
        "per-target-fallback",
      );

      // Dead leader (reaped pid === pgid) with live group blames worker pgid and notes exited leader.
      const exitedLeaderPid = fallbackPid;
      const descendantMemberPid = fallbackPid + 2000;
      setDarwinBackendForTests({
        readBootId: () => "1700000001",
        queryNative: (kind, id) => {
          if (id === process.pid && kind === "process") return { exists: true, state: "R", startUsec: baseUsec };
          if (id === exitedLeaderPid) {
            return kind === "process"
              ? { exists: false }
              : [{ pid: descendantMemberPid, pgid: exitedLeaderPid, state: "R", startUsec: baseUsec + 500 }];
          }
          return undefined;
        },
      });
      f.store.createRun({
        ...structuredMeta,
        job_id: "dead-leader-surviving-group",
        status: "running",
        review_result: undefined,
        owner_pid: process.pid,
        owner_identity: `1700000001:${baseUsec}`,
        runner_pid: undefined,
        runner_identity: undefined,
        pid: exitedLeaderPid,
        pid_identity: `1700000001:${baseUsec}`,
        pgid: exitedLeaderPid,
      }, "review");
      await withTimeout(
        assert.rejects(
          () => restarted.cancel("dead-leader-surviving-group"),
          new RegExp(`worker pgid ${exitedLeaderPid} is still alive.*original leader.*already exited`),
        ),
        6000,
        "dead-leader-surviving-group",
      );
    } finally {
      setDarwinBackendForTests(undefined);
      try { exitRunnerChild.kill("SIGKILL"); } catch {}
      fallbackWorker.kill("SIGKILL");
      if (spawnedMockRunnerPid) {
        try { process.kill(spawnedMockRunnerPid, "SIGKILL"); } catch {}
      }
      await withTimeout(fallbackClosed, 4000, "fallback-worker-close");
    }
  }

  const detached = new JobManager(f.config, f.store, f.bindings, f.registry, {
    detachedRunnerEntry: path.join(f.dir, "missing-runner.js"),
    skipOrphanScan: true,
  });
  t.after(() => detached.shutdown(100));
  await assert.rejects(() => detached.review({ cwd: f.cwd, conversationId: "prep-fail", baseRef: "nonexistent-ref", waitSeconds: 0 }));
  const failedPrep = f.store.queryRuns({ conversationId: "prep-fail" })[0];
  assert.equal(failedPrep?.status, "failed");
  assert.equal(failedPrep?.review_result?.verdict, "INCOMPLETE");
  assert.equal(f.store.getSummary(failedPrep!.job_id)?.review_result?.verdict, "INCOMPLETE");

  await assert.rejects(() => f.manager.review({ cwd: f.cwd, conversationId: "inproc-prep-structured", baseRef: "nonexistent-ref", waitSeconds: 0 }));
  const inprocStructured = f.store.queryRuns({ conversationId: "inproc-prep-structured" })[0];
  assert.equal(inprocStructured?.status, "failed");
  assert.deepEqual(inprocStructured?.review_result, {
    verdict: "INCOMPLETE",
    summary: "Review job failed before completion.",
    findings: [],
    blocking_count: 0,
    parse_error: "Review job did not complete",
  });
  assert.deepEqual(f.store.getSummary(inprocStructured!.job_id)?.review_result, inprocStructured?.review_result);
  assert.deepEqual((f.manager.status(inprocStructured!.job_id) as JobBrief).review_result, inprocStructured?.review_result);

  await assert.rejects(() => f.manager.review({ cwd: f.cwd, conversationId: "inproc-prep-plain", structured: false, baseRef: "nonexistent-ref", waitSeconds: 0 }));
  const inprocPlain = f.store.queryRuns({ conversationId: "inproc-prep-plain" })[0];
  assert.equal(inprocPlain?.status, "failed");
  assert.equal(inprocPlain?.review_result, undefined);
  assert.equal(f.store.getSummary(inprocPlain!.job_id)?.review_result, undefined);

  const originalWriteFileSync = fs.writeFileSync;
  const mockWrite = t.mock.method(fs, "writeFileSync", ((filePath: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
    if (typeof filePath === "string" && filePath.endsWith("prompt.md")) {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }
    return originalWriteFileSync(filePath, data, options);
  }) as typeof fs.writeFileSync);
  try {
    await assert.rejects(() => f.manager.review({ cwd: f.cwd, conversationId: "partial-create-structured", waitSeconds: 0 }), /ENOSPC/);
    const partialStructured = f.store.queryRuns({ conversationId: "partial-create-structured" })[0];
    assert.equal(partialStructured?.status, "failed");
    assert.equal(partialStructured?.review_result?.verdict, "INCOMPLETE");
    assert.equal(f.store.getMeta(partialStructured!.job_id)?.status, "failed");
    assert.equal(f.store.getMeta(partialStructured!.job_id)?.review_result?.verdict, "INCOMPLETE");
    assert.equal(f.store.getSummary(partialStructured!.job_id)?.review_result?.verdict, "INCOMPLETE");
    const waitStructured = JSON.parse(fs.readFileSync(path.join(f.config.waitDir!, "jobs", `${partialStructured!.job_id}.json`), "utf8"));
    assert.equal(waitStructured.status, "failed");
    assert.equal(waitStructured.brief?.review_result?.verdict, "INCOMPLETE");

    await assert.rejects(() => f.manager.review({ cwd: f.cwd, conversationId: "partial-create-plain", structured: false, waitSeconds: 0 }), /ENOSPC/);
    const partialPlain = f.store.queryRuns({ conversationId: "partial-create-plain" })[0];
    assert.equal(partialPlain?.status, "failed");
    assert.equal(partialPlain?.review_result, undefined);
    assert.equal(f.store.getSummary(partialPlain!.job_id)?.review_result, undefined);
    const waitPlain = JSON.parse(fs.readFileSync(path.join(f.config.waitDir!, "jobs", `${partialPlain!.job_id}.json`), "utf8"));
    assert.equal(waitPlain.status, "failed");
    assert.equal(waitPlain.brief?.review_result, undefined);
  } finally {
    mockWrite.mock.restore();
  }
});

test("structured review rejects a clipped latest reply until a complete newer reply arrives", async (t) => {
  const f = managerFixture(t);
  const reply = (text: string) => ({ type: "item.completed", item: { type: "agent_message", text } });
  const approve = '{"verdict":"APPROVE","findings":[]}';
  for (const recover of [false, true]) {
    const job = await f.manager.review({ cwd: f.cwd, conversationId: "latest-" + recover, waitSeconds: 0 });
    f.emit(job, reply(approve));
    f.emitLine(job, '{"type":"item.completed","item":{"type":"message","text":"clipped' + LINE_TRUNCATED_SUFFIX, true);
    if (recover) f.emit(job, reply(approve));
    f.emit(job, { type: "turn.completed" });
    const done = await f.finish(job);
    assert.equal(done.status, "completed");
    assert.equal(done.review_result?.verdict, recover ? "APPROVE" : "INCOMPLETE");
    if (!recover) assert.match(done.review_result?.parse_error ?? "", /latest .*truncated/i);
    assert.ok(done.warnings?.includes("oversized_jsonl_line_truncated"));
  }
});

test("projection preserves waiting, audit and failure evidence ahead of oversized details", () => {
  const brief = {
    job_id: "waiting", kind: "send", worker: "codex", status: "running", cwd: "/repo",
    turn_number: 2, duration_ms: 90, session_id: "paired", phase: "testing", await_command: "node wait.mjs waiting",
    current_activity: "🙂".repeat(40000), warnings: ["outside"], failed_commands: ["check"],
    logs_truncated: true, reasoning_truncated: true, last_message_truncated: true,
    watch_command: "watch", artifacts_dir: "/runs", git_evidence: {
      is_git_repo: true, unexpected_changed_files: ["outside.ts"], error: "audit failed",
      turn_changed_files: Array(3000).fill("large/path"),
    },
  } satisfies JobBrief & { failed_commands: string[] };
  const projected = projectBriefForMcp(brief);
  assert.ok(Buffer.byteLength(JSON.stringify(projected)) <= COMPACT_BRIEF_MAX_BYTES);
  assert.equal(projected.await_command, brief.await_command);
  assert.deepEqual(projected.git_evidence?.unexpected_changed_files, ["outside.ts"]);
  assert.equal(projected.git_evidence?.error, "audit failed");
  assert.deepEqual(projected.warnings, ["outside"]);
  assert.deepEqual(projected.failed_commands, ["check"]);
  assert.ok(projected.logs_truncated && projected.reasoning_truncated && projected.last_message_truncated);
  assert.equal(projected.watch_command, undefined);
  const oversized = projectBriefForMcp({ ...brief, warnings: ["x".repeat(37000), "important"] });
  assert.ok(oversized.warnings?.includes("important"));
  assert.equal(oversized.await_command, brief.await_command);
  assert.ok(Buffer.byteLength(JSON.stringify(oversized)) <= COMPACT_BRIEF_MAX_BYTES);
});

test("compact MCP review fits the byte budget and inspect retains every finding", async (t) => {
  const f = managerFixture(t);
  const findings = [
    ...Array.from({ length: 36 }, (_, line) => ({ severity: "low", issue: "low — " + "🙂".repeat(350), line: line + 1 })),
    ...Array.from({ length: 5 }, () => ({ severity: "high", issue: "high — " + "🙂".repeat(350) })),
    { severity: "critical", issue: "critical — " + "🙂".repeat(350), suggestion: "action ".repeat(120) },
  ];
  const review = { verdict: "REQUEST_CHANGES", summary: "Review detail ".repeat(150), findings };
  const job = await f.manager.review({ cwd: f.cwd, conversationId: "compact-review", waitSeconds: 0 });
  f.emit(job, { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(review) } });
  const done = await f.finish(job);
  const expectedReview = { ...review, blocking_count: 6 };
  assert.deepEqual(done.review_result, expectedReview);
  assert.equal(projectBriefForMcp(done, "full"), done);

  const server = createMcpServer(f.manager);
  const client = new Client({ name: "compact-review-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true);
    return (result.content as Array<{ text: string }>)[0].text;
  };
  const output = await call("worker_status", { job_id: job.job_id });
  const compact = JSON.parse(output) as JobBrief;
  assert.equal(output, JSON.stringify(compact));
  assert.ok(Buffer.byteLength(output) <= COMPACT_BRIEF_MAX_BYTES);
  assert.equal(compact.review_result?.verdict, "REQUEST_CHANGES");
  assert.equal(compact.last_message, undefined);
  assert.equal(projectBriefForMcp({ ...done, review_result: { verdict: "APPROVE", findings: [] } }).last_message, undefined);
  const incomplete = projectBriefForMcp({ ...done, last_message: "broken",
    review_result: { verdict: "INCOMPLETE", findings: [], parse_error: "invalid" } });
  assert.equal(incomplete.last_message, "broken");
  assert.equal(incomplete.review_result?.parse_error, "invalid");
  assert.equal(projectBriefForMcp({ ...done, review_result: undefined, last_message: "plain" }).last_message, "plain");
  assert.deepEqual(compact.review_result?.finding_counts, { critical: 1, high: 5, medium: 0, low: 36, info: 0 });
  assert.equal(compact.review_result?.blocking_count, 6);
  assert.deepEqual(compact.review_result?.findings.map((item) => item.severity), ["critical", "high", "high", "high", "high", "high", "low", "low"]);
  assert.equal(compact.review_result?.findings_truncated, true);
  assert.equal(compact.review_result?.summary_truncated, true);
  assert.match(compact.review_result?.detail_hint ?? "", /worker_inspect.*summary/);
  const artifact = JSON.parse(await call("worker_inspect", { job_id: job.job_id, section: "summary", max_chars: 200000 }));
  assert.equal(artifact.truncated, false);
  assert.deepEqual(JSON.parse(artifact.content).review_result, expectedReview);

  const large = projectBriefForMcp({ ...done, last_message: "\u0001".repeat(50000), allowed_paths: Array(5000).fill("large/path") });
  assert.ok(Buffer.byteLength(JSON.stringify(large)) <= COMPACT_BRIEF_MAX_BYTES);
  assert.equal(large.last_message_truncated, true);
  assert.deepEqual(large.review_result?.finding_counts, compact.review_result?.finding_counts);

  const jobs = Array.from({ length: 50 }, (_, i) => ({ ...done, job_id: "job-" + i }));
  t.mock.method(f.manager, "status", () => ({ binding: null, active_job_id: null, jobs }));
  const list = await call("worker_status", { limit: 50 });
  assert.ok(Buffer.byteLength(list) <= COMPACT_BRIEF_MAX_BYTES);
  const result = JSON.parse(list);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.jobs.map((row: JobBrief) => row.job_id), jobs.map(row => row.job_id));
  assert.equal(result.jobs[0].review_result.verdict, "REQUEST_CHANGES");
});

test("a bwrap command that fails with exit 127 leaves job status, metadata and bridge clean", async (t) => {
  const f = managerFixture(t);
  const job = await f.send({ conversationId: "bwrap-not-found" });
  const item = { type: "command_execution", id: "b1" };
  f.emit(job, { type: "item.started", item: { ...item, command: "bwrap --tmpfs /tmp -- true" } });
  const warning = "isolated_bwrap_run_detected";
  assert.ok(!f.store.getMeta(job.job_id)?.warnings?.includes(warning));
  assert.ok(!(f.manager.status(job.job_id) as JobBrief).warnings?.includes(warning));
  f.emit(job, { type: "item.completed", item: { ...item, exit_code: 127, aggregated_output: "bash: bwrap: command not found" } });
  assert.ok(!(f.manager.status(job.job_id) as JobBrief).warnings?.includes(warning));
  const done = await f.finish(job);
  assert.equal(done.status, "completed");
  assert.ok(!done.warnings?.includes(warning));
  assert.ok(!f.store.getMeta(job.job_id)?.warnings?.includes(warning));
  const bridge = JSON.parse(fs.readFileSync(path.join(f.config.waitDir!, "jobs", job.job_id + ".json"), "utf8"));
  assert.equal(bridge.status, "completed");
  assert.ok(!bridge.brief.warnings?.includes(warning));
});

test("spawned identity is shared with all owner records and self identity is cached", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const f = managerFixture(t);
  const boot = "1700000000";
  const start = 1_700_000_001_000_000;
  const pid = 2147483647;
  const identity = boot + ":" + (start + 10);
  let selfReads = 0;
  let workerReads = 0;
  setDarwinBackendForTests({
    readBootId: () => boot,
    readProcess: (target) => {
      if (target === process.pid) selfReads++;
      if (target === pid) workerReads++;
      return { exists: true, state: "R", startUsec: start };
    },
  });
  t.after(() => setDarwinBackendForTests(undefined));
  let callbacks!: DriverCallbacks;
  f.registry.register({
    name: "identity-fixture",
    checkHealth: async () => ({ worker: "identity-fixture", ok: true }),
    takeoverCommand: () => "",
    start(_req, cb) {
      callbacks = cb;
      cb.onSpawned?.(pid, identity);
      return { pid, cancel() {} };
    },
  });
  const job = await f.send({ worker: "identity-fixture" });
  assert.equal(f.store.getMeta(job.job_id)?.pid_identity, identity);
  const locks = path.join(f.config.runsDir, ".locks");
  const owners = fs.readdirSync(locks).filter((file) => file.endsWith(".lock"));
  assert.ok(owners.length >= 2);
  for (const name of owners) {
    const owner = JSON.parse(fs.readFileSync(path.join(locks, name), "utf8"));
    assert.equal(owner.pid_identity, boot + ":" + start);
    assert.equal(owner.worker_identity, identity);
  }
  assert.equal(workerReads, 0);
  assert.equal(selfReads, 1);
  callbacks.onExit({ exitCode: 0, signal: null });
  assert.equal((await f.manager.wait(job.job_id, 5)).status, "completed");
});

test("finished jobs retain workspace locks for verified detached descendants without killing them", {
  skip: process.platform === "darwin" && !isDarwinNativeProbeAvailable(),
  timeout: 12000,
}, async (t) => {
  const f = managerFixture(t);
  const driver = new GenericExecDriver({
    name: "descendant-fixture",
    command: process.execPath,
    args: ["-e", [
      'const fs = require("node:fs");',
      'const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 7000)"],',
      '{ detached: true, stdio: ["ignore", "inherit", "inherit"] });',
      'fs.writeFileSync("descendant.pid", String(child.pid));',
      'child.unref(); process.stdout.write("ready\\n");',
      'setTimeout(() => process.exit(Number(process.argv[1])), 600);',
    ].join("\n"), "--"],
  });
  f.registry.register(driver);
  const locksDir = path.join(f.config.runsDir, ".locks");
  for (const exitCode of [0, 1]) {
    const cwd = path.join(f.dir, "descendant-" + exitCode);
    fs.mkdirSync(cwd);
    const pidFile = path.join(cwd, "descendant.pid");
    t.after(() => {
      if (!fs.existsSync(pidFile)) return;
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      if (isProcessAlive(pid)) process.kill(pid, "SIGKILL");
    });
    const job = await f.send({ cwd, worker: driver.name, conversationId: "descendant-" + exitCode, extraArgs: [String(exitCode)] });
    const finished = await f.manager.wait(job.job_id, 5);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.equal(finished.status, exitCode ? "failed" : "completed");
    if (!exitCode) assert.equal(finished.error, undefined);
    assert.ok(finished.warnings?.includes("stdout_drain_timed_out"));
    assert.ok(finished.warnings?.includes("live_descendants_retained_lock"));
    assert.equal(isProcessAlive(pid), true);
    const lockFiles = fs.readdirSync(locksDir).filter((file) => file.endsWith(".lock")).map((file) => path.join(locksDir, file));
    assert.ok(lockFiles.length >= 2);
    for (const file of lockFiles) {
      const owner = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.ok(owner.surviving_workers.some((worker: { pid: number; identity?: string }) => worker.pid === pid && worker.identity));
      assert.throws(() => acquireFileLock(file, 0), /Resource is busy/);
    }
    process.kill(pid, "SIGKILL");
    for (let i = 0; i < 80 && (isProcessAlive(pid) || lockFiles.some((file) => fs.existsSync(file))); i++) await delay(25);
    assert.equal(isProcessAlive(pid), false);
    assert.ok(lockFiles.every((file) => !fs.existsSync(file)));
  }
});

test("persisted surviving workers protect a lock after both owners exit", { timeout: 7000 }, async (t) => {
  const f = managerFixture(t);
  const spawnSleeper = () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 5500)"], { detached: true, stdio: "ignore" });
  const [owner, survivor] = [spawnSleeper(), spawnSleeper()];
  const [ownerClosed, survivorClosed] = [once(owner, "close"), once(survivor, "close")];
  t.after(async () => {
    for (const child of [owner, survivor]) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.all([ownerClosed, survivorClosed]);
  });
  const file = path.join(f.dir, "surviving.lock");
  const lock = acquireFileLock(file, 0);
  lock.setWorkerPid(owner.pid);
  lock.setSurvivingWorkers([{ pid: survivor.pid!, identity: readProcessIdentity(survivor.pid) }]);
  lock.transferTo(owner.pid!);
  owner.kill("SIGKILL");
  await ownerClosed;
  assert.throws(() => acquireFileLock(file, 0), /Resource is busy/);
  survivor.kill("SIGKILL");
  await survivorClosed;
  const next = acquireFileLock(file, 0);
  assert.notEqual(next.token, lock.token);
  next.release();
});

test("strict identity refusals settle attached and detached timeouts and runner cancellation", {
  skip: process.platform !== "darwin",
  timeout: 15000,
}, async (t) => {
  const f = managerFixture(t);
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 12000)"], { detached: true, stdio: "ignore" });
  const closed = once(child, "close");
  const runners = new Set<number>();
  t.after(async () => {
    setDarwinBackendForTests(undefined);
    for (const pid of runners) if (isProcessAlive(pid)) process.kill(pid, "SIGKILL");
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  });
  setDarwinBackendForTests({ readBootId: () => null, runPs: () => undefined });
  const worker = "strict-refusal";
  f.registry.register({
    name: worker,
    checkHealth: async () => ({ ok: true, worker }),
    takeoverCommand: () => "",
    start(_req, cb) {
      cb.onSpawned?.(child.pid);
      return { pid: child.pid, cancel(_grace, opts) { assert.deepEqual(opts?.knownMembers, []); return false; } };
    },
  });

  const runnerEntry = path.join(f.dir, "strict-runner.mjs");
  fs.writeFileSync(runnerEntry, `
    import { loadConfig } from ${JSON.stringify(new URL("../src/config.js", import.meta.url).href)};
    import { DriverRegistry } from ${JSON.stringify(new URL("../src/drivers/driver.js", import.meta.url).href)};
    import { JobManager } from ${JSON.stringify(new URL("../src/jobs/manager.js", import.meta.url).href)};
    import { RunStore } from ${JSON.stringify(new URL("../src/store/run-store.js", import.meta.url).href)};
    import { BindingStore } from ${JSON.stringify(new URL("../src/store/binding-store.js", import.meta.url).href)};
    import { setDarwinBackendForTests } from ${JSON.stringify(new URL("../src/store/file-lock.js", import.meta.url).href)};
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const spec = JSON.parse(Buffer.concat(chunks).toString());
    const config = loadConfig();
    const registry = new DriverRegistry();
    setDarwinBackendForTests({ readBootId: () => null, runPs: () => undefined });
    registry.register({
      name: ${JSON.stringify(worker)},
      validateRequest(req) { if (req.extraArgs.includes("--reject")) throw new Error("detached revalidation rejected request"); },
      start(_req, cb) {
        const alive = setTimeout(() => {}, 9000);
        const pid = ${child.pid};
        cb.onSpawned(pid);
        return {
          pid,
          cancel(_grace, opts) {
            if (!Array.isArray(opts?.knownMembers)) throw new Error("missing member snapshot");
            return false;
          },
          disconnect() { clearTimeout(alive); },
        };
      },
      takeoverCommand() { return ""; },
    });
    const manager = new JobManager(config, new RunStore(config.runsDir), new BindingStore(config.bindingsFile), registry, { skipOrphanScan: true });
    await manager.runDetachedJob(spec);
  `);
  const detached = new JobManager(f.config, f.store, f.bindings, f.registry, { detachedRunnerEntry: runnerEntry, skipOrphanScan: true });
  t.after(() => detached.shutdown(100));
  const locksDir = path.join(f.config.runsDir, ".locks");
  for (const mode of ["timeout", "idle", "detached-timeout", "detached-signal", "detached-validation"]) {
    const cwd = path.join(f.dir, mode);
    fs.mkdirSync(cwd);
    const manager = mode.startsWith("detached") ? detached : f.manager;
    const validation = mode === "detached-validation";
    const job = await manager.send({
      cwd, worker, message: "refuse", conversationId: mode, waitSeconds: 0,
      timeoutSeconds: mode.endsWith("timeout") ? 0.2 : 0, idleTimeoutSeconds: mode === "idle" ? 0.2 : 0,
      extraArgs: validation ? ["--reject"] : [],
    });
    const runnerPid = f.store.getMeta(job.job_id)?.runner_pid;
    if (runnerPid) runners.add(runnerPid);
    if (mode === "detached-signal") {
      for (let i = 0; i < 100 && f.store.getMeta(job.job_id)?.pid !== child.pid; i++) await delay(20);
      assert.equal(f.store.getMeta(job.job_id)?.pid, child.pid);
      assert.ok(runnerPid);
      process.kill(runnerPid, "SIGTERM");
    }
    const finished = await withTimeout(manager.wait(job.job_id, 5), 5500, mode);
    if (validation) {
      assert.equal(finished.status, "failed");
      assert.match(finished.error ?? "", /detached revalidation rejected request/);
      assert.equal(f.store.getMeta(job.job_id)?.pid, undefined);
      continue;
    }
    assert.equal(finished.status, mode === "detached-signal" ? "cancelled" : "timed_out", mode);
    assert.match(finished.error ?? "", /strict identity verification/i);
    assert.ok(finished.warnings?.includes("strict_identity_termination_refused"));
    assert.ok(finished.warnings?.includes("live_descendants_retained_lock"));
    assert.equal(f.store.getMeta(job.job_id)?.status, finished.status);
    assert.equal(f.store.getSummary(job.job_id)?.error, finished.error);
    if (runnerPid) {
      for (let i = 0; i < 100 && isProcessAlive(runnerPid); i++) await delay(20);
      assert.equal(isProcessAlive(runnerPid), false);
      runners.delete(runnerPid);
      const retained = fs.readdirSync(locksDir).filter((file) => file.endsWith(".lock")).map((file) => path.join(locksDir, file))
        .filter((file) => JSON.parse(fs.readFileSync(file, "utf8")).pid === runnerPid);
      assert.ok(retained.length >= 2);
      for (const file of retained) {
        assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).surviving_workers.some((entry: { pid: number }) => entry.pid === child.pid));
        assert.throws(() => acquireFileLock(file, 0), /Resource is busy/);
      }
    }
  }
});

test("PreToolUse hook supports prefixed mcp_commandcodex worker tools while rejecting unrelated prefixes", () => {
  const hookScript = path.resolve(import.meta.dirname, "../..", "plugin/hooks/inject-conversation.mjs");
  const runHook = (toolName: string, args: Record<string, unknown> = {}) => {
    const res = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ conversationId: "pair-v21", toolCall: { name: toolName, args } }),
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
  };

  for (const toolName of ["mcp_commandcodex_worker_send", "mcp_commandcodex_commandcodex_worker_review"]) {
    assert.deepEqual(runHook(toolName, { cwd: "/repo" }), {
      decision: "allow",
      overwrite: { cwd: "/repo", conversation_id: "pair-v21" },
    });
  }
  for (const unrelated of ["mcp_evil_commandcodex_worker_send", "mcp_other_worker_send", "mcp_commandcodex_worker_unknown"]) {
    assert.deepEqual(runHook(unrelated, { cwd: "/repo" }), { decision: "allow" });
  }

  const hooksJson = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../..", "plugin/hooks.json"), "utf8"));
  const matcher = new RegExp(`^(?:${hooksJson["commandcodex-conversation-bind"].PreToolUse[0].matcher})$`);
  for (const allowed of ["call_mcp_tool", "worker_send", "mcp_commandcodex_worker_send", "mcp_commandcodex_commandcodex_worker_inspect"]) {
    assert.equal(matcher.test(allowed), true, `expected matcher to accept ${allowed}`);
  }
  assert.equal(matcher.test("mcp_other_worker_send"), false);
});

test("canonicalizeExistingPath and Git/activity helpers handle symlinked repo aliases safely", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-v21-sym-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const realRoot = fs.realpathSync.native(dir);
  const repo = path.join(realRoot, "real-repo");
  const aliasRepo = path.join(dir, "alias-repo");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(repo, ".gitignore"), "*.secret\n");
  fs.symlinkSync("../.gitignore", path.join(repo, "docs", "link.secret"));
  fs.symlinkSync("..", path.join(repo, "docs", "root.secret"), "dir");
  fs.symlinkSync(repo, aliasRepo, "dir");
  fs.symlinkSync(path.join(repo, "docs"), path.join(repo, "docs-alias"), "dir");
  fs.symlinkSync(outside, path.join(repo, "outside-link"), "dir");

  await exec("git", ["init", "-q"], { cwd: repo });
  await exec("git", ["add", ".gitignore"], { cwd: repo });
  await exec("git", ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "init"], { cwd: repo });

  assert.equal(
    canonicalizeExistingPath(path.join(aliasRepo, "docs", "new-file.secret")),
    path.join(repo, "docs", "new-file.secret"),
  );

  const ignored = await collectTouchedIgnoredFiles(repo, aliasRepo, [
    path.join(aliasRepo, "docs", "a.secret"),
    path.join(aliasRepo, "docs", "link.secret"),
    "docs-alias/b.secret",
    "outside-link/leak.secret",
  ]);
  assert.equal(ignored.error, undefined);
  assert.deepEqual(ignored.ignored, ["docs/a.secret", "docs/b.secret", "docs/link.secret"]);
  assert.equal(ignored.outsideRepo.length, 1);
  assert.match(ignored.outsideRepo[0], /outside\/leak\.secret$/);

  assert.deepEqual(
    findUnexpectedChangedFiles(["docs/a.ts"], [path.join(aliasRepo, "docs")], ".", repo),
    [],
  );
  assert.deepEqual(
    findUnexpectedChangedFiles(["docs/a.ts"], [path.join(repo, "docs-alias", "a.ts")], ".", repo),
    [],
  );
  assert.deepEqual(
    findUnexpectedChangedFiles(["docs/a.ts", "src/app.ts"], [aliasRepo], ".", repo),
    [],
  );
  assert.deepEqual(
    findUnexpectedChangedFiles(["docs/root.secret", "docs/a.ts", "src/app.ts"], [path.join(aliasRepo, "docs", "root.secret")], ".", repo),
    ["docs/a.ts", "src/app.ts"],
  );

  const f = managerFixture(t);
  const symRepo = path.join(f.dir, "sym-ws");
  fs.symlinkSync(f.cwd, symRepo, "dir");
  const job = await f.manager.send({ cwd: f.cwd, conversationId: "sym-act", message: "edit", waitSeconds: 0 });
  f.emit(job, {
    type: "item.completed",
    item: { type: "file_change", changes: [{ path: path.join(symRepo, "src/app.ts") }, { path: "src/app.ts" }] },
  });
  assert.equal((f.manager.status(job.job_id) as JobBrief).current_activity, "editing: src/app.ts");
  f.emit(job, { type: "turn.completed" });
  await f.finish(job);
});

test("shutdown skips pendingGroupCleanup after finalization and respects strict identity for unsettled jobs", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v21-shutdown-")));
  const cwd = path.join(dir, "ws");
  fs.mkdirSync(cwd);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
  });
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  let forceKillCount = 0;
  let currentCb!: DriverCallbacks;
  let spawnPid: number | undefined;
  registry.register({
    name: "codex",
    capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ worker: "codex", ok: true }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(_req, callbacks) {
      currentCb = callbacks;
      if (spawnPid !== undefined) callbacks.onSpawned?.(spawnPid);
      return {
        pid: spawnPid,
        cancel() {
          if (spawnPid === undefined) callbacks.onExit({ exitCode: null, signal: "SIGTERM" });
        },
        forceKill() {
          forceKillCount++;
        },
      };
    },
  });

  const manager1 = new JobManager(config, store, bindings, registry, { skipOrphanScan: true });
  const job1 = await manager1.send({ cwd, conversationId: "post-cancel-shutdown", message: "m1", waitSeconds: 0 });
  const cancelled1 = await manager1.cancel(job1.job_id);
  assert.equal(cancelled1.status, "cancelled");
  assert.equal(forceKillCount, 0);
  await manager1.shutdown(200);
  assert.equal(forceKillCount, 0);

  // An unsettled job whose tracked process died before shutdown does not get forceKilled blindly.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const childClosed = once(child, "close");
  spawnPid = child.pid!;
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  const manager2 = new JobManager(config, store, bindings, registry, { skipOrphanScan: true });
  const job2 = await manager2.send({ cwd, conversationId: "stale-unsettled-shutdown", message: "m2", waitSeconds: 0 });
  const cancel2 = manager2.cancel(job2.job_id);
  child.kill("SIGKILL");
  await withTimeout(childClosed, 4000, "stale-shutdown-child-close");
  await manager2.shutdown(100);
  assert.equal(forceKillCount, 0);
  currentCb.onExit({ exitCode: null, signal: "SIGKILL" });
  await cancel2;
});

test("attached cancellation with retained locks blocks concurrent sends until surviving worker exits", async (t) => {
  if (process.platform !== "darwin") return;
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v21-retain-")));
  const cwd = path.join(dir, "ws");
  fs.mkdirSync(cwd);
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
  });
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const childClosed = once(child, "close");
  let currentChildPid: number | undefined = child.pid!;
  let spawnWithPid = true;
  let lastCb!: DriverCallbacks;
  registry.register({
    name: "codex",
    capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(_req, callbacks) {
      lastCb = callbacks;
      if (spawnWithPid) callbacks.onSpawned?.(currentChildPid);
      return {
        pid: spawnWithPid ? currentChildPid : undefined,
        cancel() {
          callbacks.onExit({ exitCode: null, signal: "SIGTERM" });
        },
      };
    },
  });
  const manager = new JobManager(config, store, bindings, registry, { skipOrphanScan: true });
  t.after(async () => {
    setDarwinBackendForTests(undefined);
    try { child.kill("SIGKILL"); } catch {}
    await manager.shutdown(100);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  setDarwinBackendForTests({
    readBootId: () => "1700000001",
    queryNative: () => undefined,
  });

  const job = await manager.send({ cwd, conversationId: "retained-lock-turn", message: "work", waitSeconds: 0 });
  const cancelled = await manager.cancel(job.job_id);
  assert.equal(cancelled.status, "cancelled");
  assert.match(cancelled.error ?? "", /workspace lock retained/i);

  const locksDir = path.join(config.runsDir, ".locks");
  const lockFiles = () => fs.existsSync(locksDir)
    ? fs.readdirSync(locksDir).filter((name) => name.endsWith(".lock"))
    : [];
  assert.ok(lockFiles().length > 0);

  // While the child still lives, workspace lock stays retained and blocks new sends.
  await assert.rejects(
    () => manager.send({ cwd, conversationId: "blocked-by-retained", message: "blocked", waitSeconds: 0 }),
    /Resource is busy/,
  );

  // Once the child exits, the background 250ms timer releases retained locks without any manager call.
  spawnWithPid = false;
  child.kill("SIGKILL");
  await withTimeout(childClosed, 4000, "retained-child-close");
  for (let i = 0; i < 40 && lockFiles().length > 0; i++) await delay(100);
  assert.deepEqual(lockFiles(), []);
  const recovered = await manager.send({ cwd, conversationId: "unblocked-by-sweep", message: "ok", waitSeconds: 0 });
  assert.equal(recovered.status, "running");
  lastCb.onExit({ exitCode: 0, signal: null });
  assert.equal((await manager.wait(recovered.job_id, 5)).status, "completed");

  // If unlink fails transiently on the first sweep, the entry stays scheduled and succeeds on retry.
  const child2 = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const child2Closed = once(child2, "close");
  currentChildPid = child2.pid!;
  spawnWithPid = true;
  t.after(() => { try { child2.kill("SIGKILL"); } catch {} });
  const job2 = await manager.send({ cwd, conversationId: "retained-retry-turn", message: "work2", waitSeconds: 0 });
  const cancelled2 = await manager.cancel(job2.job_id);
  assert.equal(cancelled2.status, "cancelled");
  assert.ok(lockFiles().length > 0);

  let failedOnce = false;
  const origUnlink = fs.unlinkSync;
  const unlinkMock = t.mock.method(fs, "unlinkSync", ((target: fs.PathLike) => {
    const file = String(target);
    if (!failedOnce && file.startsWith(locksDir) && file.endsWith(".lock")) {
      failedOnce = true;
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return origUnlink.call(fs, target);
  }) as typeof fs.unlinkSync);
  try {
    spawnWithPid = false;
    child2.kill("SIGKILL");
    await withTimeout(child2Closed, 4000, "retained-child2-close");
    for (let i = 0; i < 40 && (!failedOnce || lockFiles().length > 0); i++) await delay(100);
    assert.equal(failedOnce, true);
    assert.deepEqual(lockFiles(), []);
  } finally {
    unlinkMock.mock.restore();
  }
  const recovered2 = await manager.send({ cwd, conversationId: "unblocked-after-retry", message: "ok2", waitSeconds: 0 });
  assert.equal(recovered2.status, "running");
  lastCb.onExit({ exitCode: 0, signal: null });
  assert.equal((await manager.wait(recovered2.job_id, 5)).status, "completed");

  // Transient ownership-read error (EIO) in lock.release() keeps the retained entry scheduled until timer retries.
  const child3 = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const child3Closed = once(child3, "close");
  currentChildPid = child3.pid!;
  spawnWithPid = true;
  t.after(() => { try { child3.kill("SIGKILL"); } catch {} });
  const job3 = await manager.send({ cwd, conversationId: "retained-read-eio", message: "work3", waitSeconds: 0 });
  const cancelled3 = await manager.cancel(job3.job_id);
  assert.equal(cancelled3.status, "cancelled");
  assert.ok(lockFiles().length > 0);

  let readFailedOnce = false;
  const origReadFileSync = fs.readFileSync;
  const readMock = t.mock.method(fs, "readFileSync", ((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const file = typeof target === "string" ? target : "";
    if (!readFailedOnce && file.startsWith(locksDir) && file.endsWith(".lock")) {
      readFailedOnce = true;
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    }
    return (origReadFileSync as (...args: unknown[]) => unknown).call(fs, target, ...rest);
  }) as typeof fs.readFileSync);
  try {
    spawnWithPid = false;
    child3.kill("SIGKILL");
    await withTimeout(child3Closed, 4000, "retained-child3-close");
    for (let i = 0; i < 40 && (!readFailedOnce || lockFiles().length > 0); i++) await delay(100);
    assert.equal(readFailedOnce, true);
    assert.deepEqual(lockFiles(), []);
  } finally {
    readMock.mock.restore();
  }
});

test("orphan cancellation snapshots group members before SIGTERM and kills SIGTERM-ignoring descendants if leader exits first", {
  skip: process.platform === "win32" || (process.platform === "darwin" && !isDarwinNativeProbeAvailable()),
}, async (t) => {
  const f = managerFixture(t);
  const descFile = path.join(f.dir, "orphan-desc.pid");
  const leaderScript = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const desc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); process.send("ready"); setInterval(() => {}, 1000);'], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    desc.once("message", () => {
      fs.writeFileSync(${JSON.stringify(descFile)}, String(desc.pid));
      desc.disconnect();
      desc.unref();
    });
    process.on("SIGTERM", () => process.exit(0));
    setInterval(() => {}, 1000);
  `;
  const leader = spawn(process.execPath, ["-e", leaderScript], { detached: true, stdio: "ignore" });
  const leaderClosed = once(leader, "close");
  const leaderPid = leader.pid!;
  let descPid: number | undefined;
  t.after(() => {
    try { process.kill(-leaderPid, "SIGKILL"); } catch {}
    if (descPid) {
      try { process.kill(descPid, "SIGKILL"); } catch {}
    }
  });
  for (let i = 0; i < 60 && !fs.existsSync(descFile); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.existsSync(descFile), true, "descendant pid file must be written");
  descPid = Number(fs.readFileSync(descFile, "utf8"));
  assert.equal(isProcessAlive(descPid), true);

  const seed = await f.manager.send({ cwd: f.cwd, conversationId: "orphan-seed", message: "seed", waitSeconds: 0 });
  const seedMeta = f.store.getMeta(seed.job_id)!;
  await f.finish(seed);
  const leaderIdentity = readProcessIdentity(leaderPid);
  assert.ok(leaderIdentity);
  f.store.createRun({
    ...seedMeta,
    job_id: "orphan-leader-first",
    status: "running",
    owner_pid: process.pid,
    owner_identity: readProcessIdentity(process.pid),
    runner_pid: undefined,
    runner_identity: undefined,
    pid: leaderPid,
    pgid: leaderPid,
    pid_identity: leaderIdentity,
  }, "work");

  const other = new JobManager(f.config, f.store, f.bindings, f.registry, { skipOrphanScan: true });
  const [cancelled] = await withTimeout(
    Promise.all([other.cancel("orphan-leader-first"), leaderClosed]),
    8000,
    "orphan-leader-first-cancel",
  );
  assert.equal(cancelled.status, "cancelled");
  assert.equal(isProcessAlive(leaderPid), false);
  assert.equal(isProcessAlive(descPid), false);
  assert.equal(isProcessGroupAlive(leaderPid), false);
});

test("GenericExecDriver kill timer rechecks strict identity and spares PID after identity change during grace", {
  skip: process.platform !== "darwin" || !isDarwinNativeProbeAvailable(),
}, async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v21-driver-grace-")));
  const readyFile = path.join(dir, "ready");
  const sigtermFile = path.join(dir, "sigterm");
  let exited = false;
  let resolveExit!: (res: DriverExitResult) => void;
  const exitedPromise = new Promise<DriverExitResult>((resolve) => { resolveExit = resolve; });
  const driver = new GenericExecDriver({
    name: "grace-guard",
    command: process.execPath,
    args: ["-e", `const fs = require("node:fs"); process.on("SIGTERM", () => fs.writeFileSync(${JSON.stringify(sigtermFile)}, "1")); fs.writeFileSync(${JSON.stringify(readyFile)}, "1"); setInterval(() => {}, 1000);`],
  });
  const handle = driver.start({
    jobId: "driver-grace",
    kind: "send",
    cwd: dir,
    prompt: "",
    resume: false,
    permissionMode: "inherit",
    extraArgs: [],
  }, {
    onStdoutLine() {},
    onStderrChunk() {},
    onExit(res) {
      exited = true;
      resolveExit(res);
    },
  });
  const childPid = handle.pid!;
  t.after(async () => {
    setDarwinBackendForTests(undefined);
    try { process.kill(childPid, "SIGKILL"); } catch {}
    await withTimeout(exitedPromise, 4000, "driver-grace-cleanup").catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (let i = 0; i < 80 && !fs.existsSync(readyFile); i++) await delay(25);
  assert.equal(fs.existsSync(readyFile), true, "child must install SIGTERM handler");
  const initialId = readProcessIdentity(childPid);
  assert.ok(initialId);
  const [bootId, rawStart] = initialId.split(":");
  const parsedStart = Number(rawStart.replace(/^[us]/, ""));

  assert.equal(handle.cancel(250), true);
  for (let i = 0; i < 60 && !fs.existsSync(sigtermFile); i++) await delay(10);
  assert.equal(fs.existsSync(sigtermFile), true, "cancel must deliver SIGTERM before grace escalation");

  setDarwinBackendForTests({
    readBootId: () => bootId,
    queryNative: (kind, id) => {
      if (id !== childPid) return undefined;
      return kind === "process"
        ? { exists: true, pgid: childPid, state: "R", startUsec: parsedStart + 5_000_000 }
        : [];
    },
  });

  await delay(400);
  setDarwinBackendForTests(undefined);
  assert.equal(exited, false);
  assert.equal(isProcessAlive(childPid), true);

  process.kill(childPid, "SIGKILL");
  await withTimeout(exitedPromise, 4000, "driver-grace-exit");
});

test("detached cancellation cleans surviving descendants captured before SIGTERM even if runner publishes terminal status early", {
  skip: process.platform === "win32" || (process.platform === "darwin" && !isDarwinNativeProbeAvailable()),
}, async (t) => {
  const f = managerFixture(t);
  const descFile = path.join(f.dir, "detached-early-desc.pid");
  const runnerReadyFile = path.join(f.dir, "detached-early-runner.ready");
  const jobId = "detached-early-terminal";
  const jobDir = path.join(f.config.runsDir, jobId);
  const metaFile = path.join(jobDir, "meta.json");
  const summaryFile = path.join(jobDir, "summary.json");

  const leaderScript = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const desc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); process.send("ready"); setInterval(() => {}, 1000);'], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    desc.once("message", () => {
      fs.writeFileSync(${JSON.stringify(descFile)}, String(desc.pid));
      desc.disconnect();
      desc.unref();
    });
    setInterval(() => {}, 1000);
  `;
  const leader = spawn(process.execPath, ["-e", leaderScript], { detached: true, stdio: "ignore" });
  const leaderPid = leader.pid!;
  let descPid: number | undefined;
  let runnerPid: number | undefined;
  t.after(() => {
    try { process.kill(-leaderPid, "SIGKILL"); } catch {}
    if (descPid) {
      try { process.kill(descPid, "SIGKILL"); } catch {}
    }
    if (runnerPid) {
      try { process.kill(runnerPid, "SIGKILL"); } catch {}
    }
  });

  for (let i = 0; i < 60 && !fs.existsSync(descFile); i++) await delay(50);
  assert.equal(fs.existsSync(descFile), true, "descendant pid file must exist");
  descPid = Number(fs.readFileSync(descFile, "utf8"));
  const leaderIdentity = readProcessIdentity(leaderPid);
  assert.ok(leaderIdentity);

  const seed = await f.send({ conversationId: "detached-early-seed", message: "seed" });
  const seedMeta = f.store.getMeta(seed.job_id)!;
  await f.finish(seed);

  const runnerScript = `
    const fs = require("node:fs");
    process.on("SIGTERM", () => {
      try { process.kill(${leaderPid}, "SIGKILL"); } catch {}
      const meta = JSON.parse(fs.readFileSync(${JSON.stringify(metaFile)}, "utf8"));
      const now = new Date().toISOString();
      meta.status = "cancelled";
      meta.finished_at = now;
      meta.updated_at = now;
      meta.error = "Runner cancelled before descendants exited";
      fs.writeFileSync(${JSON.stringify(metaFile)}, JSON.stringify(meta));
      fs.writeFileSync(${JSON.stringify(summaryFile)}, JSON.stringify({
        job_id: meta.job_id,
        status: "cancelled",
        worker: meta.worker,
        kind: meta.kind,
        cwd: meta.cwd,
        error: meta.error,
      }));
      process.exit(0);
    });
    fs.writeFileSync(${JSON.stringify(runnerReadyFile)}, "ready");
    setInterval(() => {}, 1000);
  `;
  const runner = spawn(process.execPath, ["-e", runnerScript], { detached: true, stdio: "ignore" });
  runnerPid = runner.pid!;
  const runnerClosed = once(runner, "close");
  for (let i = 0; i < 60 && !fs.existsSync(runnerReadyFile); i++) await delay(50);
  assert.equal(fs.existsSync(runnerReadyFile), true, "runner must install SIGTERM handler");
  const runnerIdentity = readProcessIdentity(runnerPid);
  assert.ok(runnerIdentity);

  f.store.createRun({
    ...seedMeta,
    job_id: jobId,
    status: "running",
    owner_pid: runnerPid,
    owner_identity: runnerIdentity,
    runner_pid: runnerPid,
    runner_identity: runnerIdentity,
    pid: leaderPid,
    pgid: leaderPid,
    pid_identity: leaderIdentity,
  }, "work");

  const other = new JobManager(f.config, f.store, f.bindings, f.registry, { skipOrphanScan: true });
  const [cancelled] = await withTimeout(
    Promise.all([other.cancel(jobId), runnerClosed]),
    8000,
    "detached-early-terminal-cancel",
  );
  assert.equal(cancelled.status, "cancelled");
  assert.equal(isProcessAlive(leaderPid), false);
  assert.equal(isProcessAlive(descPid), false);
  assert.equal(isProcessGroupAlive(leaderPid), false);
});

test("forceKillProcessGroup strict mode skips PID fallback when group signal fails and PID identity mismatches", {
  skip: process.platform !== "darwin",
}, (t) => {
  const leaderPid = 444_444;
  const memberPid = 444_445;
  const sigkilledTargets: number[] = [];
  setDarwinBackendForTests({
    readBootId: () => "1700000001",
    queryNative: (kind, id) => {
      if (id === process.pid) {
        return kind === "process" ? { exists: true, pgid: process.pid, state: "R", startUsec: 1000 } : [];
      }
      if (id === leaderPid) {
        return kind === "process"
          ? { exists: true, pgid: leaderPid, state: "R", startUsec: 1_799_999_999_999 }
          : [{ pid: memberPid, pgid: leaderPid, state: "R", startUsec: 1_700_000_001_000_001 }];
      }
      if (id === memberPid) {
        return kind === "process" ? { exists: true, pgid: leaderPid, state: "R", startUsec: 1_700_000_001_000_001 } : [];
      }
      return undefined;
    },
  });
  const origKill = process.kill;
  const killMock = t.mock.method(process, "kill", ((target: number, sig?: string | number) => {
    if (target === -leaderPid && sig === 0) return true;
    if ((target === leaderPid || target === memberPid) && sig === 0) return true;
    if (sig === "SIGKILL" && target === -leaderPid) {
      sigkilledTargets.push(target);
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    }
    if (sig === "SIGKILL" && (target === leaderPid || target === memberPid)) {
      sigkilledTargets.push(target);
      return true;
    }
    return origKill.call(process, target, sig as never);
  }) as typeof process.kill);
  t.after(() => {
    killMock.mock.restore();
    setDarwinBackendForTests(undefined);
  });

  const sent = forceKillProcessGroup(leaderPid, {
    expectedIdentity: "1700000001:1700000001000000",
    strictIdentity: true,
    knownMembers: [{ pid: memberPid, identity: "1700000001:1700000001000001" }],
  });
  assert.equal(sent, true);
  assert.ok(sigkilledTargets.includes(-leaderPid));
  assert.ok(sigkilledTargets.includes(memberPid));
  assert.equal(sigkilledTargets.includes(leaderPid), false);
});

test("attached cancel returns strict refusal diagnostic without hanging under 1-second Darwin fallback", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v21-attached-refuse-")));
  const cwd = path.join(dir, "ws");
  fs.mkdirSync(cwd);
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
  });
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const readyFile = path.join(dir, "attached-ready");
  const driver = new GenericExecDriver({
    name: "codex",
    command: process.execPath,
    args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(readyFile)}, "1"); setInterval(() => {}, 1000);`],
  });
  registry.register(driver);
  const manager = new JobManager(config, store, bindings, registry, { skipOrphanScan: true });
  setDarwinBackendForTests({
    readBootId: () => "1700000001",
    queryNative: () => undefined,
  });
  let workerPid: number | undefined;
  t.after(async () => {
    setDarwinBackendForTests(undefined);
    if (workerPid) {
      try { process.kill(workerPid, "SIGKILL"); } catch {}
    }
    await manager.shutdown(100);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const job = await manager.send({ cwd, conversationId: "attached-1s-refuse", message: "work", waitSeconds: 0 });
  for (let i = 0; i < 80 && !fs.existsSync(readyFile); i++) await delay(25);
  workerPid = store.getMeta(job.job_id)?.pid;
  assert.ok(workerPid && isProcessAlive(workerPid));

  await assert.rejects(
    () => withTimeout(manager.cancel(job.job_id), 2500, "attached-cancel-refuse"),
    /1-second resolution/i,
  );
  assert.equal((manager.status(job.job_id) as JobBrief).status, "running");
  assert.equal(isProcessAlive(workerPid), true);

  process.kill(workerPid, "SIGKILL");
  const done = await manager.wait(job.job_id, 5);
  assert.equal(done.status, "failed");
});

test("attached finalization and orphan cancel clean captured descendants that moved groups via setsid after leader exit", {
  skip: process.platform !== "darwin" || !isDarwinNativeProbeAvailable(),
}, async (t) => {
  const pythonBin = [
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    "/Library/Developer/CommandLineTools/usr/bin/python3",
    "/Applications/Xcode.app/Contents/Developer/usr/bin/python3",
    "/Library/Frameworks/Python.framework/Versions/Current/bin/python3",
  ].find((candidate) => fs.existsSync(candidate));
  assert.ok(pythonBin, "Darwin native probe Python must exist");

  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v21-setsid-")));
  const cwd = path.join(dir, "ws");
  fs.mkdirSync(cwd);
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
  });
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const readyFile = path.join(dir, "setsid-desc.ready");
  const movedFile = path.join(dir, "setsid-desc.moved");
  const descPy = `
import os, signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
open(${JSON.stringify(readyFile)}, "w").write(str(os.getpid()))
def on_usr1(*_):
    os.setsid()
    open(${JSON.stringify(movedFile)}, "w").write(str(os.getpgrp()))
signal.signal(signal.SIGUSR1, on_usr1)
while True:
    time.sleep(1)
`;
  const leaderJs = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn(${JSON.stringify(pythonBin)}, ["-c", ${JSON.stringify(descPy)}], { stdio: "ignore" });
process.on("SIGTERM", () => {
  try { process.kill(child.pid, "SIGUSR1"); } catch {}
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !fs.existsSync(${JSON.stringify(movedFile)})) {}
  process.exit(0);
});
setInterval(() => {}, 1000);
`;
  registry.register(new GenericExecDriver({
    name: "codex",
    command: process.execPath,
    args: ["-e", leaderJs],
  }));
  const manager = new JobManager(config, store, bindings, registry, { skipOrphanScan: true });
  let descPid: number | undefined;
  let desc2Pid: number | undefined;
  let leader2Pid: number | undefined;
  t.after(async () => {
    setDarwinBackendForTests(undefined);
    for (const pid of [descPid, desc2Pid, leader2Pid]) {
      if (pid) try { process.kill(pid, "SIGKILL"); } catch {}
    }
    await manager.shutdown(100);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const attached = await manager.send({ cwd, conversationId: "setsid-attached", message: "work", waitSeconds: 0 });
  for (let i = 0; i < 80 && !fs.existsSync(readyFile); i++) await delay(25);
  assert.equal(fs.existsSync(readyFile), true, "setsid descendant must become ready");
  descPid = Number(fs.readFileSync(readyFile, "utf8"));
  const leaderPid = store.getMeta(attached.job_id)!.pid!;

  const cancelled = await withTimeout(manager.cancel(attached.job_id), 6000, "setsid-attached-cancel");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(fs.existsSync(movedFile), true, "descendant should have switched session via setsid");
  assert.equal(isProcessGroupAlive(leaderPid), false);
  assert.equal(isProcessAlive(descPid), false);

  // Orphan cancel path must also clean captured setsid descendant after original leader exits.
  const ready2 = path.join(dir, "setsid-orphan.ready");
  const moved2 = path.join(dir, "setsid-orphan.moved");
  const leader2Js = leaderJs
    .replaceAll(readyFile, ready2)
    .replaceAll(movedFile, moved2);
  const leader2 = spawn(process.execPath, ["-e", leader2Js], { detached: true, stdio: "ignore" });
  leader2Pid = leader2.pid!;
  const leader2Closed = once(leader2, "close");
  for (let i = 0; i < 80 && !fs.existsSync(ready2); i++) await delay(25);
  assert.equal(fs.existsSync(ready2), true);
  desc2Pid = Number(fs.readFileSync(ready2, "utf8"));
  const leader2Id = readProcessIdentity(leader2Pid);
  assert.ok(leader2Id);
  const seedMeta = store.getMeta(attached.job_id)!;
  store.createRun({
    ...seedMeta,
    job_id: "orphan-setsid-cancel",
    status: "running",
    owner_pid: process.pid,
    owner_identity: readProcessIdentity(process.pid),
    runner_pid: undefined,
    runner_identity: undefined,
    pid: leader2Pid,
    pgid: leader2Pid,
    pid_identity: leader2Id,
  }, "work");

  const orphanMgr = new JobManager(config, store, bindings, registry, { skipOrphanScan: true });
  const [orphanDone] = await withTimeout(
    Promise.all([orphanMgr.cancel("orphan-setsid-cancel"), leader2Closed]),
    8000,
    "setsid-orphan-cancel",
  );
  assert.equal(orphanDone.status, "cancelled");
  assert.equal(fs.existsSync(moved2), true);
  assert.equal(isProcessGroupAlive(leader2Pid), false);
  assert.equal(isProcessAlive(desc2Pid), false);

  // Even when the original group is dead and strict kill is denied, a live captured member retains locks until exit.
  const ready3 = path.join(dir, "setsid-lock.ready");
  const moved3 = path.join(dir, "setsid-lock.moved");
  const lockLeaderJs = leaderJs
    .replaceAll(readyFile, ready3)
    .replaceAll(movedFile, moved3)
    .replace("process.exit(0);", "setInterval(() => {}, 1000);");
  const leader3 = spawn(process.execPath, ["-e", lockLeaderJs], { detached: true, stdio: "ignore" });
  const leader3Pid = leader3.pid!;
  const leader3Closed = once(leader3, "close");
  let desc3Pid: number | undefined;
  let lockCb!: DriverCallbacks;
  const lockReg = new DriverRegistry();
  lockReg.register({
    name: "codex",
    capabilities: { resume: true, readOnly: true },
    checkHealth: async () => ({ ok: true, worker: "codex" }),
    takeoverCommand: (id) => `codex resume ${id}`,
    start(_req, cb) {
      lockCb = cb;
      cb.onSpawned?.(leader3Pid);
      return { pid: leader3Pid, cancel() {} };
    },
  });
  const lockMgr = new JobManager(config, store, bindings, lockReg, { skipOrphanScan: true });
  t.after(async () => {
    setDarwinBackendForTests(undefined);
    try { process.kill(-leader3Pid, "SIGKILL"); } catch {}
    if (desc3Pid) try { process.kill(desc3Pid, "SIGKILL"); } catch {}
    await lockMgr.shutdown(100);
  });
  const lockJob = await lockMgr.send({ cwd, conversationId: "setsid-retained-lock", message: "hold", waitSeconds: 0 });
  for (let i = 0; i < 80 && !fs.existsSync(ready3); i++) await delay(25);
  assert.equal(fs.existsSync(ready3), true);
  desc3Pid = Number(fs.readFileSync(ready3, "utf8"));
  const lockCancel = lockMgr.cancel(lockJob.job_id);
  process.kill(leader3Pid, "SIGTERM");
  for (let i = 0; i < 80 && !fs.existsSync(moved3); i++) await delay(25);
  assert.equal(fs.existsSync(moved3), true);
  process.kill(leader3Pid, "SIGKILL");
  await withTimeout(leader3Closed, 4000, "setsid-lock-leader-close");
  assert.equal(isProcessGroupAlive(leader3Pid), false);
  const realBootId = readProcessIdentity(process.pid)!.split(":")[0];
  setDarwinBackendForTests({ readBootId: () => realBootId, queryNative: () => undefined });
  lockCb.onExit({ exitCode: null, signal: "SIGTERM" });
  const lockCancelled = await lockCancel;
  assert.match(lockCancelled.error ?? "", /workspace lock retained/i);
  const locksDir = path.join(config.runsDir, ".locks");
  const activeLocks = () => fs.existsSync(locksDir)
    ? fs.readdirSync(locksDir).filter((name) => name.endsWith(".lock"))
    : [];
  assert.ok(activeLocks().length > 0);
  process.kill(desc3Pid, "SIGKILL");
  for (let i = 0; i < 40 && activeLocks().length > 0; i++) await delay(100);
  assert.deepEqual(activeLocks(), []);
});

test("Darwin attached cancel and shutdown share captured snapshots and run only one group probe each", {
  skip: process.platform !== "darwin" || !isDarwinNativeProbeAvailable(),
}, async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v21-probes-")));
  const cwd = path.join(dir, "ws");
  fs.mkdirSync(cwd);
  const config = loadConfig({
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"),
    COMMANDCODEX_DEFAULT_WAIT_SECONDS: "0",
  });
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const registry = new DriverRegistry();
  const readyA = path.join(dir, "probe-a.ready");
  const readyB = path.join(dir, "probe-b.ready");
  let readyPath = readyA;
  registry.register(new GenericExecDriver({
    name: "codex",
    command: process.execPath,
    args: ["-e", `require("node:fs").writeFileSync(process.env.READY_FILE, "1"); process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);`],
  }));
  const manager = new JobManager(config, store, bindings, registry, { skipOrphanScan: true });

  const selfId = readProcessIdentity(process.pid)!;
  const [bootId, selfStartRaw] = selfId.split(":");
  const selfStart = Number(selfStartRaw.replace(/^[us]/, ""));
  let groupProbeCount = 0;
  let currentWorkerPid = 0;
  let currentWorkerUsec = 0;
  t.after(async () => {
    setDarwinBackendForTests(undefined);
    await manager.shutdown(100);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sendWithReady = async (conv: string, file: string) => {
    readyPath = file;
    process.env.READY_FILE = file;
    const job = await manager.send({ cwd, conversationId: conv, message: "work", waitSeconds: 0 });
    for (let i = 0; i < 80 && !fs.existsSync(file); i++) await delay(25);
    assert.equal(fs.existsSync(file), true);
    const pid = store.getMeta(job.job_id)!.pid!;
    const id = readProcessIdentity(pid)!;
    return { job, pid, usec: Number(id.split(":")[1].replace(/^[us]/, "")) };
  };

  const installSpy = (pid: number, usec: number) => {
    currentWorkerPid = pid;
    currentWorkerUsec = usec;
    groupProbeCount = 0;
    setDarwinBackendForTests({
      readBootId: () => bootId,
      queryNative: (kind, id) => {
        if (kind === "group") {
          groupProbeCount++;
          if (id === currentWorkerPid) {
            return [{ pid: currentWorkerPid, pgid: currentWorkerPid, state: "R", startUsec: currentWorkerUsec }];
          }
          return [];
        }
        if (id === process.pid) return { exists: true, pgid: process.pid, state: "R", startUsec: selfStart };
        if (id === currentWorkerPid) {
          let alive = false;
          try { process.kill(currentWorkerPid, 0); alive = true; } catch (err) {
            alive = (err as NodeJS.ErrnoException).code === "EPERM";
          }
          return alive ? { exists: true, pgid: currentWorkerPid, state: "R", startUsec: currentWorkerUsec } : { exists: false };
        }
        return { exists: false };
      },
    });
  };

  try {
    const a = await sendWithReady("probe-cancel", readyPath);
    installSpy(a.pid, a.usec);
    const doneA = await withTimeout(manager.cancel(a.job.job_id), 4000, "probe-attached-cancel");
    assert.equal(doneA.status, "cancelled");
    assert.equal(groupProbeCount, 1);

    setDarwinBackendForTests(undefined);
    const b = await sendWithReady("probe-shutdown", readyB);
    installSpy(b.pid, b.usec);
    await withTimeout(manager.shutdown(1000), 4000, "probe-shutdown");
    assert.equal(groupProbeCount, 1);
  } finally {
    delete process.env.READY_FILE;
  }
});
