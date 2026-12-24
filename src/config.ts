import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { GenericWorkerConfig } from "./drivers/generic.js";
import {
  parseContextWarnTokens,
  parseReviewWarnTurns,
  parseReviewWarnTurnInputTokens,
  parseWorkerContextWarnTokens,
} from "./jobs/context-watermark.js";
import type { AppConfig, BriefDetail, PermissionMode, ReasoningEffort, RoleFallbackSpec, RoleModelSpec, RolePresetSpec, SessionRoutingState, WorkerRole } from "./types.js";

const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "inherit",
  "read-only",
  "workspace-write",
  "bypass",
]);

export function defaultWaitDir(): string {
  return path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "commandcodex-" + (process.getuid?.() ?? "user"));
}

export const DEFAULT_MAX_BRIEF_CHARS = 3000;

export const DEFAULT_EXECUTOR_CHARTER =
  "[Executor charter: Implement the architect's specified paths and plan, interfaces, and UI specs using the designated components and tokens. " +
  "Never stop halfway or leave TODOs. Finish all edits and verification in this turn unless an external error blocks progress. " +
  "When inspecting code beyond the provided anchors, read ALL needed slices in ONE batched command (split large >40 KB multi-file reads into 2–3 bounded sed -n/rg batches; avoid shell heredocs << and temp files), then apply all edits continuously via native file-editing tools (Edit/Write or apply_patch; do NOT waste turns on serial single-slice loops). " +
  "Stay within allowed_paths, including gitignored local docs/configs. Generated gitignored build/test/cache outputs do NOT count as allowed_paths violations. " +
  "Run builds and verify_commands in the real workspace. NEVER wrap builds or tests in read-only bwrap overlays, tmpfs overlays, or temporary copies. " +
  "Run each final verify_commands entry directly without piping into | tail, | head, or | grep (pipes mask non-zero exit codes as unverified chaining unless set -o pipefail is enabled). " +
  "Reuse existing build daemons for targeted local tests (avoid passing --no-daemon to ./gradlew unless diagnosing daemon issues). " +
  "During intermediate coding/debugging, run ONLY typecheck/build plus targeted --test-name-pattern or specific changed test files. NEVER run the full test suite (npm test) except at final release closeout or for explicitly requested final acceptance. " +
  "When verify_commands are specified, run ONLY those verification commands and targeted checks—do NOT run unrequested full-project/Xcode/archive/installer build scripts (e.g. xcodebuild, assembleRelease, full build-install wrappers) mentioned in repo docs or memory. " +
  "Canonicalize macOS temp paths with fs.realpathSync.native before asserting paths. Keep test temps workspace-local except for non-Git isolation fixtures, which must use a writable external temp directory outside all .git ancestors (e.g. os.tmpdir()). Run host-required probes directly without failing a sandboxed pass first. " +
  "Stop once requested edits and specified verification commands pass. " +
  "Avoid paper-trail/explanatory comments, extra abstractions, redundant defensive code, and unrequested audit or hashing. " +
  "If completing the goal requires changing interfaces outside allowed_paths or contradicts actual source signatures, STOP speculative workarounds immediately and report the exact file:line mismatch and minimal required scope adjustment. " +
  "No hedging or shallow 'undetermined'. For failures, inspect source and data, test a falsifiable cause with quantitative evidence, then verify a fix in scope or give the exact blocker. " +
  "Probe and invoke local binaries and venv imports directly when package-manager checks fail. Bound network fetches and background servers with explicit timeouts (run verify_commands directly without custom perl/python timeout wrappers), clean up subprocesses, and never copy node_modules or large directories into /tmp. " +
  "Never run git commit, git push, destructive git history rewrites, or stage/commit secrets (.env, credentials) unless explicitly instructed in this turn. " +
  "Report the verdict first, then changed files, exact verification output, and concrete blockers. " +
  "Keep the final reply concise (target <=1500 chars): lead with verdict, changed files, exact verification output, and blockers; do not paste large code blocks or raw verbose logs.]";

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
  const codebuddyBin = expandHome(env.COMMANDCODEX_CODEBUDDY_BIN?.trim() || "codebuddy-lowmem", homeDir);
  const agyBin = expandHome(env.COMMANDCODEX_AGY_BIN?.trim() || "agy", homeDir);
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
  const bindingsFile = path.resolve(expandHome(
    env.COMMANDCODEX_BINDINGS_FILE?.trim() || path.join(stateDir, "bindings.json"),
    homeDir,
  ));

  return {
    waitDir: path.resolve(expandHome(env.COMMANDCODEX_WAIT_DIR?.trim() || defaultWaitDir(), homeDir)),
    defaultWorkspaceNetwork: /^(true|1)$/i.test(env.COMMANDCODEX_WORKSPACE_NETWORK?.trim() ?? ""),
    detachJobs: !/^(false|0|off)$/i.test(env.COMMANDCODEX_DETACH_JOBS?.trim() ?? ""),
    codexBin: codexBin.includes(path.sep) ? path.resolve(codexBin) : codexBin,
    codebuddyBin: codebuddyBin.includes(path.sep) ? path.resolve(codebuddyBin) : codebuddyBin,
    agyBin: agyBin.includes(path.sep) ? path.resolve(agyBin) : agyBin,
    runsDir: path.resolve(expandHome(
      env.COMMANDCODEX_RUNS_DIR?.trim() || path.join(stateDir, "runs"),
      homeDir,
    )),
    bindingsFile,
    guardDir: env.COMMANDCODEX_GUARD_DIR?.trim()
      ? path.resolve(expandHome(env.COMMANDCODEX_GUARD_DIR.trim(), homeDir))
      : path.join(path.dirname(bindingsFile), "guards"),
    handoffsDir: path.resolve(expandHome(
      env.COMMANDCODEX_HANDOFFS_DIR?.trim() || path.join(stateDir, "handoffs"),
      homeDir,
    )),
    rolesConfigFile: path.resolve(expandHome(
      env.COMMANDCODEX_CONFIG_FILE?.trim() || path.join(stateDir, "config.json"),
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
    contextWarnTokens: parseContextWarnTokens(env.COMMANDCODEX_CONTEXT_WARN_TOKENS),
    workerContextWarnTokens: parseWorkerContextWarnTokens(env.COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS),
    reviewWarnTurns: parseReviewWarnTurns(env.COMMANDCODEX_REVIEW_WARN_TURNS),
    reviewWarnTurnInputTokens: parseReviewWarnTurnInputTokens(env.COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS),
    defaultDetail: parseBriefDetail(env.COMMANDCODEX_DEFAULT_DETAIL),
    waitQuietHb: /^(true|1|on)$/i.test(env.COMMANDCODEX_WAIT_QUIET_HB?.trim() ?? ""),
  };
}

function parseBriefDetail(raw?: string): BriefDetail {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "compact" || normalized === "lean" || normalized === "full") return normalized;
  return "compact";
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

export const WORKER_ROLES = ["review", "execute", "fast"] as const;
const VALID_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const roleFallbackSpecSchema = z.object({
  worker: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  reasoning_effort: z.enum(VALID_REASONING_EFFORTS).optional(),
  profile: z.string().trim().min(1).optional(),
  permission_mode: z.enum(["inherit", "read-only", "workspace-write", "bypass"]).optional(),
}).strict();

const roleModelSpecSchema = roleFallbackSpecSchema.extend({
  fallback: roleFallbackSpecSchema.optional(),
}).strict();

export const BUILTIN_ROLE_PRESETS: Record<string, RolePresetSpec> = {
  daily: {
    description: "日常档（高性价比快跑）",
    aliases: ["daily", "日常", "日常档", "标准", "标准档", "省流", "省流档"],
    roles: {
      review: {
        worker: "codex",
        model: "gpt-6.3-astra",
        reasoning_effort: "medium",
        fallback: { worker: "agy", model: "gemini-helium-high" },
      },
      execute: {
        worker: "codebuddy",
        model: "deepseek-v4.1-flash",
        reasoning_effort: "high",
        fallback: { worker: "agy", model: "gemini-helium-high", permission_mode: "bypass" },
      },
      fast: {
        worker: "codebuddy",
        model: "deepseek-v4.1-flash",
        reasoning_effort: "medium",
        fallback: { worker: "agy", model: "gemini-helium-medium", permission_mode: "bypass" },
      },
    },
  },
  deep: {
    description: "攻坚档（复杂任务高配）",
    aliases: ["deep", "攻坚", "攻坚档", "深度", "深度档", "高配", "高配档", "旗舰", "旗舰档", "重载", "重载档", "heavy", "pro"],
    roles: {
      review: {
        worker: "codex",
        model: "gpt-6.3-astra",
        reasoning_effort: "medium",
        fallback: { worker: "agy", model: "gemini-helium-high" },
      },
      execute: {
        worker: "agy",
        model: "gemini-helium-high",
        permission_mode: "bypass",
        fallback: { worker: "codebuddy", model: "deepseek-v4.1-flash", reasoning_effort: "high" },
      },
      fast: {
        worker: "agy",
        model: "gemini-helium-medium",
        permission_mode: "bypass",
        fallback: { worker: "codebuddy", model: "deepseek-v4.1-flash", reasoning_effort: "medium" },
      },
    },
  },
  codex: {
    description: "全 Codex 档（审查与执行均走 Codex）",
    aliases: ["codex", "全codex", "全codex档", "codex档", "codex-all", "all-codex"],
    roles: {
      review: {
        worker: "codex",
        model: "gpt-6.3-astra",
        reasoning_effort: "high",
        fallback: { worker: "agy", model: "gemini-helium-high" },
      },
      execute: {
        worker: "codex",
        model: "gpt-6.3-astra",
        reasoning_effort: "medium",
        fallback: { worker: "agy", model: "gemini-helium-high", permission_mode: "bypass" },
      },
      fast: {
        worker: "codex",
        model: "gpt-6.3-astra",
        reasoning_effort: "low",
        fallback: { worker: "agy", model: "gemini-helium-medium", permission_mode: "bypass" },
      },
    },
  },
};

const rolePresetSpecSchema = z.object({
  description: z.string().trim().min(1).optional(),
  aliases: z.array(z.string().trim().min(1)).optional(),
  roles: z.object({
    review: roleModelSpecSchema.optional(),
    execute: roleModelSpecSchema.optional(),
    fast: roleModelSpecSchema.optional(),
  }).partial(),
}).strict();

const rolesConfigSchema = z.object({
  active_preset: z.string().trim().min(1).optional(),
  roles: z.object({
    review: roleModelSpecSchema.optional(),
    execute: roleModelSpecSchema.optional(),
    fast: roleModelSpecSchema.optional(),
  }).partial().optional(),
  presets: z.record(z.string().trim().min(1), rolePresetSpecSchema).optional(),
});

export interface LoadedRolesConfig {
  path: string;
  exists: boolean;
  activePreset?: string;
  roles: Partial<Record<WorkerRole, RoleModelSpec>>;
  presets: Record<string, RolePresetSpec>;
  error?: string;
}

export interface ResolvedRoleRouting {
  role: WorkerRole;
  worker?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  profile?: string;
  permissionMode?: PermissionMode;
  fallback?: RoleFallbackSpec;
  source?: "session" | "global";
  preset?: string;
}

interface RolesCacheEntry {
  stamp: string;
  value: LoadedRolesConfig;
}

const rolesConfigCache = new Map<string, RolesCacheEntry>();

function defaultRolesConfigFile(): string {
  const homeDir = os.homedir();
  const stateDir = path.resolve(expandHome(process.env.COMMANDCODEX_HOME?.trim() || "~/.commandcodex", homeDir));
  return path.resolve(expandHome(
    process.env.COMMANDCODEX_CONFIG_FILE?.trim() || path.join(stateDir, "config.json"),
    homeDir,
  ));
}

function cloneRoles(roles: Partial<Record<WorkerRole, RoleModelSpec>>): Partial<Record<WorkerRole, RoleModelSpec>> {
  const cloned: Partial<Record<WorkerRole, RoleModelSpec>> = {};
  for (const role of WORKER_ROLES) {
    const spec = roles[role];
    if (spec) {
      cloned[role] = {
        ...spec,
        ...(spec.fallback ? { fallback: { ...spec.fallback } } : {}),
      };
    }
  }
  return cloned;
}

function clonePresetSpec(spec: RolePresetSpec): RolePresetSpec {
  return {
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.aliases ? { aliases: [...spec.aliases] } : {}),
    roles: cloneRoles(spec.roles),
  };
}

function clonePresets(presets: Record<string, RolePresetSpec>): Record<string, RolePresetSpec> {
  const cloned: Record<string, RolePresetSpec> = {};
  for (const [name, spec] of Object.entries(presets)) {
    cloned[name] = clonePresetSpec(spec);
  }
  return cloned;
}

function mergePresets(userPresets?: Record<string, RolePresetSpec>): Record<string, RolePresetSpec> {
  const merged = clonePresets(BUILTIN_ROLE_PRESETS);
  if (!userPresets) return merged;
  for (const [name, userSpec] of Object.entries(userPresets)) {
    const base = merged[name];
    if (base) {
      const mergedAliases = [...new Set([...(base.aliases ?? []), ...(userSpec.aliases ?? [])])];
      merged[name] = {
        ...(userSpec.description !== undefined
          ? { description: userSpec.description }
          : base.description !== undefined
            ? { description: base.description }
            : {}),
        ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
        roles: cloneRoles(userSpec.roles),
      };
    } else {
      merged[name] = clonePresetSpec(userSpec);
    }
  }
  return merged;
}

function normalizePresetToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "");
}

function stripPresetSuffix(norm: string): string {
  return norm.replace(/(模式|档)$/, "").trim();
}

/**
 * Resolve a preset name or alias (case-insensitive, tolerating trailing "档"/"模式").
 */
export function resolvePresetSpec(
  rawName: string,
  presets: Record<string, RolePresetSpec> = BUILTIN_ROLE_PRESETS,
): { name: string; spec: RolePresetSpec } | undefined {
  const norm = normalizePresetToken(rawName);
  if (!norm) return undefined;
  const stripped = stripPresetSuffix(norm);
  const candidates = new Set<string>([norm]);
  if (stripped) candidates.add(stripped);

  for (const [name, spec] of Object.entries(presets)) {
    if (candidates.has(normalizePresetToken(name))) {
      return { name, spec: clonePresetSpec(spec) };
    }
  }
  for (const [name, spec] of Object.entries(presets)) {
    for (const alias of spec.aliases ?? []) {
      const aliasNorm = normalizePresetToken(alias);
      const aliasStripped = stripPresetSuffix(aliasNorm);
      if (candidates.has(aliasNorm) || (aliasStripped && candidates.has(aliasStripped))) {
        return { name, spec: clonePresetSpec(spec) };
      }
    }
  }
  return undefined;
}

/**
 * Hot-load role model routing configuration from ~/.commandcodex/config.json (cached by mtime + size).
 */
export function loadRolesConfig(configFile?: string): LoadedRolesConfig {
  const resolvedPath = path.resolve(expandHome(configFile?.trim() || defaultRolesConfigFile()));
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      rolesConfigCache.delete(resolvedPath);
      return { path: resolvedPath, exists: false, roles: {}, presets: mergePresets() };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { path: resolvedPath, exists: false, roles: {}, presets: mergePresets(), error: message };
  }

  const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const cached = rolesConfigCache.get(resolvedPath);
  if (cached && cached.stamp === stamp) {
    return {
      path: cached.value.path,
      exists: cached.value.exists,
      ...(cached.value.activePreset ? { activePreset: cached.value.activePreset } : {}),
      roles: cloneRoles(cached.value.roles),
      presets: clonePresets(cached.value.presets),
      ...(cached.value.error ? { error: cached.value.error } : {}),
    };
  }

  let value: LoadedRolesConfig;
  try {
    const raw = fs.readFileSync(resolvedPath, "utf8");
    const parsed = rolesConfigSchema.parse(JSON.parse(raw));
    value = {
      path: resolvedPath,
      exists: true,
      ...(parsed.active_preset ? { activePreset: parsed.active_preset } : {}),
      roles: cloneRoles(parsed.roles ?? {}),
      presets: mergePresets(parsed.presets),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    value = {
      path: resolvedPath,
      exists: true,
      roles: {},
      presets: mergePresets(),
      error: message,
    };
  }

  rolesConfigCache.set(resolvedPath, { stamp, value });
  return {
    path: value.path,
    exists: value.exists,
    ...(value.activePreset ? { activePreset: value.activePreset } : {}),
    roles: cloneRoles(value.roles),
    presets: clonePresets(value.presets),
    ...(value.error ? { error: value.error } : {}),
  };
}

function readRolesConfigRoot(resolvedPath: string): Record<string, unknown> {
  if (!fs.existsSync(resolvedPath)) return {};
  const parsed: unknown = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid roles config object in ${resolvedPath}`);
  }
  return { ...(parsed as Record<string, unknown>) };
}

function writeRolesConfigRoot(resolvedPath: string, root: Record<string, unknown>): LoadedRolesConfig {
  const dir = path.dirname(resolvedPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(resolvedPath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, resolvedPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  rolesConfigCache.delete(resolvedPath);
  return loadRolesConfig(resolvedPath);
}

/**
 * Atomically update a role slot in ~/.commandcodex/config.json while preserving other roles and keys.
 */
export function saveRoleConfig(configFile: string, role: WorkerRole, spec: RoleModelSpec): LoadedRolesConfig {
  const resolvedPath = path.resolve(expandHome(configFile.trim() || defaultRolesConfigFile()));
  const rawFallback = spec.fallback
    ? {
        ...(spec.fallback.worker !== undefined ? { worker: spec.fallback.worker } : {}),
        ...(spec.fallback.model !== undefined ? { model: spec.fallback.model } : {}),
        ...(spec.fallback.reasoning_effort !== undefined ? { reasoning_effort: spec.fallback.reasoning_effort } : {}),
        ...(spec.fallback.profile !== undefined ? { profile: spec.fallback.profile } : {}),
        ...(spec.fallback.permission_mode !== undefined ? { permission_mode: spec.fallback.permission_mode } : {}),
      }
    : undefined;
  const validated = roleModelSpecSchema.parse({
    ...(spec.worker !== undefined ? { worker: spec.worker } : {}),
    ...(spec.model !== undefined ? { model: spec.model } : {}),
    ...(spec.reasoning_effort !== undefined ? { reasoning_effort: spec.reasoning_effort } : {}),
    ...(spec.profile !== undefined ? { profile: spec.profile } : {}),
    ...(spec.permission_mode !== undefined ? { permission_mode: spec.permission_mode } : {}),
    ...(rawFallback !== undefined ? { fallback: rawFallback } : {}),
  });

  const root = readRolesConfigRoot(resolvedPath);

  const existingRolesRaw = root.roles;
  if (existingRolesRaw !== undefined && (!existingRolesRaw || typeof existingRolesRaw !== "object" || Array.isArray(existingRolesRaw))) {
    throw new Error(`Invalid "roles" object in ${resolvedPath}`);
  }
  const nextRoles: Record<string, unknown> = existingRolesRaw ? { ...(existingRolesRaw as Record<string, unknown>) } : {};
  const cleanSpec: RoleModelSpec = {};
  if (validated.worker !== undefined) cleanSpec.worker = validated.worker;
  if (validated.model !== undefined) cleanSpec.model = validated.model;
  if (validated.reasoning_effort !== undefined) cleanSpec.reasoning_effort = validated.reasoning_effort;
  if (validated.profile !== undefined) cleanSpec.profile = validated.profile;
  if (validated.permission_mode !== undefined) cleanSpec.permission_mode = validated.permission_mode;
  if (validated.fallback) {
    const cleanFallback: RoleFallbackSpec = {};
    if (validated.fallback.worker !== undefined) cleanFallback.worker = validated.fallback.worker;
    if (validated.fallback.model !== undefined) cleanFallback.model = validated.fallback.model;
    if (validated.fallback.reasoning_effort !== undefined) cleanFallback.reasoning_effort = validated.fallback.reasoning_effort;
    if (validated.fallback.profile !== undefined) cleanFallback.profile = validated.fallback.profile;
    if (validated.fallback.permission_mode !== undefined) cleanFallback.permission_mode = validated.fallback.permission_mode;
    if (Object.keys(cleanFallback).length > 0) {
      cleanSpec.fallback = cleanFallback;
    }
  }

  if (Object.keys(cleanSpec).length > 0) {
    nextRoles[role] = cleanSpec;
  } else {
    delete nextRoles[role];
  }
  root.roles = nextRoles;
  delete root.active_preset;

  return writeRolesConfigRoot(resolvedPath, root);
}

/**
 * Activate a named or aliased preset in ~/.commandcodex/config.json while preserving other top-level keys.
 */
export function useRolePreset(
  configFile: string,
  rawPresetName: string,
  options?: { seedPresets?: boolean },
): LoadedRolesConfig {
  const resolvedPath = path.resolve(expandHome(configFile.trim() || defaultRolesConfigFile()));
  const root = readRolesConfigRoot(resolvedPath);
  const currentLoaded = loadRolesConfig(resolvedPath);
  const resolved = resolvePresetSpec(rawPresetName, currentLoaded.presets);
  if (!resolved) {
    const available = Object.entries(currentLoaded.presets)
      .map(([name, spec]) => (spec.description ? `${name} (${spec.description})` : name))
      .join(", ");
    throw new Error(`Unknown preset "${rawPresetName}". Available presets: ${available}`);
  }
  root.roles = cloneRoles(resolved.spec.roles);
  root.active_preset = resolved.name;
  if (options?.seedPresets === true) {
    root.presets = clonePresets(currentLoaded.presets);
  }
  return writeRolesConfigRoot(resolvedPath, root);
}

/**
 * Save the current root.roles slot mapping as a named preset in ~/.commandcodex/config.json.
 */
export function saveRolePreset(
  configFile: string,
  presetName: string,
  description?: string,
): LoadedRolesConfig {
  const trimmedName = presetName.trim();
  if (!trimmedName) {
    throw new Error("Preset name must not be empty");
  }
  const resolvedPath = path.resolve(expandHome(configFile.trim() || defaultRolesConfigFile()));
  const root = readRolesConfigRoot(resolvedPath);
  const parsedRoles = rolesConfigSchema.shape.roles.parse(root.roles ?? {});
  const existingPresetsRaw = root.presets;
  if (existingPresetsRaw !== undefined && (!existingPresetsRaw || typeof existingPresetsRaw !== "object" || Array.isArray(existingPresetsRaw))) {
    throw new Error(`Invalid "presets" object in ${resolvedPath}`);
  }
  const nextPresets: Record<string, RolePresetSpec> = existingPresetsRaw
    ? clonePresets(existingPresetsRaw as Record<string, RolePresetSpec>)
    : {};
  const prior = nextPresets[trimmedName] ?? BUILTIN_ROLE_PRESETS[trimmedName];
  const nextDesc = description?.trim() || prior?.description;
  nextPresets[trimmedName] = {
    ...(nextDesc ? { description: nextDesc } : {}),
    ...(prior?.aliases?.length ? { aliases: [...prior.aliases] } : {}),
    roles: cloneRoles(parsedRoles ?? {}),
  };
  root.presets = nextPresets;
  return writeRolesConfigRoot(resolvedPath, root);
}

function buildResolvedRouting(
  kind: "send" | "review",
  role: WorkerRole,
  spec: RoleModelSpec | undefined,
  meta: { source?: "session" | "global"; preset?: string },
): ResolvedRoleRouting {
  return {
    role,
    worker: spec?.worker,
    model: spec?.model,
    reasoningEffort: spec?.reasoning_effort,
    profile: spec?.profile,
    ...(kind === "send" && spec?.permission_mode ? { permissionMode: spec.permission_mode } : {}),
    ...(spec?.fallback ? { fallback: { ...spec.fallback } } : {}),
    ...(meta.source ? { source: meta.source } : {}),
    ...(meta.preset ? { preset: meta.preset } : {}),
  };
}

/**
 * Resolve role-based model/effort/profile routing with session overrides taking precedence over config.json.
 */
export function resolveRoleRouting(
  kind: "send" | "review",
  explicitRole: WorkerRole | undefined,
  config: Pick<AppConfig, "rolesConfigFile">,
  sessionRouting?: SessionRoutingState,
): ResolvedRoleRouting {
  const role: WorkerRole = explicitRole ?? (kind === "review" ? "review" : "execute");

  const sessionRoleSpec = sessionRouting?.roles?.[role];
  if (sessionRoleSpec) {
    return buildResolvedRouting(kind, role, sessionRoleSpec, {
      source: "session",
      preset: sessionRouting.preset,
    });
  }

  let loaded: LoadedRolesConfig | undefined;
  const getLoaded = () => {
    if (!config.rolesConfigFile?.trim()) return undefined;
    if (!loaded) loaded = loadRolesConfig(config.rolesConfigFile);
    return loaded;
  };

  if (sessionRouting?.preset) {
    const presets = getLoaded()?.presets ?? BUILTIN_ROLE_PRESETS;
    const resolvedPreset = resolvePresetSpec(sessionRouting.preset, presets);
    const presetRoleSpec = resolvedPreset?.spec.roles[role];
    if (presetRoleSpec) {
      return buildResolvedRouting(kind, role, presetRoleSpec, {
        source: "session",
        preset: resolvedPreset.name,
      });
    }
  }

  const globalLoaded = getLoaded();
  if (!globalLoaded) {
    return { role };
  }
  const spec = globalLoaded.roles[role];
  return buildResolvedRouting(kind, role, spec, {
    ...(spec ? { source: "global" as const } : {}),
    preset: globalLoaded.activePreset,
  });
}
