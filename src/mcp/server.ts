import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createProgressReporter } from "./progress.js";
import type { JobManager } from "../jobs/manager.js";
import { projectBriefForMcp, serializeMcpPayload } from "../jobs/projection.js";

function okResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: serializeMcpPayload(payload),
      },
    ],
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
  .describe("Optional Codex reasoning effort override; omit by default to inherit ~/.codex/config.toml.");
const contextPacketSchema = opt(z.object({
  goal: opt(z.string()), decisions: opt(z.array(z.string())),
  constraints: opt(z.array(z.string())).describe("Hard repo/toolchain constraints (e.g. local binaries ./node_modules/.bin/*, writable temp env vars like TMPDIR/ROS_LOG_DIR, banned offline-hanging package managers)."),
  files: opt(z.array(z.string())), verify_commands: opt(z.array(z.string())),
})).describe("Bounded context handoff injected only when creating a fresh worker session; include known local toolchain/env quirks on Turn 1.");

const imagesSchema = opt(z.array(z.string().trim().min(1)))
  .describe("Optional local image file paths (e.g. Playwright screenshots or design mockups) attached to the Codex turn via --image.");

const timeoutSecondsSchema = (description: string) =>
  opt(z.union([z.literal(0), z.number().min(10).max(86400)])).describe(description);

const permissionModeSchema = opt(z.enum(["inherit", "read-only", "workspace-write", "bypass"]))
  .describe(
    "Permission preset: omit or use 'inherit' (default, respects ~/.codex/config.toml such as full access), 'read-only', 'workspace-write', or 'bypass' (explicit full access).",
  );

/**
 * Create and configure the commandcodex MCP server with 7 1:1 paired-copilot tools.
 * IMPORTANT: Never log to process.stdout; stdio transport owns stdout exclusively.
 */
export function createMcpServer(jobManager: JobManager): McpServer {
  const server = new McpServer({
    name: "commandcodex",
    version: "2.0.0",
  });

  server.tool(
    "worker_send",
    "Send a message or task to this Antigravity conversation's 1:1 paired Codex CLI session. " +
      "Automatically starts and binds a fresh worker session on the first turn, and automatically resumes that same bound session on every subsequent turn (including after `agy -c` / `agy -r`). " +
      "Waits up to wait_seconds (default from config, normally 45s), then returns running status with await_command.",
    {
      detail: opt(z.enum(["compact", "full"])),
      network_access: opt(z.boolean()).describe("Workspace-write network override: true enables loopback AND general network; false explicitly disables network, overriding CLI config/extra_args; omit to inherit CLI config unless COMMANDCODEX_WORKSPACE_NETWORK enables it. Filesystem writes stay restricted. Read-only rejects true. With network disabled, 127.0.0.1 listeners fail with EPERM."),
      context_packet: contextPacketSchema,
      acceptance_criteria: opt(z.array(z.string().trim().min(1)))
        .describe("Per-turn hard acceptance criteria injected on both fresh and resumed turns (e.g. 'movedF1 === 1.0')."),
      verify_commands: opt(z.array(z.string().min(1).refine((s) => s.trim().length > 0, "must not be empty")))
        .describe("Per-turn verification commands the worker must run and report exact pass/fail results for."),
      on_failure: opt(z.enum(["report", "diagnose_and_fix"]))
        .describe("Per-turn failure handling: 'report' stops speculative edits and reports concrete root-cause evidence; 'diagnose_and_fix' diagnoses root cause and iteratively fixes within allowed_paths (up to 3 focused attempts)."),
      reasoning_effort: reasoningEffortSchema,
      images: imagesSchema,
      allowed_paths: opt(z.array(z.string().trim().min(1))).describe("Advisory paths relative to cwd (repo-root-prefixed paths also accepted); unexpected changes are reported without reverting files."),
      message: z
        .string()
        .min(1)
        .describe("Clear instruction, architecture guidance, or review feedback for the paired worker."),
      cwd: z.string().min(1).describe("Target repository or working directory path."),
      conversation_id: opt(z.string())
        .describe("Current Antigravity conversation ID (auto-injected by PreToolUse hook; pass explicitly if available)."),
      new_session: opt(z.boolean())
        .describe("Set true ONLY to discard the current paired binding and start a brand new worker session."),
      worker: opt(z.string()).describe("Worker driver name (default: 'codex')."),
      model: opt(z.string()).describe("Optional model override."),
      permission_mode: permissionModeSchema,
      extra_args: opt(z.array(z.string()))
        .describe("Optional pass-through CLI flags appended to the worker command."),
      wait_seconds: opt(z.number().min(0).max(300))
        .describe("Max seconds to wait (default from config, normally 45s; COMMANDCODEX_MAX_WAIT_SECONDS defaults to 55, configurable 5..300)."),
      timeout_seconds: timeoutSecondsSchema(
        "Hard execution timeout in seconds (0 disables the wall-clock timeout; otherwise 10..86400, default 3600).",
      ),
      idle_timeout_seconds: timeoutSecondsSchema(
        "Inactivity timeout in seconds (0 disables, default; otherwise 10..86400, e.g. 600 for automatic hang-kill).",
      ),
      async: opt(z.boolean()).describe("Return immediately after launch with running status and await_command (equivalent to wait_seconds=0; recommended for medium/large tasks)."),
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
          newSession: args.new_session,
          worker: args.worker,
          model: args.model,
          permissionMode: args.permission_mode,
          networkAccess: args.network_access,
          extraArgs: args.extra_args,
          waitSeconds: args.wait_seconds,
          async: args.async,
          timeoutSeconds: args.timeout_seconds,
          idleTimeoutSeconds: args.idle_timeout_seconds,
        });
        return okResult(projectBriefForMcp(brief, args.detail ?? "compact"));
      } catch (err) {
        return errResult(err);
      } finally { await progress.close(); }
    },
  );

  server.tool(
    "worker_review",
    "Run a read-only code review (default: skeptical adversarial review). " +
      "By default, reuses this conversation's bound paired session so the worker doesn't waste tokens re-reading the entire codebase; set fresh_session=true for a cold blind review.",
    {
      detail: opt(z.enum(["compact", "full"])),
      base_ref: opt(z.string().trim().min(1)).describe("Git base ref resolved to pinned commits; review includes branch changes and current dirty files."),
      reasoning_effort: reasoningEffortSchema,
      images: imagesSchema,
      structured: opt(z.boolean()).describe("Request and validate a trailing JSON review verdict: APPROVE, REQUEST_CHANGES, or INCOMPLETE (default true; malformed/missing JSON or non-completed runs become INCOMPLETE — treat a review as passed ONLY when status === 'completed' and review_result.verdict === 'APPROVE')."),
      cwd: z.string().min(1).describe("Target repository directory to review."),
      conversation_id: opt(z.string())
        .describe("Current Antigravity conversation ID (auto-injected by hook)."),
      fresh_session: opt(z.boolean())
        .describe("Set true to run an isolated cold review without reusing or altering the paired session."),
      mode: opt(z.enum(["adversarial", "standard"]))
        .describe("Review rigor: 'adversarial' (default) or 'standard'."),
      scope_hint: opt(z.string())
        .describe("What to inspect, e.g. 'uncommitted changes', 'diff against main', or commit SHA."),
      focus: opt(z.string())
        .describe("Optional specific concerns, files, or invariants to focus on."),
      worker: opt(z.string()).describe("Worker driver name (default: 'codex')."),
      model: opt(z.string()).describe("Optional model override."),
      extra_args: opt(z.array(z.string())).describe("Optional pass-through CLI flags."),
      timeout_seconds: timeoutSecondsSchema(
        "Hard execution timeout in seconds (0 disables the wall-clock timeout; otherwise 10..86400, default 3600).",
      ),
      idle_timeout_seconds: timeoutSecondsSchema(
        "Inactivity timeout in seconds (0 disables, default; otherwise 10..86400, e.g. 600 for automatic hang-kill).",
      ),
      async: opt(z.boolean()).describe("Return immediately after launch with running status and await_command (equivalent to wait_seconds=0; recommended for medium/large tasks)."),
      wait_seconds: opt(z.number().min(0).max(300))
        .describe("Max seconds to wait (default from config, normally 45s; capped by COMMANDCODEX_MAX_WAIT_SECONDS)."),
    },
    async (args, extra) => {
      const progress = createProgressReporter(extra);
      try {
        const brief = await jobManager.review({
          cwd: args.cwd,
          baseRef: args.base_ref,
          reasoningEffort: args.reasoning_effort,
          images: args.images,
          structured: args.structured,
          onProgress: progress.onProgress,
          conversationId: args.conversation_id,
          freshSession: args.fresh_session,
          mode: args.mode,
          scopeHint: args.scope_hint,
          focus: args.focus,
          worker: args.worker,
          model: args.model,
          extraArgs: args.extra_args,
          waitSeconds: args.wait_seconds,
          async: args.async,
          timeoutSeconds: args.timeout_seconds,
          idleTimeoutSeconds: args.idle_timeout_seconds,
        });
        return okResult(projectBriefForMcp(brief, args.detail ?? "compact"));
      } catch (err) {
        return errResult(err);
      } finally { await progress.close(); }
    },
  );

  server.tool(
    "worker_session",
    "Inspect, reset, or manually bind the 1:1 Antigravity conversation <-> worker session mapping.",
    {
      verbose: opt(z.boolean()).describe("Return full briefs for history instead of compact rows (default false)."),
      action: z
        .enum(["get", "reset", "bind", "list", "history"])
        .describe("'get' current binding, 'reset' to unbind and start fresh next turn, 'bind' an existing session_id, 'list' all bindings, or 'history' for paginated conversation turns (including reviews and prior sessions)."),
      conversation_id: opt(z.string())
        .describe("Current Antigravity conversation ID (auto-injected by hook)."),
      session_id: opt(z.string())
        .describe("Existing worker session_id to bind (required when action='bind')."),
      cwd: opt(z.string())
        .describe("Workspace directory path (required when action='bind', optional fallback for 'get'/'reset')."),
      worker: opt(z.string()).describe("Worker driver name (default: 'codex')."),
      limit: opt(z.number().int().min(1).max(200)).describe("History page size (default 20)."),
      offset: opt(z.number().int().min(0)).describe("History offset, newest first (default 0)."),
    },
    async (args) => {
      try {
        const res = jobManager.session({
          action: args.action,
          verbose: args.verbose,
          limit: args.limit,
          offset: args.offset,
          conversationId: args.conversation_id,
          sessionId: args.session_id,
          cwd: args.cwd,
          worker: args.worker,
        });
        return okResult(res);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_wait",
    "Wait for the paired Codex turn (default from config, normally 45s), or use await_command for background completion wakeup.",
    {
      detail: opt(z.enum(["compact", "full"])),
      job_id: opt(z.string())
        .describe("The job_id returned by an earlier deferred call; omit to infer from conversation_id."),
      conversation_id: opt(z.string())
        .describe("Current Antigravity conversation ID (auto-injected by hook)."),
      wait_seconds: opt(z.number().min(1).max(300))
        .describe("Max seconds to wait (default from config, normally 45s; capped by COMMANDCODEX_MAX_WAIT_SECONDS)."),
    },
    async (args, extra) => {
      const progress = createProgressReporter(extra);
      try {
        const brief = await jobManager.wait(
          args.job_id,
          args.wait_seconds,
          args.conversation_id,
          progress.onProgress,
        );
        return okResult(projectBriefForMcp(brief, args.detail ?? "compact"));
      } catch (err) {
        return errResult(err);
      } finally { await progress.close(); }
    },
  );

  server.tool(
    "worker_status",
    "Check non-blocking status of a job_id, or view the current conversation's bound session + recent jobs.",
    {
      detail: opt(z.enum(["compact", "full"])),
      job_id: opt(z.string()).describe("Specific job_id to inspect; omit to list recent jobs and binding."),
      conversation_id: opt(z.string())
        .describe("Current Antigravity conversation ID (auto-injected by hook)."),
      limit: opt(z.number().int().min(1).max(50))
        .describe("Number of recent jobs to return when job_id is omitted (default 10)."),
    },
    async (args) => {
      try {
        const res = jobManager.status(
          args.job_id,
          args.limit ?? 10,
          args.conversation_id,
        );
        return okResult("jobs" in res
          ? { ...res, jobs: res.jobs.map((brief) => projectBriefForMcp(brief, args.detail ?? "compact", { listRow: true })) }
          : projectBriefForMcp(res, args.detail ?? "compact"));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_cancel",
    "Terminate a running background worker turn process group and mark the job cancelled.",
    {
      detail: opt(z.enum(["compact", "full"])),
      job_id: opt(z.string())
        .describe("The job_id to cancel; omit to cancel the active turn for conversation_id."),
      conversation_id: opt(z.string())
        .describe("Current Antigravity conversation ID (auto-injected by hook)."),
    },
    async (args) => {
      try {
        const brief = await jobManager.cancel(args.job_id, args.conversation_id);
        return okResult(projectBriefForMcp(brief, args.detail ?? "compact"));
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.tool(
    "worker_inspect",
    "Inspect persisted raw artifacts or full git diff for a job without polluting normal briefs.",
    {
      job_id: z.string().min(1).describe("Target job_id."),
      conversation_id: opt(z.string()).describe("Current Antigravity conversation ID (auto-injected by hook)."),
      section: z
        .enum(["summary", "last_message", "events", "stderr", "prompt", "diff", "reasoning", "turn_diff", "failed_commands"])
        .describe("Which artifact or diff to read."),
      tail_lines: opt(z.number().int().min(1).max(1000))
        .describe("Optional trailing lines to read (useful for events/stderr)."),
      offset: opt(z.number().int().min(0))
        .describe("Character offset for paginated reading of large artifacts (default 0)."),
      max_chars: opt(z.number().int().min(500).max(200000))
        .describe("Maximum characters to return (default 20000)."),
    },
    async (args) => {
      try {
        const data = await jobManager.inspect(args.job_id, args.section, {
          tailLines: args.tail_lines,
          offset: args.offset,
          conversationId: args.conversation_id,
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
