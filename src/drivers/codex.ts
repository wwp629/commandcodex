import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { buildAugmentedEnv, readCodexConfigDefaults, resolveBinary } from "../config.js";
import { shellQuote } from "./shell-quote.js";
import {
  createBoundedLineReader,
  forceKillProcessGroup,
  killProcessGroup,
} from "./process-group.js";
import {
  isProcessAlive,
  isProcessGroupAlive,
  readProcessIdentity,
  snapshotProcessGroupMembers,
  type ProcessGroupMemberSnapshot,
} from "../store/file-lock.js";
import type {
  DriverCallbacks,
  DriverCapabilities,
  DriverHealth,
  PermissionMode,
  WorkerCancelOptions,
  WorkerDriver,
  WorkerHandle,
  WorkerRunRequest,
} from "../types.js";

const execFileAsync = promisify(execFile);
export const CODEX_MAX_LINE_BYTES = 32 * 1024 * 1024;

function* codexOptions(args: string[]) {
  for (let i = 0; i < args.length; i++) {
    const start = i;
    const arg = args[i];
    const flag = /^(?:--(?:model|config|profile|sandbox|ask-for-approval)(?==|$)|-[mcpsa])/.exec(arg)?.[0];
    let value: string | undefined;
    if (flag && arg !== flag) value = arg.slice(flag.length).replace(/^=/, "");
    else if (flag && i + 1 < args.length && !args[i + 1].startsWith("-")) value = args[++i];
    yield { flag: flag ?? arg, value, start, end: i + 1 };
  }
}

function skipsBaseConfig(flag: string): boolean {
  return flag === "--ignore-user-config" || flag === "-p" || flag === "--profile";
}

export function resolveEffectiveCodexModel(explicitModel: string | undefined, extraArgs: string[], env?: NodeJS.ProcessEnv): string | undefined {
  if (explicitModel) return explicitModel;
  let model: string | undefined;
  let skipConfig = false;
  for (const { flag, value } of codexOptions(extraArgs)) {
    if (skipsBaseConfig(flag)) skipConfig = true;
    if (!value) continue;
    if (flag === "-m" || flag === "--model") {
      model = value;
    } else if (flag === "-c" || flag === "--config") {
      const setting = /^\s*model\s*=\s*(.+?)\s*$/s.exec(value);
      if (setting) model = setting[1].replace(/^(["'])(.*)\1$/s, "$2");
    }
  }
  if (model) return model;
  return skipConfig ? undefined : readCodexConfigDefaults(env).values?.model || undefined;
}

function permissionArgs(mode: PermissionMode): string[] {
  switch (mode) {
    case "inherit":
      return [];
    case "read-only":
      // Use -c config overrides rather than -s so args stay identical on exec & exec resume.
      return ["-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"'];
    case "workspace-write":
      return ["-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"'];
    case "bypass":
      return ["--dangerously-bypass-approvals-and-sandbox"];
  }
}

const READ_ONLY_FORBIDDEN_FLAGS = new Set([
  "--dangerously-bypass-approvals-and-sandbox",
  "--yolo",
  "--approve-for-me",
  "--full-auto",
]);

function inheritedPermissionArgs(
  config: NonNullable<WorkerRunRequest["inheritedCodexConfig"]>,
  extraArgs: string[],
): string[] {
  let { sandbox_mode, approval_policy } = config;
  for (const { flag, value } of codexOptions(extraArgs)) {
    if (skipsBaseConfig(flag) || READ_ONLY_FORBIDDEN_FLAGS.has(flag)) return [];
    const configArg = flag === "-c" || flag === "--config" ? value : undefined;
    if (flag === "-s" || flag === "--sandbox" || /^\s*sandbox_mode\s*=/.test(configArg ?? "")) {
      sandbox_mode = undefined;
    }
    if (flag === "-a" || flag === "--ask-for-approval" || /^\s*approval_policy\s*=/.test(configArg ?? "")) {
      approval_policy = undefined;
    }
  }
  return Object.entries({ sandbox_mode, approval_policy }).flatMap(([key, value]) => {
    if (!value) return [];
    const encoded = key === "approval_policy" && value.startsWith("{") && value.endsWith("}") ? value : JSON.stringify(value);
    return ["-c", `${key}=${encoded}`];
  });
}

function isNonReadOnlySandboxValue(rawValue: string): boolean {
  const normalized = rawValue.trim().replace(/^["']|["']$/g, "");
  return normalized !== "read-only";
}

function enablesWorkspaceNetwork(expr: string): boolean {
  return /^\s*sandbox_workspace_write\.network_access\s*=\s*["']?true["']?\s*$/i.test(expr);
}

/**
 * Inspect extraArgs and identify indices/reasons that violate read-only isolation.
 */
function scanUnsafeReadOnlyIndices(extraArgs: string[]): {
  unsafeIndices: Set<number>;
  reason?: string;
} {
  const unsafeIndices = new Set<number>();
  let reason: string | undefined;

  const mark = (msg: string, start: number, end: number) => {
    if (!reason) reason = msg;
    for (let i = start; i < end; i++) unsafeIndices.add(i);
  };

  for (const { flag, value, start, end } of codexOptions(extraArgs)) {
    if (READ_ONLY_FORBIDDEN_FLAGS.has(flag)) {
      mark(`Flag "${flag}" is forbidden in read-only mode`, start, end);
    } else if (flag === "-s" || flag === "--sandbox") {
      if (!value || isNonReadOnlySandboxValue(value)) {
        mark(`Sandbox flag "${extraArgs.slice(start, end).join(" ")}" is not read-only`, start, end);
      }
    } else if ((flag === "-c" || flag === "--config") && value) {
      if (enablesWorkspaceNetwork(value)) {
        mark(`Config override "${value}" enables network in read-only mode`, start, end);
      } else if (/^\s*sandbox_mode\s*=/.test(value) && isNonReadOnlySandboxValue(value.slice(value.indexOf("=") + 1))) {
        mark(`Config override "${value}" overrides read-only sandbox_mode`, start, end);
      }
    }
  }

  return { unsafeIndices, reason };
}

/**
 * Strip sandbox/bypass overrides from inherited global extraArgs when running read-only review.
 */
export function filterReadOnlySafeArgs(extraArgs: string[]): string[] {
  const { unsafeIndices } = scanUnsafeReadOnlyIndices(extraArgs);
  if (unsafeIndices.size === 0) return extraArgs;
  return extraArgs.filter((_, idx) => !unsafeIndices.has(idx));
}

function assertReadOnlySafeExtraArgs(extraArgs: string[]): void {
  const { reason } = scanUnsafeReadOnlyIndices(extraArgs);
  if (reason) {
    throw new Error(`Refusing unsafe extra_args in read-only mode: ${reason}`);
  }
}

function hasGitAncestor(cwd: string): boolean {
  let current = path.resolve(cwd);
  while (true) {
    const dotGit = path.join(current, ".git");
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isFile() || (stat.isDirectory() && fs.existsSync(path.join(dotGit, "HEAD")))) {
        return true;
      }
    } catch {
      // Ignore missing or unreadable entries and keep walking up.
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Build minimal, version-resilient Codex CLI arguments.
 * Only targets `codex exec` and `codex exec resume`, passing cwd via spawn and prompt via stdin (`-`).
 */
export function buildCodexArgs(req: WorkerRunRequest): string[] {
  if (req.permissionMode === "read-only" && req.networkAccess === true) {
    throw new Error("network_access is not allowed in read-only mode");
  }
  for (const arg of req.extraArgs) {
    if (arg === "--" || arg === "-" ||
        /^(?:-[ChV]|--(?:cd|cwd|last|all|help|version|worktree|ephemeral)(?:=|$))/.test(arg)) {
      throw new Error(`Reserved structural extra_args flag: ${arg}`);
    }
  }
  if (req.permissionMode === "read-only" && req.extraArgs.length > 0) {
    assertReadOnlySafeExtraArgs(req.extraArgs);
  }

  const isResume = Boolean(req.resume);
  const rootArgs: string[] = [];
  const execArgs: string[] = [];
  const extraArgs: string[] = [];
  let hasModel = Boolean(req.model);
  for (const { flag, start, end } of codexOptions(req.extraArgs)) {
    if (flag === "-m" || flag === "--model") {
      if (hasModel) throw new Error("Duplicate Codex model selector: use only one of model, -m or --model");
      hasModel = true;
    }
    const option = req.extraArgs.slice(start, end);
    if (flag === "-a" || flag === "--ask-for-approval") rootArgs.push(...option);
    else if (isResume && (flag === "-p" || flag === "--profile" || flag === "-s" || flag === "--sandbox")) execArgs.push(...option);
    else extraArgs.push(...option);
  }

  const args = [...rootArgs, "exec", ...execArgs];
  if (isResume) {
    if (!req.sessionId) {
      throw new Error("Codex resume requires a valid sessionId");
    }
    args.push("resume");
  }

  args.push("--json");

  if (req.model) {
    args.push("-m", req.model);
  }

  if (req.images?.length) {
    for (const img of req.images) {
      if (img.includes("\0") || img.includes(",")) {
        throw new Error(`Invalid image path "${img}": must not contain null bytes or commas`);
      }
      args.push(`--image=${img}`);
    }
  }

  if (req.resume === true && req.permissionMode === "inherit" && req.inheritedCodexConfig) {
    args.push(...inheritedPermissionArgs(req.inheritedCodexConfig, req.extraArgs));
  }
  // Place extraArgs before permissionArgs so explicit permissionMode takes final precedence.
  args.push(...extraArgs);

  if (req.reasoningEffort) {
    args.push("-c", `model_reasoning_effort="${req.reasoningEffort}"`);
  }

  if (
    fs.existsSync(req.cwd) &&
    !hasGitAncestor(req.cwd) &&
    !req.extraArgs.includes("--skip-git-repo-check")
  ) {
    args.push("--skip-git-repo-check");
  }

  args.push(...permissionArgs(req.permissionMode));
  if (req.permissionMode === "workspace-write" && req.networkAccess !== undefined) {
    args.push("-c", `sandbox_workspace_write.network_access=${req.networkAccess}`);
  }

  if (isResume && req.sessionId) {
    args.push(req.sessionId);
  }

  // Always read the prompt from stdin to avoid argv length/escaping limits.
  args.push("-");
  return args;
}

/**
 * Thin Codex CLI adapter adhering to the minimal stable surface:
 * `codex exec --json -` and `codex exec resume --json <sessionId> -`.
 */
export class CodexExecDriver implements WorkerDriver {
  readonly name = "codex";
  readonly capabilities: DriverCapabilities = {
    resume: true, readOnly: true, images: true, model: true, reasoningEffort: true,
    requireTurnCompleted: true, usageMode: "cumulative",
  };

  constructor(
    private readonly codexBin: string,
    private readonly maxLineBytes = CODEX_MAX_LINE_BYTES,
  ) {}

  sanitizeReadOnlyArgs(args: string[]): string[] {
    return filterReadOnlySafeArgs(args);
  }

  private argsForRequest(req: WorkerRunRequest, env: NodeJS.ProcessEnv): string[] {
    if (req.resume === true && req.permissionMode === "inherit" && !req.inheritedCodexConfig) {
      const { values } = readCodexConfigDefaults(env);
      req = { ...req, inheritedCodexConfig: { sandbox_mode: values?.sandbox_mode, approval_policy: values?.approval_policy } };
    }
    return buildCodexArgs(req);
  }

  validateRequest(req: WorkerRunRequest): void {
    const args = this.argsForRequest(req, req.env ?? process.env);
    if (req.cwd.includes("\0") || args.some((arg) => arg.includes("\0"))) {
      throw new Error("Worker arguments and cwd must not contain null bytes");
    }
  }

  start(req: WorkerRunRequest, callbacks: DriverCallbacks): WorkerHandle {
    const env = buildAugmentedEnv(req.env ?? process.env);
    const resolved = resolveBinary(this.codexBin, env.PATH) ?? this.codexBin;
    const args = this.argsForRequest(req, env);
    const stdout = createBoundedLineReader((line, truncated) => {
      if (truncated) callbacks.onLineTruncated?.();
      if (line.trim().length > 0) callbacks.onStdoutLine(line, truncated);
    }, this.maxLineBytes);

    const child = spawn(resolved, args, {
      cwd: req.cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const pidIdentity = readProcessIdentity(child.pid);
    callbacks.onSpawned?.(child.pid);

    let exited = false;
    let leaderExited = false;
    let knownMembers: ProcessGroupMemberSnapshot[] = [];
    let pipeDrainTimedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    const finish = (
      exitCode: number | null,
      signal: string | null,
      error?: string,
    ): void => {
      if (exited) return;
      exited = true;
      clearTimeout(drainTimer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      stdout.flush();
      callbacks.onExit({ exitCode, signal, error, ...(pipeDrainTimedOut && { pipeDrainTimedOut }) });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      callbacks.onActivity?.();
      stdout.push(chunk);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      callbacks.onStderrChunk(chunk);
    });

    child.on("error", (err: Error) => {
      finish(null, null, `Failed to spawn codex (${resolved}): ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      leaderExited = true;
      if (exited) return;
      drainTimer = setTimeout(() => {
        pipeDrainTimedOut = true;
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, 250);
      drainTimer.unref();
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if child exits before consuming stdin.
    });
    child.stdin.write(req.prompt);
    child.stdin.end();

    const mergeMembers = (extra?: ProcessGroupMemberSnapshot[]) => {
      if (!extra?.length) return;
      const merged = new Map<number, ProcessGroupMemberSnapshot>();
      for (const member of [...knownMembers, ...extra]) merged.set(member.pid, member);
      knownMembers = [...merged.values()];
    };
    const captureMembers = () => {
      if (leaderExited || !child.pid || !pidIdentity) return;
      mergeMembers(snapshotProcessGroupMembers(child.pid, pidIdentity));
    };

    return {
      pid: child.pid,
      cancel: (graceMs?: number, options?: WorkerCancelOptions) => {
        if (exited) return true;
        if (options?.knownMembers !== undefined) mergeMembers(options.knownMembers);
        else captureMembers();
        if (killTimer) clearTimeout(killTimer);
        killTimer = killProcessGroup(child.pid, graceMs, {
          expectedIdentity: pidIdentity,
          strictIdentity: true,
          knownMembers,
        });
        if (killTimer) return true;
        if (child.pid && (isProcessAlive(child.pid, pidIdentity) ||
            isProcessGroupAlive(child.pid, pidIdentity) ||
            knownMembers.some((member) => isProcessAlive(member.pid, member.identity)))) {
          return false;
        }
        return true;
      },
      forceKill: (options?: WorkerCancelOptions) => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
        if (options?.knownMembers !== undefined) mergeMembers(options.knownMembers);
        else if (!exited) captureMembers();
        return forceKillProcessGroup(child.pid, {
          expectedIdentity: pidIdentity,
          strictIdentity: true,
          knownMembers,
        });
      },
    };
  }

  async checkHealth(baseEnv: NodeJS.ProcessEnv = process.env): Promise<DriverHealth> {
    const env = buildAugmentedEnv(baseEnv);
    const binPath = resolveBinary(this.codexBin, env.PATH);
    if (!binPath) {
      return {
        ok: false,
        worker: this.name,
        error: `Codex executable "${this.codexBin}" not found in PATH`,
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
    const command = `${shellQuote(this.codexBin)} resume ${shellQuote(sessionId)}`;
    return cwd ? `cd ${shellQuote(cwd)} && ${command}` : command;
  }
}
