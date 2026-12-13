import { safeSliceHead } from "../store/run-store.js";
import type { BriefDetail, JobBrief, ReviewFinding, ReviewResult } from "../types.js";

export const COMPACT_BRIEF_MAX_BYTES = 32 * 1024;
const FINDINGS_LIMIT = 4;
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
  const findings = selected.map(({ severity, line, file, issue, suggestion }) => ({
    severity, line, file: clipText(file, 160), issue: clipText(issue, 420), suggestion: clipText(suggestion, 280),
  }));
  const findingsTruncated = result.findings_truncated || result.findings.length > findings.length || selected.some((finding, index) =>
    finding.issue !== findings[index].issue || finding.file !== findings[index].file || finding.suggestion !== findings[index].suggestion);
  const summary = clipText(result.summary, 768);
  const parseError = clipText(result.parse_error, 320);
  const summaryTruncated = result.summary_truncated || summary !== result.summary;
  return {
    verdict: result.verdict, summary, findings,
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

export function projectBriefForMcp(brief: JobBrief, detail: BriefDetail = "compact", options?: { listRow?: boolean }): JobBrief {
  if (detail === "full") return brief;
  const git = brief.git_evidence;
  const scope = brief.review_scope;
  const listRow = options?.listRow && brief.status !== "running";
  const preview = listRow ? brief.last_message?.replace(/\s+/g, " ").trim() : undefined;
  const clipped = preview !== undefined && preview.length > 240;
  const compact: JobBrief = {
    ...brief,
    review_result: projectReviewResult(brief.review_result),
    ...(preview === undefined ? {} : { last_message: clipped ? `${safeSliceHead(preview, 237)}...` : preview }),
    ...(scope?.scope_files && scope.scope_files.length > 20 ? {
      review_scope: { ...scope, scope_files: scope.scope_files.slice(0, 20), scope_files_count: scope.scope_files.length },
    } : {}),
    commands_run: brief.status === "completed" ? undefined : brief.commands_run?.slice(-3).map((c) => clipLabel(c, 120)),
    git_evidence: git ? {
      is_git_repo: git.is_git_repo, branch: git.branch,
      repo_dirty_count: git.repo_dirty_count ?? git.changed_files?.length,
      turn_changed_files: git.turn_changed_files,
      ...(listRow ? {} : { turn_diff_stat: git.turn_diff_stat }),
      ...(git.removed_untracked_files?.length ? { removed_untracked_files: git.removed_untracked_files } : {}),
      ...(git.edited_ignored_files?.length ? { edited_ignored_files: git.edited_ignored_files } : {}),
      unexpected_changed_files: git.unexpected_changed_files, turn_baseline_ref: git.turn_baseline_ref, error: git.error,
    } : undefined,
  };
  if (jsonBytes(compact) <= COMPACT_BRIEF_MAX_BYTES) return compact;

  const lastMessage = clipText(compact.last_message, 12000);
  return {
    job_id: clipText(compact.job_id, 512),
    worker: clipText(compact.worker, 256),
    kind: compact.kind,
    status: compact.status,
    cwd: clipText(compact.cwd, 1024),
    conversation_id: clipText(compact.conversation_id, 512),
    session_id: clipText(compact.session_id, 512),
    phase: compact.phase,
    current_activity: clipText(compact.current_activity, 512),
    turn_number: compact.turn_number,
    duration_ms: compact.duration_ms,
    exit_code: compact.exit_code,
    warnings: compact.warnings?.slice(0, 8).map((warning) => clipText(warning, 160)),
    error: clipText(compact.error, 1024),
    review_result: compact.review_result,
    last_message: lastMessage,
    last_message_truncated: compact.last_message_truncated || lastMessage !== compact.last_message || undefined,
    last_message_file: clipText(compact.last_message_file, 1024),
    watch_command: clipText(compact.watch_command, 1024),
    artifacts_dir: clipText(compact.artifacts_dir, 1024),
    hint: "Compact brief shortened. Read the full artifacts with worker_inspect.",
  };
}
