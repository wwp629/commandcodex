import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AdoptedLineageEntry, SessionBinding } from "../types.js";
import { withFileLock } from "./file-lock.js";

const adoptedLineageEntrySchema = z.object({
  conversation_id: z.string().trim().min(1),
  max_timeline_sequence: z.number().int().nonnegative(),
  adopted_at: z.string().datetime(),
});

const MAX_ADOPTED_LINEAGE = 5;

const bindingSchema = z.object({
  conversation_id: z.string().trim().min(1),
  worker: z.string().trim().min(1),
  session_id: z.string().trim().min(1),
  cwd: z.string().min(1),
  turn_count: z.number().int().nonnegative(),
  turn_high_water: z.number().int().nonnegative().optional(),
  last_job_id: z.string(),
  latest_job_id: z.string().optional(),
  active_job_id: z.string().min(1).nullable().optional(),
  review_session_id: z.string().trim().min(1).optional(),
  review_worker: z.string().trim().min(1).optional(),
  latest_review_job_id: z.string().min(1).optional(),
  last_session_turn_job_id: z.string().optional(),
  last_session_usage: z.object({
    input_tokens: z.number().optional(),
    cached_input_tokens: z.number().optional(),
    output_tokens: z.number().optional(),
  }).optional(),
  last_session_usage_job_id: z.string().optional(),
  last_permission_mode: z.enum(["inherit", "read-only", "workspace-write", "bypass"]).optional(),
  last_network_access: z.boolean().optional(),
  last_git_fingerprint: z.string().optional(),
  last_git_head: z.string().optional(),
  last_git_files: z.array(z.string()).optional(),
  adopted_lineage: z.array(adoptedLineageEntrySchema).max(MAX_ADOPTED_LINEAGE).optional(),
  last_worker_context_tokens: z.number().int().nonnegative().optional(),
  last_worker_context_session_id: z.string().trim().min(1).optional(),
  review_turn_count: z.number().int().nonnegative().optional(),
  last_review_context_tokens: z.number().int().nonnegative().optional(),
  last_review_turn_input_tokens: z.number().int().nonnegative().optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function preserveTurnHighWater(binding: SessionBinding, previous?: SessionBinding): SessionBinding {
  const prior = previous?.worker === binding.worker && previous.session_id === binding.session_id
    ? previous.turn_high_water : undefined;
  if (prior === undefined && binding.turn_high_water === undefined) return binding;
  return { ...binding, turn_high_water: Math.max(prior ?? 0, binding.turn_high_water ?? 0, binding.turn_count) };
}

function mergeAdoptedLineage(
  existing: AdoptedLineageEntry[] | undefined,
  entry: AdoptedLineageEntry,
): AdoptedLineageEntry[] {
  const byConv = new Map<string, AdoptedLineageEntry>();
  for (const item of existing ?? []) {
    byConv.set(item.conversation_id, item);
  }
  const prev = byConv.get(entry.conversation_id);
  if (prev) {
    byConv.set(entry.conversation_id, {
      conversation_id: entry.conversation_id,
      max_timeline_sequence: Math.max(prev.max_timeline_sequence, entry.max_timeline_sequence),
      adopted_at: prev.adopted_at > entry.adopted_at ? prev.adopted_at : entry.adopted_at,
    });
  } else {
    byConv.set(entry.conversation_id, entry);
  }
  return [...byConv.values()]
    .sort((a, b) => a.adopted_at.localeCompare(b.adopted_at) || a.conversation_id.localeCompare(b.conversation_id))
    .slice(-MAX_ADOPTED_LINEAGE);
}

/**
 * Persistent 1:1 mapping between an Antigravity conversation_id and its paired worker session_id.
 */
export class BindingStore {
  constructor(readonly filePath: string) {}

  private loadMap(mode: "tolerant" | "mutation" | "strict" = "tolerant"): Record<string, SessionBinding> {
    const map: Record<string, SessionBinding> = Object.create(null);
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return map;
      if (mode !== "tolerant") throw err;
      console.error(`[commandcodex] Failed to read bindings file (${this.filePath}):`, err);
      return map;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a binding map");
      let invalid = 0;
      for (const [key, value] of Object.entries(parsed)) {
        const binding = bindingSchema.safeParse(value);
        if (binding.success && binding.data.conversation_id === key) map[key] = binding.data;
        else invalid++;
      }
      if (invalid) throw new Error(`Skipped ${invalid} invalid binding row(s)`);
    } catch (err) {
      if (mode === "strict") throw err;
      console.error(
        `[commandcodex] Failed to read bindings file (${this.filePath}):`,
        err instanceof Error ? err.message : String(err),
      );
      if (mode === "mutation") {
        const backup = `${this.filePath}.corrupt-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
        fs.copyFileSync(this.filePath, backup, fs.constants.COPYFILE_EXCL);
      }
    }
    return map;
  }

  private saveMap(map: Record<string, SessionBinding>): void {
    writeFileAtomic(this.filePath, `${JSON.stringify(map, null, 2)}\n`);
  }

  get(conversationId: string): SessionBinding | undefined {
    const map = this.loadMap();
    return map[conversationId];
  }

  set(binding: SessionBinding): void {
    const validated = bindingSchema.parse(binding);
    withFileLock(`${this.filePath}.lock`, () => {
      const map = this.loadMap("mutation");
      for (const existing of Object.values(map)) {
        if (existing.conversation_id !== validated.conversation_id &&
            existing.worker === validated.worker && existing.session_id === validated.session_id) {
          throw new Error(`Worker session is already bound to conversation "${existing.conversation_id}"`);
        }
      }
      map[validated.conversation_id] = preserveTurnHighWater(validated, map[validated.conversation_id]);
      this.saveMap(map);
    });
  }

  /** Merge pointers atomically without replacing a pairing established by another process. */
  update(conversationId: string, update: (binding: SessionBinding) => SessionBinding): void {
    withFileLock(`${this.filePath}.lock`, () => {
      const map = this.loadMap("mutation");
      if (!map[conversationId]) return;
      const next = update(map[conversationId]);
      if (next === map[conversationId]) return;
      const binding = bindingSchema.parse(next);
      if (binding.conversation_id !== conversationId || binding.worker !== map[conversationId].worker ||
          binding.session_id !== map[conversationId].session_id) {
        throw new Error("Binding updates cannot change pairing identity; use set instead");
      }
      map[conversationId] = preserveTurnHighWater(binding, map[conversationId]);
      this.saveMap(map);
    });
  }

  delete(conversationId: string): boolean {
    return withFileLock(`${this.filePath}.lock`, () => {
      const map = this.loadMap("mutation");
      if (!Object.hasOwn(map, conversationId)) return false;
      delete map[conversationId];
      this.saveMap(map);
      return true;
    });
  }

  /** Atomically transfer a binding to another conversation while preserving reverse uniqueness and adopted lineage. */
  transfer(
    fromConversationId: string,
    toConversationId: string,
    opts: { force?: boolean; maxTimelineSequence: number; adoptedAt?: string },
  ): { binding: SessionBinding; replaced?: SessionBinding } {
    if (!fromConversationId.trim() || !toConversationId.trim()) {
      throw new Error("Both source and target conversation_id are required for transfer");
    }
    if (fromConversationId === toConversationId) {
      throw new Error("Cannot transfer a binding to the same conversation");
    }
    if (!Number.isInteger(opts.maxTimelineSequence) || opts.maxTimelineSequence < 0) {
      throw new Error("maxTimelineSequence must be a non-negative integer");
    }
    return withFileLock(`${this.filePath}.lock`, () => {
      const map = this.loadMap("mutation");
      const source = map[fromConversationId];
      if (!source) {
        throw new Error(`Source binding "${fromConversationId}" not found`);
      }
      if (source.active_job_id != null) {
        throw new Error(`Cannot transfer binding while source job "${source.active_job_id}" is active`);
      }
      const target = map[toConversationId];
      if (target && !opts.force) {
        throw new Error(
          `Target conversation "${toConversationId}" already has a binding (session: ${target.session_id}); pass force=true to replace it`,
        );
      }
      if (target && target.active_job_id != null) {
        throw new Error(`Cannot replace target binding while job "${target.active_job_id}" is active`);
      }
      const now = opts.adoptedAt ?? new Date().toISOString();
      const next = bindingSchema.parse({
        conversation_id: toConversationId,
        worker: source.worker,
        session_id: source.session_id,
        cwd: source.cwd,
        turn_count: source.turn_count,
        turn_high_water: source.turn_high_water,
        last_job_id: source.last_job_id,
        latest_job_id: source.latest_job_id,
        active_job_id: null,
        review_session_id: source.review_session_id,
        review_worker: source.review_worker,
        latest_review_job_id: source.latest_review_job_id,
        last_session_turn_job_id: source.last_session_turn_job_id,
        last_session_usage: source.last_session_usage,
        last_session_usage_job_id: source.last_session_usage_job_id,
        last_permission_mode: source.last_permission_mode,
        last_network_access: source.last_network_access,
        last_git_fingerprint: source.last_git_fingerprint,
        last_git_head: source.last_git_head,
        last_git_files: source.last_git_files,
        adopted_lineage: mergeAdoptedLineage(source.adopted_lineage, {
          conversation_id: fromConversationId,
          max_timeline_sequence: opts.maxTimelineSequence,
          adopted_at: now,
        }),
        last_worker_context_tokens: source.last_worker_context_tokens,
        last_worker_context_session_id: source.last_worker_context_session_id,
        review_turn_count: source.review_turn_count,
        last_review_context_tokens: source.last_review_context_tokens,
        last_review_turn_input_tokens: source.last_review_turn_input_tokens,
        created_at: source.created_at,
        updated_at: now,
      });
      delete map[fromConversationId];
      map[toConversationId] = next;
      this.saveMap(map);
      return { binding: next, replaced: target };
    });
  }

  list(): SessionBinding[] {
    return this.listBindings("tolerant");
  }

  listStrict(): SessionBinding[] {
    return this.listBindings("strict");
  }

  withStrictBindings<T>(action: (bindings: SessionBinding[]) => T): T {
    return withFileLock(this.filePath + ".lock", () => action(Object.values(this.loadMap("strict"))));
  }

  private listBindings(mode: "tolerant" | "strict"): SessionBinding[] {
    return Object.values(this.loadMap(mode)).sort((a, b) =>
      b.updated_at.localeCompare(a.updated_at),
    );
  }
}
