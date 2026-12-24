import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import { DEFAULT_MAX_BRIEF_CHARS, defaultWaitDir, expandHome, loadRolesConfig, resolvePresetSpec, resolveRoleRouting, saveRoleConfig, useRolePreset, type ResolvedRoleRouting } from "../config.js";
import type { DriverRegistry } from "../drivers/driver.js";
import { resolveEffectiveCodexModel } from "../drivers/codex.js";
import { explicitCommandText, isReconnectMessage, JsonlStreamParser } from "../drivers/jsonl-parser.js";
import {
  canonicalizeExistingPath,
  collectCommittedDiffFiles,
  collectFullDiff,
  collectGitEvidence,
  collectTurnChangedFiles,
  collectRemovedUntrackedFiles,
  collectTouchedIgnoredFiles,
  collectWorkspaceSnapshot,
  collectTurnPatch,
  collectTurnDiffStat,
  prepareTurnDiff,
  findUnexpectedChangedFiles,
  resolveReviewScope,
  collectReviewDiffDigest,
  resolveGitRootSync,
  fingerprintSnapshot,
  type WorkspaceSnapshot,
  type GitFingerprint,
} from "../git/inspector.js";
import { activityFields } from "./activity.js";
import {
  ContextHygieneTracker,
  DEFAULT_CONTEXT_WARN_TOKENS,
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
  resolveWorkerContextTokens,
} from "./context-watermark.js";
import { isJobHeartbeatAlive, WaitBridge, type WaitRunningContext } from "./wait-bridge.js";
import { acquireFileLock, adoptFileLock, type FileLock } from "../store/file-lock.js";
import {
  darwinStrictIdentityNotice,
  isBenignDetachedToolchainDaemon,
  isProcessAlive,
  isProcessGroupAlive,
  readProcessIdentity,
  readSelfProcessIdentity,
  snapshotProcessGroupMembers,
  snapshotWorkerDescendants,
  type ProcessGroupMemberSnapshot,
} from "../store/process-identity.js";
import { forceKillProcessGroup, LINE_TRUNCATED_SUFFIX } from "../drivers/process-group.js";
import { BindingStore } from "../store/binding-store.js";
import { GuardStore, canonicalizeGuardPath, isExemptSourcePath, resolveGuardDir } from "../store/guard-store.js";
import { HandoffStore } from "../store/handoff-store.js";
import {
  DEFAULT_INSPECT_MAX_CHARS, RunStore, aggregateConversationUsage, computeRecentTrend, historyRow,
  readFileRange, safeSliceHead, safeSliceTail, truncateHeadAtBoundary,
} from "../store/run-store.js";
import { formatContextPacket, formatReviewFollowup, formatTurnContract, parseReviewResult, countBlockingFindings } from "./review.js";
import { clipLabel } from "./projection.js";
import { describeUnverifiedCommands, ISOLATED_BWRAP_WARNING, trackCommandActivity, type CommandTrackingState } from "./verify-commands.js";
import { shellQuote } from "../drivers/shell-quote.js";
export { formatContextPacket, formatTurnContract, parseReviewResult } from "./review.js";
export { projectBriefForMcp } from "./projection.js";
import { LANE_PATTERN } from "../types.js";
import type {
  AppConfig,
  BriefDetail,
  ContextPacket,
  ReasoningEffort,
  ReviewResult,
  ReviewScope,
  BindingOrigin,
  GuardContextHygieneState,
  ParsedEvent,
  DriverExitResult,
  FallbackLaunchSpec,
  HandoffPacket,
  HandoffRecord,
  HandoffReviewSummary,
  InspectSection,
  JobBrief,
  JobKind,
  JobMeta,
  JobPhase,
  JobStatus,
  OnFailurePolicy,
  PermissionMode,
  ReviewMode,
  ReviewSessionMode,
  ReviewTarget,
  RoleModelSpec,
  SessionBinding,
  SessionRoutingState,
  TokenUsage,
  TurnUsageUnavailableReason,
  WorkerContextHygieneHint,
  WorkerDriver,
  WorkerHandle,
  WorkerProcessRef,
  WorkerRole,
} from "../types.js";

const MAX_BRIEF_DIFF_STAT_CHARS = 1500;
const MAX_HANDOFF_PACKET_CHARS = 4500;
const DEFAULT_LANE_WAIT_CAP_SECONDS = 2;

function clipHandoffText(text: string | undefined, maxChars: number): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 1) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

function readGitSummarySync(cwd: string): { branch?: string; dirty_count?: number } | undefined {
  try {
    const branchRaw = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const statusRaw = execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const dirtyCount = statusRaw
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .length;
    return {
      ...(branchRaw && branchRaw !== "HEAD" ? { branch: branchRaw } : {}),
      dirty_count: dirtyCount,
    };
  } catch {
    return undefined;
  }
}

function fitHandoffPacket(raw: HandoffPacket, maxChars = MAX_HANDOFF_PACKET_CHARS): HandoffPacket {
  const packet: HandoffPacket = structuredClone(raw);
  const fits = () => JSON.stringify(packet).length <= maxChars;
  if (fits()) return packet;

  for (const [summaryCap, filesCap] of [
    [160, 10],
    [80, 5],
    [0, 3],
    [0, 0],
  ] as const) {
    for (const job of packet.recent_jobs) {
      if (summaryCap === 0) delete job.summary;
      else job.summary = clipHandoffText(job.summary, summaryCap);
      if (filesCap === 0) delete job.changed_files;
      else if (job.changed_files) job.changed_files = job.changed_files.slice(0, filesCap);
    }
    if (fits()) return packet;
  }

  while (packet.recent_jobs.length > 0 && !fits()) {
    packet.recent_jobs.pop();
  }
  if (fits()) return packet;

  if (packet.latest_review) {
    if (packet.latest_review.findings) {
      packet.latest_review.findings = packet.latest_review.findings
        .slice(0, 3)
        .map((f) => ({ ...f, issue: clipHandoffText(f.issue, 120) ?? "" }));
    }
    if (fits()) return packet;
    packet.latest_review.summary = clipHandoffText(packet.latest_review.summary, 160);
    if (fits()) return packet;
    delete packet.latest_review.findings;
    if (fits()) return packet;
    delete packet.latest_review.summary;
    if (fits()) return packet;
    delete packet.latest_review;
    if (fits()) return packet;
  }

  for (const cap of [240, 120, 60, 0]) {
    if (cap === 0) {
      delete packet.goal;
      delete packet.next_steps;
      delete packet.decisions;
      delete packet.constraints;
      delete packet.untransferred_lanes;
    } else {
      packet.goal = clipHandoffText(packet.goal, cap);
      if (packet.next_steps) {
        packet.next_steps = packet.next_steps.slice(0, 4).map((s) => clipHandoffText(s, cap)!).filter(Boolean);
      }
      if (packet.decisions) {
        packet.decisions = packet.decisions.slice(0, 4).map((s) => clipHandoffText(s, cap)!).filter(Boolean);
      }
      if (packet.constraints) {
        packet.constraints = packet.constraints.slice(0, 4).map((s) => clipHandoffText(s, cap)!).filter(Boolean);
      }
    }
    if (fits()) return packet;
  }

  return {
    cwd: clipHandoffText(packet.cwd, 200) ?? packet.cwd,
    worker: packet.worker,
    session_id: packet.session_id,
    recent_jobs: [],
  };
}

function matchesWorkspacePaths(cwdA: string, rootA: string | undefined, cwdB: string, rootB: string | undefined): boolean {
  const canonA = canonicalizeGuardPath(cwdA);
  const canonRootA = rootA ? canonicalizeGuardPath(rootA) : undefined;
  const canonB = canonicalizeGuardPath(cwdB);
  const canonRootB = rootB ? canonicalizeGuardPath(rootB) : undefined;
  if (canonA === canonB) return true;
  if (canonRootA && canonRootB && canonRootA === canonRootB) return true;
  if (canonRootA && canonB === canonRootA) return true;
  if (canonRootB && canonA === canonRootB) return true;
  return false;
}

function resolveEffectiveWaitSeconds(
  input: { async?: boolean; waitSeconds?: number; lane?: string },
  defaultWaitSeconds: number,
): number | undefined {
  if (input.async === true) return 0;
  if (input.waitSeconds !== undefined) return input.waitSeconds;
  if (input.async === undefined && Boolean(input.lane?.trim())) {
    return Math.min(defaultWaitSeconds, DEFAULT_LANE_WAIT_CAP_SECONDS);
  }
  return undefined;
}
const RUNNING_HINT = "REQUIRED BEFORE ENDING TURN: Immediately run await_command in background via run_command (WaitMsBeforeAsync=500; omit NotificationTimeoutSeconds) to attach wakeup listener; ending your turn without attaching await_command will strand this job.";
const WAIT_HINT = "Still running. Wait with worker_wait(job_id) or inspect worker_status(job_id).";
const ISOLATED_BWRAP_HINT =
  "Detected isolated bwrap execution (--ro-bind/--tmpfs/--overlay); real workspace build artifacts (e.g. dist/) may be stale. Verify or re-run build commands in the real workspace before E2E/visual verification.";
const VERIFY_COMMANDS_UNVERIFIED_WARNING = "verify_commands_unverified";
const VERIFY_COMMANDS_UNVERIFIED_HINT =
  "One or more verify_commands were not observed completing cleanly with exit code 0; inspect worker output or re-run verification before accepting.";

function mergeWarnings(...lists: Array<string[] | undefined>): string[] | undefined {
  const merged = [...new Set(lists.flatMap((list) => list ?? []))];
  return merged.length ? merged : undefined;
}

function truncatedMessageHint(filePath: string, shownChars: number, totalChars: number, nextOffset: number): string {
  return `last_message truncated (${shownChars}/${totalChars} chars); call worker_inspect(job_id, section='last_message', offset=${nextOffset}, max_chars=200000) to read more (full reply saved at ${filePath}).`;
}

function messageOffset(message: string, preview: string): number {
  return message.startsWith(preview) ? preview.length : preview.lastIndexOf("\n");
}

function boundError(error: string | undefined): string | undefined {
  const notice = "...(error truncated; inspect stderr)";
  return error && error.length > 2000 ? safeSliceHead(error, 2000 - notice.length) + notice : error;
}

function usageDiagnostics(meta: JobMeta) {
  const { turn_usage_unavailable_reason, usage_delta_since_last_recorded, usage_delta_since_job_id } = meta;
  return {
    ...(turn_usage_unavailable_reason === undefined ? {} : { turn_usage_unavailable_reason }),
    ...(usage_delta_since_last_recorded === undefined ? {} : { usage_delta_since_last_recorded }),
    ...(usage_delta_since_job_id === undefined ? {} : { usage_delta_since_job_id }),
  };
}

function computeValidDelta(current: TokenUsage, base: TokenUsage): TokenUsage | undefined {
  const delta: TokenUsage = {};
  for (const field of ["input_tokens", "cached_input_tokens", "output_tokens"] as const) {
    const value = current[field];
    if (value === undefined) continue;
    const previous = base[field];
    if (previous === undefined || !(value >= previous)) return undefined;
    delta[field] = value - previous;
  }
  if (delta.input_tokens !== undefined && delta.cached_input_tokens !== undefined &&
      delta.cached_input_tokens > delta.input_tokens) return undefined;
  return delta;
}

interface UsageBaselines {
  sessionUsageBaseline?: TokenUsage;
  lastRecordedSessionUsage?: TokenUsage;
  lastRecordedUsageJobId?: string;
  usageUnavailableReason?: TurnUsageUnavailableReason;
}

export interface JobManagerOptions {
  detachedRunnerEntry?: string;
  skipOrphanScan?: boolean;
}

export interface DetachedRunnerSpec extends UsageBaselines {
  jobId: string;
  kind: JobKind;
  resume: boolean;
  cwd: string;
  workspaceRoot: string;
  conversationId: string;
  sessionId?: string;
  worker: string;
  role?: WorkerRole;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  permissionMode: PermissionMode;
  networkAccess?: boolean;
  images?: string[];
  extraArgs: string[];
  timeoutSeconds: number;
  idleTimeoutSeconds: number;
  persistBinding: boolean;
  structuredReview: boolean;
  existingCreatedAt?: string;
  verifyCommands?: string[];
  before?: WorkspaceSnapshot;
  locks: { file: string; token: string }[];
  fallbackSpec?: FallbackLaunchSpec;
}

export type BindingView = Omit<SessionBinding, "last_git_files"> & { last_git_files_count: number };

function formatBindingView(binding: SessionBinding): BindingView {
  const { last_git_files, ...rest } = binding;
  return { ...rest, last_git_files_count: last_git_files?.length ?? 0 };
}

function describeWorkerTarget(meta: Pick<JobMeta, "pid" | "pgid" | "pid_identity">): string {
  const pgid = meta.pgid ?? meta.pid;
  const pidLive = isProcessAlive(meta.pid, meta.pid_identity);
  const pgidLive = isProcessGroupAlive(pgid, meta.pid_identity);
  if (pidLive && pgidLive && meta.pid !== undefined && pgid !== undefined && pgid !== meta.pid) {
    return `worker pid ${meta.pid} / pgid ${pgid}`;
  }
  if (pidLive && meta.pid !== undefined) return `worker pid ${meta.pid}`;
  if (!pidLive && pgidLive && pgid !== undefined) return `worker pgid ${pgid}`;
  if (pgid !== undefined && meta.pid !== undefined && pgid !== meta.pid) {
    return `worker pgid ${pgid} (pid ${meta.pid})`;
  }
  if (meta.pid !== undefined) return `worker pid ${meta.pid}`;
  if (pgid !== undefined) return `worker pgid ${pgid}`;
  return "worker";
}

function formatEditedFilesForActivity(files: string[] | undefined, cwd: string): string {
  if (!files?.length) return "files";
  let canonicalCwd: string | undefined;
  const paths = files.map((file) => {
    if (!path.isAbsolute(file)) return file;
    let relative = path.relative(cwd, file);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      canonicalCwd ??= canonicalizeExistingPath(cwd);
      relative = path.relative(canonicalCwd, canonicalizeExistingPath(file));
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return file;
    }
    return relative.replaceAll(path.sep, "/") || ".";
  });
  const [first, ...rest] = new Set(paths);
  return rest.length ? `${first} (+${rest.length} more)` : first;
}

export type ProgressListener = (brief: JobBrief) => void | Promise<void>;

interface ActiveJob extends UsageBaselines, CommandTrackingState {
  meta: JobMeta;
  driver: WorkerDriver;
  parser: JsonlStreamParser;
  handle: WorkerHandle;
  startedAtMs: number;
  completionPromise: Promise<JobBrief>;
  resolveCompletion: (brief: JobBrief) => void;
  timeoutTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  descendantTimer?: NodeJS.Timeout;
  lastDescendantSnapshotMs?: number;
  activityTimer?: NodeJS.Timeout;
  lastActivityPersistMs: number;
  bridgeTimer?: NodeJS.Timeout;
  lastBridgeWriteMs: number;
  lastBridgePhase?: JobPhase;
  lastBridgeVerifyStep?: string;
  lastBridgeFilesCount: number;
  filesTouchedCount: number;
  deadlineAt?: number;
  before?: WorkspaceSnapshot;
  locks: FileLock[];
  knownGroupMembers?: ProcessGroupMemberSnapshot[];
  launched: boolean;
  settled: boolean;
  finalizing?: boolean;
  pendingTerminalStatus?: "cancelled" | "timed_out";
  pendingTerminalError?: string;
  persistBinding: boolean;
  resumedSession: boolean;
  networkAccess?: boolean;
  existingCreatedAt?: string;
  structuredReview: boolean;
  progressListeners: Set<ProgressListener>;
  progressTimer?: NodeJS.Timeout;
  lastProgressAt: number;
  stderrBuffer: string;
  lastReconnectError?: string;
  fallbackSpec?: FallbackLaunchSpec;
}

export interface SendInput {
  networkAccess?: boolean;
  contextPacket?: ContextPacket;
  acceptanceCriteria?: string[];
  verifyCommands?: string[];
  onFailure?: OnFailurePolicy;
  reasoningEffort?: ReasoningEffort;
  allowedPaths?: string[];
  images?: string[];
  onProgress?: ProgressListener;
  message: string;
  cwd: string;
  conversationId?: string;
  worker?: string;
  role?: WorkerRole;
  model?: string;
  permissionMode?: PermissionMode;
  extraArgs?: string[];
  waitSeconds?: number;
  async?: boolean;
  timeoutSeconds?: number;
  idleTimeoutSeconds?: number;
  newSession?: boolean;
  isolated?: boolean;
  lane?: string;
}

export interface ReviewInput {
  baseRef?: string;
  target?: ReviewTarget;
  plan?: string;
  nonGoals?: string[];
  paths?: string[];
  reasoningEffort?: ReasoningEffort;
  structured?: boolean;
  images?: string[];
  onProgress?: ProgressListener;
  cwd: string;
  conversationId?: string;
  mode?: ReviewMode;
  scopeHint?: string;
  focus?: string;
  worker?: string;
  role?: WorkerRole;
  model?: string;
  extraArgs?: string[];
  waitSeconds?: number;
  async?: boolean;
  timeoutSeconds?: number;
  idleTimeoutSeconds?: number;
  freshSession?: boolean;
  sessionMode?: ReviewSessionMode;
  previousReviewJob?: string;
  lane?: string;
}

export interface SessionActionInput {
  action: "get" | "reset" | "bind" | "list" | "history" | "direct_patch" | "route" | "handoff" | "adopt";
  lane?: string;
  limit?: number;
  offset?: number;
  verbose?: boolean;
  conversationId?: string;
  sessionId?: string;
  cwd?: string;
  paths?: string[];
  worker?: string;
  scope?: "session" | "global";
  preset?: string;
  targetRole?: WorkerRole;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  permissionMode?: PermissionMode;
  profile?: string;
  fallbackWorker?: string;
  fallbackModel?: string;
  fallbackReasoningEffort?: ReasoningEffort;
  fallbackPermissionMode?: PermissionMode;
  clearFallback?: boolean;
  clear?: boolean;
  goal?: string;
  nextSteps?: string[];
  decisions?: string[];
  constraints?: string[];
  handoffId?: string;
  fromConversationId?: string;
  force?: boolean;
}

function scopedConversation(id: string, lane?: string): string;
function scopedConversation(id: string | undefined, lane?: string): string | undefined;
function scopedConversation(id: string | undefined, lane?: string): string | undefined {
  if (lane === undefined) return id;
  if (typeof lane !== "string" || !LANE_PATTERN.test(lane)) throw new Error("Invalid lane");
  if (!id?.trim()) throw new Error("conversation_id is required for lane control");
  return `${id.trim()}#lane:${lane}`;
}

function normalizeConversationId(
  rawConversationId: string | undefined,
  resolvedCwd: string,
): string {
  const trimmed = rawConversationId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : `cwd:${resolvedCwd}`;
}

function buildDriftSyncNote(
  binding: SessionBinding,
  cwd: string,
  currentFp: GitFingerprint | undefined,
  committedFiles: string[],
): string | undefined {
  const notes: string[] = [];
  if (binding.cwd !== cwd) {
    notes.push(`working directory moved from ${binding.cwd} to ${cwd}`);
  }
  if (
    currentFp &&
    ((binding.last_git_fingerprint && currentFp.fingerprint !== binding.last_git_fingerprint) ||
      (binding.last_git_head && currentFp.head && binding.last_git_head !== currentFp.head))
  ) {
    const fileSummary =
      currentFp.files.length > 0
        ? currentFp.files.slice(0, 20).join(", ")
        : committedFiles.length ? "none" : "clean/committed";
    const committed = committedFiles.length ? `committed files: ${committedFiles.join(", ")}; ` : "";
    notes.push(
      `repository changed since your last turn (HEAD=${currentFp.head ?? "?"}, ${committed}dirty files: ${fileSummary}). Re-read relevant files before making assumptions`,
    );
  }
  if (notes.length === 0) return undefined;
  return `[Workspace sync note: ${notes.join("; ")}.]\n\n`;
}

function buildSandboxBoundaryNote(
  permissionMode: PermissionMode,
  networkAccess: boolean | undefined,
  cwd: string,
  updated = false,
): string | undefined {
  const prefix = updated ? "Sandbox environment updated" : "Sandbox environment";
  if (permissionMode === "read-only") {
    return `[${prefix}: mode=read-only, writable_root=none, network=disabled. Avoid shell heredocs (<<) or temp files; inspect bounded slices via sed -n / rg and split large multi-file reads.]`;
  }
  if (permissionMode === "workspace-write") {
    const netDesc = networkAccess === true
      ? "enabled (general + 127.0.0.1 loopback)"
      : networkAccess === false
        ? "disabled (127.0.0.1 bind fails with EPERM)"
        : "cli-default (often disabled; 127.0.0.1 bind fails with EPERM unless enabled)";
    return `[${prefix}: mode=workspace-write, writable_root=${cwd}, network=${netDesc}.]`;
  }
  if (updated && permissionMode === "inherit") return `[${prefix}: mode=inherit (using configured permissions).]`;
  if (updated && permissionMode === "bypass") return `[${prefix}: mode=bypass (full access).]`;
  return undefined;
}

function resolveImagePaths(cwd: string, images?: string[]): string[] | undefined {
  if (!images?.length) return undefined;
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of images) {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error("Image path must not be empty");
    if (trimmed.includes("\0") || trimmed.includes(",")) {
      throw new Error(`Invalid image path "${trimmed}": must not contain null bytes or commas`);
    }
    const candidate = path.resolve(cwd, expandHome(trimmed));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(candidate);
    } catch {
      throw new Error(`Image file not found: ${candidate}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Image path is not a regular file: ${candidate}`);
    }
    let canonical = candidate;
    try { canonical = fs.realpathSync.native(candidate); } catch {}
    if (!seen.has(canonical)) {
      seen.add(canonical);
      resolved.push(canonical);
    }
  }
  return resolved.length ? resolved : undefined;
}

const RATE_LIMIT_ERROR_RE =
  /(?:^|\b)429\b|rate[\s_-]*limit|too many requests|quota exceeded|超出频率限制|使用量已超出|频率限制|额度已用尽|usage[\s_-]*limit|out of credits|insufficient[\s_-]*quota|credit balance(?:\s+is)?\s+too low|billing hard limit/i;

const AGY_HEADLESS_REVIEW_CONSTRAINT =
  "HEADLESS PLAN-MODE CONSTRAINT: Shell/command execution (run_command / Bash) is strictly disabled in headless plan mode and will abort your turn with empty output if invoked. Do NOT call run_command or any shell tool; use ONLY built-in read-only file/search tools and keep your JSON review concise (summary <= 120 words).";

function isZeroChangeEvidence(ev: JobBrief["git_evidence"], readOnly: boolean, outsideRepoCount = 0): boolean {
  if (outsideRepoCount > 0) return false;
  if (readOnly) {
    return !(ev?.turn_changed_files?.length || ev?.edited_ignored_files?.length || ev?.unexpected_changed_files?.length);
  }
  return Boolean(
    ev &&
    ev.is_git_repo === true &&
    !ev.error &&
    Array.isArray(ev.turn_changed_files) &&
    ev.turn_changed_files.length === 0 &&
    !ev.edited_ignored_files?.length &&
    !ev.unexpected_changed_files?.length &&
    !ev.removed_untracked_files?.length,
  );
}

function isValidStreamTurnUsage(usage: TokenUsage | undefined): usage is TokenUsage {
  if (!usage) return false;
  const fields = [usage.input_tokens, usage.cached_input_tokens, usage.output_tokens];
  for (const val of fields) {
    if (val !== undefined && (!Number.isFinite(val) || val < 0)) return false;
  }
  const hasPositive = (usage.input_tokens ?? 0) > 0 || (usage.cached_input_tokens ?? 0) > 0 || (usage.output_tokens ?? 0) > 0;
  if (!hasPositive) return false;
  if (usage.input_tokens !== undefined && usage.cached_input_tokens !== undefined && usage.cached_input_tokens > usage.input_tokens) {
    return false;
  }
  return true;
}

function resolveFallbackTarget(
  input: { worker?: string; model?: string; reasoningEffort?: ReasoningEffort },
  roleRouting: ResolvedRoleRouting,
  defaultWorker: string,
  primaryWorker: string,
  primaryModel: string | undefined,
): { worker: string; model?: string; reasoningEffort?: ReasoningEffort; profile?: string; permissionMode?: PermissionMode } | undefined {
  const fb = roleRouting.fallback;
  if (input.worker || input.model || !fb || (!fb.worker && !fb.model)) return undefined;
  const fbWorker = fb.worker ?? defaultWorker ?? primaryWorker;
  const fbModel = fb.model;
  if (fbWorker === primaryWorker && fbModel === primaryModel) return undefined;
  return {
    worker: fbWorker,
    model: fbModel,
    reasoningEffort: input.reasoningEffort ?? fb.reasoning_effort,
    profile: fb.profile,
    permissionMode: fb.permission_mode,
  };
}

function formatFallbackNote(meta: Pick<JobMeta, "fallback_from" | "worker" | "model">): string | undefined {
  const fb = meta.fallback_from;
  if (!fb) return undefined;
  return `Primary ${fb.worker}${fb.model ? "/" + fb.model : ""} hit rate limit (429); auto-fell back to ${meta.worker}${meta.model ? "/" + meta.model : ""}.`;
}

function withFallbackHint(
  hint: string | undefined,
  meta: Pick<JobMeta, "fallback_from" | "worker" | "model">,
): string | undefined {
  const note = formatFallbackNote(meta);
  if (!note || hint?.includes(note)) return hint;
  return [hint, note].filter(Boolean).join("\n");
}

function withBlockingCount(result: ReviewResult): ReviewResult {
  return {
    ...result,
    blocking_count: result.blocking_count ?? countBlockingFindings(result.findings),
  };
}

function hasModelArg(args: string[]): boolean {
  return args.some((arg) => arg === "-m" || arg === "--model" || arg.startsWith("-m=") || arg.startsWith("--model="));
}

function applyRoleProfileArgs(extraArgs: string[], profile: string | undefined): string[] {
  if (!profile) return extraArgs;
  const hasProfile = extraArgs.some((arg) =>
    arg === "-p" || arg === "--profile" || arg.startsWith("-p=") || arg.startsWith("--profile="),
  );
  return hasProfile ? extraArgs : ["-p", profile, ...extraArgs];
}

function buildEffectiveRoles(
  config: Pick<AppConfig, "rolesConfigFile">,
  sessionRouting?: SessionRoutingState,
): Record<WorkerRole, ResolvedRoleRouting> {
  return {
    review: resolveRoleRouting("review", "review", config, sessionRouting),
    execute: resolveRoleRouting("send", "execute", config, sessionRouting),
    fast: resolveRoleRouting("send", "fast", config, sessionRouting),
  };
}

function mergeRoleSlot(existing: RoleModelSpec | undefined, input: SessionActionInput): RoleModelSpec {
  const next: RoleModelSpec = existing
    ? { ...existing, ...(existing.fallback ? { fallback: { ...existing.fallback } } : {}) }
    : {};
  if (input.worker !== undefined) {
    const worker = input.worker.trim();
    if (!worker) throw new Error("worker must not be empty");
    next.worker = worker;
  }
  if (input.model !== undefined) {
    const model = input.model.trim();
    if (!model) throw new Error("model must not be empty");
    next.model = model;
  }
  if (input.reasoningEffort !== undefined) next.reasoning_effort = input.reasoningEffort;
  if (input.permissionMode !== undefined) next.permission_mode = input.permissionMode;
  if (input.profile !== undefined) {
    const profile = input.profile.trim();
    if (!profile) throw new Error("profile must not be empty");
    next.profile = profile;
  }
  const hasFallbackUpdate =
    input.fallbackWorker !== undefined ||
    input.fallbackModel !== undefined ||
    input.fallbackReasoningEffort !== undefined ||
    input.fallbackPermissionMode !== undefined;
  if (input.clearFallback) {
    delete next.fallback;
  } else if (hasFallbackUpdate) {
    const fb = { ...(existing?.fallback ?? {}) };
    if (input.fallbackWorker !== undefined) {
      const fw = input.fallbackWorker.trim();
      if (!fw) throw new Error("fallback_worker must not be empty");
      fb.worker = fw;
    }
    if (input.fallbackModel !== undefined) {
      const fm = input.fallbackModel.trim();
      if (!fm) throw new Error("fallback_model must not be empty");
      fb.model = fm;
    }
    if (input.fallbackReasoningEffort !== undefined) fb.reasoning_effort = input.fallbackReasoningEffort;
    if (input.fallbackPermissionMode !== undefined) fb.permission_mode = input.fallbackPermissionMode;
    if (!fb.worker && !fb.model) {
      throw new Error("Fallback configuration must specify at least fallback_worker or fallback_model");
    }
    next.fallback = fb;
  }
  return next;
}

function buildReviewPrompt(options: {
  worker?: string;
  target: ReviewTarget;
  mode: ReviewMode;
  scopeHint?: string;
  focus?: string;
  plan?: string;
  nonGoals?: string[];
  paths?: string[];
  reviewScope?: ReviewScope;
  diffDigest?: string;
  structured?: boolean;
  isFollowup?: boolean;
}): string {
  const {
    worker,
    target,
    mode,
    scopeHint,
    focus,
    plan,
    nonGoals,
    paths,
    reviewScope,
    diffDigest,
    structured = true,
    isFollowup = false,
  } = options;
  const verdict = "APPROVE, REQUEST_CHANGES, or INCOMPLETE if unable to finish.";
  const verdictRule =
    "Verdict rule: Return REQUEST_CHANGES ONLY when there is at least one directly observed, in-scope critical or high defect backed by concrete file:line evidence. If there are only medium/low/info suggestions or out-of-scope observations, return APPROVE.";
  const output = structured ? [
    "Return only one JSON object, bare or in a fenced ```json block. No separate report.",
    `{verdict, summary, findings}. verdict: ${verdict}`,
    "findings: array (may be empty) of {severity: critical|high|medium|low|info, file?: string, line?: positive integer, issue: string, suggestion?: string, in_scope?: boolean}.",
    verdictRule,
  ].join("\n") : `Verdict: ${verdict}\n${verdictRule}`;
  const focusLine = focus?.trim()
    ? `\nSpecific review focus:\n${focus.trim()}\n`
    : "";
  const cleanPaths = paths?.map((item) => item.trim()).filter(Boolean);
  const cleanNonGoals = nonGoals?.map((item) => item.trim()).filter(Boolean);
  const pathGuard = cleanPaths?.length
    ? `Restrict inspection strictly to paths: ${cleanPaths.join(", ")}. Ignore unrelated dirty files outside these paths.`
    : "";
  const nonGoalGuard = cleanNonGoals?.length
    ? `Out-of-scope / Non-goals (DO NOT critique, request features for, or ask to refactor):\n${cleanNonGoals.map((item) => `- ${item}`).join("\n")}`
    : "";
  const readOnlyTip = worker === "agy"
    ? AGY_HEADLESS_REVIEW_CONSTRAINT
    : "Avoid shell heredocs (<<) or temp files; inspect bounded slices via sed -n / rg in small outputs.";

  if (isFollowup) {
    return [
      readOnlyTip,
      target === "plan" && scopeHint?.trim() ? `Review scope: ${scopeHint.trim()}.` : "",
      target === "plan" && plan?.trim() ? `Revised plan to verify:\n${plan.trim()}` : "",
      pathGuard,
      nonGoalGuard,
      focusLine,
      output,
    ].filter(Boolean).join("\n");
  }

  const { scope_files: files, ...refs } = reviewScope ?? {};
  const sampled = files && files.length > 20;
  const pinned = sampled ? { ...refs, scope_files_count: files.length, scope_files_sample: files.slice(0, 20) } : reviewScope;
  const hasPinnedKeys = Boolean(pinned && Object.keys(pinned).length > 0);

  if (target === "plan") {
    const evidence = hasPinnedKeys ? `Scoped files/refs:\n${JSON.stringify(pinned)}` : "";
    return [
      "You are performing a READ-ONLY IMPLEMENTATION PLAN REVIEW. Do NOT modify any files.",
      readOnlyTip,
      scopeHint?.trim() ? `Review scope: ${scopeHint.trim()}.` : "",
      plan?.trim() ? `Plan to review:\n${plan.trim()}` : "",
      focusLine,
      pathGuard,
      nonGoalGuard,
      evidence,
      "Verify ONLY these 3 points against the actual source code:",
      "1. File paths, symbol names, and function signatures referenced in the plan match the real codebase.",
      "2. The plan will not break existing callers, session bindings, locks, or core invariants.",
      "3. Flag any clear, much simpler reuse path or fatal logical flaw.",
      "Do NOT propose unrequested features, unrelated historical cleanups, or items listed in Non-goals.",
      "Only cite issues directly observed in files, with exact file paths and line numbers.",
      output,
    ]
      .filter(Boolean)
      .join("\n");
  }

  const scope =
    scopeHint?.trim() ||
    (reviewScope?.base_ref ? "branch changes from the resolved merge base through HEAD, plus current uncommitted changes"
      : "current uncommitted working tree changes and recent local diff");
  const evidence = [
    hasPinnedKeys ? `Resolved review scope (use these pinned commits):\n${JSON.stringify(pinned)}` : "",
    diffDigest ? `Changed hunks map (read bounded slices around these line ranges directly):\n${diffDigest}` : "",
  ].filter(Boolean).join("\n");

  if (mode === "standard") {
    return [
      "You are performing a READ-ONLY code review. Do NOT modify any files.",
      readOnlyTip,
      `Review scope: ${scope}.`,
      focusLine,
      pathGuard,
      nonGoalGuard,
      evidence,
      sampled && "Review the entire diff, including paths outside the sample.",
      "Inspect code and diff for bugs, regressions, missing error handling (file:line) and test gaps.",
      output,
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (mode === "adversarial") {
    return [
      "You are performing a SKEPTICAL ADVERSARIAL CODE REVIEW (read-only). Do NOT modify any files.",
      readOnlyTip,
      `Review scope: ${scope}.`,
      focusLine,
      pathGuard,
      nonGoalGuard,
      evidence,
      sampled && "Review the entire diff, including paths outside the sample.",
      "Assume subtle bugs exist. Actively hunt for:",
      "- Architecture flaws, leaky abstractions, and violated invariants",
      "- Race conditions, async/cleanup leaks, process/file locking bugs",
      "- Edge cases, silent failures, and security/data-loss hazards",
      "- Degenerate parameters, mutually shadowing thresholds, simplex/normalization violations, or metric false positives",
      "- Missing tests or unverified claims",
      "",
      "Only cite issues you directly observed in files or diff, with exact file paths and line numbers.",
      "Rank findings by severity.",
      output,
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    "You are performing a PRAGMATIC READ-ONLY CODE REVIEW. Do NOT modify any files.",
    readOnlyTip,
    `Review scope: ${scope}.`,
    focusLine,
    pathGuard,
    nonGoalGuard,
    evidence,
    sampled && "Review the entire scoped diff, including paths outside the sample.",
    "Focus strictly on directly observed, in-scope defects in the changed code:",
    "- Crashes, wrong logic, broken invariants, or violated acceptance criteria",
    "- Race conditions, async/cleanup leaks, process/file locking, or security/data-loss hazards",
    "- Missing error handling on real failure paths or missing tests for changed behavior",
    "",
    "Only cite issues directly observed in files or diff with exact file:line. Ignore stylistic preferences, speculative future requirements, and unrelated legacy code.",
    "Before reporting any finding, verify it against surrounding call sites and try to disprove it; drop speculative claims that do not hold up.",
    output,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Orchestrates 1:1 paired worker sessions bound to Antigravity conversations,
 * serial turn execution, Auto-Async deferral, workspace drift sync, and git evidence.
 */
export class JobManager {
  private readonly waitBridge: WaitBridge;
  private readonly guardDir: string;
  private readonly guardStore: GuardStore;
  readonly handoffStore: HandoffStore;
  private readonly contextHygieneTracker = new ContextHygieneTracker();
  private readonly detachedRunnerEntry?: string;
  private closing = false;
  private readonly orphanJobs = new Map<string, JobMeta>();
  private readonly activeJobs = new Map<string, ActiveJob>();
  private readonly preparingDetachedJobs = new Map<string, { cancelled: boolean; done: Promise<void>; resolveDone: () => void }>();
  private readonly activeByCwd = new Map<string, string>();
  private readonly activeByConversation = new Map<string, string>();
  private readonly pendingGroupCleanup = new Map<
    string,
    { handle: WorkerHandle; timer: NodeJS.Timeout; pgid?: number; pidIdentity?: string; knownMembers?: ProcessGroupMemberSnapshot[] }
  >();
  private readonly retainedLockCleanups = new Set<{
    pgid?: number;
    pidIdentity?: string;
    knownMembers: WorkerProcessRef[];
    pendingPersistence: Set<FileLock>;
    locks: FileLock[];
    timer: NodeJS.Timeout;
  }>();

  constructor(
    private readonly config: AppConfig,
    private readonly store: RunStore,
    private readonly bindingStore: BindingStore,
    private readonly registry: DriverRegistry,
    options: JobManagerOptions = {},
  ) {
    this.waitBridge = new WaitBridge(config.waitDir, { quietHb: config.waitQuietHb });
    this.guardDir = config.guardDir ? path.resolve(expandHome(config.guardDir)) : resolveGuardDir(config.bindingsFile, {});
    this.guardStore = new GuardStore(this.guardDir);
    this.handoffStore = new HandoffStore(
      config.handoffsDir ?? path.join(path.dirname(config.bindingsFile), "handoffs"),
    );
    this.detachedRunnerEntry = options.detachedRunnerEntry;
    if (!options.skipOrphanScan) {
      this.reconcileOrphans(true);
    }
  }

  async send(input: SendInput): Promise<JobBrief> {
    const cwd = this.validateCwd(input.cwd);
    const conversationId = scopedConversation(normalizeConversationId(input.conversationId, cwd), input.lane);
    const repoRoot = resolveGitRootSync(cwd);
    this.assertNotBusy(conversationId, repoRoot ?? cwd);

    const roleRouting = resolveRoleRouting("send", input.role, this.config, this.guardStore.getEffectiveSessionRouting(conversationId));
    const workerName = input.worker ?? roleRouting.worker ?? this.config.defaultWorker;
    const driver = this.registry.get(workerName);
    const permissionMode = input.permissionMode ?? roleRouting.permissionMode ?? this.config.defaultPermissionMode;
    const readOnly = permissionMode === "read-only";
    if (input.isolated && (!readOnly || !driver.capabilities?.readOnly)) {
      throw new Error("isolated send requires permission_mode=read-only and a read-only capable worker");
    }
    if (readOnly && driver.capabilities && !driver.capabilities.readOnly) {
      throw new Error(`Worker "${driver.name}" does not support read-only mode`);
    }
    const images = resolveImagePaths(cwd, input.images);
    if (images?.length && driver.capabilities && !driver.capabilities.images) {
      throw new Error(`Worker "${driver.name}" does not support image attachments`);
    }

    const baseExtraArgs = applyRoleProfileArgs(input.extraArgs ?? this.config.extraArgs, roleRouting.profile);
    const effectiveExtraArgs = readOnly && driver.sanitizeReadOnlyArgs
      ? (input.extraArgs ? baseExtraArgs : driver.sanitizeReadOnlyArgs(baseExtraArgs))
      : baseExtraArgs;
    const effectiveModel = input.model ?? (hasModelArg(effectiveExtraArgs) ? undefined : roleRouting.model) ?? this.config.defaultModel;
    const effectiveEffort = input.reasoningEffort ?? roleRouting.reasoningEffort;

    const baseLaunchParams = {
      kind: "send" as const,
      bindingOrigin: (input.conversationId?.trim() ? "conversation" : "cwd") as BindingOrigin,
      useExistingBinding: !input.newSession && !input.isolated,
      isolated: input.isolated,
      lane: input.lane,
      cwd,
      repoRoot,
      conversationId,
      prompt: input.message,
      contextPacket: input.contextPacket,
      acceptanceCriteria: input.acceptanceCriteria,
      verifyCommands: input.verifyCommands,
      onFailure: input.onFailure,
      reasoningEffort: effectiveEffort,
      allowedPaths: input.allowedPaths,
      images,
      onProgress: input.onProgress,
      worker: driver.name,
      role: roleRouting.role,
      model: effectiveModel,
      permissionMode,
      networkAccess: input.networkAccess !== undefined ? input.networkAccess
        : permissionMode === "workspace-write" && this.config.defaultWorkspaceNetwork ? true : undefined,
      extraArgs: effectiveExtraArgs,

      waitSeconds: resolveEffectiveWaitSeconds(input, this.config.defaultWaitSeconds),
      timeoutSeconds: input.timeoutSeconds,
      idleTimeoutSeconds: input.idleTimeoutSeconds,
      readOnly,
      persistBinding: !input.isolated,
    };
    const fallback = resolveFallbackTarget(input, roleRouting, this.config.defaultWorker, driver.name, effectiveModel);
    const buildSendFallbackSpec = (fb: NonNullable<typeof fallback>, strict: boolean): FallbackLaunchSpec | undefined => {
      let fbDriver: WorkerDriver;
      try {
        fbDriver = this.registry.get(fb.worker);
      } catch (err) {
        if (strict) throw err;
        return undefined;
      }
      const fbPermissionMode = input.permissionMode ?? fb.permissionMode ?? permissionMode;
      const fbReadOnly = fbPermissionMode === "read-only";
      if (strict && input.isolated && (!fbReadOnly || !fbDriver.capabilities?.readOnly)) {
        throw new Error("isolated send fallback requires read-only permission_mode and a read-only capable worker");
      }
      if (strict && fbReadOnly && fbDriver.capabilities && !fbDriver.capabilities.readOnly) {
        throw new Error(`Fallback worker "${fbDriver.name}" does not support read-only mode`);
      }
      if (strict && images?.length && fbDriver.capabilities && !fbDriver.capabilities.images) {
        throw new Error(`Fallback worker "${fbDriver.name}" does not support image attachments`);
      }
      const fbBaseExtraArgs = applyRoleProfileArgs(input.extraArgs ?? this.config.extraArgs, fb.profile);
      const fbExtraArgs = fbReadOnly && fbDriver.sanitizeReadOnlyArgs
        ? (input.extraArgs ? fbBaseExtraArgs : fbDriver.sanitizeReadOnlyArgs(fbBaseExtraArgs))
        : fbBaseExtraArgs;
      const fbNetworkAccess = input.networkAccess !== undefined
        ? input.networkAccess
        : fbPermissionMode === "workspace-write" && this.config.defaultWorkspaceNetwork ? true : undefined;
      const fbModel = fb.model ?? (hasModelArg(fbExtraArgs) ? undefined : this.config.defaultModel);
      return {
        worker: fbDriver.name,
        model: fbModel,
        reasoningEffort: fb.reasoningEffort,
        permissionMode: fbPermissionMode,
        readOnly: fbReadOnly,
        networkAccess: fbNetworkAccess,
        images,
        extraArgs: fbExtraArgs,
        useExistingBinding: baseLaunchParams.useExistingBinding,
        forceFreshSession: fbDriver.name === driver.name ? !baseLaunchParams.useExistingBinding : undefined,
      };
    };

    if (fallback && this.guardStore.getRateLimitCooldown(conversationId, driver.name, effectiveModel)) {
      const fbSpec = buildSendFallbackSpec(fallback, true)!;
      return this.launchAndWait({
        ...baseLaunchParams,
        worker: fbSpec.worker,
        model: fbSpec.model,
        reasoningEffort: fbSpec.reasoningEffort,
        permissionMode: fbSpec.permissionMode,
        readOnly: fbSpec.readOnly,
        networkAccess: fbSpec.networkAccess,
        extraArgs: fbSpec.extraArgs,
        useExistingBinding: fbSpec.useExistingBinding,
        fallbackFrom: { worker: driver.name, ...(effectiveModel ? { model: effectiveModel } : {}) },
      });
    }
    const fallbackSpec = fallback ? buildSendFallbackSpec(fallback, false) : undefined;
    return this.launchAndWait({
      ...baseLaunchParams,
      fallbackSpec,
    });
  }

  async review(input: ReviewInput): Promise<JobBrief> {
    const cwd = this.validateCwd(input.cwd);
    const conversationId = scopedConversation(normalizeConversationId(input.conversationId, cwd), input.lane);
    const repoRoot = resolveGitRootSync(cwd);
    this.assertNotBusy(conversationId, repoRoot ?? cwd);

    const roleRouting = resolveRoleRouting("review", input.role, this.config, this.guardStore.getEffectiveSessionRouting(conversationId));
    const driver = this.registry.get(input.worker ?? roleRouting.worker ?? this.config.defaultWorker);
    if (driver.capabilities && !driver.capabilities.readOnly) {
      throw new Error(`Worker "${driver.name}" does not support read-only mode`);
    }
    const images = resolveImagePaths(cwd, input.images);
    if (images?.length && driver.capabilities && !driver.capabilities.images) {
      throw new Error(`Worker "${driver.name}" does not support image attachments`);
    }

    const sessionMode = input.freshSession ? "fresh" : input.sessionMode ?? "paired";
    if (!["paired", "isolated", "fresh"].includes(sessionMode)) throw new Error("Invalid session_mode");
    const reviewTarget: ReviewTarget = input.target ?? "code";
    let prompt = "";
    if (input.previousReviewJob !== undefined) {
      if (reviewTarget === "plan" && !input.plan?.trim() && !input.paths?.some((p) => p.trim()) && !input.scopeHint?.trim()) {
        throw new Error('Plan review follow-up with previous_review_job requires revised "plan" text (or "paths"/"scope_hint")');
      }
      const id = input.previousReviewJob;
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid previous_review_job");
      const previous = this.store.getMeta(id);
      const binding = this.bindingStore.get(conversationId);
      if (!previous || previous.job_id !== id || !this.isOwnedOrAdoptedHistory(previous, conversationId, binding) ||
          previous.kind !== "review" || previous.status !== "completed") {
        throw new Error("previous_review_job must be a completed review in this conversation and lane");
      }
      const summary = previous.review_result ? undefined : this.store.getSummary(id);
      if (summary && (summary.job_id !== id || summary.kind !== "review" || summary.conversation_id !== previous.conversation_id)) {
        throw new Error("previous_review_job summary does not match the review");
      }
      prompt = formatReviewFollowup(id, previous.review_result ?? summary?.review_result, previous.review_scope ?? summary?.review_scope);
    }

    const rawExtraArgs = applyRoleProfileArgs(input.extraArgs ?? this.config.extraArgs, roleRouting.profile);
    const effectiveExtraArgs = input.extraArgs
      ? rawExtraArgs
      : (driver.sanitizeReadOnlyArgs ? driver.sanitizeReadOnlyArgs(rawExtraArgs) : rawExtraArgs);
    const effectiveModel = input.model ?? (hasModelArg(effectiveExtraArgs) ? undefined : roleRouting.model) ?? this.config.defaultModel;
    const effectiveEffort = input.reasoningEffort ?? roleRouting.reasoningEffort;

    const baseLaunchParams = {
      kind: "review" as const,
      bindingOrigin: (input.conversationId?.trim() ? "conversation" : "cwd") as BindingOrigin,
      useExistingBinding: sessionMode === "paired",
      seedPairingIfUnbound: sessionMode === "paired" && reviewTarget === "plan",
      reviewSessionMode: sessionMode,
      reviewTarget,
      lane: input.lane,
      cwd,
      repoRoot,
      conversationId,
      prompt,
      reviewInput: input,
      reasoningEffort: effectiveEffort,
      images,
      onProgress: input.onProgress,
      worker: driver.name,
      role: roleRouting.role,
      model: effectiveModel,
      permissionMode: "read-only" as const,
      extraArgs: effectiveExtraArgs,

      waitSeconds: resolveEffectiveWaitSeconds(input, this.config.defaultWaitSeconds),
      timeoutSeconds: input.timeoutSeconds,
      idleTimeoutSeconds: input.idleTimeoutSeconds,
      readOnly: true,
      persistBinding: false,
    };
    const fallback = resolveFallbackTarget(input, roleRouting, this.config.defaultWorker, driver.name, effectiveModel);
    const buildReviewFallbackSpec = (fb: NonNullable<typeof fallback>, strict: boolean): FallbackLaunchSpec | undefined => {
      let fbDriver: WorkerDriver;
      try {
        fbDriver = this.registry.get(fb.worker);
      } catch (err) {
        if (strict) throw err;
        return undefined;
      }
      if (strict && fbDriver.capabilities && !fbDriver.capabilities.readOnly) {
        throw new Error(`Fallback worker "${fbDriver.name}" does not support read-only mode`);
      }
      if (strict && images?.length && fbDriver.capabilities && !fbDriver.capabilities.images) {
        throw new Error(`Fallback worker "${fbDriver.name}" does not support image attachments`);
      }
      const fbRawExtraArgs = applyRoleProfileArgs(input.extraArgs ?? this.config.extraArgs, fb.profile);
      const fbExtraArgs = input.extraArgs
        ? fbRawExtraArgs
        : (fbDriver.sanitizeReadOnlyArgs ? fbDriver.sanitizeReadOnlyArgs(fbRawExtraArgs) : fbRawExtraArgs);
      const fbModel = fb.model ?? (hasModelArg(fbExtraArgs) ? undefined : this.config.defaultModel);
      const sameWorker = fbDriver.name === driver.name;
      return {
        worker: fbDriver.name,
        model: fbModel,
        reasoningEffort: fb.reasoningEffort,
        permissionMode: "read-only",
        readOnly: true,
        images,
        extraArgs: fbExtraArgs,
        useExistingBinding: sameWorker ? false : baseLaunchParams.useExistingBinding,
        forceFreshSession: sameWorker ? true : undefined,
      };
    };

    if (fallback && this.guardStore.getRateLimitCooldown(conversationId, driver.name, effectiveModel)) {
      const fbSpec = buildReviewFallbackSpec(fallback, true)!;
      const sameWorker = fbSpec.worker === driver.name;
      return this.launchAndWait({
        ...baseLaunchParams,
        worker: fbSpec.worker,
        model: fbSpec.model,
        reasoningEffort: fbSpec.reasoningEffort,
        extraArgs: fbSpec.extraArgs,
        useExistingBinding: fbSpec.useExistingBinding,
        seedPairingIfUnbound: sameWorker ? false : baseLaunchParams.seedPairingIfUnbound,
        reviewSessionMode: sameWorker ? "fresh" : baseLaunchParams.reviewSessionMode,
        fallbackFrom: { worker: driver.name, ...(effectiveModel ? { model: effectiveModel } : {}) },
      });
    }
    const fallbackSpec = fallback ? buildReviewFallbackSpec(fallback, false) : undefined;
    return this.launchAndWait({
      ...baseLaunchParams,
      fallbackSpec,
    });
  }

  session(input: SessionActionInput): Record<string, unknown> {
    this.reconcileOrphans();
    if (input.action === "list" && input.lane === undefined) {
      return { bindings: this.bindingStore.list().map(formatBindingView) };
    }
    const cwd = input.cwd && (input.action !== "history" || !input.conversationId?.trim()) ? this.validateCwd(input.cwd) : undefined;
    const conversationId = scopedConversation(input.conversationId?.trim() || (cwd ? `cwd:${cwd}` : undefined), input.lane);
    if (input.action === "history") {
      const all = this.store.queryRuns({ conversationId, worker: input.worker, limit: Infinity });
      const offset = Math.max(0, input.offset ?? 0);
      const limit = Math.min(200, Math.max(1, input.limit ?? 20));
      return { conversation_id: conversationId, total: all.length, offset, limit,
        usage_totals: aggregateConversationUsage(all), recent_trend: computeRecentTrend(all),
        jobs: all.slice(offset, offset + limit).map((meta) => {
          const brief = this.briefForMeta(meta);
          return input.verbose ? brief : historyRow(meta, brief);
        }) };
    }
    if (input.action === "list") {
      const binding = this.bindingStore.get(conversationId!);
      return { bindings: binding ? [formatBindingView(binding)] : [] };
    }

    if (input.action === "route") {
      const scope = input.scope ?? "session";
      if (scope !== "session" && scope !== "global") {
        throw new Error(`Invalid route scope "${String(scope)}". Expected "session" or "global".`);
      }
      const hasFallbackUpdate =
        input.fallbackWorker !== undefined ||
        input.fallbackModel !== undefined ||
        input.fallbackReasoningEffort !== undefined ||
        input.fallbackPermissionMode !== undefined;
      if (input.clearFallback && hasFallbackUpdate) {
        throw new Error("Cannot combine clear_fallback with fallback_* options.");
      }
      const hasSlotOverride =
        input.worker !== undefined ||
        input.model !== undefined ||
        input.reasoningEffort !== undefined ||
        input.permissionMode !== undefined ||
        input.profile !== undefined ||
        hasFallbackUpdate ||
        input.clearFallback === true;
      if (hasSlotOverride && !input.targetRole) {
        throw new Error("target_role is required when specifying role override fields.");
      }

      const configFile = this.config.rolesConfigFile ?? path.join(path.dirname(this.config.bindingsFile), "config.json");
      if (scope === "global") {
        if (input.clear === true) {
          throw new Error("Use preset or `ccx config unset <role>` to reset global roles.");
        }
        if (!input.preset && !input.targetRole) {
          throw new Error("Specify preset or target_role for action='route' with scope='global'.");
        }
        let loaded = loadRolesConfig(configFile);
        let resolvedGlobalPreset: ReturnType<typeof resolvePresetSpec>;
        if (input.preset) {
          resolvedGlobalPreset = resolvePresetSpec(input.preset, loaded.presets);
          if (!resolvedGlobalPreset) {
            const available = Object.entries(loaded.presets)
              .map(([name, spec]) => (spec.description ? `${name} (${spec.description})` : name))
              .join(", ");
            throw new Error(`Unknown preset "${input.preset}". Available presets: ${available}`);
          }
        }
        let nextGlobalSpec: RoleModelSpec | undefined;
        if (input.targetRole) {
          const baseSpec = resolvedGlobalPreset
            ? resolvedGlobalPreset.spec.roles[input.targetRole]
            : loaded.roles[input.targetRole];
          nextGlobalSpec = mergeRoleSlot(baseSpec, input);
        }
        if (resolvedGlobalPreset) {
          loaded = useRolePreset(configFile, resolvedGlobalPreset.name);
        }
        if (input.targetRole && nextGlobalSpec) {
          loaded = saveRoleConfig(configFile, input.targetRole, nextGlobalSpec);
        }
        return {
          scope: "global",
          config_file: loaded.path,
          active_preset: loaded.activePreset ?? null,
          roles: loaded.roles,
          effective_roles: buildEffectiveRoles(this.config),
        };
      }

      if (!conversationId) {
        throw new Error("conversation_id (or cwd) is required for worker_session action 'route' with scope='session'.");
      }
      if (input.clear === true) {
        this.guardStore.setSessionRouting(conversationId, () => undefined);
        const effectiveRouting = this.guardStore.getEffectiveSessionRouting(conversationId);
        return {
          scope: "session",
          conversation_id: conversationId,
          cleared: true,
          session_routing: effectiveRouting ?? null,
          effective_roles: buildEffectiveRoles(this.config, effectiveRouting),
        };
      }
      if (!input.preset && !input.targetRole) {
        throw new Error("Specify preset, target_role, or clear=true for action='route' with scope='session'.");
      }
      const loadedGlobal = loadRolesConfig(configFile);
      let resolvedPreset: ReturnType<typeof resolvePresetSpec>;
      if (input.preset) {
        resolvedPreset = resolvePresetSpec(input.preset, loadedGlobal.presets);
        if (!resolvedPreset) {
          const available = Object.entries(loadedGlobal.presets)
            .map(([name, spec]) => (spec.description ? `${name} (${spec.description})` : name))
            .join(", ");
          throw new Error(`Unknown preset "${input.preset}". Available presets: ${available}`);
        }
      }
      const inheritedRouting = this.guardStore.getEffectiveSessionRouting(conversationId);
      const inheritedPresetRoles = inheritedRouting?.preset
        ? resolvePresetSpec(inheritedRouting.preset, loadedGlobal.presets)?.spec.roles
        : undefined;
      const now = new Date().toISOString();
      this.guardStore.setSessionRouting(conversationId, (prev) => {
        const base: SessionRoutingState = resolvedPreset
          ? { preset: resolvedPreset.name, updated_at: now }
          : { ...(prev ? { ...prev, ...(prev.roles ? { roles: { ...prev.roles } } : {}) } : {}), updated_at: now };
        if (input.targetRole) {
          const presetRoles = resolvedPreset
            ? resolvedPreset.spec.roles
            : base.preset
              ? resolvePresetSpec(base.preset, loadedGlobal.presets)?.spec.roles
              : undefined;
          const existingEffective = resolvedPreset
            ? resolvedPreset.spec.roles[input.targetRole] ?? loadedGlobal.roles[input.targetRole]
            : base.roles?.[input.targetRole] ??
              presetRoles?.[input.targetRole] ??
              inheritedRouting?.roles?.[input.targetRole] ??
              inheritedPresetRoles?.[input.targetRole] ??
              loadedGlobal.roles[input.targetRole];
          const nextRoles = { ...(base.roles ?? {}) };
          nextRoles[input.targetRole] = mergeRoleSlot(existingEffective, input);
          base.roles = nextRoles;
        }
        return base;
      });
      const effectiveRouting = this.guardStore.getEffectiveSessionRouting(conversationId);
      return {
        scope: "session",
        conversation_id: conversationId,
        session_routing: effectiveRouting ?? null,
        effective_roles: buildEffectiveRoles(this.config, effectiveRouting),
      };
    }

    if (!conversationId) {
      throw new Error(
        `conversation_id (or cwd) is required for worker_session action "${input.action}".`,
      );
    }

    if (input.action === "handoff") {
      return this.handleHandoff(input, conversationId, cwd);
    }
    if (input.action === "adopt") {
      return this.handleAdopt(input, conversationId, cwd);
    }

    const indexed = this.bindingStore.get(conversationId);
    const bindingJobId = indexed?.active_job_id || indexed?.latest_job_id;
    if (bindingJobId) this.reconcileJob(bindingJobId);
    const latestJobId = this.store.queryRuns({ conversationId, limit: 1 })[0]?.job_id;
    if (latestJobId && latestJobId !== bindingJobId) this.reconcileJob(latestJobId);

    if (input.action === "direct_patch") {
      if (!cwd) {
        throw new Error("cwd is required for worker_session action 'direct_patch'.");
      }
      if (!input.paths?.length) {
        throw new Error("paths (1-2 exact source files) is required for worker_session action 'direct_patch'.");
      }
      const state = this.guardStore.grantDirectPatch(conversationId, cwd, input.paths, "worker_session", 50);
      return {
        granted: true,
        conversation_id: conversationId,
        allowed_files: state.direct_patch!.allowed_files,
        max_lines: state.direct_patch!.max_lines,
      };
    }

    if (input.action === "get") {
      const binding = this.bindingStore.get(conversationId);
      const activeJobId = this.activeByConversation.get(conversationId);
      const all = this.store.queryRuns({ conversationId, limit: Infinity });
      const configFile = this.config.rolesConfigFile ?? path.join(path.dirname(this.config.bindingsFile), "config.json");
      const loaded = loadRolesConfig(configFile);
      const sessionRouting = this.guardStore.getEffectiveSessionRouting(conversationId);
      return {
        conversation_id: conversationId,
        bound: Boolean(binding),
        binding: binding ? formatBindingView(binding) : null,
        guard_state: this.guardStore.get(conversationId) ?? null,
        session_routing: sessionRouting ?? null,
        active_preset: loaded.activePreset ?? null,
        effective_roles: buildEffectiveRoles(this.config, sessionRouting),
        usage_totals: aggregateConversationUsage(all),
        recent_trend: computeRecentTrend(all),
        active_job_id: activeJobId ?? null,
        binding_origin: conversationId.startsWith("cwd:") ? "cwd" : "conversation",
        permission_mode: activeJobId ? this.store.getMeta(activeJobId)?.permission_mode : binding?.last_permission_mode,
        takeover_command: binding
          ? this.resolveTakeoverCommand(binding.worker, binding.session_id, binding.cwd)
          : undefined,
      };
    }

    if (input.action === "reset") {
      const activeJobId = this.activeByConversation.get(conversationId);
      if (activeJobId) {
        throw new Error(
          `Cannot reset binding while job ${activeJobId} is still running. Call worker_wait or worker_cancel first.`,
        );
      }
      const lock = this.acquireSlotLock(`conversation:${conversationId}`);
      try {
        const prev = this.bindingStore.get(conversationId);
        const removed = this.bindingStore.delete(conversationId);
        this.guardStore.delete(conversationId);
        return { reset: removed, conversation_id: conversationId, previous_session_id: prev?.session_id ?? null };
      } finally { lock.release(); }
    }

    // action === "bind"
    if (!input.sessionId?.trim()) {
      throw new Error("session_id is required for worker_session action 'bind'.");
    }
    if (!cwd) {
      throw new Error("cwd is required for worker_session action 'bind'.");
    }
    const activeJobId = this.activeByConversation.get(conversationId);
    if (activeJobId) {
      throw new Error(
        `Cannot rebind while job ${activeJobId} is still running. Call worker_wait or worker_cancel first.`,
      );
    }
    const workerName = input.worker ?? this.config.defaultWorker;
    const driver = this.registry.get(workerName);
    const now = new Date().toISOString();
    const lock = this.acquireSlotLock(`conversation:${conversationId}`);
    try {
      const existing = this.bindingStore.get(conversationId);
      const sessionId = input.sessionId.trim();
      const sameSession = existing?.session_id === sessionId && existing.worker === driver.name;
      const keepReviewSlot = Boolean(existing?.review_worker && existing?.review_session_id);
      const turns = this.store.queryRuns({ conversationId, sessionId, worker: driver.name, limit: Infinity });
      const binding: SessionBinding = {
        conversation_id: conversationId,
        worker: driver.name,
        session_id: sessionId,
        cwd,
        turn_count: sameSession ? existing.turn_count : 0,
        turn_high_water: turns.reduce((max, turn) => Math.max(max, turn.turn_number),
          sameSession ? Math.max(existing.turn_count, existing.turn_high_water ?? 0) : 0),
        last_job_id: sameSession ? existing.last_job_id : "",
        latest_job_id: existing?.latest_job_id,
        review_session_id: existing?.review_session_id,
        review_worker: existing?.review_worker,
        latest_review_job_id: existing?.latest_review_job_id,
        review_turn_count: keepReviewSlot ? existing?.review_turn_count : undefined,
        last_review_context_tokens: keepReviewSlot ? existing?.last_review_context_tokens : undefined,
        last_review_turn_input_tokens: keepReviewSlot ? existing?.last_review_turn_input_tokens : undefined,
        active_job_id: null,
        last_session_turn_job_id: undefined,
        last_session_usage: undefined,
        last_session_usage_job_id: undefined,
        adopted_lineage: sameSession ? existing?.adopted_lineage : undefined,
        last_worker_context_tokens: sameSession ? existing?.last_worker_context_tokens : undefined,
        last_worker_context_session_id: sameSession ? existing?.last_worker_context_session_id : undefined,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      this.bindingStore.set(binding);
      return {
        bound: true,
        binding,
        takeover_command: driver.takeoverCommand(binding.session_id, cwd),
      };
    } finally { lock.release(); }
  }

  defaultBriefDetail(): BriefDetail {
    return this.config.defaultDetail ?? "compact";
  }

  private resolveContextHygieneThresholds(): {
    warnTokens: number;
    workerWarnTokens: number;
    reviewWarnTurns: number;
    reviewWarnTurnInputTokens: number;
  } {
    const envRaw = process.env.COMMANDCODEX_CONTEXT_WARN_TOKENS;
    const envTokens = envRaw !== undefined ? parseContextWarnTokens(envRaw) : undefined;
    const warnTokens =
      envTokens === 0
        ? 0
        : (this.config.contextWarnTokens ?? envTokens ?? DEFAULT_CONTEXT_WARN_TOKENS);
    const workerEnvRaw = process.env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS;
    const workerEnvTokens = workerEnvRaw !== undefined ? parseWorkerContextWarnTokens(workerEnvRaw) : undefined;
    const workerWarnTokens =
      workerEnvTokens === 0
        ? 0
        : (this.config.workerContextWarnTokens ?? workerEnvTokens ?? DEFAULT_WORKER_CONTEXT_WARN_TOKENS);
    const reviewTurnsEnvRaw = process.env.COMMANDCODEX_REVIEW_WARN_TURNS;
    const reviewTurnsEnv = reviewTurnsEnvRaw !== undefined ? parseReviewWarnTurns(reviewTurnsEnvRaw) : undefined;
    const reviewWarnTurns =
      reviewTurnsEnv === 0
        ? 0
        : (this.config.reviewWarnTurns ?? reviewTurnsEnv ?? DEFAULT_REVIEW_WARN_TURNS);
    const reviewTokensEnvRaw = process.env.COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS;
    const reviewTokensEnv = reviewTokensEnvRaw !== undefined
      ? parseReviewWarnTurnInputTokens(reviewTokensEnvRaw)
      : undefined;
    const reviewWarnTurnInputTokens =
      reviewTokensEnv === 0
        ? 0
        : (this.config.reviewWarnTurnInputTokens ?? reviewTokensEnv ?? DEFAULT_REVIEW_WARN_TURN_INPUT_TOKENS);
    return { warnTokens, workerWarnTokens, reviewWarnTurns, reviewWarnTurnInputTokens };
  }

  private computeTaskHygieneMetrics(
    meta: JobMeta | undefined,
    binding: SessionBinding | undefined,
  ): { reviewTurnCount?: number; reviewTurnInputTokens?: number; workerContextTokens?: number } {
    if (!meta) return {};
    const workerContextTokens =
      typeof meta.worker_context_tokens === "number" &&
      Number.isFinite(meta.worker_context_tokens) &&
      meta.worker_context_tokens > 0
        ? Math.round(meta.worker_context_tokens)
        : undefined;
    if (meta.kind !== "review") return { workerContextTokens };
    const sameReviewSlot = Boolean(
      binding &&
      meta.session_id &&
      binding.review_worker === meta.worker &&
      binding.review_session_id === meta.session_id,
    );
    const reviewTurnCount =
      typeof meta.turn_number === "number" && Number.isFinite(meta.turn_number) && meta.turn_number > 0
        ? Math.round(meta.turn_number)
        : (sameReviewSlot ? (binding?.review_turn_count ?? 0) + 1 : 1);
    const turnInput = meta.turn_usage?.input_tokens;
    const reviewTurnInputTokens =
      typeof turnInput === "number" && Number.isFinite(turnInput) && turnInput >= 0
        ? Math.round(turnInput)
        : undefined;
    return { reviewTurnCount, reviewTurnInputTokens, workerContextTokens };
  }

  private filterPersistedContextHygiene(brief: JobBrief): JobBrief {
    if (brief.context_hygiene === undefined) return brief;
    const { warnTokens, workerWarnTokens, reviewWarnTurns, reviewWarnTurnInputTokens } =
      this.resolveContextHygieneThresholds();
    const filtered = filterContextHygieneHint(brief.context_hygiene, {
      hostEnabled: warnTokens > 0,
      workerEnabled: workerWarnTokens > 0,
      reviewTurnsEnabled: reviewWarnTurns > 0,
      reviewTurnInputEnabled: reviewWarnTurnInputTokens > 0,
    });
    if (filtered !== undefined) return { ...brief, context_hygiene: filtered };
    const { context_hygiene: _omitted, ...rest } = brief;
    return rest;
  }

  private withContextHygiene(
    brief: JobBrief,
    currentMeta?: JobMeta,
    taskMetrics?: { reviewTurnCount?: number; reviewTurnInputTokens?: number; workerContextTokens?: number },
  ): JobBrief {
    try {
      const { warnTokens, workerWarnTokens, reviewWarnTurns, reviewWarnTurnInputTokens } =
        this.resolveContextHygieneThresholds();
      if (brief.context_hygiene !== undefined) return this.filterPersistedContextHygiene(brief);
      if (
        warnTokens === 0 &&
        workerWarnTokens === 0 &&
        reviewWarnTurns === 0 &&
        reviewWarnTurnInputTokens === 0
      ) {
        return brief;
      }
      const meta = currentMeta ?? this.store.getMeta(brief.job_id);
      const binding = meta?.conversation_id ? this.bindingStore.get(meta.conversation_id) : undefined;
      const metrics = taskMetrics ?? this.computeTaskHygieneMetrics(meta, binding);
      const hint = this.contextHygieneTracker.evaluate(brief, {
        warnTokens,
        workerWarnTokens,
        reviewWarnTurns,
        reviewWarnTurnInputTokens,
        reviewTurnCount: metrics.reviewTurnCount,
        reviewTurnInputTokens: metrics.reviewTurnInputTokens,
        workerContextTokens: metrics.workerContextTokens ?? meta?.worker_context_tokens,
        isolated: meta?.isolated,
        guardStore: this.guardStore,
      });
      return hint ? { ...brief, context_hygiene: hint } : brief;
    } catch {
      return brief;
    }
  }

  private adoptWorkerContextWarning(
    binding: SessionBinding | undefined,
    conversationId: string,
  ): { worker_context_warning?: WorkerContextHygieneHint; review_context_warning?: WorkerContextHygieneHint } {
    try {
      if (!binding) return {};
      const { workerWarnTokens, reviewWarnTurns, reviewWarnTurnInputTokens } =
        this.resolveContextHygieneThresholds();
      let workerWarning: WorkerContextHygieneHint | undefined;
      let reviewWarning: WorkerContextHygieneHint | undefined;
      const workerCooldowns: Array<{ key: string; tokens: number }> = [];
      let reviewTurnsCooldown: { key: string; value: number } | undefined;
      let reviewTokensCooldown: { key: string; value: number } | undefined;

      if (workerWarnTokens > 0 && binding.session_id) {
        const tokens = resolveWorkerContextTokens({
          worker: binding.worker,
          sessionId: binding.session_id,
          recordedContextTokens: binding.last_worker_context_tokens,
        });
        if (tokens !== undefined) {
          const warning = buildWorkerContextHygieneHint({
            worker: binding.worker,
            sessionId: binding.session_id,
            contextTokens: tokens,
            warnTokens: workerWarnTokens,
            slot: "execute",
          });
          if (warning) {
            workerWarning = warning;
            workerCooldowns.push({ key: `${binding.worker}:${binding.session_id}`, tokens });
          }
        }
      }

      const reviewWorker = binding.review_worker?.trim();
      const reviewSessionId = binding.review_session_id?.trim();
      if (reviewWorker && reviewSessionId) {
        const directTokens = resolveWorkerContextTokens({
          worker: reviewWorker,
          sessionId: reviewSessionId,
          recordedContextTokens: binding.last_review_context_tokens,
        });
        const useDirect = directTokens !== undefined && workerWarnTokens > 0;
        if (useDirect) {
          const warning = buildWorkerContextHygieneHint({
            worker: reviewWorker,
            sessionId: reviewSessionId,
            contextTokens: directTokens,
            warnTokens: workerWarnTokens,
            slot: "review",
          });
          if (warning) {
            reviewWarning = warning;
            workerCooldowns.push({ key: `${reviewWorker}:${reviewSessionId}`, tokens: directTokens });
          }
        } else {
          const turns = binding.review_turn_count;
          const turnInput = binding.last_review_turn_input_tokens;
          const turnsTriggered =
            reviewWarnTurns > 0 && typeof turns === "number" && turns >= reviewWarnTurns;
          const tokensTriggered =
            reviewWarnTurnInputTokens > 0 && typeof turnInput === "number" && turnInput >= reviewWarnTurnInputTokens;
          if (turnsTriggered || tokensTriggered) {
            const warning = buildReviewTurnContextHint({
              worker: reviewWorker,
              sessionId: reviewSessionId,
              reviewTurnCount: turns,
              reviewTurnInputTokens: turnInput,
              thresholdTurns: reviewWarnTurns,
              thresholdTurnInputTokens: reviewWarnTurnInputTokens,
            });
            if (warning) {
              reviewWarning = warning;
              if (turnsTriggered && typeof turns === "number") {
                reviewTurnsCooldown = { key: `${reviewWorker}:${reviewSessionId}`, value: turns };
              }
              if (tokensTriggered && typeof turnInput === "number") {
                reviewTokensCooldown = { key: `${reviewWorker}:${reviewSessionId}`, value: turnInput };
              }
            }
          }
        }
      }

      if (workerWarning || reviewWarning) {
        try {
          this.guardStore.updateContextHygiene(conversationId, (prev) => {
            const next: GuardContextHygieneState = {
              ...(prev ?? {}),
              ...(prev?.last_warned_worker_tokens ? { last_warned_worker_tokens: { ...prev.last_warned_worker_tokens } } : {}),
              ...(prev?.last_warned_worker_job_id ? { last_warned_worker_job_id: { ...prev.last_warned_worker_job_id } } : {}),
              ...(prev?.last_warned_review_turns ? { last_warned_review_turns: { ...prev.last_warned_review_turns } } : {}),
              ...(prev?.last_warned_review_turn_input_tokens
                ? { last_warned_review_turn_input_tokens: { ...prev.last_warned_review_turn_input_tokens } }
                : {}),
              ...(prev?.evaluated_job_ids ? { evaluated_job_ids: [...prev.evaluated_job_ids] } : {}),
              updated_at: prev?.updated_at ?? new Date().toISOString(),
            };
            for (const entry of workerCooldowns) {
              next.last_warned_worker_tokens = {
                ...(next.last_warned_worker_tokens ?? {}),
                [entry.key]: entry.tokens,
              };
            }
            if (reviewTurnsCooldown) {
              next.last_warned_review_turns = {
                ...(next.last_warned_review_turns ?? {}),
                [reviewTurnsCooldown.key]: reviewTurnsCooldown.value,
              };
            }
            if (reviewTokensCooldown) {
              next.last_warned_review_turn_input_tokens = {
                ...(next.last_warned_review_turn_input_tokens ?? {}),
                [reviewTokensCooldown.key]: reviewTokensCooldown.value,
              };
            }
            return { next, result: undefined };
          });
        } catch {
          // Best-effort cooldown persistence.
        }
      }

      return {
        ...(workerWarning ? { worker_context_warning: workerWarning } : {}),
        ...(reviewWarning ? { review_context_warning: reviewWarning } : {}),
      };
    } catch {
      return {};
    }
  }

  async wait(
    jobId?: string,
    waitSeconds?: number,
    conversationId?: string,
    onProgress?: ProgressListener,
    lane?: string,
  ): Promise<JobBrief> {
    const resolvedJobId = this.resolveJobIdForControl(jobId, scopedConversation(conversationId, lane), {
      allowAdoptedHistory: false,
    });
    this.reconcileJob(resolvedJobId);
    const active = this.activeJobs.get(resolvedJobId);
    if (!active) {
      if (this.orphanJobs.has(resolvedJobId) || this.preparingDetachedJobs.has(resolvedJobId)) {
        return this.waitForExternalJob(resolvedJobId, waitSeconds, onProgress);
      }
      const meta = this.store.getMeta(resolvedJobId);
      if (meta) return this.withContextHygiene(this.briefForMeta(meta));
      throw new Error(`Job "${resolvedJobId}" not found.`);
    }

    const boundedWait = this.clampWaitSeconds(
      waitSeconds ?? this.config.defaultWaitSeconds,
    );
    const unsubscribe = this.subscribeProgress(active, onProgress);
    try { return await this.waitForCompletionOrDefer(active, boundedWait); }
    finally { unsubscribe(); }
  }

  status(
    jobId?: string,
    limit = 10,
    conversationId?: string,
    lane?: string,
  ): JobBrief | {
    conversation_id?: string;
    binding: BindingView | null;
    active_job_id: string | null;
    jobs: JobBrief[];
  } {
    conversationId = scopedConversation(conversationId, lane);
    this.reconcileOrphans();
    if (conversationId !== undefined && !conversationId.trim()) throw new Error("conversation_id must not be empty");
    if (jobId) {
      jobId = this.resolveJobIdForControl(jobId, conversationId, { allowAdoptedHistory: true });
      this.reconcileJob(jobId);
      const active = this.activeJobs.get(jobId);
      if (active) {
        return this.buildRunningBrief(active);
      }
      const meta = this.store.getMeta(jobId);
      if (meta) return this.briefForMeta(meta);
      throw new Error(`Job "${jobId}" not found.`);
    }

    const trimmedConv = conversationId?.trim();
    const indexed = trimmedConv ? this.bindingStore.get(trimmedConv) : undefined;
    const bindingJobId = indexed?.active_job_id || indexed?.latest_job_id;
    if (bindingJobId) this.reconcileJob(bindingJobId);
    const metas = this.store.queryRuns({ conversationId: trimmedConv, limit });
    const jobs = metas.map((meta) => {
      if (meta.status !== "running" || this.activeJobs.has(meta.job_id)) return this.briefForMeta(meta);
      this.reconcileJob(meta.job_id);
      return this.briefForMeta(this.store.getMeta(meta.job_id) ?? meta);
    });
    const binding = trimmedConv ? this.bindingStore.get(trimmedConv) : undefined;
    return {
      conversation_id: trimmedConv,
      binding: binding ? formatBindingView(binding) : null,
      active_job_id: trimmedConv ? this.activeByConversation.get(trimmedConv) ?? null : null,
      jobs,
    };
  }

  async cancel(jobId?: string, conversationId?: string, lane?: string): Promise<JobBrief> {
    conversationId = scopedConversation(conversationId, lane);
    this.reconcileOrphans();
    const resolvedJobId = this.resolveJobIdForControl(jobId, conversationId, { allowAdoptedHistory: false });
    const prep = this.preparingDetachedJobs.get(resolvedJobId);
    if (prep) {
      prep.cancelled = true;
      await prep.done;
      return this.wait(resolvedJobId, 0, conversationId);
    }
    this.reconcileJob(resolvedJobId);
    const active = this.activeJobs.get(resolvedJobId);
    if (!active) {
      const meta = this.store.getMeta(resolvedJobId);
      if (!meta) {
        throw new Error(`Job "${resolvedJobId}" not found.`);
      }
      if (meta.status === "running") {
        const runnerPid = meta.runner_pid;
        const runnerAlive = () => isProcessAlive(runnerPid, meta.runner_identity);
        if (runnerPid && runnerAlive()) {
          let currentMeta = meta;
          let knownWorkerMembers = snapshotProcessGroupMembers(meta.pgid ?? meta.pid, meta.pid_identity);
          const refreshWorkerMembers = () => {
            const workerPgid = currentMeta.pgid ?? currentMeta.pid;
            const refreshedMembers = snapshotProcessGroupMembers(workerPgid, currentMeta.pid_identity);
            if (!refreshedMembers.length) return;
            const merged = new Map<number, ProcessGroupMemberSnapshot>();
            for (const member of [...knownWorkerMembers, ...refreshedMembers]) merged.set(member.pid, member);
            knownWorkerMembers = [...merged.values()];
          };
          const survivingKnownMembers = () =>
            knownWorkerMembers.filter((member) => isProcessAlive(member.pid, member.identity));
          const workerStillAlive = () =>
            this.workerAlive(currentMeta) || survivingKnownMembers().length > 0;
          const cleanupSurvivingWorker = async () => {
            currentMeta = this.store.getMeta(resolvedJobId) ?? currentMeta;
            refreshWorkerMembers();
            if (!workerStillAlive()) return;
            const workerPgid = currentMeta.pgid ?? currentMeta.pid;
            const canForceKillWorkerGroup = workerPgid !== undefined &&
              isProcessGroupAlive(workerPgid, currentMeta.pid_identity, { strictIdentity: true, knownMembers: knownWorkerMembers });
            const canForceKillWorkerPid = currentMeta.pid !== undefined &&
              isProcessAlive(currentMeta.pid, currentMeta.pid_identity, { strictIdentity: true });
            let killedMember = false;
            if (canForceKillWorkerGroup) {
              forceKillProcessGroup(workerPgid, {
                expectedIdentity: currentMeta.pid_identity,
                strictIdentity: true,
                knownMembers: knownWorkerMembers,
              });
            }
            if (canForceKillWorkerPid && currentMeta.pid !== undefined && (!canForceKillWorkerGroup || currentMeta.pid !== workerPgid)) {
              forceKillProcessGroup(currentMeta.pid, {
                expectedIdentity: currentMeta.pid_identity,
                strictIdentity: true,
              });
            }
            for (const member of knownWorkerMembers) {
              if (isProcessAlive(member.pid, member.identity, { strictIdentity: true })) {
                try {
                  process.kill(member.pid, "SIGKILL");
                  killedMember = true;
                } catch { /* Worker member may have exited. */ }
              }
            }
            if (canForceKillWorkerGroup || canForceKillWorkerPid || killedMember) {
              const workerDeadline = Date.now() + 1000;
              while (workerStillAlive() && Date.now() < workerDeadline) await delay(50);
            }
          };
          const finalizeTerminalIfClean = async (): Promise<{ terminal?: JobBrief; dirty?: boolean }> => {
            currentMeta = this.store.getMeta(resolvedJobId) ?? currentMeta;
            if (currentMeta.status === "running") return {};
            if (workerStillAlive()) {
              await cleanupSurvivingWorker();
              if (workerStillAlive()) return { dirty: true };
            }
            this.forgetOrphan(currentMeta);
            return { terminal: this.briefForMeta(currentMeta) };
          };
          if (isProcessAlive(runnerPid, meta.runner_identity, { strictIdentity: true })) {
            try { process.kill(runnerPid, "SIGTERM"); } catch { /* Runner may have exited. */ }
          }
          const graceDeadline = Date.now() + 3500;
          while (Date.now() < graceDeadline) {
            if (!runnerAlive()) {
              const check = await finalizeTerminalIfClean();
              if (check.terminal) return check.terminal;
              if (check.dirty) break;
            }
            await delay(50);
          }
          let terminalCheck = await finalizeTerminalIfClean();
          if (terminalCheck.terminal) return terminalCheck.terminal;
          await cleanupSurvivingWorker();
          if (!workerStillAlive()) {
            const finalizeDeadline = Date.now() + 5000;
            while (runnerAlive() && Date.now() < finalizeDeadline) {
              terminalCheck = await finalizeTerminalIfClean();
              if (terminalCheck.terminal) return terminalCheck.terminal;
              if (terminalCheck.dirty) break;
              await delay(50);
            }
          }
          terminalCheck = await finalizeTerminalIfClean();
          if (terminalCheck.terminal) return terminalCheck.terminal;
          if (isProcessGroupAlive(runnerPid, meta.runner_identity, { strictIdentity: true }) ||
              isProcessAlive(runnerPid, meta.runner_identity, { strictIdentity: true })) {
            forceKillProcessGroup(runnerPid, {
              expectedIdentity: meta.runner_identity,
              strictIdentity: true,
            });
          }
          const forceDeadline = Date.now() + 1000;
          while ((workerStillAlive() || runnerAlive()) && Date.now() < forceDeadline) {
            await delay(50);
          }
          const stillWorker = workerStillAlive();
          const stillRunner = runnerAlive();
          if (stillWorker || stillRunner) {
            const workerTarget = describeWorkerTarget(currentMeta);
            const workerPgid = currentMeta.pgid ?? currentMeta.pid;
            const workerProbe = {
              pid: stillWorker && isProcessAlive(currentMeta.pid, currentMeta.pid_identity) ? currentMeta.pid : undefined,
              pgid: stillWorker && isProcessGroupAlive(workerPgid, currentMeta.pid_identity) ? workerPgid : undefined,
            };
            const targets = [
              stillRunner ? `detached runner pid ${runnerPid}` : undefined,
              stillWorker ? workerTarget : undefined,
            ].filter(Boolean).join(" and ");
            const notices = [
              stillRunner ? darwinStrictIdentityNotice(meta.runner_identity, `detached runner pid ${runnerPid}`, { pid: runnerPid }) : undefined,
              stillWorker ? darwinStrictIdentityNotice(currentMeta.pid_identity, workerTarget, workerProbe) : undefined,
            ].filter((value): value is string => Boolean(value));
            const uniqueNotices = [...new Set(notices)];
            throw new Error(uniqueNotices.length
              ? `${targets} still alive; cancellation refused because ${uniqueNotices.join("; ")}`
              : `${targets} still alive; cancellation has not completed`);
          }
          terminalCheck = await finalizeTerminalIfClean();
          if (terminalCheck.terminal) return terminalCheck.terminal;
          this.forgetOrphan(currentMeta);
          currentMeta.status = "cancelled";
          currentMeta.finished_at = new Date().toISOString();
          currentMeta.updated_at = currentMeta.finished_at;
          currentMeta.duration_ms = Math.max(0, Date.now() - Date.parse(currentMeta.created_at));
          currentMeta.error = "Cancelled by supervisor";
          this.ensureIncompleteReviewResult(currentMeta, "Review job cancelled before completion.");
          const brief = this.briefFromStoredMeta(currentMeta, true);
          this.store.writeSummary(resolvedJobId, brief);
          this.store.writeMeta(currentMeta);
          this.clearActiveJob(currentMeta);
          this.waitBridge.writeTerminal(brief);
          return brief;
        }
        if (this.workerAlive(meta)) {
          const pgid = meta.pgid ?? meta.pid;
          const knownMembers = snapshotProcessGroupMembers(pgid, meta.pid_identity);
          const orphanAlive = () => this.workerAlive(meta) || this.hasLiveKnownMembers(knownMembers);
          const strictGroupTarget = () =>
            pgid && isProcessGroupAlive(pgid, meta.pid_identity, { strictIdentity: true, knownMembers }) ? -pgid : undefined;
          const strictPidTarget = () =>
            isProcessAlive(meta.pid, meta.pid_identity, { strictIdentity: true }) ? meta.pid : undefined;
          const target = strictGroupTarget() ?? strictPidTarget();
          if (target) {
            try { process.kill(target, "SIGTERM"); } catch { /* Worker may have exited. */ }
          }
          const forceAt = Date.now() + 500;
          const deadline = target ? Date.now() + 2000 : Date.now();
          let forced = false;
          while (orphanAlive() && Date.now() < deadline) {
            if (!forced && Date.now() >= forceAt) {
              if (pgid !== undefined) {
                forceKillProcessGroup(pgid, {
                  expectedIdentity: meta.pid_identity,
                  strictIdentity: true,
                  knownMembers,
                });
              }
              if (meta.pid !== undefined && meta.pid !== pgid) {
                forceKillProcessGroup(meta.pid, {
                  expectedIdentity: meta.pid_identity,
                  strictIdentity: true,
                });
              }
              for (const member of knownMembers) {
                if (isProcessAlive(member.pid, member.identity, { strictIdentity: true })) {
                  try { process.kill(member.pid, "SIGKILL"); } catch { /* Member may have exited. */ }
                }
              }
              forced = true;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          if (orphanAlive()) {
            const workerTarget = describeWorkerTarget(meta);
            const workerProbe = {
              pid: isProcessAlive(meta.pid, meta.pid_identity) ? meta.pid : undefined,
              pgid: isProcessGroupAlive(pgid, meta.pid_identity) ? pgid : undefined,
            };
            const notice = darwinStrictIdentityNotice(meta.pid_identity, workerTarget, workerProbe);
            throw new Error(notice
              ? `${workerTarget} is still alive; cancellation refused because ${notice}`
              : `${workerTarget} is still alive; cancellation has not completed`);
          }
        } else if (this.isJobAlive(meta)) {
          throw new Error("This job is being prepared by another live supervisor; cancel it there");
        }
        this.forgetOrphan(meta);
        meta.status = "cancelled";
        meta.finished_at = new Date().toISOString();
        meta.updated_at = meta.finished_at;
        meta.duration_ms = Math.max(0, Date.now() - Date.parse(meta.created_at));
        meta.error = "Cancelled; worker process is no longer alive";
        this.ensureIncompleteReviewResult(meta, "Review job cancelled before completion.");
        const brief = this.briefFromStoredMeta(meta, true);
        this.store.writeSummary(resolvedJobId, brief);
        this.store.writeMeta(meta);
        this.clearActiveJob(meta);
        this.waitBridge.writeTerminal(brief);
        return brief;
      }
      return this.store.getSummary(resolvedJobId) ?? this.briefFromStoredMeta(meta);
    }

    this.requestTermination(active, "cancelled", "Cancelled by supervisor", { interactive: true });
    return active.completionPromise;
  }

  async inspect(
    jobId: string,
    section: InspectSection,
    options: { tailLines?: number; maxChars?: number; offset?: number; conversationId?: string; lane?: string } = {},
  ): Promise<Record<string, unknown>> {
    const meta = this.activeJobs.get(jobId)?.meta ?? this.store.getMeta(jobId);
    if (!meta) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    const conversationId = scopedConversation(options.conversationId?.trim(), options.lane);
    if (conversationId && !this.isOwnedOrAdoptedHistory(meta, conversationId)) {
      throw new Error(`Job "${jobId}" belongs to a different conversation`);
    }

    if (section === "diff") {
      const diff = await collectFullDiff(meta.cwd, options.maxChars, options.offset);
      return {
        job_id: jobId,
        cwd: meta.cwd,
        section,
        live_workspace: true,
        ...diff,
      };
    }

    if (section === "failed_commands") {
      const commands: { command: string; exit_code: number; output_tail: string }[] = [];
      let log: Buffer = Buffer.alloc(0);
      let firstLine = 0;
      let truncated = meta.logs_truncated === true;
      try {
        const fd = fs.openSync(this.store.artifactPath(jobId, "events.jsonl"), "r");
        try {
          const size = fs.fstatSync(fd).size;
          const length = Math.min(size, 4 * 1024 * 1024);
          log = readFileRange(fd, size - length, length, 64 * 1024);
          if (size > length) {
            truncated = true;
            const newline = log.indexOf(10);
            firstLine = newline < 0 ? log.length : newline + 1;
          }
        } finally { fs.closeSync(fd); }
      } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
      const seen = new Set<string>();
      const pendingAgyFailedByStep = new Map<string, number>();
      for (let end = log.length; end > firstLine;) {
        const newline = log.lastIndexOf(10, end - 1);
        const line = log.toString("utf8", Math.max(firstLine, newline + 1), end);
        end = Math.max(firstLine, newline);
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        const item = obj?.item;
        if (item && Number.isFinite(item.exit_code) && item.exit_code !== 0) {
          const command = typeof item.command === "string" ? item.command :
            Array.isArray(item.cmd) ? item.cmd.map((arg: unknown) => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" ") : undefined;
          if (command === undefined) continue;
          if (typeof item.id === "string") {
            if (seen.has(item.id)) continue;
            seen.add(item.id);
          }
          if (commands.length === 20) {
            truncated = true;
            break;
          }
          const output = item.aggregated_output ?? item.output ?? "";
          const text = typeof output === "string" ? output : JSON.stringify(output);
          const outputTail = safeSliceTail(text, 4000);
          if (outputTail.length < text.length) truncated = true;
          commands.push({ command, exit_code: item.exit_code, output_tail: outputTail });
          continue;
        }
        if (obj?.event === "step_update") {
          const su = obj.step_update;
          if (su?.step_type === "tool" && su?.tool_name === "run_command") {
            const rawCmd = typeof su?.tool_info?.parameters?.CommandLine === "string"
              ? su.tool_info.parameters.CommandLine
              : (typeof su?.command === "string" ? su.command : undefined);
            const stepId = Number.isFinite(su.step_index) ? `agy-step:${su.step_index}` : undefined;
            if (su?.state === "DONE" || su?.state === "ERROR") {
              const rawOut = typeof su?.tool_info?.output === "string"
                ? su.tool_info.output
                : (typeof su?.tool_info?.error?.message === "string" ? su.tool_info.error.message : "");
              const exitMatch = /(?:^|\n)Command exited with code (-?\d+)\b/.exec(rawOut);
              const exitCode = Number.isFinite(su?.tool_info?.exit_code)
                ? su.tool_info.exit_code
                : Number.isFinite(su?.exit_code)
                  ? su.exit_code
                  : exitMatch ? Number(exitMatch[1]) : (su?.state === "ERROR" ? 1 : 0);
              if (exitCode === 0) continue;
              if (stepId) {
                if (seen.has(stepId)) continue;
                seen.add(stepId);
              }
              if (commands.length === 20) {
                truncated = true;
                break;
              }
              const outputTail = safeSliceTail(rawOut, 4000);
              if (outputTail.length < rawOut.length) truncated = true;
              const entryIndex = commands.push({ command: rawCmd ?? "", exit_code: exitCode, output_tail: outputTail }) - 1;
              if (stepId && (!rawCmd || rawCmd.endsWith("…"))) {
                pendingAgyFailedByStep.set(stepId, entryIndex);
              }
            } else if (su?.state === "ACTIVE" && stepId && rawCmd && !rawCmd.endsWith("…") && pendingAgyFailedByStep.has(stepId)) {
              const entryIndex = pendingAgyFailedByStep.get(stepId)!;
              commands[entryIndex].command = rawCmd;
              pendingAgyFailedByStep.delete(stepId);
            }
          }
        }
      }
      for (let i = commands.length - 1; i >= 0; i--) {
        if (!commands[i].command) commands.splice(i, 1);
      }
      commands.reverse();
      const maxChars = Math.max(2, options.maxChars ?? DEFAULT_INSPECT_MAX_CHARS);
      const serializedLength = () => JSON.stringify(commands).length;
      while (commands.length > 1 && serializedLength() > maxChars) {
        truncated = true;
        commands.shift();
      }
      if (serializedLength() > maxChars) {
        truncated = true;
        const item = commands[0];
        for (const [field, slice] of [["output_tail", safeSliceTail], ["command", safeSliceHead]] as const) {
          const original = item[field];
          let low = 0, high = original.length;
          while (low < high) {
            const middle = Math.floor((low + high + 1) / 2);
            item[field] = slice(original, middle);
            if (serializedLength() <= maxChars) low = middle;
            else high = middle - 1;
          }
          item[field] = slice(original, low);
          if (serializedLength() <= maxChars) break;
        }
        if (serializedLength() > maxChars) commands.pop();
      }
      return { job_id: jobId, section, count: commands.length, commands, truncated };
    }

    const artifact = this.store.readArtifact(jobId, section, options);
    return {
      job_id: jobId,
      section,
      ...artifact,
    };
  }

  async shutdown(graceMs = 2000): Promise<void> {
    this.closing = true;
    this.sweepRetainedLocks();
    const pending = Array.from(this.activeJobs.values());
    const preparing = Array.from(this.preparingDetachedJobs.values());
    const cancelGrace = Math.max(200, graceMs - 500);
    for (const active of pending) {
      this.requestTermination(active, "cancelled", "Server shutting down", { graceMs: cancelGrace, verifyBeforeSignal: true });
    }
    if (pending.length || preparing.length) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...pending.map((active) => active.completionPromise), ...preparing.map((prep) => prep.done)]),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); }),
        ]);
      } finally { clearTimeout(timer); }
    }
    for (const active of pending) {
      if (active.settled) continue;
      if (!(active.meta.pgid ?? active.meta.pid ?? active.handle.pid)) {
        active.handle.forceKill?.({ knownMembers: active.knownGroupMembers ?? [] });
      }
      await this.finalizeJob(active, { exitCode: null, signal: null });
    }
    await Promise.allSettled(pending.map((active) => active.completionPromise));
    for (const [jobId, entry] of this.pendingGroupCleanup.entries()) {
      clearTimeout(entry.timer);
      if (!entry.pgid || isProcessGroupAlive(entry.pgid, entry.pidIdentity, {
        strictIdentity: true,
        knownMembers: entry.knownMembers,
      }) || entry.knownMembers?.some((member) => isProcessAlive(member.pid, member.identity, { strictIdentity: true }))) {
        entry.handle.forceKill?.({ knownMembers: entry.knownMembers ?? [] });
      }
      this.pendingGroupCleanup.delete(jobId);
    }
    this.sweepRetainedLocks();
    for (const entry of this.retainedLockCleanups) {
      clearInterval(entry.timer);
    }
    this.retainedLockCleanups.clear();
    this.waitBridge.close();
  }

  private slotPath(key: string): string {
    const name = crypto.createHash("sha256").update(key).digest("hex");
    return path.join(this.config.runsDir, ".locks", `${name}.lock`);
  }

  private acquireSlotLock(key: string): FileLock {
    return acquireFileLock(this.slotPath(key), 0);
  }

  private reserveLane(conversationId: string, lane: string | undefined, locks: FileLock[]): void {
    const base = lane ? conversationId.slice(0, -("#lane:".length + lane.length)) : conversationId;
    const slot = (n: number) => `lane-slot:${n}:${base}`;
    const limit = new Error("Conversation concurrency limit reached (4 lanes including main)");
    if (lane) {
      for (let n = 0; n < 4; n++) {
        try {
          locks.push(this.acquireSlotLock(slot(n)));
          break;
        } catch (err) {
          if (!(err instanceof Error && err.message.startsWith("Resource is busy"))) throw err;
          if (n === 3) throw limit;
        }
      }
    }
    if (!fs.existsSync(this.slotPath(slot(3)))) return;
    const keys = [`conversation:${base}`, slot(0), slot(1), slot(2), slot(3)];
    if (!keys.every(key => fs.existsSync(this.slotPath(key)))) return;
    for (const key of keys) {
      if (locks.some(lock => lock.file === this.slotPath(key))) continue;
      try {
        this.acquireSlotLock(key).release();
        return;
      } catch (err) {
        if (!(err instanceof Error && err.message.startsWith("Resource is busy"))) throw err;
      }
    }
    throw limit;
  }

  private workerAlive(meta: JobMeta): boolean {
    return isProcessAlive(meta.pid, meta.pid_identity) || isProcessGroupAlive(meta.pgid ?? meta.pid, meta.pid_identity);
  }

  private isJobAlive(meta: JobMeta): boolean {
    return this.workerAlive(meta) || isProcessAlive(meta.owner_pid, meta.owner_identity) ||
      isJobHeartbeatAlive(this.config.waitDir ?? defaultWaitDir(), meta.job_id);
  }

  private workspaceKey(meta: JobMeta): string {
    if (meta.workspace_root) return meta.workspace_root;
    // Older running artifacts did not persist the repository root.
    for (let dir = meta.cwd; ; dir = path.dirname(dir)) {
      const git = path.join(dir, ".git");
      if (fs.existsSync(path.join(git, "HEAD"))) return dir;
      try { if (fs.statSync(git).isFile() && fs.readFileSync(git, "utf8").startsWith("gitdir:")) return dir; } catch {}
      if (path.dirname(dir) === dir) return meta.cwd;
    }
  }

  private forgetOrphan(meta: JobMeta): void {
    this.orphanJobs.delete(meta.job_id);
    const workspace = this.workspaceKey(meta);
    if (this.activeByCwd.get(workspace) === meta.job_id) this.activeByCwd.delete(workspace);
    if (meta.conversation_id && this.activeByConversation.get(meta.conversation_id) === meta.job_id) {
      this.activeByConversation.delete(meta.conversation_id);
    }
  }

  /** Retain live processes as reservations; a restart is not proof that a worker exited. */
  private reconcileOrphans(scan = false): void {
    this.sweepRetainedLocks();
    const jobIds = scan ? this.store.listRuns(Infinity).map((meta) => meta.job_id) : [...this.orphanJobs.keys()];
    for (const jobId of jobIds) this.reconcileJob(jobId);
    if (scan) {
      for (const binding of this.bindingStore.list()) {
        const id = binding.active_job_id;
        if (!id) continue;
        const meta = this.store.getMeta(id);
        if (meta && (meta.status !== "running" || meta.conversation_id !== binding.conversation_id)) {
          this.clearActiveJob({ conversation_id: binding.conversation_id, job_id: id });
        }
      }
    }
  }

  private clearActiveJob({ conversation_id, job_id }: Pick<JobMeta, "conversation_id" | "job_id">): void {
    if (!conversation_id) return;
    try {
      this.bindingStore.update(conversation_id, binding => binding.active_job_id === job_id
        ? { ...binding, active_job_id: null } : binding);
    } catch (err) { console.error("[commandcodex] active job cleanup failed:", err); }
  }

  private reconcileJob(jobId: string): void {
    if (this.activeJobs.has(jobId) || this.preparingDetachedJobs.has(jobId)) return;
    const previous = this.orphanJobs.get(jobId);
    let meta = this.store.getMeta(jobId) ?? previous;
    if (!meta) return;
    let alive = meta.status === "running" && this.isJobAlive(meta);
    if (meta.status === "running" && !alive) {
      meta = this.store.getMeta(jobId) ?? meta;
      alive = meta.status === "running" && this.isJobAlive(meta);
    }
    this.forgetOrphan(previous ?? meta);
    if (meta.status !== "running") {
      if (this.waitBridge.hasRunningRecord(jobId)) this.waitBridge.writeTerminal(this.briefForMeta(meta));
      return;
    }
    if (alive) {
      try { meta.cwd = fs.realpathSync.native(meta.cwd); } catch { meta.cwd = path.resolve(meta.cwd); }
      this.orphanJobs.set(jobId, meta);
      this.activeByCwd.set(this.workspaceKey(meta), jobId);
      if (meta.conversation_id) {
        this.activeByConversation.set(meta.conversation_id, jobId);
        if (!meta.isolated && !previous && this.bindingStore.get(meta.conversation_id)?.active_job_id !== jobId) {
          this.bindingStore.update(meta.conversation_id, binding =>
            !binding.active_job_id && this.store.getMeta(jobId)?.status === "running"
              ? { ...binding, active_job_id: jobId } : binding);
        }
      }
      return;
    }

    const summary: (JobBrief & { finished_at?: string }) | undefined = this.store.getSummary(jobId);
    if (summary && summary.status !== "running") {
      const finishedAt = summary.finished_at ?? new Date(Date.parse(meta.created_at) + summary.duration_ms).toISOString();
      Object.assign(meta, {
        status: summary.status, exit_code: summary.exit_code, duration_ms: summary.duration_ms, error: boundError(summary.error),
        session_id: summary.session_id ?? meta.session_id, warnings: mergeWarnings(meta.warnings, summary.warnings),
        finished_at: finishedAt, updated_at: finishedAt, phase: summary.phase, last_error: summary.last_error,
        current_activity: summary.current_activity, review_result: summary.review_result,
        has_turn_diff: summary.has_turn_diff, has_reasoning: summary.has_reasoning, reasoning_truncated: summary.reasoning_truncated,
        usage: summary.usage, turn_usage: summary.turn_usage, session_usage: summary.session_usage,
        turn_usage_unavailable_reason: summary.turn_usage_unavailable_reason,
        usage_delta_since_last_recorded: summary.usage_delta_since_last_recorded,
        usage_delta_since_job_id: summary.usage_delta_since_job_id,
      });
      this.store.writeMeta(meta);
      this.recoverBindingTurn(meta);
      this.waitBridge.writeTerminal(summary);
      return;
    }
    meta.status = "failed";
    meta.finished_at = new Date().toISOString();
    meta.updated_at = meta.finished_at;
    meta.duration_ms = Math.max(0, Date.now() - Date.parse(meta.created_at));
    meta.error = "Supervisor disconnected and worker is no longer alive; exit status is unavailable";
    meta.current_activity = "interrupted";
    this.ensureIncompleteReviewResult(meta, "Review job interrupted before completion (orphan recovery).");
    const recovered = this.recoverLogDiagnostics(jobId, true, true, true, Boolean(meta.fallback_from));
    const saved = this.readExistingLastMessage(jobId);
    if (!saved && recovered.lastMessage) {
      try { this.store.writeLastMessage(jobId, recovered.lastMessage); } catch {}
    }
    const brief = this.briefFromStoredMeta(meta, true, recovered, saved);
    if (brief.session_id && !meta.session_id) meta.session_id = brief.session_id;
    if (brief.warnings?.length) meta.warnings = mergeWarnings(meta.warnings, brief.warnings);
    this.recoverBindingTurn(meta);
    this.store.writeSummary(jobId, brief);
    this.store.writeMeta(meta);
    this.waitBridge.writeTerminal(brief);
  }

  private recoverBindingTurn(meta: JobMeta): void {
    const { conversation_id: conversationId, session_id: sessionId, worker } = meta;
    if (meta.isolated) return;
    this.clearActiveJob(meta);
    if (meta.review_session_mode === "isolated" || meta.review_session_mode === "fresh") return;
    if (!conversationId || !sessionId) return;
    const binding = this.bindingStore.get(conversationId);
    if (binding?.session_id !== sessionId || binding.worker !== worker) return;
    try {
      const turns = this.store.queryRuns({ conversationId, sessionId, worker, limit: Infinity });
      const highWater = turns.reduce((max, turn) => Math.max(max, turn.turn_number), meta.turn_number);
      const sends = turns.filter((run) => run.kind === "send").length;
      this.bindingStore.update(conversationId, (current) => current.session_id === sessionId && current.worker === worker
        ? {
            ...current,
            turn_high_water: Math.max(current.turn_high_water ?? 0, highWater),
            ...(meta.kind === "send" ? {
              turn_count: Math.max(current.turn_count, sends),
              latest_job_id: current.latest_job_id || meta.job_id,
              last_session_turn_job_id: current.last_session_turn_job_id || meta.job_id,
            } : {}),
            updated_at: meta.finished_at!,
          }
        : current);
    } catch { /* Best-effort binding recovery. */ }
  }

  private ensureIncompleteReviewResult(meta: JobMeta, reason: string): void {
    if (meta.kind === "review" && meta.structured_review !== false && !meta.review_result) {
      meta.review_result = {
        verdict: "INCOMPLETE",
        summary: reason,
        findings: [],
        blocking_count: 0,
        parse_error: "Review job did not complete",
      };
    }
  }

  private briefForMeta(meta: JobMeta): JobBrief {
    const active = this.activeJobs.get(meta.job_id);
    if (active) return this.buildRunningBrief(active);
    const summary = meta.status === "running" ? undefined : this.store.getSummary(meta.job_id);
    const base = summary ?? this.briefFromStoredMeta(meta);
    const brief: JobBrief = { ...base, ...activityFields(meta),
      warnings: mergeWarnings(base.warnings, meta.warnings),
      takeover_command: meta.session_id ? this.resolveTakeoverCommand(meta.worker, meta.session_id, meta.cwd) : undefined };
    return meta.status === "running" ? brief : this.filterPersistedContextHygiene(brief);
  }

  private updateLatestJob(
    active: ActiveJob,
    taskMetrics?: { reviewTurnCount?: number; reviewTurnInputTokens?: number; workerContextTokens?: number },
  ): void {
    const meta = active.meta;
    if (meta.isolated) return;
    if (!active.launched) return this.clearActiveJob(meta);
    if (!meta.conversation_id) return;
    const reviewer = meta.review_session_mode === "isolated";
    const paired = !reviewer && meta.review_session_mode !== "fresh";
    this.bindingStore.update(meta.conversation_id, (binding) => {
      const separatePairedReview = paired && meta.kind === "review" && meta.worker !== binding.worker;
      const setsReviewSlot = Boolean((reviewer || separatePairedReview) && meta.status === "completed" && meta.session_id &&
        (meta.session_id !== binding.session_id || meta.worker !== binding.worker));
      const sameReviewSlot = Boolean(
        meta.kind === "review" && meta.session_id &&
        binding.review_worker === meta.worker &&
        binding.review_session_id === meta.session_id,
      );
      const reviewMetrics = meta.kind === "review" && meta.status === "completed"
        ? (taskMetrics ?? this.computeTaskHygieneMetrics(meta, binding))
        : undefined;
      const reviewMetricFields = reviewMetrics && meta.session_id && (setsReviewSlot || sameReviewSlot)
        ? {
            review_turn_count: sameReviewSlot
              ? (reviewMetrics.reviewTurnCount ?? (binding.review_turn_count ?? 0) + 1)
              : (reviewMetrics.reviewTurnCount ?? 1),
            ...(reviewMetrics.reviewTurnInputTokens !== undefined
              ? { last_review_turn_input_tokens: reviewMetrics.reviewTurnInputTokens }
              : sameReviewSlot && binding.last_review_turn_input_tokens !== undefined
                ? { last_review_turn_input_tokens: binding.last_review_turn_input_tokens }
                : {}),
            ...(reviewMetrics.workerContextTokens !== undefined
              ? { last_review_context_tokens: reviewMetrics.workerContextTokens }
              : sameReviewSlot && binding.last_review_context_tokens !== undefined
                ? { last_review_context_tokens: binding.last_review_context_tokens }
                : {}),
          }
        : {};
      const next: SessionBinding = {
        ...binding, latest_job_id: meta.job_id,
        active_job_id: meta.status === "running" ? meta.job_id : null,
        ...(setsReviewSlot && meta.session_id ? {
          review_session_id: meta.session_id, review_worker: meta.worker, latest_review_job_id: meta.job_id,
        } : {}),
        ...reviewMetricFields,
        ...(paired && binding.worker === meta.worker && binding.session_id === meta.session_id ? {
          last_session_turn_job_id: active.meta.job_id, last_permission_mode: active.meta.permission_mode,
        } : {}),
        ...(paired && active.meta.session_usage && binding.worker === meta.worker && binding.session_id === active.meta.session_id ? {
          last_session_usage: active.meta.session_usage, last_session_usage_job_id: active.meta.job_id,
        } : {}),
        ...(paired && binding.worker === meta.worker && binding.session_id === meta.session_id &&
            meta.session_id !== undefined && meta.worker_context_tokens !== undefined ? {
          last_worker_context_tokens: meta.worker_context_tokens,
          last_worker_context_session_id: meta.session_id,
        } : {}),
        updated_at: new Date().toISOString(),
      };
      if (reviewMetrics && meta.session_id && setsReviewSlot && !sameReviewSlot) {
        if (reviewMetrics.reviewTurnInputTokens === undefined) {
          delete next.last_review_turn_input_tokens;
        }
        if (reviewMetrics.workerContextTokens === undefined) {
          delete next.last_review_context_tokens;
        }
      }
      return next;
    });
  }

  private deliverProgress(listener: ProgressListener, brief: JobBrief): void {
    try { void Promise.resolve(listener(brief)).catch(() => {}); }
    catch { /* Observers cannot affect a worker turn. */ }
  }

  private notifyProgress(active: ActiveJob): void {
    if (!active.progressListeners.size || Date.now() - active.lastProgressAt < 1500) return;
    active.lastProgressAt = Date.now();
    const brief = this.buildRunningBrief(active);
    for (const listener of active.progressListeners) this.deliverProgress(listener, brief);
  }

  private subscribeProgress(active: ActiveJob, listener?: ProgressListener): () => void {
    if (!listener) return () => {};
    active.progressListeners.add(listener);
    this.deliverProgress(listener, this.buildRunningBrief(active));
    active.lastProgressAt = Date.now();
    active.progressTimer ??= setInterval(() => this.notifyProgress(active), 1500);
    active.progressTimer.unref();
    return () => {
      active.progressListeners.delete(listener);
      if (!active.progressListeners.size) {
        clearInterval(active.progressTimer);
        active.progressTimer = undefined;
      }
    };
  }

  private runningContext(active: ActiveJob): WaitRunningContext {
    const current = [...active.activeCommands.entries()].at(-1);
    return {
      timeout_seconds: active.meta.timeout_seconds,
      deadline_at: active.deadlineAt,
      verify_step: active.meta.phase === "verifying" ? current?.[1].verifyStep : undefined,
      files_touched_count: active.filesTouchedCount || undefined,
      command_started_at: current?.[0].startsWith("cmd:") ? current[1].startedAt : undefined,
      command_repeat_count: active.commandRepeatCount >= 2 ? active.commandRepeatCount : undefined,
      command_repeat_since: active.commandRepeatCount >= 2 ? active.commandRepeatSince : undefined,
    };
  }

  private writeActiveRunning(active: ActiveJob, now = Date.now(), ctx = this.runningContext(active)): void {
    clearTimeout(active.bridgeTimer);
    active.bridgeTimer = undefined;
    if (active.settled || active.meta.status !== "running") return;
    this.waitBridge.writeRunning(active.meta, ctx);
    active.lastBridgeWriteMs = now;
    active.lastBridgePhase = active.meta.phase;
    active.lastBridgeVerifyStep = ctx.verify_step;
    active.lastBridgeFilesCount = active.filesTouchedCount;
  }

  private captureActiveGroupMembers(active: ActiveJob): boolean {
    const pgid = active.meta.pgid ?? active.meta.pid;
    if (!pgid || !active.meta.pid_identity) return false;
    const captured = snapshotProcessGroupMembers(pgid, active.meta.pid_identity);
    this.mergeKnownMembers(active, captured);
    return captured.length > 0;
  }

  private mergeKnownMembers(active: ActiveJob, captured: ProcessGroupMemberSnapshot[]): void {
    if (!captured.length) return;
    const merged = new Map<number, ProcessGroupMemberSnapshot>();
    for (const member of active.knownGroupMembers ?? []) merged.set(member.pid, member);
    for (const member of captured) merged.set(member.pid, member);
    active.knownGroupMembers = [...merged.values()];
  }

  private captureActiveDescendants(active: ActiveJob): void {
    const { pid, pid_identity: identity } = active.meta;
    const now = Date.now();
    if (!pid || !identity || now - (active.lastDescendantSnapshotMs ?? 0) < 200) return;
    active.lastDescendantSnapshotMs = now;
    this.mergeKnownMembers(active, snapshotWorkerDescendants(pid, identity));
  }

  private recordActivity(active: ActiveJob, event?: ParsedEvent, metaChanged = false): void {
    if (active.settled) return;
    if (active.pendingTerminalStatus && !active.knownGroupMembers?.length) this.captureActiveGroupMembers(active);
    const now = Date.now();
    active.meta.last_activity_at = new Date(now).toISOString();
    active.meta.updated_at = active.meta.last_activity_at;
    if (event) {
      if (["command", "mcp_tool_call", "file_change", "reasoning", "agent_message", "turn_completed"].includes(event.kind) && active.meta.phase === "reconnecting") {
        active.meta.last_error = undefined;
      }
      switch (event.kind) {
        case "mcp_tool_call":
        case "command": {
          const current = trackCommandActivity(active, event, explicitCommandText(event), now);
          if (current) {
            active.meta.phase = current.phase;
            active.meta.current_activity = safeSliceHead(current.activity, 300);
          }
          break;
        }
        case "file_change":
          active.lastCommandKey = undefined;
          active.commandRepeatCount = 0;
          active.commandRepeatSince = undefined;
          active.filesTouchedCount = active.parser.filesTouchedCount;
          active.meta.phase = "editing";
          active.meta.current_activity = safeSliceHead(`editing: ${formatEditedFilesForActivity(event.files, active.meta.cwd)}`, 300);
          break;
        case "reasoning":
        case "agent_message":
          if (!active.activeCommands.size) {
            active.meta.phase = event.kind === "reasoning" ? "thinking" : "responding";
            active.meta.current_activity = active.meta.phase;
          }
          break;
        case "turn_started": active.meta.phase = "preparing"; active.meta.current_activity = "working"; break;
        case "turn_completed": active.meta.phase = "finalizing"; active.meta.current_activity = "finalizing workspace evidence"; break;
        case "error": case "turn_failed":
          active.meta.last_error = clipLabel(event.text ?? "Unknown worker error", 200);
          active.meta.current_activity = "worker reported an error";
          if (event.kind === "error" && isReconnectMessage(event.text ?? "")) {
            active.lastReconnectError = event.text;
            active.meta.phase = "reconnecting";
            active.meta.reconnect_count = (active.meta.reconnect_count ?? 0) + 1;
            active.meta.current_activity = "reconnecting: " + clipLabel(event.text!, 120);
          }
          break;
      }
    }
    const ctx = this.runningContext(active);
    const milestone = active.meta.phase !== active.lastBridgePhase || ctx.verify_step !== active.lastBridgeVerifyStep;
    active.meta.verify_step = ctx.verify_step;
    const sinceBridgeWrite = Math.max(0, now - active.lastBridgeWriteMs);
    if (milestone || active.filesTouchedCount !== active.lastBridgeFilesCount || sinceBridgeWrite >= 1000) {
      this.writeActiveRunning(active, now, ctx);
    } else if (!active.bridgeTimer) {
      active.bridgeTimer = setTimeout(() => this.writeActiveRunning(active), 1000 - sinceBridgeWrite);
      active.bridgeTimer.unref();
    }
    this.notifyProgress(active);
    const persist = () => {
      active.activityTimer = undefined;
      if (active.settled) return;
      try { this.store.writeMeta(active.meta); active.lastActivityPersistMs = Date.now(); }
      catch (err) { console.error("[commandcodex] activity persistence failed:", err); }
    };
    if (milestone || metaChanged || now - active.lastActivityPersistMs >= 1000) {
      clearTimeout(active.activityTimer);
      persist();
    } else if (!active.activityTimer) {
      active.activityTimer = setTimeout(persist, 1000 - (now - active.lastActivityPersistMs));
      active.activityTimer.unref();
    }
  }

  private recordStderr(active: ActiveJob, chunk: string): void {
    active.stderrBuffer += chunk;
    const lines = active.stderrBuffer.split(/\r?\n|\r/);
    active.stderrBuffer = lines.pop()!.slice(-4096);
    for (const line of lines) {
      if (isReconnectMessage(line)) {
        this.recordActivity(active, { kind: "error", timestamp: new Date().toISOString(), text: line });
      }
    }
  }

  private resetIdleTimer(active: ActiveJob): void {
    if (active.settled || active.pendingTerminalStatus) return;
    const idleTimeoutSec = active.meta.idle_timeout_seconds ?? 0;
    if (idleTimeoutSec <= 0) return;
    clearTimeout(active.idleTimer);
    active.idleTimer = setTimeout(() => {
      if (active.settled || active.pendingTerminalStatus) return;
      const elapsedSec = Math.round((Date.now() - active.startedAtMs) / 1000);
      this.requestTermination(active, "timed_out", `Timed out after ${idleTimeoutSec}s of inactivity (elapsed ${elapsedSec}s)`);
    }, idleTimeoutSec * 1000);
    active.idleTimer.unref();
  }

  private assertNotBusy(conversationId: string, cwd: string): void {
    if (this.closing) throw new Error("Supervisor is shutting down");
    this.reconcileOrphans();
    const convJob = this.activeByConversation.get(conversationId);
    const busyJob = convJob ?? this.activeByCwd.get(cwd);
    if (busyJob) {
      const scope = convJob ? `Conversation "${conversationId}"` : `Working directory "${cwd}"`;
      const command = this.waitBridge.awaitCommand(busyJob);
      throw new Error(
        `${scope} already has an active turn running (job: ${busyJob}). ` +
          (command ? `await_command: ${command}. ` : "") +
          "Wait for it with worker_wait or abort it with worker_cancel before sending another turn.",
      );
    }
  }

  private isAdoptedHistoricalMeta(meta: JobMeta, binding?: SessionBinding): boolean {
    if (meta.status === "running") return false;
    const lineage = binding?.adopted_lineage;
    if (!lineage?.length) return false;
    const entry = lineage.find((item) => item.conversation_id === meta.conversation_id);
    if (!entry) return false;
    if (meta.timeline_sequence !== undefined) {
      return meta.timeline_sequence <= entry.max_timeline_sequence;
    }
    return meta.created_at <= entry.adopted_at;
  }

  private isOwnedOrAdoptedHistory(meta: JobMeta, conversationId: string, binding?: SessionBinding): boolean {
    if (meta.conversation_id === conversationId) return true;
    return this.isAdoptedHistoricalMeta(meta, binding ?? this.bindingStore.get(conversationId));
  }

  private listConversationLanes(hostId: string): string[] {
    const prefix = `${hostId}#lane:`;
    const lanes = new Set<string>();
    const add = (cid?: string) => {
      if (cid?.startsWith(prefix)) lanes.add(cid.slice(prefix.length));
    };
    for (const binding of this.bindingStore.list()) add(binding.conversation_id);
    for (const cid of this.activeByConversation.keys()) add(cid);
    for (const meta of this.store.listRuns(Infinity)) add(meta.conversation_id);
    return [...lanes].sort();
  }

  private findRunningJobsForHost(hostId: string): JobMeta[] {
    const prefix = `${hostId}#lane:`;
    const seen = new Set<string>();
    const running: JobMeta[] = [];
    const check = (meta?: JobMeta) => {
      if (!meta || seen.has(meta.job_id)) return;
      const cid = meta.conversation_id;
      if (cid !== hostId && !cid?.startsWith(prefix)) return;
      this.reconcileJob(meta.job_id);
      const refreshed = this.activeJobs.get(meta.job_id)?.meta ?? this.store.getMeta(meta.job_id) ?? meta;
      if (refreshed.status === "running" || this.activeJobs.has(refreshed.job_id) ||
          this.orphanJobs.has(refreshed.job_id) || this.preparingDetachedJobs.has(refreshed.job_id)) {
        seen.add(refreshed.job_id);
        running.push(refreshed);
      }
    };
    for (const active of this.activeJobs.values()) check(active.meta);
    for (const meta of this.store.listRuns(Infinity)) {
      if (meta.status === "running") check(meta);
    }
    return running;
  }

  private acquireConversationTransferLocks(
    conversationIds: string[],
    laneSlotHostIds: string[] = conversationIds,
  ): FileLock[] {
    const keys = new Set<string>();
    for (const cid of conversationIds) {
      if (cid?.trim()) keys.add(`conversation:${cid.trim()}`);
    }
    for (const hostId of laneSlotHostIds) {
      if (!hostId?.trim()) continue;
      const base = hostId.trim();
      for (let n = 0; n < 4; n++) keys.add(`lane-slot:${n}:${base}`);
    }
    const sortedKeys = [...keys].sort();
    const locks: FileLock[] = [];
    try {
      for (const key of sortedKeys) {
        locks.push(this.acquireSlotLock(key));
      }
      return locks;
    } catch (err) {
      for (let i = locks.length - 1; i >= 0; i--) locks[i].release();
      if (err instanceof Error && err.message.startsWith("Resource is busy")) {
        throw new Error(`Cannot transfer conversation while another turn or transfer is active (${err.message})`);
      }
      throw err;
    }
  }

  private maxTimelineSequenceForConversation(conversationId: string): number {
    let max = 0;
    for (const meta of this.store.queryRuns({ conversationId, limit: Infinity })) {
      if (meta.timeline_sequence !== undefined && Number.isFinite(meta.timeline_sequence) && meta.timeline_sequence > max) {
        max = meta.timeline_sequence;
      }
    }
    return max;
  }

  private buildHandoffPacket(
    binding: SessionBinding,
    repoRoot: string | undefined,
    untransferredLanes: string[],
    overrides: Pick<SessionActionInput, "goal" | "nextSteps" | "decisions" | "constraints"> = {},
    maxTimelineSequence?: number,
  ): HandoffPacket {
    const runs = this.store.queryRuns({ conversationId: binding.conversation_id, limit: Infinity });
    const finished = runs.filter((m) => m.status !== "running" && (maxTimelineSequence === undefined || (m.timeline_sequence ?? 0) <= maxTimelineSequence));
    const recentJobs = finished.slice(0, 3).map((meta) => {
      const brief = this.briefForMeta(meta);
      const changed = brief.git_evidence?.turn_changed_files ?? brief.git_evidence?.changed_files;
      const summary = clipHandoffText(meta.review_result?.summary ?? brief.last_message, 300);
      return {
        job_id: meta.job_id,
        kind: meta.kind,
        status: meta.status,
        ...(summary ? { summary } : {}),
        ...(changed?.length ? { changed_files: changed.slice(0, 20) } : {}),
      };
    });

    const latestReviewMeta = finished.find((meta) => meta.kind === "review" && (meta.review_result || this.store.getSummary(meta.job_id)?.review_result));
    const latestReviewResult = latestReviewMeta
      ? latestReviewMeta.review_result ?? this.store.getSummary(latestReviewMeta.job_id)?.review_result
      : undefined;
    let latestReview: HandoffReviewSummary | undefined;
    if (latestReviewMeta && latestReviewResult) {
      const blockingFindings = (latestReviewResult.findings ?? [])
        .filter((f) => f.severity === "critical" || f.severity === "high")
        .slice(0, 6)
        .map((f) => ({
          severity: f.severity,
          ...(f.file ? { file: f.file } : {}),
          ...(f.line !== undefined ? { line: f.line } : {}),
          issue: clipHandoffText(f.issue, 240) ?? "",
        }));
      latestReview = {
        job_id: latestReviewMeta.job_id,
        verdict: latestReviewResult.verdict,
        ...(latestReviewResult.blocking_count !== undefined ? { blocking_count: latestReviewResult.blocking_count } : {}),
        ...(latestReviewResult.summary ? { summary: clipHandoffText(latestReviewResult.summary, 400) } : {}),
        ...(blockingFindings.length ? { findings: blockingFindings } : {}),
      };
    }

    const gitLive = readGitSummarySync(binding.cwd);
    const gitFallback = finished[0] ? this.briefForMeta(finished[0]).git_evidence : undefined;
    const git = gitLive ?? (gitFallback && (gitFallback.branch || gitFallback.repo_dirty_count !== undefined)
      ? {
          ...(gitFallback.branch ? { branch: gitFallback.branch } : {}),
          ...(gitFallback.repo_dirty_count !== undefined ? { dirty_count: gitFallback.repo_dirty_count } : {}),
        }
      : undefined);

    const raw: HandoffPacket = {
      ...(overrides.goal?.trim() ? { goal: overrides.goal.trim() } : {}),
      ...(overrides.nextSteps?.length ? { next_steps: overrides.nextSteps } : {}),
      ...(overrides.decisions?.length ? { decisions: overrides.decisions } : {}),
      ...(overrides.constraints?.length ? { constraints: overrides.constraints } : {}),
      cwd: binding.cwd,
      ...(repoRoot ? { repo_root: repoRoot } : {}),
      ...(git ? { git } : {}),
      worker: binding.worker,
      session_id: binding.session_id,
      ...(binding.review_worker ? { review_worker: binding.review_worker } : {}),
      ...(binding.review_session_id ? { review_session_id: binding.review_session_id } : {}),
      ...(binding.review_turn_count !== undefined ? { review_turn_count: binding.review_turn_count } : {}),
      ...(binding.last_review_context_tokens !== undefined ? { last_review_context_tokens: binding.last_review_context_tokens } : {}),
      ...(binding.last_review_turn_input_tokens !== undefined ? { last_review_turn_input_tokens: binding.last_review_turn_input_tokens } : {}),
      recent_jobs: recentJobs,
      ...(latestReview ? { latest_review: latestReview } : {}),
      ...(untransferredLanes.length ? { untransferred_lanes: untransferredLanes } : {}),
    };
    return fitHandoffPacket(raw, MAX_HANDOFF_PACKET_CHARS);
  }

  private handleHandoff(
    input: SessionActionInput,
    conversationId: string,
    _cwd?: string,
  ): Record<string, unknown> {
    if (input.lane !== undefined) {
      throw new Error("handoff must be called on the main conversation, not on a lane");
    }
    const locks = this.acquireConversationTransferLocks([conversationId]);
    try {
      const running = this.findRunningJobsForHost(conversationId);
      if (running.length > 0) {
        const ids = running.map((j) => j.job_id).join(", ");
        throw new Error(`Cannot handoff conversation "${conversationId}" while job(s) are still running: ${ids}`);
      }
      const binding = this.bindingStore.get(conversationId);
      if (!binding) {
        throw new Error(`No session binding found for conversation "${conversationId}"`);
      }
      const maxTimelineSequence = this.maxTimelineSequenceForConversation(conversationId);
      const repoRoot = resolveGitRootSync(binding.cwd);
      const untransferredLanes = this.listConversationLanes(conversationId);
      const packet = this.buildHandoffPacket(binding, repoRoot, untransferredLanes, {
        goal: input.goal,
        nextSteps: input.nextSteps,
        decisions: input.decisions,
        constraints: input.constraints,
      });
      const record = this.handoffStore.create({
        from_conversation_id: conversationId,
        cwd: binding.cwd,
        ...(repoRoot ? { repo_root: repoRoot } : {}),
        worker: binding.worker,
        session_id: binding.session_id,
        ...(binding.review_worker ? { review_worker: binding.review_worker } : {}),
        ...(binding.review_session_id ? { review_session_id: binding.review_session_id } : {}),
        ...(binding.latest_review_job_id ? { latest_review_job_id: binding.latest_review_job_id } : {}),
        ...(binding.review_turn_count !== undefined ? { review_turn_count: binding.review_turn_count } : {}),
        ...(binding.last_review_context_tokens !== undefined ? { last_review_context_tokens: binding.last_review_context_tokens } : {}),
        ...(binding.last_review_turn_input_tokens !== undefined ? { last_review_turn_input_tokens: binding.last_review_turn_input_tokens } : {}),
        max_timeline_sequence: maxTimelineSequence,
        ...(untransferredLanes.length ? { untransferred_lanes: untransferredLanes } : {}),
        packet,
      });
      return {
        handoff_id: record.handoff_id,
        from_conversation_id: conversationId,
        cwd: record.cwd,
        repo_root: record.repo_root ?? null,
        worker: record.worker,
        session_id: record.session_id,
        review_worker: record.review_worker ?? null,
        review_session_id: record.review_session_id ?? null,
        review_turn_count: record.review_turn_count ?? null,
        last_review_context_tokens: record.last_review_context_tokens ?? null,
        last_review_turn_input_tokens: record.last_review_turn_input_tokens ?? null,
        untransferred_lanes: untransferredLanes,
        packet: record.packet,
        expires_at: record.expires_at,
        handoff_command: `ccx handoff --open ${record.handoff_id}`,
        adopt_hint: `Call worker_session(action="adopt", handoff_id="${record.handoff_id}", conversation_id="<new_conversation_id>")`,
      };
    } finally {
      for (let i = locks.length - 1; i >= 0; i--) locks[i].release();
    }
  }

  private handleAdopt(
    input: SessionActionInput,
    conversationId: string,
    cwd?: string,
  ): Record<string, unknown> {
    if (input.lane !== undefined) {
      throw new Error("adopt must be called on the main conversation, not on a lane");
    }

    let handoff: HandoffRecord | undefined;
    let fromId: string | undefined;

    if (input.handoffId?.trim()) {
      const requestedId = input.handoffId.trim();
      handoff = this.handoffStore.get(requestedId);
      if (!handoff) {
        throw new Error(`Handoff "${requestedId}" not found`);
      }
      if (handoff.adopted_at !== undefined && handoff.adopted_by !== conversationId) {
        throw new Error(`Handoff "${requestedId}" was already adopted by "${handoff.adopted_by}"`);
      }
      if (handoff.target_conversation_id && handoff.target_conversation_id !== conversationId) {
        throw new Error(`Handoff "${requestedId}" is reserved for conversation "${handoff.target_conversation_id}"`);
      }
      fromId = handoff.from_conversation_id;
    } else if (input.fromConversationId?.trim()) {
      const rawFrom = input.fromConversationId.trim();
      if (rawFrom.includes("#lane:")) {
        throw new Error("from_conversation_id must refer to a main conversation, not a lane");
      }
      fromId = rawFrom;
    } else if (cwd) {
      const repoRoot = resolveGitRootSync(cwd);
      handoff = this.handoffStore.findPendingForWorkspace(cwd, repoRoot, conversationId);
      if (handoff) {
        fromId = handoff.from_conversation_id;
      } else {
        const candidate = this.bindingStore.list().find((binding) => {
          if (binding.conversation_id === conversationId) return false;
          if (binding.conversation_id.includes("#lane:")) return false;
          if (binding.active_job_id != null) return false;
          if (this.handoffStore.hasActiveReservationForOther(binding.conversation_id, conversationId)) return false;
          const bindingRoot = resolveGitRootSync(binding.cwd);
          return matchesWorkspacePaths(binding.cwd, bindingRoot, cwd, repoRoot);
        });
        if (!candidate) {
          throw new Error(`No pending handoff or idle session binding found for workspace "${cwd}"`);
        }
        fromId = candidate.conversation_id;
      }
    } else {
      throw new Error("Specify handoff_id, from_conversation_id, or cwd for worker_session action 'adopt'");
    }

    if (fromId === conversationId) {
      throw new Error("Cannot adopt a session from the same conversation");
    }

    const locks = this.acquireConversationTransferLocks([fromId, conversationId], [fromId, conversationId]);
    try {
      const targetRunning = this.findRunningJobsForHost(conversationId);
      if (targetRunning.length > 0) {
        const ids = targetRunning.map((j) => j.job_id).join(", ");
        throw new Error(`Cannot adopt into conversation "${conversationId}" while job(s) are still running: ${ids}`);
      }

      const sourceBinding = this.bindingStore.get(fromId);
      if (handoff) {
        const fresh = this.handoffStore.get(handoff.handoff_id);
        if (!fresh) throw new Error(`Handoff "${handoff.handoff_id}" not found`);
        if (fresh.adopted_at !== undefined && fresh.adopted_by !== conversationId) {
          throw new Error(`Handoff "${fresh.handoff_id}" was already adopted by "${fresh.adopted_by}"`);
        }
        if (fresh.target_conversation_id && fresh.target_conversation_id !== conversationId) {
          throw new Error(`Handoff "${fresh.handoff_id}" is reserved for conversation "${fresh.target_conversation_id}"`);
        }
        handoff = fresh;
      }

      if (!sourceBinding || (handoff && (sourceBinding.worker !== handoff.worker || sourceBinding.session_id !== handoff.session_id))) {
        const targetBinding = this.bindingStore.get(conversationId);
        const lineageEntry = targetBinding?.adopted_lineage?.find((entry) => entry.conversation_id === fromId);
        const alreadyAdoptedFromSource = Boolean(lineageEntry);
        const matchesHandoff = !handoff || (
          targetBinding?.worker === handoff.worker &&
          targetBinding?.session_id === handoff.session_id
        );
        if (targetBinding && alreadyAdoptedFromSource && matchesHandoff) {
          const alreadyFullyCommitted = Boolean(
            handoff && handoff.adopted_at !== undefined && handoff.adopted_by === conversationId,
          );
          if (!alreadyFullyCommitted) {
            const sourceGuard = !sourceBinding ? this.guardStore.get(fromId) : undefined;
            if (sourceGuard && Date.parse(sourceGuard.updated_at) <= Date.parse(lineageEntry!.adopted_at)) {
              this.guardStore.delete(fromId);
            }
            if (handoff && handoff.adopted_at === undefined) {
              handoff = this.handoffStore.markAdopted(
                handoff.handoff_id,
                conversationId,
                lineageEntry!.adopted_at,
                { allowExpired: true },
              );
            }
          }
          const untransferredLanes = handoff?.untransferred_lanes ?? this.listConversationLanes(fromId);
          const packetRefreshed = Boolean(handoff && handoff.max_timeline_sequence !== undefined && lineageEntry!.max_timeline_sequence > handoff.max_timeline_sequence);
          const packet = handoff && !packetRefreshed
            ? handoff.packet
            : this.buildHandoffPacket({ ...targetBinding, conversation_id: fromId }, resolveGitRootSync(targetBinding.cwd), untransferredLanes,
                handoff ? { goal: handoff.packet.goal, nextSteps: handoff.packet.next_steps, decisions: handoff.packet.decisions, constraints: handoff.packet.constraints } : undefined,
                lineageEntry!.max_timeline_sequence);
          const sessionRouting = this.guardStore.getEffectiveSessionRouting(conversationId);
          return {
            adopted: true,
            recovered: true,
            from_conversation_id: fromId,
            handoff_id: handoff?.handoff_id ?? null,
            binding: formatBindingView(targetBinding),
            replaced_conversation_session_id: null,
            effective_roles: buildEffectiveRoles(this.config, sessionRouting),
            packet, ...(packetRefreshed ? { packet_refreshed: true } : {}),
            untransferred_lanes: untransferredLanes,
            ...this.adoptWorkerContextWarning(targetBinding, conversationId),
          };
        }
        if (!sourceBinding) throw new Error(`Source binding "${fromId}" not found`);
      }

      // Lock order: conversation slots -> source-handoff lock -> handoff file lock / guard locks / bindings.json.lock.
      return this.handoffStore.withSourceLock(fromId, () => {
        if (handoff) {
          const fresh = this.handoffStore.get(handoff.handoff_id);
          if (!fresh) throw new Error(`Handoff "${handoff.handoff_id}" not found`);
          if (fresh.adopted_at !== undefined && fresh.adopted_by !== conversationId) {
            throw new Error(`Handoff "${fresh.handoff_id}" was already adopted by "${fresh.adopted_by}"`);
          }
          if (fresh.adopted_at === undefined && Date.parse(fresh.expires_at) <= Date.now()) {
            throw new Error(`Handoff "${fresh.handoff_id}" has expired`);
          }
          if (fresh.target_conversation_id && fresh.target_conversation_id !== conversationId) {
            throw new Error(`Handoff "${fresh.handoff_id}" is reserved for conversation "${fresh.target_conversation_id}"`);
          }
          handoff = fresh;
        }

        const reserved = this.handoffStore.hasActiveReservationForOther(fromId, conversationId);
        if (reserved) {
          throw new Error(
            `Source conversation "${fromId}" has an active handoff "${reserved.handoff_id}" reserved for "${reserved.target_conversation_id}"`,
          );
        }

        const sourceRunning = this.findRunningJobsForHost(fromId);
        if (sourceRunning.length > 0) {
          const ids = sourceRunning.map((j) => j.job_id).join(", ");
          throw new Error(`Cannot adopt from conversation "${fromId}" while job(s) are still running: ${ids}`);
        }

        if (handoff && (sourceBinding.worker !== handoff.worker || sourceBinding.session_id !== handoff.session_id)) {
          throw new Error(
            `Source binding "${fromId}" changed since handoff "${handoff.handoff_id}" was created ` +
            `(expected ${handoff.worker}:${handoff.session_id}, got ${sourceBinding.worker}:${sourceBinding.session_id})`,
          );
        }

        const wasReservedForSelf = Boolean(handoff && handoff.target_conversation_id === conversationId);
        if (handoff && !wasReservedForSelf) {
          handoff = this.handoffStore.reserveTargetUnderSourceLock(handoff.handoff_id, conversationId);
        }

        const now = new Date().toISOString();
        const currentMaxTimelineSeq = this.maxTimelineSequenceForConversation(fromId);
        const untransferredLanes = handoff?.untransferred_lanes ?? this.listConversationLanes(fromId);
        const packetRefreshed = Boolean(
          handoff &&
          handoff.max_timeline_sequence !== undefined &&
          currentMaxTimelineSeq > handoff.max_timeline_sequence,
        );
        const packet = handoff && !packetRefreshed
          ? handoff.packet
          : this.buildHandoffPacket(
              { ...sourceBinding, conversation_id: fromId },
              resolveGitRootSync(sourceBinding.cwd),
              untransferredLanes,
              handoff
                ? {
                    goal: handoff.packet.goal,
                    nextSteps: handoff.packet.next_steps,
                    decisions: handoff.packet.decisions,
                    constraints: handoff.packet.constraints,
                  }
                : undefined,
            );

        // Step 2: Copy transferable guard state to target before the binding commit point.
        let guardCopy: { copied: boolean; previousTarget?: ReturnType<GuardStore["get"]> };
        try {
          guardCopy = this.guardStore.copyForTransfer(fromId, conversationId);
        } catch (err) {
          if (handoff && !wasReservedForSelf) {
            this.handoffStore.releaseTargetReservationUnlocked(handoff.handoff_id, conversationId);
          }
          throw err;
        }

        // Step 3 (Commit Point): Atomic binding transfer; rollback target guard and new reservation if it fails.
        let transferResult: { binding: SessionBinding; replaced?: SessionBinding };
        try {
          transferResult = this.bindingStore.transfer(fromId, conversationId, {
            force: input.force,
            maxTimelineSequence: currentMaxTimelineSeq,
            adoptedAt: now,
          });
        } catch (err) {
          this.guardStore.restoreState(conversationId, guardCopy.previousTarget);
          if (handoff && !wasReservedForSelf) {
            this.handoffStore.releaseTargetReservationUnlocked(handoff.handoff_id, conversationId);
          }
          throw err;
        }

        // Step 4: Post-commit cleanup (idempotently recoverable if retried after partial failure).
        this.guardStore.delete(fromId);
        if (handoff) {
          handoff = this.handoffStore.markAdopted(handoff.handoff_id, conversationId, now);
        }

        const sessionRouting = this.guardStore.getEffectiveSessionRouting(conversationId);
        return {
          adopted: true,
          recovered: false,
          from_conversation_id: fromId,
          handoff_id: handoff?.handoff_id ?? null,
          binding: formatBindingView(transferResult.binding),
          replaced_conversation_session_id: transferResult.replaced?.session_id ?? null,
          effective_roles: buildEffectiveRoles(this.config, sessionRouting),
          packet,
          ...(packetRefreshed ? { packet_refreshed: true } : {}),
          untransferred_lanes: untransferredLanes,
          ...this.adoptWorkerContextWarning(transferResult.binding, conversationId),
        };
      });
    } finally {
      for (let i = locks.length - 1; i >= 0; i--) locks[i].release();
    }
  }

  private resolveJobIdForControl(
    explicitJobId?: string,
    conversationId?: string,
    options?: { allowAdoptedHistory?: boolean },
  ): string {
    const trimmedConv = conversationId?.trim();
    if (conversationId !== undefined && !trimmedConv) throw new Error("conversation_id must not be empty");
    if (explicitJobId?.trim()) {
      const id = explicitJobId.trim();
      const meta = this.activeJobs.get(id)?.meta ?? this.store.getMeta(id);
      if (meta && trimmedConv && meta.conversation_id !== trimmedConv) {
        const allowAdopted = Boolean(
          options?.allowAdoptedHistory &&
          this.isAdoptedHistoricalMeta(meta, this.bindingStore.get(trimmedConv)),
        );
        if (!allowAdopted) {
          throw new Error(`Job "${id}" belongs to a different conversation`);
        }
      }
      return id;
    }
    if (trimmedConv) {
      const activeForConv = this.activeByConversation.get(trimmedConv);
      if (activeForConv) return activeForConv;
      const binding = this.bindingStore.get(trimmedConv);
      const boundJobId = binding?.active_job_id || binding?.latest_job_id || binding?.last_job_id;
      if (boundJobId && this.store.getMeta(boundJobId)?.conversation_id === trimmedConv) return boundJobId;
      const latest = this.store.queryRuns({ conversationId: trimmedConv, limit: 1 })[0];
      if (latest) return latest.job_id;
      throw new Error(`No job found for conversation "${trimmedConv}"`);
    }
    const jobs = this.store.listRuns(Infinity);
    const conversations = new Set([...jobs, ...this.bindingStore.list()].map((row) => row.conversation_id ?? `cwd:${row.cwd}`));
    if (conversations.size > 1) throw new Error("job_id or conversation_id is required when multiple conversations exist.");
    const activeIds = [...this.activeJobs.keys(), ...this.orphanJobs.keys(), ...this.preparingDetachedJobs.keys()];
    if (activeIds.length === 1) return activeIds[0];
    if (jobs.length) return jobs[0].job_id;
    throw new Error(
      "job_id is required (no single active job could be inferred for this conversation).",
    );
  }

  private hasLiveKnownMembers(members?: WorkerProcessRef[]): boolean {
    return Boolean(members?.some((member) => isProcessAlive(member.pid, member.identity)));
  }

  private sweepRetainedLocks(): void {
    for (const entry of [...this.retainedLockCleanups]) {
      if ((entry.pgid && isProcessGroupAlive(entry.pgid, entry.pidIdentity)) ||
          this.hasLiveKnownMembers(entry.knownMembers)) {
        this.persistRetainedWorkers(entry.pendingPersistence, entry.knownMembers);
        if (!entry.pendingPersistence.size) entry.timer.unref();
        continue;
      }
      const remaining: FileLock[] = [];
      for (const lock of entry.locks) {
        try { lock.release(); }
        catch (err) {
          remaining.push(lock);
          console.error("[commandcodex] retained lock cleanup failed:", err);
        }
      }
      entry.locks = remaining;
      if (!remaining.length) {
        clearInterval(entry.timer);
        this.retainedLockCleanups.delete(entry);
      }
    }
  }

  private scheduleRetainedLockCleanup(
    pgid: number | undefined,
    pidIdentity: string | undefined,
    locks: FileLock[],
    knownMembers: WorkerProcessRef[],
    pendingPersistence: Set<FileLock>,
  ): void {
    if (!locks.length) return;
    const entry = {
      pgid,
      pidIdentity,
      knownMembers,
      pendingPersistence,
      locks: [...locks],
      timer: undefined as unknown as NodeJS.Timeout,
    };
    entry.timer = setInterval(() => this.sweepRetainedLocks(), 250);
    if (!pendingPersistence.size) entry.timer.unref();
    this.retainedLockCleanups.add(entry);
    this.sweepRetainedLocks();
  }

  private persistRetainedWorkers(pending: Set<FileLock>, survivors: WorkerProcessRef[]): void {
    for (const lock of pending) {
      try {
        lock.setSurvivingWorkers(survivors);
        pending.delete(lock);
      } catch (err) { console.error("[commandcodex] surviving worker persistence failed:", err); }
    }
  }

  private requestTermination(
    active: ActiveJob,
    status: "cancelled" | "timed_out",
    error: string,
    options: { interactive?: boolean; graceMs?: number; verifyBeforeSignal?: boolean } = {},
  ): void {
    if (active.settled || (active.pendingTerminalStatus && !options.interactive)) return;
    const previousStatus = active.pendingTerminalStatus;
    const previousError = active.pendingTerminalError;
    active.pendingTerminalStatus = status;
    active.pendingTerminalError = error;
    if (active.finalizing) return;
    const captured = this.captureActiveGroupMembers(active);
    this.captureActiveDescendants(active);
    const pgid = active.meta.pgid ?? active.meta.pid;
    const knownMembers = active.knownGroupMembers ?? [];
    const canSignal = !options.verifyBeforeSignal || !pgid || captured ||
      isProcessAlive(active.meta.pid, active.meta.pid_identity, { strictIdentity: true }) ||
      isProcessGroupAlive(pgid, active.meta.pid_identity, { strictIdentity: true, knownMembers });
    const signaled = canSignal ? active.handle.cancel(options.graceMs, { knownMembers }) : false;
    if (active.settled) return;
    if (signaled !== false) {
      this.scheduleGroupCleanup(active, (options.graceMs ?? 3000) + 200);
      return;
    }
    if (this.workerAlive(active.meta) || this.hasLiveKnownMembers(knownMembers)) {
      const target = describeWorkerTarget(active.meta);
      const probe = {
        pid: isProcessAlive(active.meta.pid, active.meta.pid_identity) ? active.meta.pid : undefined,
        pgid: isProcessGroupAlive(pgid, active.meta.pid_identity) ? pgid : undefined,
      };
      const notice = darwinStrictIdentityNotice(active.meta.pid_identity, target, probe);
      const refusal = target + " is still alive; cancellation was refused by strict identity verification" +
        (notice ? " (" + notice + ")" : "");
      if (options.interactive) {
        active.pendingTerminalStatus = previousStatus;
        active.pendingTerminalError = previousError;
        throw new Error(refusal);
      }
      active.pendingTerminalError = error + "; " + refusal;
      active.meta.warnings = mergeWarnings(active.meta.warnings, ["strict_identity_termination_refused"]);
    }
    void this.finalizeJob(active, { exitCode: null, signal: null });
  }

  private scheduleGroupCleanup(
    active: ActiveJob,
    ttlMs: number,
  ): void {
    const jobId = active.meta.job_id;
    const existing = this.pendingGroupCleanup.get(jobId);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      this.pendingGroupCleanup.delete(jobId);
    }, ttlMs);
    timer.unref();
    this.pendingGroupCleanup.set(jobId, {
      handle: active.handle,
      timer,
      pgid: active.meta.pgid ?? active.meta.pid,
      pidIdentity: active.meta.pid_identity,
      knownMembers: active.knownGroupMembers ? [...active.knownGroupMembers] : undefined,
    });
  }

  private validateCwd(rawCwd: string): string {
    const resolved = path.resolve(expandHome(rawCwd));
    if (!fs.existsSync(resolved)) {
      throw new Error(`Working directory does not exist: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${resolved}`);
    }
    try { return fs.realpathSync.native(resolved); }
    catch { return resolved; }
  }

  private clampWaitSeconds(seconds: number): number {
    if (!Number.isFinite(seconds)) return this.config.defaultWaitSeconds;
    return Math.min(this.config.maxWaitSeconds, Math.max(0, seconds));
  }

  private recordUsage(active: ActiveJob, usage: TokenUsage, streamTurnUsage?: TokenUsage): void {
    active.meta.usage = usage;
    delete active.meta.turn_usage;
    delete active.meta.turn_usage_unavailable_reason;
    delete active.meta.usage_delta_since_last_recorded;
    delete active.meta.usage_delta_since_job_id;
    if (active.driver.capabilities?.usageMode !== "cumulative") {
      active.meta.turn_usage = usage;
      return;
    }
    active.meta.session_usage = usage;
    if (!active.resumedSession) {
      active.meta.turn_usage = usage;
      return;
    }
    const baseline = active.sessionUsageBaseline;
    if (baseline) {
      const delta = computeValidDelta(usage, baseline);
      if (delta) {
        active.meta.turn_usage = delta;
      } else if (isValidStreamTurnUsage(streamTurnUsage)) {
        active.meta.turn_usage = streamTurnUsage;
      } else {
        active.meta.turn_usage_unavailable_reason = "usage_baseline_mismatch";
      }
    } else {
      active.meta.turn_usage_unavailable_reason = active.usageUnavailableReason ?? "no_usage_baseline";
      const delta = active.lastRecordedSessionUsage && computeValidDelta(usage, active.lastRecordedSessionUsage);
      if (delta) {
        active.meta.usage_delta_since_last_recorded = delta;
        if (active.lastRecordedUsageJobId !== undefined) active.meta.usage_delta_since_job_id = active.lastRecordedUsageJobId;
      }
    }
  }

  private persistBindingRecord(
    active: ActiveJob,
    fp?: GitFingerprint,
  ): void {
    if (!active.launched || !active.persistBinding || !active.meta.conversation_id || !active.meta.session_id) {
      return;
    }
    const now = new Date().toISOString();
    const prev = this.bindingStore.get(active.meta.conversation_id);
    const sameSession = Boolean(prev && prev.worker === active.meta.worker && prev.session_id === active.meta.session_id);
    const defaultExecuteWorker = resolveRoleRouting("send", "execute", this.config, this.guardStore.getEffectiveSessionRouting(active.meta.conversation_id)).worker ?? this.config.defaultWorker;
    const seedSeparateReviewer = !prev && active.meta.kind === "review" && active.meta.worker !== defaultExecuteWorker;
    const workerContextTokens =
      typeof active.meta.worker_context_tokens === "number" &&
      Number.isFinite(active.meta.worker_context_tokens) &&
      active.meta.worker_context_tokens > 0
        ? Math.round(active.meta.worker_context_tokens)
        : undefined;
    const reviewWorker = seedSeparateReviewer ? active.meta.worker : prev?.review_worker;
    const reviewSessionId = seedSeparateReviewer ? active.meta.session_id : prev?.review_session_id;
    const reviewSlotReady = Boolean(reviewWorker && reviewSessionId);
    const sameReviewSlot = Boolean(
      reviewSlotReady && prev &&
      prev.review_worker === reviewWorker && prev.review_session_id === reviewSessionId,
    );
    const reviewMetrics = active.meta.kind === "review"
      ? this.computeTaskHygieneMetrics(active.meta, prev)
      : undefined;
    const binding: SessionBinding = {
      conversation_id: active.meta.conversation_id,
      worker: active.meta.worker,
      session_id: active.meta.session_id,
      cwd: active.meta.cwd,
      review_session_id: reviewSessionId,
      review_worker: reviewWorker,
      latest_review_job_id: seedSeparateReviewer ? active.meta.job_id : prev?.latest_review_job_id,
      review_turn_count: reviewSlotReady
        ? (sameReviewSlot
            ? (active.meta.kind === "review"
                ? (reviewMetrics?.reviewTurnCount ?? prev?.review_turn_count)
                : prev?.review_turn_count)
            : (active.meta.kind === "review" ? (reviewMetrics?.reviewTurnCount ?? 1) : undefined))
        : undefined,
      last_review_context_tokens: reviewSlotReady
        ? (sameReviewSlot
            ? (reviewMetrics?.workerContextTokens ?? prev?.last_review_context_tokens)
            : (active.meta.kind === "review" ? reviewMetrics?.workerContextTokens : undefined))
        : undefined,
      last_review_turn_input_tokens: reviewSlotReady
        ? (sameReviewSlot
            ? (reviewMetrics?.reviewTurnInputTokens ?? prev?.last_review_turn_input_tokens)
            : (active.meta.kind === "review" ? reviewMetrics?.reviewTurnInputTokens : undefined))
        : undefined,
      turn_count: active.meta.kind === "review"
        ? (prev?.session_id === active.meta.session_id ? prev.turn_count : 0)
        : (active.resumedSession && prev?.session_id === active.meta.session_id ? prev.turn_count : 1),
      turn_high_water: active.meta.turn_number,
      latest_job_id: active.meta.job_id,
      active_job_id: active.meta.status === "running" ? active.meta.job_id : null,
      last_permission_mode: active.meta.permission_mode,
      last_network_access: active.networkAccess,
      last_job_id: active.meta.job_id,
      last_session_turn_job_id: active.meta.job_id,
      last_session_usage: active.meta.session_usage ??
        (active.resumedSession && prev?.session_id === active.meta.session_id ? prev.last_session_usage : undefined),
      last_session_usage_job_id: active.meta.session_usage ? active.meta.job_id
        : active.resumedSession && prev?.session_id === active.meta.session_id ? prev.last_session_usage_job_id : undefined,
      last_git_fingerprint: fp?.fingerprint ?? (active.resumedSession ? prev?.last_git_fingerprint : undefined),
      last_git_head: fp?.head ?? (active.resumedSession ? prev?.last_git_head : undefined),
      last_git_files: fp?.files ?? (active.resumedSession ? prev?.last_git_files : undefined),
      adopted_lineage: sameSession ? prev?.adopted_lineage : undefined,
      last_worker_context_tokens: workerContextTokens ??
        (sameSession ? prev?.last_worker_context_tokens : undefined),
      last_worker_context_session_id: workerContextTokens !== undefined
        ? active.meta.session_id
        : sameSession ? prev?.last_worker_context_session_id : undefined,
      created_at: active.existingCreatedAt ?? (active.resumedSession ? prev?.created_at : undefined) ?? now,
      updated_at: now,
    };
    this.bindingStore.set(binding);
  }

  private async launchAndWait(params: {
    kind: JobKind;
    bindingOrigin: BindingOrigin;
    useExistingBinding: boolean;
    seedPairingIfUnbound?: boolean;
    lane?: string;
    isolated?: boolean;
    reviewSessionMode?: ReviewSessionMode;
    reviewTarget?: ReviewTarget;
    cwd: string;
    repoRoot?: string;
    conversationId: string;
    prompt: string;
    contextPacket?: ContextPacket;
    acceptanceCriteria?: string[];
    verifyCommands?: string[];
    onFailure?: OnFailurePolicy;
    reviewInput?: ReviewInput;
    reasoningEffort?: ReasoningEffort;
    allowedPaths?: string[];
    images?: string[];
    onProgress?: ProgressListener;
    worker: string;
    role?: WorkerRole;
    model?: string;
    permissionMode: PermissionMode;
    networkAccess?: boolean;
    extraArgs: string[];

    waitSeconds?: number;
    timeoutSeconds?: number;
    idleTimeoutSeconds?: number;
    readOnly: boolean;
    persistBinding: boolean;
    fallbackFrom?: JobMeta["fallback_from"];
    fallbackSpec?: FallbackLaunchSpec;
  }): Promise<JobBrief> {
    const driver = this.registry.get(params.worker);

    const workspace = params.repoRoot ?? params.cwd;
    this.assertNotBusy(params.conversationId, workspace);
    const jobId = this.store.createJobId();
    const locks: FileLock[] = [];
    let existingBinding: SessionBinding | undefined;
    let previousReview: JobMeta | undefined;
    let turnNumber = 1;
    let seedUnboundPairing = false;
    try {
      for (const key of [`cwd:${workspace}`, `conversation:${params.conversationId}`]) {
        locks.push(this.acquireSlotLock(key));
      }
      this.reserveLane(params.conversationId, params.lane, locks);
      const binding = params.isolated ? undefined : this.bindingStore.get(params.conversationId);
      seedUnboundPairing = Boolean(params.seedPairingIfUnbound && !binding);
      if (params.reviewSessionMode === "isolated" && driver.capabilities?.resume !== false) {
        const prior = binding
          ? binding.latest_review_job_id && this.store.getMeta(binding.latest_review_job_id)
          : this.store.queryRuns({ conversationId: params.conversationId, worker: driver.name, limit: Infinity })
              .find(job => job.review_session_mode === "isolated" && job.status === "completed");
        if (prior && prior.session_id && this.isOwnedOrAdoptedHistory(prior, params.conversationId, binding) &&
            prior.kind === "review" && prior.review_session_mode === "isolated" && prior.status === "completed" &&
            prior.worker === driver.name && prior.cwd === params.cwd &&
            (!binding || (binding.review_worker === prior.worker && binding.review_session_id === prior.session_id &&
              (binding.worker !== prior.worker || binding.session_id !== prior.session_id)))) {
          previousReview = prior;
          turnNumber = prior.turn_number + 1;
        }
      } else if (params.kind === "review" && params.reviewSessionMode === "paired" && driver.capabilities?.resume !== false &&
          binding && binding.worker !== driver.name && binding.review_worker === driver.name && binding.review_session_id) {
        const prior = binding.latest_review_job_id ? this.store.getMeta(binding.latest_review_job_id) : undefined;
        if (prior && prior.session_id === binding.review_session_id && prior.worker === driver.name &&
            this.isOwnedOrAdoptedHistory(prior, params.conversationId, binding) && prior.kind === "review" && prior.status === "completed") {
          if (driver.name === "codex" && prior.cwd !== params.cwd) {
            throw new Error(`Paired review session "${binding.review_session_id}" is bound to "${prior.cwd}", but cwd is "${params.cwd}". ` +
              `Codex resume stays in its original cwd; pass cwd="${prior.cwd}", or pass fresh_session=true to start a new session.`);
          }
          previousReview = prior;
          turnNumber = prior.turn_number + 1;
        }
      }
      if (params.useExistingBinding && binding?.worker === driver.name && driver.capabilities?.resume !== false) {
        if (driver.name === "codex" && binding.cwd !== params.cwd) {
          throw new Error(`Paired session "${binding.session_id}" is bound to "${binding.cwd}", but cwd is "${params.cwd}". ` +
            `Codex resume stays in its original cwd; pass cwd="${binding.cwd}", or pass ${params.kind === "review" ? "fresh_session=true" : "new_session=true"} to start a new session.`);
        }
        const legacyHighWater = binding.turn_high_water === undefined
          ? this.store.queryRuns({ conversationId: params.conversationId, sessionId: binding.session_id, worker: driver.name, limit: Infinity })
            .reduce((max, turn) => Math.max(max, turn.turn_number), binding.turn_count)
          : 0;
        this.bindingStore.update(params.conversationId, (current) => {
          if (current.worker !== driver.name || current.session_id !== binding.session_id) return current;
          existingBinding = current;
          turnNumber = Math.max(current.turn_count, current.turn_high_water ?? 0, legacyHighWater) + 1;
          return { ...current, turn_high_water: turnNumber, active_job_id: jobId };
        });
        if (!existingBinding) throw new Error("Paired session changed before the turn could be reserved");
      } else if (binding) {
        this.bindingStore.update(params.conversationId, current => ({ ...current, active_job_id: jobId }));
      }
    } catch (err) {
      for (const lock of locks) lock.release();
      if (err instanceof Error && err.message.startsWith("Resource is busy")) {
        this.reconcileOrphans(true);
        this.assertNotBusy(params.conversationId, workspace);
      }
      throw err;
    }
    // Reserve synchronously, before snapshotting, resume drift checks, or spawning.
    this.activeByCwd.set(workspace, jobId);
    this.activeByConversation.set(params.conversationId, jobId);
    const resume = Boolean(existingBinding || previousReview);
    const sessionId = previousReview?.session_id ?? existingBinding?.session_id;
    const parentJobId = previousReview?.job_id ?? (existingBinding?.latest_job_id || existingBinding?.last_job_id);
    const sessionUsageBaseline = previousReview ? previousReview.session_usage : resume && existingBinding?.last_session_usage &&
      existingBinding.session_id === sessionId && existingBinding.last_session_usage_job_id ===
        (existingBinding.last_session_turn_job_id ?? existingBinding.latest_job_id ?? existingBinding.last_job_id)
      ? existingBinding.last_session_usage : undefined;
    const usageBaselines: UsageBaselines = {
      sessionUsageBaseline,
      lastRecordedSessionUsage: previousReview ? previousReview.session_usage : existingBinding?.last_session_usage,
      lastRecordedUsageJobId: previousReview ? previousReview.job_id : existingBinding?.last_session_usage_job_id,
      usageUnavailableReason: resume && !sessionUsageBaseline
        ? (previousReview ? "previous_turn_missing_usage"
          : existingBinding?.last_session_usage || existingBinding?.last_session_turn_job_id
            ? "previous_turn_missing_usage" : "no_usage_baseline")
        : undefined,
    };
    const persistBinding = params.persistBinding || seedUnboundPairing;
    const isFirstSend = params.kind === "send" && (!resume || existingBinding?.turn_count === 0);
    const verifyCommands = (params.verifyCommands?.length ? params.verifyCommands
      : isFirstSend ? params.contextPacket?.verify_commands : undefined)?.filter((cmd) => cmd.trim().length > 0);
    const defaultCapability = driver.name === "codex" || !driver.capabilities;
    const supportsModel = driver.capabilities?.model ?? defaultCapability;
    const supportsEffort = driver.capabilities?.reasoningEffort ?? defaultCapability;
    const now = new Date().toISOString();
    const timeoutSec = params.timeoutSeconds ?? this.config.defaultTimeoutSeconds;
    const idleTimeoutSec = params.idleTimeoutSeconds ?? this.config.defaultIdleTimeoutSeconds;
    const initialWarnings = mergeWarnings(
      params.kind === "send" &&
        !params.readOnly &&
        params.allowedPaths !== undefined &&
        params.allowedPaths.filter((p) => !isExemptSourcePath(p)).length > 8
        ? ["oversized_wave_scope"]
        : undefined,
      params.fallbackFrom ? ["role_fallback_activated"] : undefined,
    );
    const meta: JobMeta = {
      job_id: jobId,
      worker: driver.name,
      role: params.role,
      kind: params.kind,
      lane: params.lane,
      isolated: params.isolated || undefined,
      review_session_mode: params.reviewSessionMode,
      review_target: params.reviewTarget,
      ...(params.kind === "review" ? { structured_review: params.reviewInput?.structured !== false } : {}),
      cwd: params.cwd,
      workspace_root: workspace,
      status: "running",
      permission_mode: params.permissionMode,
      reasoning_effort: supportsEffort ? params.reasoningEffort : undefined,
      ...(params.fallbackFrom ? { fallback_from: params.fallbackFrom } : {}),
      allowed_paths: params.allowedPaths ? [...params.allowedPaths] : undefined,
      ...(initialWarnings ? { warnings: initialWarnings } : {}),
      binding_origin: params.bindingOrigin,
      owner_pid: process.pid,
      owner_identity: readSelfProcessIdentity(),
      last_activity_at: now,
      current_activity: "preparing workspace snapshot",
      phase: "preparing",
      timeout_seconds: timeoutSec,
      idle_timeout_seconds: idleTimeoutSec,
      model: !supportsModel ? undefined : driver.name === "codex" ? resolveEffectiveCodexModel(params.model, params.extraArgs) : params.model,
      conversation_id: params.conversationId,
      session_id: sessionId,
      parent_job_id: parentJobId,
      turn_number: turnNumber,
      resumed_session: resume,
      read_only: params.readOnly,
      created_at: now,
      updated_at: now,
    };

    try {
      this.store.createRun(meta);
    } catch (err) {
      this.activeByCwd.delete(workspace);
      this.activeByConversation.delete(params.conversationId);
      this.clearActiveJob(meta);
      for (const lock of locks) lock.release();
      const finishedAt = new Date().toISOString();
      meta.status = "failed";
      meta.finished_at = finishedAt;
      meta.updated_at = finishedAt;
      meta.duration_ms = Math.max(0, Date.now() - Date.parse(meta.created_at));
      meta.error = boundError(err instanceof Error ? err.message : String(err));
      this.ensureIncompleteReviewResult(meta, "Review job failed before completion.");
      const failedBrief = this.briefFromStoredMeta(meta);
      if (this.store.getMeta(jobId)) {
        try {
          this.store.writeMeta(meta);
          this.store.writeSummary(jobId, failedBrief);
        } catch {
          // Best effort rollback metadata write.
        }
      }
      this.waitBridge.writeTerminal(failedBrief);
      throw err;
    }

    const useDetachedRunner = Boolean(this.detachedRunnerEntry && this.config.detachJobs);
    if (useDetachedRunner) {
      return this.launchDetachedAndWait({
        jobId,
        meta,
        driver,
        workspace,
        locks,
        existingBinding,
        resume,
        isFirstSend,
        persistBinding,
        sessionId,
        ...usageBaselines,
        verifyCommands,
        timeoutSec,
        idleTimeoutSec,
        params,
      });
    }

    const active = this.createActiveJob({
      meta,
      driver,
      locks,
      timeoutSec,
      persistBinding,
      resumedSession: resume,
      networkAccess: params.networkAccess,
      ...usageBaselines,
      verifyCommands,
      existingCreatedAt: resume ? existingBinding?.created_at : undefined,
      structuredReview: params.reviewInput?.structured !== false,
      fallbackSpec: params.fallbackSpec,
    });
    this.activeJobs.set(jobId, active);
    this.writeActiveRunning(active);

    const unsubscribe = this.subscribeProgress(active, params.onProgress);
    try {
      try {
        const prepared = await this.prepareTurnPromptAndSnapshot({
          jobId,
          meta: active.meta,
          driver,
          existingBinding,
          resume,
          isFirstSend,
          params,
        });
        active.before = prepared.before;
        const prompt = prepared.prompt;

        if (active.pendingTerminalStatus || this.closing) {
          active.pendingTerminalStatus ??= "cancelled";
          active.pendingTerminalError ??= "Server shutting down";
          await this.finalizeJob(active, { exitCode: null, signal: null });
          return active.completionPromise;
        }
        const runRequest = {
          jobId,
          kind: params.kind,
          resume,
          cwd: params.cwd,
          prompt,
          sessionId,
          model: params.model,
          reasoningEffort: params.reasoningEffort,
          permissionMode: params.permissionMode,
          networkAccess: params.networkAccess,
          images: params.images,
          extraArgs: params.extraArgs,
        };
        await this.startDriverForActive(active, runRequest);
      } catch (err) {
        active.settled = true;
        clearTimeout(active.timeoutTimer);
        clearTimeout(active.idleTimer);
        clearTimeout(active.activityTimer);
        clearTimeout(active.bridgeTimer);
        this.activeJobs.delete(jobId);
        if (this.activeByCwd.get(workspace) === jobId) {
          this.activeByCwd.delete(workspace);
        }
        if (this.activeByConversation.get(params.conversationId) === jobId) {
          this.activeByConversation.delete(params.conversationId);
        }
        const message = err instanceof Error ? err.message : String(err);
        active.meta.status = "failed";
        active.meta.finished_at = new Date().toISOString();
        active.meta.updated_at = active.meta.finished_at;
        active.meta.duration_ms = Date.now() - active.startedAtMs;
        active.meta.error = boundError(message);
        this.ensureIncompleteReviewResult(active.meta, "Review job failed before completion.");
        const failedBrief = this.briefFromStoredMeta(active.meta);
        try {
          this.store.writeMeta(active.meta);
          this.store.writeSummary(jobId, failedBrief);
        } catch {
          // Best effort rollback metadata write.
        }
        this.clearActiveJob(active.meta);
        this.waitBridge.writeTerminal(failedBrief);
        for (const lock of locks) lock.release();
        active.resolveCompletion(failedBrief);
        throw err;
      }

      const waitSeconds = this.clampWaitSeconds(
        params.waitSeconds ?? this.config.defaultWaitSeconds,
      );
      return await this.waitForCompletionOrDefer(active, waitSeconds);
    } finally { unsubscribe(); }
  }

  private async prepareTurnPromptAndSnapshot(args: {
    jobId: string;
    meta: JobMeta;
    driver: WorkerDriver;
    detached?: boolean;
    existingBinding?: SessionBinding;
    resume: boolean;
    isFirstSend: boolean;
    params: {
      kind: JobKind;
      cwd: string;
      prompt: string;
      contextPacket?: ContextPacket;
      acceptanceCriteria?: string[];
      verifyCommands?: string[];
      onFailure?: OnFailurePolicy;
      reviewInput?: ReviewInput;
      allowedPaths?: string[];
      permissionMode: PermissionMode;
      networkAccess?: boolean;
    };
  }): Promise<{ before: WorkspaceSnapshot; prompt: string }> {
    const { jobId, meta, existingBinding, resume, isFirstSend, params } = args;
    const before = await collectWorkspaceSnapshot(params.cwd, {
      lightweight: meta.read_only && args.driver.capabilities?.readOnly === true,
    });
    meta.turn_baseline_ref = before.baseline;
    let prompt = params.prompt;
    if (params.reviewInput) {
      const reviewTarget: ReviewTarget = params.reviewInput.target ?? "code";
      const cleanPaths = params.reviewInput.paths?.map((item) => item.trim()).filter(Boolean);
      if (reviewTarget === "plan") {
        if (params.reviewInput.baseRef !== undefined) {
          meta.review_scope = await resolveReviewScope(params.cwd, params.reviewInput.baseRef);
        } else if (cleanPaths?.length) {
          meta.review_scope = { scope_files: [...new Set(cleanPaths)].sort() };
        }
      } else {
        if (cleanPaths?.length) {
          meta.review_paths = [...new Set(cleanPaths)];
        }
        const scope = await resolveReviewScope(params.cwd, params.reviewInput.baseRef);
        if (cleanPaths?.length && scope.scope_files?.length) {
          const repoRoot = before.root ?? params.cwd;
          const cwdRelPrefix = path.relative(repoRoot, params.cwd).replaceAll(path.sep, "/");
          scope.scope_files = scope.scope_files.filter(
            (file) => !findUnexpectedChangedFiles([file], cleanPaths, cwdRelPrefix, repoRoot)?.length,
          );
        }
        meta.review_scope = scope;
      }
      const isFollowup = Boolean(params.prompt);
      const diffDigest = reviewTarget === "code" && !isFollowup
        ? await collectReviewDiffDigest(params.cwd, meta.review_scope)
        : undefined;
      const reviewSection = buildReviewPrompt({
        worker: args.driver.name,
        target: reviewTarget,
        mode: params.reviewInput.mode ?? "pragmatic",
        scopeHint: params.reviewInput.scopeHint,
        focus: params.reviewInput.focus,
        plan: params.reviewInput.plan,
        nonGoals: params.reviewInput.nonGoals,
        paths: cleanPaths,
        reviewScope: meta.review_scope,
        diffDigest,
        structured: params.reviewInput.structured !== false,
        isFollowup,
      });
      prompt = params.prompt ? `${params.prompt}\n\n${reviewSection}` : reviewSection;
    }
    if (params.kind === "send") {
      const turnContract = formatTurnContract({
        acceptance_criteria: params.acceptanceCriteria,
        verify_commands: params.verifyCommands,
        on_failure: params.onFailure,
      });
      if (turnContract) prompt = `${turnContract}\n\n${prompt}`;
    }
    if (isFirstSend && params.contextPacket) {
      const required = new Set(params.verifyCommands);
      const verify_commands = params.contextPacket.verify_commands?.filter(command => !required.has(command));
      const handoff = formatContextPacket({ ...params.contextPacket, verify_commands });
      if (handoff !== "[Context handoff]") prompt = `${handoff}\n\n${prompt}`;
    }
    if (params.kind === "send" && this.config.executorCharter) {
      const sandboxChanged = Boolean(
        resume && existingBinding && (
          (existingBinding.last_permission_mode !== undefined && existingBinding.last_permission_mode !== params.permissionMode) ||
          (params.permissionMode === "workspace-write" && existingBinding.last_network_access !== params.networkAccess)
        ),
      );
      if (isFirstSend || sandboxChanged) {
        const sandboxNote = buildSandboxBoundaryNote(params.permissionMode, params.networkAccess, params.cwd, sandboxChanged);
        if (sandboxNote) prompt = `${sandboxNote}\n\n${prompt}`;
      }
      if (isFirstSend) {
        prompt = `${this.config.executorCharter}\n\n${prompt}`;
      }
    }
    if (params.kind === "send" && params.allowedPaths !== undefined) {
      const scopeRule = params.allowedPaths.length
        ? `Only modify files within allowed_paths: ${params.allowedPaths.join(", ")}.`
        : "No manual file edits are allowed (allowed_paths is empty).";
      prompt = `[Scope guardrail: ${scopeRule} Covers all files including gitignored local docs/configs. Generated build/test/cache outputs exempt. Run checks in the real workspace, never wrap them in read-only bwrap overlays or copies.]\n\n${prompt}`;
    }
    if (!args.detached) this.store.writeMeta(meta);
    if (resume && existingBinding && !before.error) {
      const currentFp = fingerprintSnapshot(before);
      const from = existingBinding.last_git_head;
      const to = currentFp?.head;
      const committedFiles = from && to && from !== to && currentFp.files.length === 0
        ? await collectCommittedDiffFiles(params.cwd, from, to, 20)
        : [];
      const note = buildDriftSyncNote(existingBinding, params.cwd, currentFp, committedFiles);
      if (note) prompt = note + prompt;
    }
    fs.writeFileSync(this.store.artifactPath(jobId, "prompt.md"), prompt, "utf8");
    return { before, prompt };
  }

  private recordResumedLaunch(
    active: ActiveJob,
    sessionId: string | undefined,
  ): void {
    const { conversation_id, job_id } = active.meta;
    if (active.meta.review_session_mode === "isolated" || !active.resumedSession || !conversation_id || !sessionId) return;
    this.bindingStore.update(conversation_id, (binding) => binding.session_id === sessionId
      ? {
          ...binding,
          turn_high_water: Math.max(binding.turn_high_water ?? 0, active.meta.turn_number),
          last_session_turn_job_id: job_id,
          ...(active.persistBinding ? {
            turn_count: binding.last_session_turn_job_id === job_id ? binding.turn_count : binding.turn_count + 1,
            latest_job_id: job_id,
          } : {}),
        }
      : binding);
  }

  private createActiveJob(args: UsageBaselines & {
    meta: JobMeta;
    driver: WorkerDriver;
    locks: FileLock[];
    timeoutSec: number;
    persistBinding: boolean;
    resumedSession: boolean;
    networkAccess?: boolean;
    verifyCommands?: string[];
    existingCreatedAt?: string;
    structuredReview: boolean;
    before?: WorkspaceSnapshot;
    fallbackSpec?: FallbackLaunchSpec;
  }): ActiveJob {
    const parser = new JsonlStreamParser();
    let resolveCompletion!: (brief: JobBrief) => void;
    const completionPromise = new Promise<JobBrief>((resolve) => {
      resolveCompletion = resolve;
    });
    const jobId = args.meta.job_id;
    const now = Date.now();
    const deadlineAt = args.timeoutSec > 0 ? now + args.timeoutSec * 1000 : undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    if (args.timeoutSec > 0) {
      timeoutTimer = setTimeout(() => {
        const job = this.activeJobs.get(jobId);
        if (!job || job.settled || job.pendingTerminalStatus) return;
        this.requestTermination(job, "timed_out", `Timed out after ${args.timeoutSec}s`);
      }, args.timeoutSec * 1000);
      timeoutTimer.unref();
    }
    return {
      meta: args.meta,
      driver: args.driver,
      parser,
      handle: { pid: undefined, cancel: () => {} },
      startedAtMs: Number.isFinite(Date.parse(args.meta.created_at)) ? Date.parse(args.meta.created_at) : Date.now(),
      completionPromise,
      resolveCompletion,
      timeoutTimer,
      deadlineAt,
      anonCommandSeq: 0,
      activeCommands: new Map(),
      verifyCommands: args.verifyCommands,
      verifyOutcomes: new Map(),
      commandRepeatCount: 0,
      filesTouchedCount: 0,
      lastActivityPersistMs: now,
      lastBridgeWriteMs: now,
      lastBridgeFilesCount: 0,
      before: args.before,
      locks: args.locks,
      launched: false,
      settled: false,
      persistBinding: args.persistBinding,
      resumedSession: args.resumedSession,
      networkAccess: args.networkAccess,
      sessionUsageBaseline: args.sessionUsageBaseline,
      lastRecordedSessionUsage: args.lastRecordedSessionUsage,
      lastRecordedUsageJobId: args.lastRecordedUsageJobId,
      usageUnavailableReason: args.usageUnavailableReason,
      existingCreatedAt: args.existingCreatedAt,
      structuredReview: args.structuredReview,
      progressListeners: new Set(),
      lastProgressAt: -Infinity,
      stderrBuffer: "",
      fallbackSpec: args.fallbackSpec,
    };
  }

  private async startDriverForActive(active: ActiveJob, runRequest: {
    jobId: string;
    kind: JobKind;
    resume: boolean;
    cwd: string;
    prompt: string;
    sessionId?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    permissionMode: PermissionMode;
    networkAccess?: boolean;
    images?: string[];
    extraArgs: string[];
  }): Promise<void> {
    active.driver.validateRequest?.(runRequest);
    const jobId = active.meta.job_id;
    let spawned = false;
    let startFinished = false;
    let earlyExit: DriverExitResult | undefined;
    let pendingSessionCapture = false;
    let parserWarningCount = 0;
    const markTruncated = () => {
      if (active.meta.logs_truncated) return;
      active.meta.logs_truncated = true;
      active.meta.updated_at = new Date().toISOString();
      this.store.writeMeta(active.meta);
    };
    const handle = active.driver.start(
      runRequest,
      {
        onActivity: () => {
          this.resetIdleTimer(active);
          this.captureActiveDescendants(active);
          this.recordActivity(active);
        },
        onSpawned: (pid, identity) => {
          spawned = true;
          this.resetIdleTimer(active);
          if (pid !== process.pid) {
            active.meta.pid = pid;
            active.meta.pid_identity = identity === undefined ? readProcessIdentity(pid) : identity ?? undefined;
            active.meta.pgid = pid;
            if (active.meta.pid_identity) {
              active.descendantTimer = setInterval(() => this.captureActiveDescendants(active), 250);
              active.descendantTimer.unref();
            }
            for (const lock of active.locks) {
              try { lock.setWorkerPid(pid, active.meta.pid_identity ?? null); }
              catch (err) { console.error("[commandcodex] worker ownership persistence failed:", err); }
            }
          }
          this.recordActivity(active, { kind: "turn_started", timestamp: new Date().toISOString() }, true);
        },
        onLineTruncated: () => {
          try {
            markTruncated();
            this.store.appendEventLine(jobId, JSON.stringify({ type: "warning", message: "...(oversized JSONL line truncated)" }));
          } catch (err) { console.error("[commandcodex] line truncation persistence failed:", err); }
        },
        onStdoutLine: (line, truncated) => {
          this.resetIdleTimer(active);
          this.captureActiveDescendants(active);
          try {
            if (truncated || this.store.appendEventLine(jobId, line).truncated) markTruncated();
          } catch (err) {
            console.error(
              `[commandcodex] appendEventLine error for ${jobId}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
          try {
            const ev = truncated ? active.parser.parseTruncatedLine(line.endsWith(LINE_TRUNCATED_SUFFIX)
              ? line.slice(0, -LINE_TRUNCATED_SUFFIX.length) : line) : line.trim() ? active.parser.parseLine(line) : undefined;
            let metaChanged = false;
            let sessionCaptured = false;
            if (ev) {
              if (ev.sessionId && active.meta.session_id !== ev.sessionId) {
                if (active.resumedSession && active.meta.session_id) {
                  active.sessionUsageBaseline = undefined;
                  active.lastRecordedSessionUsage = undefined;
                  active.lastRecordedUsageJobId = undefined;
                  active.usageUnavailableReason = "session_changed";
                }
                active.meta.session_id = ev.sessionId;
                metaChanged = true;
                sessionCaptured = true;
              }
              if (ev.usage) {
                this.recordUsage(active, ev.usage);
                metaChanged = true;
              }
            }
            if (parserWarningCount !== active.parser.warningCount) {
              parserWarningCount = active.parser.warningCount;
              active.meta.warnings = mergeWarnings(active.meta.warnings, active.parser.getWarnings());
              metaChanged = true;
            }
            this.recordActivity(active, ev, metaChanged);
            if (sessionCaptured) {
              if (active.launched) this.persistBindingRecord(active);
              else pendingSessionCapture = true;
            }
          } catch (err) {
            console.error(
              `[commandcodex] stdout parse/meta error for ${jobId}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        },
        onStderrChunk: (chunk) => {
          this.resetIdleTimer(active);
          this.recordActivity(active);
          this.recordStderr(active, chunk);
          try {
            const appendResult = this.store.appendStderr(jobId, chunk);
            if (appendResult.truncated) markTruncated();
          } catch (err) {
            console.error(
              `[commandcodex] appendStderr error for ${jobId}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        },
        onExit: (result) => {
          if (startFinished) void this.finalizeJob(active, result);
          else earlyExit = result;
        },
      },
    );
    active.handle = handle;
    if (!spawned) this.resetIdleTimer(active);
    if (spawned && !handle.pid && !earlyExit) await nextTurn();
    active.launched = Boolean(handle.pid || !earlyExit?.error);
    startFinished = true;
    if (active.launched) {
      if (spawned && active.bridgeTimer) this.writeActiveRunning(active);
      try {
        this.recordResumedLaunch(active, runRequest.sessionId);
        if (active.meta.kind === "review") this.updateLatestJob(active);
        if (pendingSessionCapture) this.persistBindingRecord(active);
      } catch (err) { console.error("[commandcodex] launch binding persistence failed:", err); }
    }
    if (earlyExit) void this.finalizeJob(active, earlyExit);
  }

  private async launchDetachedAndWait(args: UsageBaselines & {
    jobId: string;
    meta: JobMeta;
    driver: WorkerDriver;
    workspace: string;
    locks: FileLock[];
    existingBinding?: SessionBinding;
    resume: boolean;
    isFirstSend: boolean;
    persistBinding: boolean;
    sessionId?: string;
    verifyCommands?: string[];
    timeoutSec: number;
    idleTimeoutSec: number;
    params: {
      kind: JobKind;
      cwd: string;
      conversationId: string;
      prompt: string;
      contextPacket?: ContextPacket;
      acceptanceCriteria?: string[];
      verifyCommands?: string[];
      onFailure?: OnFailurePolicy;
      reviewInput?: ReviewInput;
      reasoningEffort?: ReasoningEffort;
      allowedPaths?: string[];
      images?: string[];
      onProgress?: ProgressListener;
      role?: WorkerRole;
      model?: string;
      permissionMode: PermissionMode;
      networkAccess?: boolean;
      extraArgs: string[];
      waitSeconds?: number;
      persistBinding: boolean;
      fallbackSpec?: FallbackLaunchSpec;
    };
  }): Promise<JobBrief> {
    const { jobId, meta, driver, workspace, locks, existingBinding, resume, isFirstSend, persistBinding, sessionId, timeoutSec, idleTimeoutSec, params } = args;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const prep = { cancelled: false, done, resolveDone };
    this.preparingDetachedJobs.set(jobId, prep);

    const finishPreparation = (status: "cancelled" | "failed", error: string): JobBrief => {
      meta.status = status;
      meta.finished_at = new Date().toISOString();
      meta.updated_at = meta.finished_at;
      meta.duration_ms = Math.max(0, Date.now() - Date.parse(meta.created_at));
      meta.error = boundError(error);
      this.ensureIncompleteReviewResult(meta, `Review job ${status} before completion.`);
      const brief = this.briefFromStoredMeta(meta);
      this.store.writeSummary(jobId, brief);
      this.store.writeMeta(meta);
      this.waitBridge.writeTerminal(brief);
      return brief;
    };
    let spawnedRunnerPid: number | undefined;
    let handedOff = false;
    try {
      this.waitBridge.writeRunning(meta, { timeout_seconds: timeoutSec });
      const prepared = await this.prepareTurnPromptAndSnapshot({
        jobId,
        meta,
        driver,
        detached: true,
        existingBinding,
        resume,
        isFirstSend,
        params,
      });
      if (prep.cancelled || this.closing) {
        return finishPreparation("cancelled", prep.cancelled ? "Cancelled by supervisor" : "Server shutting down");
      }
      driver.validateRequest?.({
        jobId,
        kind: params.kind,
        resume,
        cwd: params.cwd,
        prompt: prepared.prompt,
        sessionId,
        model: params.model,
        reasoningEffort: params.reasoningEffort,
        permissionMode: params.permissionMode,
        networkAccess: params.networkAccess,
        images: params.images,
        extraArgs: params.extraArgs,
      });
      const codexBin = this.config.codexBin;
      const codebuddyBin = this.config.codebuddyBin;
      const runnerEnv: NodeJS.ProcessEnv = {
        ...process.env,
        COMMANDCODEX_RUNS_DIR: path.resolve(this.config.runsDir),
        COMMANDCODEX_BINDINGS_FILE: path.resolve(this.config.bindingsFile),
        COMMANDCODEX_GUARD_DIR: this.guardDir,
        ...(process.env.COMMANDCODEX_GUARD_MODE !== undefined ? { COMMANDCODEX_GUARD_MODE: process.env.COMMANDCODEX_GUARD_MODE } : {}),
        ...(this.config.rolesConfigFile ? { COMMANDCODEX_CONFIG_FILE: path.resolve(this.config.rolesConfigFile) } : {}),
        COMMANDCODEX_WAIT_DIR: path.resolve(this.config.waitDir ?? defaultWaitDir()),
        COMMANDCODEX_CODEX_BIN: codexBin.includes(path.sep) ? path.resolve(codexBin) : codexBin,
        ...(codebuddyBin ? { COMMANDCODEX_CODEBUDDY_BIN: codebuddyBin.includes(path.sep) ? path.resolve(codebuddyBin) : codebuddyBin } : {}),
        ...(this.config.agyBin ? { COMMANDCODEX_AGY_BIN: this.config.agyBin.includes(path.sep) ? path.resolve(this.config.agyBin) : this.config.agyBin } : {}),
        COMMANDCODEX_MAX_LOG_BYTES: String(this.config.maxLogBytes),
        COMMANDCODEX_MAX_BRIEF_CHARS: String(this.config.maxBriefChars ?? DEFAULT_MAX_BRIEF_CHARS),
        COMMANDCODEX_DEFAULT_WORKER: this.config.defaultWorker,
        ...(this.config.workersFile ? { COMMANDCODEX_WORKERS_FILE: path.resolve(this.config.workersFile) } : {}),
        ...(this.config.workersJson !== undefined ? { COMMANDCODEX_WORKERS_JSON: this.config.workersJson } : {}),
      };

      const stderrFd = fs.openSync(this.store.artifactPath(jobId, "stderr.log"), "a", 0o600);
      let runner;
      try {
        runner = spawn(process.execPath, [this.detachedRunnerEntry!, "_runner", jobId], {
          cwd: params.cwd,
          env: runnerEnv,
          detached: true,
          stdio: ["pipe", "ignore", stderrFd],
        });
      } finally {
        fs.closeSync(stderrFd);
      }
      runner.on("error", () => {});
      if (!runner.pid || !runner.stdin) {
        throw new Error("Failed to spawn detached job runner");
      }
      spawnedRunnerPid = runner.pid;
      runner.stdin.on("error", () => {});

      const runnerIdentity = readProcessIdentity(runner.pid);
      for (const lock of locks) lock.transferTo(runner.pid, runnerIdentity ?? null);
      if (darwinStrictIdentityNotice(runnerIdentity)) {
        meta.warnings = [...new Set([...(meta.warnings ?? []), "darwin_strict_identity_probe_unavailable"])];
      }
      meta.owner_pid = runner.pid;
      meta.owner_identity = runnerIdentity;
      meta.runner_pid = runner.pid;
      meta.runner_identity = runnerIdentity;
      meta.updated_at = new Date().toISOString();
      this.store.writeMeta(meta);
      this.waitBridge.writeDetachedRunning(meta, runner.pid, { timeout_seconds: timeoutSec });

      const spec: DetachedRunnerSpec = {
        jobId,
        kind: params.kind,
        resume,
        cwd: params.cwd,
        workspaceRoot: workspace,
        conversationId: params.conversationId,
        sessionId,
        worker: driver.name,
        role: params.role,
        model: params.model,
        reasoningEffort: params.reasoningEffort,
        permissionMode: params.permissionMode,
        networkAccess: params.networkAccess,
        images: params.images,
        extraArgs: params.extraArgs,
        timeoutSeconds: timeoutSec,
        idleTimeoutSeconds: idleTimeoutSec,
        persistBinding,
        structuredReview: params.reviewInput?.structured !== false,
        existingCreatedAt: resume ? existingBinding?.created_at : undefined,
        sessionUsageBaseline: args.sessionUsageBaseline,
        lastRecordedSessionUsage: args.lastRecordedSessionUsage,
        lastRecordedUsageJobId: args.lastRecordedUsageJobId,
        usageUnavailableReason: args.usageUnavailableReason,
        verifyCommands: args.verifyCommands,
        before: prepared.before,
        locks: locks.map((lock) => ({ file: path.resolve(lock.file), token: lock.token })),
        ...(params.fallbackSpec ? { fallbackSpec: params.fallbackSpec } : {}),
      };
      if (!resume && params.kind === "review" && meta.conversation_id) {
        this.bindingStore.update(meta.conversation_id, (binding) => ({
          ...binding, latest_job_id: jobId, updated_at: meta.updated_at,
        }));
      }
      runner.stdin.end(JSON.stringify(spec));
      runner.unref();
      this.orphanJobs.set(jobId, meta);
      handedOff = true;
    } catch (err) {
      if (spawnedRunnerPid) forceKillProcessGroup(spawnedRunnerPid);
      if (meta.status !== "running") throw err;
      if (prep.cancelled || this.closing) {
        return finishPreparation("cancelled", prep.cancelled ? "Cancelled by supervisor" : "Server shutting down");
      }
      finishPreparation("failed", err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      if (!handedOff) {
        this.forgetOrphan(meta);
        this.clearActiveJob(meta);
        for (const lock of locks) {
          try { lock.release(); } catch (err) { console.error("[commandcodex] lock cleanup failed:", err); }
        }
      }
      this.preparingDetachedJobs.delete(jobId);
      prep.resolveDone();
    }

    return this.waitForExternalJob(jobId, params.waitSeconds, params.onProgress);
  }

  /** Execute a previously prepared job inside a detached per-job runner process. */
  async runDetachedJob(spec: DetachedRunnerSpec): Promise<void> {
    const adoptedLocks: FileLock[] = [];
    let meta: JobMeta | undefined;
    try {
      meta = this.store.getMeta(spec.jobId);
      if (!meta) throw new Error(`Detached job "${spec.jobId}" metadata not found`);
      const prompt = fs.readFileSync(this.store.artifactPath(spec.jobId, "prompt.md"), "utf8");
      const driver = this.registry.get(spec.worker);
      for (const { file, token } of spec.locks) {
        adoptedLocks.push(adoptFileLock(file, token));
      }

      const identity = readSelfProcessIdentity();
      if (meta.owner_pid !== process.pid || meta.runner_pid !== process.pid ||
          meta.owner_identity !== identity || meta.runner_identity !== identity) {
        meta.owner_pid = meta.runner_pid = process.pid;
        meta.owner_identity = meta.runner_identity = identity;
        meta.updated_at = new Date().toISOString();
        this.store.writeMeta(meta);
      }

      const active = this.createActiveJob({
        meta,
        driver,
        locks: adoptedLocks,
        timeoutSec: spec.timeoutSeconds,
        persistBinding: spec.persistBinding,
        resumedSession: spec.resume,
        networkAccess: spec.networkAccess,
        sessionUsageBaseline: spec.sessionUsageBaseline,
        lastRecordedSessionUsage: spec.lastRecordedSessionUsage,
        lastRecordedUsageJobId: spec.lastRecordedUsageJobId,
        usageUnavailableReason: spec.usageUnavailableReason,
        verifyCommands: spec.verifyCommands,
        existingCreatedAt: spec.existingCreatedAt,
        structuredReview: spec.structuredReview,
        before: spec.before,
        fallbackSpec: spec.fallbackSpec,
      });
      this.activeJobs.set(spec.jobId, active);
      this.activeByCwd.set(spec.workspaceRoot, spec.jobId);
      this.activeByConversation.set(spec.conversationId, spec.jobId);
      this.writeActiveRunning(active);

      const onCancelSignal = () => {
        this.requestTermination(active, "cancelled", "Cancelled by supervisor", { graceMs: 1500 });
      };
      process.on("SIGTERM", onCancelSignal);
      process.on("SIGINT", onCancelSignal);
      try {
        if (active.pendingTerminalStatus) {
          await this.finalizeJob(active, { exitCode: null, signal: null });
        } else {
          try {
            await this.startDriverForActive(active, {
              jobId: spec.jobId,
              kind: spec.kind,
              resume: spec.resume,
              cwd: spec.cwd,
              prompt,
              sessionId: spec.sessionId,
              model: spec.model,
              reasoningEffort: spec.reasoningEffort,
              permissionMode: spec.permissionMode,
              networkAccess: spec.networkAccess,
              images: spec.images,
              extraArgs: spec.extraArgs,
            });
          } catch (err) {
            await this.finalizeJob(active, {
              exitCode: null,
              signal: null,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        await active.completionPromise;
      } finally {
        process.off("SIGTERM", onCancelSignal);
        process.off("SIGINT", onCancelSignal);
        for (const [id, entry] of this.pendingGroupCleanup.entries()) {
          clearTimeout(entry.timer);
          this.pendingGroupCleanup.delete(id);
        }
        this.waitBridge.close();
      }
    } catch (err) {
      if (!this.activeJobs.has(spec.jobId)) {
        const stack = err instanceof Error ? err.stack ?? err.message : String(err);
        try { fs.writeSync(2, `${stack}\n`); } catch {}
        const currentMeta = meta ?? this.store.getMeta(spec.jobId);
        if (currentMeta && currentMeta.status === "running") {
          const message = err instanceof Error ? err.message : String(err);
          currentMeta.status = "failed";
          currentMeta.finished_at = new Date().toISOString();
          currentMeta.updated_at = currentMeta.finished_at;
          currentMeta.duration_ms = Math.max(0, Date.now() - Date.parse(currentMeta.created_at));
          currentMeta.error = boundError(message);
          this.ensureIncompleteReviewResult(currentMeta, "Review job failed before completion.");
          const brief = this.briefFromStoredMeta(currentMeta, true);
          try { this.store.writeSummary(spec.jobId, brief); } catch {}
          try { this.store.writeMeta(currentMeta); } catch {}
          this.clearActiveJob(currentMeta);
          this.waitBridge.writeTerminal(brief);
        }
        for (const lock of adoptedLocks) {
          try { lock.release(); } catch {}
        }
        for (const { file, token } of spec.locks) {
          if (adoptedLocks.some((l) => l.file === file)) continue;
          try { adoptFileLock(file, token).release(); } catch {}
        }
        this.waitBridge.close();
        process.exitCode = 1;
        return;
      }
      throw err;
    }
  }

  private async waitForExternalJob(
    jobId: string,
    waitSeconds?: number,
    onProgress?: ProgressListener,
  ): Promise<JobBrief> {
    const check = () => {
      this.reconcileJob(jobId);
      this.sweepRetainedLocks();
    };
    check();
    const isPending = () => this.orphanJobs.has(jobId) || this.preparingDetachedJobs.has(jobId);
    const boundedWait = this.clampWaitSeconds(waitSeconds ?? this.config.defaultWaitSeconds);
    if (boundedWait <= 0 || !isPending()) {
      const meta = this.store.getMeta(jobId);
      if (!meta) throw new Error(`Job "${jobId}" not found.`);
      return this.withContextHygiene(this.briefForMeta(meta));
    }

    const deadline = Date.now() + boundedWait * 1000;
    let lastProgress = -Infinity;
    let watcher: fs.FSWatcher | undefined;
    let wake: (() => void) | undefined;
    try {
      try {
        watcher = fs.watch(this.store.runDir(jobId), (_event, name) => {
          if (!name || name === "meta.json" || name === "summary.json") wake?.();
        });
        watcher.on("error", () => {
          watcher?.close();
          watcher = undefined;
          wake?.();
        });
      } catch {}

      check();
      while (Date.now() < deadline && isPending()) {
        if (onProgress && Date.now() - lastProgress >= 1500) {
          const current = this.store.getMeta(jobId);
          if (current) this.deliverProgress(onProgress, this.briefForMeta(current));
          lastProgress = Date.now();
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise<void>((resolve) => {
          const finish = () => { clearTimeout(timer); wake = undefined; resolve(); };
          const timer = setTimeout(finish, Math.min(watcher ? 1500 : 250, remaining));
          wake = finish;
        });
        check();
      }
    } finally {
      watcher?.close();
    }
    const finalMeta = this.store.getMeta(jobId);
    if (!finalMeta) throw new Error(`Job "${jobId}" not found.`);
    return this.withContextHygiene(this.briefForMeta(finalMeta));
  }

  private async waitForCompletionOrDefer(
    active: ActiveJob,
    waitSeconds: number,
  ): Promise<JobBrief> {
    if (waitSeconds <= 0) {
      return this.buildRunningBrief(active);
    }

    const sentinel = Symbol("timeout");
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        active.completionPromise,
        new Promise<typeof sentinel>((resolve) => {
          timer = setTimeout(() => resolve(sentinel), waitSeconds * 1000);
          timer.unref();
        }),
      ]);
      return result === sentinel ? this.buildRunningBrief(active) : this.withContextHygiene(result);
    } finally {
      clearTimeout(timer);
    }
  }

  private async finalizeJob(
    active: ActiveJob,
    exitResult: DriverExitResult,
  ): Promise<void> {
    if (active.settled || active.finalizing) return;
    this.recordStderr(active, "\n");
    active.finalizing = true;
    clearTimeout(active.timeoutTimer);
    clearTimeout(active.idleTimer);
    clearInterval(active.descendantTimer);
    clearTimeout(active.activityTimer);
    clearTimeout(active.bridgeTimer);

    let brief: JobBrief | undefined;
    let latestJobUpdated = false;
    let bridgeTerminalWritten = false;
    let handedOffToFallback = false;
    const durationMs = Date.now() - active.startedAtMs;
    let status: JobStatus = active.pendingTerminalStatus ?? active.meta.status;
    active.meta.error = active.pendingTerminalError ?? active.meta.error;
    let retainLocks = false;
    let survivors: WorkerProcessRef[] = [];
    const pendingLockPersistence = new Set<FileLock>();

    try {
      const pgid = active.meta.pgid ?? active.meta.pid;
      if (pgid && !active.knownGroupMembers?.length && isProcessGroupAlive(pgid, active.meta.pid_identity)) {
        this.mergeKnownMembers(active, snapshotProcessGroupMembers(pgid, active.meta.pid_identity, true));
      }
      this.captureActiveDescendants(active);
      const groupOrMembersAlive = () =>
        this.hasLiveKnownMembers(active.knownGroupMembers) || this.workerAlive(active.meta);
      if ((status === "cancelled" || status === "timed_out") && groupOrMembersAlive()) {
        const canForceKillGroup = Boolean(pgid) && isProcessGroupAlive(pgid, active.meta.pid_identity, {
          strictIdentity: true,
          knownMembers: active.knownGroupMembers,
        });
        let signaled = false;
        if (canForceKillGroup) {
          if (active.handle.forceKill) {
            signaled = active.handle.forceKill({ knownMembers: active.knownGroupMembers ?? [] }) !== false;
          } else {
            signaled = forceKillProcessGroup(pgid, {
              expectedIdentity: active.meta.pid_identity,
              strictIdentity: true,
              knownMembers: active.knownGroupMembers,
            });
          }
        }
        for (const member of active.knownGroupMembers ?? []) {
          if (isProcessAlive(member.pid, member.identity, { strictIdentity: true })) {
            try {
              process.kill(member.pid, "SIGKILL");
              signaled = true;
            } catch { /* Member exited concurrently. */ }
          }
        }
        if (signaled) {
          const deadline = Date.now() + 1500;
          while (Date.now() < deadline && groupOrMembersAlive()) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
      }
      if (groupOrMembersAlive()) {
        retainLocks = true;
        const live = new Map<number, WorkerProcessRef>();
        for (const member of active.knownGroupMembers ?? []) {
          if (isProcessAlive(member.pid, member.identity)) live.set(member.pid, member);
        }
        if (pgid && !live.has(pgid) && isProcessAlive(pgid, active.meta.pid_identity)) {
          live.set(pgid, { pid: pgid, identity: active.meta.pid_identity ?? readProcessIdentity(pgid) });
        }
        survivors = [...live.values()];
      }
      active.parser.flush();
      const snap = active.parser.getSnapshot();

      if (snap.sessionId && !active.meta.session_id) {
        active.meta.session_id = snap.sessionId;
      }
      if (snap.usage) {
        this.recordUsage(active, snap.usage, snap.turnUsage);
      }
      if (
        snap.contextTokens !== undefined &&
        Number.isFinite(snap.contextTokens) &&
        snap.contextTokens > 0
      ) {
        active.meta.worker_context_tokens = Math.round(snap.contextTokens);
      }

      const finishedAt = new Date().toISOString();
      if (status === "running") {
        if (exitResult.error || exitResult.exitCode !== 0 || snap.turnFailed) status = "failed";
        else if (active.driver.capabilities?.requireTurnCompleted && !snap.turnCompleted) {
          status = "failed";
          active.meta.error = "Worker exited 0 without completing a turn";
        } else status = "completed";
      }

      active.meta.status = status;
      active.meta.verify_step = undefined;
      if (status === "completed") active.meta.phase = undefined;
      active.meta.finished_at = finishedAt;
      active.meta.updated_at = finishedAt;
      active.meta.duration_ms = durationMs;
      active.meta.exit_code = exitResult.exitCode;
      active.meta.signal = exitResult.signal;
      active.meta.error ??= exitResult.error;
      const reconnectError = active.lastReconnectError ?? snap.lastReconnectError;
      const errors = snap.errors.length ? snap.errors
        : (status === "failed" || status === "timed_out") && reconnectError ? [reconnectError] : undefined;
      if (status === "completed" && !errors?.length) active.meta.last_error = undefined;
      if (status === "failed" && !active.meta.error) {
        active.meta.error = errors?.at(-1) ?? safeSliceTail(this.readStderrTail(active.meta.job_id, 3)?.join("\n") ?? "", 400);
      }
      active.meta.error = boundError(active.meta.error || undefined);

      const fullMessage = snap.lastAgentMessage || snap.rawTailLines.filter((line) => {
        try {
          const parsed: unknown = JSON.parse(line);
          return parsed === null || typeof parsed !== "object";
        } catch { return true; }
      }).join("\n");

      const artifactErrors: string[] = [];
      if (active.meta.kind === "review" && active.structuredReview) {
        active.meta.review_result = withBlockingCount(snap.latestAgentMessageTruncated
          ? { verdict: "INCOMPLETE", findings: [], parse_error: "Latest assistant review message was truncated" }
          : parseReviewResult(fullMessage));
        if (status !== "completed") active.meta.review_result = withBlockingCount({ ...active.meta.review_result,
          verdict: "INCOMPLETE", parse_error: active.meta.review_result.parse_error ?? `Worker turn ${status}` });
      }
      if (snap.reasoningTruncated) active.meta.reasoning_truncated = true;
      if (snap.reasoningBlocks.length) {
        try {
          const notice = snap.reasoningTruncated ? "...(earlier reasoning blocks omitted due to 500-block / 2 MiB retention cap)\n\n" : "";
          this.store.writeReasoning(active.meta.job_id, notice + snap.reasoningBlocks.join("\n\n---\n\n"));
          active.meta.has_reasoning = true;
        } catch (err) { artifactErrors.push(`writeReasoning failed: ${err instanceof Error ? err.message : String(err)}`); }
      }
      let lastMessageSaved = false;
      if (fullMessage) {
        try {
          this.store.writeLastMessage(active.meta.job_id, fullMessage);
          lastMessageSaved = true;
        } catch (err) {
          artifactErrors.push(
            `writeLastMessage failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      let gitEvidence;
      let outsideRepo: string[] = [];
      let afterForBinding: WorkspaceSnapshot | undefined;
      try {
        const after = await collectWorkspaceSnapshot(active.meta.cwd, { lightweight: active.before?.lightweight });
        afterForBinding = after;
        gitEvidence = await collectGitEvidence(active.meta.cwd, after);
        gitEvidence.repo_dirty_count = gitEvidence.changed_files?.length ?? 0;
        const turnChangeErrors: string[] = [];
        const snapshots = active.before ? { before: active.before, after } : undefined;
        gitEvidence.turn_changed_files = snapshots
          ? await collectTurnChangedFiles(snapshots.before, after, turnChangeErrors, snapshots) : undefined;
        gitEvidence.turn_baseline_ref = active.meta.turn_baseline_ref;
        const touched = after.root
          ? await collectTouchedIgnoredFiles(after.root, active.meta.cwd, snap.filesTouched)
          : { ignored: [], outsideRepo: [] };
        outsideRepo = touched.outsideRepo;
        if (touched.ignored.length) gitEvidence.edited_ignored_files = touched.ignored;
        if (touched.error) gitEvidence.error = [gitEvidence.error, touched.error].filter(Boolean).join("; ");
        const removed = active.before && gitEvidence.turn_changed_files
          ? await collectRemovedUntrackedFiles(active.before, after, gitEvidence.turn_changed_files) : [];
        if (removed.length) gitEvidence.removed_untracked_files = removed;
        const removedSet = new Set(removed);
        if (gitEvidence.turn_changed_files || touched.ignored.length || outsideRepo.length) {
          const repoRoot = active.before?.root ?? active.meta.cwd;
          gitEvidence.unexpected_changed_files = findUnexpectedChangedFiles([
            ...(gitEvidence.turn_changed_files ?? []),
            ...touched.ignored, ...outsideRepo,
          ].filter((file) => !removedSet.has(file)), active.meta.allowed_paths,
          path.relative(repoRoot, active.meta.cwd).replaceAll(path.sep, "/"), repoRoot);
        }
        if (gitEvidence.turn_changed_files) {
          const excluded = new Set([...touched.ignored, ...outsideRepo]);
          const patchFiles = gitEvidence.turn_changed_files.filter((file) => !excluded.has(file));
          if (patchFiles.length) {
            try {
              const audited = active.before?.lightweight ? undefined : snapshots;
              const baseline = active.meta.turn_baseline_ref;
              const cwd = active.meta.cwd;
              const plan = await prepareTurnDiff(cwd, baseline, patchFiles, audited);
              const [stat, patch] = await Promise.allSettled([
                collectTurnDiffStat(cwd, baseline, patchFiles, active.before?.untracked, undefined, audited, plan),
                collectTurnPatch(cwd, baseline, patchFiles, undefined, active.before?.untracked, audited, plan),
              ]);
              if (stat.status === "fulfilled") gitEvidence.turn_diff_stat = stat.value;
              else artifactErrors.push(`collectTurnDiffStat failed: ${stat.reason instanceof Error ? stat.reason.message : String(stat.reason)}`);
              try {
                if (patch.status === "rejected") throw patch.reason;
                this.store.writeTurnPatch(active.meta.job_id, patch.value);
                active.meta.has_turn_diff = true;
              } catch (err) { artifactErrors.push(`writeTurnPatch failed: ${err instanceof Error ? err.message : String(err)}`); }
            } catch (err) { artifactErrors.push(`prepareTurnDiff failed: ${err instanceof Error ? err.message : String(err)}`); }
          }
        }
        const snapshotErrors = [active.before?.error, ...turnChangeErrors].filter(Boolean);
        if (snapshotErrors.length) gitEvidence.error = [gitEvidence.error, ...snapshotErrors].filter(Boolean).join("; ");
        const diffStat = gitEvidence.diff_stat ?? "";
        if (diffStat.length > MAX_BRIEF_DIFF_STAT_CHARS) {
          const notice = "...(truncated; inspect diff for full details)";
          const head = safeSliceHead(diffStat, MAX_BRIEF_DIFF_STAT_CHARS - notice.length - 1);
          const boundary = diffStat[head.length] === "\n" ? head.length : head.lastIndexOf("\n");
          const rows = safeSliceHead(head, boundary);
          gitEvidence.diff_stat = rows ? `${rows}\n${notice}` : notice;
        } else {
          gitEvidence.diff_stat = diffStat;
        }
      } catch (err) {
        gitEvidence = {
          is_git_repo: false,
          changed_files: [],
          diff_stat: "",
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const canAutoFallback =
        status === "failed" &&
        !this.closing &&
        !active.pendingTerminalStatus &&
        !retainLocks &&
        active.fallbackSpec !== undefined &&
        !active.meta.fallback_from;
      const requireStrictZeroChange = !active.meta.read_only || Boolean(active.fallbackSpec && !active.fallbackSpec.readOnly);
      if (canAutoFallback && isZeroChangeEvidence(gitEvidence, !requireStrictZeroChange, outsideRepo.length)) {
        const combined = [active.meta.error, ...(errors ?? []), fullMessage].filter(Boolean).join("\n");
        if (RATE_LIMIT_ERROR_RE.test(combined)) {
          handedOffToFallback = await this.tryHandOffToFallback(active);
          if (handedOffToFallback) return;
        }
      }

      if (active.pendingTerminalStatus) {
        status = active.pendingTerminalStatus;
        active.meta.status = status;
        const pendingErr = active.pendingTerminalError;
        if (pendingErr && !(active.meta.error && active.meta.error.includes(pendingErr))) {
          active.meta.error = boundError([active.meta.error, pendingErr].filter(Boolean).join("; "));
        }
      }
      active.finalizing = false;
      active.settled = true;

      if (retainLocks || active.knownGroupMembers?.length || pgid) {
        const rawLiveMap = new Map<number, WorkerProcessRef>();
        for (const member of active.knownGroupMembers ?? []) {
          if (isProcessAlive(member.pid, member.identity)) rawLiveMap.set(member.pid, member);
        }
        if (pgid && !rawLiveMap.has(pgid) && isProcessAlive(pgid, active.meta.pid_identity)) {
          rawLiveMap.set(pgid, { pid: pgid, identity: active.meta.pid_identity ?? readProcessIdentity(pgid) });
        }
        const workerStillAlive = this.workerAlive(active.meta);
        const canExemptDaemons =
          status === "completed" &&
          !exitResult.error &&
          exitResult.exitCode === 0 &&
          !snap.turnFailed &&
          !workerStillAlive;
        const rawLive = [...rawLiveMap.values()];
        const effectiveSurvivors = canExemptDaemons
          ? rawLive.filter((member) => !isBenignDetachedToolchainDaemon(member.pid, member.identity, pgid))
          : rawLive;
        if (effectiveSurvivors.length === 0 && !workerStillAlive) {
          retainLocks = false;
          survivors = [];
        } else {
          retainLocks = true;
          survivors = effectiveSurvivors;
          active.meta.warnings = mergeWarnings(active.meta.warnings, ["live_descendants_retained_lock"]);
          if (status === "cancelled" || status === "timed_out") {
            const lockNotice = "Worker process group still has live descendants after cancellation; workspace lock retained.";
            if (!(active.meta.error && active.meta.error.includes(lockNotice))) {
              active.meta.error = boundError([active.meta.error, lockNotice].filter(Boolean).join("; "));
            }
          }
          for (const lock of active.locks) pendingLockPersistence.add(lock);
          this.persistRetainedWorkers(pendingLockPersistence, survivors);
        }
      }

      if (afterForBinding && active.persistBinding && active.meta.session_id) {
        try { this.persistBindingRecord(active, afterForBinding.error ? undefined : fingerprintSnapshot(afterForBinding)); }
        catch (err) { artifactErrors.push(`persistBinding failed: ${err instanceof Error ? err.message : String(err)}`); }
      }

      let resumeHint: string | undefined;
      if (
        status === "failed" &&
        active.resumedSession &&
        !snap.lastAgentMessage
      ) {
        resumeHint = active.meta.review_session_mode === "isolated"
          ? "Reviewer resume failed. Inspect stderr or retry with session_mode=fresh."
          : "Resuming the bound session failed before producing a reply. " +
            "Inspect stderr with worker_inspect(job_id, section='stderr'), or pass new_session=true / call worker_session(action='reset') to start a fresh paired session.";
      }

      if (gitEvidence.unexpected_changed_files?.length) {
        const patchPath = this.store.artifactPath(active.meta.job_id, "turn.patch");
        const ignored = new Set(gitEvidence.edited_ignored_files ?? []);
        const outside = new Set(outsideRepo);
        const paths = gitEvidence.unexpected_changed_files.filter((file) => !ignored.has(file) && !outside.has(file) &&
          !path.isAbsolute(file) && file !== ".." && !file.startsWith("../")).map(shellQuote).join(" ");
        const patchHint = active.meta.has_turn_diff ? `Inspect the saved turn patch at ${patchPath}; ` : "";
        const diffHint = paths ? `compare with git diff ${active.meta.turn_baseline_ref ?? "HEAD"} -- ${paths} before choosing any rollback.` : "";
        const ignoredHint = gitEvidence.unexpected_changed_files.filter((file) => ignored.has(file));
        const outsideHint = gitEvidence.unexpected_changed_files.filter((file) => outside.has(file));
        resumeHint = [resumeHint, `Changes outside allowed_paths: ${gitEvidence.unexpected_changed_files.join(", ")}. ` +
          patchHint + diffHint,
          ignoredHint.length ? `Ignored edits (not included in the saved patch): ${ignoredHint.join(", ")}.` : undefined,
          outsideHint.length ? `Paths outside the repository (not included in the saved patch): ${outsideHint.join(", ")}.` : undefined,
        ].filter(Boolean).join("\n");
      }
      const boundedMsg = truncateHeadAtBoundary(fullMessage, this.config.maxBriefChars ?? DEFAULT_MAX_BRIEF_CHARS);
      const lastMessageFile = boundedMsg.truncated && lastMessageSaved
        ? this.store.artifactPath(active.meta.job_id, "last-message.md")
        : undefined;
      if (lastMessageFile) {
        resumeHint = [
          resumeHint,
          truncatedMessageHint(lastMessageFile, boundedMsg.content.length, fullMessage.length, messageOffset(fullMessage, boundedMsg.content)),
        ].filter(Boolean).join("\n");
      }
      if (snap.oversizedAgentMessageTruncated) {
        resumeHint = [resumeHint, "An oversized final reply JSONL line was truncated during capture."].filter(Boolean).join("\n");
      }
      const unverifiedVerify = active.meta.kind === "send" && status === "completed"
        ? describeUnverifiedCommands(active) : undefined;
      if (unverifiedVerify) resumeHint = [resumeHint, unverifiedVerify].filter(Boolean).join("\n");
      const interrupted = status === "cancelled" || status === "timed_out" || exitResult.signal !== null || exitResult.exitCode === null;
      const warnings = mergeWarnings(active.meta.warnings, active.parser.getWarnings(interrupted),
        exitResult.pipeDrainTimedOut ? ["stdout_drain_timed_out"] : undefined,
        snap.oversizedAgentMessageTruncated ? ["oversized_jsonl_line_truncated"] : undefined,
        unverifiedVerify ? [VERIFY_COMMANDS_UNVERIFIED_WARNING] : undefined);
      if (warnings) active.meta.warnings = warnings;
      if (warnings?.includes(ISOLATED_BWRAP_WARNING)) {
        resumeHint = [resumeHint, ISOLATED_BWRAP_HINT].filter(Boolean).join("\n");
      }
      if (warnings?.includes("oversized_wave_scope")) {
        resumeHint = [
          resumeHint,
          "Wave scope exceeded 8 source files; prefer splitting future waves into 2-6 files.",
        ].filter(Boolean).join("\n");
      }
      if (
        active.meta.kind === "send" &&
        !active.meta.read_only &&
        !active.meta.isolated &&
        status === "completed" &&
        active.meta.conversation_id
      ) {
        const baseForChanged = active.before?.root ?? active.meta.cwd;
        const changedSourceFiles = [
          ...new Set(
            (gitEvidence.turn_changed_files ?? [...snap.filesTouched])
              .map((file) => canonicalizeGuardPath(file, baseForChanged))
              .filter((file) => !isExemptSourcePath(file)),
          ),
        ];
        if (changedSourceFiles.length > 0) {
          this.guardStore.recordSendCompleted(active.meta.conversation_id, {
            sendJobId: active.meta.job_id,
            cwd: active.meta.cwd,
            repoRoot: active.before?.root,
            changedSourceFiles,
          });
          const latestCodeReview = this.store.queryRuns({ conversationId: active.meta.conversation_id, limit: 50 })
            .find((job) => job.kind === "review" && job.review_target !== "plan" && job.status === "completed");
          const priorRes = latestCodeReview?.review_result ?? (latestCodeReview ? this.store.getSummary(latestCodeReview.job_id)?.review_result : undefined);
          const previousReviewArg =
            latestCodeReview && priorRes && !priorRes.parse_error && priorRes.verdict === "REQUEST_CHANGES"
              ? `, previous_review_job=${JSON.stringify(latestCodeReview.job_id)}`
              : "";
          resumeHint = [
            resumeHint,
            `[Review gate] Source files modified (${changedSourceFiles.length}); call worker_review(target="code", cwd=${JSON.stringify(active.meta.cwd)}, paths=${JSON.stringify(changedSourceFiles.slice(0, 20))}${previousReviewArg}) before concluding.`,
          ].filter(Boolean).join("\n");
        }
      }
      if (
        active.meta.kind === "review" &&
        active.meta.review_target !== "plan" &&
        status === "completed" &&
        active.meta.conversation_id &&
        active.meta.review_result &&
        !active.meta.review_result.parse_error &&
        active.meta.review_result.verdict !== "INCOMPLETE"
      ) {
        const reviewResult = active.meta.review_result;
        const blockingCount = reviewResult.blocking_count ?? 0;
        if (reviewResult.verdict === "REQUEST_CHANGES" && blockingCount > 0) {
          this.guardStore.recordReviewChangesRequested(active.meta.conversation_id, {
            reviewJobId: active.meta.job_id,
            cwd: active.meta.cwd,
            repoRoot: active.before?.root,
            blockingCount,
          });
          resumeHint = [
            resumeHint,
            `[Review rework] Blocking findings (${blockingCount}) detected in review ${active.meta.job_id}; delegate the fix (including regression tests) via worker_send to reuse the warm worker session instead of local edits, then re-verify with previous_review_job=${JSON.stringify(active.meta.job_id)}.`,
          ].filter(Boolean).join("\n");
        } else if (
          reviewResult.verdict === "APPROVE" ||
          (reviewResult.verdict === "REQUEST_CHANGES" && blockingCount === 0)
        ) {
          this.guardStore.clearReviewRework(active.meta.conversation_id, {
            cwd: active.meta.cwd,
            repoRoot: active.before?.root,
          });
        }
        const coversAll = !active.meta.review_paths?.length;
        const gateRes = this.guardStore.clearCodeReviewGate(active.meta.conversation_id, {
          cwd: active.meta.cwd,
          repoRoot: active.before?.root,
          reviewedPaths: active.meta.review_paths,
          scopeFiles: active.meta.review_scope?.scope_files,
          coversAll,
        });
        if (!gateRes.cleared && gateRes.remaining.length > 0) {
          resumeHint = [
            resumeHint,
            `[Review gate] Unreviewed files remain: ${gateRes.remaining.slice(0, 10).join(", ")}.`,
          ].filter(Boolean).join("\n");
        }
      }
      const takeover = active.meta.session_id
        ? this.resolveTakeoverCommand(active.meta.worker, active.meta.session_id, active.meta.cwd)
        : undefined;

      brief = {
        job_id: active.meta.job_id,
        ...activityFields(active.meta),
        worker: active.meta.worker,
        kind: active.meta.kind,
        status: active.meta.status,
        cwd: active.meta.cwd,
        conversation_id: active.meta.conversation_id,
        session_id: active.meta.session_id,
        parent_job_id: active.meta.parent_job_id,
        turn_number: active.meta.turn_number,
        resumed_session: active.resumedSession,
        duration_ms: durationMs,
        exit_code: active.meta.exit_code,
        usage: active.meta.usage,
        turn_usage: active.meta.turn_usage,
        session_usage: active.meta.session_usage,
        ...usageDiagnostics(active.meta),
        ...(active.meta.reasoning_truncated ? { reasoning_truncated: true } : {}),
        git_evidence: gitEvidence,
        commands_run: snap.commandsRun.slice(-8).map((c) => clipLabel(c, 120)),
        last_message: boundedMsg.content || undefined,
        last_message_truncated: boundedMsg.truncated || snap.oversizedAgentMessageTruncated || undefined,
        last_message_file: lastMessageFile,
        logs_truncated: active.meta.logs_truncated || undefined,
        warnings,
        errors,
        error: active.meta.error,
        takeover_command: takeover || undefined,
        watch_command: `commandcodex watch ${active.meta.job_id}`,
        artifacts_dir: this.store.runDir(active.meta.job_id),
        hint: withFallbackHint(resumeHint, active.meta),
      };

      const hygieneMetrics = this.computeTaskHygieneMetrics(
        active.meta,
        active.meta.conversation_id ? this.bindingStore.get(active.meta.conversation_id) : undefined,
      );
      brief = this.withContextHygiene(brief, active.meta, hygieneMetrics);
      if (artifactErrors.length) brief.error = boundError([active.meta.error, ...artifactErrors].filter(Boolean).join("; "));
      try {
        this.store.writeSummary(active.meta.job_id, brief);
      } catch (err) {
        artifactErrors.push(
          `writeSummary failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      try {
        this.updateLatestJob(active, hygieneMetrics);
        latestJobUpdated = true;
      } catch (err) {
        console.error("[commandcodex] latest job persistence failed:", err);
      }
      try {
        this.store.writeMeta(active.meta);
      } catch (err) {
        artifactErrors.push(
          `writeMeta failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (artifactErrors.length > 0) {
        const joined = artifactErrors.join("; ");
        console.error(
          `[commandcodex] artifact persistence warning for ${active.meta.job_id}: ${joined}`,
        );
        brief.error = boundError([active.meta.error, joined].filter(Boolean).join("; "));
        try { this.store.writeSummary(active.meta.job_id, brief); } catch { /* Already recorded in brief.error. */ }
      }
      this.waitBridge.writeTerminal(brief);
      bridgeTerminalWritten = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[commandcodex] finalizeJob error for ${active.meta.job_id}: ${message}`,
      );
      if (active.meta.status === "running") {
        active.meta.status = active.pendingTerminalStatus ?? "failed";
      }
      active.meta.error = boundError([active.meta.error, message].filter(Boolean).join("; "));
      active.meta.duration_ms = durationMs;
      brief = this.briefFromStoredMeta(active.meta, true);
      try { this.store.writeSummary(active.meta.job_id, brief); } catch {}
    } finally {
      if (handedOffToFallback) return;
      if (retainLocks && active.locks.length && pendingLockPersistence.size === 0) {
        for (const lock of active.locks) pendingLockPersistence.add(lock);
        this.persistRetainedWorkers(pendingLockPersistence, survivors);
      }
      active.finalizing = false;
      active.settled = true;
      clearInterval(active.progressTimer);
      active.progressListeners.clear();
      if (!latestJobUpdated) {
        try { this.updateLatestJob(active); }
        catch (err) { console.error("[commandcodex] latest job persistence failed:", err); }
      }
      const terminal = this.withContextHygiene(brief ?? this.briefFromStoredMeta(active.meta), active.meta);
      if (!bridgeTerminalWritten) {
        try { this.store.writeMeta(active.meta); } catch {}
        this.waitBridge.writeTerminal(terminal);
      }
      const pendingCleanup = this.pendingGroupCleanup.get(active.meta.job_id);
      if (pendingCleanup) {
        clearTimeout(pendingCleanup.timer);
        this.pendingGroupCleanup.delete(active.meta.job_id);
      }
      const lockPgid = active.meta.pgid ?? active.meta.pid;
      if (retainLocks && active.locks.length) {
        this.scheduleRetainedLockCleanup(lockPgid, active.meta.pid_identity, active.locks, survivors, pendingLockPersistence);
      } else {
        for (const lock of active.locks) {
          try { lock.release(); } catch (err) { console.error("[commandcodex] lock cleanup failed:", err); }
        }
      }
      active.handle.disconnect?.();
      const workspace = this.workspaceKey(active.meta);
      if (this.activeByCwd.get(workspace) === active.meta.job_id) {
        this.activeByCwd.delete(workspace);
      }
      if (
        active.meta.conversation_id &&
        this.activeByConversation.get(active.meta.conversation_id) ===
          active.meta.job_id
      ) {
        this.activeByConversation.delete(active.meta.conversation_id);
      }
      this.activeJobs.delete(active.meta.job_id);
      active.resolveCompletion(terminal);
    }
  }

  private async tryHandOffToFallback(active: ActiveJob): Promise<boolean> {
    const fb = active.fallbackSpec;
    if (!fb) return false;
    active.fallbackSpec = undefined;

    const prevWorker = active.meta.worker;
    const prevModel = active.meta.model;
    const prevTurnNumber = active.meta.turn_number;
    const prevResumedSession = active.resumedSession;
    const prevParentJobId = active.meta.parent_job_id;
    const prevSessionId = active.meta.session_id;
    const prevPermissionMode = active.meta.permission_mode;
    const prevError = active.meta.error;
    const prevMeta: JobMeta = {
      ...active.meta,
      ...(active.meta.warnings ? { warnings: [...active.meta.warnings] } : {}),
    };
    const prevDriver = active.driver;
    const prevStartedAtMs = active.startedAtMs;
    const prevParser = active.parser;
    const prevNetworkAccess = active.networkAccess;
    const prevExistingCreatedAt = active.existingCreatedAt;
    const prevSessionUsageBaseline = active.sessionUsageBaseline;
    const prevLastRecordedSessionUsage = active.lastRecordedSessionUsage;
    const prevLastRecordedUsageJobId = active.lastRecordedUsageJobId;
    const prevUsageUnavailableReason = active.usageUnavailableReason;
    const prevReviewSessionMode = active.meta.review_session_mode;

    if (active.meta.conversation_id) {
      try {
        this.guardStore.recordRateLimitCooldown(active.meta.conversation_id, {
          worker: prevWorker,
          model: prevModel,
          reason: prevError,
        });
      } catch {
        // Best-effort cooldown persistence.
      }
    }

    let newTimeoutTimer: NodeJS.Timeout | undefined;
    try {
      const fbDriver = this.registry.get(fb.worker);
      if (active.meta.isolated && (!fb.readOnly || !fbDriver.capabilities?.readOnly)) {
        throw new Error("isolated send fallback requires read-only permission_mode and a read-only capable worker");
      }
      if (fb.readOnly && fbDriver.capabilities && !fbDriver.capabilities.readOnly) {
        throw new Error(`Fallback worker "${fbDriver.name}" does not support read-only mode`);
      }
      if (fb.images?.length && fbDriver.capabilities && !fbDriver.capabilities.images) {
        throw new Error(`Fallback worker "${fbDriver.name}" does not support image attachments`);
      }

      const defaultCapability = fbDriver.name === "codex" || !fbDriver.capabilities;
      const supportsModel = fbDriver.capabilities?.model ?? defaultCapability;
      const supportsEffort = fbDriver.capabilities?.reasoningEffort ?? defaultCapability;

      active.handle.disconnect?.();
      active.handle = { pid: undefined, cancel: () => {} };

      const now = new Date().toISOString();
      const forceFresh = Boolean(fb.forceFreshSession || (fbDriver.name === prevWorker && prevTurnNumber === 1 && !prevResumedSession));
      let nextExistingBinding: SessionBinding | undefined;
      let nextPreviousReview: JobMeta | undefined;
      let nextTurnNumber = 1;
      const convId = active.meta.conversation_id;

      if (!forceFresh && !active.meta.isolated && fbDriver.capabilities?.resume !== false && convId) {
        const binding = this.bindingStore.get(convId);
        if (active.meta.review_session_mode === "isolated") {
          const prior = binding
            ? binding.latest_review_job_id && this.store.getMeta(binding.latest_review_job_id)
            : this.store.queryRuns({ conversationId: convId, worker: fbDriver.name, limit: Infinity })
                .find((job) => job.review_session_mode === "isolated" && job.status === "completed");
          if (prior && prior.session_id && this.isOwnedOrAdoptedHistory(prior, convId, binding) &&
              prior.kind === "review" && prior.review_session_mode === "isolated" && prior.status === "completed" &&
              prior.worker === fbDriver.name && prior.cwd === active.meta.cwd &&
              (!binding || (binding.review_worker === prior.worker && binding.review_session_id === prior.session_id &&
                (binding.worker !== prior.worker || binding.session_id !== prior.session_id)))) {
            nextPreviousReview = prior;
            nextTurnNumber = prior.turn_number + 1;
          }
        } else if (active.meta.kind === "review" && active.meta.review_session_mode === "paired" &&
            binding && binding.worker !== fbDriver.name && binding.review_worker === fbDriver.name && binding.review_session_id) {
          const prior = binding.latest_review_job_id ? this.store.getMeta(binding.latest_review_job_id) : undefined;
          if (prior && prior.session_id === binding.review_session_id && prior.worker === fbDriver.name &&
              this.isOwnedOrAdoptedHistory(prior, convId, binding) && prior.kind === "review" && prior.status === "completed" &&
              !(fbDriver.name === "codex" && prior.cwd !== active.meta.cwd)) {
            nextPreviousReview = prior;
            nextTurnNumber = prior.turn_number + 1;
          }
        } else if (fb.useExistingBinding && binding?.worker === fbDriver.name &&
            !(fbDriver.name === "codex" && binding.cwd !== active.meta.cwd)) {
          if (prevResumedSession && prevWorker === fbDriver.name && prevSessionId === binding.session_id) {
            nextExistingBinding = binding;
            nextTurnNumber = prevTurnNumber;
          } else {
            const legacyHighWater = binding.turn_high_water === undefined
              ? this.store.queryRuns({ conversationId: convId, sessionId: binding.session_id, worker: fbDriver.name, limit: Infinity })
                .reduce((max, turn) => Math.max(max, turn.turn_number), binding.turn_count)
              : 0;
            this.bindingStore.update(convId, (current) => {
              if (current.worker !== fbDriver.name || current.session_id !== binding.session_id) return current;
              nextExistingBinding = current;
              nextTurnNumber = Math.max(current.turn_count, current.turn_high_water ?? 0, legacyHighWater) + 1;
              return { ...current, turn_high_water: nextTurnNumber, active_job_id: active.meta.job_id };
            });
          }
        }
      }

      const nextResume = Boolean(nextExistingBinding || nextPreviousReview);
      const nextSessionId = nextPreviousReview?.session_id ?? nextExistingBinding?.session_id;
      const rawParentJobId = nextPreviousReview?.job_id ?? (nextExistingBinding?.latest_job_id || nextExistingBinding?.last_job_id);
      const nextParentJobId = rawParentJobId === active.meta.job_id ? prevParentJobId : rawParentJobId;
      const nextSessionUsageBaseline = nextPreviousReview
        ? nextPreviousReview.session_usage
        : nextResume && nextExistingBinding?.last_session_usage &&
            nextExistingBinding.session_id === nextSessionId &&
            (
              nextExistingBinding.last_session_usage_job_id ===
                (nextExistingBinding.last_session_turn_job_id ?? nextExistingBinding.latest_job_id ?? nextExistingBinding.last_job_id) ||
              (nextExistingBinding.last_session_turn_job_id === active.meta.job_id &&
                nextExistingBinding.last_session_usage_job_id === prevParentJobId)
            )
          ? nextExistingBinding.last_session_usage
          : undefined;

      active.driver = fbDriver;
      active.meta.status = "running";
      delete active.meta.pid;
      delete active.meta.pid_identity;
      delete active.meta.pgid;
      delete active.meta.error;
      delete active.meta.last_error;
      delete active.meta.exit_code;
      delete active.meta.signal;
      delete active.meta.finished_at;
      delete active.meta.duration_ms;
      delete active.meta.review_result;
      delete active.meta.has_reasoning;
      delete active.meta.reasoning_truncated;
      delete active.meta.has_turn_diff;
      delete active.meta.verify_step;
      delete active.meta.reconnect_count;
      delete active.meta.usage;
      delete active.meta.turn_usage;
      delete active.meta.session_usage;
      delete active.meta.turn_usage_unavailable_reason;
      delete active.meta.usage_delta_since_last_recorded;
      delete active.meta.usage_delta_since_job_id;
      delete active.meta.worker_context_tokens;
      active.meta.session_id = nextSessionId;
      active.meta.parent_job_id = nextParentJobId;
      active.meta.turn_number = nextTurnNumber;
      active.meta.resumed_session = nextResume;
      if (active.meta.kind === "review" && fbDriver.name === prevWorker && forceFresh) {
        active.meta.review_session_mode = "fresh";
      }
      active.meta.fallback_from = {
        worker: prevWorker,
        ...(prevModel ? { model: prevModel } : {}),
        job_id: active.meta.job_id,
      };
      active.meta.worker = fbDriver.name;
      active.meta.model = !supportsModel
        ? undefined
        : fbDriver.name === "codex"
          ? resolveEffectiveCodexModel(fb.model, fb.extraArgs)
          : fb.model;
      active.meta.reasoning_effort = supportsEffort ? fb.reasoningEffort : undefined;
      active.meta.permission_mode = fb.permissionMode;
      active.meta.read_only = fb.readOnly;
      active.meta.warnings = mergeWarnings(active.meta.warnings, ["role_fallback_activated"]);
      active.meta.phase = "preparing";
      active.meta.current_activity = "falling back after primary rate limit";
      active.meta.updated_at = now;
      active.meta.last_activity_at = now;

      active.knownGroupMembers = undefined;
      active.lastDescendantSnapshotMs = undefined;
      active.lastReconnectError = undefined;
      active.stderrBuffer = "";
      active.sessionUsageBaseline = nextSessionUsageBaseline;
      active.lastRecordedSessionUsage = nextPreviousReview ? nextPreviousReview.session_usage : nextExistingBinding?.last_session_usage;
      active.lastRecordedUsageJobId = nextPreviousReview ? nextPreviousReview.job_id : nextExistingBinding?.last_session_usage_job_id;
      active.usageUnavailableReason = nextResume && !nextSessionUsageBaseline
        ? (nextPreviousReview ? "previous_turn_missing_usage"
          : nextExistingBinding?.last_session_usage || nextExistingBinding?.last_session_turn_job_id
            ? "previous_turn_missing_usage" : "no_usage_baseline")
        : undefined;
      active.resumedSession = nextResume;
      active.networkAccess = fb.networkAccess;
      active.existingCreatedAt = nextResume ? nextExistingBinding?.created_at : undefined;
      active.parser = new JsonlStreamParser();
      active.finalizing = false;
      active.settled = false;
      active.launched = false;
      active.activeCommands.clear();
      active.verifyOutcomes.clear();
      active.filesTouchedCount = 0;
      active.commandRepeatCount = 0;
      active.commandRepeatSince = undefined;
      active.lastCommandKey = undefined;
      active.startedAtMs = Date.now();

      let prompt = fs.readFileSync(this.store.artifactPath(active.meta.job_id, "prompt.md"), "utf8");
      const origPrompt = prompt;
      if (active.meta.kind === "review" && fbDriver.name === "agy" && !prompt.includes(AGY_HEADLESS_REVIEW_CONSTRAINT)) {
        prompt = `${AGY_HEADLESS_REVIEW_CONSTRAINT}\n\n${prompt}`;
      } else if (active.meta.kind === "send") {
        let body = prompt;
        let syncPrefix = "";
        if (body.startsWith("[Workspace sync note:")) {
          const idx = body.indexOf("\n\n");
          if (idx >= 0) {
            syncPrefix = body.slice(0, idx + 2);
            body = body.slice(idx + 2);
          }
        }
        let scopePrefix = "";
        if (body.startsWith("[Scope guardrail:")) {
          const idx = body.indexOf("\n\n");
          if (idx >= 0) {
            scopePrefix = body.slice(0, idx + 2);
            body = body.slice(idx + 2);
          }
        }
        const charter = this.config.executorCharter;
        if (charter && body.startsWith(`${charter}\n\n`)) {
          body = body.slice(charter.length + 2);
        }
        if (/^\[Sandbox environment(?: updated)?: [^\n]*\]\n\n/.test(body)) {
          body = body.replace(/^\[Sandbox environment(?: updated)?: [^\n]*\]\n\n/, "");
        }
        if (charter) {
          const nextIsFirstSend = !nextResume || nextExistingBinding?.turn_count === 0;
          const sandboxChanged = Boolean(
            nextResume && nextExistingBinding && (
              (nextExistingBinding.last_permission_mode !== undefined && nextExistingBinding.last_permission_mode !== fb.permissionMode) ||
              (fb.permissionMode === "workspace-write" && nextExistingBinding.last_network_access !== fb.networkAccess)
            ),
          );
          if (nextIsFirstSend || sandboxChanged || prevPermissionMode !== fb.permissionMode) {
            const sandboxNote = buildSandboxBoundaryNote(fb.permissionMode, fb.networkAccess, active.meta.cwd, sandboxChanged);
            if (sandboxNote) body = `${sandboxNote}\n\n${body}`;
          }
          if (nextIsFirstSend) {
            body = `${charter}\n\n${body}`;
          }
        }
        prompt = `${syncPrefix}${scopePrefix}${body}`;
      }
      if (prompt !== origPrompt) {
        fs.writeFileSync(this.store.artifactPath(active.meta.job_id, "prompt.md"), prompt, "utf8");
      }

      if (this.closing || active.pendingTerminalStatus) {
        throw new Error(active.pendingTerminalError ?? "Server shutting down");
      }

      const timeoutSec = active.meta.timeout_seconds ?? 0;
      if (timeoutSec > 0) {
        const jobId = active.meta.job_id;
        active.deadlineAt = Date.now() + timeoutSec * 1000;
        newTimeoutTimer = setTimeout(() => {
          const job = this.activeJobs.get(jobId);
          if (!job || job.settled || job.pendingTerminalStatus) return;
          this.requestTermination(job, "timed_out", `Timed out after ${timeoutSec}s`);
        }, timeoutSec * 1000);
        newTimeoutTimer.unref();
        active.timeoutTimer = newTimeoutTimer;
      } else {
        active.deadlineAt = undefined;
        active.timeoutTimer = undefined;
      }

      this.store.writeMeta(active.meta);
      fs.rmSync(this.store.artifactPath(active.meta.job_id, "last-message.md"), { force: true });
      this.store.appendEventLine(
        active.meta.job_id,
        JSON.stringify({
          type: "commandcodex.fallback_boundary",
          worker: fbDriver.name,
          ...(fb.model ? { model: fb.model } : {}),
        }),
      );
      this.writeActiveRunning(active);
      this.notifyProgress(active);

      await this.startDriverForActive(active, {
        jobId: active.meta.job_id,
        kind: active.meta.kind,
        resume: nextResume,
        cwd: active.meta.cwd,
        prompt,
        sessionId: nextSessionId,
        model: fb.model,
        reasoningEffort: fb.reasoningEffort,
        permissionMode: fb.permissionMode,
        networkAccess: fb.networkAccess,
        images: fb.images,
        extraArgs: fb.extraArgs,
      });
      return true;
    } catch (err) {
      if (newTimeoutTimer) clearTimeout(newTimeoutTimer);
      active.timeoutTimer = undefined;
      const fbMsg = `Fallback launch failed (${fb.worker}): ${err instanceof Error ? err.message : String(err)}`;
      active.driver = prevDriver;
      active.meta = {
        ...prevMeta,
        status: "failed",
        review_session_mode: prevReviewSessionMode,
        error: boundError([prevError, fbMsg].filter(Boolean).join("; ")),
      };
      active.startedAtMs = prevStartedAtMs;
      active.parser = prevParser;
      active.networkAccess = prevNetworkAccess;
      active.existingCreatedAt = prevExistingCreatedAt;
      active.sessionUsageBaseline = prevSessionUsageBaseline;
      active.lastRecordedSessionUsage = prevLastRecordedSessionUsage;
      active.lastRecordedUsageJobId = prevLastRecordedUsageJobId;
      active.usageUnavailableReason = prevUsageUnavailableReason;
      active.resumedSession = prevResumedSession;
      active.finalizing = false;
      active.settled = true;
      return false;
    }
  }

  private resolveTakeoverCommand(worker: string, sessionId: string, cwd?: string): string | undefined {
    try {
      const command = this.registry.get(worker).takeoverCommand(sessionId, cwd);
      return command || undefined;
    } catch {
      return undefined;
    }
  }

  private buildRunningBrief(active: ActiveJob): JobBrief {
    const snap = active.parser.getActivity();
    const sessionId = active.meta.session_id ?? snap.sessionId;
    const takeover = sessionId ? this.resolveTakeoverCommand(active.meta.worker, sessionId, active.meta.cwd) : undefined;
    const warnings = mergeWarnings(active.meta.warnings, active.parser.getWarnings());
    const awaitCommand = this.waitBridge.awaitCommand(active.meta.job_id);
    const hint = withFallbackHint([
      awaitCommand ? RUNNING_HINT : WAIT_HINT,
      warnings?.includes(ISOLATED_BWRAP_WARNING) ? ISOLATED_BWRAP_HINT : undefined,
    ].filter(Boolean).join("\n"), active.meta);
    return {
      job_id: active.meta.job_id,
      ...activityFields(active.meta),
      worker: active.meta.worker,
      kind: active.meta.kind,
      status: "running",
      cwd: active.meta.cwd,
      conversation_id: active.meta.conversation_id,
      session_id: sessionId,
      parent_job_id: active.meta.parent_job_id,
      turn_number: active.meta.turn_number,
      resumed_session: active.resumedSession,
      duration_ms: Date.now() - active.startedAtMs,
      usage: active.meta.usage ?? snap.usage,
      turn_usage: active.meta.turn_usage,
      session_usage: active.meta.session_usage,
      ...usageDiagnostics(active.meta),
      ...(active.meta.reasoning_truncated || snap.reasoningTruncated ? { reasoning_truncated: true } : {}),
      logs_truncated: active.meta.logs_truncated || undefined,
      warnings,
      commands_run: snap.commandsRun.map((c) => clipLabel(c, 100)),
      recent_activity: snap.recentActivity.map((a) => clipLabel(a, 120)),
      errors: snap.errors.length > 0 ? snap.errors : undefined,
      takeover_command: takeover || undefined,
      watch_command: `commandcodex watch ${active.meta.job_id}`,
      ...(awaitCommand && { await_command: awaitCommand }),
      artifacts_dir: this.store.runDir(active.meta.job_id),
      hint,
    };
  }

  private readStderrTail(jobId: string, limit: number): string[] | undefined {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.store.artifactPath(jobId, "stderr.log"), "r");
      const size = fs.fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, 16_384));
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      const content = buffer.toString("utf8", 0, bytes).slice(-4000);
      const lines = content.split(/\r\n?|\n/).map((line) => line.trim()).filter(Boolean);
      return lines.length ? lines.slice(-limit) : undefined;
    } catch { return undefined; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  private readExistingLastMessage(jobId: string) {
    try {
      const raw = fs.readFileSync(this.store.artifactPath(jobId, "last-message.md"), "utf8");
      const leftTrimmed = raw.trimStart();
      const content = leftTrimmed.trimEnd();
      if (content) return { content, totalChars: raw.length, leadingChars: raw.length - leftTrimmed.length };
    } catch {}
  }

  private recoverLogDiagnostics(
    jobId: string, includeFullDiagnostics: boolean, includeReconnectError: boolean, includeInterruptedBwrap = false, hasFallback = false,
  ): {
    commandsRun: string[];
    recentActivity?: string[];
    stderrTail?: string[];
    warnings?: string[];
    errors?: string[];
    lastMessage?: string;
    sessionId?: string;
  } {
    let commandsRun: string[] = [];
    let recentActivity: string[] | undefined;
    let warnings: string[] | undefined;
    let errors: string[] | undefined;
    let lastMessage: string | undefined;
    let sessionId: string | undefined;
    try {
      const eventsPath = this.store.artifactPath(jobId, "events.jsonl");
      if (fs.existsSync(eventsPath)) {
        const events = this.store.readArtifact(jobId, "events", { maxChars: (includeFullDiagnostics ? 4 * 1024 : 512) * 1024 });
        if (events.content.trim()) {
          const lines = events.content.split(/\r?\n/);
          let boundaryIdx = -1;
          for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i];
            if (!line.includes("commandcodex.fallback_boundary")) continue;
            try {
              const obj = JSON.parse(line) as { type?: unknown };
              if (obj?.type === "commandcodex.fallback_boundary") {
                boundaryIdx = i;
                break;
              }
            } catch { /* Ignore non-JSON or truncated line. */ }
          }
          const scopedContent = boundaryIdx >= 0
            ? lines.slice(boundaryIdx + 1).join("\n")
            : hasFallback ? "" : events.content;
          if (scopedContent.trim()) {
            const parser = new JsonlStreamParser();
            parser.push(scopedContent);
            parser.flush();
            const snap = parser.getSnapshot();
            const cmdLimit = includeFullDiagnostics ? 8 : 3;
            const cmdChars = includeFullDiagnostics ? 120 : 100;
            commandsRun = snap.commandsRun.slice(-cmdLimit).map((c) => clipLabel(c, cmdChars));
            const actLimit = includeFullDiagnostics ? 15 : 3;
            const uniqueActivity = [...new Set(snap.recentActivity)].slice(-actLimit).map((a) => clipLabel(a, 140));
            if (uniqueActivity.length) recentActivity = uniqueActivity;
            warnings = parser.getWarnings(includeInterruptedBwrap);
            if (snap.errors.length) errors = snap.errors;
            else if (includeReconnectError && snap.lastReconnectError) errors = [snap.lastReconnectError];
            lastMessage = snap.lastAgentMessage;
            sessionId = snap.sessionId;
          }
        }
      }
    } catch { /* Best-effort recovery from persisted event logs. */ }

    const stderrTail = includeFullDiagnostics ? this.readStderrTail(jobId, 15)?.map((line) => clipLabel(line, 200)) : undefined;
    return { commandsRun, recentActivity, stderrTail, warnings, errors, lastMessage, sessionId };
  }

  private briefFromStoredMeta(meta: JobMeta, includeFullDiagnostics = false,
    recovered = (meta.status === "running" || includeFullDiagnostics)
      ? this.recoverLogDiagnostics(meta.job_id, includeFullDiagnostics, meta.status === "failed" || meta.status === "timed_out",
        meta.status === "cancelled" || meta.status === "timed_out" || Boolean(meta.signal), Boolean(meta.fallback_from))
      : { commandsRun: [] as string[], warnings: undefined },
    saved = this.readExistingLastMessage(meta.job_id),
  ): JobBrief {
    const sessionId = meta.session_id ?? recovered.sessionId;
    const fullMessage = saved?.content ?? (includeFullDiagnostics ? recovered.lastMessage : undefined);
    const boundedMsg = fullMessage ? truncateHeadAtBoundary(fullMessage, this.config.maxBriefChars ?? DEFAULT_MAX_BRIEF_CHARS) : undefined;
    const lastMessageFile = boundedMsg?.truncated && saved ? this.store.artifactPath(meta.job_id, "last-message.md") : undefined;
    const warnings = mergeWarnings(meta.warnings, recovered.warnings);
    const awaitCommand = meta.status === "running" ? this.waitBridge.awaitCommand(meta.job_id) : undefined;
    const hint = withFallbackHint([
      meta.status === "running" ? (awaitCommand ? RUNNING_HINT : WAIT_HINT) : undefined,
      warnings?.includes(ISOLATED_BWRAP_WARNING) ? ISOLATED_BWRAP_HINT : undefined,
      warnings?.includes(VERIFY_COMMANDS_UNVERIFIED_WARNING) ? VERIFY_COMMANDS_UNVERIFIED_HINT : undefined,
      lastMessageFile && saved && boundedMsg ? truncatedMessageHint(lastMessageFile, boundedMsg.content.length, saved.totalChars,
        saved.leadingChars + messageOffset(saved.content, boundedMsg.content)) : undefined,
    ].filter(Boolean).join("\n") || undefined, meta);
    return {
      job_id: meta.job_id,
      ...activityFields(meta),
      worker: meta.worker,
      kind: meta.kind,
      status: meta.status,
      cwd: meta.cwd,
      conversation_id: meta.conversation_id,
      session_id: sessionId,
      parent_job_id: meta.parent_job_id,
      turn_number: meta.turn_number,
      resumed_session: meta.resumed_session,
      duration_ms: meta.duration_ms ?? (meta.status === "running" ? Math.max(0, Date.now() - Date.parse(meta.created_at)) : 0),
      exit_code: meta.exit_code,
      usage: meta.usage,
      turn_usage: meta.turn_usage,
      session_usage: meta.session_usage,
      ...usageDiagnostics(meta),
      ...(meta.reasoning_truncated ? { reasoning_truncated: true } : {}),
      logs_truncated: meta.logs_truncated || undefined,
      warnings,
      commands_run: recovered.commandsRun,
      recent_activity: recovered.recentActivity,
      stderr_tail: recovered.stderrTail,
      last_message: boundedMsg?.content || undefined,
      last_message_truncated: boundedMsg?.truncated || undefined,
      last_message_file: lastMessageFile,
      errors: recovered.errors,
      error: boundError(meta.error),
      takeover_command: sessionId
        ? this.resolveTakeoverCommand(meta.worker, sessionId, meta.cwd)
        : undefined,
      watch_command: `commandcodex watch ${meta.job_id}`,
      ...(awaitCommand && { await_command: awaitCommand }),
      artifacts_dir: this.store.runDir(meta.job_id),
      hint,
    };
  }
}
