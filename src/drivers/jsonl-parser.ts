import type { ParsedEvent, TokenUsage } from "../types.js";
import { StringDecoder } from "node:string_decoder";
import { LINE_TRUNCATED_SUFFIX } from "./process-group.js";

export interface JsonlSnapshot {
  reconnectCount: number;
  lastReconnectError?: string;
  sessionId?: string;
  usage?: TokenUsage;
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
  isolatedBwrapDetected: boolean;
  turnFailed: boolean;
  turnCompleted: boolean;
}

const MAX_COMMANDS = 30;
const MAX_ACTIVITY = 25;
const MAX_RAW_TAIL = 40;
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

const BWRAP_ISOLATION_FLAGS = new Set([
  "--ro-bind",
  "--ro-bind-try",
  "--ro-bind-fd",
  "--ro-bind-data",
  "--remount-ro",
  "--tmpfs",
  "--overlay",
  "--overlay-src",
  "--tmp-overlay",
  "--ro-overlay",
]);
const BWRAP_OPTION_ARITY = new Map<string, number>([
  ["--unshare-all", 0], ["--share-net", 0], ["--unshare-user", 0], ["--unshare-user-try", 0],
  ["--unshare-ipc", 0], ["--unshare-pid", 0], ["--unshare-net", 0], ["--unshare-uts", 0],
  ["--unshare-cgroup", 0], ["--unshare-cgroup-try", 0], ["--disable-userns", 0],
  ["--assert-userns-disabled", 0], ["--clearenv", 0], ["--new-session", 0],
  ["--die-with-parent", 0], ["--as-pid-1", 0],
  ["--args", 1], ["--argv0", 1], ["--userns", 1], ["--userns2", 1], ["--pidns", 1],
  ["--uid", 1], ["--gid", 1], ["--hostname", 1], ["--chdir", 1], ["--unsetenv", 1],
  ["--lock-file", 1], ["--sync-fd", 1], ["--remount-ro", 1], ["--exec-label", 1],
  ["--file-label", 1], ["--proc", 1], ["--dev", 1], ["--tmpfs", 1], ["--mqueue", 1],
  ["--dir", 1], ["--seccomp", 1], ["--add-seccomp-fd", 1], ["--block-fd", 1],
  ["--userns-block-fd", 1], ["--info-fd", 1], ["--json-status-fd", 1],
  ["--cap-add", 1], ["--cap-drop", 1], ["--perms", 1], ["--size", 1],
  ["--overlay-src", 1], ["--tmp-overlay", 1], ["--ro-overlay", 1],
  ["--setenv", 2], ["--bind", 2], ["--bind-try", 2], ["--dev-bind", 2], ["--dev-bind-try", 2],
  ["--ro-bind", 2], ["--ro-bind-try", 2], ["--bind-fd", 2], ["--ro-bind-fd", 2],
  ["--file", 2], ["--bind-data", 2], ["--ro-bind-data", 2], ["--symlink", 2], ["--chmod", 2],
  ["--overlay", 3],
]);
const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ash"]);
const LEADING_KEYWORDS = new Set(["then", "do", "else", "elif", "time", "!", "{"]);
const BWRAP_MISSING_RE = /(?:^|[\s:])bwrap:\s*(?:command )?not found\b|cannot execute[^\r\n]*\bbwrap\b|\bbwrap\b:\s*No such file or directory/i;

function extractDollarParen(script: string, start: number): { inner: string; end: number } | undefined {
  let depth = 1;
  let quote: "'" | '"' | null = null;
  let i = start;
  while (i < script.length && depth > 0) {
    const ch = script[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < script.length) { i += 2; continue; }
      if (ch === '"') quote = null;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < script.length) { i += 2; continue; }
    if (ch === "'" || ch === '"') { quote = ch; i++; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    i++;
  }
  if (depth !== 0) return undefined;
  return { inner: script.slice(start, i - 1), end: i - 1 };
}

function extractBacktick(script: string, start: number, inDoubleQuote: boolean): { inner: string; end: number } | undefined {
  let inner = "";
  for (let i = start; i < script.length; i++) {
    const ch = script[i];
    if (ch === "\\" && i + 1 < script.length) {
      const next = script[i + 1];
      if (next === "$" || next === "`" || next === "\\" || (inDoubleQuote && next === '"')) {
        inner += next;
        i++;
        continue;
      }
    }
    if (ch === "`") return { inner, end: i };
    inner += ch;
  }
  return undefined;
}

function collectSubstitutions(text: string, out: string[][], depth: number): void {
  if (depth > 4) return;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) { i++; continue; }
    if (ch === "$" && text[i + 1] === "(" && text[i + 2] !== "(") {
      const sub = extractDollarParen(text, i + 2);
      if (sub) {
        out.push(...splitShellSegments(sub.inner, depth + 1));
        i = sub.end;
      }
      continue;
    }
    if (ch === "`") {
      const sub = extractBacktick(text, i + 1, true);
      if (sub) {
        out.push(...splitShellSegments(sub.inner, depth + 1));
        i = sub.end;
      }
    }
  }
}

function splitShellSegments(script: string, depth = 0): string[][] {
  if (depth > 4) return [];
  const segments: string[][] = [];
  let segment: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  const pendingHeredocs: { delim: string; stripTabs: boolean; quoted: boolean }[] = [];

  const pushToken = () => {
    if (inToken) {
      segment.push(current);
      current = "";
      inToken = false;
    }
  };
  const pushSegment = () => {
    pushToken();
    if (segment.length > 0) {
      segments.push(segment);
      segment = [];
    }
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < script.length) {
        current += script[++i];
      } else if (ch === '"') {
        quote = null;
      } else if (ch === "$" && script[i + 1] === "(" && script[i + 2] !== "(") {
        const sub = extractDollarParen(script, i + 2);
        if (sub) {
          segments.push(...splitShellSegments(sub.inner, depth + 1));
          current += `$(${sub.inner})`;
          i = sub.end;
        } else {
          current += ch;
        }
      } else if (ch === "`") {
        const sub = extractBacktick(script, i + 1, true);
        if (sub) {
          segments.push(...splitShellSegments(sub.inner, depth + 1));
          current += `\`${sub.inner}\``;
          i = sub.end;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < script.length) {
      inToken = true;
      current += script[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      inToken = true;
      quote = ch;
      continue;
    }
    if (!inToken && ch === "#") {
      while (i + 1 < script.length && script[i + 1] !== "\n") i++;
      continue;
    }
    if (ch === "<" && script[i + 1] === "<" && script[i + 2] !== "<") {
      pushToken();
      let j = i + 2;
      let stripTabs = false;
      if (script[j] === "-") { stripTabs = true; j++; }
      while (j < script.length && (script[j] === " " || script[j] === "\t")) j++;
      let delim = "";
      let quoted = false;
      let dQuote: "'" | '"' | null = null;
      while (j < script.length) {
        const dch = script[j];
        if (dQuote) {
          if (dQuote === '"' && dch === "\\" && j + 1 < script.length) { delim += script[++j]; j++; continue; }
          if (dch === dQuote) { dQuote = null; j++; continue; }
          delim += dch;
          j++;
          continue;
        }
        if (dch === "'" || dch === '"') { quoted = true; dQuote = dch; j++; continue; }
        if (dch === "\\" && j + 1 < script.length) { quoted = true; delim += script[++j]; j++; continue; }
        if (/[\s;|&()<>]/.test(dch)) break;
        delim += dch;
        j++;
      }
      if (delim) pendingHeredocs.push({ delim, stripTabs, quoted });
      i = j - 1;
      continue;
    }
    if (ch === "`") {
      const sub = extractBacktick(script, i + 1, false);
      if (sub) {
        segments.push(...splitShellSegments(sub.inner, depth + 1));
        inToken = true;
        current += `\`${sub.inner}\``;
        i = sub.end;
        continue;
      }
    }
    if (ch === "\n" || ch === "\r") {
      pushSegment();
      if (ch === "\r" && script[i + 1] === "\n") i++;
      while (pendingHeredocs.length > 0 && i + 1 < script.length) {
        const hd = pendingHeredocs.shift()!;
        while (i + 1 < script.length) {
          const lineStart = i + 1;
          const nextNl = script.indexOf("\n", lineStart);
          const lineEnd = nextNl === -1 ? script.length : nextNl;
          const rawLine = script.slice(lineStart, lineEnd).replace(/\r$/, "");
          i = nextNl === -1 ? script.length - 1 : nextNl;
          const cmpLine = hd.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
          if (cmpLine === hd.delim) break;
          if (!hd.quoted) collectSubstitutions(rawLine, segments, depth + 1);
        }
      }
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      pushSegment();
      continue;
    }
    inToken = true;
    current += ch;
  }
  pushSegment();
  return segments;
}

function isIsolatedBwrapTokens(tokens: string[], depth = 0): boolean {
  if (depth > 4 || tokens.length === 0) return false;
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (LEADING_KEYWORDS.has(tok) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i++;
      continue;
    }
    const base = tok.slice(tok.lastIndexOf("/") + 1);
    if (base === "command") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const flag = tokens[i++];
        if (flag === "--") break;
        if (/^-[A-Za-z]*[vV]/.test(flag)) return false;
      }
      continue;
    }
    if (base === "exec") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const flag = tokens[i++];
        if (flag === "--") break;
        if (/^-[A-Za-z]*a$/.test(flag)) i++;
      }
      continue;
    }
    if (base === "nohup") {
      i++;
      if (tokens[i] === "--") i++;
      continue;
    }
    if (base === "env") {
      i++;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === "--") { i++; break; }
        if (arg === "-S" || arg === "--split-string") {
          const splitArg = tokens[i + 1];
          return splitArg ? isIsolatedBwrapCommand(splitArg, depth + 1) : false;
        }
        if (arg.startsWith("--split-string=")) {
          return isIsolatedBwrapCommand(arg.slice("--split-string=".length), depth + 1);
        }
        if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") { i += 2; continue; }
        if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) { i++; continue; }
        break;
      }
      continue;
    }
    if (base === "nice") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const flag = tokens[i++];
        if (flag === "--") break;
        if (flag === "-n" || flag === "--adjustment") i++;
      }
      continue;
    }
    if (base === "timeout") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const flag = tokens[i++];
        if (flag === "--") break;
        if (flag === "-k" || flag === "--kill-after" || flag === "-s" || flag === "--signal") i++;
      }
      if (i < tokens.length) i++;
      continue;
    }
    if (SHELL_NAMES.has(base)) {
      let hasC = false;
      let syntaxCheckOnly = false;
      let inner: string | undefined;
      for (let j = i + 1; j < tokens.length; j++) {
        const arg = tokens[j];
        if (arg === "--") {
          if (hasC) inner = tokens[j + 1];
          break;
        }
        if (arg === "-o" || arg === "+o") {
          if (arg === "-o" && tokens[j + 1] === "noexec") syntaxCheckOnly = true;
          j++;
          continue;
        }
        if (/^-[A-Za-z]+$/.test(arg)) {
          if (arg.includes("n")) syntaxCheckOnly = true;
          if (arg.includes("c")) hasC = true;
          continue;
        }
        if (/^\+[A-Za-z]+$/.test(arg) || arg.startsWith("--")) continue;
        if (hasC) inner = arg;
        break;
      }
      return Boolean(hasC && !syntaxCheckOnly && inner && isIsolatedBwrapCommand(inner, depth + 1));
    }
    if (base === "bwrap") {
      let isolated = false;
      for (let j = i + 1; j < tokens.length; j++) {
        const arg = tokens[j];
        if (arg === "--") break;
        if (!arg.startsWith("-")) break;
        if (arg === "--help" || arg === "--version") return false;
        const eqIdx = arg.indexOf("=");
        const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
        if (BWRAP_ISOLATION_FLAGS.has(flag)) isolated = true;
        const arity = BWRAP_OPTION_ARITY.get(flag);
        if (arity !== undefined) {
          j += eqIdx >= 0 ? Math.max(0, arity - 1) : arity;
        }
      }
      return isolated;
    }
    return false;
  }
  return false;
}

function isSingleSegmentCommand(command: string | string[]): boolean {
  if (Array.isArray(command)) {
    const base = command[0]?.slice(command[0].lastIndexOf("/") + 1);
    if (base && SHELL_NAMES.has(base)) {
      for (let j = 1; j < command.length; j++) {
        if (command[j] === "--") break;
        if (/^-[A-Za-z]*c$/.test(command[j])) {
          const next = command[j + 1] === "--" ? command[j + 2] : command[j + 1];
          return next ? splitShellSegments(next).length <= 1 : true;
        }
      }
    }
    return true;
  }
  const segs = splitShellSegments(command);
  if (segs.length !== 1) return false;
  const tokens = segs[0];
  const base = tokens[0]?.slice(tokens[0].lastIndexOf("/") + 1);
  if (base && SHELL_NAMES.has(base)) {
    for (let j = 1; j < tokens.length; j++) {
      if (tokens[j] === "--") break;
      if (/^-[A-Za-z]*c$/.test(tokens[j])) {
        const next = tokens[j + 1] === "--" ? tokens[j + 2] : tokens[j + 1];
        return next ? splitShellSegments(next).length <= 1 : true;
      }
    }
  }
  return true;
}

/** Detect read-only/tmpfs/overlay bwrap wrappers invoked as a command (ignoring search/echo/comment/heredoc text). */
export function isIsolatedBwrapCommand(command: string | string[], depth = 0): boolean {
  if (depth > 4) return false;
  if (Array.isArray(command)) return isIsolatedBwrapTokens(command, depth);
  return splitShellSegments(command).some((segment) => isIsolatedBwrapTokens(segment, depth));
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
  const cached = asNumber(rec.cached_input_tokens);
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

/**
 * Tolerant, duck-typed JSONL stream parser.
 * Never throws on malformed lines or future CLI schema changes.
 */
export class JsonlStreamParser {
  private buffer = "";
  private sessionId?: string;
  private usage?: TokenUsage;
  private lastAgentMessage?: string;
  private fallbackAgentMessage?: string;
  private readonly commandsRun: string[] = [];
  private readonly filesTouched = new Set<string>();
  private readonly recentActivity: string[] = [];
  private readonly rawTailLines: string[] = [];
  private readonly errors: string[] = [];
  private readonly warnings = new Set<string>();
  private readonly reasoning: { id?: string; text: string; bytes: number }[] = [];
  private reasoningTruncated = false;
  private oversizedAgentMessageTruncated = false;
  private readonly pendingCommands = new Map<string, string | string[]>();
  private isolatedBwrapDetected = false;
  private turnFailed = false;
  private turnCompleted = false;
  private reconnectCount = 0;
  private lastReconnectError?: string;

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
    this.buffer += chunk;
    const events: ParsedEvent[] = [];
    let idx = this.buffer.indexOf("\n");
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim().length > 0) {
        events.push(this.parseLine(line));
      }
      idx = this.buffer.indexOf("\n");
    }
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
    if (itemType === '"agent_message"' || itemType === '"assistant_message"') {
      this.oversizedAgentMessageTruncated = true;
    } else if (eventType === '"item.completed"' && (itemType === '"command_execution"' || itemType === '"command"')) {
      let itemId: string | undefined;
      try { if (id) itemId = asString(JSON.parse(id)); } catch {}
      if (itemId) {
        const pending = this.pendingCommands.get(itemId);
        if (pending && isIsolatedBwrapCommand(pending)) this.isolatedBwrapDetected = true;
        this.pendingCommands.delete(itemId);
      }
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
      pushBounded(this.rawTailLines, line, MAX_RAW_TAIL);
      pushBounded(this.recentActivity, line.slice(0, 200), MAX_ACTIVITY);
      return { kind: "raw", timestamp, text: line };
    }

    const obj = asRecord(parsed);
    if ((asRecord(obj?.item) ?? obj)?.type !== "reasoning") pushBounded(this.rawTailLines, line, MAX_RAW_TAIL);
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
      if (!isCompleted && itemId && bwrapInput) {
        if (this.pendingCommands.size >= 200) {
          const oldest = this.pendingCommands.keys().next().value;
          if (oldest !== undefined) this.pendingCommands.delete(oldest);
        }
        this.pendingCommands.set(itemId, bwrapInput);
      }
      if (isCompleted) {
        const resolvedBwrapInput = bwrapInput ?? (itemId ? this.pendingCommands.get(itemId) : undefined);
        if (itemId) this.pendingCommands.delete(itemId);
        if (resolvedBwrapInput) {
          const outputText = asString(item.aggregated_output) ?? asString(item.output) ?? "";
          const bwrapMissing = exitCode === 127 && (
            BWRAP_MISSING_RE.test(outputText) ||
            (!outputText && isSingleSegmentCommand(resolvedBwrapInput))
          );
          if (!bwrapMissing && isIsolatedBwrapCommand(resolvedBwrapInput)) {
            this.isolatedBwrapDetected = true;
          }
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

  getSnapshot(): JsonlSnapshot {
    return {
      reconnectCount: this.reconnectCount,
      lastReconnectError: this.lastReconnectError,
      sessionId: this.sessionId,
      usage: this.usage,
      lastAgentMessage: this.lastAgentMessage ?? this.fallbackAgentMessage,
      commandsRun: [...this.commandsRun],
      filesTouched: [...this.filesTouched],
      recentActivity: [...this.recentActivity],
      rawTailLines: [...this.rawTailLines],
      errors: [...this.errors],
      warnings: [...this.warnings],
      reasoningBlocks: this.reasoning.map((entry) => entry.text),
      reasoningTruncated: this.reasoningTruncated,
      oversizedAgentMessageTruncated: this.oversizedAgentMessageTruncated,
      isolatedBwrapDetected: this.isolatedBwrapDetected || [...this.pendingCommands.values()].some((cmd) => isIsolatedBwrapCommand(cmd)),
      turnFailed: this.turnFailed,
      turnCompleted: this.turnCompleted,
    };
  }
}
