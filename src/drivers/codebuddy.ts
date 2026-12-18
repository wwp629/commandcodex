import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { buildAugmentedEnv, resolveBinary } from "../config.js";
import type {
  DriverCallbacks,
  DriverCapabilities,
  DriverHealth,
  WorkerDriver,
  WorkerHandle,
  WorkerRunRequest,
} from "../types.js";
import { shellQuote } from "./shell-quote.js";
import { startSubprocess } from "./subprocess.js";

const execFileAsync = promisify(execFile);
export const CODEBUDDY_MAX_LINE_BYTES = 32 * 1024 * 1024;

const RESERVED_STRUCTURAL_RE =
  /^(?:-[prcVwvh]|--(?:print|output-format|input-format|resume|continue|session-id|fork-session|serve|acp|bg|background|worktree|version|help)(?:=|$))/;

const READ_ONLY_BOOLEAN_FLAGS = new Set([
  "-y",
  "--dangerously-skip-permissions",
  "--strict-mcp-config",
  "--multitask",
]);

const READ_ONLY_VALUE_FLAGS = new Set([
  "--permission-mode",
  "--subagent-permission-mode",
  "--tools",
  "--allowedTools",
  "--disallowedTools",
  "--dangerously-load-development-channels",
  "--mcp-config",
  "--settings",
  "--setting-sources",
  "--plugin-dir",
  "--add-dir",
  "--system-prompt",
  "--system-prompt-file",
  "--append-system-prompt",
  "--agent",
  "--agents",
]);

function scanCodeBuddyReadOnlyArgs(args: string[]): { safe: string[]; unsafeFlag?: string } {
  const safe: string[] = [];
  let unsafeFlag: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.includes("\0")) {
      unsafeFlag ??= "(null byte)";
      continue;
    }
    const flag = arg.split("=", 1)[0];
    if (READ_ONLY_VALUE_FLAGS.has(flag)) {
      unsafeFlag ??= flag;
      if (flag === arg && args[i + 1] !== undefined && !args[i + 1].startsWith("-")) i++;
      continue;
    }
    if (READ_ONLY_BOOLEAN_FLAGS.has(flag) || flag.startsWith("--dangerously-")) {
      unsafeFlag ??= flag;
      continue;
    }
    safe.push(arg);
  }
  return { safe, unsafeFlag };
}

/** Strip permission/tool overrides that cannot be trusted in read-only review mode. */
export function filterCodeBuddyReadOnlyArgs(args: string[]): string[] {
  return scanCodeBuddyReadOnlyArgs(args).safe;
}

/**
 * Build CodeBuddy CLI arguments (`codebuddy-lowmem -p --output-format stream-json`),
 * passing cwd via spawn and prompt via stdin.
 */
export function buildCodeBuddyArgs(req: WorkerRunRequest): string[] {
  if (req.permissionMode === "read-only" && req.networkAccess === true) {
    throw new Error("network_access is not allowed in read-only mode");
  }
  if (req.images?.length) {
    throw new Error('Worker "codebuddy" does not support image attachments');
  }
  for (const arg of req.extraArgs) {
    if (arg.includes("\0")) {
      throw new Error("Worker arguments and cwd must not contain null bytes");
    }
    if (arg === "--" || arg === "-" || RESERVED_STRUCTURAL_RE.test(arg)) {
      throw new Error(`Reserved structural extra_args flag: ${arg}`);
    }
  }
  if (req.permissionMode === "read-only" && req.extraArgs.length > 0) {
    const { unsafeFlag } = scanCodeBuddyReadOnlyArgs(req.extraArgs);
    if (unsafeFlag) {
      throw new Error(`Refusing unsafe extra_args in read-only mode: ${unsafeFlag}`);
    }
  }

  let hasModelArg = false;
  for (const arg of req.extraArgs) {
    const flag = arg.split("=", 1)[0];
    if (flag === "--model") {
      if (req.model || hasModelArg) {
        throw new Error("Duplicate CodeBuddy model selector: use only one of model or --model");
      }
      hasModelArg = true;
    }
  }

  const args = ["-p", "--output-format", "stream-json"];
  if (req.model) {
    args.push("--model", req.model);
  }
  if (req.reasoningEffort) {
    args.push("--effort", req.reasoningEffort);
  }
  args.push(...req.extraArgs);

  if (req.permissionMode === "read-only") {
    args.push("--permission-mode", "plan", "--disallowedTools", "Write,Edit,NotebookEdit");
  } else {
    args.push("--permission-mode", "bypassPermissions", "-y");
  }

  if (req.resume) {
    if (!req.sessionId?.trim()) {
      throw new Error("CodeBuddy resume requires a valid sessionId");
    }
    args.push("-r", req.sessionId);
  }

  return args;
}

/**
 * CodeBuddy CLI adapter preferring `codebuddy-lowmem` with automatic fallback to `codebuddy`.
 */
export class CodeBuddyExecDriver implements WorkerDriver {
  readonly name = "codebuddy";
  readonly capabilities: DriverCapabilities = {
    resume: true,
    readOnly: true,
    images: false,
    model: true,
    reasoningEffort: true,
    requireTurnCompleted: true,
    usageMode: "cumulative",
  };

  constructor(
    private readonly codebuddyBin = "codebuddy-lowmem",
    private readonly maxLineBytes = CODEBUDDY_MAX_LINE_BYTES,
  ) {}

  sanitizeReadOnlyArgs(args: string[]): string[] {
    return filterCodeBuddyReadOnlyArgs(args);
  }

  private resolveExecutable(env: NodeJS.ProcessEnv): string | undefined {
    const primary = resolveBinary(this.codebuddyBin, env.PATH);
    if (primary) return primary;
    if (this.codebuddyBin === "codebuddy-lowmem") {
      return resolveBinary("codebuddy", env.PATH);
    }
    return undefined;
  }

  validateRequest(req: WorkerRunRequest): void {
    const args = buildCodeBuddyArgs(req);
    if (req.cwd.includes("\0") || args.some((arg) => arg.includes("\0"))) {
      throw new Error("Worker arguments and cwd must not contain null bytes");
    }
  }

  start(req: WorkerRunRequest, callbacks: DriverCallbacks): WorkerHandle {
    const env = buildAugmentedEnv(req.env ?? process.env);
    const resolved = this.resolveExecutable(env) ?? this.codebuddyBin;
    const args = buildCodeBuddyArgs(req);
    return startSubprocess({
      executable: resolved,
      args,
      cwd: req.cwd,
      env,
      prompt: req.prompt,
      maxLineBytes: this.maxLineBytes,
      workerLabel: "codebuddy",
      skipBlankLines: true,
    }, callbacks);
  }

  async checkHealth(baseEnv: NodeJS.ProcessEnv = process.env): Promise<DriverHealth> {
    const env = buildAugmentedEnv(baseEnv);
    const binPath = this.resolveExecutable(env);
    if (!binPath) {
      return {
        ok: false,
        worker: this.name,
        error: `CodeBuddy executable "${this.codebuddyBin}" not found in PATH`,
      };
    }

    try {
      const { stdout, stderr } = await execFileAsync(binPath, ["--version"], {
        env,
        timeout: 5000,
      });
      const version = (stdout || stderr).trim();
      return {
        ok: true,
        worker: this.name,
        binPath,
        version: version || "unknown",
      };
    } catch (err) {
      return {
        ok: false,
        worker: this.name,
        binPath,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  takeoverCommand(sessionId: string, cwd?: string): string {
    const takeoverBin =
      this.codebuddyBin === "codebuddy-lowmem" ||
      this.codebuddyBin.endsWith(`${path.sep}codebuddy-lowmem`) ||
      this.codebuddyBin.endsWith("/codebuddy-lowmem")
        ? "codebuddy"
        : this.codebuddyBin;
    const command = `${shellQuote(takeoverBin)} -r ${shellQuote(sessionId)}`;
    return cwd ? `cd ${shellQuote(cwd)} && ${command}` : command;
  }
}
