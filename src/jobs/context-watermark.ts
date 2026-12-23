import fs from "node:fs";
import path from "node:path";
import { expandHome } from "../config.js";
import { splitScopedConversation } from "../store/guard-store.js";
import type { ContextHygieneHint, JobBrief } from "../types.js";

export const DEFAULT_CONTEXT_WARN_TOKENS = 180_000;
export const CONTEXT_WARN_COOLDOWN_DELTA = 60_000;

const SAFE_HOST_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const INITIAL_TAIL_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 256 * 1024;
const MIN_WARN_TOKENS = 1_000;
const MAX_WARN_TOKENS = 10_000_000;
const MAX_EVALUATED_JOBS = 500;

/** Parse COMMANDCODEX_CONTEXT_WARN_TOKENS; 0/off/false disables warnings. */
export function parseContextWarnTokens(raw?: string): number {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_CONTEXT_WARN_TOKENS;
  if (/^(?:0|off|false)$/i.test(trimmed)) return 0;
  if (!/^\d+$/.test(trimmed)) return DEFAULT_CONTEXT_WARN_TOKENS;
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value)) return DEFAULT_CONTEXT_WARN_TOKENS;
  if (value <= 0) return 0;
  return Math.min(MAX_WARN_TOKENS, Math.max(MIN_WARN_TOKENS, value));
}

function asNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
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
 * Read the latest PLANNER_RESPONSE input token watermark from the host transcript tail.
 * Scans up to 64 KB first and widens once to 256 KB; rejects unsafe host IDs and fails silently.
 */
export function readHostTranscriptWatermark(
  conversationId: string,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const { hostId } = splitScopedConversation(conversationId);
  if (!SAFE_HOST_ID_RE.test(hostId)) return undefined;

  const appDataDir = expandHome(env.ANTIGRAVITY_APP_DATA_DIR?.trim() || "~/.gemini/antigravity-cli");
  const logPath = path.join(appDataDir, "brain", hostId, ".system_generated", "logs", "transcript.jsonl");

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

function isMilestoneBrief(brief: JobBrief): boolean {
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

/** Per-process milestone tracker with job_id idempotency and 60k-token cooldown per host conversation. */
export class ContextHygieneTracker {
  private readonly lastWarnedByHost = new Map<string, number>();
  private readonly evaluatedByJob = new Map<string, ContextHygieneHint | null>();

  evaluate(
    brief: JobBrief,
    opts: { warnTokens: number; env?: NodeJS.ProcessEnv },
  ): ContextHygieneHint | undefined {
    if (!Number.isFinite(opts.warnTokens) || opts.warnTokens <= 0) return undefined;
    if (!brief.conversation_id) return undefined;
    if (!isMilestoneBrief(brief)) return undefined;

    if (this.evaluatedByJob.has(brief.job_id)) {
      return this.evaluatedByJob.get(brief.job_id) ?? undefined;
    }

    const tokens = readHostTranscriptWatermark(brief.conversation_id, opts.env);
    if (tokens === undefined || tokens < opts.warnTokens) {
      this.rememberJob(brief.job_id, null);
      return undefined;
    }

    const { hostId } = splitScopedConversation(brief.conversation_id);
    const lastWarned = this.lastWarnedByHost.get(hostId);
    if (lastWarned !== undefined && tokens < lastWarned + CONTEXT_WARN_COOLDOWN_DELTA) {
      this.rememberJob(brief.job_id, null);
      return undefined;
    }

    const approxK = Math.round(tokens / 1000);
    const thresholdK = Math.round(opts.warnTokens / 1000);
    const hint: ContextHygieneHint = {
      host_input_tokens: tokens,
      threshold_tokens: opts.warnTokens,
      recommended_action: "handoff",
      message: `主控上下文已达约 ${approxK}k tokens（阈值 ${thresholdK}k），建议在合适节点执行 worker_session(action='handoff') 并切新会话 adopt 接力，以保住 Worker 缓存并降低掉零损失。`,
    };
    this.lastWarnedByHost.set(hostId, tokens);
    this.rememberJob(brief.job_id, hint);
    return hint;
  }

  private rememberJob(jobId: string, hint: ContextHygieneHint | null): void {
    this.evaluatedByJob.set(jobId, hint);
    if (this.evaluatedByJob.size > MAX_EVALUATED_JOBS) {
      const oldest = this.evaluatedByJob.keys().next().value;
      if (oldest !== undefined) this.evaluatedByJob.delete(oldest);
    }
  }
}
