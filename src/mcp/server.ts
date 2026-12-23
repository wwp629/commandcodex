import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { LANE_PATTERN } from "../types.js";
import { createProgressReporter } from "./progress.js";
import type { JobManager } from "../jobs/manager.js";
import { projectBriefForMcp, projectStatusList, serializeMcpPayload } from "../jobs/projection.js";

const DEFAULT_BUILD_STAMP_PATH = fileURLToPath(import.meta.url);
const STALE_MCP_NOTICE =
  "Installed commandcodex build changed after this MCP server started; start a new conversation or reconnect MCP to load the latest code.";

function createStaleBuildChecker(stampPath: string, checkIntervalMs: number): () => boolean {
  const readStamp = () => {
    try {
      const stat = fs.statSync(stampPath);
      return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch {
      return undefined;
    }
  };
  const bootStamp = readStamp();
  if (!bootStamp) return () => false;

  let stale = false;
  let lastCheckedAt = Date.now();
  return () => {
    if (stale) return true;
    const now = Date.now();
    if (checkIntervalMs > 0 && now - lastCheckedAt < checkIntervalMs) return false;
    lastCheckedAt = now;
    const currentStamp = readStamp();
    if (currentStamp !== undefined && currentStamp !== bootStamp) {
      stale = true;
    }
    return stale;
  };
}

function attachStaleNotice(payload: unknown, isStale: boolean): unknown {
  if (!isStale || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  return {
    ...payload,
    stale_mcp_server: true,
    mcp_restart_notice: STALE_MCP_NOTICE,
  };
}

function errResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: serializeMcpPayload({ error: message }),
      },
    ],
  };
}

const opt = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => (value === null ? undefined : value), schema.optional());

const reasoningEffortSchema = opt(z.enum(["low", "medium", "high", "xhigh", "max"]))
  .describe("Omit to inherit Codex configuration.");
const contextPacketSchema = opt(z.object({
  goal: opt(z.string()), decisions: opt(z.array(z.string())),
  constraints: opt(z.array(z.string())).describe("Repo, toolchain and environment constraints."),
  files: opt(z.array(z.string())), verify_commands: opt(z.array(z.string())),
})).describe("Bounded handoff for fresh sessions only.");

const imagesSchema = opt(z.array(z.string().trim().min(1)))
  .describe("Local image paths (--image).");

const timeoutSecondsSchema = (description: string) =>
  opt(z.union([z.literal(0), z.number().min(10).max(86400)])).describe(description);

const permissionModeSchema = opt(z.enum(["inherit", "read-only", "workspace-write", "bypass"]))
  .describe("Default inherit follows CLI config. Bypass grants full access.");
const conversationIdSchema = opt(z.string()).describe("Injected by hook.");
const laneSchema = opt(z.string().regex(LANE_PATTERN)).describe("Named worktree lane (max 4 concurrent).");
const detailSchema = opt(z.enum(["compact", "lean", "full"]));
const workerSchema = opt(z.string()).describe("Worker override (defaults to role config or codex).");
const waitDescription = "Seconds (config, usually 45). COMMANDCODEX_MAX_WAIT_SECONDS caps at 55 by default (5..300).";
const launchOptions = {
  worker: workerSchema,
  role: opt(z.enum(["review", "execute", "fast"])).describe("Role slot from ~/.commandcodex/config.json."),
  model: opt(z.string()).describe("Model override."),
  extra_args: opt(z.array(z.string())).describe("Extra CLI flags."),
  timeout_seconds: timeoutSecondsSchema("Wall time in seconds (default 3600, 0 disables)."),
  idle_timeout_seconds: timeoutSecondsSchema("Idle seconds (default 0, disabled)."),
  async: opt(z.boolean()).describe("Return running with await_command after launch (=wait_seconds:0)."),
  wait_seconds: opt(z.number().min(0).max(300)).describe(waitDescription),
};

/**
 * Create and configure the commandcodex MCP server with 7 1:1 paired-copilot tools.
 * IMPORTANT: Never log to process.stdout; stdio transport owns stdout exclusively.
 */
export function createMcpServer(jobManager: JobManager): McpServer {
  const stampPath = process.env.COMMANDCODEX_MCP_BUILD_STAMP_FILE || DEFAULT_BUILD_STAMP_PATH;
  const intervalRaw = Number(process.env.COMMANDCODEX_MCP_BUILD_CHECK_MS ?? 2000);
  const checkIntervalMs = Number.isFinite(intervalRaw) && intervalRaw >= 0 ? intervalRaw : 2000;
  const isStaleBuild = createStaleBuildChecker(stampPath, checkIntervalMs);
  const okResult = (payload: unknown) => ({
    content: [
      {
        type: "text" as const,
        text: serializeMcpPayload(attachStaleNotice(payload, isStaleBuild())),
      },
    ],
  });

  const server = new McpServer({
    name: "commandcodex",
    version: "2.0.0",
  });

  server.tool(
    "worker_send",
    "Start or resume this conversation's paired worker, including after agy -c/-r. On wait expiry return running with await_command.",
    {
      detail: detailSchema,
      network_access: opt(z.boolean()).describe("Workspace-write: true enables general network + loopback, false overrides CLI flags/config (bind EPERM). Omit to inherit unless COMMANDCODEX_WORKSPACE_NETWORK enables it. Writes stay restricted. Read-only rejects true."),
      context_packet: contextPacketSchema,
      acceptance_criteria: opt(z.array(z.string().trim().min(1)))
        .describe("Required checks on this turn, including resumes."),
      verify_commands: opt(z.array(z.string().min(1).refine((s) => s.trim().length > 0, "must not be empty")))
        .describe("Run this turn and report exact pass/fail results."),
      on_failure: opt(z.enum(["report", "diagnose_and_fix"]))
        .describe("report: stop edits and give cause/evidence. diagnose_and_fix: up to 3 fixes within allowed_paths."),
      reasoning_effort: reasoningEffortSchema,
      images: imagesSchema,
      allowed_paths: opt(z.array(z.string().trim().min(1))).describe("Advisory cwd or repo-root paths. [] forbids edits. Report unexpected changes without reverting."),
      message: z.string().min(1).describe("Task or feedback."),
      cwd: z.string().min(1).describe("Working directory."),
      conversation_id: conversationIdSchema,
      lane: laneSchema,
      new_session: opt(z.boolean())
        .describe("Discard pairing and start fresh."),
      isolated: opt(z.boolean()).describe("One-off read-only task. Leaves pairing untouched."),
      permission_mode: permissionModeSchema,
      ...launchOptions,
    },
    async (args, extra) => {
      const progress = createProgressReporter(extra);
      try {
        const brief = await jobManager.send({
          message: args.message,
          contextPacket: args.context_packet,
          acceptanceCriteria: args.acceptance_criteria,
          verifyCommands: args.verify_commands,
          onFailure: args.on_failure,
          reasoningEffort: args.reasoning_effort,
          images: args.images,
          allowedPaths: args.allowed_paths,
          onProgress: progress.onProgress,
          cwd: args.cwd,
          conversationId: args.conversation_id,
          lane: args.lane,
          isolated: args.isolated,
          newSession: args.new_session,
          worker: args.worker,
          role: args.role,
          model: args.model,
          permissionMode: args.permission_mode,
          networkAccess: args.network_access,
          extraArgs: args.extra_args,
          waitSeconds: args.wait_seconds,
          async: args.async,
          timeoutSeconds: args.timeout_seconds,
          idleTimeoutSeconds: args.idle_timeout_seconds,
        });
        return okResult(projectBriefForMcp(brief, args.detail ?? jobManager.defaultBriefDetail()));
      } catch (err) {
        return errResult(err);
      } finally { await progress.close(); }
    },
  );

  server.tool(
    "worker_review",
    "Read-only review using the paired session by default.",
    {
      detail: detailSchema,
      base_ref: opt(z.string().trim().min(1)).describe("Pin Git base for branch + dirty changes."),
      target: opt(z.enum(["plan", "code"])).describe("Review target: plan or code (default code)."),
      plan: opt(z.string().trim().min(1)).describe("Implementation plan text when target=plan."),
      non_goals: opt(z.array(z.string().trim().min(1))).describe("Out-of-scope items excluded from review."),
      paths: opt(z.array(z.string().trim().min(1))).describe("Restrict review scope to these paths."),
      reasoning_effort: reasoningEffortSchema,
      images: imagesSchema,
      structured: opt(z.boolean()).describe("Validate JSON (default true). Missing/invalid JSON or unfinished job yields INCOMPLETE. Pass when status=completed and (verdict=APPROVE or blocking_count=0)."),
      cwd: z.string().min(1).describe("Repository directory."),
      conversation_id: conversationIdSchema,
      lane: laneSchema,
      fresh_session: opt(z.boolean()).describe("Cold review preserving the paired session."),
      session_mode: opt(z.enum(["paired", "isolated", "fresh"])).describe("Paired by default, isolated reuses a reviewer, fresh_session=true forces fresh."),
      previous_review_job: opt(z.string().regex(/^[a-zA-Z0-9_-]+$/)).describe("Recheck findings from a completed review in this conversation and lane."),
      mode: opt(z.enum(["pragmatic", "adversarial", "standard"])).describe("Default pragmatic."),
      scope_hint: opt(z.string()).describe("Changes or commit to inspect."),
      focus: opt(z.string()).describe("Concerns, paths or invariants."),
      ...launchOptions,
    },
    async (args, extra) => {
      const progress = createProgressReporter(extra);
      try {
        const brief = await jobManager.review({
          cwd: args.cwd,
          baseRef: args.base_ref,
          target: args.target,
          plan: args.plan,
          nonGoals: args.non_goals,
          paths: args.paths,
          reasoningEffort: args.reasoning_effort,
          images: args.images,
          structured: args.structured,
          onProgress: progress.onProgress,
          conversationId: args.conversation_id,
          lane: args.lane,
          sessionMode: args.session_mode,
          previousReviewJob: args.previous_review_job,
          freshSession: args.fresh_session,
          mode: args.mode,
          scopeHint: args.scope_hint,
          focus: args.focus,
          worker: args.worker,
          role: args.role,
          model: args.model,
          extraArgs: args.extra_args,
          waitSeconds: args.wait_seconds,
          async: args.async,
          timeoutSeconds: args.timeout_seconds,
          idleTimeoutSeconds: args.idle_timeout_seconds,
        });
        return okResult(projectBriefForMcp(brief, args.detail ?? jobManager.defaultBriefDetail()));
      } catch (err) {
        return errResult(err);
      } finally { await progress.close(); }
    },
  );

  server.tool(
    "worker_session",
    "Manage conversation and worker pairings.",
    {
      verbose: opt(z.boolean()).describe("Full history briefs (default false)."),
      action: z
        .enum(["get", "reset", "bind", "list", "history", "direct_patch", "route", "handoff", "adopt"])
        .describe("Get current, reset for fresh start, bind session, list all, page history, grant a direct_patch ticket for 1-2 source files, switch session/global role routing, or handoff/adopt a session across conversations."),
      conversation_id: conversationIdSchema,
      lane: laneSchema,
      session_id: opt(z.string()).describe("Required for bind."),
      cwd: opt(z.string()).describe("Required for bind/direct_patch, fallback for get/reset/route/handoff/adopt."),
      paths: opt(z.array(z.string().trim().min(1))).describe("Exact source file paths (1-2) for action=direct_patch."),
      worker: workerSchema,
      scope: opt(z.enum(["session", "global"])).describe("Routing scope for action=route (default session)."),
      preset: opt(z.string().trim().min(1)).describe("Preset name or alias (e.g., daily, deep, codex, 日常档, 攻坚档) for action=route."),
      target_role: opt(z.enum(["review", "execute", "fast"])).describe("Role slot to override for action=route."),
      model: opt(z.string().trim().min(1)).describe("Model override for action=route target_role."),
      reasoning_effort: reasoningEffortSchema,
      permission_mode: permissionModeSchema,
      profile: opt(z.string().trim().min(1)).describe("Profile override for action=route target_role."),
      fallback_worker: opt(z.string().trim().min(1)).describe("Fallback worker for action=route target_role."),
      fallback_model: opt(z.string().trim().min(1)).describe("Fallback model for action=route target_role."),
      fallback_reasoning_effort: reasoningEffortSchema,
      fallback_permission_mode: permissionModeSchema,
      clear_fallback: opt(z.boolean()).describe("Remove fallback from target_role in action=route."),
      clear: opt(z.boolean()).describe("Clear session routing override to restore global defaults (scope=session)."),
      goal: opt(z.string()).describe("Optional current goal summary for action=handoff."),
      next_steps: opt(z.array(z.string().trim().min(1))).describe("Optional next steps for action=handoff."),
      decisions: opt(z.array(z.string().trim().min(1))).describe("Optional key decisions for action=handoff."),
      constraints: opt(z.array(z.string().trim().min(1))).describe("Optional constraints for action=handoff."),
      handoff_id: opt(z.string().trim().min(1)).describe("Handoff snapshot ID to adopt for action=adopt."),
      from_conversation_id: opt(z.string().trim().min(1)).describe("Source conversation ID to adopt from for action=adopt."),
      force: opt(z.boolean()).describe("Replace an existing idle target binding during action=adopt."),
      limit: opt(z.number().int().min(1).max(200)).describe("History size (default 20)."),
      offset: opt(z.number().int().min(0)).describe("Newest first (default 0)."),
    },
    async (args) => {
      try {
        const res = jobManager.session({
          action: args.action,
          verbose: args.verbose,
          limit: args.limit,
          offset: args.offset,
          conversationId: args.conversation_id,
          lane: args.lane,
          sessionId: args.session_id,
          cwd: args.cwd,
          paths: args.paths,
          worker: args.worker,
          scope: args.scope,
          preset: args.preset,
          targetRole: args.target_role,
          model: args.model,
          reasoningEffort: args.reasoning_effort,
          permissionMode: args.permission_mode,
          profile: args.profile,
          fallbackWorker: args.fallback_worker,
          fallbackModel: args.fallback_model,
          fallbackReasoningEffort: args.fallback_reasoning_effort,
          fallbackPermissionMode: args.fallback_permission_mode,
          clearFallback: args.clear_fallback,
          clear: args.clear,
          goal: args.goal,
          nextSteps: args.next_steps,
          decisions: args.decisions,
          constraints: args.constraints,
          handoffId: args.handoff_id,
          fromConversationId: args.from_conversation_id,
          force: args.force,
        });
        return okResult(res);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_wait",
    "Wait for a turn or use await_command for background wakeup.",
    {
      detail: detailSchema,
      job_id: opt(z.string()).describe("Omit to infer from conversation."),
      conversation_id: conversationIdSchema,
      lane: laneSchema,
      wait_seconds: opt(z.number().min(1).max(300)).describe(waitDescription),
    },
    async (args, extra) => {
      const progress = createProgressReporter(extra);
      try {
        const brief = await jobManager.wait(
          args.job_id,
          args.wait_seconds,
          args.conversation_id,
          progress.onProgress,
          args.lane,
        );
        return okResult(projectBriefForMcp(brief, args.detail ?? jobManager.defaultBriefDetail()));
      } catch (err) {
        return errResult(err);
      } finally { await progress.close(); }
    },
  );

  server.tool(
    "worker_status",
    "Check job status without waiting.",
    {
      detail: detailSchema,
      job_id: opt(z.string()).describe("Omit for pairing and recent jobs."),
      conversation_id: conversationIdSchema,
      lane: laneSchema,
      limit: opt(z.number().int().min(1).max(50)).describe("Recent jobs (default 10)."),
    },
    async (args) => {
      try {
        const res = jobManager.status(
          args.job_id,
          args.limit ?? 10,
          args.conversation_id,
          args.lane,
        );
        const effectiveDetail = args.detail ?? jobManager.defaultBriefDetail();
        return okResult("jobs" in res
          ? projectStatusList(res, effectiveDetail)
          : projectBriefForMcp(res, effectiveDetail));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_cancel",
    "Terminate the process group and mark cancelled.",
    {
      detail: detailSchema,
      job_id: opt(z.string()).describe("Omit for this conversation's active turn."),
      conversation_id: conversationIdSchema,
      lane: laneSchema,
    },
    async (args) => {
      try {
        const brief = await jobManager.cancel(args.job_id, args.conversation_id, args.lane);
        return okResult(projectBriefForMcp(brief, args.detail ?? jobManager.defaultBriefDetail()));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_inspect",
    "Read raw job artifacts or Git diff.",
    {
      job_id: z.string().min(1),
      conversation_id: conversationIdSchema,
      lane: laneSchema,
      section: z
        .enum(["summary", "last_message", "events", "stderr", "prompt", "diff", "reasoning", "turn_diff", "failed_commands"]),
      tail_lines: opt(z.number().int().min(1).max(1000)).describe("Read last N lines."),
      offset: opt(z.number().int().min(0)).describe("Character offset (default 0)."),
      max_chars: opt(z.number().int().min(500).max(200000)).describe("Character limit (default 20000)."),
    },
    async (args) => {
      try {
        const data = await jobManager.inspect(args.job_id, args.section, {
          tailLines: args.tail_lines,
          offset: args.offset,
          conversationId: args.conversation_id,
          lane: args.lane,
          maxChars: args.max_chars,
        });
        return okResult(data);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  return server;
}

/**
 * Start the MCP stdio transport and wire graceful shutdown on signals.
 */
export async function runMcpStdioServer(jobManager: JobManager): Promise<void> {
  const server = createMcpServer(jobManager);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await jobManager.shutdown();
    await server.close().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.stdin.once("end", () => void shutdown());
  process.stdin.once("close", () => void shutdown());

  await server.connect(transport);
}
