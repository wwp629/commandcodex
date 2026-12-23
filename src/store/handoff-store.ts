import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { HandoffRecord } from "../types.js";
import { withFileLock } from "./file-lock.js";
import { canonicalizeGuardPath } from "./guard-store.js";

export const DEFAULT_HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
const SAFE_HANDOFF_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const HANDOFF_FILE_PREFIX = "handoff-";
const HANDOFF_FILE_SUFFIX = ".json";

export type HandoffCreateInput = Omit<HandoffRecord, "handoff_id" | "created_at" | "expires_at"> &
  Partial<Pick<HandoffRecord, "handoff_id" | "created_at" | "expires_at">>;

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

function readJsonFile<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function isValidRecord(record: unknown, expectedId?: string): record is HandoffRecord {
  if (!record || typeof record !== "object") return false;
  const r = record as Partial<HandoffRecord>;
  if (typeof r.handoff_id !== "string" || !SAFE_HANDOFF_ID_RE.test(r.handoff_id)) return false;
  if (expectedId !== undefined && r.handoff_id !== expectedId) return false;
  return (
    typeof r.from_conversation_id === "string" &&
    typeof r.cwd === "string" &&
    typeof r.worker === "string" &&
    typeof r.session_id === "string" &&
    typeof r.created_at === "string" &&
    typeof r.expires_at === "string" &&
    r.packet !== undefined &&
    typeof r.packet === "object"
  );
}

function matchesWorkspace(
  record: HandoffRecord,
  canonCwd: string,
  canonRepoRoot?: string,
): boolean {
  const recCwd = canonicalizeGuardPath(record.cwd);
  const recRoot = record.repo_root ? canonicalizeGuardPath(record.repo_root) : undefined;
  if (recCwd === canonCwd) return true;
  if (canonRepoRoot && recRoot && recRoot === canonRepoRoot) return true;
  if (canonRepoRoot && recCwd === canonRepoRoot) return true;
  if (recRoot && canonCwd === recRoot) return true;
  return false;
}

/** Persistent workspace handoff snapshots for lossless cross-conversation transfer. */
export class HandoffStore {
  readonly defaultTtlMs: number;

  constructor(
    readonly dir: string,
    options: { defaultTtlMs?: number } = {},
  ) {
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_HANDOFF_TTL_MS;
  }

  generateId(): string {
    return `${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}`;
  }

  fileFor(handoffId: string): string {
    if (!SAFE_HANDOFF_ID_RE.test(handoffId)) {
      throw new Error(`Invalid handoff_id "${handoffId}"`);
    }
    const resolvedDir = path.resolve(this.dir);
    const filePath = path.resolve(resolvedDir, `${HANDOFF_FILE_PREFIX}${handoffId}${HANDOFF_FILE_SUFFIX}`);
    const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`;
    if (!filePath.startsWith(prefix)) {
      throw new Error(`Invalid handoff_id "${handoffId}"`);
    }
    return filePath;
  }

  create(input: HandoffCreateInput): HandoffRecord {
    const handoffId = input.handoff_id?.trim() || this.generateId();
    const filePath = this.fileFor(handoffId);
    const createdAt = input.created_at ?? new Date().toISOString();
    const createdMs = Date.parse(createdAt);
    const expiresAt =
      input.expires_at ??
      new Date((Number.isFinite(createdMs) ? createdMs : Date.now()) + this.defaultTtlMs).toISOString();
    const record: HandoffRecord = {
      ...input,
      handoff_id: handoffId,
      created_at: createdAt,
      expires_at: expiresAt,
    };
    return withFileLock(`${filePath}.lock`, () => {
      writeJsonAtomic(filePath, record);
      return record;
    });
  }

  get(handoffId: string): HandoffRecord | undefined {
    if (!SAFE_HANDOFF_ID_RE.test(handoffId)) return undefined;
    const filePath = this.fileFor(handoffId);
    const parsed = readJsonFile<unknown>(filePath);
    return isValidRecord(parsed, handoffId) ? parsed : undefined;
  }

  private readAll(): Array<{ filePath: string; record: HandoffRecord }> {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const out: Array<{ filePath: string; record: HandoffRecord }> = [];
    for (const name of entries) {
      if (!name.startsWith(HANDOFF_FILE_PREFIX) || !name.endsWith(HANDOFF_FILE_SUFFIX)) continue;
      const id = name.slice(HANDOFF_FILE_PREFIX.length, -HANDOFF_FILE_SUFFIX.length);
      if (!SAFE_HANDOFF_ID_RE.test(id)) continue;
      const filePath = path.join(this.dir, name);
      const parsed = readJsonFile<unknown>(filePath);
      if (isValidRecord(parsed, id)) {
        out.push({ filePath, record: parsed });
      }
    }
    return out;
  }

  listPending(nowMs = Date.now()): HandoffRecord[] {
    return this.readAll()
      .map((item) => item.record)
      .filter((record) => record.adopted_at === undefined && Date.parse(record.expires_at) > nowMs)
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.handoff_id.localeCompare(a.handoff_id));
  }

  findPendingForWorkspace(
    cwd: string,
    repoRoot?: string,
    targetConversationId?: string,
    nowMs = Date.now(),
  ): HandoffRecord | undefined {
    const canonCwd = canonicalizeGuardPath(cwd);
    const canonRepoRoot = repoRoot ? canonicalizeGuardPath(repoRoot) : undefined;
    const pending = this.listPending(nowMs);
    return pending.find((record) => {
      if (targetConversationId && record.from_conversation_id === targetConversationId) return false;
      if (record.target_conversation_id && record.target_conversation_id !== targetConversationId) return false;
      if (!record.target_conversation_id && pending.some((other) =>
        other.from_conversation_id === record.from_conversation_id &&
        Boolean(other.target_conversation_id) &&
        other.target_conversation_id !== targetConversationId,
      )) return false;
      return matchesWorkspace(record, canonCwd, canonRepoRoot);
    });
  }

  hasActiveReservationForOther(
    fromConversationId: string,
    requesterConversationId: string,
    nowMs = Date.now(),
  ): HandoffRecord | undefined {
    return this.listPending(nowMs).find(
      (record) =>
        record.from_conversation_id === fromConversationId &&
        Boolean(record.target_conversation_id) &&
        record.target_conversation_id !== requesterConversationId,
    );
  }

  markAdopted(
    handoffId: string,
    adoptedByConversationId: string,
    adoptedAt = new Date().toISOString(),
    opts?: { nowMs?: number; allowExpired?: boolean },
  ): HandoffRecord {
    const filePath = this.fileFor(handoffId);
    return withFileLock(`${filePath}.lock`, () => {
      const existing = readJsonFile<unknown>(filePath);
      if (!isValidRecord(existing, handoffId)) {
        throw new Error(`Handoff "${handoffId}" not found`);
      }
      if (existing.adopted_at !== undefined) {
        if (existing.adopted_by === adoptedByConversationId) return existing;
        throw new Error(`Handoff "${handoffId}" was already adopted by "${existing.adopted_by}"`);
      }
      if (existing.target_conversation_id && existing.target_conversation_id !== adoptedByConversationId) {
        throw new Error(
          `Handoff "${handoffId}" is reserved for conversation "${existing.target_conversation_id}"`,
        );
      }
      const nowMs = opts?.nowMs ?? Date.now();
      if (!opts?.allowExpired && Date.parse(existing.expires_at) <= nowMs) {
        throw new Error(`Handoff "${handoffId}" has expired`);
      }
      const next: HandoffRecord = {
        ...existing,
        adopted_at: adoptedAt,
        adopted_by: adoptedByConversationId,
      };
      writeJsonAtomic(filePath, next);
      return next;
    });
  }

  private sourceLockPath(fromConversationId: string): string {
    const hash = crypto.createHash("sha256").update(fromConversationId).digest("hex").slice(0, 16);
    return path.join(path.resolve(this.dir), `.source-${hash}.lock`);
  }

  /** Run a critical section under the per-source handoff mutex lock. */
  withSourceLock<T>(fromConversationId: string, fn: () => T): T {
    fs.mkdirSync(this.dir, { recursive: true });
    return withFileLock(this.sourceLockPath(fromConversationId), fn);
  }

  /** Reserve target_conversation_id while the caller already holds withSourceLock(from_conversation_id). */
  reserveTargetUnderSourceLock(
    handoffId: string,
    targetConversationId: string,
    nowMs = Date.now(),
  ): HandoffRecord {
    const filePath = this.fileFor(handoffId);
    return withFileLock(`${filePath}.lock`, () => {
      const existing = readJsonFile<unknown>(filePath);
      if (!isValidRecord(existing, handoffId)) {
        throw new Error(`Handoff "${handoffId}" not found`);
      }
      if (existing.adopted_at !== undefined) {
        throw new Error(`Handoff "${handoffId}" was already adopted by "${existing.adopted_by}"`);
      }
      if (Date.parse(existing.expires_at) <= nowMs) {
        throw new Error(`Handoff "${handoffId}" has expired`);
      }
      if (existing.target_conversation_id) {
        if (existing.target_conversation_id === targetConversationId) return existing;
        throw new Error(
          `Handoff "${handoffId}" is already reserved for conversation "${existing.target_conversation_id}"`,
        );
      }
      const other = this.hasActiveReservationForOther(existing.from_conversation_id, targetConversationId, nowMs);
      if (other) {
        throw new Error(
          `Source conversation "${existing.from_conversation_id}" already has handoff "${other.handoff_id}" reserved for "${other.target_conversation_id}"`,
        );
      }
      const next: HandoffRecord = {
        ...existing,
        target_conversation_id: targetConversationId,
      };
      writeJsonAtomic(filePath, next);
      return next;
    });
  }

  setTargetConversation(
    handoffId: string,
    targetConversationId: string,
    nowMs = Date.now(),
  ): HandoffRecord {
    const initial = this.get(handoffId);
    if (!initial) {
      throw new Error(`Handoff "${handoffId}" not found`);
    }
    return this.withSourceLock(initial.from_conversation_id, () =>
      this.reserveTargetUnderSourceLock(handoffId, targetConversationId, nowMs),
    );
  }

  /** Clear target_conversation_id if still unadopted and owned by targetConversationId (caller holds source lock). */
  releaseTargetReservationUnlocked(handoffId: string, targetConversationId: string): void {
    const filePath = this.fileFor(handoffId);
    withFileLock(`${filePath}.lock`, () => {
      const existing = readJsonFile<unknown>(filePath);
      if (!isValidRecord(existing, handoffId)) return;
      if (existing.adopted_at !== undefined) return;
      if (existing.target_conversation_id !== targetConversationId) return;
      const next: HandoffRecord = { ...existing };
      delete next.target_conversation_id;
      writeJsonAtomic(filePath, next);
    });
  }

  releaseTargetReservation(handoffId: string, targetConversationId: string): void {
    const initial = this.get(handoffId);
    if (!initial) return;
    this.withSourceLock(initial.from_conversation_id, () => {
      this.releaseTargetReservationUnlocked(handoffId, targetConversationId);
    });
  }

  pruneExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const { filePath, record } of this.readAll()) {
      if (Date.parse(record.expires_at) <= nowMs) {
        withFileLock(`${filePath}.lock`, () => {
          const current = readJsonFile<unknown>(filePath);
          if (!isValidRecord(current, record.handoff_id)) return;
          if (Date.parse(current.expires_at) <= nowMs) {
            try {
              fs.unlinkSync(filePath);
              removed++;
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
            }
          }
        });
      }
    }
    return removed;
  }
}
