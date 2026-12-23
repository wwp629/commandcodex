import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { StringDecoder } from "node:string_decoder";
import { resolveGitRootSync } from "../git/inspector.js";
import { activityFields } from "../jobs/activity.js";
import { isJobHeartbeatAlive, readTerminalWaitBrief } from "../jobs/wait-bridge.js";
import { buildAugmentedEnv, defaultWaitDir, loadRolesConfig, readCodexConfigDefaults, saveRoleConfig, saveRolePreset, useRolePreset, WORKER_ROLES } from "../config.js";
import type { DriverRegistry } from "../drivers/driver.js";
import { JsonlStreamParser } from "../drivers/jsonl-parser.js";
import { createDriverRegistry } from "../drivers/registry.js";
import { BindingStore } from "../store/binding-store.js";
import { isDarwinNativeProbeAvailable, isProcessAlive, isProcessGroupAlive } from "../store/process-identity.js";
import { RunStore, aggregateConversationUsage, historyRow } from "../store/run-store.js";
import type { AppConfig, ConversationUsageStats, JobBrief, JobMeta, ParsedEvent, PermissionMode, ReasoningEffort, SessionBinding, WorkerRole } from "../types.js";

const execFileAsync = promisify(execFile);

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
};

function color(c: string, text: string, useColor: boolean): string {
  return useColor ? `${c}${text}${ANSI.reset}` : text;
}

function formatEventLine(ev: ParsedEvent, useColor: boolean, worker: string): string | undefined {
  switch (ev.kind) {
    case "thread_started":
      return color(
        ANSI.cyan,
        `[session] ${ev.sessionId ?? "started"}`,
        useColor,
      );
    case "turn_started":
      return color(ANSI.dim, "[turn] started", useColor);
    case "turn_completed": {
      const u = ev.usage;
      const usageStr = u
        ? ` (in=${u.input_tokens ?? "?"}, cached=${u.cached_input_tokens ?? "?"}, out=${u.output_tokens ?? "?"})`
        : "";
      return color(ANSI.green, `[turn] completed${usageStr}`, useColor);
    }
    case "turn_failed":
    case "error":
      return color(ANSI.red, `[error] ${ev.text ?? "unknown error"}`, useColor);
    case "warning":
      return ev.text ? color(ANSI.yellow, `[warning] ${ev.text}`, useColor) : undefined;
    case "reasoning": {
      const preview = ev.text?.replace(/\s+/g, " ").slice(0, 220).replace(/[\uD800-\uDBFF]$/, "");
      return ev.text
        ? color(ANSI.magenta, `[thinking] ${preview}`, useColor)
        : undefined;
    }
    case "command": {
      if (!ev.command) return undefined;
      const status =
        ev.exitCode !== undefined ? ` -> exit ${ev.exitCode}` : ` (${ev.status ?? "running"})`;
      return color(ANSI.yellow, `[cmd] ${ev.command}${status}`, useColor);
    }
    case "mcp_tool_call":
      return color(ev.status === "failed" ? ANSI.red : ANSI.yellow,
        `[mcp] ${ev.tool ?? "tool"}${ev.status ? ` (${ev.status})` : ""}${ev.text ? `: ${ev.text}` : ""}`, useColor);
    case "file_change":
      return ev.files?.length
        ? color(ANSI.cyan, `[file] ${ev.files.join(", ")}`, useColor)
        : undefined;
    case "agent_message":
      return ev.text
        ? `${color(ANSI.green + ANSI.bold, `[${worker}]`, useColor)} ${ev.text}`
        : undefined;
    case "raw":
      return ev.text ? color(ANSI.dim, ev.text, useColor) : undefined;
    case "unknown":
      return ev.text ? color(ANSI.dim, `[event] ${ev.text}`, useColor) : undefined;
  }
}

export function formatUsage(stats: ConversationUsageStats): string {
  const rate = stats.cache_hit_rate === null ? "--" : `${(stats.cache_hit_rate * 100).toFixed(1)}%`;
  return `tokens=${stats.total_input_tokens + stats.total_output_tokens} (in=${stats.total_input_tokens}, out=${stats.total_output_tokens}) cache=${rate}`;
}

export function formatWatchHud(meta: JobMeta, usage: ConversationUsageStats): string {
  return `[hud] session=${meta.session_id ?? "-"} turn=${meta.turn_number} permission=${meta.permission_mode} effort=${meta.reasoning_effort ?? "default"}${meta.model ? ` model=${meta.model}` : ""} phase=${meta.phase ?? "-"} reconnects=${meta.reconnect_count ?? 0} ${formatUsage(usage)}`;
}

function isTerminalStatus(status: JobMeta["status"]): boolean {
  return status !== "running";
}

function isRunningMetaAlive(meta: JobMeta, waitDir: string): boolean {
  if (readTerminalWaitBrief(waitDir, meta.job_id)) return false;
  if (!meta.owner_pid && !meta.pid && Date.now() - Date.parse(meta.created_at) < 5000) return true;
  return isProcessAlive(meta.owner_pid, meta.owner_identity) || isProcessAlive(meta.pid, meta.pid_identity) ||
    isProcessGroupAlive(meta.pgid ?? meta.pid, meta.pid_identity) || isJobHeartbeatAlive(waitDir, meta.job_id);
}

export interface WatchOptions {
  bell?: boolean;
  once?: boolean;
  conversationId?: string;
  pollIntervalMs?: number;
}

/** A single outer lifecycle follows every unseen turn in one conversation. */
export async function runWatch(
  config: AppConfig,
  explicitJobId?: string,
  registry: DriverRegistry = createDriverRegistry(config),
  options: WatchOptions = {},
): Promise<number> {
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const useColor = Boolean(process.stdout.isTTY);
  const waitDir = config.waitDir ?? defaultWaitDir();
  let conversationId = options.conversationId?.trim() || undefined;
  const initialRuns = store.queryRuns({ conversationId, limit: Infinity });
  const initial = explicitJobId ? store.getMeta(explicitJobId)
    : initialRuns.find((meta) => meta.status === "running") ?? initialRuns[0];
  if (explicitJobId && !initial) {
    console.error(`Job "${explicitJobId}" not found in ${config.runsDir}`);
    return 1;
  }
  if (initial && conversationId && initial.conversation_id !== conversationId) {
    console.error("The selected job belongs to another conversation");
    return 1;
  }
  conversationId ??= initial?.conversation_id;
  let cachedConversation = conversationId;
  let historicalMetas = initialRuns.filter((meta) =>
    meta.conversation_id === conversationId && meta.status !== "running");
  let lastRunEntries: string | undefined;
  const seen = new Set<string>();
  if (initial) {
    const index = initialRuns.findIndex((meta) => meta.job_id === initial.job_id);
    for (const older of initialRuns.slice(index + 1)) seen.add(older.job_id);
  }
  let nextInitial = initial;
  let current: { meta: JobMeta; parser: JsonlStreamParser; decoder: StringDecoder; offset: number; activity: string; hud: string } | undefined;
  let waiting = false;

  return new Promise<number>((resolve) => {
    let stopped = false;
    let watcher: fs.FSWatcher | undefined;
    let watcherFailed = false;
    let pollTimer: NodeJS.Timeout | undefined;
    let statusVisible = false;
    const clearStatus = () => {
      if (statusVisible) { process.stdout.write("\r\x1b[2K"); statusVisible = false; }
    };
    const log = (line: string) => { clearStatus(); console.log(line); };
    const stop = (code = 0) => {
      if (stopped) return;
      stopped = true;
      clearStatus();
      clearInterval(pollTimer);
      watcher?.close();
      process.off("SIGINT", detach);
      resolve(code);
    };
    const detach = () => {
      log(color(ANSI.dim, "\nDetached from watch; worker continues running.", useColor));
      stop();
    };
    const printEvents = (events: ParsedEvent[]) => {
      for (const event of events) {
        const line = formatEventLine(event, useColor, current!.meta.worker);
        if (line) log(line);
      }
    };
    const drain = () => {
      if (!current) return;
      const file = store.artifactPath(current.meta.job_id, "events.jsonl");
      let fd: number;
      try { fd = fs.openSync(file, "r"); }
      catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return; throw err; }
      try {
        const size = fs.fstatSync(fd).size;
        if (size < current.offset) {
          current.offset = 0;
          current.parser = new JsonlStreamParser();
          current.decoder = new StringDecoder("utf8");
        }
        const buffer = Buffer.alloc(Math.min(64 * 1024, Math.max(0, size - current.offset)));
        while (current.offset < size) {
          const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - current.offset), current.offset);
          if (!read) break;
          current.offset += read;
          printEvents(current.parser.push(current.decoder.write(buffer.subarray(0, read))));
        }
      } finally { fs.closeSync(fd); }
    };
    const tick = () => {
      if (stopped) return;
      try {
        if (!watcher && !watcherFailed && fs.existsSync(config.runsDir)) {
          try {
            watcher = fs.watch(config.runsDir, tick);
            watcher.on("error", () => {
              watcher?.close();
              watcher = undefined;
              watcherFailed = true; // Polling also observes changes inside run subdirectories.
            });
          } catch { watcherFailed = true; }
        }
        for (let transitions = 0; transitions < 100 && !stopped; transitions++) {
          if (!current) {
            const entries = fs.existsSync(config.runsDir) ? fs.readdirSync(config.runsDir, { withFileTypes: true })
              .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name) : [];
            const key = entries.join("\0");
            if (!nextInitial && key === lastRunEntries) return;
            lastRunEntries = key;
            const runs = store.queryRuns({ limit: Infinity });
            const loadedIds = new Set(runs.map((meta) => meta.job_id));
            if (entries.some((id) => !loadedIds.has(id))) lastRunEntries = undefined;
            const next = nextInitial ?? runs.toReversed().find((meta) =>
              (conversationId === undefined || meta.conversation_id === conversationId) && !seen.has(meta.job_id));
            nextInitial = undefined;
            if (!next || seen.has(next.job_id)) {
              if (!waiting) {
                log(color(ANSI.dim, `Waiting for ${conversationId ? `conversation ${conversationId}'s next turn` : "the first worker turn"}... (Ctrl+C detaches)`, useColor));
                waiting = true;
              }
              return;
            }
            conversationId ??= next.conversation_id;
            waiting = false;
            current = { meta: next, parser: new JsonlStreamParser(), decoder: new StringDecoder("utf8"), offset: 0, activity: "", hud: "" };
            log(color(ANSI.bold, `\nWatching job ${next.job_id} (${next.worker}/${next.kind}, turn ${next.turn_number}) in ${next.cwd}`, useColor));
            log(color(ANSI.dim, `Conversation: ${conversationId ?? "legacy job"}; artifacts: ${store.runDir(next.job_id)}`, useColor));
          }
          drain();
          current.meta = store.getMeta(current.meta.job_id) ?? current.meta;
          if (current.meta.status === "running" && !isRunningMetaAlive(current.meta, waitDir)) {
            const brief = readTerminalWaitBrief(waitDir, current.meta.job_id);
            if (brief) {
              current.meta = { ...current.meta, status: brief.status, exit_code: brief.exit_code, duration_ms: brief.duration_ms };
            } else if (current.meta.owner_pid || current.meta.pid) {
              current.meta = { ...current.meta, status: "failed", phase: undefined };
              log(color(ANSI.red, "Worker and supervisor are no longer alive; no terminal result was recorded.", useColor));
            }
          }
          const terminal = isTerminalStatus(current.meta.status);
          if (terminal || cachedConversation !== conversationId) {
            historicalMetas = store.queryRuns({ conversationId, limit: Infinity })
              .filter((meta) => meta.status !== "running");
            cachedConversation = conversationId;
          }
          const totals = aggregateConversationUsage([...historicalMetas, current.meta]);
          const hud = formatWatchHud(current.meta, totals);
          if (hud !== current.hud) { current.hud = hud; log(color(ANSI.cyan, hud, useColor)); }
          if (terminal) {
            drain();
            printEvents(current.parser.push(current.decoder.end()));
            printEvents(current.parser.flush());
            clearStatus();
            printWatchFooter(current.meta, useColor, registry, store.getSummary(current.meta.job_id));
            if (options.bell && process.stdout.isTTY) process.stdout.write("\x07");
            seen.add(current.meta.job_id);
            current = undefined;
            lastRunEntries = undefined;
            if (options.once || !conversationId) { stop(); return; }
            continue;
          }
          const now = Date.now();
          const activity = activityFields(current.meta, now);
          const idle = Math.floor(activity.idle_seconds ?? 0);
          const timeout = current.meta.timeout_seconds ?? 0;
          const remaining = Math.ceil(timeout - Math.max(0, (now - Date.parse(current.meta.created_at)) / 1000));
          const timeoutSoon = remaining > 0 && remaining <= Math.min(600, Math.floor(timeout * 0.2));
          const key = `${activity.phase}:${activity.reconnect_count}:${activity.current_activity}:${timeoutSoon}:${useColor ? Math.floor(now / 1000) : Math.floor(idle / 30)}`;
          if (key !== current.activity || (useColor && !statusVisible)) {
            current.activity = key;
            const timeoutLabel = timeoutSoon ? `; timeout in ${remaining < 120 ? `${remaining}s` : `${Math.ceil(remaining / 60)}m`}` : "";
            const line = `[activity] phase=${activity.phase ?? "-"} reconnects=${activity.reconnect_count ?? 0}; ${activity.current_activity ?? "working"}; idle ${idle}s${idle >= 600 ? " (quiet command or possible stall)" : ""}${timeoutLabel}`;
            if (useColor) { process.stdout.write(`\r\x1b[2K${line}`); statusVisible = true; }
            else log(line);
          }
          return;
        }
      } catch (err) {
        clearStatus();
        console.error("[commandcodex] watch read failed:", err instanceof Error ? err.message : String(err));
        stop(1);
      }
    };
    process.once("SIGINT", detach);
    pollTimer = setInterval(tick, options.pollIntervalMs ?? 500);
    tick();
  });
}

/** History always filters the conversation before applying pagination. */
export function runHistory(config: AppConfig, options: { conversationId?: string; limit?: number; offset?: number; json?: boolean } = {}): number {
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const conversationId = options.conversationId ?? store.listRuns(1)[0]?.conversation_id;
  const all = store.queryRuns({ conversationId, limit: Infinity });
  const usage = aggregateConversationUsage(all);
  const jobs = all.slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 20))
    .map((meta) => historyRow(meta, store.getSummary(meta.job_id)));
  if (options.json) console.log(JSON.stringify({ conversation_id: conversationId, jobs, usage_totals: usage }, null, 2));
  else {
    console.log(formatUsage(usage));
    if (!jobs.length) console.log("No turns recorded for this conversation.");
    else for (const job of jobs) console.log(`${job.job_id}  ${job.created_at}  ${job.kind}  ${job.status}  turn:${job.turn_number}  session:${job.session_id ?? "-"}`);
  }
  return 0;
}

/** Print the immutable patch recorded when the job finished. */
export function runDiff(config: AppConfig, jobId: string): number {
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  if (!store.getMeta(jobId)) { console.error(`Job "${jobId}" not found`); return 1; }
  const file = store.artifactPath(jobId, "turn.patch");
  if (!fs.existsSync(file)) { console.log(`No persisted turn diff for job ${jobId}.`); return 0; }
  process.stdout.write(fs.readFileSync(file, "utf8"));
  return 0;
}

function dirSizeBytes(dirPath: string): number {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) total += dirSizeBytes(full);
      else if (entry.isFile()) total += fs.lstatSync(full).size;
    }
  } catch { /* Ignore unreadable entries when estimating freed space. */ }
  return total;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Remove old run directories while protecting running jobs and binding-referenced jobs. */
export function runGc(
  config: AppConfig,
  options: { keep?: number; days?: number; dryRun?: boolean } = {},
): number {
  if (!fs.existsSync(config.runsDir)) {
    console.log(`No runs found in ${config.runsDir}`);
    return 0;
  }

  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const protectedIds = new Set<string>();
  const references = (binding: SessionBinding) =>
    [binding.last_job_id, binding.latest_job_id, binding.last_session_turn_job_id, binding.last_session_usage_job_id];
  try {
    for (const binding of bindings.listStrict()) {
      for (const id of references(binding)) if (id) protectedIds.add(id);
    }
  } catch (err) {
    console.error(`[commandcodex] GC refused to delete runs because bindings could not be read (${config.bindingsFile}):`, err instanceof Error ? err.message : String(err));
    return 1;
  }

  const entries: Array<{ id: string; sortMs: number; seq: number; protected: boolean }> = [];
  const readRun = (id: string) => {
    const meta = store.getMeta(id);
    if (meta?.job_id === id && typeof meta.created_at === "string" && Number.isFinite(Date.parse(meta.created_at)) &&
        ["running", "completed", "failed", "cancelled", "timed_out"].includes(meta.status)) return meta;
  };
  for (const dirent of fs.readdirSync(config.runsDir, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.name.startsWith(".")) continue;
    const id = dirent.name;
    const meta = readRun(id);
    if (!meta) continue;
    const isProtected = protectedIds.has(id) || meta.status === "running";
    entries.push({ id, sortMs: Date.parse(meta.created_at), seq: meta.timeline_sequence ?? 0, protected: isProtected });
  }

  entries.sort((a, b) => b.sortMs - a.sortMs || b.seq - a.seq || b.id.localeCompare(a.id));

  const keepCount = options.keep ?? (options.days === undefined ? 50 : 0);
  const cutoffMs = options.days !== undefined ? Date.now() - options.days * 86_400_000 : undefined;

  let nonProtectedIdx = 0;
  let kept = 0;
  let protectedCount = 0;
  const targets: string[] = [];

  for (const entry of entries) {
    if (entry.protected) {
      protectedCount++;
      continue;
    }
    const keepByCount = nonProtectedIdx < keepCount;
    const keepByAge = cutoffMs !== undefined && entry.sortMs >= cutoffMs;
    nonProtectedIdx++;
    if (keepByCount || keepByAge) kept++;
    else targets.push(entry.id);
  }

  let freedBytes = 0;
  let removed = 0;
  for (const id of targets) {
    const dir = path.join(config.runsDir, id);
    const bytes = dirSizeBytes(dir);
    try {
      const recheck = (current: SessionBinding[]) => {
        const meta = readRun(id);
        if (!meta) return;
        if (meta.status === "running" || current.some((binding) => references(binding).includes(id))) {
          protectedCount++;
          return;
        }
        if (!options.dryRun) fs.rmSync(dir, { recursive: true, force: true });
        freedBytes += bytes;
        removed++;
      };
      if (options.dryRun) recheck(bindings.listStrict());
      else bindings.withStrictBindings(recheck);
    } catch (err) {
      console.error("[commandcodex] GC stopped while rechecking or removing " + id + ":", err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  const prefix = options.dryRun ? "[dry-run] Would remove" : "Removed";
  console.log(
    `${prefix} ${removed} old run(s), freed ${formatBytes(freedBytes)} (kept ${kept}, protected ${protectedCount}).`,
  );
  return 0;
}

/** Print a handoff only when no turn for this pairing/workspace is recorded as running. */
export function runTakeover(config: AppConfig, explicitJobId?: string, conversationId?: string,
  registry: DriverRegistry = createDriverRegistry(config)): number {
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const bindings = new BindingStore(config.bindingsFile);
  const meta = explicitJobId ? store.getMeta(explicitJobId) : store.queryRuns({ conversationId, limit: 1 })[0];
  if (explicitJobId && !meta) { console.error(`Job "${explicitJobId}" not found`); return 1; }
  if (meta && conversationId && meta.conversation_id !== conversationId) {
    console.error("The selected job belongs to another conversation"); return 1;
  }
  const binding = conversationId ? bindings.get(conversationId) : meta?.conversation_id ? bindings.get(meta.conversation_id) : undefined;
  const target = explicitJobId ? meta : binding ?? meta;
  if (!target?.session_id) { console.error("No paired worker session found for takeover"); return 1; }
  const targetRoot = ("workspace_root" in target ? target.workspace_root : undefined) ?? resolveGitRootSync(target.cwd);
  const waitDir = config.waitDir ?? defaultWaitDir();
  const running = store.listRuns(Infinity).find((job) => job.status === "running" &&
    (job.job_id === meta?.job_id || job.cwd === target.cwd ||
      (targetRoot && (job.workspace_root ?? resolveGitRootSync(job.cwd)) === targetRoot) ||
      (job.worker === target.worker && job.session_id === target.session_id)) && isRunningMetaAlive(job, waitDir));
  if (running) {
    console.error(`Job ${running.job_id} is still running. Wait with worker_wait or cancel with worker_cancel before takeover; no second worker was started.`);
    return 1;
  }
  const command = registry.get(target.worker).takeoverCommand(target.session_id, target.cwd);
  if (!command) { console.error(`Worker "${target.worker}" has no takeover command configured`); return 1; }
  console.log(command);
  return 0;
}

function printWatchFooter(meta: JobMeta, useColor: boolean, registry: DriverRegistry, summary?: JobBrief): void {
  const statusColor =
    meta.status === "completed"
      ? ANSI.green
      : meta.status === "running"
        ? ANSI.yellow
        : ANSI.red;
  console.log(
    color(
      statusColor,
      `\n[${meta.status}] job=${meta.job_id} duration=${meta.duration_ms ?? 0}ms exit=${meta.exit_code ?? "?"}`,
      useColor,
    ),
  );
  const turnUsage = meta.turn_usage ?? (meta.session_usage ? undefined : meta.usage);
  const usage = turnUsage ?? meta.session_usage;
  if (usage) {
    const input = usage.input_tokens ?? 0;
    console.log(`${turnUsage ? "Turn" : "Session"} cache: ${input > 0 ? `${((usage.cached_input_tokens ?? 0) / input * 100).toFixed(1)}%` : "--"}`);
  }
  if (summary?.git_evidence?.turn_diff_stat) console.log(`[turn diff]\n${summary.git_evidence.turn_diff_stat}`);
  if (meta.session_id) {
    let command: string | undefined;
    try {
      command = registry.get(meta.worker).takeoverCommand(meta.session_id, meta.cwd);
    } catch {
      // Historical jobs may refer to a driver that is no longer configured.
    }
    if (command) {
      console.log(color(ANSI.cyan, `Takeover command: ${command}`, useColor));
    }
  }
}

/**
 * Print recent jobs table (`commandcodex list`).
 */
export function runList(config: AppConfig, limit = 20): number {
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  const runs = store.listRuns(limit);
  if (runs.length === 0) {
    console.log(`No runs found in ${config.runsDir}`);
    return 0;
  }

  for (const r of runs) {
    const dur = r.duration_ms !== undefined ? `${(r.duration_ms / 1000).toFixed(1)}s` : "-";
    const sess = r.session_id ? r.session_id.slice(0, 12) : "-";
    console.log(
      `${r.job_id}  ${r.status.padEnd(10)}  ${r.worker}/${r.kind.padEnd(8)}  t${r.turn_number}  ${dur.padStart(6)}  sess:${sess}  ${r.cwd}`,
    );
  }
  return 0;
}

/**
 * List 1:1 Antigravity conversation <-> worker session bindings (`commandcodex sessions`).
 */
export function runSessions(config: AppConfig): number {
  const bindingStore = new BindingStore(config.bindingsFile);
  const bindings = bindingStore.list();
  if (bindings.length === 0) {
    console.log(`No session bindings found in ${config.bindingsFile}`);
    return 0;
  }

  const store = new RunStore(config.runsDir, config.maxLogBytes);
  for (const b of bindings) {
    const usage = aggregateConversationUsage(store.queryRuns({ conversationId: b.conversation_id, limit: Infinity }));
    console.log(
      `conv:${b.conversation_id}  ${b.worker}  turns:${b.turn_count}  sess:${b.session_id}  ${formatUsage(usage)}  ${b.cwd}`,
    );
  }
  return 0;
}

const DIAGNOSTIC_MCP_ENV_KEYS = new Set([
  "COMMANDCODEX_PERMISSION_MODE",
  "COMMANDCODEX_WORKSPACE_NETWORK",
  "COMMANDCODEX_WAIT_DIR",
  "COMMANDCODEX_HOME",
  "COMMANDCODEX_CONFIG_FILE",
  "COMMANDCODEX_RUNS_DIR",
  "COMMANDCODEX_BINDINGS_FILE",
  "COMMANDCODEX_WORKERS_FILE",
  "COMMANDCODEX_CODEX_BIN",
  "COMMANDCODEX_CODEBUDDY_BIN",
  "COMMANDCODEX_DEFAULT_WORKER",
  "COMMANDCODEX_DEFAULT_MODEL",
  "COMMANDCODEX_DEFAULT_WAIT_SECONDS",
  "COMMANDCODEX_MAX_WAIT_SECONDS",
  "COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS",
  "COMMANDCODEX_DEFAULT_IDLE_TIMEOUT_SECONDS",
  "COMMANDCODEX_MAX_LOG_BYTES",
  "COMMANDCODEX_MAX_BRIEF_CHARS",
  "COMMANDCODEX_DETACH_JOBS",
]);

/**
 * Print environment and driver diagnostics (`commandcodex doctor`).
 */
export async function runDoctor(
  config: AppConfig,
  registry: DriverRegistry,
): Promise<number> {
  const env = buildAugmentedEnv(process.env);
  const store = new RunStore(config.runsDir, config.maxLogBytes);
  let storeWritable = false;
  try {
    store.ensureReady();
    fs.accessSync(config.runsDir, fs.constants.W_OK);
    storeWritable = true;
  } catch {
    storeWritable = false;
  }

  const waitDir = config.waitDir ?? defaultWaitDir();
  let waitWritable = false;
  try {
    fs.mkdirSync(waitDir, { recursive: true, mode: 0o700 });
    fs.accessSync(waitDir, fs.constants.W_OK);
    waitWritable = true;
  } catch { /* Report unavailable directories without failing diagnostics. */ }
  const pluginDir = path.join(os.homedir(), ".gemini", "config", "plugins", "commandcodex");
  const pluginFile = path.join(pluginDir, "plugin.json");
  const mcpConfigFile = path.join(pluginDir, "mcp_config.json");
  const installMetaFile = path.join(pluginDir, "hooks", "install-meta.json");
  let mcpHostMode: "plugin" | "external" | "missing" = "missing";
  let repoVersion: string | null = null;
  let pluginVersion: string | null = null;
  let mcpEntrypoint: string | null = null;
  let mcpEntrypointExists: boolean | null = null;
  let installedMcpEnv: Record<string, string> | null = null;
  let installedMcpEnvKeys: string[] | null = null;
  for (const relative of ["../../package.json", "../../../package.json"]) {
    try { repoVersion = JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), "utf8")).version ?? null; break; } catch {}
  }
  try { pluginVersion = JSON.parse(fs.readFileSync(pluginFile, "utf8")).version ?? null; } catch {}
  try {
    const mcpCfg = JSON.parse(fs.readFileSync(mcpConfigFile, "utf8"));
    const srv = mcpCfg?.mcpServers?.commandcodex;
    if (srv && typeof srv === "object" && !Array.isArray(srv)) {
      mcpHostMode = "plugin";
      if (Array.isArray(srv.args) && typeof srv.args[0] === "string") {
        mcpEntrypoint = srv.args[0];
        mcpEntrypointExists = fs.existsSync(srv.args[0]);
      }
      if (srv.env && typeof srv.env === "object" && !Array.isArray(srv.env)) {
        const keys = Object.keys(srv.env).sort();
        installedMcpEnvKeys = keys.length ? keys : null;
        installedMcpEnv = Object.fromEntries(keys
          .filter((key) => DIAGNOSTIC_MCP_ENV_KEYS.has(key) && typeof srv.env[key] === "string")
          .map((key) => [key, srv.env[key]]));
      }
    }
  } catch {}
  if (mcpHostMode !== "plugin") {
    try {
      const meta = JSON.parse(fs.readFileSync(installMetaFile, "utf8"));
      if (meta?.mcp_mode === "external") {
        mcpHostMode = "external";
        if (typeof meta.mcp_entrypoint === "string") {
          mcpEntrypoint = meta.mcp_entrypoint;
          mcpEntrypointExists = fs.existsSync(meta.mcp_entrypoint);
        }
        if (meta.env && typeof meta.env === "object" && !Array.isArray(meta.env)) {
          const keys = Object.keys(meta.env).sort();
          installedMcpEnvKeys = keys.length ? keys : null;
          installedMcpEnv = Object.fromEntries(keys
            .filter((key) => DIAGNOSTIC_MCP_ENV_KEYS.has(key) && typeof meta.env[key] === "string")
            .map((key) => [key, meta.env[key]]));
        }
      }
    } catch {}
  }

  let agyVersion = "not found";
  let agyOk = false;
  try {
    const { stdout } = await execFileAsync("agy", ["--version"], {
      env,
      timeout: 5000,
    });
    agyVersion = stdout.trim() || "ok";
    agyOk = true;
  } catch {
    agyVersion = "not found or unavailable";
  }

  const drivers = await Promise.all(
    registry.list().map((name) => registry.get(name).checkHealth(env)),
  );
  const codexConfig = readCodexConfigDefaults(env);
  const rolesConfig = loadRolesConfig(config.rolesConfigFile);

  const report = {
    node: process.version,
    runs_dir: config.runsDir,
    runs_dir_writable: storeWritable,
    wait_dir: waitDir,
    wait_dir_writable: waitWritable,
    repo_version: repoVersion,
    plugin_installed: fs.existsSync(pluginFile),
    plugin_version: pluginVersion,
    plugin_version_match: pluginVersion !== null && pluginVersion === repoVersion,
    mcp_host_mode: mcpHostMode,
    mcp_entrypoint: mcpEntrypoint,
    mcp_entrypoint_exists: mcpEntrypointExists,
    installed_mcp_env_keys: installedMcpEnvKeys,
    installed_mcp_env: installedMcpEnv,
    hooks_file_exists: fs.existsSync(path.join(pluginDir, "hooks.json")),
    agy_ok: agyOk,
    bindings_file: config.bindingsFile,
    roles_config_path: rolesConfig.path,
    roles_config_exists: rolesConfig.exists,
    roles_config: rolesConfig.roles,
    ...(rolesConfig.error ? { roles_config_error: rolesConfig.error } : {}),
    default_worker: config.defaultWorker,
    default_permission_mode: config.defaultPermissionMode,
    default_workspace_network: config.defaultWorkspaceNetwork,
    detach_jobs: config.detachJobs,
    max_brief_chars: config.maxBriefChars,
    codex_config_path: codexConfig.path,
    codex_config_exists: codexConfig.exists,
    codex_config: codexConfig.values,
    extra_args: config.extraArgs,
    default_wait_seconds: config.defaultWaitSeconds,
    darwin_process_probe: process.platform === "darwin" ? (isDarwinNativeProbeAvailable() ? "native_microsecond" : "ps_second_fallback") : "not_applicable",
    agy_version: agyVersion,
    drivers,
  };

  console.log(JSON.stringify(report, null, 2));
  return storeWritable && waitWritable && drivers.every((d) => d.ok) ? 0 : 1;
}

const VALID_EFFORTS = new Set<ReasoningEffort>(["low", "medium", "high", "xhigh", "max"]);
const VALID_PERMISSION_MODES = new Set<PermissionMode>(["inherit", "read-only", "workspace-write", "bypass"]);

/**
 * Inspect or update ~/.commandcodex/config.json role model routing (`commandcodex config ...`).
 */
export function runConfigCli(config: AppConfig, argv: string[]): number {
  const sub = argv[0] ?? "show";
  const configFile = config.rolesConfigFile ?? path.join(path.dirname(config.bindingsFile), "config.json");
  if (sub === "show") {
    if (argv.length > 1) {
      console.error("Usage: commandcodex config [show]");
      return 1;
    }
    const loaded = loadRolesConfig(configFile);
    console.log(JSON.stringify({
      config_file: loaded.path,
      exists: loaded.exists,
      ...(loaded.activePreset ? { active_preset: loaded.activePreset } : {}),
      preset_names: Object.keys(loaded.presets),
      roles: loaded.roles,
      ...(loaded.error ? { error: loaded.error } : {}),
    }, null, 2));
    return loaded.error ? 1 : 0;
  }

  if (sub === "presets") {
    if (argv.length > 1) {
      console.error("Usage: commandcodex config presets");
      return 1;
    }
    const loaded = loadRolesConfig(configFile);
    console.log(JSON.stringify({
      config_file: loaded.path,
      ...(loaded.activePreset ? { active_preset: loaded.activePreset } : {}),
      presets: loaded.presets,
      ...(loaded.error ? { error: loaded.error } : {}),
    }, null, 2));
    return loaded.error ? 1 : 0;
  }

  if (sub === "use") {
    const presetArg = argv.slice(1).join(" ").trim();
    if (!presetArg || argv.length !== 2) {
      console.error("Usage: commandcodex config use <preset>");
      return 1;
    }
    try {
      const updated = useRolePreset(configFile, presetArg);
      console.log(JSON.stringify({
        config_file: updated.path,
        active_preset: updated.activePreset,
        roles: updated.roles,
      }, null, 2));
      return 0;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  if (sub === "save-preset") {
    const parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        description: { type: "string" },
      },
    });
    const [nameArg, ...rest] = parsed.positionals;
    if (rest.length > 0 || !nameArg?.trim()) {
      console.error("Usage: commandcodex config save-preset <name> [--description <text>]");
      return 1;
    }
    try {
      const updated = saveRolePreset(configFile, nameArg.trim(), parsed.values.description?.trim());
      console.log(JSON.stringify({
        config_file: updated.path,
        ...(updated.activePreset ? { active_preset: updated.activePreset } : {}),
        presets: updated.presets,
      }, null, 2));
      return 0;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  if (sub === "set") {
    const parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        worker: { type: "string" },
        effort: { type: "string" },
        profile: { type: "string" },
        "permission-mode": { type: "string" },
        "fallback-model": { type: "string" },
        "fallback-worker": { type: "string" },
        "fallback-effort": { type: "string" },
        "fallback-profile": { type: "string" },
        "fallback-permission-mode": { type: "string" },
        "clear-fallback": { type: "boolean" },
      },
    });
    const [roleArg, modelArg, ...rest] = parsed.positionals;
    if (rest.length > 0 || !roleArg || !modelArg?.trim() || !WORKER_ROLES.includes(roleArg as WorkerRole)) {
      console.error("Usage: commandcodex config set <review|execute|fast> <model> [--worker <name>] [--effort <low|medium|high|xhigh|max>] [--profile <name>] [--permission-mode <inherit|read-only|workspace-write|bypass>] [--fallback-model <m>] [--fallback-worker <w>] [--fallback-effort <e>] [--fallback-profile <p>] [--fallback-permission-mode <mode>] [--clear-fallback]");
      return 1;
    }
    const worker = parsed.values.worker?.trim();
    if (parsed.values.worker !== undefined && !worker) {
      console.error("Invalid --worker: must not be empty");
      return 1;
    }
    const effort = parsed.values.effort?.trim();
    if (effort !== undefined && !VALID_EFFORTS.has(effort as ReasoningEffort)) {
      console.error(`Invalid --effort "${effort}". Expected one of: low, medium, high, xhigh, max`);
      return 1;
    }
    const profile = parsed.values.profile?.trim();
    if (parsed.values.profile !== undefined && !profile) {
      console.error("Invalid --profile: must not be empty");
      return 1;
    }
    const permissionMode = parsed.values["permission-mode"]?.trim();
    if (parsed.values["permission-mode"] !== undefined && (!permissionMode || !VALID_PERMISSION_MODES.has(permissionMode as PermissionMode))) {
      console.error(`Invalid --permission-mode "${permissionMode ?? ""}". Expected one of: inherit, read-only, workspace-write, bypass`);
      return 1;
    }
    const fallbackModel = parsed.values["fallback-model"]?.trim();
    if (parsed.values["fallback-model"] !== undefined && !fallbackModel) {
      console.error("Invalid --fallback-model: must not be empty");
      return 1;
    }
    const fallbackWorker = parsed.values["fallback-worker"]?.trim();
    if (parsed.values["fallback-worker"] !== undefined && !fallbackWorker) {
      console.error("Invalid --fallback-worker: must not be empty");
      return 1;
    }
    const fallbackEffort = parsed.values["fallback-effort"]?.trim();
    if (parsed.values["fallback-effort"] !== undefined && !VALID_EFFORTS.has(fallbackEffort as ReasoningEffort)) {
      console.error(`Invalid --fallback-effort "${fallbackEffort}". Expected one of: low, medium, high, xhigh, max`);
      return 1;
    }
    const fallbackProfile = parsed.values["fallback-profile"]?.trim();
    if (parsed.values["fallback-profile"] !== undefined && !fallbackProfile) {
      console.error("Invalid --fallback-profile: must not be empty");
      return 1;
    }
    const fallbackPermissionMode = parsed.values["fallback-permission-mode"]?.trim();
    if (parsed.values["fallback-permission-mode"] !== undefined && (!fallbackPermissionMode || !VALID_PERMISSION_MODES.has(fallbackPermissionMode as PermissionMode))) {
      console.error(`Invalid --fallback-permission-mode "${fallbackPermissionMode ?? ""}". Expected one of: inherit, read-only, workspace-write, bypass`);
      return 1;
    }
    const hasFallbackFlag =
      parsed.values["fallback-model"] !== undefined ||
      parsed.values["fallback-worker"] !== undefined ||
      parsed.values["fallback-effort"] !== undefined ||
      parsed.values["fallback-profile"] !== undefined ||
      parsed.values["fallback-permission-mode"] !== undefined;
    if (parsed.values["clear-fallback"] && hasFallbackFlag) {
      console.error("Cannot combine --clear-fallback with --fallback-* options");
      return 1;
    }
    const existingRole = loadRolesConfig(configFile).roles[roleArg as WorkerRole];
    let nextFallback: typeof existingRole extends undefined ? undefined : NonNullable<typeof existingRole>["fallback"];
    if (parsed.values["clear-fallback"]) {
      nextFallback = undefined;
    } else if (hasFallbackFlag) {
      const mergedFallback = {
        ...(existingRole?.fallback ?? {}),
        ...(fallbackWorker !== undefined ? { worker: fallbackWorker } : {}),
        ...(fallbackModel !== undefined ? { model: fallbackModel } : {}),
        ...(fallbackEffort !== undefined ? { reasoning_effort: fallbackEffort as ReasoningEffort } : {}),
        ...(fallbackProfile !== undefined ? { profile: fallbackProfile } : {}),
        ...(fallbackPermissionMode !== undefined ? { permission_mode: fallbackPermissionMode as PermissionMode } : {}),
      };
      if (!mergedFallback.worker && !mergedFallback.model) {
        console.error("Fallback configuration must specify at least --fallback-worker or --fallback-model");
        return 1;
      }
      nextFallback = mergedFallback;
    } else {
      nextFallback = existingRole?.fallback ? { ...existingRole.fallback } : undefined;
    }
    const nextPermissionMode = permissionMode !== undefined
      ? (permissionMode as PermissionMode)
      : existingRole?.permission_mode;
    const updated = saveRoleConfig(configFile, roleArg as WorkerRole, {
      ...(worker !== undefined ? { worker } : {}),
      model: modelArg.trim(),
      ...(effort !== undefined ? { reasoning_effort: effort as ReasoningEffort } : {}),
      ...(profile !== undefined ? { profile } : {}),
      ...(nextPermissionMode !== undefined ? { permission_mode: nextPermissionMode } : {}),
      ...(nextFallback ? { fallback: nextFallback } : {}),
    });
    console.log(JSON.stringify({
      config_file: updated.path,
      exists: updated.exists,
      roles: updated.roles,
    }, null, 2));
    return 0;
  }

  if (sub === "unset") {
    const roleArg = argv[1];
    if (argv.length !== 2 || !roleArg || !WORKER_ROLES.includes(roleArg as WorkerRole)) {
      console.error("Usage: commandcodex config unset <review|execute|fast>");
      return 1;
    }
    const updated = saveRoleConfig(configFile, roleArg as WorkerRole, {});
    console.log(JSON.stringify({
      config_file: updated.path,
      exists: updated.exists,
      roles: updated.roles,
    }, null, 2));
    return 0;
  }

  console.error("Usage: commandcodex config [show | presets | use <preset> | save-preset <name> [--description <text>] | set <review|execute|fast> <model> [--worker <name>] [--effort <effort>] [--profile <name>] [--permission-mode <mode>] [--fallback-model <m>] [--fallback-worker <w>] [--fallback-effort <e>] [--fallback-profile <p>] [--fallback-permission-mode <mode>] [--clear-fallback] | unset <review|execute|fast>]");
  return 1;
}
