import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ConversationUsageStats, HistoryRow, InspectSection, JobBrief, JobMeta, TokenUsage } from "../types.js";
import { withFileLock } from "./file-lock.js";

export interface RunQuery {
  conversationId?: string;
  worker?: string;
  sessionId?: string;
  limit?: number;
  offset?: number;
}

export function aggregateConversationUsage(metas: JobMeta[]): ConversationUsageStats {
  const unique = new Map<string, JobMeta>();
  for (const meta of metas) {
    const previous = unique.get(meta.job_id);
    if (!previous || meta.updated_at >= previous.updated_at) unique.set(meta.job_id, meta);
  }
  const total: ConversationUsageStats = { total_input_tokens: 0, total_cached_input_tokens: 0,
    total_output_tokens: 0, cache_hit_rate: null, jobs_with_usage: 0, jobs_missing_usage: 0, by_session: {} };
  const groups = new Map<string, JobMeta[]>();
  const sessionTotals = new Map<string, ConversationUsageStats["by_session"][string]>();
  const valid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const validUsage = (usage: TokenUsage | undefined): usage is TokenUsage =>
    Boolean(usage && [usage.input_tokens, usage.cached_input_tokens, usage.output_tokens].some(valid));
  const add = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);
  for (const meta of unique.values()) {
    const id = meta.session_id ?? "(unknown)";
    const group = groups.get(id) ?? [];
    group.push(meta);
    groups.set(id, group);
    if (validUsage(meta.session_usage ?? meta.turn_usage ?? meta.usage)) total.jobs_with_usage++;
    else total.jobs_missing_usage++;
  }
  for (const [id, metas] of groups) {
    const latest = metas.filter((meta) => validUsage(meta.session_usage)).sort((a, b) =>
      b.created_at.localeCompare(a.created_at) || (b.timeline_sequence ?? 0) - (a.timeline_sequence ?? 0) ||
      b.job_id.localeCompare(a.job_id))[0];
    const usages = latest ? [latest.session_usage!] : metas.map((meta) => meta.turn_usage ?? meta.usage).filter(validUsage);
    const group = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0,
      cache_hit_rate: null as number | null, jobs: metas.length };
    for (const usage of usages) {
      group.input_tokens = add(group.input_tokens, valid(usage.input_tokens) ? usage.input_tokens : 0);
      group.cached_input_tokens = add(group.cached_input_tokens, valid(usage.cached_input_tokens) ? usage.cached_input_tokens : 0);
      group.output_tokens = add(group.output_tokens, valid(usage.output_tokens) ? usage.output_tokens : 0);
    }
    group.cache_hit_rate = group.input_tokens > 0 ? group.cached_input_tokens / group.input_tokens : null;
    sessionTotals.set(id, group);
    total.total_input_tokens = add(total.total_input_tokens, group.input_tokens);
    total.total_cached_input_tokens = add(total.total_cached_input_tokens, group.cached_input_tokens);
    total.total_output_tokens = add(total.total_output_tokens, group.output_tokens);
  }
  total.cache_hit_rate = total.total_input_tokens > 0 ? total.total_cached_input_tokens / total.total_input_tokens : null;
  total.by_session = Object.fromEntries(sessionTotals);
  return total;
}

export function historyRow(meta: JobMeta, brief?: JobBrief): HistoryRow {
  const preview = brief?.last_message?.replace(/\s+/g, " ");
  return { job_id: meta.job_id, worker: meta.worker, kind: meta.kind, status: meta.status,
    conversation_id: meta.conversation_id, session_id: meta.session_id, turn_number: meta.turn_number,
    timeline_sequence: meta.timeline_sequence, created_at: meta.created_at, duration_ms: meta.duration_ms,
    permission_mode: meta.permission_mode, model: meta.model, reasoning_effort: meta.reasoning_effort, usage: meta.usage,
    turn_usage: meta.turn_usage, session_usage: meta.session_usage,
    ...(meta.turn_usage_unavailable_reason === undefined ? {} : { turn_usage_unavailable_reason: meta.turn_usage_unavailable_reason }),
    ...(meta.usage_delta_since_last_recorded === undefined ? {} : { usage_delta_since_last_recorded: meta.usage_delta_since_last_recorded }),
    ...(meta.usage_delta_since_job_id === undefined ? {} : { usage_delta_since_job_id: meta.usage_delta_since_job_id }),
    review_verdict: meta.review_result?.verdict, has_turn_diff: meta.has_turn_diff, has_reasoning: meta.has_reasoning,
    last_message_preview: preview && preview.length > 240 ? safeSliceHead(preview, 237) + "..." : preview || undefined };
}

/** Recent request costs and cache use, not an estimate of context window occupancy. */
export function computeRecentTrend(metas: JobMeta[]) {
  const recent = metas.map((meta) => ({ ...meta,
    usage: meta.session_usage ? meta.turn_usage : (meta.turn_usage ?? meta.usage),
    turn_usage: undefined, session_usage: undefined,
  })).filter((m) => (m.status === "completed" || m.status === "failed") &&
    m.usage && Number.isFinite(m.duration_ms))
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || (b.timeline_sequence ?? 0) - (a.timeline_sequence ?? 0) ||
      b.job_id.localeCompare(a.job_id)).slice(0, 5);
  const usage = recent[0]?.usage;
  const totals = aggregateConversationUsage(recent);
  return {
    turns_sampled: recent.length,
    avg_duration_ms: recent.length ? Math.round(recent.reduce((sum, m) => sum + m.duration_ms!, 0) / recent.length) : null,
    last_input_tokens: usage?.input_tokens ?? null,
    last_uncached_input_tokens: usage?.input_tokens === undefined ? null : Math.max(0, usage.input_tokens - (usage.cached_input_tokens ?? 0)),
    last_output_tokens: usage?.output_tokens ?? null,
    recent_cache_hit_rate: totals.cache_hit_rate,
  };
}

export const DEFAULT_INSPECT_MAX_CHARS = 20_000;
const EVENT_TAIL_BYTES = 256 * 1024;
const CRITICAL_EVENT_TYPES = new Set(["thread.started", "session.started", "turn.completed", "turn.failed", "error"]);
const MARKDOWN_FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

type LogFile = "events.jsonl" | "stderr.log";

interface LogState {
  bytes: number;
  truncated: boolean;
  endsWithNewline: boolean;
  tailBytes: number;
}

function formatTimestampForId(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/**
 * Write a file atomically via a temporary sibling file + rename.
 */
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

export function safeSliceHead(text: string, maxChars: number): string {
  const head = text.slice(0, Math.max(0, maxChars));
  const last = head.charCodeAt(head.length - 1);
  return last >= 0xD800 && last <= 0xDBFF ? head.slice(0, -1) : head;
}

export function safeSliceTail(text: string, maxChars: number): string {
  const length = Math.floor(maxChars);
  if (!(length > 0)) return "";
  const start = Math.max(0, text.length - length);
  const first = text.charCodeAt(start);
  return text.slice(first >= 0xDC00 && first <= 0xDFFF ? start + 1 : start);
}

export function truncateTail(text: string, maxChars: number): {
  content: string;
  truncated: boolean;
} {
  const content = safeSliceTail(text, maxChars);
  return { content, truncated: content.length < text.length };
}

export function truncateHead(text: string, maxChars: number): {
  content: string;
  truncated: boolean;
} {
  const content = safeSliceHead(text, maxChars);
  return { content, truncated: content.length < text.length };
}

export function paginateText(text: string, maxChars: number, offset = 0, preferLines = false) {
  offset = Math.min(text.length, Math.max(0, Math.floor(offset) || 0));
  const first = text.charCodeAt(offset);
  if (offset > 0 && first >= 0xDC00 && first <= 0xDFFF) offset++;
  let content = safeSliceHead(text.slice(offset), maxChars);
  const truncated = offset + content.length < text.length;
  if (preferLines && truncated) {
    const boundary = content.lastIndexOf("\n") + 1;
    if (boundary > 0) content = safeSliceHead(content, boundary);
  }
  return { content, truncated, total_chars: text.length, offset, returned_chars: content.length,
    ...(truncated ? { next_offset: offset + content.length } : {}) };
}

export function readFileRange(fd: number, offset: number, length: number, chunkBytes = length): Buffer {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const count = fs.readSync(fd, buffer, read, Math.min(chunkBytes, length - read), offset + read);
    if (count === 0) break;
    read += count;
  }
  return buffer.subarray(0, read);
}

function findStraddlingMarkdownLinkStart(text: string, maxChars: number): number | undefined {
  let i = 0;
  while (i < maxChars) {
    const openBracket = text.indexOf("[", i);
    if (openBracket < 0 || openBracket >= maxChars) return undefined;
    const closeBracket = text.indexOf("](", openBracket + 1);
    if (closeBracket < 0) return undefined;
    const label = text.slice(openBracket + 1, closeBracket);
    if (label.includes("[") || label.includes("]") || label.includes("\n")) {
      i = openBracket + 1;
      continue;
    }
    let depth = 1;
    let pos = closeBracket + 2;
    while (pos < text.length && depth > 0 && text[pos] !== "\n") {
      if (text[pos] === "(") depth += 1;
      else if (text[pos] === ")") depth -= 1;
      pos += 1;
    }
    if (depth === 0) {
      if (pos > maxChars) return openBracket > 0 ? openBracket : undefined;
      i = pos;
    } else {
      i = openBracket + 1;
    }
  }
  return undefined;
}

function lineEnd(text: string, start: number): number {
  const end = text.indexOf("\n", start);
  return end < 0 ? text.length : end;
}

function isTableDivider(line: string): boolean {
  const row = line.trim();
  return row.includes("|") && row.replace(/^\||\|$/g, "").split("|").every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function cutMarkdown(text: string, cut: number, maxChars: number): string {
  let fence: { start: number; end: number; marker: string } | undefined;
  let start = 0;
  while (start < cut) {
    const end = lineEnd(text, start);
    const line = text.slice(start, end).replace(/\r$/, "");
    const match = MARKDOWN_FENCE.exec(line);
    if (fence) {
      if (match && match[1][0] === fence.marker[0] && match[1].length >= fence.marker.length &&
          !match[2].trim() && end <= cut) fence = undefined;
    } else if (match && (match[1][0] !== "`" || !match[2].includes("`"))) {
      fence = { start, end, marker: match[1] };
    } else if (line.includes("|")) {
      const dividerEnd = lineEnd(text, end + 1);
      if (isTableDivider(text.slice(end + 1, dividerEnd))) {
        let lastRowEnd = dividerEnd;
        while (lastRowEnd + 1 < cut) {
          const rowEnd = lineEnd(text, lastRowEnd + 1);
          const row = text.slice(lastRowEnd + 1, rowEnd);
          if (!row.includes("|") || MARKDOWN_FENCE.test(row)) break;
          if (rowEnd > cut) {
            cut = lastRowEnd === dividerEnd ? start : lastRowEnd;
            break;
          }
          lastRowEnd = rowEnd;
        }
        if (lastRowEnd === dividerEnd) return safeSliceHead(text, start).trimEnd();
        start = lastRowEnd + 1;
        continue;
      }
    }
    start = end + 1;
  }
  if (!fence) return safeSliceHead(text, cut).replace(/\r$/, "");

  const before = safeSliceHead(text, fence.start).trimEnd();
  if (before.length >= Math.ceil(maxChars * 0.4)) return before;
  const closer = "\n" + fence.marker;
  const boundary = text.lastIndexOf("\n", Math.min(cut, maxChars - closer.length));
  return boundary >= fence.end ? safeSliceHead(text, boundary).replace(/\r$/, "") + closer : before;
}

export function truncateHeadAtBoundary(text: string, maxChars: number): {
  content: string;
  truncated: boolean;
} {
  if (text.length <= maxChars) {
    return { content: text, truncated: false };
  }
  if (maxChars <= 0) {
    return { content: "", truncated: true };
  }
  const head = safeSliceHead(text, maxChars);
  let cut = head.length;
  if (text[cut] !== "\n") {
    const paragraph = head.lastIndexOf("\n\n");
    const line = head.lastIndexOf("\n");
    if (paragraph >= Math.floor(maxChars * 0.65)) cut = safeSliceHead(head, paragraph).trimEnd().length;
    else if (line >= Math.floor(maxChars * 0.5)) cut = line;
    else {
      const link = findStraddlingMarkdownLinkStart(text, cut);
      if (link !== undefined) {
        const before = safeSliceHead(head, link).trimEnd();
        if (before) cut = before.length;
      }
    }
  }
  return { content: cutMarkdown(text, cut, maxChars), truncated: true };
}

/**
 * Persistent disk repository for run artifacts under `<runsDir>/<jobId>/`.
 */
export class RunStore {
  private readonly logStates = new Map<string, LogState>();

  constructor(
    readonly runsDir: string,
    readonly maxLogBytes = 50 * 1024 * 1024,
  ) {
    if (!Number.isSafeInteger(maxLogBytes) || maxLogBytes <= 0) {
      throw new RangeError("maxLogBytes must be a positive safe integer");
    }
  }

  ensureReady(): void {
    fs.mkdirSync(this.runsDir, { recursive: true });
  }

  createJobId(now = new Date()): string {
    const suffix = crypto.randomBytes(3).toString("hex");
    return `${formatTimestampForId(now)}-${suffix}`;
  }

  runDir(jobId: string): string {
    if (!jobId || jobId === "." || jobId === ".." || path.basename(jobId) !== jobId) {
      throw new Error("Invalid job_id");
    }
    const safeId = path.basename(jobId);
    return path.join(this.runsDir, safeId);
  }

  artifactPath(
    jobId: string,
    file:
      | "meta.json"
      | "prompt.md"
      | "events.jsonl"
      | "stderr.log"
      | "last-message.md"
      | "reasoning.md"
      | "turn.patch"
      | "summary.json",
  ): string {
    return path.join(this.runDir(jobId), file);
  }

  private maxRecordedSequence(): number {
    if (!fs.existsSync(this.runsDir)) return 0;
    let max = 0;
    for (const entry of fs.readdirSync(this.runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const seq = this.getMeta(entry.name)?.timeline_sequence;
      if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > max) max = seq;
    }
    return max;
  }

  createRun(meta: JobMeta, prompt?: string): void {
    this.ensureReady();
    meta.timeline_sequence = withFileLock(path.join(this.runsDir, ".sequence.lock"), () => {
      const file = path.join(this.runsDir, ".sequence");
      let previous = 0;
      try {
        const raw = fs.readFileSync(file, "utf8").trim();
        const parsed = raw ? Number(raw) : Number.NaN;
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          console.error(`[commandcodex] Recovering corrupt timeline sequence file (${file})`);
          previous = this.maxRecordedSequence();
        } else {
          previous = parsed;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        previous = this.maxRecordedSequence();
      }
      writeFileAtomic(file, String(previous + 1));
      return previous + 1;
    });
    const dir = this.runDir(meta.job_id);
    fs.mkdirSync(dir, { recursive: true });
    this.writeMeta(meta);
    if (prompt !== undefined) fs.writeFileSync(this.artifactPath(meta.job_id, "prompt.md"), prompt, "utf8");
    fs.writeFileSync(this.artifactPath(meta.job_id, "events.jsonl"), "", "utf8");
    fs.writeFileSync(this.artifactPath(meta.job_id, "stderr.log"), "", "utf8");
    this.logStates.delete(this.artifactPath(meta.job_id, "events.jsonl"));
    this.logStates.delete(this.artifactPath(meta.job_id, "stderr.log"));
  }

  writeMeta(meta: JobMeta): void {
    writeFileAtomic(
      this.artifactPath(meta.job_id, "meta.json"),
      `${JSON.stringify(meta, null, 2)}\n`,
    );
  }

  appendEventLine(jobId: string, line: string): { truncated: boolean } {
    return this.appendLog(
      jobId,
      "events.jsonl",
      line.endsWith("\n") ? line : `${line}\n`,
    );
  }

  appendStderr(jobId: string, chunk: string): { truncated: boolean } {
    return this.appendLog(jobId, "stderr.log", chunk);
  }

  private appendLog(jobId: string, file: LogFile, text: string): { truncated: boolean } {
    const filePath = this.artifactPath(jobId, file);
    const message = `...(log truncated at ${this.maxLogBytes} bytes)`;
    const marker = file === "events.jsonl"
      ? `${JSON.stringify({ type: "warning", message })}\n`
      : `${message}\n`;
    const bytes = Buffer.byteLength(text, "utf8");
    const state = this.getLogState(filePath, file);
    if (state.truncated) {
      if (file === "events.jsonl") this.appendCriticalEvent(filePath, state, text, bytes);
      return { truncated: true };
    }
    const remaining = Math.max(0, this.maxLogBytes - state.bytes);
    if (bytes < remaining) {
      fs.appendFileSync(filePath, text, "utf8");
      state.bytes += bytes;
      if (bytes > 0) state.endsWithNewline = text.endsWith("\n");
      return { truncated: false };
    }

    // Keep complete event lines; stderr can use the remaining UTF-8 byte budget.
    const payload = bytes <= remaining ? text : file === "events.jsonl"
      ? ""
      : new StringDecoder("utf8").write(Buffer.from(text, "utf8").subarray(0, remaining));
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    const endsWithNewline = payloadBytes > 0 ? payload.endsWith("\n") : state.endsWithNewline;
    const separator = state.bytes + payloadBytes > 0 && !endsWithNewline ? "\n" : "";
    // The byte cap covers captured output, plus one bounded marker line.
    const append = payload + separator + marker;
    fs.appendFileSync(filePath, append, "utf8");
    state.bytes += Buffer.byteLength(append, "utf8");
    state.endsWithNewline = true;
    state.truncated = true;
    if (file === "events.jsonl" && bytes > remaining) this.appendCriticalEvent(filePath, state, text, bytes);
    return { truncated: true };
  }

  private appendCriticalEvent(filePath: string, state: LogState, text: string, bytes: number): void {
    if (bytes > EVENT_TAIL_BYTES - state.tailBytes) return;
    let event;
    try { event = JSON.parse(text); }
    catch { return; }
    const itemType = event?.item?.type;
    if (!CRITICAL_EVENT_TYPES.has(event?.type) && itemType !== "agent_message" && itemType !== "assistant_message") return;
    fs.appendFileSync(filePath, text, "utf8");
    state.bytes += bytes;
    state.tailBytes += bytes;
  }

  private getLogState(filePath: string, file: LogFile): LogState {
    const cached = this.logStates.get(filePath);
    if (cached) return cached;
    const state: LogState = { bytes: 0, truncated: false, endsWithNewline: true, tailBytes: 0 };
    try {
      const fd = fs.openSync(filePath, "r");
      try {
        state.bytes = fs.fstatSync(fd).size;
        const length = Math.min(state.bytes, (file === "events.jsonl" ? EVENT_TAIL_BYTES : 0) + 128);
        const tail = readFileRange(fd, state.bytes - length, length);
        const raw = tail.toString("utf8");
        const marker = file === "events.jsonl"
          ? /(?:^|\n)\{"type":"warning","message":"\.\.\.\(log truncated at \d+ bytes\)"\}\n/.exec(raw)
          : /\.\.\.\(log truncated at \d+ bytes\)\n$/.exec(raw);
        state.truncated = marker !== null;
        if (marker) state.tailBytes = Buffer.byteLength(raw.slice(marker.index + marker[0].length));
        if (tail.length) state.endsWithNewline = tail[tail.length - 1] === 10;
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    this.logStates.set(filePath, state);
    return state;
  }

  writeLastMessage(jobId: string, content: string): void {
    writeFileAtomic(this.artifactPath(jobId, "last-message.md"), content);
  }

  writeReasoning(jobId: string, content: string): void {
    writeFileAtomic(this.artifactPath(jobId, "reasoning.md"), content);
  }

  writeTurnPatch(jobId: string, content: string): void {
    writeFileAtomic(this.artifactPath(jobId, "turn.patch"), content);
  }

  writeSummary(jobId: string, summary: JobBrief): void {
    writeFileAtomic(
      this.artifactPath(jobId, "summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
    );
  }

  getMeta(jobId: string): JobMeta | undefined {
    const metaFile = this.artifactPath(jobId, "meta.json");
    if (!fs.existsSync(metaFile)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(metaFile, "utf8")) as JobMeta;
    } catch {
      return undefined;
    }
  }

  getSummary(jobId: string): JobBrief | undefined {
    const summaryFile = this.artifactPath(jobId, "summary.json");
    if (!fs.existsSync(summaryFile)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(summaryFile, "utf8")) as JobBrief;
    } catch {
      return undefined;
    }
  }

  listRuns(limit = 20): JobMeta[] {
    return this.queryRuns({ limit });
  }

  queryRuns(query: RunQuery = {}): JobMeta[] {
    if (!fs.existsSync(this.runsDir)) return [];
    const entries = fs.readdirSync(this.runsDir, { withFileTypes: true });
    const metas: JobMeta[] = [];

    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name);

    for (const dirName of dirs) {
      const meta = this.getMeta(dirName);
      if (meta && typeof meta.created_at === "string" &&
          (query.conversationId === undefined || meta.conversation_id === query.conversationId) &&
          (query.worker === undefined || meta.worker === query.worker) &&
          (query.sessionId === undefined || meta.session_id === query.sessionId)) {
        metas.push(meta);
      }
    }
    metas.sort((a, b) => {
      const aSeq = a.timeline_sequence, bSeq = b.timeline_sequence;
      const sequence = Number.isFinite(aSeq) && Number.isFinite(bSeq) ? bSeq! - aSeq! : 0;
      return sequence || b.created_at.localeCompare(a.created_at) || b.job_id.localeCompare(a.job_id);
    });
    const offset = Math.max(0, query.offset ?? 0);
    return metas.slice(offset, offset + Math.max(0, query.limit ?? 20));
  }

  readArtifact(
    jobId: string,
    section: Exclude<InspectSection, "diff" | "failed_commands">,
    options: { tailLines?: number; maxChars?: number; offset?: number } = {},
  ): {
    file_path: string;
    content: string;
    truncated: boolean;
    total_chars: number;
    offset: number;
    returned_chars: number;
    next_offset?: number;
    partial_json?: boolean;
  } {
    const maxChars = Math.max(0, Math.floor(options.maxChars ?? DEFAULT_INSPECT_MAX_CHARS));
    const fileMap: Record<Exclude<InspectSection, "diff" | "failed_commands">, string> = {
      summary: this.artifactPath(jobId, "summary.json"),
      last_message: this.artifactPath(jobId, "last-message.md"),
      events: this.artifactPath(jobId, "events.jsonl"),
      stderr: this.artifactPath(jobId, "stderr.log"),
      prompt: this.artifactPath(jobId, "prompt.md"),
      reasoning: this.artifactPath(jobId, "reasoning.md"),
      turn_diff: this.artifactPath(jobId, "turn.patch"),
    };

    const filePath = fileMap[section];
    if (!fs.existsSync(filePath)) {
      return {
        file_path: filePath,
        content: `(artifact "${section}" does not exist yet for job ${jobId})`,
        truncated: false,
        total_chars: 0,
        offset: 0,
        returned_chars: 0,
      };
    }

    let raw: string;
    let bytesTruncated = false;
    let eventPrefix: string | undefined;
    const tailRead = section === "events" || section === "stderr";
    if (tailRead) {
      const fd = fs.openSync(filePath, "r");
      try {
        const size = fs.fstatSync(fd).size;
        const readBytes = Math.max(maxChars * 4, 65536);
        const byteOffset = Math.max(0, size - readBytes);
        let tail = readFileRange(fd, byteOffset, Math.min(size, readBytes));
        if (byteOffset > 0) {
          bytesTruncated = true;
          const newline = tail.indexOf(10);
          if (newline >= 0 && newline < tail.length - 1) {
            tail = tail.subarray(newline + 1);
          } else {
            let start = 0;
            while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
            tail = tail.subarray(start);
            if (section === "events") {
              let lineStart = byteOffset;
              while (lineStart > 0) {
                const length = Math.min(lineStart, 65536);
                lineStart -= length;
                const previous = readFileRange(fd, lineStart, length).lastIndexOf(10);
                if (previous < 0) continue;
                lineStart += previous + 1;
                break;
              }
              const prefix = readFileRange(fd, lineStart, Math.min(size - lineStart, Math.max(0, maxChars) * 4));
              eventPrefix = new StringDecoder("utf8").write(prefix).split("\n", 1)[0];
            }
          }
        }
        raw = tail.toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } else {
      raw = fs.readFileSync(filePath, "utf8");
      if (!(options.tailLines && options.tailLines > 0)) {
        const page = paginateText(raw, maxChars, options.offset);
        return { file_path: filePath, ...page,
          ...(section === "summary" && (page.truncated || page.offset > 0) ? { partial_json: true } : {}) };
      }
    }
    const totalChars = raw.length;

    if (options.tailLines && options.tailLines > 0) {
      const lines = raw.split("\n");
      const trailingNewline = raw.endsWith("\n");
      if (trailingNewline) lines.pop();
      if (lines.length > options.tailLines) {
        raw = lines.slice(-options.tailLines).join("\n") + (trailingNewline ? "\n" : "");
      }
    }

    const bounded =
      tailRead
        ? truncateTail(raw, maxChars)
        : truncateHead(raw, maxChars);
    let offset = tailRead ? Math.max(0, totalChars - bounded.content.length) : 0;
    if (section === "events" && (bounded.truncated || eventPrefix !== undefined)) {
      const newline = raw.indexOf("\n", Math.max(0, raw.length - maxChars - 1));
      bounded.content = newline === -1 ? "" : raw.slice(newline + 1);
      offset = totalChars - bounded.content.length;
      if (!bounded.content || eventPrefix !== undefined) {
        const lastEnd = raw.endsWith("\n") ? raw.length - 1 : raw.length;
        const lastLine = eventPrefix ?? raw.slice(raw.lastIndexOf("\n", lastEnd - 1) + 1, lastEnd);
        const notice = safeSliceHead("...(event line truncated)", maxChars);
        bounded.content = safeSliceHead(lastLine, maxChars - notice.length) + notice;
        offset = 0;
      }
    }

    const truncated = bytesTruncated || raw.length < totalChars || bounded.truncated;
    return {
      file_path: filePath,
      content: bounded.content,
      truncated,
      total_chars: totalChars,
      offset,
      returned_chars: bounded.content.length,
      ...(section === "summary" && truncated ? { partial_json: true } : {}),
    };
  }
}
