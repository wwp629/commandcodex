import fs from "node:fs";
import path from "node:path";
import { expandHome } from "../config.js";
import { splitScopedConversation, type GuardStore } from "../store/guard-store.js";
import type {
  ContextHygieneHint,
  GuardContextHygieneState,
  JobBrief,
  WorkerContextHygieneHint,
} from "../types.js";

export const DEFAULT_CONTEXT_WARN_TOKENS = 180_000;
export const DEFAULT_WORKER_CONTEXT_WARN_TOKENS = 220_000;
export const CONTEXT_WARN_COOLDOWN_DELTA = 60_000;
export const DEFAULT_REVIEW_WARN_TURNS = 8;
export const REVIEW_WARN_TURN_COOLDOWN_DELTA = 4;
export const DEFAULT_REVIEW_WARN_TURN_INPUT_TOKENS = 1_000_000;
export const REVIEW_WARN_TURN_INPUT_COOLDOWN_DELTA = 500_000;

const SAFE_HOST_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const INITIAL_TAIL_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 256 * 1024;
const MIN_WARN_TOKENS = 1_000;
const MAX_WARN_TOKENS = 10_000_000;
const MAX_WARN_TURNS = 10_000;
const MAX_EVALUATED_JOBS = 500;

function parseWarnTokens(raw: string | undefined, defaultTokens: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return defaultTokens;
  if (/^(?:0|off|false)$/i.test(trimmed)) return 0;
  if (!/^\d+$/.test(trimmed)) return defaultTokens;
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value)) return defaultTokens;
  if (value <= 0) return 0;
  return Math.min(MAX_WARN_TOKENS, Math.max(MIN_WARN_TOKENS, value));
}

/** Parse COMMANDCODEX_CONTEXT_WARN_TOKENS; 0/off/false disables warnings. */
export function parseContextWarnTokens(raw?: string): number {
  return parseWarnTokens(raw, DEFAULT_CONTEXT_WARN_TOKENS);
}

/** Parse COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS; 0/off/false disables warnings. */
export function parseWorkerContextWarnTokens(raw?: string): number {
  return parseWarnTokens(raw, DEFAULT_WORKER_CONTEXT_WARN_TOKENS);
}

/** Parse COMMANDCODEX_REVIEW_WARN_TURNS; 0/off/false disables warnings. */
export function parseReviewWarnTurns(raw?: string): number {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_REVIEW_WARN_TURNS;
  if (/^(?:0|off|false)$/i.test(trimmed)) return 0;
  if (!/^\d+$/.test(trimmed)) return DEFAULT_REVIEW_WARN_TURNS;
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value)) return DEFAULT_REVIEW_WARN_TURNS;
  if (value <= 0) return 0;
  return Math.min(MAX_WARN_TURNS, Math.max(1, value));
}

/** Parse COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS; 0/off/false disables warnings. */
export function parseReviewWarnTurnInputTokens(raw?: string): number {
  return parseWarnTokens(raw, DEFAULT_REVIEW_WARN_TURN_INPUT_TOKENS);
}

function asNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function asPositiveTokenCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const rounded = Math.round(value);
  return rounded > 0 ? rounded : undefined;
}

function extractPlannerTokens(text: string, skipFirstPartialLine: boolean): number | undefined {
  const startIdx = skipFirstPartialLine ? text.indexOf("\n") : -1;
  if (skipFirstPartialLine && startIdx < 0) return undefined;
  const slice = startIdx >= 0 ? text.slice(startIdx + 1) : text;
  const lines = slice.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.includes("PLANNER_RESPONSE")) continue;
    let parsed: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(line);
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      parsed = value as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.type !== "PLANNER_RESPONSE") continue;
    const hasTopLevel = parsed.input_tokens !== undefined || parsed.cache_read_tokens !== undefined;
    const usage = !hasTopLevel && parsed.usage && typeof parsed.usage === "object"
      ? parsed.usage as Record<string, unknown>
      : parsed;
    const total = asNonNegativeInt(usage.input_tokens) + asNonNegativeInt(usage.cache_read_tokens);
    if (Number.isSafeInteger(total) && total > 0) return total;
  }
  return undefined;
}

/**
 * Read the latest PLANNER_RESPONSE input token watermark from an AGY transcript tail.
 * Scans up to 64 KB first and widens once to 256 KB; rejects unsafe IDs and fails silently.
 */
export function readAgyTranscriptWatermark(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  if (!SAFE_HOST_ID_RE.test(id)) return undefined;

  const appDataDir = expandHome(env.ANTIGRAVITY_APP_DATA_DIR?.trim() || "~/.gemini/antigravity-cli");
  const logPath = path.join(appDataDir, "brain", id, ".system_generated", "logs", "transcript.jsonl");

  let fd: number | undefined;
  try {
    fd = fs.openSync(logPath, "r");
    const size = fs.fstatSync(fd).size;
    if (!Number.isFinite(size) || size <= 0) return undefined;

    for (const windowBytes of [INITIAL_TAIL_BYTES, MAX_TAIL_BYTES]) {
      const readLen = Math.min(size, windowBytes);
      const offset = size - readLen;
      const buffer = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buffer, 0, readLen, offset);
      if (bytesRead <= 0) return undefined;
      const tokens = extractPlannerTokens(buffer.subarray(0, bytesRead).toString("utf8"), offset > 0);
      if (tokens !== undefined) return tokens;
      if (readLen >= size) break;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/** Read the latest PLANNER_RESPONSE input token watermark for a host conversation. */
export function readHostTranscriptWatermark(
  conversationId: string,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const { hostId } = splitScopedConversation(conversationId);
  return readAgyTranscriptWatermark(hostId, env);
}

/** Resolve the effective Worker context watermark for a turn. */
export function resolveWorkerContextTokens(opts: {
  worker?: string;
  sessionId?: string;
  recordedContextTokens?: number;
  env?: NodeJS.ProcessEnv;
}): number | undefined {
  const recorded = asPositiveTokenCount(opts.recordedContextTokens);
  const sessionId = opts.sessionId?.trim();
  if (opts.worker === "agy" && sessionId) {
    const transcript = readAgyTranscriptWatermark(sessionId, opts.env);
    if (transcript !== undefined) return transcript;
  }
  return recorded;
}

/** Build a Worker high-water warning when tokens reach the configured threshold. */
export function buildWorkerContextHygieneHint(opts: {
  worker: string;
  sessionId: string;
  contextTokens: number;
  warnTokens: number;
  slot?: "execute" | "review";
}): WorkerContextHygieneHint | undefined {
  if (!opts.worker?.trim() || !opts.sessionId?.trim()) return undefined;
  if (!Number.isFinite(opts.warnTokens) || opts.warnTokens <= 0) return undefined;
  if (!Number.isFinite(opts.contextTokens) || opts.contextTokens < opts.warnTokens) return undefined;
  const approxK = Math.round(opts.contextTokens / 1000);
  const thresholdK = Math.round(opts.warnTokens / 1000);
  if (opts.slot === "review") {
    return {
      worker: opts.worker,
      session_id: opts.sessionId,
      slot: "review",
      context_tokens: opts.contextTokens,
      threshold_tokens: opts.warnTokens,
      recommended_action: "fresh_session",
      message: `Review(${opts.worker}) 会话上下文已达约 ${approxK}k tokens（阈值 ${thresholdK}k），建议使用 fresh_session: true 触发单次冷审查：它仅执行单次冷审查并保留原配对会话；如需彻底更换配对审查槽位请执行 worker_session(action:"reset") 或在新会话重置以降低掉零损失。`,
    };
  }
  return {
    worker: opts.worker,
    session_id: opts.sessionId,
    slot: "execute",
    context_tokens: opts.contextTokens,
    threshold_tokens: opts.warnTokens,
    recommended_action: "new_session",
    message: `Worker(${opts.worker}) 会话上下文已达约 ${approxK}k tokens（阈值 ${thresholdK}k），建议用 new_session:true 重建新会话以降低掉零损失。`,
  };
}

/** Build a review-slot warning from accumulated turns / single-turn input tokens. */
export function buildReviewTurnContextHint(opts: {
  worker: string;
  sessionId: string;
  reviewTurnCount?: number;
  reviewTurnInputTokens?: number;
  thresholdTurns: number;
  thresholdTurnInputTokens: number;
  turnsTriggered?: boolean;
  turnInputTriggered?: boolean;
}): WorkerContextHygieneHint | undefined {
  if (!opts.worker?.trim() || !opts.sessionId?.trim()) return undefined;
  const turnTriggered =
    opts.turnsTriggered ??
    (Number.isFinite(opts.thresholdTurns) &&
      opts.thresholdTurns > 0 &&
      typeof opts.reviewTurnCount === "number" &&
      opts.reviewTurnCount >= opts.thresholdTurns);
  const tokenTriggered =
    opts.turnInputTriggered ??
    (Number.isFinite(opts.thresholdTurnInputTokens) &&
      opts.thresholdTurnInputTokens > 0 &&
      typeof opts.reviewTurnInputTokens === "number" &&
      opts.reviewTurnInputTokens >= opts.thresholdTurnInputTokens);
  if (!turnTriggered && !tokenTriggered) return undefined;
  const triggeredBy: Array<"turns" | "turn_input_tokens"> = [];
  if (turnTriggered) triggeredBy.push("turns");
  if (tokenTriggered) triggeredBy.push("turn_input_tokens");
  const turns = Math.max(0, Math.round(opts.reviewTurnCount ?? 0));
  const tokens = Math.round(opts.reviewTurnInputTokens ?? 0);
  const thresholdTurns = Math.round(opts.thresholdTurns);
  const thresholdTokens = Math.round(opts.thresholdTurnInputTokens);
  return {
    worker: opts.worker,
    session_id: opts.sessionId,
    slot: "review",
    review_turn_count: opts.reviewTurnCount,
    ...(opts.reviewTurnInputTokens !== undefined ? { review_turn_input_tokens: opts.reviewTurnInputTokens } : {}),
    review_threshold_turns: opts.thresholdTurns,
    review_threshold_turn_input_tokens: opts.thresholdTurnInputTokens,
    review_triggered_by: triggeredBy,
    recommended_action: "fresh_session",
    message: `Review(${opts.worker}) 审查槽位已累计 ${turns} 轮（阈值 ${thresholdTurns} 轮），单轮输入约 ${Math.round(tokens / 1000)}k tokens（阈值 ${Math.round(thresholdTokens / 1000)}k）。它仅执行单次冷审查并保留原配对会话；请使用 fresh_session: true 触发单次冷审查，如需彻底更换配对审查槽位请执行 worker_session(action:"reset") 或在新会话重置以降低掉零损失。`,
  };
}

function buildHostContextHygieneHint(tokens: number, warnTokens: number): ContextHygieneHint {
  const approxK = Math.round(tokens / 1000);
  const thresholdK = Math.round(warnTokens / 1000);
  return {
    host_input_tokens: tokens,
    threshold_tokens: warnTokens,
    recommended_action: "handoff",
    message: `主控上下文已达约 ${approxK}k tokens（阈值 ${thresholdK}k），建议在合适节点执行 worker_session(action='handoff') 并切新会话 adopt 接力，以保住 Worker 缓存并降低掉零损失。`,
  };
}

function combineContextHygieneHints(
  host: ContextHygieneHint | undefined,
  worker: WorkerContextHygieneHint | undefined,
  review?: WorkerContextHygieneHint,
): ContextHygieneHint | undefined {
  if (host && worker && review) {
    return {
      host_input_tokens: host.host_input_tokens,
      threshold_tokens: host.threshold_tokens,
      recommended_action: "handoff_and_new_worker_session",
      message: `${host.message} ${worker.message} ${review.message}`,
      worker_context: worker,
      review_context: review,
    };
  }
  if (host && review) {
    return {
      host_input_tokens: host.host_input_tokens,
      threshold_tokens: host.threshold_tokens,
      recommended_action: "handoff_and_fresh_session",
      message: `${host.message} ${review.message}`,
      review_context: review,
    };
  }
  if (host && worker) {
    return {
      host_input_tokens: host.host_input_tokens,
      threshold_tokens: host.threshold_tokens,
      recommended_action: "handoff_and_new_worker_session",
      message: `${host.message} ${worker.message}`,
      worker_context: worker,
    };
  }
  if (worker && review) {
    return {
      recommended_action: "fresh_session",
      message: `${worker.message} ${review.message}`,
      worker_context: worker,
      review_context: review,
    };
  }
  if (host) return host;
  if (worker) {
    return {
      recommended_action: "new_worker_session",
      message: worker.message,
      worker_context: worker,
    };
  }
  if (review) {
    return {
      recommended_action: "fresh_session",
      message: review.message,
      review_context: review,
    };
  }
  return undefined;
}

/** Filter a persisted hint to the currently enabled host/worker/review dimensions. */
export function filterContextHygieneHint(
  hint: ContextHygieneHint,
  opts: {
    hostEnabled: boolean;
    workerEnabled: boolean;
    reviewTurnsEnabled?: boolean;
    reviewTurnInputEnabled?: boolean;
  },
): ContextHygieneHint | undefined {
  const reviewContext = hint.review_context;
  const hasHost = hint.host_input_tokens !== undefined || hint.threshold_tokens !== undefined;
  const hasWorker = hint.worker_context !== undefined;
  const hasReview = reviewContext !== undefined;
  const keepHost = opts.hostEnabled && hasHost;
  const keepWorker = opts.workerEnabled && hasWorker;
  const reviewTurnsEnabled = Boolean(opts.reviewTurnsEnabled);
  const reviewTurnInputEnabled = Boolean(opts.reviewTurnInputEnabled);
  const reviewTurnBased = Boolean(
    reviewContext &&
    (reviewContext.review_turn_count !== undefined ||
      reviewContext.review_turn_input_tokens !== undefined ||
      reviewContext.review_threshold_turns !== undefined ||
      reviewContext.review_threshold_turn_input_tokens !== undefined),
  );
  let keepReview = false;
  if (reviewContext) {
    if (!reviewTurnBased) {
      keepReview = opts.workerEnabled;
    } else if (
      Array.isArray(reviewContext.review_triggered_by) &&
      reviewContext.review_triggered_by.length > 0
    ) {
      keepReview =
        (reviewContext.review_triggered_by.includes("turns") && reviewTurnsEnabled) ||
        (reviewContext.review_triggered_by.includes("turn_input_tokens") && reviewTurnInputEnabled);
    } else {
      const turnsThreshold = reviewContext.review_threshold_turns;
      const tokenThreshold = reviewContext.review_threshold_turn_input_tokens;
      const turnsThresholdValid =
        typeof turnsThreshold === "number" && Number.isFinite(turnsThreshold) && turnsThreshold > 0;
      const tokenThresholdValid =
        typeof tokenThreshold === "number" && Number.isFinite(tokenThreshold) && tokenThreshold > 0;
      const turnTriggered =
        turnsThresholdValid &&
        typeof reviewContext.review_turn_count === "number" &&
        reviewContext.review_turn_count >= turnsThreshold;
      const turnInputTriggered =
        tokenThresholdValid &&
        typeof reviewContext.review_turn_input_tokens === "number" &&
        reviewContext.review_turn_input_tokens >= tokenThreshold;
      if (turnTriggered || turnInputTriggered) {
        keepReview =
          (turnTriggered && reviewTurnsEnabled) ||
          (turnInputTriggered && reviewTurnInputEnabled);
      } else {
        const hasTurnFields =
          reviewContext.review_turn_count !== undefined ||
          reviewContext.review_threshold_turns !== undefined;
        const hasInputFields =
          reviewContext.review_turn_input_tokens !== undefined ||
          reviewContext.review_threshold_turn_input_tokens !== undefined;
        if (hasTurnFields && !hasInputFields) {
          keepReview = reviewTurnsEnabled;
        } else if (!hasTurnFields && hasInputFields) {
          keepReview = reviewTurnInputEnabled;
        } else {
          keepReview = reviewTurnsEnabled || reviewTurnInputEnabled;
        }
      }
    }
  }
  if (!keepHost && !keepWorker && !keepReview) return undefined;
  if (keepHost === hasHost && keepWorker === hasWorker && keepReview === hasReview) {
    return hint;
  }
  const hostPart: ContextHygieneHint | undefined = keepHost
    ? hint.host_input_tokens !== undefined && hint.threshold_tokens !== undefined
      ? buildHostContextHygieneHint(hint.host_input_tokens, hint.threshold_tokens)
      : {
          ...(hint.host_input_tokens !== undefined ? { host_input_tokens: hint.host_input_tokens } : {}),
          ...(hint.threshold_tokens !== undefined ? { threshold_tokens: hint.threshold_tokens } : {}),
          recommended_action: "handoff",
          message: hint.message,
        }
    : undefined;
  return combineContextHygieneHints(
    hostPart,
    keepWorker ? hint.worker_context : undefined,
    keepReview ? reviewContext : undefined,
  );
}

function isHostMilestoneBrief(brief: JobBrief): boolean {
  if (brief.status !== "completed") return false;
  if (brief.kind === "send") return true;
  if (brief.kind === "review") {
    const r = brief.review_result;
    return Boolean(
      r &&
      !r.parse_error &&
      (r.verdict === "APPROVE" || (r.verdict === "REQUEST_CHANGES" && r.blocking_count === 0)),
    );
  }
  return false;
}

function isSlotEligibleBrief(brief: JobBrief, isolated?: boolean): boolean {
  return (
    brief.status === "completed" &&
    (brief.kind === "send" || brief.kind === "review") &&
    !isolated &&
    Boolean(brief.session_id)
  );
}

type WatermarkAction = { action: "clear" | "suppress" | "trigger"; tokens: number };

function evaluateWatermark(
  tokens: number,
  threshold: number,
  lastWarned: number | undefined,
  cooldownDelta = CONTEXT_WARN_COOLDOWN_DELTA,
): WatermarkAction {
  if (tokens < threshold) return { action: "clear", tokens };
  if (
    lastWarned !== undefined &&
    tokens < lastWarned + cooldownDelta &&
    tokens > lastWarned - cooldownDelta
  ) {
    return { action: "suppress", tokens };
  }
  return { action: "trigger", tokens };
}

function evaluateTurnWatermark(
  turns: number,
  threshold: number,
  lastWarned: number | undefined,
): WatermarkAction {
  if (turns < threshold) return { action: "clear", tokens: turns };
  if (lastWarned !== undefined && turns < lastWarned + REVIEW_WARN_TURN_COOLDOWN_DELTA) {
    return { action: "suppress", tokens: turns };
  }
  return { action: "trigger", tokens: turns };
}

function normalizeThreshold(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

interface HygieneEvaluationParams {
  brief: JobBrief;
  env?: NodeJS.ProcessEnv;
  hostMilestoneEnabled: boolean;
  warnTokens: number;
  executeWorkerEnabled: boolean;
  reviewDirectEnabled: boolean;
  reviewTurnEnabled: boolean;
  workerWarnTokens: number;
  reviewWarnTurns: number;
  reviewWarnTurnInputTokens: number;
  workerContextTokens?: number;
  reviewWorkerTokens?: number;
  reviewTurnCount?: number;
  reviewTurnInputTokens?: number;
}

interface HygieneCooldownAccess {
  readHost(): number | undefined;
  writeHost(value: number | undefined, jobId: string): void;
  readWorker(key: string): number | undefined;
  writeWorker(key: string, value: number | undefined, jobId: string): void;
  readReviewTurns(key: string): number | undefined;
  writeReviewTurns(key: string, value: number | undefined): void;
  readReviewTokens(key: string): number | undefined;
  writeReviewTokens(key: string, value: number | undefined): void;
}

function evaluateHygieneCore(
  params: HygieneEvaluationParams,
  access: HygieneCooldownAccess,
): { evaluated: boolean; hint?: ContextHygieneHint } {
  const { brief } = params;
  let hostTokens: number | undefined;
  let workerTokens: number | undefined;
  let hostTriggered: number | undefined;
  let workerTriggered: number | undefined;
  let reviewDirectTriggered: number | undefined;
  let reviewTurnTriggered = false;
  let reviewTurnEvaluated = false;
  let reviewTurnsTriggered = false;
  let reviewTokensTriggered = false;

  if (params.hostMilestoneEnabled) {
    hostTokens = readHostTranscriptWatermark(brief.conversation_id!, params.env);
    if (hostTokens !== undefined) {
      const outcome = evaluateWatermark(hostTokens, params.warnTokens, access.readHost());
      if (outcome.action === "clear") {
        access.writeHost(undefined, brief.job_id);
      } else if (outcome.action === "trigger") {
        access.writeHost(hostTokens, brief.job_id);
        hostTriggered = hostTokens;
      }
    }
  }

  if ((params.executeWorkerEnabled || params.reviewDirectEnabled) && brief.session_id) {
    const workerKey = `${brief.worker}:${brief.session_id}`;
    workerTokens = params.reviewDirectEnabled
      ? params.reviewWorkerTokens
      : resolveWorkerContextTokens({
          worker: brief.worker,
          sessionId: brief.session_id,
          recordedContextTokens: params.workerContextTokens,
          env: params.env,
        });
    if (workerTokens !== undefined) {
      const outcome = evaluateWatermark(
        workerTokens,
        params.workerWarnTokens,
        access.readWorker(workerKey),
      );
      if (outcome.action === "clear") {
        access.writeWorker(workerKey, undefined, brief.job_id);
      } else if (outcome.action === "trigger") {
        access.writeWorker(workerKey, workerTokens, brief.job_id);
        if (params.reviewDirectEnabled) reviewDirectTriggered = workerTokens;
        else workerTriggered = workerTokens;
      }
    }
  }

  if (params.reviewTurnEnabled && brief.session_id) {
    const key = `${brief.worker}:${brief.session_id}`;
    const turns = params.reviewTurnCount;
    const tokens = params.reviewTurnInputTokens;
    const turnsEnabled = params.reviewWarnTurns > 0 && typeof turns === "number";
    const tokensEnabled = params.reviewWarnTurnInputTokens > 0 && typeof tokens === "number";
    reviewTurnEvaluated = turnsEnabled || tokensEnabled;
    let turnsTriggered = false;
    let tokensTriggered = false;
    if (turnsEnabled) {
      const outcome = evaluateTurnWatermark(turns, params.reviewWarnTurns, access.readReviewTurns(key));
      if (outcome.action === "clear") {
        access.writeReviewTurns(key, undefined);
      } else if (outcome.action === "trigger") {
        access.writeReviewTurns(key, turns);
        turnsTriggered = true;
      }
    }
    if (tokensEnabled) {
      const outcome = evaluateWatermark(
        tokens,
        params.reviewWarnTurnInputTokens,
        access.readReviewTokens(key),
        REVIEW_WARN_TURN_INPUT_COOLDOWN_DELTA,
      );
      if (outcome.action === "clear") {
        access.writeReviewTokens(key, undefined);
      } else if (outcome.action === "trigger") {
        access.writeReviewTokens(key, tokens);
        tokensTriggered = true;
      }
    }
    reviewTurnsTriggered = turnsTriggered;
    reviewTokensTriggered = tokensTriggered;
    reviewTurnTriggered = turnsTriggered || tokensTriggered;
  }

  const evaluated =
    hostTokens !== undefined ||
    workerTokens !== undefined ||
    reviewTurnEvaluated;
  if (!evaluated) return { evaluated: false };

  const hostHint = hostTriggered !== undefined
    ? buildHostContextHygieneHint(hostTriggered, params.warnTokens)
    : undefined;
  const workerHint = workerTriggered !== undefined && brief.session_id
    ? buildWorkerContextHygieneHint({
        worker: brief.worker,
        sessionId: brief.session_id,
        contextTokens: workerTriggered,
        warnTokens: params.workerWarnTokens,
        slot: "execute",
      })
    : undefined;
  const reviewDirectHint = reviewDirectTriggered !== undefined && brief.session_id
    ? buildWorkerContextHygieneHint({
        worker: brief.worker,
        sessionId: brief.session_id,
        contextTokens: reviewDirectTriggered,
        warnTokens: params.workerWarnTokens,
        slot: "review",
      })
    : undefined;
  const reviewTurnHint = reviewTurnTriggered && brief.session_id
    ? buildReviewTurnContextHint({
        worker: brief.worker,
        sessionId: brief.session_id,
        reviewTurnCount: params.reviewTurnCount,
        reviewTurnInputTokens: params.reviewTurnInputTokens,
        thresholdTurns: params.reviewWarnTurns,
        thresholdTurnInputTokens: params.reviewWarnTurnInputTokens,
        turnsTriggered: reviewTurnsTriggered,
        turnInputTriggered: reviewTokensTriggered,
      })
    : undefined;
  const reviewHint = reviewDirectHint ?? reviewTurnHint;
  return {
    evaluated: true,
    hint: combineContextHygieneHints(hostHint, workerHint, reviewHint),
  };
}

/** Milestone tracker with job_id idempotency and cooldowns per host / worker / review session. */
export class ContextHygieneTracker {
  private readonly lastWarnedByHost = new Map<string, number>();
  private readonly lastWarnedWorkerTokens = new Map<string, number>();
  private readonly lastWarnedReviewTurns = new Map<string, number>();
  private readonly lastWarnedReviewTurnInputTokens = new Map<string, number>();
  private readonly evaluatedByJob = new Map<string, ContextHygieneHint | null>();

  evaluate(
    brief: JobBrief,
    opts: {
      warnTokens: number;
      workerWarnTokens?: number;
      reviewWarnTurns?: number;
      reviewWarnTurnInputTokens?: number;
      reviewTurnCount?: number;
      reviewTurnInputTokens?: number;
      workerContextTokens?: number;
      isolated?: boolean;
      guardStore?: GuardStore;
      env?: NodeJS.ProcessEnv;
    },
  ): ContextHygieneHint | undefined {
    const hostEnabled = Number.isFinite(opts.warnTokens) && opts.warnTokens > 0;
    const workerWarnTokens = normalizeThreshold(opts.workerWarnTokens ?? 0);
    const reviewWarnTurns = normalizeThreshold(opts.reviewWarnTurns ?? 0);
    const reviewWarnTurnInputTokens = normalizeThreshold(opts.reviewWarnTurnInputTokens ?? 0);
    const slotEligible = isSlotEligibleBrief(brief, opts.isolated);
    const executeWorkerEnabled = slotEligible && brief.kind === "send" && workerWarnTokens > 0;
    const reviewWorkerTokens = slotEligible && brief.kind === "review" && brief.session_id
      ? resolveWorkerContextTokens({
          worker: brief.worker,
          sessionId: brief.session_id,
          recordedContextTokens: opts.workerContextTokens,
          env: opts.env,
        })
      : undefined;
    const reviewDirectEnabled =
      slotEligible && brief.kind === "review" && reviewWorkerTokens !== undefined && workerWarnTokens > 0;
    const reviewTurnEnabled =
      slotEligible && brief.kind === "review" && !reviewDirectEnabled &&
      (reviewWarnTurns > 0 || reviewWarnTurnInputTokens > 0);
    const hostMilestoneEnabled = hostEnabled && isHostMilestoneBrief(brief);
    if (!hostMilestoneEnabled && !executeWorkerEnabled && !reviewDirectEnabled && !reviewTurnEnabled) {
      return undefined;
    }
    if (!brief.conversation_id) return undefined;
    const params: HygieneEvaluationParams = {
      brief,
      env: opts.env,
      hostMilestoneEnabled,
      warnTokens: opts.warnTokens,
      executeWorkerEnabled,
      reviewDirectEnabled,
      reviewTurnEnabled,
      workerWarnTokens,
      reviewWarnTurns,
      reviewWarnTurnInputTokens,
      workerContextTokens: opts.workerContextTokens,
      reviewWorkerTokens,
      reviewTurnCount: opts.reviewTurnCount ?? brief.turn_number,
      reviewTurnInputTokens: opts.reviewTurnInputTokens ?? brief.turn_usage?.input_tokens,
    };

    if (opts.guardStore) {
      return opts.guardStore.updateContextHygiene(brief.conversation_id, (prev) => {
        if (prev?.evaluated_job_ids?.includes(brief.job_id)) {
          return { result: undefined };
        }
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
        const access: HygieneCooldownAccess = {
          readHost: () => prev?.last_warned_host_tokens,
          writeHost: (value, jobId) => {
            if (value === undefined) {
              delete next.last_warned_host_tokens;
              delete next.last_warned_host_job_id;
            } else {
              next.last_warned_host_tokens = value;
              next.last_warned_host_job_id = jobId;
            }
          },
          readWorker: (key) => prev?.last_warned_worker_tokens?.[key],
          writeWorker: (key, value, jobId) => {
            if (value === undefined) {
              if (next.last_warned_worker_tokens) {
                delete next.last_warned_worker_tokens[key];
                if (Object.keys(next.last_warned_worker_tokens).length === 0) delete next.last_warned_worker_tokens;
              }
              if (next.last_warned_worker_job_id) {
                delete next.last_warned_worker_job_id[key];
                if (Object.keys(next.last_warned_worker_job_id).length === 0) delete next.last_warned_worker_job_id;
              }
            } else {
              const tokensMap = { ...(next.last_warned_worker_tokens ?? {}) };
              delete tokensMap[key];
              tokensMap[key] = value;
              next.last_warned_worker_tokens = tokensMap;
              const jobMap = { ...(next.last_warned_worker_job_id ?? {}) };
              delete jobMap[key];
              jobMap[key] = jobId;
              next.last_warned_worker_job_id = jobMap;
            }
          },
          readReviewTurns: (key) => prev?.last_warned_review_turns?.[key],
          writeReviewTurns: (key, value) => {
            if (value === undefined) {
              if (next.last_warned_review_turns) {
                delete next.last_warned_review_turns[key];
                if (Object.keys(next.last_warned_review_turns).length === 0) delete next.last_warned_review_turns;
              }
            } else {
              next.last_warned_review_turns = { ...(next.last_warned_review_turns ?? {}), [key]: value };
            }
          },
          readReviewTokens: (key) => prev?.last_warned_review_turn_input_tokens?.[key],
          writeReviewTokens: (key, value) => {
            if (value === undefined) {
              if (next.last_warned_review_turn_input_tokens) {
                delete next.last_warned_review_turn_input_tokens[key];
                if (Object.keys(next.last_warned_review_turn_input_tokens).length === 0) {
                  delete next.last_warned_review_turn_input_tokens;
                }
              }
            } else {
              next.last_warned_review_turn_input_tokens = {
                ...(next.last_warned_review_turn_input_tokens ?? {}),
                [key]: value,
              };
            }
          },
        };
        const outcome = evaluateHygieneCore(params, access);
        if (!outcome.evaluated) return { result: undefined };
        next.evaluated_job_ids = [...(next.evaluated_job_ids ?? []), brief.job_id];
        return { next, result: outcome.hint };
      });
    }

    if (this.evaluatedByJob.has(brief.job_id)) {
      return this.evaluatedByJob.get(brief.job_id) ?? undefined;
    }
    const hostId = splitScopedConversation(brief.conversation_id).hostId;
    const access: HygieneCooldownAccess = {
      readHost: () => this.lastWarnedByHost.get(hostId),
      writeHost: (value) => {
        if (value === undefined) this.lastWarnedByHost.delete(hostId);
        else this.lastWarnedByHost.set(hostId, value);
      },
      readWorker: (key) => this.lastWarnedWorkerTokens.get(key),
      writeWorker: (key, value) => {
        if (value === undefined) this.lastWarnedWorkerTokens.delete(key);
        else this.lastWarnedWorkerTokens.set(key, value);
      },
      readReviewTurns: (key) => this.lastWarnedReviewTurns.get(key),
      writeReviewTurns: (key, value) => {
        if (value === undefined) this.lastWarnedReviewTurns.delete(key);
        else this.lastWarnedReviewTurns.set(key, value);
      },
      readReviewTokens: (key) => this.lastWarnedReviewTurnInputTokens.get(key),
      writeReviewTokens: (key, value) => {
        if (value === undefined) this.lastWarnedReviewTurnInputTokens.delete(key);
        else this.lastWarnedReviewTurnInputTokens.set(key, value);
      },
    };
    const outcome = evaluateHygieneCore(params, access);
    if (!outcome.evaluated) return undefined;
    this.rememberJob(brief.job_id, outcome.hint ?? null);
    return outcome.hint;
  }

  private rememberJob(jobId: string, hint: ContextHygieneHint | null): void {
    this.evaluatedByJob.set(jobId, hint);
    if (this.evaluatedByJob.size > MAX_EVALUATED_JOBS) {
      const oldest = this.evaluatedByJob.keys().next().value;
      if (oldest !== undefined) this.evaluatedByJob.delete(oldest);
    }
  }
}
