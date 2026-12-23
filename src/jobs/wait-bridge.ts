import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultWaitDir } from "../config.js";
import { shellQuote } from "../drivers/shell-quote.js";
import { projectBriefForMcp } from "./projection.js";
import type { JobBrief, JobMeta } from "../types.js";

const HEARTBEAT_INTERVAL_MS = 10_000;
const HEARTBEAT_TTL_MS = 60_000;
const HEARTBEAT_NAME = /^supervisor-\d+\.hb$/;

export interface WaitRunningContext {
  timeout_seconds?: number;
  deadline_at?: number;
  verify_step?: string;
  files_touched_count?: number;
  command_started_at?: number;
  command_repeat_count?: number;
  command_repeat_since?: number;
}

const WAIT_SCRIPT = `import fs from "node:fs";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("./", import.meta.url));
const jobs = root + "jobs/";
const waitersDir = root + "waiters/";
const args = process.argv.slice(2);
const pretty = args.includes("--pretty");
const quietHb = args.includes("--quiet-hb");
let jobId, timeout;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--pretty" || arg === "--quiet-hb") continue;
  if (arg === "--timeout") { timeout = Number(args[++i]); continue; }
  if (arg.startsWith("--timeout=")) { timeout = Number(arg.slice(10)); continue; }
  if (jobId === undefined) jobId = arg;
  else { jobId = ""; break; }
}
const jobFile = jobs + jobId + ".json";
let waiterFile, lastWaiterTouch = 0;
const finish = (code, record) => {
  try { if (waiterFile) fs.unlinkSync(waiterFile); } catch {}
  const out = JSON.stringify(record, null, pretty ? 2 : undefined);
  fs.writeSync(1, out + "\\n");
  process.exit(code);
};
if (!/^[A-Za-z0-9_-]+$/.test(jobId ?? "") || (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)))
  finish(1, { error: "Usage: wait.mjs <jobId> [--timeout <positive seconds>] [--pretty] [--quiet-hb]" });
const started = Date.now();
waiterFile = waitersDir + jobId + "-" + process.pid + ".json";
try {
  fs.mkdirSync(waitersDir, { recursive: true, mode: 0o700 });
  const waiterTmp = waiterFile + ".tmp";
  fs.writeFileSync(waiterTmp, JSON.stringify({ job_id: jobId, pid: process.pid, started_at: started }), { mode: 0o600 });
  fs.renameSync(waiterTmp, waiterFile);
  lastWaiterTouch = started;
} catch {}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    try { if (waiterFile) fs.unlinkSync(waiterFile); } catch {}
    process.exit(128);
  });
}
let seen = false, lastOwnerCheck = -Infinity, lastProgress = started, lastPhase, lastKey, owner, missingSince;
let lastVerifyStep, timeoutWarned = false, parseErrorSince, parseRetry, missingRetry, ownerRetry, runningRecord, lastVersion;
const readRecord = () => JSON.parse(fs.readFileSync(jobFile, "utf8"));
const recordVersion = () => {
  try {
    const { ino, size, mtimeNs, ctimeNs } = fs.statSync(jobFile, { bigint: true });
    return ino + ":" + size + ":" + mtimeNs + ":" + ctimeNs;
  } catch { return undefined; }
};
const checkOwner = (scheduled = false) => {
  if (!owner || (!scheduled && Date.now() - lastOwnerCheck < 2000)) return;
  lastOwnerCheck = Date.now();
  clearTimeout(ownerRetry);
  let error;
  if (typeof owner.heartbeat_file === "string" && /^[A-Za-z0-9._-]+$/.test(owner.heartbeat_file)) {
    const ttl = Number.isFinite(owner.heartbeat_ttl_ms) && owner.heartbeat_ttl_ms > 0 ? owner.heartbeat_ttl_ms : 60000;
    let remaining = -1;
    try { remaining = fs.statSync(root + owner.heartbeat_file).mtimeMs + ttl - Date.now(); } catch {}
    if (remaining < 0) error = "Supervisor heartbeat expired (process may have exited or suspended)";
    else ownerRetry = setTimeout(() => checkOwner(true), Math.min(remaining + 1, 60000));
  } else if (Number.isInteger(owner.owner_pid) && owner.owner_pid > 0) {
    try { process.kill(owner.owner_pid, 0); }
    catch (err) {
      if (err.code === "ESRCH") error = "Supervisor process exited before job finished";
    }
  }
  if (error) {
    try {
      const record = readRecord();
      if (record.status !== "running") finish(0, record.brief ?? record);
      if (record.owner_pid !== owner.owner_pid || record.heartbeat_file !== owner.heartbeat_file) {
        lastOwnerCheck = -Infinity;
        setImmediate(tick);
        return;
      }
    } catch {}
    finish(2, { job_id: jobId, status: "orphaned", error });
  }
};
const deadline = (record) => Number.isFinite(record.deadline_at) ? record.deadline_at
  : record.timeout_seconds > 0 && Number.isFinite(record.started_at) ? record.started_at + record.timeout_seconds * 1000 : NaN;
const timeoutWarningRemaining = (record, now) => {
  const timeoutSec = Number.isFinite(record.timeout_seconds) && record.timeout_seconds > 0 ? record.timeout_seconds : 0;
  const remainingSec = Math.max(0, Math.ceil((deadline(record) - now) / 1000));
  const warnWindow = Math.min(600, Math.floor(timeoutSec * 0.2));
  return remainingSec <= warnWindow ? remainingSec : 0;
};
const reportProgress = (record, now) => {
  const phase = record.phase ?? "-";
  const verifyStep = typeof record.verify_step === "string" ? record.verify_step : "";
  const filesTouched = Number.isInteger(record.files_touched_count) && record.files_touched_count > 0 ? record.files_touched_count : 0;
  const remainingSec = timeoutWarningRemaining(record, now);
  const nearTimeout = remainingSec > 0;
  const phaseUrgent = record.phase !== lastPhase && ["reconnecting", "finalizing"].includes(record.phase);
  const verifyMilestone = phase === "verifying" && (lastPhase !== "verifying" || verifyStep && verifyStep !== lastVerifyStep);
  const timeoutMilestone = nearTimeout && !timeoutWarned;
  const urgent = phaseUrgent || verifyMilestone || timeoutMilestone;
  lastPhase = record.phase;
  lastVerifyStep = verifyStep;
  if (timeoutMilestone) timeoutWarned = true;
  if (!urgent && now - lastProgress < 60000) return;
  lastProgress = now;
  const cmdElapsedSec = Number.isFinite(record.command_started_at)
    ? Math.max(0, Math.floor((now - record.command_started_at) / 1000)) : 0;
  const repeatCount = Number.isInteger(record.command_repeat_count) ? record.command_repeat_count : 0;
  const repeatElapsedSec = Number.isFinite(record.command_repeat_since)
    ? Math.max(0, Math.floor((now - record.command_repeat_since) / 1000)) : 0;
  const elapsedSec = Math.max(0, Math.floor((now - (record.started_at ?? started)) / 1000));
  const act = String(record.current_activity ?? "").replace(/\\s+/g, " ").slice(0, 120).replace(/[\\uD800-\\uDBFF]$/, "");
  const reconnects = record.reconnect_count ?? 0;
  const key = phase + "\\0" + act + "\\0" + reconnects + "\\0" + verifyStep + "\\0" + filesTouched;
  const isFull = urgent || key !== lastKey;
  const reconnectText = reconnects > 0 ? " reconnects=" + reconnects : "";
  const filesText = filesTouched > 0 ? " files=" + filesTouched : "";
  const verifyTag = !isFull && verifyStep ? " verify=" + verifyStep : "";
  const activityAt = typeof record.last_activity_at === "string" ? Date.parse(record.last_activity_at) : NaN;
  const notes = [];
  let hasAlert = false;
  if (cmdElapsedSec >= 600) { hasAlert = true; notes.push("same cmd " + Math.floor(cmdElapsedSec / 60) + "m"); }
  if (repeatCount >= 5 || repeatCount >= 3 && repeatElapsedSec >= 300) {
    hasAlert = true;
    notes.push("repeated x" + repeatCount + (repeatElapsedSec >= 60 ? " over " + Math.floor(repeatElapsedSec / 60) + "m" : ""));
  }
  if (nearTimeout) { hasAlert = true; notes.push("timeout in " + (remainingSec >= 120 ? Math.ceil(remainingSec / 60) + "m" : remainingSec + "s")); }
  if (!phaseUrgent && Number.isFinite(activityAt)) {
    const idleSec = Math.max(0, Math.floor((now - activityAt) / 1000));
    if (idleSec >= 600) { hasAlert = true; notes.push("idle " + idleSec + "s; possible stall"); }
    else if (key === lastKey) notes.push("idle " + idleSec + "s");
  }
  if (quietHb && !isFull && !hasAlert) { lastKey = key; return; }
  const line = isFull
    ? "[commandcodex] " + elapsedSec + "s phase=" + phase + reconnectText + filesText + (act ? " " + act : "")
    : "[hb] " + elapsedSec + "s " + phase + reconnectText + verifyTag + filesText;
  fs.writeSync(2, line + (notes.length ? " (" + notes.join("; ") + ")" : "") + "\\n");
  lastKey = key;
};
const tick = (fromWatcher = false) => {
  const version = recordVersion();
  if (fromWatcher && version !== undefined && version === lastVersion) return;
  const now = Date.now();
  try {
    const record = readRecord();
    lastVersion = version;
    parseErrorSince = undefined;
    clearTimeout(parseRetry);
    clearTimeout(missingRetry);
    seen = true;
    if (owner?.owner_pid !== record.owner_pid || owner?.heartbeat_file !== record.heartbeat_file) lastOwnerCheck = -Infinity;
    owner = { heartbeat_file: record.heartbeat_file, heartbeat_ttl_ms: record.heartbeat_ttl_ms, owner_pid: record.owner_pid };
    missingSince = undefined;
    if (record.status !== "running") finish(0, record.brief ?? record);
    runningRecord = record;
    pollForUpdates();
    reportProgress(record, now);
    checkOwner();
  } catch (err) {
    lastVersion = undefined;
    runningRecord = undefined;
    if (err instanceof SyntaxError) {
      parseErrorSince ??= now;
      const retryMs = 2000 - (now - parseErrorSince);
      if (retryMs <= 0) finish(1, { job_id: jobId, error: err.message });
      clearTimeout(parseRetry);
      parseRetry = setTimeout(tick, retryMs);
    } else if (err.code !== "ENOENT") {
      finish(1, { job_id: jobId, error: err.message });
    } else {
      parseErrorSince = undefined;
      clearTimeout(parseRetry);
      if (seen) {
        missingSince ??= now;
        checkOwner();
        if (now - missingSince >= 5000) finish(1, { job_id: jobId, error: "Job file disappeared while waiting" });
      }
      clearTimeout(missingRetry);
      missingRetry = setTimeout(tick, Math.max(1, 5000 - (now - (missingSince ?? started))));
    }
  }
  if (!seen && parseErrorSince === undefined && now - started >= 5000) finish(1, { job_id: jobId, error: "Job file did not appear within 5s" });
  if (timeout !== undefined && Date.now() - started >= timeout * 1000) finish(124, { job_id: jobId, status: "timed_out", error: "Wait timed out; job may still be running (check worker_status or worker_wait)" });
};
let watched = false, poll, interval;
const pollForUpdates = () => {
  const fast = runningRecord && (runningRecord.phase === "finalizing" || deadline(runningRecord) - Date.now() <= 10000);
  const next = fast ? 300 : watched ? 10000 : 500;
  if (interval === next) return;
  interval = next;
  clearInterval(poll);
  poll = setInterval(tick, interval);
};
try {
  const watcher = fs.watch(jobs, (_event, name) => { if (!name || name === jobId + ".json") tick(true); });
  watcher.on("error", () => { watcher.close(); watched = false; pollForUpdates(); tick(); });
  watched = true;
} catch {}
pollForUpdates();
setInterval(() => {
  if (!runningRecord) return;
  pollForUpdates();
  const now = Date.now();
  if (waiterFile && now - lastWaiterTouch >= 10000) {
    try { const t = new Date(now); fs.utimesSync(waiterFile, t, t); lastWaiterTouch = now; } catch {}
  }
  if (now - lastProgress >= 60000 || (!timeoutWarned && timeoutWarningRemaining(runningRecord, now) > 0)) tick();
}, 1000);
if (timeout !== undefined) setTimeout(tick, Math.min(Math.ceil(timeout * 1000) + 1, 2147483647));
tick();
`;

let lastCleanup = -Infinity;

function readWaitRecord(waitDir: string, jobId: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(jobId)) return undefined;
  try {
    const file = path.join(waitDir, "jobs", jobId + ".json");
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    if (record?.job_id === jobId && typeof record.status === "string") return record;
  } catch { return undefined; }
}

export function readTerminalWaitBrief(waitDir: string, jobId: string): JobBrief | undefined {
  const record = readWaitRecord(waitDir, jobId);
  if (record && record.status !== "running") return record.brief ?? record;
}

export function isJobHeartbeatAlive(waitDir: string, jobId: string): boolean {
  const record = readWaitRecord(waitDir, jobId);
  if (record?.status !== "running" || typeof record.heartbeat_file !== "string" || !HEARTBEAT_NAME.test(record.heartbeat_file)) return false;
  const ttl = record.heartbeat_ttl_ms;
  try {
    const { mtimeMs } = fs.statSync(path.join(waitDir, record.heartbeat_file));
    return Date.now() - mtimeMs <= (Number.isFinite(ttl) && ttl > 0 ? ttl : HEARTBEAT_TTL_MS);
  } catch { return false; }
}

/** Shared /tmp completion records readable by a sandboxed host task across PID namespaces. */
export class WaitBridge {
  private readonly waitDir: string;
  private readonly jobsDir: string;
  private readonly waitersDir: string;
  private readonly scriptPath: string;
  private readonly hbFile: string;
  private readonly hbPath: string;
  private readonly quietHb: boolean;
  private readonly runningIds = new Set<string>();
  private hbTimer?: NodeJS.Timeout;
  private ready = false;

  constructor(waitDir = defaultWaitDir(), options?: { quietHb?: boolean }) {
    this.waitDir = waitDir;
    this.quietHb = options?.quietHb === true;
    this.jobsDir = path.join(waitDir, "jobs");
    this.waitersDir = path.join(waitDir, "waiters");
    this.scriptPath = path.join(waitDir, "wait.mjs");
    this.hbFile = `supervisor-${process.pid}.hb`;
    this.hbPath = path.join(waitDir, this.hbFile);
    try {
      const resolved = path.resolve(waitDir);
      const created = fs.mkdirSync(waitDir, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(waitDir);
      const wrongOwner = typeof process.getuid === "function" && stat.uid !== process.getuid();
      const sharedRoot = resolved === path.parse(resolved).root || resolved === path.resolve(os.tmpdir()) || resolved === "/tmp" || (stat.mode & 0o1000) !== 0;
      if (!stat.isDirectory() || (!created && (wrongOwner || sharedRoot))) {
        throw new Error(`Wait directory must be a private, owned directory: ${waitDir}`);
      }
      fs.chmodSync(waitDir, 0o700);
      fs.mkdirSync(this.jobsDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(this.waitersDir, { recursive: true, mode: 0o700 });
      this.atomicWrite(this.scriptPath, WAIT_SCRIPT);
      this.ready = true;
    } catch (err) { console.error("[commandcodex] wait bridge setup failed:", err); }
  }

  awaitCommand(jobId: string): string | undefined {
    if (!this.ready) return undefined;
    const base = `${shellQuote(process.execPath)} ${shellQuote(this.scriptPath)} ${shellQuote(jobId)}`;
    return this.quietHb ? `${base} --quiet-hb` : base;
  }

  hasRunningRecord(jobId: string): boolean {
    return this.ready && readWaitRecord(this.waitDir, jobId)?.status === "running";
  }

  writeRunning(meta: JobMeta, ctx?: WaitRunningContext): void {
    if (!this.ready) return;
    this.runningIds.add(meta.job_id);
    this.ensureHeartbeat();
    this.write(meta.job_id, { job_id: meta.job_id, status: "running", owner_pid: process.pid,
      heartbeat_file: this.hbFile, heartbeat_ttl_ms: HEARTBEAT_TTL_MS,
      started_at: Date.parse(meta.created_at), reconnect_count: meta.reconnect_count,
      phase: meta.phase, current_activity: meta.current_activity, last_activity_at: meta.last_activity_at,
      updated_at: meta.updated_at, ...ctx });
  }

  /** Pre-seed a detached runner's heartbeat and bridge record before the runner finishes booting. */
  writeDetachedRunning(meta: JobMeta, runnerPid: number, ctx?: WaitRunningContext): void {
    if (!this.ready) return;
    const hbFile = `supervisor-${runnerPid}.hb`;
    const hbPath = path.join(this.waitDir, hbFile);
    try { fs.writeFileSync(hbPath, `${Date.now()}\n`, { mode: 0o600 }); }
    catch (err) { console.error("[commandcodex] detached wait bridge heartbeat seed failed:", err); }
    this.write(meta.job_id, { job_id: meta.job_id, status: "running", owner_pid: runnerPid,
      heartbeat_file: hbFile, heartbeat_ttl_ms: HEARTBEAT_TTL_MS,
      started_at: Date.parse(meta.created_at), reconnect_count: meta.reconnect_count,
      phase: meta.phase, current_activity: meta.current_activity, last_activity_at: meta.last_activity_at,
      updated_at: meta.updated_at, ...ctx });
    this.runningIds.delete(meta.job_id);
    if (!this.runningIds.size) this.stopHeartbeat(false);
  }

  writeTerminal(brief: JobBrief): void {
    if (!this.ready) return;
    this.runningIds.delete(brief.job_id);
    if (!this.runningIds.size) this.stopHeartbeat(false);
    this.write(brief.job_id, { job_id: brief.job_id, status: brief.status, owner_pid: process.pid,
      finished_at: new Date().toISOString(), brief: projectBriefForMcp(brief, "compact") });
  }

  close(): void {
    if (!this.ready) return;
    this.runningIds.clear();
    this.stopHeartbeat(true);
  }

  private touchHeartbeat(): void {
    try { fs.writeFileSync(this.hbPath, `${Date.now()}\n`, { mode: 0o600 }); }
    catch (err) { console.error("[commandcodex] wait bridge heartbeat failed:", err); }
  }

  private ensureHeartbeat(): void {
    if (this.hbTimer) return;
    this.touchHeartbeat();
    this.hbTimer = setInterval(() => this.touchHeartbeat(), HEARTBEAT_INTERVAL_MS);
    this.hbTimer.unref();
  }

  private stopHeartbeat(unlinkFile: boolean): void {
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = undefined;
    }
    if (unlinkFile) {
      try { fs.unlinkSync(this.hbPath); } catch { /* Best-effort cleanup. */ }
    }
  }

  private atomicWrite(file: string, content: string): void {
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, content, { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  private write(jobId: string, record: unknown): void {
    try {
      this.atomicWrite(path.join(this.jobsDir, `${jobId}.json`), JSON.stringify(record));
      if (Date.now() - lastCleanup < 3600_000) return;
      lastCleanup = Date.now();
      for (const name of fs.readdirSync(this.jobsDir)) {
        const id = name.slice(0, -5);
        if (!name.endsWith(".json") || this.runningIds.has(id)) continue;
        const file = path.join(this.jobsDir, name);
        try {
          if (Date.now() - fs.statSync(file).mtimeMs > 86400_000 &&
              readTerminalWaitBrief(this.waitDir, id)) fs.unlinkSync(file);
        } catch { /* Ignore concurrent cleanup races. */ }
      }
      for (const name of fs.readdirSync(this.waitDir)) {
        if (!HEARTBEAT_NAME.test(name) || name === this.hbFile) continue;
        const file = path.join(this.waitDir, name);
        try {
          if (Date.now() - fs.statSync(file).mtimeMs > 86400_000) fs.unlinkSync(file);
        } catch { /* Ignore concurrent cleanup races. */ }
      }
      try {
        for (const name of fs.readdirSync(this.waitersDir)) {
          if (!name.endsWith(".json") && !name.endsWith(".tmp")) continue;
          const file = path.join(this.waitersDir, name);
          try {
            if (Date.now() - fs.statSync(file).mtimeMs > 86400_000) fs.unlinkSync(file);
          } catch { /* Ignore concurrent cleanup races. */ }
        }
      } catch { /* Ignore missing waiters directory. */ }
    } catch (err) { console.error("[commandcodex] wait bridge write failed:", err); }
  }
}
