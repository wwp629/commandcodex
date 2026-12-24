export type PermissionMode = "inherit" | "read-only" | "workspace-write" | "bypass";
export type BindingOrigin = "conversation" | "cwd";
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type WorkerRole = "review" | "execute" | "fast";
export type ReviewTarget = "plan" | "code";
export type BriefDetail = "compact" | "lean" | "full";
export type OnFailurePolicy = "report" | "diagnose_and_fix";
export type ReviewSessionMode = "paired" | "isolated" | "fresh";
export const LANE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export interface RoleFallbackSpec {
  worker?: string;
  model?: string;
  reasoning_effort?: ReasoningEffort;
  profile?: string;
  permission_mode?: PermissionMode;
}

export interface RoleModelSpec extends RoleFallbackSpec {
  fallback?: RoleFallbackSpec;
}

export interface RolePresetSpec {
  description?: string;
  aliases?: string[];
  roles: Partial<Record<WorkerRole, RoleModelSpec>>;
}

export interface RolesConfig {
  active_preset?: string;
  roles?: Partial<Record<WorkerRole, RoleModelSpec>>;
  presets?: Record<string, RolePresetSpec>;
}

export interface SessionRoutingState {
  preset?: string;
  roles?: Partial<Record<WorkerRole, RoleModelSpec>>;
  updated_at: string;
}

export interface RateLimitCooldownEntry {
  worker: string;
  model?: string;
  hit_at: string;
  expires_at: string;
  reason?: string;
}

export interface FallbackLaunchSpec {
  worker: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  permissionMode: PermissionMode;
  readOnly: boolean;
  networkAccess?: boolean;
  images?: string[];
  extraArgs: string[];
  useExistingBinding: boolean;
  forceFreshSession?: boolean;
}
export type JobPhase = "preparing" | "thinking" | "editing" | "testing" | "verifying" | "executing" | "reconnecting" | "responding" | "finalizing";
export type TurnUsageUnavailableReason = "previous_turn_missing_usage" | "no_usage_baseline" | "session_changed" | "usage_baseline_mismatch";

export interface TurnContract {
  acceptance_criteria?: string[];
  verify_commands?: string[];
  on_failure?: OnFailurePolicy;
}

export interface ContextPacket {
  goal?: string;
  decisions?: string[];
  constraints?: string[];
  files?: string[];
  verify_commands?: string[];
}

export type ReviewVerdict = "APPROVE" | "REQUEST_CHANGES" | "INCOMPLETE";
export interface ReviewFinding {
  severity: "critical" | "high" | "medium" | "low" | "info";
  file?: string;
  line?: number;
  issue: string;
  suggestion?: string;
  in_scope?: boolean;
}
export interface ReviewResult {
  verdict: ReviewVerdict;
  summary?: string;
  findings: ReviewFinding[];
  blocking_count?: number;
  parse_error?: string;
  finding_counts?: Record<ReviewFinding["severity"], number>;
  findings_truncated?: boolean;
  summary_truncated?: boolean;
  detail_hint?: string;
}
export interface ReviewScope {
  base_ref?: string;
  base_sha?: string;
  head_sha?: string;
  merge_base_sha?: string;
  scope_files?: string[];
  scope_files_count?: number;
}
export interface ConversationUsageStats {
  total_input_tokens: number;
  total_cached_input_tokens: number;
  total_output_tokens: number;
  cache_hit_rate: number | null;
  jobs_with_usage: number;
  jobs_missing_usage: number;
  by_session: Record<string, {
    input_tokens: number;
    cached_input_tokens: number;
    output_tokens: number;
    cache_hit_rate: number | null;
    jobs: number;
  }>;
}

/** Shared persisted evidence, also exposed by running and completed briefs. */
export interface TurnEvidence {
  phase?: JobPhase;
  reconnect_count?: number;
  last_error?: string;
  role?: WorkerRole;
  model?: string;
  reasoning_effort?: ReasoningEffort;
  fallback_from?: { worker: string; model?: string; job_id?: string };
  review_target?: ReviewTarget;
  allowed_paths?: string[];
  turn_baseline_ref?: string;
  review_scope?: ReviewScope;
  review_result?: ReviewResult;
  has_turn_diff?: boolean;
  has_reasoning?: boolean;
  reasoning_truncated?: boolean;
  turn_usage_unavailable_reason?: TurnUsageUnavailableReason;
  usage_delta_since_last_recorded?: TokenUsage;
  usage_delta_since_job_id?: string;
  warnings?: string[];
}

export type JobStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timed_out";

export type JobKind = "send" | "review";

export type ReviewMode = "pragmatic" | "adversarial" | "standard";

export type InspectSection =
  | "failed_commands"
  | "summary"
  | "last_message"
  | "events"
  | "stderr"
  | "prompt"
  | "reasoning"
  | "turn_diff"
  | "diff";

export interface TokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
}

export type ParsedEventKind =
  | "thread_started"
  | "turn_started"
  | "turn_completed"
  | "turn_failed"
  | "reasoning"
  | "command"
  | "mcp_tool_call"
  | "file_change"
  | "agent_message"
  | "error"
  | "warning"
  | "raw"
  | "unknown";

export interface ParsedEvent {
  kind: ParsedEventKind;
  timestamp: string;
  itemId?: string;
  sessionId?: string;
  usage?: TokenUsage;
  text?: string;
  command?: string;
  commandArgv?: string[];
  commandFromOutput?: boolean;
  isUpdate?: boolean;
  tool?: string;
  files?: string[];
  status?: string;
  exitCode?: number;
  raw?: unknown;
}

export interface GitEvidence {
  is_git_repo: boolean;
  branch?: string;
  changed_files?: string[];
  repo_dirty_count?: number;
  turn_diff_stat?: string;
  /** Net file changes between the pre-turn and post-turn workspace snapshots. */
  turn_changed_files?: string[];
  removed_untracked_files?: string[];
  edited_ignored_files?: string[];
  unexpected_changed_files?: string[];
  turn_baseline_ref?: string;
  diff_stat?: string;
  error?: string;
}

export interface AdoptedLineageEntry {
  conversation_id: string;
  max_timeline_sequence: number;
  adopted_at: string;
}

export interface HandoffReviewSummary {
  job_id: string;
  verdict?: ReviewVerdict;
  blocking_count?: number;
  summary?: string;
  findings?: Array<Pick<ReviewFinding, "severity" | "file" | "line" | "issue">>;
}

export interface HandoffPacket {
  goal?: string;
  next_steps?: string[];
  decisions?: string[];
  constraints?: string[];
  cwd: string;
  repo_root?: string;
  git?: {
    branch?: string;
    dirty_count?: number;
  };
  worker: string;
  session_id: string;
  review_worker?: string;
  review_session_id?: string;
  review_turn_count?: number;
  last_review_context_tokens?: number;
  last_review_turn_input_tokens?: number;
  recent_jobs: Array<{
    job_id: string;
    kind: JobKind;
    status: JobStatus;
    summary?: string;
    changed_files?: string[];
  }>;
  latest_review?: HandoffReviewSummary;
  untransferred_lanes?: string[];
}

export interface HandoffRecord {
  handoff_id: string;
  from_conversation_id: string;
  target_conversation_id?: string;
  cwd: string;
  repo_root?: string;
  worker: string;
  session_id: string;
  review_worker?: string;
  review_session_id?: string;
  latest_review_job_id?: string;
  review_turn_count?: number;
  last_review_context_tokens?: number;
  last_review_turn_input_tokens?: number;
  max_timeline_sequence: number;
  untransferred_lanes?: string[];
  packet: HandoffPacket;
  created_at: string;
  expires_at: string;
  adopted_at?: string;
  adopted_by?: string;
}

export interface SessionBinding {
  conversation_id: string;
  worker: string;
  session_id: string;
  cwd: string;
  turn_count: number;
  turn_high_water?: number;
  last_job_id: string;
  latest_job_id?: string;
  active_job_id?: string | null;
  review_session_id?: string;
  review_worker?: string;
  latest_review_job_id?: string;
  last_session_turn_job_id?: string;
  last_session_usage?: TokenUsage;
  last_session_usage_job_id?: string;
  last_permission_mode?: PermissionMode;
  last_network_access?: boolean;
  last_git_fingerprint?: string;
  last_git_head?: string;
  last_git_files?: string[];
  adopted_lineage?: AdoptedLineageEntry[];
  last_worker_context_tokens?: number;
  last_worker_context_session_id?: string;
  review_turn_count?: number;
  last_review_context_tokens?: number;
  last_review_turn_input_tokens?: number;
  created_at: string;
  updated_at: string;
}

export interface JobMeta extends TurnEvidence {
  verify_step?: string;
  workspace_root?: string;
  timeout_seconds?: number;
  idle_timeout_seconds?: number;
  job_id: string;
  worker: string;
  kind: JobKind;
  structured_review?: boolean;
  review_paths?: string[];
  review_session_mode?: ReviewSessionMode;
  isolated?: boolean;
  lane?: string;
  cwd: string;
  status: JobStatus;
  permission_mode: PermissionMode;
  binding_origin?: BindingOrigin;
  timeline_sequence?: number;
  conversation_id?: string;
  session_id?: string;
  parent_job_id?: string;
  turn_number: number;
  resumed_session?: boolean;
  read_only: boolean;
  created_at: string;
  updated_at: string;
  finished_at?: string;
  duration_ms?: number;
  exit_code?: number | null;
  signal?: string | null;
  error?: string;
  usage?: TokenUsage;
  turn_usage?: TokenUsage;
  session_usage?: TokenUsage;
  worker_context_tokens?: number;
  pid?: number;
  pid_identity?: string;
  pgid?: number;
  owner_pid?: number;
  owner_identity?: string;
  runner_pid?: number;
  runner_identity?: string;
  last_activity_at?: string;
  current_activity?: string;
  logs_truncated?: boolean;
}

export interface WorkerContextHygieneHint {
  worker: string;
  session_id: string;
  slot?: "execute" | "review";
  context_tokens?: number;
  threshold_tokens?: number;
  review_turn_count?: number;
  review_turn_input_tokens?: number;
  review_threshold_turns?: number;
  review_threshold_turn_input_tokens?: number;
  review_triggered_by?: Array<"turns" | "turn_input_tokens">;
  recommended_action: "new_session" | "fresh_session";
  message: string;
}

export interface ContextHygieneHint {
  host_input_tokens?: number;
  threshold_tokens?: number;
  recommended_action:
    | "handoff"
    | "new_worker_session"
    | "handoff_and_new_worker_session"
    | "fresh_session"
    | "handoff_and_fresh_session";
  message: string;
  worker_context?: WorkerContextHygieneHint;
  review_context?: WorkerContextHygieneHint;
}

export interface JobBrief extends TurnEvidence {
  job_id: string;
  worker: string;
  kind: JobKind;
  status: JobStatus;
  cwd: string;
  permission_mode?: PermissionMode;
  binding_origin?: BindingOrigin;
  timeline_sequence?: number;
  last_activity_at?: string;
  idle_seconds?: number;
  idle_timeout_seconds?: number;
  current_activity?: string;
  conversation_id?: string;
  session_id?: string;
  parent_job_id?: string;
  turn_number: number;
  resumed_session?: boolean;
  duration_ms: number;
  exit_code?: number | null;
  usage?: TokenUsage;
  turn_usage?: TokenUsage;
  session_usage?: TokenUsage;
  git_evidence?: GitEvidence;
  commands_run?: string[];
  recent_activity?: string[];
  stderr_tail?: string[];
  last_message?: string;
  last_message_truncated?: boolean;
  last_message_file?: string;
  logs_truncated?: boolean;
  errors?: string[];
  error?: string;
  takeover_command?: string;
  watch_command: string;
  await_command?: string;
  artifacts_dir: string;
  hint?: string;
  context_hygiene?: ContextHygieneHint;
}

export interface HistoryRow {
  job_id: string;
  worker: string;
  kind: JobKind;
  status: JobStatus;
  conversation_id?: string;
  session_id?: string;
  turn_number: number;
  timeline_sequence?: number;
  created_at: string;
  duration_ms?: number;
  permission_mode: PermissionMode;
  model?: string;
  reasoning_effort?: ReasoningEffort;
  usage?: TokenUsage;
  turn_usage?: TokenUsage;
  session_usage?: TokenUsage;
  turn_usage_unavailable_reason?: TurnUsageUnavailableReason;
  usage_delta_since_last_recorded?: TokenUsage;
  usage_delta_since_job_id?: string;
  review_verdict?: ReviewVerdict;
  has_turn_diff?: boolean;
  has_reasoning?: boolean;
  last_message_preview?: string;
}

export interface WorkerRunRequest {
  jobId: string;
  kind: JobKind;
  resume?: boolean;
  cwd: string;
  prompt: string;
  sessionId?: string;
  model?: string;
  permissionMode: PermissionMode;
  inheritedCodexConfig?: { sandbox_mode?: string; approval_policy?: string };
  networkAccess?: boolean;
  reasoningEffort?: ReasoningEffort;
  images?: string[];
  extraArgs: string[];
  env?: NodeJS.ProcessEnv;
}

export interface DriverExitResult {
  exitCode: number | null;
  signal: string | null;
  error?: string;
  pipeDrainTimedOut?: boolean;
}

export interface DriverCallbacks {
  onActivity?: () => void;
  onSpawned?: (pid: number | undefined, identity?: string | null) => void;
  onLineTruncated?: () => void;
  onStdoutLine: (line: string, truncated?: boolean) => void;
  onStderrChunk: (chunk: string) => void;
  onExit: (result: DriverExitResult) => void;
}

export interface WorkerCancelOptions {
  knownMembers?: Array<{ pid: number; identity: string }>;
}

export interface WorkerProcessRef {
  pid: number;
  identity?: string;
}

export interface WorkerHandle {
  readonly pid: number | undefined;
  cancel: (graceMs?: number, options?: WorkerCancelOptions) => boolean | void;
  forceKill?: (options?: WorkerCancelOptions) => boolean | void;
  disconnect?: () => void;
}

export interface DriverHealth {
  ok: boolean;
  worker: string;
  binPath?: string;
  version?: string;
  error?: string;
}

export interface DriverCapabilities {
  resume: boolean;
  readOnly: boolean;
  images?: boolean;
  model?: boolean;
  reasoningEffort?: boolean;
  requireTurnCompleted?: boolean;
  usageMode?: "cumulative" | "turn";
}

export interface WorkerDriver {
  readonly name: string;
  readonly capabilities?: DriverCapabilities;
  sanitizeReadOnlyArgs?: (args: string[]) => string[];
  validateRequest?: (req: WorkerRunRequest) => void;
  start(req: WorkerRunRequest, callbacks: DriverCallbacks): WorkerHandle;
  checkHealth(env?: NodeJS.ProcessEnv): Promise<DriverHealth>;
  takeoverCommand(sessionId: string, cwd?: string): string;
}

export interface AppConfig {
  waitDir?: string;
  defaultWorkspaceNetwork: boolean;
  detachJobs: boolean;
  codexBin: string;
  codebuddyBin?: string;
  agyBin?: string;
  runsDir: string;
  bindingsFile: string;
  guardDir?: string;
  handoffsDir?: string;
  rolesConfigFile?: string;
  maxLogBytes: number;
  workersFile?: string;
  workersJson?: string;
  defaultWorker: string;
  defaultPermissionMode: PermissionMode;
  extraArgs: string[];
  defaultWaitSeconds: number;
  maxWaitSeconds: number;
  defaultTimeoutSeconds: number;
  defaultIdleTimeoutSeconds: number;
  defaultModel?: string;
  maxBriefChars?: number;
  executorCharter?: string;
  contextWarnTokens?: number;
  workerContextWarnTokens?: number;
  reviewWarnTurns?: number;
  reviewWarnTurnInputTokens?: number;
  defaultDetail?: BriefDetail;
  waitQuietHb?: boolean;
}

export interface GuardDirectPatch {
  turn_key?: string;
  cwd?: string;
  allowed_files: string[];
  used_lines: number;
  max_lines: number;
  granted_by: "exit_plan_mode" | "worker_session";
  updated_at: string;
}

export interface GuardCloseoutWindow {
  send_job_id: string;
  turn_key?: string;
  cwd: string;
  touched_files: string[];
  used_lines: number;
  max_lines: number;
  exhausted?: boolean;
  opened_at: string;
}

export interface GuardCodeReviewGate {
  needs_review: boolean;
  send_job_id: string;
  cwd: string;
  repo_root?: string;
  changed_source_files: string[];
  stop_reminded_job_id?: string;
  updated_at: string;
}

export interface GuardReviewReworkState {
  review_job_id: string;
  cwd: string;
  repo_root?: string;
  blocking_count: number;
  updated_at: string;
}

export interface GuardReadBudgetState {
  turn_key?: string;
  calls: number;
  lines: number;
  unique_files: string[];
  updated_at: string;
}

export interface GuardTurnContextState {
  turn_key?: string;
  user_step_index?: number;
  turn_start_tokens: number;
  warned_delta?: boolean;
  updated_at: string;
}

export interface GuardContextHygieneState {
  last_warned_host_tokens?: number;
  last_warned_host_job_id?: string;
  last_warned_worker_tokens?: Record<string, number>;
  last_warned_worker_job_id?: Record<string, string>;
  last_warned_review_turns?: Record<string, number>;
  last_warned_review_turn_input_tokens?: Record<string, number>;
  evaluated_job_ids?: string[];
  updated_at: string;
}

export interface ConversationGuardState {
  conversation_id: string;
  turn_key?: string;
  direct_patch?: GuardDirectPatch;
  closeout_window?: GuardCloseoutWindow;
  code_review_gate?: GuardCodeReviewGate;
  session_routing?: SessionRoutingState;
  rate_limit_cooldowns?: Record<string, RateLimitCooldownEntry>;
  context_hygiene?: GuardContextHygieneState;
  review_rework_required?: GuardReviewReworkState;
  read_budget?: GuardReadBudgetState;
  turn_context_guard?: GuardTurnContextState;
  updated_at: string;
}
