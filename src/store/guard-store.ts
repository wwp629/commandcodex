import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expandHome } from "../config.js";
import type { ConversationGuardState } from "../types.js";
import { withFileLock } from "./file-lock.js";

const SCOPED_LANE_RE = /^(.*)#lane:([a-z0-9][a-z0-9_-]{0,31})$/;
const SAFE_HOST_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DIRECT_PATCH_TTL_MS = 5 * 60_000;
const EXEMPT_EXTS = new Set([".md", ".mdx", ".txt", ".rst"]);
const EXEMPT_PATH_SEGMENTS = [
  "/.gemini/",
  "/.agent-tmp/",
  "/tmp/",
  "/private/tmp/",
  "/var/folders/",
  "/private/var/folders/",
];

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

      const next: ConversationGuardState = {
        conversation_id: conversationId,
        ...(validExisting?.turn_key ? { turn_key: validExisting.turn_key } : {}),
        ...(validExisting?.closeout_window ? { closeout_window: validExisting.closeout_window } : {}),
        ...(validExisting?.code_review_gate ? { code_review_gate: validExisting.code_review_gate } : {}),
        direct_patch: {
          turn_key: undefined,
          cwd: canonCwd,
          allowed_files: allowedFiles,
          used_lines: usedLines,
          max_lines: maxLines,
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
    return withFileLock(`${filePath}.lock`, () => {
      const now = new Date().toISOString();
      const existing = readJsonFile<ConversationGuardState>(filePath);
      const current = existing?.conversation_id === conversationId ? existing : undefined;
      const prevGate = current?.code_review_gate;
      const prevCanonCwd = prevGate?.cwd ? canonicalizeGuardPath(prevGate.cwd) : undefined;
      const prevCanonRoot = prevGate?.repo_root ? canonicalizeGuardPath(prevGate.repo_root) : undefined;
      const sameWorkspace = Boolean(
        prevGate?.needs_review && (
          prevCanonRoot !== undefined && canonRepoRoot !== undefined
            ? prevCanonRoot === canonRepoRoot
            : prevCanonCwd === canonCwd ||
              (canonRepoRoot !== undefined && prevCanonCwd !== undefined && isInsideDir(prevCanonCwd, canonRepoRoot)) ||
              (prevCanonRoot !== undefined && isInsideDir(canonCwd, prevCanonRoot))
        ),
      );
      const mergedFiles = sameWorkspace && prevGate
        ? [...new Set([...prevGate.changed_source_files, ...files])]
        : files;
      const effectiveRepoRoot = canonRepoRoot ?? (sameWorkspace ? prevCanonRoot : undefined);

      const next: ConversationGuardState = {
        conversation_id: conversationId,
        ...(current?.turn_key ? { turn_key: current.turn_key } : {}),
        ...(current?.direct_patch ? { direct_patch: current.direct_patch } : {}),
        closeout_window: {
          send_job_id: info.sendJobId,
          ...(current?.turn_key ? { turn_key: current.turn_key } : {}),
          cwd: canonCwd,
          touched_files: [],
          used_lines: 0,
          max_lines: 30,
          opened_at: now,
        },
        code_review_gate: {
          needs_review: true,
          send_job_id: info.sendJobId,
          cwd: canonCwd,
          ...(effectiveRepoRoot ? { repo_root: effectiveRepoRoot } : {}),
          changed_source_files: mergedFiles,
          stop_reminded_job_id: undefined,
          updated_at: now,
        },
        updated_at: now,
      };
      writeJsonAtomic(filePath, next);
      return next;
    });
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
      const canonGateRoot = gate.repo_root ? canonicalizeGuardPath(gate.repo_root) : undefined;
      const canonInfoCwd = canonicalizeGuardPath(info.cwd);
      const canonRepoRoot = info.repoRoot ? canonicalizeGuardPath(info.repoRoot) : undefined;
      const workspaceMatches =
        canonGateRoot !== undefined && canonRepoRoot !== undefined
          ? canonGateRoot === canonRepoRoot
          : canonGateCwd === canonInfoCwd ||
            (canonRepoRoot !== undefined &&
              (isInsideDir(canonGateCwd, canonRepoRoot) || isInsideDir(canonRepoRoot, canonGateCwd))) ||
            (canonGateRoot !== undefined &&
              (isInsideDir(canonInfoCwd, canonGateRoot) || isInsideDir(canonGateRoot, canonInfoCwd)));
      if (!workspaceMatches) {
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
}
