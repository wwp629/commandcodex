import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { GenericWorkerConfig } from "./drivers/generic.js";
import type { AppConfig, PermissionMode } from "./types.js";

const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "inherit",
  "read-only",
  "workspace-write",
  "bypass",
]);

export function defaultWaitDir(): string {
  return path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "commandcodex-" + (process.getuid?.() ?? "user"));
}

export const DEFAULT_MAX_BRIEF_CHARS = 6000;

export const DEFAULT_EXECUTOR_CHARTER =
  "[Executor charter: Implement the architect's specified paths and plan, interfaces, and UI specs using the designated components and tokens. " +
  "Never stop halfway or leave TODOs. Finish all edits and verification in this turn unless an external error blocks progress. " +
  "When inspecting code beyond the provided anchors, read ALL needed slices in ONE batched command (split large >40 KB multi-file reads into 2–3 bounded sed -n/rg batches; avoid shell heredocs << and temp files), then apply all edits continuously via native apply_patch (do NOT waste turns on serial single-slice loops). " +
  "Stay within allowed_paths, including gitignored local docs/configs. Generated gitignored build/test/cache outputs do NOT count as allowed_paths violations. " +
  "Run builds and verify_commands in the real workspace. NEVER wrap builds or tests in read-only bwrap overlays, tmpfs overlays, or temporary copies. " +
  "During intermediate coding/debugging, run ONLY typecheck/build plus targeted --test-name-pattern or specific changed test files. NEVER run the full test suite (npm test) except at final release closeout or for explicitly requested final acceptance. " +
  "Canonicalize macOS temp paths with fs.realpathSync.native before asserting paths. Keep test temps workspace-local except for non-Git isolation fixtures, which must use a writable external temp directory outside all .git ancestors (e.g. os.tmpdir()). Run host-required probes directly without failing a sandboxed pass first. " +
  "Stop once requested edits and specified verification commands pass. " +
  "Keep the implementation direct. Avoid paper-trail/explanatory comments, extra abstractions, redundant defensive code, and unrequested audit or hashing. " +
  "No hedging or shallow 'undetermined'. For failures, inspect source and data, test a falsifiable cause with quantitative evidence, then verify a fix in scope or give the exact blocker. " +
  "Sanity-check fitted parameters, thresholds, and scoring rules with a real or boundary case, including shadowed gates, normalization, empty inputs, and false positives. " +
  "Probe and invoke local binaries and venv imports directly when package-manager checks fail. Use explicit timeouts, clean up subprocesses, and never copy node_modules or large directories into /tmp. " +
  "Never run git commit, git push, destructive git history rewrites, or stage/commit secrets (.env, credentials) unless explicitly instructed in this turn. " +
  "Report the verdict first, then changed files, exact verification output, and concrete blockers.]";

export function parseExecutorCharter(raw: string | undefined): string | undefined {
  if (raw === undefined) return DEFAULT_EXECUTOR_CHARTER;
  const trimmed = raw.trim();
  if (!trimmed || /^(off|false|none|0)$/i.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Expand a leading `~/` against the current home directory.
 */
export function expandHome(p: string, homeDir = os.homedir()): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/")) return path.join(homeDir, p.slice(2));
  return p;
}

const CODEX_CONFIG_KEYS = new Set(["sandbox_mode", "approval_policy", "model", "model_reasoning_effort"]);
const TOML_TOKENS = /"""(?:\\[\s\S]|[^"\\]|"(?!""))*"{3,5}|'''[\s\S]*?'{3,5}|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|[{}]/g;

function tomlString(value: string): string | undefined {
  const quote = /^(?:"""|'''|"|')/.exec(value)?.[0];
  if (!quote || !value.endsWith(quote) || value.length < 2 * quote.length) return undefined;
  const body = value.slice(quote.length, -quote.length);
  if (quote[0] === "'") return body;
  return body.replace(/\\(U[\da-fA-F]{8}|x[\da-fA-F]{2}|u[\da-fA-F]{4}|["\\btnfre])/g, (escape, code: string) => {
    if (code[0] === "U" || code[0] === "x") return String.fromCodePoint(parseInt(code.slice(1), 16));
    if (code === "e") return "\x1b";
    return JSON.parse('"' + escape + '"');
  });
}

function tomlInlineTable(value: string): string | undefined {
  if (!value.startsWith("{")) return undefined;
  let depth = 0;
  for (const { 0: token, index } of value.matchAll(TOML_TOKENS)) {
    if (token === "{") depth++;
    if (token === "}" && --depth === 0) return value.slice(0, index + 1);
  }
  return undefined;
}

export function inspectCodexConfig(env: NodeJS.ProcessEnv = process.env): {
  path: string;
  exists: boolean;
  values: Record<string, string> | null;
} {
  const codexHome = expandHome(env.CODEX_HOME?.trim() || "~/.codex");
  const configPath = path.join(codexHome, "config.toml");
  if (!fs.existsSync(configPath)) return { path: configPath, exists: false, values: null };

  const values: Record<string, string> = {};
  try {
    const raw = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "")
      .replace(TOML_TOKENS, (token) => {
        if (token.startsWith("#")) return "";
        let singleLine = token.replace(/^("""|''')\r?\n/, "$1");
        if (singleLine.startsWith('"""')) {
          singleLine = singleLine.replace(/\\(?:[ \t]*\r?\n[ \t\r\n]*|[^\r\n])/g,
            (escape) => escape.includes("\n") ? "" : escape);
        }
        return /[\r\n]/.test(singleLine) ? '""' : singleLine;
      });
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) break;
      const match = /^("(?:\\.|[^"\\])*"|'[^']*'|[\w-]+)\s*=\s*(.+)$/.exec(trimmed);
      if (!match) continue;
      const key = tomlString(match[1]) ?? match[1];
      if (!CODEX_CONFIG_KEYS.has(key)) continue;
      const value = tomlString(match[2]) ?? (key === "approval_policy" ? tomlInlineTable(match[2]) : undefined);
      if (value !== undefined) values[key] = value;
    }
  } catch { /* The user config may be unreadable. */ }
  return { path: configPath, exists: true, values };
}

export { inspectCodexConfig as readCodexConfigDefaults };

/**
 * Split a shell-like argument string respecting single and double quotes.
 */
export function parseExtraArgs(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item));
      }
    } catch {
      // Fall through to shell-style splitting if JSON parse fails.
    }
  }

  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escape = false;
  let hasToken = false;

  for (const ch of trimmed) {
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    args.push(current);
  }
  return args;
}

function parseIntBounded(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseTimeoutSeconds(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return fallback;
  return value === 0 ? 0 : Math.min(86400, Math.max(10, value));
}

function parsePermissionMode(raw: string | undefined): PermissionMode {
  if (raw && VALID_PERMISSION_MODES.has(raw as PermissionMode)) {
    return raw as PermissionMode;
  }
  return "inherit";
}

/**
 * Put common binary directories first in PATH.
 */
export function buildAugmentedEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const existingPath = baseEnv.PATH ?? "";
  const parts = existingPath.split(path.delimiter).filter(Boolean);
  const managed = [
    ...(platform === "darwin" ? ["/opt/homebrew/bin"] : []),
    "/usr/local/bin",
    path.join(homeDir, ".npm-global", "bin"),
    path.join(homeDir, ".local", "bin"),
  ];
  const managedSet = new Set(managed);
  const remaining = parts.filter((dir) => !managedSet.has(dir));
  return {
    ...baseEnv,
    PATH: [...managed, ...remaining].join(path.delimiter),
  };
}

/**
 * Resolve an executable path either directly or across PATH.
 */
export function resolveBinary(
  binName: string,
  envPath = buildAugmentedEnv().PATH ?? "",
): string | undefined {
  const expanded = expandHome(binName);
  if (expanded.includes(path.sep)) {
    try {
      fs.accessSync(expanded, fs.constants.X_OK);
      return expanded;
    } catch {
      return undefined;
    }
  }

  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, expanded);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isDirectory()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Keep scanning PATH.
    }
  }
  return undefined;
}

/**
 * Load runtime configuration from environment variables with safe defaults.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const homeDir = os.homedir();
  const stateDir = path.resolve(expandHome(env.COMMANDCODEX_HOME?.trim() || "~/.commandcodex", homeDir));
  const codexBin = expandHome(env.COMMANDCODEX_CODEX_BIN?.trim() || "codex", homeDir);
  const maxWaitSeconds = parseIntBounded(
    env.COMMANDCODEX_MAX_WAIT_SECONDS,
    55,
    5,
    300,
  );
  const defaultWaitSeconds = parseIntBounded(
    env.COMMANDCODEX_DEFAULT_WAIT_SECONDS,
    45,
    0,
    maxWaitSeconds,
  );

  return {
    waitDir: path.resolve(expandHome(env.COMMANDCODEX_WAIT_DIR?.trim() || defaultWaitDir(), homeDir)),
    defaultWorkspaceNetwork: /^(true|1)$/i.test(env.COMMANDCODEX_WORKSPACE_NETWORK?.trim() ?? ""),
    detachJobs: !/^(false|0|off)$/i.test(env.COMMANDCODEX_DETACH_JOBS?.trim() ?? ""),
    codexBin: codexBin.includes(path.sep) ? path.resolve(codexBin) : codexBin,
    runsDir: path.resolve(expandHome(
      env.COMMANDCODEX_RUNS_DIR?.trim() || path.join(stateDir, "runs"),
      homeDir,
    )),
    bindingsFile: path.resolve(expandHome(
      env.COMMANDCODEX_BINDINGS_FILE?.trim() || path.join(stateDir, "bindings.json"),
      homeDir,
    )),
    maxLogBytes: parseIntBounded(
      env.COMMANDCODEX_MAX_LOG_BYTES,
      50 * 1024 * 1024,
      4096,
      500 * 1024 * 1024,
    ),
    workersFile: path.resolve(expandHome(
      env.COMMANDCODEX_WORKERS_FILE?.trim() || path.join(stateDir, "workers.json"),
      homeDir,
    )),
    workersJson: env.COMMANDCODEX_WORKERS_JSON,
    defaultWorker: env.COMMANDCODEX_DEFAULT_WORKER?.trim() || "codex",
    defaultPermissionMode: parsePermissionMode(
      env.COMMANDCODEX_PERMISSION_MODE?.trim(),
    ),
    extraArgs: parseExtraArgs(env.COMMANDCODEX_EXTRA_ARGS),
    defaultWaitSeconds,
    maxWaitSeconds,
    defaultTimeoutSeconds: parseTimeoutSeconds(
      env.COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS,
      3600,
    ),
    defaultIdleTimeoutSeconds: parseTimeoutSeconds(
      env.COMMANDCODEX_DEFAULT_IDLE_TIMEOUT_SECONDS,
      0,
    ),
    defaultModel: env.COMMANDCODEX_DEFAULT_MODEL?.trim() || undefined,
    maxBriefChars: parseIntBounded(
      env.COMMANDCODEX_MAX_BRIEF_CHARS,
      DEFAULT_MAX_BRIEF_CHARS,
      500,
      50000,
    ),
    executorCharter: parseExecutorCharter(env.COMMANDCODEX_EXECUTOR_CHARTER),
  };
}

const genericWorkerConfigsSchema = z.array(z.object({
  name: z.string().trim().min(1),
  command: z.string().trim().min(1),
  args: z.array(z.string()).optional(),
  readOnlyArgs: z.array(z.string()).optional(),
  resumeArgs: z.array(z.string()).optional(),
  versionArgs: z.array(z.string()).optional(),
  takeoverTemplate: z.string().optional(),
}));

/** Load file workers followed by inline workers; reject invalid configuration safely. */
export function loadGenericWorkerConfigs(config: AppConfig): GenericWorkerConfig[] {
  try {
    const workers: GenericWorkerConfig[] = [];
    if (config.workersFile) {
      let raw: string | undefined;
      try {
        raw = fs.readFileSync(expandHome(config.workersFile), "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      if (raw !== undefined) {
        workers.push(...genericWorkerConfigsSchema.parse(JSON.parse(raw)));
      }
    }
    if (config.workersJson?.trim()) {
      workers.push(...genericWorkerConfigsSchema.parse(JSON.parse(config.workersJson)));
    }
    return workers;
  } catch (err) {
    console.error(
      "[commandcodex] Failed to load generic workers:",
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
}
