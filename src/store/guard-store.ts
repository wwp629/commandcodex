import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expandHome } from "../config.js";
import type {
  ConversationGuardState,
  GuardContextHygieneState,
  GuardReviewReworkState,
  RateLimitCooldownEntry,
  SessionRoutingState,
} from "../types.js";
import { acquireFileLock, withFileLock, type FileLock } from "./file-lock.js";

const SCOPED_LANE_RE = /^(.*)#lane:([a-z0-9][a-z0-9_-]{0,31})$/;
const SAFE_HOST_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DIRECT_PATCH_TTL_MS = 5 * 60_000;
const REVIEW_REWORK_TTL_MS = 30 * 60_000;
const EXEMPT_EXTS = new Set([".md", ".mdx", ".txt", ".rst"]);
const EXEMPT_PATH_SEGMENTS = [
  "/.gemini/",
  "/.agent-tmp/",
  "/tmp/",
  "/private/tmp/",
  "/var/folders/",
  "/private/var/folders/",
];

/** Return true for JS/TS/ArkTS/JVM/Apple/Python/Go/Rust test files across conventions. */
export function isManagedTestFile(canonPath: string): boolean {
  const normalized = String(canonPath ?? "").replaceAll("\\", "/");
  return (
    /(?:^|\/)[^/]+[._-](?:test|tests|spec|specs)\.(?:[cm]?[jt]sx?|ets|java|kt|kts|m|mm|swift|py|go|rs)$/i.test(normalized) ||
    /(?:^|\/)(?:test|tests|__tests__|androidTest|ohosTest|[A-Za-z0-9_.-]+Tests)\/(?:.*\/)?(?:[A-Za-z0-9_]*[a-z0-9])?(?:Test|Tests|Spec|Specs)\.(?:java|kt|kts|m|mm|swift|ets|[cm]?[jt]sx?)$/.test(normalized)
  );
}

/** Resolve guard state directory from env or next to bindings.json. */
export function resolveGuardDir(
  bindingsFile: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.COMMANDCODEX_GUARD_DIR?.trim();
  if (explicit) return path.resolve(expandHome(explicit));
  return path.join(path.dirname(path.resolve(expandHome(bindingsFile))), "guards");
}

/** Split `<hostId>#lane:<lane>` into host conversation ID and optional lane. */
export function splitScopedConversation(conversationId: string): { hostId: string; lane?: string } {
  const match = SCOPED_LANE_RE.exec(conversationId);
  if (!match) return { hostId: conversationId };
  return { hostId: match[1], lane: match[2] };
}

/** Encode a conversation ID (with optional lane) into a collision-safe filename stem. */
export function encodeConversationKey(conversationId: string): string {
  const { hostId, lane } = splitScopedConversation(conversationId);
  const hostKey =
    SAFE_HOST_KEY_RE.test(hostId) && !hostId.includes("__lane_")
      ? hostId
      : `${hostId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32)}_${crypto
          .createHash("sha256")
          .update(hostId)
          .digest("hex")
          .slice(0, 12)}`;
  return lane ? `${hostKey}__lane_${lane}` : hostKey;
}

/** Resolve relative to baseCwd and canonicalize through the nearest existing ancestor via realpathSync.native. */
export function canonicalizeGuardPath(filePath: string, baseCwd?: string): string {
  const resolved = baseCwd ? path.resolve(baseCwd, filePath) : path.resolve(filePath);
  const tail: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cursor);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isInsideDir(targetPath: string, dirPath: string): boolean {
  const normDir = dirPath.endsWith(path.sep) ? dirPath : dirPath + path.sep;
  return targetPath === dirPath || targetPath.startsWith(normDir);
}

/** Return true when two guard-state workspaces refer to the same repository tree. */
export function sameGuardWorkspace(
  aCwd: string,
  aRoot?: string,
  bCwd?: string,
  bRoot?: string,
): boolean {
  if (!aCwd?.trim() || !bCwd?.trim()) return false;
  const canonA = canonicalizeGuardPath(aCwd);
  const canonARoot = aRoot?.trim() ? canonicalizeGuardPath(aRoot) : undefined;
  const canonB = canonicalizeGuardPath(bCwd);
  const canonBRoot = bRoot?.trim() ? canonicalizeGuardPath(bRoot) : undefined;
  return canonARoot !== undefined && canonBRoot !== undefined
    ? canonARoot === canonBRoot
    : canonA === canonB ||
      (canonBRoot !== undefined &&
        (isInsideDir(canonA, canonBRoot) || isInsideDir(canonBRoot, canonA))) ||
      (canonARoot !== undefined &&
        (isInsideDir(canonB, canonARoot) || isInsideDir(canonARoot, canonB)));
}

function targetInGuardWorkspace(
  targetPath: string,
  workspaceCwd: string,
  workspaceRoot?: string,
): boolean {
  const canonTarget = canonicalizeGuardPath(targetPath);
  if (workspaceCwd?.trim() && isInsideDir(canonTarget, canonicalizeGuardPath(workspaceCwd))) {
    return true;
  }
  if (workspaceRoot?.trim() && isInsideDir(canonTarget, canonicalizeGuardPath(workspaceRoot))) {
    return true;
  }
  return false;
}

function isActiveReviewRework(rr: GuardReviewReworkState | undefined, nowMs: number): rr is GuardReviewReworkState {
  if (!rr || typeof rr !== "object") return false;
  const updated = Date.parse(rr.updated_at);
  return Number.isFinite(updated) && nowMs - updated <= REVIEW_REWORK_TTL_MS;
}

/** Return true for doc, temp, artifact, or agent-internal paths exempt from orchestration guardrails. */
export function isExemptSourcePath(filePath: string, artifactDir?: string, baseCwd?: string): boolean {
  const canonFile = canonicalizeGuardPath(filePath, baseCwd);
  const normalized = canonFile.replaceAll("\\", "/");
  if (artifactDir?.trim()) {
    const canonArtifact = canonicalizeGuardPath(artifactDir.trim());
    if (isInsideDir(canonFile, canonArtifact)) return true;
  }
  const probe = normalized.startsWith("/") ? normalized : `/${normalized}`;
  if (EXEMPT_PATH_SEGMENTS.some((seg) => probe.includes(seg))) return true;
  const ext = path.extname(normalized).toLowerCase();
  return EXEMPT_EXTS.has(ext);
}

function readJsonFile<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function readGuardStateStrict(
  filePath: string,
  conversationId: string,
): ConversationGuardState | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as ConversationGuardState;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.conversation_id !== conversationId
    ) {
      throw new Error(`Invalid guard state for "${conversationId}"`);
    }
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

const MAX_EVALUATED_HYGIENE_JOBS = 64;
const MAX_HYGIENE_WORKER_KEYS = 16;

function trimContextHygiene(
  state: GuardContextHygieneState,
  updatedAt: string,
): GuardContextHygieneState {
  const trimmed: GuardContextHygieneState = { ...state, updated_at: updatedAt };
  if (state.evaluated_job_ids) {
    trimmed.evaluated_job_ids = [...new Set(state.evaluated_job_ids)].slice(-MAX_EVALUATED_HYGIENE_JOBS);
  }
  if (state.last_warned_worker_tokens) {
    trimmed.last_warned_worker_tokens = Object.fromEntries(
      Object.entries(state.last_warned_worker_tokens).slice(-MAX_HYGIENE_WORKER_KEYS),
    );
  }
  if (state.last_warned_worker_job_id) {
    trimmed.last_warned_worker_job_id = Object.fromEntries(
      Object.entries(state.last_warned_worker_job_id).slice(-MAX_HYGIENE_WORKER_KEYS),
    );
  }
  if (state.last_warned_review_turns) {
    trimmed.last_warned_review_turns = Object.fromEntries(
      Object.entries(state.last_warned_review_turns).slice(-MAX_HYGIENE_WORKER_KEYS),
    );
  }
  if (state.last_warned_review_turn_input_tokens) {
    trimmed.last_warned_review_turn_input_tokens = Object.fromEntries(
      Object.entries(state.last_warned_review_turn_input_tokens).slice(-MAX_HYGIENE_WORKER_KEYS),
    );
  }
  return trimmed;
}

/** File-backed per-conversation guardrail state shared between MCP server and AGY hooks. */
export class GuardStore {
  constructor(readonly dir: string) {}

  fileFor(conversationId: string): string {
    return path.join(this.dir, `${encodeConversationKey(conversationId)}.json`);
  }

  get(conversationId: string): ConversationGuardState | undefined {
    const filePath = this.fileFor(conversationId);
    const state = readJsonFile<ConversationGuardState>(filePath);
    if (!state || typeof state !== "object" || state.conversation_id !== conversationId) {
      return undefined;
    }
    return state;
  }

  delete(conversationId: string): boolean {
    const filePath = this.fileFor(conversationId);
    return withFileLock(`${filePath}.lock`, () => {
      try {
        fs.unlinkSync(filePath);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw err;
      }
    });
  }

  /**
   * Copy transferable guard state from source to target under sorted dual locks.
   * Reads both guard files strictly (only ENOENT is treated as absent; corrupt JSON or
   * mismatched conversation_id aborts the transfer). When the source exists, preserves the
   * target's own ephemeral turn_key/read_budget/turn_context_guard/context_hygiene, drops the
   * target's old direct_patch/closeout_window, and migrates the source's session_routing,
   * active review_rework_required, code_review_gate (clearing stop_reminded_job_id), and active
   * rate_limit_cooldowns. When the source is absent but the target still carries direct_patch or
   * closeout_window, clears those stale authorizations while preserving the target's other fields.
   */
  copyForTransfer(
    fromConversationId: string,
    toConversationId: string,
    nowMs = Date.now(),
  ): { copied: boolean; previousTarget?: ConversationGuardState } {
    const fromPath = this.fileFor(fromConversationId);
    const toPath = this.fileFor(toConversationId);
    const lockPaths = [...new Set([`${fromPath}.lock`, `${toPath}.lock`])].sort();
    const locks: FileLock[] = [];
    try {
      for (const lockPath of lockPaths) {
        locks.push(acquireFileLock(lockPath));
      }
      const fromState = readGuardStateStrict(fromPath, fromConversationId);
      const previousTarget = readGuardStateStrict(toPath, toConversationId);
      const now = new Date(nowMs).toISOString();
      if (!fromState) {
        if (!previousTarget || (!previousTarget.direct_patch && !previousTarget.closeout_window)) {
          return { copied: false, previousTarget };
        }
        const { direct_patch: _droppedDp, closeout_window: _droppedCw, ...rest } = previousTarget;
        const next: ConversationGuardState = {
          ...structuredClone(rest),
          conversation_id: toConversationId,
          updated_at: now,
        };
        writeJsonAtomic(toPath, next);
        return { copied: true, previousTarget };
      }
      const next: ConversationGuardState = {
        conversation_id: toConversationId,
        updated_at: now,
      };
      if (previousTarget?.turn_key !== undefined) {
        next.turn_key = previousTarget.turn_key;
      }
      if (previousTarget?.read_budget !== undefined) {
        next.read_budget = structuredClone(previousTarget.read_budget);
      }
      if (previousTarget?.turn_context_guard !== undefined) {
        next.turn_context_guard = structuredClone(previousTarget.turn_context_guard);
      }
      if (previousTarget?.context_hygiene !== undefined) {
        next.context_hygiene = structuredClone(previousTarget.context_hygiene);
      }
      if (fromState.session_routing) {
        next.session_routing = structuredClone(fromState.session_routing);
      }
      if (isActiveReviewRework(fromState.review_rework_required, nowMs)) {
        next.review_rework_required = structuredClone(fromState.review_rework_required);
      }
      if (fromState.code_review_gate) {
        const { stop_reminded_job_id: _dropped, ...gate } = fromState.code_review_gate;
        next.code_review_gate = structuredClone(gate);
      }
      if (fromState.rate_limit_cooldowns) {
        const active: Record<string, RateLimitCooldownEntry> = {};
        for (const [key, entry] of Object.entries(fromState.rate_limit_cooldowns)) {
          if (Date.parse(entry.expires_at) > nowMs) {
            active[key] = structuredClone(entry);
          }
        }
        if (Object.keys(active).length > 0) {
          next.rate_limit_cooldowns = active;
        }
      }
      writeJsonAtomic(toPath, next);
      return { copied: true, previousTarget };
    } finally {
      for (let i = locks.length - 1; i >= 0; i--) locks[i].release();
    }
  }

  /** Restore a target guard state snapshot after a failed cross-store commit. */
  restoreState(conversationId: string, previous?: ConversationGuardState): void {
    const filePath = this.fileFor(conversationId);
    withFileLock(`${filePath}.lock`, () => {
      if (previous === undefined) {
        try {
          fs.unlinkSync(filePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        return;
      }
      writeJsonAtomic(filePath, previous);
    });
  }

  private collectHostGuardFileEntries(conversationId: string): Array<{
    filePath: string;
    conversationId: string;
    state: ConversationGuardState;
  }> {
    const { hostId } = splitScopedConversation(conversationId);
    const hostKey = encodeConversationKey(hostId);
    const names = (() => {
      try {
        return fs.readdirSync(this.dir);
      } catch {
        return [] as string[];
      }
    })();
    const files = new Set<string>([path.join(this.dir, `${hostKey}.json`)]);
    for (const name of names) {
      if (name.startsWith(`${hostKey}__lane_`) && name.endsWith(".json")) {
        files.add(path.join(this.dir, name));
      }
    }
    const entries: Array<{ filePath: string; conversationId: string; state: ConversationGuardState }> = [];
    for (const filePath of [...files].sort()) {
      const state = readJsonFile<ConversationGuardState>(filePath);
      if (!state || typeof state !== "object" || typeof state.conversation_id !== "string") continue;
      if (state.conversation_id !== hostId && !state.conversation_id.startsWith(`${hostId}#lane:`)) continue;
      if (this.fileFor(state.conversation_id) !== filePath) continue;
      entries.push({ filePath, conversationId: state.conversation_id, state });
    }
    return entries;
  }

  private collectHostGuardStates(
    conversationId: string,
    extra?: ConversationGuardState,
  ): ConversationGuardState[] {
    const states: ConversationGuardState[] = [];
    if (extra) states.push(extra);
    for (const entry of this.collectHostGuardFileEntries(conversationId)) states.push(entry.state);
    return states;
  }

  private collectReviewReworkSnapshots(
    conversationId: string,
    info: { cwd: string; repoRoot?: string },
    excludeFilePath?: string,
  ): Array<{ filePath: string; conversationId: string; reviewJobId: string; updatedAt: string }> {
    const snapshots: Array<{ filePath: string; conversationId: string; reviewJobId: string; updatedAt: string }> = [];
    for (const entry of this.collectHostGuardFileEntries(conversationId)) {
      if (excludeFilePath && entry.filePath === excludeFilePath) continue;
      const rr = entry.state.review_rework_required;
      if (!rr || typeof rr !== "object") continue;
      if (!sameGuardWorkspace(rr.cwd, rr.repo_root, info.cwd, info.repoRoot)) continue;
      snapshots.push({
        filePath: entry.filePath,
        conversationId: entry.conversationId,
        reviewJobId: rr.review_job_id,
        updatedAt: rr.updated_at,
      });
    }
    return snapshots.sort((a, b) => a.filePath.localeCompare(b.filePath));
  }

  private clearReviewReworkSnapshots(
    snapshots: Array<{ filePath: string; conversationId: string; reviewJobId: string; updatedAt: string }>,
    info: { cwd: string; repoRoot?: string },
  ): void {
    for (const snap of snapshots) {
      withFileLock(`${snap.filePath}.lock`, () => {
        const current = readJsonFile<ConversationGuardState>(snap.filePath);
        if (!current || typeof current !== "object" || current.conversation_id !== snap.conversationId) return;
        const rr = current.review_rework_required;
        if (
          !rr ||
          rr.review_job_id !== snap.reviewJobId ||
          rr.updated_at !== snap.updatedAt ||
          !sameGuardWorkspace(rr.cwd, rr.repo_root, info.cwd, info.repoRoot)
        ) {
          return;
        }
        const next: ConversationGuardState = { ...current, updated_at: new Date().toISOString() };
        delete next.review_rework_required;
        writeJsonAtomic(snap.filePath, next);
      });
    }
  }

  private findBlockingRework(
    states: ConversationGuardState[],
    targetPath: string,
    nowMs: number,
  ): GuardReviewReworkState | undefined {
    for (const state of states) {
      const rr = state.review_rework_required;
      if (!isActiveReviewRework(rr, nowMs)) continue;
      if (targetInGuardWorkspace(targetPath, rr.cwd, rr.repo_root)) return rr;
    }
    return undefined;
  }

  private findBlockingExhaustedCloseout(
    states: ConversationGuardState[],
    targetPath: string,
    nowMs: number,
  ): ConversationGuardState["closeout_window"] | undefined {
    for (const state of states) {
      const cw = state.closeout_window;
      if (!cw || cw.exhausted !== true) continue;
      if (state.code_review_gate?.needs_review !== true) continue;
      const opened = Date.parse(cw.opened_at);
      if (!Number.isFinite(opened) || nowMs - opened > REVIEW_REWORK_TTL_MS) continue;
      if (targetInGuardWorkspace(targetPath, cw.cwd, state.code_review_gate?.repo_root)) return cw;
    }
    return undefined;
  }

  grantDirectPatch(
    conversationId: string,
    cwd: string,
    rawPaths: string[],
    grantedBy: "exit_plan_mode" | "worker_session" = "worker_session",
    maxLines = 50,
  ): ConversationGuardState {
    const canonCwd = canonicalizeGuardPath(cwd);
    const canonicalFiles = [
      ...new Set(
        rawPaths
          .map((item) => item.trim())
          .filter(Boolean)
          .map((item) => canonicalizeGuardPath(item, canonCwd))
          .filter((item) => !isExemptSourcePath(item)),
      ),
    ];
    if (canonicalFiles.length < 1 || canonicalFiles.length > 2) {
      throw new Error(
        `direct_patch requires 1-2 non-exempt source files (got ${canonicalFiles.length})`,
      );
    }

    const filePath = this.fileFor(conversationId);
    return withFileLock(`${filePath}.lock`, () => {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const existing = readJsonFile<ConversationGuardState>(filePath);
      const validExisting = existing?.conversation_id === conversationId ? existing : undefined;
      const workspaceStates = this.collectHostGuardStates(conversationId, validExisting);
      const blockTargets = [canonCwd, ...canonicalFiles];
      for (const target of blockTargets) {
        const blockingRework = this.findBlockingRework(workspaceStates, target, nowMs);
        if (blockingRework) {
          throw new Error(
            `Cannot grant direct_patch while code review "${blockingRework.review_job_id}" has ${blockingRework.blocking_count} blocking finding(s); delegate the fix via worker_send to reuse the warm worker session.`,
          );
        }
        const blockingExhausted = this.findBlockingExhaustedCloseout(workspaceStates, target, nowMs);
        if (blockingExhausted) {
          throw new Error(
            `Post-send closeout window was already exhausted for "${blockingExhausted.send_job_id}"; delegate remaining edits via worker_send instead of requesting direct_patch.`,
          );
        }
      }
      const prevDp = validExisting?.direct_patch;
      const canMerge =
        grantedBy === "worker_session" &&
        prevDp !== undefined &&
        prevDp.granted_by === "worker_session" &&
        prevDp.cwd === canonCwd &&
        nowMs - Date.parse(prevDp.updated_at) < DIRECT_PATCH_TTL_MS;

      let allowedFiles = canonicalFiles;
      let usedLines = 0;
      if (canMerge && prevDp) {
        allowedFiles = [...new Set([...prevDp.allowed_files, ...canonicalFiles])];
        if (allowedFiles.length > 2) {
          throw new Error(
            `direct_patch allows at most 2 files within the active window (union has ${allowedFiles.length})`,
          );
        }
        usedLines = prevDp.used_lines;
      }

      const effectiveMaxLines =
        allowedFiles.length > 0 && allowedFiles.every(isManagedTestFile)
          ? Math.max(maxLines, 80)
          : maxLines;

      const existingRework = validExisting?.review_rework_required;
      const preservedRework =
        existingRework &&
        isActiveReviewRework(existingRework, nowMs) &&
        !sameGuardWorkspace(existingRework.cwd, existingRework.repo_root, canonCwd, undefined)
          ? existingRework
          : undefined;
      const next: ConversationGuardState = {
        conversation_id: conversationId,
        ...(validExisting?.turn_key ? { turn_key: validExisting.turn_key } : {}),
        ...(validExisting?.closeout_window ? { closeout_window: validExisting.closeout_window } : {}),
        ...(validExisting?.code_review_gate ? { code_review_gate: validExisting.code_review_gate } : {}),
        ...(validExisting?.session_routing ? { session_routing: validExisting.session_routing } : {}),
        ...(validExisting?.rate_limit_cooldowns ? { rate_limit_cooldowns: validExisting.rate_limit_cooldowns } : {}),
        ...(validExisting?.context_hygiene ? { context_hygiene: validExisting.context_hygiene } : {}),
        ...(validExisting?.read_budget ? { read_budget: validExisting.read_budget } : {}),
        ...(validExisting?.turn_context_guard ? { turn_context_guard: validExisting.turn_context_guard } : {}),
        ...(preservedRework ? { review_rework_required: preservedRework } : {}),
        direct_patch: {
          turn_key: undefined,
          cwd: canonCwd,
          allowed_files: allowedFiles,
          used_lines: usedLines,
          max_lines: effectiveMaxLines,
          granted_by: grantedBy,
          updated_at: now,
        },
        updated_at: now,
      };
      writeJsonAtomic(filePath, next);
      return next;
    });
  }

  recordSendCompleted(
    conversationId: string,
    info: { sendJobId: string; cwd: string; repoRoot?: string; changedSourceFiles: string[] },
  ): ConversationGuardState | undefined {
    const canonCwd = canonicalizeGuardPath(info.cwd);
    const canonRepoRoot = info.repoRoot ? canonicalizeGuardPath(info.repoRoot) : undefined;
    const files = [
      ...new Set(
        info.changedSourceFiles
          .map((item) => item.trim())
          .filter(Boolean)
          .map((item) => canonicalizeGuardPath(item, canonRepoRoot ?? canonCwd))
          .filter((item) => !isExemptSourcePath(item)),
      ),
    ];
    if (files.length === 0) return undefined;

    const filePath = this.fileFor(conversationId);
    const updated = withFileLock(`${filePath}.lock`, () => {
      const now = new Date().toISOString();
      const existing = readJsonFile<ConversationGuardState>(filePath);
      const current = existing?.conversation_id === conversationId ? existing : undefined;
      const prevGate = current?.code_review_gate;
      const prevCanonCwd = prevGate?.cwd ? canonicalizeGuardPath(prevGate.cwd) : undefined;
      const prevCanonRoot = prevGate?.repo_root ? canonicalizeGuardPath(prevGate.repo_root) : undefined;
      const sameWorkspace = Boolean(
        prevGate?.needs_review &&
          sameGuardWorkspace(prevGate.cwd, prevGate.repo_root, info.cwd, info.repoRoot),
      );
      const mergedFiles = sameWorkspace && prevGate
        ? [...new Set([...prevGate.changed_source_files, ...files])]
        : files;
      const effectiveRepoRoot = canonRepoRoot ?? (sameWorkspace ? prevCanonRoot : undefined);
      const prevRequireReview = Boolean(
        sameWorkspace &&
        (prevGate as { require_review?: boolean } | undefined)?.require_review === true,
      );

      const { hostId, lane } = splitScopedConversation(conversationId);
      let effectiveTurnKey = current?.turn_key;
      if (!effectiveTurnKey && lane) {
        const hostState = readJsonFile<ConversationGuardState>(this.fileFor(hostId));
        if (hostState?.conversation_id === hostId && hostState.turn_key) {
          effectiveTurnKey = hostState.turn_key;
        }
      }

      const currentRework = current?.review_rework_required;
      const preserveRework =
        currentRework &&
        !sameGuardWorkspace(currentRework.cwd, currentRework.repo_root, canonCwd, canonRepoRoot)
          ? currentRework
          : undefined;
      const next: ConversationGuardState = {
        conversation_id: conversationId,
        ...(effectiveTurnKey ? { turn_key: effectiveTurnKey } : {}),
        ...(current?.direct_patch ? { direct_patch: current.direct_patch } : {}),
        ...(current?.session_routing ? { session_routing: current.session_routing } : {}),
        ...(current?.rate_limit_cooldowns ? { rate_limit_cooldowns: current.rate_limit_cooldowns } : {}),
        ...(current?.context_hygiene ? { context_hygiene: current.context_hygiene } : {}),
        ...(current?.read_budget ? { read_budget: current.read_budget } : {}),
        ...(current?.turn_context_guard ? { turn_context_guard: current.turn_context_guard } : {}),
        ...(preserveRework ? { review_rework_required: preserveRework } : {}),
        closeout_window: {
          send_job_id: info.sendJobId,
          ...(effectiveTurnKey ? { turn_key: effectiveTurnKey } : {}),
          cwd: canonCwd,
          touched_files: [],
          used_lines: 0,
          max_lines: 20,
          opened_at: now,
        },
        code_review_gate: {
          needs_review: true,
          ...(prevRequireReview ? { require_review: true } : {}),
          send_job_id: info.sendJobId,
          cwd: canonCwd,
          ...(effectiveRepoRoot ? { repo_root: effectiveRepoRoot } : {}),
          changed_source_files: mergedFiles,
          stop_reminded_job_id: undefined,
          updated_at: now,
        } as ConversationGuardState["code_review_gate"],
        updated_at: now,
      };
      writeJsonAtomic(filePath, next);
      return next;
    });
    const snapshots = this.collectReviewReworkSnapshots(conversationId, info, filePath);
    this.clearReviewReworkSnapshots(snapshots, info);
    return updated;
  }

  recordReviewChangesRequested(
    conversationId: string,
    info: { reviewJobId: string; cwd: string; repoRoot?: string; blockingCount: number },
  ): ConversationGuardState {
    const canonCwd = canonicalizeGuardPath(info.cwd);
    const canonRepoRoot = info.repoRoot ? canonicalizeGuardPath(info.repoRoot) : undefined;
    const filePath = this.fileFor(conversationId);
    return withFileLock(`${filePath}.lock`, () => {
      const now = new Date().toISOString();
      const existing = readJsonFile<ConversationGuardState>(filePath);
      const current = existing?.conversation_id === conversationId ? existing : undefined;
      const next: ConversationGuardState = {
        ...(current ?? { conversation_id: conversationId, updated_at: now }),
        conversation_id: conversationId,
        updated_at: now,
      };
      const cw = next.closeout_window;
      if (cw && sameGuardWorkspace(cw.cwd, undefined, canonCwd, canonRepoRoot)) {
        delete next.closeout_window;
      }
      next.review_rework_required = {
        review_job_id: info.reviewJobId,
        cwd: canonCwd,
        ...(canonRepoRoot ? { repo_root: canonRepoRoot } : {}),
        blocking_count: info.blockingCount,
        updated_at: now,
      };
      writeJsonAtomic(filePath, next);
      return next;
    });
  }

  clearReviewRework(
    conversationId: string,
    info: { cwd: string; repoRoot?: string },
  ): ConversationGuardState | undefined {
    const filePath = this.fileFor(conversationId);
    const snapshots = this.collectReviewReworkSnapshots(conversationId, info);
    this.clearReviewReworkSnapshots(snapshots, info);
    const current = readJsonFile<ConversationGuardState>(filePath);
    return current?.conversation_id === conversationId ? current : undefined;
  }

  clearCodeReviewGate(
    conversationId: string,
    info: {
      cwd: string;
      repoRoot?: string;
      reviewedPaths?: string[];
      scopeFiles?: string[];
      coversAll: boolean;
    },
  ): { cleared: boolean; remaining: string[]; state?: ConversationGuardState } {
    const filePath = this.fileFor(conversationId);
    return withFileLock(`${filePath}.lock`, () => {
      const existing = readJsonFile<ConversationGuardState>(filePath);
      const current = existing?.conversation_id === conversationId ? existing : undefined;
      const gate = current?.code_review_gate;
      if (!current || !gate?.needs_review) {
        return { cleared: false, remaining: [], state: current };
      }

      const canonGateCwd = canonicalizeGuardPath(gate.cwd);
      const canonInfoCwd = canonicalizeGuardPath(info.cwd);
      const canonRepoRoot = info.repoRoot ? canonicalizeGuardPath(info.repoRoot) : undefined;
      if (!sameGuardWorkspace(gate.cwd, gate.repo_root, info.cwd, info.repoRoot)) {
        return { cleared: false, remaining: gate.changed_source_files, state: current };
      }

      const now = new Date().toISOString();
      if (info.coversAll) {
        const next: ConversationGuardState = {
          ...current,
          updated_at: now,
        };
        delete next.code_review_gate;
        writeJsonAtomic(filePath, next);
        return { cleared: true, remaining: [], state: next };
      }

      const reviewedCanon = (info.reviewedPaths ?? [])
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => canonicalizeGuardPath(item, canonInfoCwd));
      const scopeBase = canonRepoRoot ?? canonInfoCwd;
      const scopeCanon = new Set(
        (info.scopeFiles ?? [])
          .map((item) => item.trim())
          .filter(Boolean)
          .map((item) => canonicalizeGuardPath(item, scopeBase)),
      );

      const remaining = gate.changed_source_files.filter((file) => {
        const canonFile = canonicalizeGuardPath(file, canonGateCwd);
        if (scopeCanon.has(canonFile)) return false;
        for (const entry of reviewedCanon) {
          if (canonFile === entry || canonFile.startsWith(entry.endsWith(path.sep) ? entry : entry + path.sep)) {
            return false;
          }
        }
        return true;
      });

      if (remaining.length === 0) {
        const next: ConversationGuardState = {
          ...current,
          updated_at: now,
        };
        delete next.code_review_gate;
        writeJsonAtomic(filePath, next);
        return { cleared: true, remaining: [], state: next };
      }

      const next: ConversationGuardState = {
        ...current,
        code_review_gate: {
          ...gate,
          needs_review: true,
          changed_source_files: remaining,
          updated_at: now,
        },
        updated_at: now,
      };
      writeJsonAtomic(filePath, next);
      return { cleared: false, remaining, state: next };
    });
  }

  getEffectiveSessionRouting(conversationId: string): SessionRoutingState | undefined {
    const direct = this.get(conversationId)?.session_routing;
    const { hostId, lane } = splitScopedConversation(conversationId);
    if (!lane) return direct;
    const host = this.get(hostId)?.session_routing;
    if (!direct) return host;
    if (!host) return direct;
    if (direct.preset !== undefined) return direct;
    return {
      ...(host.preset ? { preset: host.preset } : {}),
      roles: { ...(host.roles ?? {}), ...(direct.roles ?? {}) },
      updated_at: direct.updated_at,
    };
  }

  updateContextHygiene<T>(
    conversationId: string,
    fn: (prev?: GuardContextHygieneState) => { next?: GuardContextHygieneState; result: T },
  ): T {
    const { hostId } = splitScopedConversation(conversationId);
    const filePath = this.fileFor(hostId);
    return withFileLock(`${filePath}.lock`, () => {
      const now = new Date().toISOString();
      let validExisting: ConversationGuardState | undefined;
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as ConversationGuardState;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.conversation_id !== hostId) {
          throw new Error(`Invalid guard state for "${hostId}"`);
        }
        validExisting = parsed;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const outcome = fn(validExisting?.context_hygiene);
      if (!Object.hasOwn(outcome, "next")) {
        return outcome.result;
      }
      const next: ConversationGuardState = {
        ...(validExisting ?? { conversation_id: hostId, updated_at: now }),
        conversation_id: hostId,
        updated_at: now,
      };
      if (outcome.next === undefined) {
        delete next.context_hygiene;
      } else {
        next.context_hygiene = trimContextHygiene(outcome.next, now);
      }
      if (next.context_hygiene === undefined && !validExisting) {
        return outcome.result;
      }
      writeJsonAtomic(filePath, next);
      return outcome.result;
    });
  }

  private cooldownKey(worker: string, model?: string): string {
    return `${worker}::${model ?? "*"}`;
  }

  recordRateLimitCooldown(
    conversationId: string,
    opts: { worker: string; model?: string; ttlMs?: number; reason?: string },
  ): RateLimitCooldownEntry {
    const { hostId } = splitScopedConversation(conversationId);
    const filePath = this.fileFor(hostId);
    const ttlMs = opts.ttlMs ?? 30 * 60_000;
    const key = this.cooldownKey(opts.worker, opts.model);
    return withFileLock(`${filePath}.lock`, () => {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const entry: RateLimitCooldownEntry = {
        worker: opts.worker,
        ...(opts.model ? { model: opts.model } : {}),
        hit_at: now,
        expires_at: new Date(nowMs + ttlMs).toISOString(),
        ...(opts.reason ? { reason: opts.reason } : {}),
      };
      const existing = readJsonFile<ConversationGuardState>(filePath);
      const validExisting = existing?.conversation_id === hostId ? existing : undefined;
      const nextCooldowns: Record<string, RateLimitCooldownEntry> = {};
      for (const [k, v] of Object.entries(validExisting?.rate_limit_cooldowns ?? {})) {
        if (Date.parse(v.expires_at) > nowMs) nextCooldowns[k] = v;
      }
      nextCooldowns[key] = entry;
      const next: ConversationGuardState = {
        ...(validExisting ?? { conversation_id: hostId, updated_at: now }),
        conversation_id: hostId,
        rate_limit_cooldowns: nextCooldowns,
        updated_at: now,
      };
      writeJsonAtomic(filePath, next);
      return entry;
    });
  }

  getRateLimitCooldown(
    conversationId: string,
    worker: string,
    model?: string,
    nowMs = Date.now(),
  ): RateLimitCooldownEntry | undefined {
    const { hostId } = splitScopedConversation(conversationId);
    const cooldowns = this.get(hostId)?.rate_limit_cooldowns;
    if (!cooldowns) return undefined;
    const entry = cooldowns[this.cooldownKey(worker, model)];
    if (!entry) return undefined;
    return Date.parse(entry.expires_at) > nowMs ? entry : undefined;
  }

  clearRateLimitCooldowns(conversationId: string, worker?: string): void {
    const { hostId } = splitScopedConversation(conversationId);
    const clearFile = (targetId: string) => {
      const filePath = this.fileFor(targetId);
      withFileLock(`${filePath}.lock`, () => {
        const existing = readJsonFile<ConversationGuardState>(filePath);
        const validExisting = existing?.conversation_id === targetId ? existing : undefined;
        if (!validExisting?.rate_limit_cooldowns) return;
        const now = new Date().toISOString();
        const next: ConversationGuardState = { ...validExisting, updated_at: now };
        if (worker === undefined) {
          delete next.rate_limit_cooldowns;
        } else {
          const remaining: Record<string, RateLimitCooldownEntry> = {};
          for (const [k, v] of Object.entries(validExisting.rate_limit_cooldowns)) {
            if (v.worker !== worker) remaining[k] = v;
          }
          if (Object.keys(remaining).length > 0) next.rate_limit_cooldowns = remaining;
          else delete next.rate_limit_cooldowns;
        }
        writeJsonAtomic(filePath, next);
      });
    };
    clearFile(hostId);
    if (hostId !== conversationId) {
      clearFile(conversationId);
    }
  }

  setSessionRouting(
    conversationId: string,
    updater: (prev?: SessionRoutingState) => SessionRoutingState | undefined,
  ): ConversationGuardState | undefined {
    const filePath = this.fileFor(conversationId);
    const result = withFileLock(`${filePath}.lock`, () => {
      const now = new Date().toISOString();
      const existing = readJsonFile<ConversationGuardState>(filePath);
      const validExisting = existing?.conversation_id === conversationId ? existing : undefined;
      const updated = updater(validExisting?.session_routing);
      if (!updated) {
        if (!validExisting) return undefined;
        const next: ConversationGuardState = { ...validExisting, updated_at: now };
        delete next.session_routing;
        delete next.rate_limit_cooldowns;
        writeJsonAtomic(filePath, next);
        return next;
      }
      const next: ConversationGuardState = {
        ...(validExisting ?? { conversation_id: conversationId, updated_at: now }),
        conversation_id: conversationId,
        session_routing: updated,
        updated_at: now,
      };
      delete next.rate_limit_cooldowns;
      writeJsonAtomic(filePath, next);
      return next;
    });
    const { hostId } = splitScopedConversation(conversationId);
    if (hostId !== conversationId) {
      this.clearRateLimitCooldowns(hostId);
    }
    return result;
  }
}
