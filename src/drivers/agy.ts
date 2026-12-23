import { execFile } from "node:child_process";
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
export const AGY_MAX_LINE_BYTES = 32 * 1024 * 1024;

const RESERVED_STRUCTURAL_RE =
  /^(?:-[prchv]|--(?:print|resume|continue|conversation|output-format|input-format|no-server|server|hub|acp|version|help)(?:=|$))/;

const READ_ONLY_BOOLEAN_FLAGS = new Set([
  "--dangerously-skip-permissions",
  "--sandbox",
]);

const READ_ONLY_VALUE_FLAGS = new Set([
  "--mode",
  "--settings",
  "--add-dir",
  "--agent",
]);

function scanAgyReadOnlyArgs(args: string[]): { safe: string[]; unsafeFlag?: string } {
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

/** Strip mode/permission overrides that cannot be trusted in read-only review mode. */
export function filterAgyReadOnlyArgs(args: string[]): string[] {
  return scanAgyReadOnlyArgs(args).safe;
}

/**
 * Build Antigravity CLI arguments (`agy --print <prompt> --output-format stream-json --no-server`).
 */
export function buildAgyArgs(req: WorkerRunRequest): string[] {
  if (req.permissionMode === "read-only" && req.networkAccess === true) {
    throw new Error("network_access is not allowed in read-only mode");
  }
  if (req.images?.length) {
    throw new Error('Worker "agy" does not support image attachments');
  }
  if (req.prompt.includes("\0")) {
    throw new Error("Worker arguments and cwd must not contain null bytes");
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
    const { unsafeFlag } = scanAgyReadOnlyArgs(req.extraArgs);
    if (unsafeFlag) {
      throw new Error(`Refusing unsafe extra_args in read-only mode: ${unsafeFlag}`);
    }
  }

  let hasModelArg = false;
  for (const arg of req.extraArgs) {
    const flag = arg.split("=", 1)[0];
    if (flag === "--model") {
      if (req.model || hasModelArg) {
        throw new Error("Duplicate AGY model selector: use only one of model or --model");
      }
      hasModelArg = true;
    }
  }

  const args = ["--print", req.prompt, "--output-format", "stream-json", "--no-server"];
  if (req.model) {
    args.push("--model", req.model);
  }
  if (req.reasoningEffort && !(req.model && /-(low|medium|high|xhigh|max)$/i.test(req.model))) {
    args.push("--effort", req.reasoningEffort);
  }
  args.push(...req.extraArgs);

  if (req.permissionMode === "read-only") {
    args.push("--mode", "plan");
  } else if (req.permissionMode === "bypass") {
    args.push("--dangerously-skip-permissions");
  } else if (req.permissionMode === "workspace-write") {
    throw new Error('Worker "agy" does not enforce workspace-write isolation; use permission_mode="inherit" or "bypass"');
  }

  if (req.resume) {
    if (!req.sessionId?.trim()) {
      throw new Error("AGY resume requires a valid sessionId");
    }
    args.push("--resume", req.sessionId);
  }

  return args;
}

/**
 * Antigravity (`agy`) CLI adapter running headless stream-json turns with guard recursion disabled.
 */
export class AgyExecDriver implements WorkerDriver {
  readonly name = "agy";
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
    private readonly agyBin = "agy",
    private readonly maxLineBytes = AGY_MAX_LINE_BYTES,
  ) {}

  sanitizeReadOnlyArgs(args: string[]): string[] {
    return filterAgyReadOnlyArgs(args);
  }

  validateRequest(req: WorkerRunRequest): void {
    const args = buildAgyArgs(req);
    if (req.cwd.includes("\0") || args.some((arg) => arg.includes("\0"))) {
      throw new Error("Worker arguments and cwd must not contain null bytes");
    }
  }

  start(req: WorkerRunRequest, callbacks: DriverCallbacks): WorkerHandle {
    const env: NodeJS.ProcessEnv = { ...buildAugmentedEnv(req.env ?? process.env), COMMANDCODEX_GUARD_MODE: "off" };
    const resolved = resolveBinary(this.agyBin, env.PATH) ?? this.agyBin;
    const args = buildAgyArgs(req);
    return startSubprocess({
      executable: resolved,
      args,
      cwd: req.cwd,
      env,
      prompt: "",
      maxLineBytes: this.maxLineBytes,
      workerLabel: "agy",
      skipBlankLines: true,
    }, callbacks);
  }

  async checkHealth(baseEnv: NodeJS.ProcessEnv = process.env): Promise<DriverHealth> {
    const env = buildAugmentedEnv(baseEnv);
    const binPath = resolveBinary(this.agyBin, env.PATH);
    if (!binPath) {
      return {
        ok: false,
        worker: this.name,
        error: `AGY executable "${this.agyBin}" not found in PATH`,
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
    return `${cwd ? `cd ${shellQuote(cwd)} && ` : ""}${shellQuote(this.agyBin)} -r ${shellQuote(sessionId)}`;
  }
}
