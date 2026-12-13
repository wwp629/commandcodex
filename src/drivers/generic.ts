import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildAugmentedEnv, resolveBinary } from "../config.js";
import { shellQuote } from "./shell-quote.js";
import type {
  DriverCallbacks,
  DriverCapabilities,
  DriverHealth,
  WorkerDriver,
  WorkerHandle,
  WorkerRunRequest,
} from "../types.js";
import { startSubprocess } from "./subprocess.js";

export interface GenericWorkerConfig {
  name: string;
  command: string;
  args?: string[];
  readOnlyArgs?: string[];
  resumeArgs?: string[];
  versionArgs?: string[];
  takeoverTemplate?: string;
}

const execFileAsync = promisify(execFile);
export const GENERIC_MAX_LINE_BYTES = 4 * 1024 * 1024;

const readOnlyValueOverrides = new Set([
  "-s", "-a", "-c", "--sandbox", "--sandbox-mode", "--permission-mode",
  "--permissions", "--approval-mode", "--approval-policy", "--ask-for-approval",
  "--config", "--config-file", "--settings", "--setting-sources", "--allowed-tools", "--allowedTools",
  "--system-prompt", "--append-system-prompt", "--add-dir", "--plugin-dir",
]);
const readOnlyOverrides = new Set([
  "--workspace-write", "--read-write", "--write", "--allow-write", "--yolo", "--full-auto",
  "--approve-for-me", "--no-sandbox", "--skip-permissions", "--enable-network", "--network-access",
]);

function filterReadOnlyArgs(args: string[]): string[] {
  const safe: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const flag = arg.split("=", 1)[0];
    if (readOnlyValueOverrides.has(flag)) {
      if (flag === arg && args[i + 1] !== undefined && !args[i + 1].startsWith("-")) i++;
    } else if (!arg.includes("\0") && !readOnlyOverrides.has(flag) &&
      !flag.startsWith("--dangerously-") && !/^-[sac]./.test(flag)) {
      safe.push(arg);
    }
  }
  return safe;
}

/** Executable adapter with configured arguments and a prompt delivered on stdin. */
export class GenericExecDriver implements WorkerDriver {
  readonly name: string;
  readonly capabilities: DriverCapabilities;

  constructor(
    private readonly cfg: GenericWorkerConfig,
    private readonly maxLineBytes = GENERIC_MAX_LINE_BYTES,
  ) {
    this.name = cfg.name;
    this.capabilities = {
      resume: Boolean(cfg.resumeArgs?.length),
      readOnly: Boolean(cfg.readOnlyArgs?.length),
    };
  }

  validateRequest(req: WorkerRunRequest): void {
    if (req.cwd.includes("\0") || req.extraArgs.some((arg) => arg.includes("\0"))) {
      throw new Error("Worker arguments and cwd must not contain null bytes");
    }
    if (req.resume && (!this.capabilities.resume || !req.sessionId?.trim() || req.sessionId.includes("\0"))) {
      throw new Error(`Worker "${this.name}" resume requires configured resumeArgs and a valid sessionId`);
    }
    if (req.images?.length) throw new Error(`Worker "${this.name}" does not support images`);
    if (req.permissionMode === "read-only") {
      if (!this.capabilities.readOnly) throw new Error(`Worker "${this.name}" read-only mode requires configured readOnlyArgs`);
      if (this.sanitizeReadOnlyArgs(req.extraArgs).length !== req.extraArgs.length) {
        throw new Error("Worker extraArgs contain an override forbidden in read-only mode");
      }
    }
  }

  sanitizeReadOnlyArgs(args: string[]): string[] {
    return filterReadOnlyArgs(args);
  }

  start(req: WorkerRunRequest, callbacks: DriverCallbacks): WorkerHandle {
    this.validateRequest(req);

    const env = buildAugmentedEnv(req.env ?? process.env);
    const resolved = resolveBinary(this.cfg.command, env.PATH) ?? this.cfg.command;
    const args = [...(this.cfg.args ?? [])];
    if (req.permissionMode === "read-only") {
      args.push(...(this.cfg.readOnlyArgs ?? []));
    }
    if (req.resume) {
      args.push(...(this.cfg.resumeArgs ?? []).map((arg) =>
        arg.replaceAll("{{session_id}}", () => req.sessionId!),
      ));
    }
    args.push(...req.extraArgs);
    return startSubprocess({
      executable: resolved, args, cwd: req.cwd, env, prompt: req.prompt,
      maxLineBytes: this.maxLineBytes, workerLabel: `worker "${this.name}"`,
    }, callbacks);
  }

  async checkHealth(baseEnv: NodeJS.ProcessEnv = process.env): Promise<DriverHealth> {
    const env = buildAugmentedEnv(baseEnv);
    const binPath = resolveBinary(this.cfg.command, env.PATH);
    if (!binPath) {
      return {
        ok: false,
        worker: this.name,
        error: `Worker executable "${this.cfg.command}" not found in PATH`,
      };
    }

    try {
      const { stdout, stderr } = await execFileAsync(
        binPath,
        this.cfg.versionArgs ?? ["--version"],
        { env, timeout: 5000, maxBuffer: 64 * 1024 },
      );
      return {
        ok: true,
        worker: this.name,
        binPath,
        version: (stdout || stderr).trim() || "unknown",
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

  takeoverCommand(sessionId: string): string {
    if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(sessionId)) throw new Error("Invalid takeover sessionId: control character");
    const template = this.cfg.takeoverTemplate ?? "";
    const placeholder = "{{session_id}}";
    const token = shellQuote(sessionId);
    let command = "";
    let quote = "";
    for (let i = 0; i < template.length; i++) {
      const ch = template[i];
      if (template.startsWith(placeholder, i)) {
        if (quote === "`") throw new Error("Invalid takeover template: sessionId inside backticks");
        command += quote + token + quote;
        i += placeholder.length - 1;
      } else if (ch === "\\" && quote !== "'") {
        if (template.startsWith(placeholder, i + 1)) throw new Error("Invalid takeover template: escaped sessionId");
        command += ch + (template[++i] ?? "");
      } else {
        if (ch === quote) quote = "";
        else if (!quote && (ch === "'" || ch === '"' || ch === "`")) quote = ch;
        command += ch;
      }
    }
    return command;
  }
}
