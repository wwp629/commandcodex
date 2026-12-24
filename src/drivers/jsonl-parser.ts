import type { ParsedEvent, TokenUsage } from "../types.js";
import { StringDecoder } from "node:string_decoder";
import { LINE_TRUNCATED_SUFFIX } from "./process-group.js";
import { classifyIsolatedBwrap, confirmedIsolatedBwrap, ISOLATED_BWRAP_WARNING } from "../jobs/verify-commands.js";
export { isIsolatedBwrapCommand } from "../jobs/verify-commands.js";

export interface JsonlSnapshot {
  reconnectCount: number;
  lastReconnectError?: string;
  sessionId?: string;
  usage?: TokenUsage;
  turnUsage?: TokenUsage;
  contextTokens?: number;
  lastAgentMessage?: string;
  commandsRun: string[];
  filesTouched: string[];
  recentActivity: string[];
  rawTailLines: string[];
  errors: string[];
  warnings: string[];
  reasoningBlocks: string[];
  reasoningTruncated: boolean;
  oversizedAgentMessageTruncated: boolean;
  latestAgentMessageTruncated: boolean;
  isolatedBwrapDetected: boolean;
  isolatedBwrapPending: boolean;
  isolatedBwrapConfirmed: boolean;
  turnFailed: boolean;
  turnCompleted: boolean;
}

const MAX_COMMANDS = 30;
const MAX_ACTIVITY = 25;
const MAX_RAW_TAIL = 40;
export const JSONL_RAW_TAIL_MAX_BYTES = 256 * 1024;
const MAX_ERRORS = 20;
const MAX_REASONING_BLOCKS = 500;
const MAX_REASONING_BYTES = 2 * 1024 * 1024;
const MODEL_MISMATCH_WARNING = "model_mismatch_on_resume";

function isModelMismatchAdvisory(text: string): boolean {
  return /^This session was recorded with model .+ but is resuming with /i.test(text);
}

export function isReconnectMessage(text: string): boolean {
  return /reconnecting|waiting for network|connection failed|error sending request/i.test(text);
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return undefined;
}

function safeToString(val: unknown): string {
  if (typeof val === "string") return val;
  if (
    typeof val === "number" ||
    typeof val === "boolean" ||
    typeof val === "bigint"
  ) {
    return `${val}`;
  }
  try {
    return JSON.stringify(val) ?? "";
  } catch {
    return "[unprintable]";
  }
}

function asString(val: unknown): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

export function explicitCommandText(event: ParsedEvent): string | undefined {
  if (event.commandFromOutput) return undefined;
  if (!event.commandArgv) return event.command;
  const raw = asRecord(event.raw);
  return asString((asRecord(raw?.item) ?? raw)?.command);
}

function asNumber(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function extractTextFromContent(val: unknown): string | undefined {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    const chunks: string[] = [];
    for (const part of val) {
      const rec = asRecord(part);
      const t = asString(rec?.text) ?? asString(rec?.content);
      if (t) chunks.push(t);
    }
    return chunks.length > 0 ? chunks.join("\n") : undefined;
  }
  return undefined;
}

function pushBounded(list: string[], item: string, limit: number): void {
  if (!item) return;
  list.push(item);
  if (list.length > limit) {
    list.splice(0, list.length - limit);
  }
}

function pushUniqueBounded(list: string[], item: string, limit: number): void {
  if (!item) return;
  if (!list.includes(item)) {
    pushBounded(list, item, limit);
  }
}

function parseUsage(raw: unknown): TokenUsage | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const input = asNumber(rec.input_tokens);
  const cached =
    asNumber(rec.cached_input_tokens) ??
    asNumber(rec.cache_read_input_tokens) ??
    asNumber(rec.cache_read_tokens);
  const output = asNumber(rec.output_tokens);
  if (input === undefined && cached === undefined && output === undefined) {
    return undefined;
  }
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
  };
}

function parseAgyUsage(raw: unknown): TokenUsage | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const uncachedInput = asNumber(rec.input_tokens);
  const cacheRead =
    asNumber(rec.cache_read_tokens) ??
    asNumber(rec.cache_read_input_tokens);
  const cachedDirect = asNumber(rec.cached_input_tokens);
  const output = asNumber(rec.output_tokens);
  if (
    uncachedInput === undefined &&
    cacheRead === undefined &&
    cachedDirect === undefined &&
    output === undefined
  ) {
    return undefined;
  }
  if (cacheRead !== undefined) {
    return {
      input_tokens: (uncachedInput ?? 0) + cacheRead,
      cached_input_tokens: cacheRead,
      output_tokens: output,
    };
  }
  return {
    input_tokens: uncachedInput,
    cached_input_tokens: cachedDirect,
    output_tokens: output,
  };
}

/**
 * Tolerant, duck-typed JSONL stream parser.
 * Never throws on malformed lines or future CLI schema changes.
 */
export class JsonlStreamParser {
  private buffer = "";
  private sessionId?: string;
  private usage?: TokenUsage;
  private lastContextTokens?: number;
  private lastAgentMessage?: string;
  private fallbackAgentMessage?: string;
  private readonly commandsRun: string[] = [];
  private readonly filesTouched = new Set<string>();
  private readonly recentActivity: string[] = [];
  private readonly rawTailLines: { text: string; bytes: number }[] = [];
  private rawTailBytes = 0;
  private readonly errors: string[] = [];
  private readonly warnings = new Set<string>();
  private readonly reasoning: { id?: string; text: string; bytes: number }[] = [];
  private reasoningTruncated = false;
  private oversizedAgentMessageTruncated = false;
  private latestAgentMessageTruncated = false;
  private readonly pendingBwrapCommands = new Map<string, "single" | "compound">();
  private readonly pendingToolCommands = new Map<string, string>();
  private readonly pendingToolFiles = new Map<string, string[]>();
  private readonly assistantMessageUsages = new Map<string, TokenUsage>();
  private anonAssistantMsgSeq = 0;
  private readonly agyResponseByStep = new Map<number, string>();
  private isolatedBwrapConfirmed = false;
  private turnFailed = false;
  private turnCompleted = false;
  private reconnectCount = 0;
  private lastReconnectError?: string;

  get filesTouchedCount(): number {
    return this.filesTouched.size;
  }

  get warningCount(): number {
    return this.warnings.size + Number(this.isolatedBwrapConfirmed);
  }

  getWarnings(includeInterruptedBwrap = false): string[] {
    const warnings = [...this.warnings];
    if (this.isolatedBwrapConfirmed || (includeInterruptedBwrap && this.pendingBwrapCommands.size)) {
      warnings.push(ISOLATED_BWRAP_WARNING);
    }
    return warnings;
  }

  getActivity() {
    return {
      sessionId: this.sessionId,
      usage: this.usage,
      reasoningTruncated: this.reasoningTruncated,
      commandsRun: this.commandsRun.slice(-3),
      recentActivity: [...new Set(this.recentActivity)].slice(-3),
      errors: [...this.errors],
    };
  }

  private captureRawLine(line: string, structured = false): void {
    const max = JSONL_RAW_TAIL_MAX_BYTES - 1;
    if (structured && line.length > max) return;
    let bytes = Buffer.byteLength(line);
    if (bytes > max) {
      if (structured) return;
      const prefix = Buffer.from(line.slice(0, max));
      line = new StringDecoder("utf8").write(prefix.subarray(0, max));
      bytes = Buffer.byteLength(line);
    }
    bytes++;
    while (this.rawTailLines.length >= MAX_RAW_TAIL || this.rawTailBytes + bytes > JSONL_RAW_TAIL_MAX_BYTES) {
      this.rawTailBytes -= this.rawTailLines.shift()!.bytes;
    }
    this.rawTailLines.push({ text: line, bytes });
    this.rawTailBytes += bytes;
  }

  private captureReasoning(text: string, id?: string): void {
    let bytes = Buffer.byteLength(text);
    let bounded = text;
    if (bytes > MAX_REASONING_BYTES) {
      bounded = new StringDecoder("utf8").write(Buffer.from(text, "utf8").subarray(0, MAX_REASONING_BYTES));
      bytes = Buffer.byteLength(bounded);
      this.reasoningTruncated = true;
    }
    let index = id ? this.reasoning.findIndex((entry) => entry.id === id) : -1;
    if (index < 0) index = this.reasoning.findIndex((entry) => entry.text === bounded);
    if (index < 0 && !id && this.reasoning.at(-1) && bounded.startsWith(this.reasoning.at(-1)!.text)) {
      index = this.reasoning.length - 1;
    }
    if (index >= 0) this.reasoning.splice(index, 1);
    this.reasoning.push({ id, text: bounded, bytes });
    let total = this.reasoning.reduce((sum, entry) => sum + entry.bytes, 0);
    while (this.reasoning.length > MAX_REASONING_BLOCKS || total > MAX_REASONING_BYTES) {
      total -= this.reasoning.shift()!.bytes;
      this.reasoningTruncated = true;
    }
  }

  push(chunk: string): ParsedEvent[] {
    const input = this.buffer + chunk;
    const events: ParsedEvent[] = [];
    let start = 0;
    let idx = input.indexOf("\n");
    while (idx !== -1) {
      const line = input.slice(start, idx).replace(/\r$/, "");
      if (line.trim().length > 0) {
        events.push(this.parseLine(line));
      }
      start = idx + 1;
      idx = input.indexOf("\n", start);
    }
    this.buffer = input.slice(start);
    return events;
  }

  flush(): ParsedEvent[] {
    const remaining = this.buffer.replace(/\r$/, "").trim();
    this.buffer = "";
    if (!remaining) return [];
    return [this.parseLine(remaining)];
  }

  parseTruncatedLine(prefix: string): ParsedEvent {
    const timestamp = new Date().toISOString();
    this.warnings.add("oversized_jsonl_line_truncated");
    let depth = 0;
    let inItem = false;
    let key: string | undefined;
    let eventType: string | undefined;
    let itemType: string | undefined;
    let id: string | undefined;
    for (const [token] of prefix.matchAll(/"[^"\\]*(?:\\[\s\S][^"\\]*)*"?|[{}\[\],]/g)) {
      if (token === "{" || token === "[") {
        if (depth === 1 && key === '"item"' && token === "{") {
          inItem = true;
          key = undefined;
        }
        depth++;
      } else if (token === "}" || token === "]") {
        if (depth === 2) inItem = false;
        depth--;
      } else if (token === ",") {
        key = undefined;
      } else if (depth === 1 || (depth === 2 && inItem)) {
        if (!key) key = token;
        else if (key === '"type"') {
          if (inItem) itemType = token;
          else eventType = token;
        } else if (inItem && key === '"id"') id = token;
      }
      if (eventType && itemType && id) break;
    }
    const messageType = itemType ?? eventType;
    if (messageType === '"agent_message"' || messageType === '"assistant_message"' || messageType === '"message"') {
      this.oversizedAgentMessageTruncated = true;
      this.latestAgentMessageTruncated = true;
    } else if (eventType === '"item.completed"' && (itemType === '"command_execution"' || itemType === '"command"')) {
      let itemId: string | undefined;
      try { if (id) itemId = asString(JSON.parse(id)); } catch {}
      if (itemId) this.pendingBwrapCommands.delete(itemId);
      return {
        kind: "command", timestamp, itemId, status: "completed",
        command: "(oversized output truncated)", commandFromOutput: true,
      };
    }
    return { kind: "warning", timestamp, text: "Oversized JSONL line truncated" };
  }

  parseLine(line: string): ParsedEvent {
    if (line.endsWith(LINE_TRUNCATED_SUFFIX)) return this.parseTruncatedLine(line.slice(0, -LINE_TRUNCATED_SUFFIX.length));
    const timestamp = new Date().toISOString();

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.captureRawLine(line);
      pushBounded(this.recentActivity, line.slice(0, 200), MAX_ACTIVITY);
      return { kind: "raw", timestamp, text: line };
    }

    const obj = asRecord(parsed);
    const assistantContent = asString(obj?.type) === "assistant" ? asRecord(obj?.message)?.content : undefined;
    const isCodeBuddyThinking = Array.isArray(assistantContent) &&
      assistantContent.some((entry) => asString(asRecord(entry)?.type) === "thinking");
    if ((asRecord(obj?.item) ?? obj)?.type !== "reasoning" && !isCodeBuddyThinking) {
      this.captureRawLine(line, parsed !== null && typeof parsed === "object");
    }
    if (!obj) {
      return { kind: "raw", timestamp, text: line };
    }

    const sessionId =
      asString(obj.thread_id) ??
      asString(obj.session_id) ??
      asString(asRecord(obj.thread)?.id) ??
      asString(asRecord(obj.session)?.id);
    if (sessionId) {
      this.sessionId = sessionId;
    }

    const usage =
      parseUsage(obj.usage) ?? parseUsage(asRecord(obj.turn)?.usage);
    if (usage) {
      this.usage = usage;
    }

    const type = asString(obj.type) ?? "";

    if (type === "thread.started" || type === "session.started") {
      pushBounded(
        this.recentActivity,
        `session started${sessionId ? `: ${sessionId}` : ""}`,
        MAX_ACTIVITY,
      );
      return { kind: "thread_started", timestamp, sessionId, raw: obj };
    }

    if (type === "turn.started") {
      pushBounded(this.recentActivity, "turn started", MAX_ACTIVITY);
      return { kind: "turn_started", timestamp, raw: obj };
    }

    if (type === "turn.completed") {
      this.turnCompleted = true;
      pushBounded(this.recentActivity, "turn completed", MAX_ACTIVITY);
      return { kind: "turn_completed", timestamp, usage, raw: obj };
    }

    if (type === "turn.failed" || type === "error") {
      if (type === "turn.failed") this.turnFailed = true;
      const errMsg =
        asString(asRecord(obj.error)?.message) ??
        asString(obj.message) ??
        asString(obj.error) ??
        "Unknown worker error";
      if (type === "error" && isReconnectMessage(errMsg)) {
        this.reconnectCount++;
        this.lastReconnectError = errMsg;
      } else {
        pushBounded(this.errors, errMsg, MAX_ERRORS);
      }
      pushBounded(this.recentActivity, `error: ${errMsg}`, MAX_ACTIVITY);
      return { kind: type === "turn.failed" ? "turn_failed" : "error", timestamp, text: errMsg, raw: obj };
    }

    if (type === "warning") {
      const warnMsg = asString(obj.message) ?? asString(obj.text) ?? "worker warning";
      pushBounded(this.recentActivity, `warning: ${warnMsg}`, MAX_ACTIVITY);
      return { kind: "warning", timestamp, text: warnMsg, raw: obj };
    }

    if (type === "system") {
      const subtype = asString(obj.subtype);
      if (subtype === "init") {
        pushBounded(this.recentActivity, `session started${sessionId ? `: ${sessionId}` : ""}`, MAX_ACTIVITY);
        return { kind: "thread_started", timestamp, sessionId, raw: obj };
      }
      if (subtype === "usage_update") {
        const meta = asRecord(obj._meta);
        const contextUsed =
          asNumber(meta?.["codebuddy.ai/contextUsed"]) ??
          asNumber(
            asRecord(
              asRecord(asRecord(meta?.["codebuddy.ai/turnUsage"])?.stage)?.usage,
            )?.input_tokens,
          );
        if (contextUsed !== undefined && Number.isFinite(contextUsed) && contextUsed > 0) {
          this.lastContextTokens = Math.round(contextUsed);
        }
      }
      return { kind: "unknown", timestamp, sessionId, raw: obj };
    }

    if (type === "assistant" && Array.isArray(assistantContent)) {
      const msgObj = asRecord(obj.message);
      const msgUsage = parseUsage(msgObj?.usage);
      if (msgUsage) {
        const msgId = asString(msgObj?.id) ?? `anon-${++this.anonAssistantMsgSeq}`;
        this.assistantMessageUsages.set(msgId, msgUsage);
      }
      return this.parseCodeBuddyAssistant(obj, assistantContent, timestamp);
    }

    if (type === "user" && Array.isArray(asRecord(obj.message)?.content)) {
      return this.parseCodeBuddyUser(obj, asRecord(obj.message)!.content as unknown[], timestamp, sessionId);
    }

    if (type === "result") {
      if (obj.is_error === true || asString(obj.subtype) === "error") {
        this.turnFailed = true;
        const errMsg =
          asString(obj.result)?.trim() ||
          asString(asRecord(obj.error)?.message)?.trim() ||
          asString(obj.error)?.trim() ||
          this.lastAgentMessage?.trim() ||
          "Worker result error";
        pushBounded(this.errors, errMsg, MAX_ERRORS);
        pushBounded(this.recentActivity, `error: ${errMsg}`, MAX_ACTIVITY);
        return { kind: "turn_failed", timestamp, sessionId, usage, text: errMsg, raw: obj };
      }
      this.turnCompleted = true;
      const resText = asString(obj.result);
      if (resText?.trim() && !this.lastAgentMessage) this.lastAgentMessage = resText;
      pushBounded(this.recentActivity, "turn completed", MAX_ACTIVITY);
      return { kind: "turn_completed", timestamp, sessionId, usage, text: resText, raw: obj };
    }

    if (type === "ai-title") {
      return { kind: "unknown", timestamp, sessionId, raw: obj };
    }

    const agyEvent = asString(obj.event);
    if (agyEvent === "init" || agyEvent === "step_update" || agyEvent === "result") {
      return this.parseAgyEvent(agyEvent, obj, timestamp);
    }

    if (type.startsWith("item.") || asRecord(obj.item) || type === "reasoning") {
      return this.parseItemEvent(type, obj, timestamp);
    }

    // Fallback: extract any plausible assistant message field from unfamiliar schemas.
    const fallbackText =
      asString(obj.text) ??
      asString(obj.message) ??
      extractTextFromContent(obj.content);
    if (fallbackText) {
      this.fallbackAgentMessage = fallbackText;
      pushBounded(this.recentActivity, fallbackText.slice(0, 160), MAX_ACTIVITY);
    }

    return {
      kind: "unknown",
      timestamp,
      sessionId,
      usage,
      text: fallbackText,
      raw: obj,
    };
  }

  private parseItemEvent(
    eventType: string,
    obj: Record<string, unknown>,
    timestamp: string,
  ): ParsedEvent {
    const item = asRecord(obj.item) ?? obj;
    const itemType = asString(item.type) ?? "";
    const status = asString(item.status) ?? eventType;

    if (
      itemType === "agent_message" ||
      itemType === "assistant_message" ||
      itemType === "message"
    ) {
      const text =
        asString(item.text) ??
        extractTextFromContent(item.content) ??
        asString(item.message);
      if (text) {
        this.lastAgentMessage = text;
        if (text.trim()) this.latestAgentMessageTruncated = false;
        pushBounded(this.recentActivity, `message: ${text.slice(0, 140)}`, MAX_ACTIVITY);
      }
      return { kind: "agent_message", timestamp, text, status, raw: obj };
    }

    if (itemType === "mcp_tool_call") {
      const server = asString(item.server);
      const toolName = asString(item.tool) ?? asString(item.name);
      const tool = server && toolName ? `${server}/${toolName}` : toolName ?? server ?? "mcp_tool";
      const errText = asString(asRecord(item.error)?.message) ?? asString(item.error);
      const failed = Boolean(errText) || status === "failed" || status === "error";
      const completed = eventType === "item.completed" || failed || status === "completed";
      const activity = failed ? `mcp failed: ${tool}: ${errText ?? "failed"}`
        : completed ? `mcp: ${tool} (ok)` : `mcp: ${tool}`;
      pushBounded(this.recentActivity, activity, MAX_ACTIVITY);
      return { kind: "mcp_tool_call", timestamp, itemId: asString(item.id), tool, text: errText,
        status: failed ? "failed" : completed ? "completed" : status, raw: obj };
    }

    if (itemType === "reasoning") {
      const text =
        asString(item.text) ?? extractTextFromContent(item.content);
      if (text) {
        this.captureReasoning(text, asString(item.id));
        pushBounded(this.recentActivity, "thinking", MAX_ACTIVITY);
      }
      return { kind: "reasoning", timestamp, text, status, raw: obj };
    }

    if (
      itemType === "command_execution" ||
      itemType === "command" ||
      itemType === "shell" ||
      asString(item.command)
    ) {
      const itemId = asString(item.id);
      const rawCmdArray = Array.isArray(item.cmd) ? item.cmd.map(safeToString) : undefined;
      const commandText = asString(item.command);
      const bwrapInput = commandText ?? rawCmdArray;
      const rawCommand = commandText ?? rawCmdArray?.join(" ");
      const command = rawCommand ?? asString(item.aggregated_output);
      const exitCode = asNumber(item.exit_code);
      const isCompleted =
        eventType === "item.completed" ||
        exitCode !== undefined ||
        (!eventType.startsWith("item.started") && !eventType.startsWith("item.updated"));
      const bwrap = bwrapInput !== undefined
        ? classifyIsolatedBwrap(bwrapInput)
        : itemId ? this.pendingBwrapCommands.get(itemId) : undefined;
      if (isCompleted) {
        if (itemId) this.pendingBwrapCommands.delete(itemId);
        if (bwrap && confirmedIsolatedBwrap(bwrap, exitCode, asString(item.aggregated_output) ?? asString(item.output) ?? "")) {
          this.isolatedBwrapConfirmed = true;
        }
      } else if (itemId && bwrapInput !== undefined) {
        if (bwrap) {
          this.pendingBwrapCommands.delete(itemId);
          this.pendingBwrapCommands.set(itemId, bwrap);
          const oldest = this.pendingBwrapCommands.keys().next().value;
          if (this.pendingBwrapCommands.size > 200 && oldest !== undefined) this.pendingBwrapCommands.delete(oldest);
        } else {
          this.pendingBwrapCommands.delete(itemId);
        }
      }
      if (command) {
        const compactCmd = command.replace(/\s+/g, " ").trim();
        const clippedCmd =
          compactCmd.length > 180 ? `${compactCmd.slice(0, 177)}...` : compactCmd;
        const label =
          exitCode !== undefined ? `${clippedCmd} (exit ${exitCode})` : clippedCmd;
        if (isCompleted) {
          pushUniqueBounded(this.commandsRun, label, MAX_COMMANDS);
        }
        if (isCompleted || eventType === "item.started") {
          pushBounded(this.recentActivity, `cmd: ${label.slice(0, 140)}`, MAX_ACTIVITY);
        }
      }
      return {
        kind: "command",
        timestamp,
        itemId,
        command,
        ...(rawCmdArray ? { commandArgv: rawCmdArray } : {}),
        ...(rawCommand === undefined && command !== undefined ? { commandFromOutput: true } : {}),
        ...(eventType.startsWith("item.updated") ? { isUpdate: true } : {}),
        exitCode,
        status,
        raw: obj,
      };
    }

    if (
      itemType === "file_change" ||
      itemType === "patch" ||
      itemType === "edit" ||
      Array.isArray(item.changes)
    ) {
      const files: string[] = [];
      if (Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          const rec = asRecord(ch);
          const fp = asString(rec?.path) ?? asString(rec?.file);
          if (fp) files.push(fp);
        }
      }
      const singlePath = asString(item.path) ?? asString(item.file);
      if (singlePath) files.push(singlePath);

      if (eventType !== "item.started" && !/^(in_progress|failed|cancelled)$/i.test(status)) {
        for (const f of files) this.filesTouched.add(f);
      }
      if (files.length > 0) {
        pushBounded(
          this.recentActivity,
          `files: ${files.join(", ").slice(0, 140)}`,
          MAX_ACTIVITY,
        );
      }
      return { kind: "file_change", timestamp, itemId: asString(item.id), files, status, raw: obj };
    }

    if (itemType === "error") {
      const errMsg = asString(item.message) ?? asString(item.text) ?? "item error";
      if (isModelMismatchAdvisory(errMsg)) {
        this.warnings.add(MODEL_MISMATCH_WARNING);
        pushBounded(this.recentActivity, `warning: ${errMsg}`, MAX_ACTIVITY);
        return { kind: "warning", timestamp, text: errMsg, status, raw: obj };
      }
      if (isReconnectMessage(errMsg)) {
        this.reconnectCount++;
        this.lastReconnectError = errMsg;
      } else {
        pushBounded(this.errors, errMsg, MAX_ERRORS);
      }
      pushBounded(this.recentActivity, `error: ${errMsg}`, MAX_ACTIVITY);
      return { kind: "error", timestamp, text: errMsg, status, raw: obj };
    }

    const fallbackText =
      asString(item.text) ?? extractTextFromContent(item.content);
    return {
      kind: "unknown",
      timestamp,
      text: fallbackText,
      status,
      raw: obj,
    };
  }

  private parseAgyEvent(
    agyEvent: "init" | "step_update" | "result",
    obj: Record<string, unknown>,
    timestamp: string,
  ): ParsedEvent {
    if (agyEvent === "init") {
      const sid =
        asString(obj.conversation_id) ??
        asString(asRecord(obj.init)?.conversation_id);
      if (sid) this.sessionId = sid;
      pushBounded(
        this.recentActivity,
        `session started${sid ? `: ${sid}` : ""}`,
        MAX_ACTIVITY,
      );
      return { kind: "thread_started", timestamp, sessionId: sid, raw: obj };
    }

    if (agyEvent === "step_update") {
      const su = asRecord(obj.step_update);
      const sid = asString(su?.conversation_id);
      if (sid) this.sessionId = sid;
      const stepUsage = parseAgyUsage(su?.usage);
      if (stepUsage) this.usage = stepUsage;
      if (
        stepUsage?.input_tokens !== undefined &&
        Number.isFinite(stepUsage.input_tokens) &&
        stepUsage.input_tokens > 0
      ) {
        this.lastContextTokens = Math.round(stepUsage.input_tokens);
      }
      const stepType = asString(su?.step_type);
      const state = asString(su?.state);
      if (stepType === "agent_response") {
        const delta = asString(su?.text_delta) ?? "";
        const stepIdx = asNumber(su?.step_index) ?? 0;
        const combined = (this.agyResponseByStep.get(stepIdx) ?? "") + delta;
        if (delta || this.agyResponseByStep.has(stepIdx)) {
          this.agyResponseByStep.set(stepIdx, combined);
          this.lastAgentMessage = combined;
          if (combined.trim()) this.latestAgentMessageTruncated = false;
        }
        if (state === "DONE") {
          const snippet = combined.replace(/\s+/g, " ").trim().slice(0, 140);
          if (snippet) pushBounded(this.recentActivity, `message: ${snippet}`, MAX_ACTIVITY);
          return {
            kind: "agent_message",
            timestamp,
            sessionId: sid,
            usage: stepUsage,
            text: combined || undefined,
            status: "completed",
            raw: obj,
          };
        }
        return {
          kind: "unknown",
          timestamp,
          sessionId: sid,
          usage: stepUsage,
          text: delta || undefined,
          status: state,
          raw: obj,
        };
      }
      if (stepType && /tool/i.test(stepType)) {
        const stepIdx = asNumber(su?.step_index);
        const itemId = stepIdx !== undefined ? `agy-step:${stepIdx}` : undefined;
        const toolInfo = asRecord(su?.tool_info);
        const params = asRecord(toolInfo?.parameters);
        const toolName = asString(su?.tool_name) ?? asString(toolInfo?.name) ?? asString(su?.name);
        const hasToolError = state === "ERROR" || Boolean(toolInfo?.error);
        const isDone = state === "DONE" || hasToolError;
        const rawCmd = asString(params?.CommandLine) ?? asString(su?.command);
        if (toolName === "run_command" || rawCmd !== undefined) {
          if (!isDone) {
            if (rawCmd && itemId) {
              this.setBoundedPending(this.pendingToolCommands, itemId, rawCmd);
              const bwrap = classifyIsolatedBwrap(rawCmd);
              if (bwrap) this.setBoundedPending(this.pendingBwrapCommands, itemId, bwrap);
              else this.pendingBwrapCommands.delete(itemId);
            }
            if (rawCmd) {
              pushBounded(this.recentActivity, `cmd: ${this.formatCommandLabel(rawCmd).slice(0, 140)}`, MAX_ACTIVITY);
            }
            return {
              kind: "command",
              timestamp,
              itemId,
              sessionId: sid,
              usage: stepUsage,
              command: rawCmd,
              status: "in_progress",
              raw: obj,
            };
          }
          const priorCmd = itemId ? this.pendingToolCommands.get(itemId) : undefined;
          if (itemId) this.pendingToolCommands.delete(itemId);
          const cmd = priorCmd && (!rawCmd || (rawCmd.endsWith("…") && !priorCmd.endsWith("…")))
            ? priorCmd
            : (rawCmd ?? priorCmd);
          const outText = asString(toolInfo?.output) ?? "";
          const metaExit = asNumber(toolInfo?.exit_code) ?? asNumber(su?.exit_code);
          const textExitMatch = /(?:^|\n)Command exited with code (-?\d+)\b/.exec(outText);
          const exitCode = metaExit ?? (textExitMatch ? Number(textExitMatch[1]) : undefined);
          const bwrap = (itemId ? this.pendingBwrapCommands.get(itemId) : undefined) ?? (cmd ? classifyIsolatedBwrap(cmd) : undefined);
          if (itemId) this.pendingBwrapCommands.delete(itemId);
          if (bwrap && confirmedIsolatedBwrap(bwrap, exitCode, outText)) {
            this.isolatedBwrapConfirmed = true;
          }
          if (cmd) {
            const label = this.formatCommandLabel(cmd, exitCode);
            pushUniqueBounded(this.commandsRun, label, MAX_COMMANDS);
            pushBounded(this.recentActivity, `cmd: ${label.slice(0, 140)}`, MAX_ACTIVITY);
          }
          return {
            kind: "command",
            timestamp,
            itemId,
            sessionId: sid,
            usage: stepUsage,
            command: cmd,
            ...(exitCode !== undefined ? { exitCode } : {}),
            status: hasToolError ? "failed" : "completed",
            raw: obj,
          };
        }
        if (
          toolName === "edit_file" ||
          toolName === "write_file" ||
          toolName === "write_to_file" ||
          toolName === "replace_file_content" ||
          toolName === "multi_replace_file_content"
        ) {
          const fp =
            asString(params?.Path) ??
            asString(params?.TargetFile) ??
            asString(params?.file_path) ??
            asString(params?.path);
          if (!isDone) {
            if (fp && itemId) {
              this.setBoundedPending(this.pendingToolFiles, itemId, [fp]);
            }
            return {
              kind: "file_change",
              timestamp,
              itemId,
              sessionId: sid,
              usage: stepUsage,
              files: fp ? [fp] : [],
              status: "in_progress",
              raw: obj,
            };
          }
          const priorFiles = itemId ? (this.pendingToolFiles.get(itemId) ?? []) : [];
          if (itemId) this.pendingToolFiles.delete(itemId);
          const files = [...new Set([...priorFiles, ...(fp ? [fp] : [])])];
          if (!hasToolError && files.length) {
            for (const f of files) this.filesTouched.add(f);
            pushBounded(this.recentActivity, `files: ${files.join(", ").slice(0, 140)}`, MAX_ACTIVITY);
          }
          return {
            kind: "file_change",
            timestamp,
            itemId,
            sessionId: sid,
            usage: stepUsage,
            files,
            status: hasToolError ? "failed" : "completed",
            raw: obj,
          };
        }
        if (toolName) {
          pushBounded(this.recentActivity, `tool: ${toolName.slice(0, 140)}`, MAX_ACTIVITY);
        }
      }
      return { kind: "unknown", timestamp, sessionId: sid, usage: stepUsage, status: state, raw: obj };
    }

    const res = asRecord(obj.result);
    const sid = asString(res?.conversation_id);
    if (sid) this.sessionId = sid;
    const resUsage = parseAgyUsage(res?.usage);
    if (resUsage) this.usage = resUsage;
    const status = asString(res?.status);
    const response = asString(res?.response);
    if (status === "SUCCESS") {
      this.turnCompleted = true;
      if (!this.lastAgentMessage?.trim() && response?.trim()) {
        this.lastAgentMessage = response;
        this.latestAgentMessageTruncated = false;
      }
      const deniedActions = Array.isArray(res?.denied_actions) ? res.denied_actions : [];
      if (!this.lastAgentMessage?.trim() && !response?.trim() && deniedActions.length > 0) {
        const names = deniedActions
          .map((item) => {
            const rec = asRecord(item);
            return asString(rec?.action) ?? asString(rec?.display_name) ?? asString(item) ?? "unknown";
          })
          .join(", ");
        this.warnings.add("agy_headless_permission_denied");
        pushBounded(
          this.errors,
          `AGY headless mode denied tool permission (${names}) and produced empty output`,
          MAX_ERRORS,
        );
      }
      pushBounded(this.recentActivity, "turn completed", MAX_ACTIVITY);
      return {
        kind: "turn_completed",
        timestamp,
        sessionId: sid,
        usage: resUsage,
        text: response,
        raw: obj,
      };
    }
    this.turnFailed = true;
    const errMsg =
      asString(asRecord(res?.error)?.message)?.trim() ||
      asString(res?.error)?.trim() ||
      asString(res?.message)?.trim() ||
      response?.trim() ||
      "AGY worker failed";
    pushBounded(this.errors, errMsg, MAX_ERRORS);
    pushBounded(this.recentActivity, `error: ${errMsg}`, MAX_ACTIVITY);
    return {
      kind: "turn_failed",
      timestamp,
      sessionId: sid,
      usage: resUsage,
      text: errMsg,
      raw: obj,
    };
  }

  private setBoundedPending<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key);
    map.set(key, value);
    const oldest = map.keys().next().value;
    if (map.size > 200 && oldest !== undefined) map.delete(oldest);
  }

  private formatCommandLabel(command: string, exitCode?: number): string {
    const compactCmd = command.replace(/\s+/g, " ").trim();
    const clippedCmd = compactCmd.length > 180 ? `${compactCmd.slice(0, 177)}...` : compactCmd;
    return exitCode !== undefined ? `${clippedCmd} (exit ${exitCode})` : clippedCmd;
  }

  private parseCodeBuddyAssistant(
    obj: Record<string, unknown>,
    content: unknown[],
    timestamp: string,
  ): ParsedEvent {
    let lastText: string | undefined;
    let lastThinking: string | undefined;
    for (const entry of content) {
      const block = asRecord(entry);
      if (!block) continue;
      const blockType = asString(block.type);
      if (blockType === "thinking") {
        const thinking = asString(block.thinking);
        if (thinking) {
          lastThinking = thinking;
          this.captureReasoning(thinking, asString(obj.uuid));
          pushBounded(this.recentActivity, "thinking", MAX_ACTIVITY);
        }
      } else if (blockType === "text") {
        const text = asString(block.text);
        if (text) {
          lastText = text;
          this.lastAgentMessage = text;
          if (text.trim()) this.latestAgentMessageTruncated = false;
          pushBounded(this.recentActivity, `message: ${text.slice(0, 140)}`, MAX_ACTIVITY);
        }
      } else if (blockType === "tool_use") {
        const toolId = asString(block.id);
        const toolName = asString(block.name);
        const input = asRecord(block.input);
        if (toolName === "Bash") {
          const cmd = asString(input?.command);
          if (cmd) {
            if (toolId) {
              this.setBoundedPending(this.pendingToolCommands, toolId, cmd);
              const bwrap = classifyIsolatedBwrap(cmd);
              if (bwrap) this.setBoundedPending(this.pendingBwrapCommands, toolId, bwrap);
              else this.pendingBwrapCommands.delete(toolId);
            }
            pushBounded(this.recentActivity, `cmd: ${this.formatCommandLabel(cmd).slice(0, 140)}`, MAX_ACTIVITY);
            return { kind: "command", timestamp, itemId: toolId, command: cmd, status: "in_progress", raw: obj };
          }
        } else if (toolName === "Edit" || toolName === "Write" || toolName === "MultiEdit" || toolName === "NotebookEdit") {
          const fp = asString(input?.file_path) ?? asString(input?.path) ?? asString(input?.notebook_path);
          if (fp) {
            if (toolId) this.setBoundedPending(this.pendingToolFiles, toolId, [fp]);
            return { kind: "file_change", timestamp, itemId: toolId, files: [fp], status: "in_progress", raw: obj };
          }
        }
      }
    }
    if (lastText !== undefined) {
      return { kind: "agent_message", timestamp, text: lastText, status: "completed", raw: obj };
    }
    if (lastThinking !== undefined) {
      return { kind: "reasoning", timestamp, text: lastThinking, status: "completed", raw: obj };
    }
    return { kind: "unknown", timestamp, sessionId: asString(obj.session_id), raw: obj };
  }

  private parseCodeBuddyUser(
    obj: Record<string, unknown>,
    content: unknown[],
    timestamp: string,
    sessionId?: string,
  ): ParsedEvent {
    for (const entry of content) {
      const block = asRecord(entry);
      if (!block || asString(block.type) !== "tool_result") continue;
      const toolId = asString(block.tool_use_id);
      const isErr = block.is_error === true;
      if (toolId && this.pendingToolCommands.has(toolId)) {
        const cmd = this.pendingToolCommands.get(toolId)!;
        this.pendingToolCommands.delete(toolId);
        const outText = extractTextFromContent(block.content) ?? "";
        const metaExit = asNumber(asRecord(asRecord(block._meta)?.rawResponse)?.exitCode);
        const textExitMatch = /^Exit Code:\s*(-?\d+)/m.exec(outText);
        const exitCode = metaExit ?? (textExitMatch ? Number(textExitMatch[1]) : undefined);
        const bwrap = this.pendingBwrapCommands.get(toolId) ?? classifyIsolatedBwrap(cmd);
        this.pendingBwrapCommands.delete(toolId);
        if (bwrap && confirmedIsolatedBwrap(bwrap, exitCode, outText)) {
          this.isolatedBwrapConfirmed = true;
        }
        const label = this.formatCommandLabel(cmd, exitCode);
        pushUniqueBounded(this.commandsRun, label, MAX_COMMANDS);
        pushBounded(this.recentActivity, `cmd: ${label.slice(0, 140)}`, MAX_ACTIVITY);
        return {
          kind: "command",
          timestamp,
          itemId: toolId,
          command: cmd,
          ...(exitCode !== undefined ? { exitCode } : {}),
          status: isErr ? "failed" : "completed",
          raw: obj,
        };
      }
      if (toolId && this.pendingToolFiles.has(toolId)) {
        const files = this.pendingToolFiles.get(toolId)!;
        this.pendingToolFiles.delete(toolId);
        if (!isErr) {
          for (const f of files) this.filesTouched.add(f);
          pushBounded(this.recentActivity, `files: ${files.join(", ").slice(0, 140)}`, MAX_ACTIVITY);
        }
        return { kind: "file_change", timestamp, itemId: toolId, files, status: isErr ? "failed" : "completed", raw: obj };
      }
    }
    return { kind: "unknown", timestamp, sessionId, raw: obj };
  }

  getSnapshot(): JsonlSnapshot {
    let turnUsage: TokenUsage | undefined;
    if (this.assistantMessageUsages.size > 0) {
      let input = 0;
      let cached = 0;
      let output = 0;
      let hasInput = false;
      let hasCached = false;
      let hasOutput = false;
      let invalid = false;
      for (const u of this.assistantMessageUsages.values()) {
        if (u.input_tokens !== undefined) {
          if (!Number.isFinite(u.input_tokens) || u.input_tokens < 0) { invalid = true; break; }
          input += u.input_tokens;
          hasInput = true;
        }
        if (u.cached_input_tokens !== undefined) {
          if (!Number.isFinite(u.cached_input_tokens) || u.cached_input_tokens < 0) { invalid = true; break; }
          cached += u.cached_input_tokens;
          hasCached = true;
        }
        if (u.output_tokens !== undefined) {
          if (!Number.isFinite(u.output_tokens) || u.output_tokens < 0) { invalid = true; break; }
          output += u.output_tokens;
          hasOutput = true;
        }
      }
      if (!invalid) {
        const sum: TokenUsage = {
          ...(hasInput ? { input_tokens: input } : {}),
          ...(hasCached ? { cached_input_tokens: cached } : {}),
          ...(hasOutput ? { output_tokens: output } : {}),
        };
        const hasPositive = (sum.input_tokens ?? 0) > 0 || (sum.cached_input_tokens ?? 0) > 0 || (sum.output_tokens ?? 0) > 0;
        const cacheOk = sum.input_tokens === undefined || sum.cached_input_tokens === undefined || sum.cached_input_tokens <= sum.input_tokens;
        if (hasPositive && cacheOk) {
          turnUsage = sum;
        }
      }
    }
    return {
      reconnectCount: this.reconnectCount,
      lastReconnectError: this.lastReconnectError,
      sessionId: this.sessionId,
      usage: this.usage,
      ...(turnUsage ? { turnUsage } : {}),
      ...(this.lastContextTokens !== undefined ? { contextTokens: this.lastContextTokens } : {}),
      lastAgentMessage: this.lastAgentMessage ?? this.fallbackAgentMessage,
      commandsRun: [...this.commandsRun],
      filesTouched: [...this.filesTouched],
      recentActivity: [...this.recentActivity],
      rawTailLines: this.rawTailLines.map(({ text }) => text),
      errors: [...this.errors],
      warnings: [...this.warnings],
      reasoningBlocks: this.reasoning.map((entry) => entry.text),
      reasoningTruncated: this.reasoningTruncated,
      oversizedAgentMessageTruncated: this.oversizedAgentMessageTruncated,
      latestAgentMessageTruncated: this.latestAgentMessageTruncated,
      isolatedBwrapDetected: this.isolatedBwrapConfirmed || this.pendingBwrapCommands.size > 0,
      isolatedBwrapPending: this.pendingBwrapCommands.size > 0,
      isolatedBwrapConfirmed: this.isolatedBwrapConfirmed,
      turnFailed: this.turnFailed,
      turnCompleted: this.turnCompleted,
    };
  }
}
