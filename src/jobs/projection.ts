import { safeSliceHead } from "../store/run-store.js";
import type { BriefDetail, JobBrief, ReviewFinding, ReviewResult, TokenUsage } from "../types.js";
import { countBlockingFindings } from "./review.js";

export const COMPACT_BRIEF_MAX_BYTES = 32 * 1024;
const FINDINGS_LIMIT = 8;
const severities = ["critical", "high", "medium", "low", "info"] as const;
const reviewInspectHint = "Read the full review with worker_inspect(section='summary').";

export function serializeMcpPayload(payload: unknown): string {
  return JSON.stringify(payload);
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(serializeMcpPayload(value));
}

function clipText(text: string, budget: number): string;
function clipText(text: string | undefined, budget: number): string | undefined;
function clipText(text: string | undefined, budget: number): string | undefined {
  if (text === undefined || (text.length <= budget && jsonBytes(text) <= budget)) return text;
  let low = 0;
  let high = Math.min(text.length, budget);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonBytes(safeSliceHead(text, mid) + "...") <= budget) low = mid;
    else high = mid - 1;
  }
  return safeSliceHead(text, low) + "...";
}

function projectReviewResult(result: ReviewResult | undefined): ReviewResult | undefined {
  if (!result) return undefined;
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const buckets: Record<ReviewFinding["severity"], ReviewFinding[]> = {
    critical: [], high: [], medium: [], low: [], info: [],
  };
  for (const finding of result.findings) {
    counts[finding.severity]++;
    if (buckets[finding.severity].length < FINDINGS_LIMIT) buckets[finding.severity].push(finding);
  }
  const selected = severities.flatMap((severity) => buckets[severity]).slice(0, FINDINGS_LIMIT);
  const findings = selected.map(({ severity, line, file, issue, suggestion, in_scope }) => ({
    severity,
    line,
    file: clipText(file, 160),
    issue: clipText(issue, 420),
    suggestion: clipText(suggestion, 280),
    ...(in_scope !== undefined ? { in_scope } : {}),
  }));
  const findingsTruncated = result.findings_truncated || result.findings.length > findings.length || selected.some((finding, index) =>
    finding.issue !== findings[index].issue || finding.file !== findings[index].file || finding.suggestion !== findings[index].suggestion);
  const summary = clipText(result.summary, 768);
  const parseError = clipText(result.parse_error, 320);
  const summaryTruncated = result.summary_truncated || summary !== result.summary;
  return {
    verdict: result.verdict, summary, findings,
    blocking_count: result.blocking_count ?? countBlockingFindings(result.findings),
    finding_counts: result.finding_counts ?? counts,
    ...(findingsTruncated ? { findings_truncated: true } : {}),
    ...(summaryTruncated ? { summary_truncated: true } : {}),
    ...(findingsTruncated || summaryTruncated || parseError !== result.parse_error ? { detail_hint: reviewInspectHint } : {}),
    parse_error: parseError,
  };
}

export function clipLabel(value: string, maxChars: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= maxChars ? compact : `${safeSliceHead(compact, maxChars - 3)}...`;
}

type BriefInput = JobBrief & { failed_commands?: unknown[] };
type CompactBrief = Partial<BriefInput> & Pick<JobBrief, "job_id" | "kind" | "worker" | "status" | "turn_number" | "duration_ms">;

function fitEntries<T>(entries: T[] | undefined, budget: number): T[] | undefined {
  if (!entries?.length) return undefined;
  let count = 0;
  for (const entry of entries) {
    budget -= jsonBytes(entry) + 1;
    if (budget < 0) break;
    count++;
  }
  return count ? entries.slice(0, count) : undefined;
}

function fitMessages(messages: string[] | undefined, budget: number) {
  if (!messages?.length || jsonBytes(messages) <= budget) return messages;
  const limit = Math.max(160, Math.floor(budget / messages.length) - 2);
  return fitEntries(messages.slice(0, Math.ceil(budget / 160)).map(message => clipText(message, limit)), budget);
}

function sameUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.input_tokens === b.input_tokens &&
    a.cached_input_tokens === b.cached_input_tokens &&
    a.output_tokens === b.output_tokens
  );
}

export function projectBriefForMcp(brief: BriefInput, detail: BriefDetail = "compact", options?: { listRow?: boolean }): CompactBrief {
  if (detail === "full") return brief;
  const lean = detail === "lean";
  const git = brief.git_evidence;
  const scope = brief.review_scope;
  const running = brief.status === "running";
  const completed = brief.status === "completed";
  const hasError = Boolean(brief.error || brief.errors?.length);
  const listRow = options?.listRow && !running;
  const review = projectReviewResult(brief.review_result);
  const omitRaw = completed && brief.kind === "review" && !review?.parse_error &&
    (review?.verdict === "APPROVE" || review?.verdict === "REQUEST_CHANGES");
  const message = omitRaw ? undefined : brief.last_message;
  const preview = listRow && message !== undefined ? clipLabel(message, 240) : message;
  const lastMessageTruncated = brief.last_message_truncated ||
    (omitRaw && brief.last_message && jsonBytes(brief.last_message) > COMPACT_BRIEF_MAX_BYTES) || undefined;
  const deduplicateUsage = lean && Boolean(
    brief.usage && (sameUsage(brief.usage, brief.turn_usage) || sameUsage(brief.usage, brief.session_usage)),
  );
  const compact: CompactBrief = {
    job_id: brief.job_id, kind: brief.kind, status: brief.status, worker: brief.worker,
    role: brief.role, model: brief.model, reasoning_effort: brief.reasoning_effort, review_target: brief.review_target,
    ...(brief.fallback_from ? { fallback_from: brief.fallback_from } : {}),
    session_id: brief.session_id, turn_number: brief.turn_number,
    resumed_session: brief.resumed_session, permission_mode: brief.permission_mode, duration_ms: brief.duration_ms,
    last_message: preview,
    has_turn_diff: brief.has_turn_diff, has_reasoning: brief.has_reasoning,
    ...(running ? {
      phase: brief.phase, current_activity: brief.current_activity, await_command: brief.await_command,
      last_activity_at: brief.last_activity_at, idle_seconds: brief.idle_seconds, idle_timeout_seconds: brief.idle_timeout_seconds,
      reconnect_count: brief.reconnect_count, last_error: brief.last_error,
    } : {
      exit_code: brief.exit_code,
      ...(lean && completed && !hasError && !lastMessageTruncated ? {} : { last_message_file: brief.last_message_file }),
      ...(lean && completed && !hasError ? {} : { takeover_command: brief.takeover_command }),
      ...(!completed ? { stderr_tail: brief.stderr_tail, recent_activity: brief.recent_activity } : {}),
    }),
    ...(deduplicateUsage ? {} : { usage: brief.usage }),
    turn_usage: brief.turn_usage, session_usage: brief.session_usage,
    turn_usage_unavailable_reason: brief.turn_usage_unavailable_reason,
    usage_delta_since_last_recorded: brief.usage_delta_since_last_recorded, usage_delta_since_job_id: brief.usage_delta_since_job_id,
    warnings: brief.warnings?.length ? brief.warnings : undefined,
    error: brief.error, errors: brief.errors?.length ? brief.errors : undefined, failed_commands: brief.failed_commands,
    logs_truncated: brief.logs_truncated, reasoning_truncated: brief.reasoning_truncated,
    last_message_truncated: lastMessageTruncated,
    hint: options?.listRow && running && brief.await_command && !brief.warnings?.length ? undefined : brief.hint,
    ...(brief.context_hygiene && !listRow ? { context_hygiene: brief.context_hygiene } : {}),
    review_result: review,
    review_scope: scope?.scope_files && scope.scope_files.length > 20
      ? { ...scope, scope_files: scope.scope_files.slice(0, 20), scope_files_count: scope.scope_files.length } : scope,
    commands_run: completed ? undefined : brief.commands_run?.slice(-3).map((c) => clipLabel(c, 120)),
    git_evidence: git ? {
      is_git_repo: git.is_git_repo, branch: git.branch,
      repo_dirty_count: git.repo_dirty_count ?? git.changed_files?.length,
      turn_changed_files: git.turn_changed_files,
      ...(listRow ? {} : { turn_diff_stat: git.turn_diff_stat }),
      ...(git.removed_untracked_files?.length ? { removed_untracked_files: git.removed_untracked_files } : {}),
      ...(git.edited_ignored_files?.length ? { edited_ignored_files: git.edited_ignored_files } : {}),
      unexpected_changed_files: git.unexpected_changed_files,
      ...(lean ? {} : { turn_baseline_ref: git.turn_baseline_ref }),
      error: git.error,
    } : undefined,
  };
  if (jsonBytes(compact) <= COMPACT_BRIEF_MAX_BYTES) return compact;

  const reduced: CompactBrief = {
    job_id: clipText(brief.job_id, 512), worker: clipText(brief.worker, 256), kind: brief.kind, status: brief.status,
    model: clipText(brief.model, 256), session_id: clipText(brief.session_id, 512),
    turn_number: brief.turn_number, resumed_session: brief.resumed_session,
    permission_mode: brief.permission_mode, duration_ms: brief.duration_ms, exit_code: compact.exit_code,
    has_turn_diff: brief.has_turn_diff, has_reasoning: brief.has_reasoning,
    phase: compact.phase, current_activity: clipText(compact.current_activity, 512),
    await_command: compact.await_command,
    warnings: fitMessages(compact.warnings, 2048), error: clipText(brief.error, 1024),
    errors: fitMessages(compact.errors, 1024),
    failed_commands: fitEntries(compact.failed_commands, 2048) ??
      (compact.failed_commands?.length ? ["See worker_inspect(section='failed_commands')"] : undefined),
    logs_truncated: brief.logs_truncated, reasoning_truncated: brief.reasoning_truncated,
    last_message_truncated: compact.last_message_truncated,
    review_result: review, turn_usage: brief.turn_usage, session_usage: brief.session_usage,
    ...(deduplicateUsage ? {} : { usage: brief.usage }),
    git_evidence: git ? {
      is_git_repo: git.is_git_repo, error: clipText(git.error, 1024),
      unexpected_changed_files: fitEntries(git.unexpected_changed_files, 8192) ??
        (git.unexpected_changed_files?.length ? [clipText(git.unexpected_changed_files[0], 8192)] : undefined),
    } : undefined,
    hint: running && !options?.listRow && compact.await_command && brief.hint
      ? clipText(brief.hint, 512)
      : options?.listRow && running && compact.await_command && !brief.warnings?.length
        ? undefined
        : "Shortened. Use worker_inspect(section='summary') for full evidence.",
    ...(brief.context_hygiene && !options?.listRow ? { context_hygiene: brief.context_hygiene } : {}),
  };
  if (jsonBytes(reduced) > COMPACT_BRIEF_MAX_BYTES - 64 && reduced.await_command) {
    if (reduced.git_evidence) reduced.git_evidence.unexpected_changed_files = fitMessages(git?.unexpected_changed_files, 512);
    reduced.warnings = fitMessages(brief.warnings, 512);
    if (jsonBytes(reduced) > COMPACT_BRIEF_MAX_BYTES - 64) {
      reduced.await_command = undefined;
      reduced.hint = "Use worker_wait(job_id). Full command available via worker_status(detail='full', job_id).";
    }
  }
  const remaining = COMPACT_BRIEF_MAX_BYTES - jsonBytes(reduced) - 64;
  if (preview !== undefined) {
    reduced.last_message = remaining > 8 ? clipText(preview, remaining) : undefined;
    if (reduced.last_message !== preview) reduced.last_message_truncated = true;
  }
  return reduced;
}

export function projectStatusList(result: { jobs: JobBrief[] }, detail: BriefDetail = "compact") {
  const jobs = result.jobs.map(job => projectBriefForMcp(job, detail, { listRow: true }));
  const payload = { ...result, jobs };
  if (jsonBytes(payload) <= COMPACT_BRIEF_MAX_BYTES) return payload;

  const rows = jobs.map(job => ({
    job_id: clipText(job.job_id, 512), kind: job.kind, status: job.status, duration_ms: job.duration_ms,
    phase: job.phase, await_command: job.await_command, warnings: fitMessages(job.warnings, 1024),
    error: clipText(job.error, 512), failed_commands: fitEntries(job.failed_commands, 1024),
    last_message_truncated: job.last_message_truncated,
    logs_truncated: job.logs_truncated, reasoning_truncated: job.reasoning_truncated,
    git_evidence: job.git_evidence && {
      unexpected_changed_files: fitMessages(job.git_evidence.unexpected_changed_files, 4096),
      error: clipText(job.git_evidence.error, 512),
    },
    review_result: job.review_result && { verdict: job.review_result.verdict, parse_error: clipText(job.review_result.parse_error, 320) },
  }));
  const summary = { jobs: [], truncated: true, jobs_total: jobs.length, hint: "Use worker_status(job_id) for details." };
  const header = { ...result, ...summary };
  const bounded = jsonBytes(header) <= 4096 ? header : summary;
  const budget = COMPACT_BRIEF_MAX_BYTES - jsonBytes(bounded);
  for (const row of rows) {
    if (row.await_command && jsonBytes(row) + 1 > budget) row.await_command = undefined;
  }
  return { ...bounded, jobs: fitEntries(rows, budget) ?? [] };
}
