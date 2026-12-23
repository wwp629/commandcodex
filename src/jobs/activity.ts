import type { JobMeta } from "../types.js";
import { safeSliceHead } from "../store/run-store.js";

function clipActivity(text: string | undefined, maxChars = 120): string | undefined {
  if (!text) return undefined;
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= maxChars ? compact : `${safeSliceHead(compact, maxChars - 3)}...`;
}

export function activityFields(meta: JobMeta, now = Date.now()) {
  const last = Date.parse(meta.last_activity_at ?? meta.created_at);
  return {
    phase: meta.phase,
    reconnect_count: meta.reconnect_count,
    last_error: meta.last_error,
    permission_mode: meta.permission_mode,
    binding_origin: meta.binding_origin ?? (meta.conversation_id?.startsWith("cwd:") ? "cwd" : "conversation"),
    timeline_sequence: meta.timeline_sequence,
    role: meta.role,
    model: meta.model,
    reasoning_effort: meta.reasoning_effort,
    fallback_from: meta.fallback_from,
    review_target: meta.review_target,
    allowed_paths: meta.allowed_paths,
    turn_baseline_ref: meta.turn_baseline_ref,
    review_scope: meta.review_scope,
    review_result: meta.review_result,
    has_turn_diff: meta.has_turn_diff,
    has_reasoning: meta.has_reasoning,
    warnings: meta.warnings?.length ? [...meta.warnings] : undefined,
    last_activity_at: meta.last_activity_at,
    current_activity: clipActivity(meta.current_activity),
    idle_seconds: meta.status === "running" ? Math.max(0, (now - last) / 1000) : undefined,
    idle_timeout_seconds: (meta.idle_timeout_seconds ?? 0) > 0 ? meta.idle_timeout_seconds : undefined,
  };
}
