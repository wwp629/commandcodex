import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import { DEFAULT_MAX_BRIEF_CHARS, defaultWaitDir, expandHome, parseExtraArgs } from "../config.js";
import type { DriverRegistry } from "../drivers/driver.js";
import { resolveEffectiveCodexModel } from "../drivers/codex.js";
import { explicitCommandText, isReconnectMessage, JsonlStreamParser, type JsonlSnapshot } from "../drivers/jsonl-parser.js";
import {
  canonicalizeExistingPath,
  collectCommittedDiffFiles,
  collectFullDiff,
  collectGitEvidence,
  collectTurnChangedFiles,
  collectRemovedUntrackedFiles,
  collectTouchedIgnoredFiles,
  collectWorkspaceSnapshot,
  collectTurnPatch,
  collectTurnDiffStat,
  findUnexpectedChangedFiles,
  resolveReviewScope,
  resolveGitRootSync,
  fingerprintSnapshot,
  type WorkspaceSnapshot,
  type GitFingerprint,
} from "../git/inspector.js";
import { activityFields } from "./activity.js";
import { isJobHeartbeatAlive, WaitBridge, type WaitRunningContext } from "./wait-bridge.js";
import {
  acquireFileLock,
  adoptFileLock,
  darwinStrictIdentityNotice,
  isProcessAlive,
  isProcessGroupAlive,
  readProcessIdentity,
  snapshotProcessGroupMembers,
  type FileLock,
  type ProcessGroupMemberSnapshot,
} from "../store/file-lock.js";
import { forceKillProcessGroup, LINE_TRUNCATED_SUFFIX } from "../drivers/process-group.js";
import { BindingStore } from "../store/binding-store.js";
import {
  DEFAULT_INSPECT_MAX_CHARS, RunStore, aggregateConversationUsage, computeRecentTrend, historyRow,
  readFileRange, safeSliceHead, safeSliceTail, truncateHeadAtBoundary,
} from "../store/run-store.js";
import { formatContextPacket, formatTurnContract, parseReviewResult } from "./review.js";
import { shellQuote } from "../drivers/shell-quote.js";
export { formatContextPacket, formatTurnContract, parseReviewResult } from "./review.js";
import type {
  AppConfig,
  BriefDetail,
  ContextPacket,
  ReasoningEffort,
  ReviewScope,
  BindingOrigin,
  ParsedEvent,
  DriverExitResult,
  InspectSection,
  JobBrief,
  JobKind,
  JobMeta,
  JobPhase,
  JobStatus,
  OnFailurePolicy,
  PermissionMode,
  ReviewMode,
  SessionBinding,
  TokenUsage,
  TurnUsageUnavailableReason,
  WorkerDriver,
  WorkerHandle,
} from "../types.js";

const MAX_BRIEF_DIFF_STAT_CHARS = 1500;
const RUNNING_HINT = "Still running. For zero-polling wakeup, run await_command in background (WaitMsBeforeAsync=500; omit NotificationTimeoutSeconds) and wait for completion; or call worker_wait later.";
const WAIT_HINT = "Still running. Wait with worker_wait(job_id) or inspect worker_status(job_id).";
const ISOLATED_BWRAP_WARNING = "isolated_bwrap_run_detected";
const ISOLATED_BWRAP_HINT =
  "Detected isolated bwrap execution (--ro-bind/--tmpfs/--overlay); real workspace build artifacts (e.g. dist/) may be stale. Verify or re-run build commands in the real workspace before E2E/visual verification.";
const VERIFY_COMMANDS_UNVERIFIED_WARNING = "verify_commands_unverified";
const VERIFY_COMMANDS_UNVERIFIED_HINT =
  "One or more verify_commands were not observed completing cleanly with exit code 0; inspect worker output or re-run verification before accepting.";

function mergeWarnings(...lists: Array<string[] | undefined>): string[] | undefined {
  const merged = [...new Set(lists.flatMap((list) => list ?? []))];
  return merged.length ? merged : undefined;
}

function parserWarnings(snap: JsonlSnapshot): string[] {
  return snap.isolatedBwrapDetected ? [...snap.warnings, ISOLATED_BWRAP_WARNING] : snap.warnings;
}

function truncatedMessageHint(filePath: string, shownChars: number, totalChars: number, nextOffset: number): string {
  return `last_message truncated (${shownChars}/${totalChars} chars); call worker_inspect(job_id, section='last_message', offset=${nextOffset}, max_chars=200000) to read more (full reply saved at ${filePath}).`;
}

function messageOffset(message: string, preview: string): number {
  return message.startsWith(preview) ? preview.length : preview.lastIndexOf("\n");
}

function boundError(error: string | undefined): string | undefined {
  const notice = "...(error truncated; inspect stderr)";
  return error && error.length > 2000 ? safeSliceHead(error, 2000 - notice.length) + notice : error;
}

function usageDiagnostics(meta: JobMeta) {
  const { turn_usage_unavailable_reason, usage_delta_since_last_recorded, usage_delta_since_job_id } = meta;
  return {
    ...(turn_usage_unavailable_reason === undefined ? {} : { turn_usage_unavailable_reason }),
    ...(usage_delta_since_last_recorded === undefined ? {} : { usage_delta_since_last_recorded }),
    ...(usage_delta_since_job_id === undefined ? {} : { usage_delta_since_job_id }),
  };
}

function computeValidDelta(current: TokenUsage, base: TokenUsage): TokenUsage | undefined {
  const delta: TokenUsage = {};
  for (const field of ["input_tokens", "cached_input_tokens", "output_tokens"] as const) {
    const value = current[field];
    if (value === undefined) continue;
    const previous = base[field];
    if (previous === undefined || !(value >= previous)) return undefined;
    delta[field] = value - previous;
  }
  if (delta.input_tokens !== undefined && delta.cached_input_tokens !== undefined &&
      delta.cached_input_tokens > delta.input_tokens) return undefined;
  return delta;
}

interface UsageBaselines {
  sessionUsageBaseline?: TokenUsage;
  lastRecordedSessionUsage?: TokenUsage;
  lastRecordedUsageJobId?: string;
  usageUnavailableReason?: TurnUsageUnavailableReason;
}

export interface JobManagerOptions {
  detachedRunnerEntry?: string;
  skipOrphanScan?: boolean;
}

export interface DetachedRunnerSpec extends UsageBaselines {
  jobId: string;
  kind: JobKind;
  resume: boolean;
  cwd: string;
  workspaceRoot: string;
  conversationId: string;
  sessionId?: string;
  worker: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  permissionMode: PermissionMode;
  networkAccess?: boolean;
  images?: string[];
  extraArgs: string[];
  timeoutSeconds: number;
  idleTimeoutSeconds: number;
  persistBinding: boolean;
  structuredReview: boolean;
  existingCreatedAt?: string;
  verifyCommands?: string[];
  before?: WorkspaceSnapshot;
  locks: { file: string; token: string }[];
}

export type BindingView = Omit<SessionBinding, "last_git_files"> & { last_git_files_count: number };

function formatBindingView(binding: SessionBinding): BindingView {
  const { last_git_files, ...rest } = binding;
  return { ...rest, last_git_files_count: last_git_files?.length ?? 0 };
}

function clipLabel(value: string, maxChars: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= maxChars ? compact : `${safeSliceHead(compact, maxChars - 3)}...`;
}

type ShellDialect = "bash" | "sh" | "zsh" | "unknown";

function trimUnescapedTrailingHorizontalWs(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) {
    let backslashes = 0;
    for (let i = end - 2; i >= 0 && text[i] === "\\"; i--) backslashes++;
    if (backslashes % 2 === 1) break;
    end--;
  }
  return text.slice(0, end);
}

function stripOuterTrailingTrivia(
  text: string,
  options?: { nestParamBraces?: boolean; allowAmpRedirect?: boolean },
): string {
  const split = splitTopLevelShellSegments(text, options);
  if (split.hasAny || split.unbalanced || split.effectiveEnd >= text.length) return text;
  return trimUnescapedTrailingHorizontalWs(text.slice(0, split.effectiveEnd));
}

function unwrapShellCommandWithDialect(command: string, strict = false): { command: string; dialect: ShellDialect } {
  const wrapper = /^(?:\/usr)?(?:\/bin\/)?(bash|sh|zsh)[ \t]+-[leuxfip]*c[ \t]+(?:'([^']*)'|"((?:\\[\s\S]|[^"\\])*)")$/;
  let dialect: ShellDialect = "unknown";
  for (let depth = 0; depth < 2; depth++) {
    const candidate = trimUnescapedTrailingHorizontalWs(stripOuterTrailingTrivia(command)).replace(/^[ \t]+/, "");
    const match = wrapper.exec(candidate);
    if (!match) break;
    if (match[2] !== undefined) {
      command = match[2];
      dialect = match[1] as ShellDialect;
      continue;
    }
    if (!strict) {
      command = match[3].replace(/\\(["\\])/g, "$1");
      dialect = match[1] as ShellDialect;
      continue;
    }
    const script = match[3];
    let unwrapped = "";
    for (let i = 0; i < script.length; i++) {
      const ch = script[i];
      if (ch === "$" || ch === "`") return { command, dialect };
      if (ch === "\\") {
        const next = script[++i];
        if (next === "\n") return { command, dialect };
        if (!/["\\$`]/.test(next)) unwrapped += "\\";
        unwrapped += next;
      } else {
        unwrapped += ch;
      }
    }
    command = unwrapped;
    dialect = match[1] as ShellDialect;
  }
  return { command, dialect };
}

function unwrapShellCommand(command: string, strict = false): string {
  return unwrapShellCommandWithDialect(command, strict).command;
}

function formatCommandForActivity(command: string): string {
  return unwrapShellCommand(command).trim();
}

type CommandPhase = "testing" | "editing" | "executing";
const shellWords = /(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^'"\s\\])+/g;
const shellAssignment = /^[A-Za-z_]\w*\+?=/;
const shellControlWords = new Set([
  "exit", "return", "exec", "eval", "source", ".", "if", "for", "while", "until", "case", "!",
  "set", "setopt", "unsetopt", "shopt", "enable", "disable", "emulate", "coproc", "repeat", "select",
  "foreach", "trap", "break", "continue", "alias", "function",
]);
const wrapperOptions = new Map<string, {
  flags: Set<string>; valueOpts: Set<string>; eqPrefixes?: string[]; consumesDuration?: boolean;
}>([
  ["env", {
    flags: new Set(["-", "-i", "-0", "--ignore-environment", "--null"]),
    valueOpts: new Set(["-u", "--unset", "-C", "--chdir"]), eqPrefixes: ["--unset=", "--chdir="],
  }],
  ["timeout", {
    flags: new Set(["--preserve-status", "--foreground", "-v", "--verbose"]),
    valueOpts: new Set(["-s", "--signal", "-k", "--kill-after"]),
    eqPrefixes: ["--signal=", "--kill-after="], consumesDuration: true,
  }],
  ["nice", { flags: new Set(), valueOpts: new Set(["-n", "--adjustment"]), eqPrefixes: ["--adjustment="] }],
  ["nohup", { flags: new Set(), valueOpts: new Set() }],
  ["exec", { flags: new Set(["-c", "-l"]), valueOpts: new Set(["-a"]) }],
  ["command", { flags: new Set(["-p"]), valueOpts: new Set() }],
  ["builtin", { flags: new Set(), valueOpts: new Set() }],
  ["time", {
    flags: new Set(["-p", "-l", "-h"]), valueOpts: new Set(["-f", "--format", "-o", "--output"]),
    eqPrefixes: ["--format=", "--output="],
  }],
]);
const zshPrecommandModifiers = new Set(["noglob", "nocorrect", "-"]);
const shellBuiltinWrappers = new Set(["exec", "command", "builtin"]);

function describeWorkerTarget(meta: Pick<JobMeta, "pid" | "pgid" | "pid_identity">): string {
  const pgid = meta.pgid ?? meta.pid;
  const pidLive = isProcessAlive(meta.pid, meta.pid_identity);
  const pgidLive = isProcessGroupAlive(pgid, meta.pid_identity);
  if (pidLive && pgidLive && meta.pid !== undefined && pgid !== undefined && pgid !== meta.pid) {
    return `worker pid ${meta.pid} / pgid ${pgid}`;
  }
  if (pidLive && meta.pid !== undefined) return `worker pid ${meta.pid}`;
  if (!pidLive && pgidLive && pgid !== undefined) return `worker pgid ${pgid}`;
  if (pgid !== undefined && meta.pid !== undefined && pgid !== meta.pid) {
    return `worker pgid ${pgid} (pid ${meta.pid})`;
  }
  if (meta.pid !== undefined) return `worker pid ${meta.pid}`;
  if (pgid !== undefined) return `worker pgid ${pgid}`;
  return "worker";
}

function invocationIndex(
  words: string[],
  stopAtControl = false,
  allowZshModifiers = false,
  allowLeadingAssignments = true,
  rawWords?: string[],
  allowExecWrapper = false,
): number {
  let i = 0;
  let allowAssignments = allowLeadingAssignments;
  let inShellBuiltinContext = allowLeadingAssignments;
  let checkRawAssignment = Boolean(rawWords);
  while (i < words.length) {
    const word = words[i++];
    const assignmentToken = checkRawAssignment && rawWords ? rawWords[i - 1] : word;
    if (allowAssignments && shellAssignment.test(assignmentToken)) continue;
    if (stopAtControl && shellControlWords.has(word) && !(allowExecWrapper && inShellBuiltinContext && word === "exec")) {
      return i - 1;
    }
    if (allowZshModifiers && zshPrecommandModifiers.has(word)) {
      allowAssignments = false;
      checkRawAssignment = false;
      continue;
    }
    const base = path.basename(word);
    const isPathQualified = word !== base;
    const spec = stopAtControl && (isPathQualified || !inShellBuiltinContext) && shellBuiltinWrappers.has(base)
      ? undefined
      : wrapperOptions.get(base);
    const wrapperIdx = i - 1;
    if (!spec) return wrapperIdx;
    let sawCommandPortablePath = false;
    if (spec.flags.size > 0 || spec.valueOpts.size > 0 || Boolean(spec.eqPrefixes?.length)) {
      while (words[i]?.startsWith("-")) {
        const option = words[i++];
        if (option === "--") break;
        if (base === "command" && option === "-p") sawCommandPortablePath = true;
        if (spec.flags.has(option) || spec.eqPrefixes?.some((prefix) => option.startsWith(prefix))) continue;
        if (!spec.valueOpts.has(option) || i >= words.length) return wrapperIdx;
        i++;
      }
    }
    if (spec.consumesDuration) {
      if (i >= words.length) return wrapperIdx;
      i++;
    }
    allowAssignments = base === "env";
    inShellBuiltinContext = !isPathQualified && inShellBuiltinContext &&
      (base === "time" || base === "builtin" || (base === "command" && !sawCommandPortablePath));
    checkRawAssignment = false;
  }
  return words.length;
}

function invocationPhase(words: string[]): CommandPhase {
  let i = invocationIndex(words);
  const name = path.basename(words[i++] ?? "");
  if (/^(bash|sh|zsh)$/.test(name) && /^-[a-zA-Z]*c$/.test(words[i]) && words[i + 1]) return commandPhase(words[i + 1]);
  if (/^(vitest|jest|pytest|playwright|mocha|ava|tap)$/.test(name)) return "testing";
  if (/^(cargo|go|npm|pnpm|yarn|bun)$/.test(name) && words[i] === "test") return "testing";
  if (name === "node" && words[i] === "--test") return "testing";
  if (/^(python(?:\d+(?:\.\d+)*)?|py)$/.test(name)) {
    while (words[i]?.startsWith("-") && !/^(?:-[cm]|--$)/.test(words[i])) {
      const option = words[i++];
      if (option === "-W" || option === "-X") i++;
    }
    if (words[i] === "-m" && words[i + 1] === "unittest") return "testing";
  }
  return name === "apply_patch" ? "editing" : "executing";
}

function commandPhase(command: string): CommandPhase {
  let phase: CommandPhase = "executing";
  const { segments } = splitTopLevelShellSegments(command);
  for (const segment of segments) {
    const invoked = invocationPhase(parseExtraArgs(segment));
    if (invoked === "testing") return invoked;
    if (invoked === "editing") phase = invoked;
  }
  return phase;
}

function isOnlyTrailingNewlinesAndComments(text: string, from: number): boolean {
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n") {
      i++;
    } else if (ch === "#") {
      const nl = text.indexOf("\n", i);
      if (nl === -1) return true;
      i = nl + 1;
    } else {
      return false;
    }
  }
  return true;
}

function splitTopLevelShellSegments(
  text: string,
  options?: { nestParamBraces?: boolean; allowAmpRedirect?: boolean },
): {
  segments: string[]; hasAny: boolean; onlyAnd: boolean; unbalanced: boolean; effectiveEnd: number;
} {
  const nestParamBraces = options?.nestParamBraces !== false;
  const allowAmpRedirect = options?.allowAmpRedirect !== false;
  const segments: string[] = [];
  const frames: Array<{ kind: "root" | "$(" | "${" | "(" | "`" | "{"; quote: "'" | '"' | null; braceDepth?: number }> = [
    { kind: "root", quote: null },
  ];
  let start = 0;
  let hasAny = false;
  let onlyAnd = true;
  let wordStart = true;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const top = frames[frames.length - 1];
    if (top.quote === "'") {
      if (ch === "'") top.quote = null;
      continue;
    }
    if (ch === "\\") {
      if (text[++i] !== "\n") wordStart = false;
      if (i === text.length) {
        return { segments: [...segments, text.slice(start)], hasAny, onlyAnd: false, unbalanced: true, effectiveEnd: text.length };
      }
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      frames.push({ kind: "$(", quote: null });
      i++;
      wordStart = true;
      continue;
    }
    if (ch === "$" && text[i + 1] === "{") {
      frames.push({ kind: "${", quote: null, braceDepth: 0 });
      i++;
      wordStart = false;
      continue;
    }
    if (ch === "`") {
      if (top.kind === "`" && top.quote === null) {
        frames.pop();
        wordStart = false;
      } else {
        frames.push({ kind: "`", quote: null });
        wordStart = true;
      }
      continue;
    }
    if (top.quote === '"') {
      if (ch === '"') top.quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      top.quote = ch;
      wordStart = false;
      continue;
    }
    if (top.kind === "${") {
      if (nestParamBraces && ch === "{") {
        top.braceDepth = (top.braceDepth ?? 0) + 1;
        wordStart = false;
        continue;
      }
      if (ch === "}") {
        if (nestParamBraces && (top.braceDepth ?? 0) > 0) top.braceDepth!--;
        else frames.pop();
        wordStart = false;
        continue;
      }
    }
    const braceBoundary = wordStart && (i + 1 === text.length || /[ \t\n;]/.test(text[i + 1]));
    if (top.kind !== "${" && (ch === "(" || (ch === "{" && braceBoundary))) {
      frames.push({ kind: ch, quote: null });
      wordStart = true;
      continue;
    }
    if ((ch === ")" && (top.kind === "$(" || top.kind === "(")) ||
      (ch === "}" && top.kind === "{" && braceBoundary)) {
      frames.pop();
      wordStart = top.kind === "(";
      continue;
    }
    if (ch === "#" && wordStart && top.kind !== "${") {
      const newline = text.indexOf("\n", i);
      if (frames.length === 1) {
        segments.push(text.slice(start, i));
        if (newline === -1 || isOnlyTrailingNewlinesAndComments(text, newline + 1)) {
          return { segments, hasAny, onlyAnd, unbalanced: false, effectiveEnd: i };
        }
        hasAny = true;
        onlyAnd = false;
        start = newline + 1;
      }
      i = newline === -1 ? text.length : newline;
      wordStart = true;
      continue;
    }
    if (frames.length === 1) {
      if (((ch === ">" || ch === "<") && text[i + 1] === "&") ||
          (ch === ">" && text[i + 1] === "|") ||
          (allowAmpRedirect && ch === "&" && text[i + 1] === ">")) {
        i++;
        wordStart = true;
        continue;
      }
      if (ch === "&" || ch === "|" || ch === ";" || ch === "\n") {
        if (ch === "\n" && isOnlyTrailingNewlinesAndComments(text, i + 1)) {
          segments.push(text.slice(start, i));
          return { segments, hasAny, onlyAnd, unbalanced: false, effectiveEnd: i };
        }
        segments.push(text.slice(start, i));
        const and = ch === "&" && text[i + 1] === "&";
        hasAny = true;
        onlyAnd &&= and;
        if (and || (ch === "|" && text[i + 1] === "|")) i++;
        if (and) {
          while (i + 1 < text.length) {
            if (text[i + 1] === " " || text[i + 1] === "\t" || text[i + 1] === "\n") {
              i++;
            } else if (text[i + 1] === "#") {
              const nl = text.indexOf("\n", i + 1);
              if (nl === -1) {
                i = text.length - 1;
                break;
              }
              i = nl;
            } else {
              break;
            }
          }
          if (i + 1 >= text.length) {
            return { segments: [...segments, ""], hasAny, onlyAnd: false, unbalanced: true, effectiveEnd: text.length };
          }
        }
        start = i + 1;
        wordStart = true;
        continue;
      }
    }
    wordStart = /[ \t\n<>&|;)]/.test(ch);
  }
  segments.push(text.slice(start));
  const unbalanced = frames.length > 1 || frames[0].quote !== null;
  return { segments, hasAny, onlyAnd: onlyAnd && !unbalanced, unbalanced, effectiveEnd: text.length };
}

function extractSegmentCommandWords(segment: string): string[] {
  const redirection = /(?:&>>?|\d*(?:>&|<&|<>|>>|>\||<<<?)|(?:\d+>|\d+<|>(?!\()|<(?!\()))/y;
  const word = /(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|&(?!>)|[^'"\s\\<>&])+/y;
  const words: string[] = [];
  for (let i = 0; i < segment.length;) {
    if (/\s/.test(segment[i])) {
      i++;
      continue;
    }
    redirection.lastIndex = i;
    const redirected = redirection.test(segment);
    if (redirected) {
      i = redirection.lastIndex;
      while (i < segment.length && /[ \t]/.test(segment[i])) i++;
    }
    word.lastIndex = i;
    const token = word.exec(segment);
    if (!token) return [];
    if (!redirected) words.push(token[0]);
    i = word.lastIndex;
  }
  return words;
}

function staticCommandWord(rawWord: string | undefined): string | undefined {
  if (!rawWord) return undefined;
  const parsed = parseStaticShellArgv(rawWord);
  return parsed?.length === 1 && parsed[0].length > 0 ? parsed[0] : undefined;
}

function parseStaticShellArgv(text: string): string[] | undefined {
  const argv: string[] = [];
  let word = "";
  let started = false;
  let seenEquals = false;
  let quotedBeforeEquals = false;
  let quote: "'" | '"' | undefined;
  const finishWord = (): boolean => {
    if (!started) return true;
    if (argv.length === 0 && !quotedBeforeEquals && shellAssignment.test(word)) return false;
    argv.push(word);
    word = "";
    started = false;
    seenEquals = false;
    quotedBeforeEquals = false;
    return true;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && quote !== "'") {
      const next = text[++i];
      if (next === undefined) return undefined;
      if (next === "\n") continue;
      if (quote === '"' && !/["\\$`]/.test(next)) word += "\\";
      word += next;
      started = true;
      if (!seenEquals) quotedBeforeEquals = true;
    } else if (quote) {
      if (ch === quote) quote = undefined;
      else if (quote === '"' && (ch === "$" || ch === "`")) return undefined;
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      if (!seenEquals) quotedBeforeEquals = true;
    } else if (ch === " " || ch === "\t") {
      if (!finishWord()) return undefined;
    } else if (/[;&|\n<>$`*?\[~(){}]/.test(ch) || (ch === "#" && !started)) {
      return undefined;
    } else {
      if (ch === "=" && !seenEquals) seenEquals = true;
      word += ch;
      started = true;
    }
  }
  if (quote) return undefined;
  if (!finishWord()) return undefined;
  return argv;
}

function normalizeOutsideQuotes(text: string, nestParamBraces = true): string {
  let normalized = "";
  const frames: Array<{ kind: "root" | "$(" | "${" | "`" | "("; quote: "'" | '"' | null; braceDepth?: number }> = [
    { kind: "root", quote: null },
  ];
  let space = false;
  let wordStart = true;
  const pushChar = (value: string) => {
    if (space && normalized) normalized += " ";
    space = false;
    normalized += value;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const top = frames[frames.length - 1];
    if (top.quote === "'") {
      pushChar(ch);
      if (ch === "'") top.quote = null;
      wordStart = false;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      const next = text[++i];
      pushChar(ch + next);
      if (next !== "\n") wordStart = false;
      continue;
    }
    if (top.quote === null && top.kind !== "${" && ch === "#" && wordStart) {
      const newline = text.indexOf("\n", i);
      const commentEnd = newline === -1 ? text.length : newline + 1;
      pushChar(text.slice(i, commentEnd));
      i = commentEnd - 1;
      wordStart = true;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      pushChar("$(");
      frames.push({ kind: "$(", quote: null });
      i++;
      wordStart = true;
      continue;
    }
    if (ch === "$" && text[i + 1] === "{") {
      pushChar("${");
      frames.push({ kind: "${", quote: null, braceDepth: 0 });
      i++;
      wordStart = false;
      continue;
    }
    if (ch === "`") {
      pushChar("`");
      if (top.kind === "`" && top.quote === null) {
        frames.pop();
        wordStart = false;
      } else {
        frames.push({ kind: "`", quote: null });
        wordStart = true;
      }
      continue;
    }
    if (top.quote === '"') {
      pushChar(ch);
      if (ch === '"') top.quote = null;
      wordStart = false;
      continue;
    }
    if (frames.length === 1 && (ch === " " || ch === "\t")) {
      space = true;
      wordStart = true;
      continue;
    }
    pushChar(ch);
    if (ch === "'" || ch === '"') {
      top.quote = ch;
      wordStart = false;
    } else if (top.kind === "${") {
      if (nestParamBraces && ch === "{") top.braceDepth = (top.braceDepth ?? 0) + 1;
      else if (ch === "}") {
        if (nestParamBraces && (top.braceDepth ?? 0) > 0) top.braceDepth!--;
        else frames.pop();
      }
      wordStart = false;
    } else if (frames.length > 1 && top.kind !== "`") {
      if (ch === "(") {
        frames.push({ kind: "(", quote: null });
        wordStart = true;
      } else if (ch === ")" && (top.kind === "$(" || top.kind === "(")) {
        frames.pop();
        wordStart = top.kind === "(";
      } else {
        wordStart = /[ \t\n<>&|;)]/.test(ch);
      }
    } else {
      wordStart = /[ \t\n<>&|;)]/.test(ch);
    }
  }
  return normalized;
}

function isRedirectionOnlySuffix(suffix: string, allowAmpRedirect = true): boolean {
  let i = 0;
  const len = suffix.length;
  const skipWs = () => {
    while (i < len && (suffix[i] === " " || suffix[i] === "\t")) i++;
  };
  const consumeWord = (): boolean => {
    if (i >= len) return false;
    let consumed = false;
    while (i < len) {
      const ch = suffix[i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" ||
          ch === ";" || ch === "|" || ch === "&" || ch === "<" || ch === ">" || ch === "(" || ch === ")") {
        break;
      }
      consumed = true;
      if (ch === "'") {
        const close = suffix.indexOf("'", i + 1);
        if (close < 0) return false;
        i = close + 1;
      } else if (ch === '"') {
        i++;
        let closed = false;
        while (i < len) {
          if (suffix[i] === "\\") {
            if (i + 1 >= len) return false;
            i += 2;
          } else if (suffix[i] === '"') {
            i++;
            closed = true;
            break;
          } else {
            i++;
          }
        }
        if (!closed) return false;
      } else if (ch === "\\") {
        if (i + 1 >= len || suffix[i + 1] === "\n") return false;
        i += 2;
      } else {
        i++;
      }
    }
    return consumed;
  };

  while (i < len) {
    const beforeWs = i;
    skipWs();
    const hadWs = i > beforeWs;
    if (i >= len) return true;
    const opMatch = (allowAmpRedirect ? /^(?:&>>?|\d*(?:>&|<&|<>|>\||>>?|<<<?|<))/ : /^\d*(?:>&|<&|<>|>\||>>?|<)/).exec(suffix.slice(i));
    if (!opMatch) return false;
    const op = opMatch[0];
    if (/^\d/.test(op) && !hadWs) return false;
    if (/^\d*[><]$/.test(op) && suffix[i + op.length] === "(") return false;
    i += op.length;
    if (op.endsWith(">&") || op.endsWith("<&")) {
      const targetMatch = /^(?:\d+|-)(?=$|[ \t<>])/.exec(suffix.slice(i));
      if (targetMatch) {
        i += targetMatch[0].length;
        continue;
      }
    }
    skipWs();
    if (!consumeWord()) return false;
  }
  return true;
}

function stripShellLineContinuations(cmd: string, nestParamBraces = true): string {
  let out = "";
  const frames: Array<{ kind: "root" | "$(" | "${" | "`" | "("; quote: "'" | '"' | null; braceDepth?: number }> = [
    { kind: "root", quote: null },
  ];
  let inComment = false;
  let wordStart = true;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    const top = frames[frames.length - 1];
    if (inComment) {
      out += ch;
      if (ch === "\n") {
        inComment = false;
        wordStart = true;
      }
      continue;
    }
    if (top.quote === "'") {
      out += ch;
      if (ch === "'") top.quote = null;
      wordStart = false;
      continue;
    }
    if (ch === "$" && cmd[i + 1] === "(") {
      out += "$(";
      frames.push({ kind: "$(", quote: null });
      i++;
      wordStart = true;
      continue;
    }
    if (ch === "$" && cmd[i + 1] === "{") {
      out += "${";
      frames.push({ kind: "${", quote: null, braceDepth: 0 });
      i++;
      wordStart = false;
      continue;
    }
    if (ch === "`") {
      out += "`";
      if (top.kind === "`" && top.quote === null) {
        frames.pop();
        wordStart = false;
      } else {
        frames.push({ kind: "`", quote: null });
        wordStart = true;
      }
      continue;
    }
    if (ch === "\\") {
      if (cmd[i + 1] === "\n") {
        i++;
        continue;
      }
      if (i + 1 < cmd.length) {
        out += ch + cmd[++i];
        wordStart = false;
        continue;
      }
    }
    if (top.quote === '"') {
      out += ch;
      if (ch === '"') top.quote = null;
      wordStart = false;
      continue;
    }
    if (top.kind !== "${" && ch === "#" && wordStart) {
      inComment = true;
      out += ch;
      continue;
    }
    out += ch;
    if (ch === "'" || ch === '"') {
      top.quote = ch;
      wordStart = false;
    } else if (top.kind === "${") {
      if (nestParamBraces && ch === "{") top.braceDepth = (top.braceDepth ?? 0) + 1;
      else if (ch === "}") {
        if (nestParamBraces && (top.braceDepth ?? 0) > 0) top.braceDepth!--;
        else frames.pop();
      }
      wordStart = false;
    } else if (frames.length > 1 && top.kind !== "`") {
      if (ch === "(") {
        frames.push({ kind: "(", quote: null });
        wordStart = true;
      } else if (ch === ")" && (top.kind === "$(" || top.kind === "(")) {
        frames.pop();
        wordStart = top.kind === "(";
      } else {
        wordStart = /[\s;|&()<>{}]/.test(ch);
      }
    } else {
      wordStart = /[\s;|&()<>{}]/.test(ch);
    }
  }
  return out;
}

function matchVerifyCommands(
  command: string,
  verifyCommands: string[] | undefined,
  commandArgv?: string[],
): Array<{ index: number; safePass: boolean }> {
  if (!verifyCommands?.length) return [];
  if (commandArgv !== undefined && command.trim().length > 0) {
    const argvMatches = new Map(matchVerifyCommands("", verifyCommands, commandArgv).map((match) => [match.index, match.safePass]));
    return matchVerifyCommands(command, verifyCommands).flatMap(({ index, safePass }) =>
      argvMatches.has(index) ? [{ index, safePass: safePass && argvMatches.get(index) === true }] : []);
  }

  const collapseWithDialect = (cmd: string, initialDialect: ShellDialect = "unknown"): { command: string; dialect: ShellDialect } => {
    const outerNest = initialDialect !== "bash" && initialDialect !== "sh";
    const unwrapped = unwrapShellCommandWithDialect(stripShellLineContinuations(cmd, outerNest), true);
    const resolvedDialect = unwrapped.dialect !== "unknown" ? unwrapped.dialect : initialDialect;
    const resolvedNest = resolvedDialect !== "bash" && resolvedDialect !== "sh";
    const collapsed = stripShellLineContinuations(unwrapped.command, resolvedNest);
    return {
      command: stripOuterTrailingTrivia(collapsed, {
        nestParamBraces: resolvedNest,
        allowAmpRedirect: resolvedDialect !== "sh",
      }),
      dialect: resolvedDialect,
    };
  };
  const normalizeExpected = (raw: string): { cmd: string; canonical?: string; dialect: ShellDialect } => {
    const { command: collapsed, dialect } = collapseWithDialect(raw);
    const nest = dialect !== "bash" && dialect !== "sh";
    const split = splitTopLevelShellSegments(collapsed, { nestParamBraces: nest, allowAmpRedirect: dialect !== "sh" });
    const effective = collapsed.slice(0, split.effectiveEnd);
    const cmd = normalizeOutsideQuotes(effective, nest);
    const canonical = split.onlyAnd && !split.unbalanced && split.segments.length > 1
      ? split.segments.map((segment) => normalizeOutsideQuotes(segment, nest)).join(" && ")
      : undefined;
    return { cmd, canonical, dialect };
  };
  const expectedEntries = verifyCommands.map(normalizeExpected);
  const shellMatch = commandArgv?.length === 3 && /^-[leuxfip]*c$/.test(commandArgv[1])
    ? /^(?:\/usr)?(?:\/bin\/)?(bash|sh|zsh)$/.exec(commandArgv[0])
    : null;
  const argvDialect: ShellDialect = (shellMatch?.[1] as ShellDialect | undefined) ?? "unknown";
  const shellScript = shellMatch ? commandArgv![2] : undefined;
  if (commandArgv !== undefined && shellScript === undefined) {
    const argvCandidates = [commandArgv];
    const invoked = invocationIndex(commandArgv, true, false, false);
    if (invoked > 0 && invoked < commandArgv.length) argvCandidates.push(commandArgv.slice(invoked));
    return expectedEntries.flatMap((entry, index) => {
      if (entry.dialect !== "unknown") return [];
      const argv = parseStaticShellArgv(entry.cmd);
      const matched = argv?.length && argvCandidates.some((candidate) =>
        candidate.length === argv.length && candidate.every((arg, i) => arg === argv[i]));
      return matched ? [{ index, safePass: true }] : [];
    });
  }

  const { command: full, dialect } = collapseWithDialect(shellScript ?? command, argvDialect);
  const invocationWithDialect = (
    segment: string,
    outerDialect: ShellDialect,
    allowExecWrapper = false,
  ): { command: string; dialect: ShellDialect } => {
    const words = [...segment.matchAll(shellWords)];
    const rawTokens = words.map((match) => match[0]);
    const decodedWords = rawTokens.map((token) => staticCommandWord(token) ?? token);
    const invoked = words[invocationIndex(decodedWords, true, false, true, rawTokens, allowExecWrapper)];
    return invoked ? collapseWithDialect(segment.slice(invoked.index), outerDialect) : { command: "", dialect: outerDialect };
  };
  const nestParamBraces = dialect !== "bash" && dialect !== "sh";
  const allowAmpRedirect = dialect !== "sh";
  const { segments, onlyAnd, unbalanced, effectiveEnd } = splitTopLevelShellSegments(full, {
    nestParamBraces,
    allowAmpRedirect,
  });
  const effectiveFull = full.slice(0, effectiveEnd);
  const wholeCandidates: Array<{ actual: string; dialect: ShellDialect; safePass: boolean }> = [
    { actual: normalizeOutsideQuotes(effectiveFull, nestParamBraces), dialect, safePass: !unbalanced },
  ];
  const pushExpandedCandidate = (
    list: Array<{ actual: string; dialect: ShellDialect; safePass: boolean }>,
    invoked: { command: string; dialect: ShellDialect },
    outerSafe: boolean,
  ): void => {
    if (!invoked.command) return;
    const invokedNest = invoked.dialect !== "bash" && invoked.dialect !== "sh";
    const invokedAllowAmp = invoked.dialect !== "sh";
    const invokedSplit = splitTopLevelShellSegments(invoked.command, {
      nestParamBraces: invokedNest,
      allowAmpRedirect: invokedAllowAmp,
    });
    const invokedEffective = invoked.command.slice(0, invokedSplit.effectiveEnd);
    const invokedSafe = outerSafe && !invokedSplit.unbalanced;
    list.push({
      actual: normalizeOutsideQuotes(invokedEffective, invokedNest),
      dialect: invoked.dialect,
      safePass: invokedSafe,
    });
    if (invokedSplit.onlyAnd && !invokedSplit.unbalanced && invokedSplit.segments.length > 1) {
      list.push({
        actual: invokedSplit.segments.map((segment) => normalizeOutsideQuotes(segment, invokedNest)).join(" && "),
        dialect: invoked.dialect,
        safePass: invokedSafe,
      });
    }
  };
  if (segments.length === 1) {
    pushExpandedCandidate(wholeCandidates, invocationWithDialect(effectiveFull, dialect, true), !unbalanced);
  }
  if (onlyAnd && !unbalanced && segments.length > 1) {
    wholeCandidates.push({
      actual: segments.map((segment) => normalizeOutsideQuotes(segment, nestParamBraces)).join(" && "),
      dialect,
      safePass: true,
    });
  }
  const segmentCandidates: Array<{ actual: string; dialect: ShellDialect; safePass: boolean }> = [];
  let safePass = onlyAnd;
  for (const segment of segments) {
    pushExpandedCandidate(segmentCandidates, invocationWithDialect(segment, dialect, segments.length === 1), safePass);
    if (!safePass) continue;
    const rawWords = extractSegmentCommandWords(segment);
    const firstRaw = rawWords.find((word) => !shellAssignment.test(word));
    const resolvedWords = rawWords.map((word) => staticCommandWord(word) ?? word);
    const callIdx = invocationIndex(resolvedWords, true, dialect === "zsh" || dialect === "unknown", true, rawWords);
    const first = staticCommandWord(firstRaw);
    const call = callIdx >= 0 && callIdx < rawWords.length ? staticCommandWord(rawWords[callIdx]) : undefined;
    safePass = [first, call].every((word) => !!word && !/^[({]/.test(word) && !shellControlWords.has(word));
  }

  const argvEqual = (actual: string, cmd: string): boolean => {
    const actualArgv = parseStaticShellArgv(actual);
    const cmdArgv = parseStaticShellArgv(cmd);
    return Boolean(actualArgv?.length && cmdArgv?.length &&
      actualArgv.length === cmdArgv.length && actualArgv.every((arg, i) => arg === cmdArgv[i]));
  };
  const splitsIoNumber = (cmd: string, suffix: string): boolean => {
    if (!/^[<>]/.test(suffix)) return false;
    let quote: "'" | '"' | null = null;
    let inToken = false;
    let pureUnquotedDigits = false;
    for (let i = 0; i < cmd.length; i++) {
      const ch = cmd[i];
      if (quote) {
        if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
          i++;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === " " || ch === "\t") {
        inToken = false;
        pureUnquotedDigits = false;
        continue;
      }
      if (ch === "\\" && i + 1 < cmd.length) {
        i++;
        inToken = true;
        pureUnquotedDigits = false;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        inToken = true;
        pureUnquotedDigits = false;
        continue;
      }
      if (!inToken) {
        inToken = true;
        pureUnquotedDigits = ch >= "0" && ch <= "9";
      } else {
        pureUnquotedDigits &&= ch >= "0" && ch <= "9";
      }
    }
    return quote === null && inToken && pureUnquotedDigits;
  };
  const wholeMatch = (actual: string, cmd: string, candidateDialect: ShellDialect): boolean => {
    if (actual === cmd || argvEqual(actual, cmd)) return true;
    if (!actual.startsWith(cmd)) return false;
    const suffix = actual.slice(cmd.length);
    const allowAmp = candidateDialect !== "sh";
    const nest = candidateDialect !== "bash" && candidateDialect !== "sh";
    return !splitsIoNumber(cmd, suffix) &&
      !splitTopLevelShellSegments(suffix, { nestParamBraces: nest, allowAmpRedirect: allowAmp }).hasAny &&
      isRedirectionOnlySuffix(suffix, allowAmp);
  };
  const segmentMatch = (actual: string, cmd: string, candidateDialect: ShellDialect): boolean => {
    if (actual === cmd || argvEqual(actual, cmd)) return true;
    if (!actual.startsWith(cmd)) return false;
    const suffix = actual.slice(cmd.length);
    const allowAmp = candidateDialect !== "sh";
    return !splitsIoNumber(cmd, suffix) && isRedirectionOnlySuffix(suffix, allowAmp);
  };

  const dialectCompatible = (expectedDialect: ShellDialect, candidateDialect: ShellDialect): boolean =>
    expectedDialect === "unknown" || candidateDialect === expectedDialect;

  const matches: Array<{ index: number; safePass: boolean }> = [];
  for (let index = 0; index < expectedEntries.length; index++) {
    const entry = expectedEntries[index];
    if (!entry.cmd) continue;
    const targets = entry.canonical && entry.canonical !== entry.cmd ? [entry.cmd, entry.canonical] : [entry.cmd];
    const wholeMatching = wholeCandidates.filter((candidate) =>
      dialectCompatible(entry.dialect, candidate.dialect) &&
      targets.some((target) => wholeMatch(candidate.actual, target, candidate.dialect)));
    if (wholeMatching.length) {
      matches.push({ index, safePass: wholeMatching.some((candidate) => candidate.safePass) });
    } else {
      const matching = segmentCandidates.filter((candidate) =>
        dialectCompatible(entry.dialect, candidate.dialect) &&
        targets.some((target) => segmentMatch(candidate.actual, target, candidate.dialect)));
      if (matching.length) matches.push({ index, safePass: matching.some((candidate) => candidate.safePass) });
    }
  }
  return matches;
}

function matchVerifyCommand(command: string, verifyCommands: string[] | undefined): { index: number; total: number } | undefined {
  if (!verifyCommands?.length) return undefined;
  const first = matchVerifyCommands(command, verifyCommands)[0];
  return first ? { index: first.index, total: verifyCommands.length } : undefined;
}

function formatEditedFilesForActivity(files: string[] | undefined, cwd: string): string {
  if (!files?.length) return "files";
  let canonicalCwd: string | undefined;
  const paths = files.map((file) => {
    if (!path.isAbsolute(file)) return file;
    let relative = path.relative(cwd, file);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      canonicalCwd ??= canonicalizeExistingPath(cwd);
      relative = path.relative(canonicalCwd, canonicalizeExistingPath(file));
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return file;
    }
    return relative.replaceAll(path.sep, "/") || ".";
  });
  const [first, ...rest] = new Set(paths);
  return rest.length ? `${first} (+${rest.length} more)` : first;
}

export function projectBriefForMcp(brief: JobBrief, detail: BriefDetail = "compact", options?: { listRow?: boolean }): JobBrief {
  if (detail === "full") return brief;
  const git = brief.git_evidence;
  const scope = brief.review_scope;
  const listRow = options?.listRow && brief.status !== "running";
  const preview = listRow ? brief.last_message?.replace(/\s+/g, " ").trim() : undefined;
  const clipped = preview !== undefined && preview.length > 240;
  return {
    ...brief,
    ...(preview === undefined ? {} : { last_message: clipped ? `${safeSliceHead(preview, 237)}...` : preview }),
    ...(scope?.scope_files && scope.scope_files.length > 20 ? {
      review_scope: { ...scope, scope_files: scope.scope_files.slice(0, 20), scope_files_count: scope.scope_files.length },
    } : {}),
    commands_run: brief.status === "completed" ? undefined : brief.commands_run?.slice(-3).map((c) => clipLabel(c, 120)),
    git_evidence: git ? {
      is_git_repo: git.is_git_repo, branch: git.branch,
      repo_dirty_count: git.repo_dirty_count ?? git.changed_files?.length,
      turn_changed_files: git.turn_changed_files,
      ...(listRow ? {} : { turn_diff_stat: git.turn_diff_stat }),
      ...(git.removed_untracked_files?.length ? { removed_untracked_files: git.removed_untracked_files } : {}),
      ...(git.edited_ignored_files?.length ? { edited_ignored_files: git.edited_ignored_files } : {}),
      unexpected_changed_files: git.unexpected_changed_files, turn_baseline_ref: git.turn_baseline_ref, error: git.error,
    } : undefined,
  };
}
export type ProgressListener = (brief: JobBrief) => void | Promise<void>;

function staticArgvKey(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const parsed = parseStaticShellArgv(stripShellLineContinuations(text));
  return parsed?.length ? JSON.stringify(parsed) : undefined;
}

function findAnonymousPendingKey(
  activeCommands: ActiveJob["activeCommands"],
  commandIdentity: string,
  explicitText: string | undefined,
  commandArgv: string[] | undefined,
  onlyAnonymous = false,
): { matchedKey?: string; ambiguous: boolean } {
  const argvKey = commandArgv !== undefined ? JSON.stringify(commandArgv) : undefined;
  const parsedArgvKey = argvKey ?? staticArgvKey(explicitText);
  const bothAgree = explicitText !== undefined && argvKey !== undefined && staticArgvKey(explicitText) === argvKey;
  const keyPrefix = onlyAnonymous ? "cmd:anon:" : "cmd:";
  const candidates = [...activeCommands].filter(([id, value]) => {
    if (!id.startsWith(keyPrefix)) return false;
    if (value.commandIdentity === commandIdentity) return true;
    if (explicitText !== undefined && argvKey !== undefined) {
      if (value.commandArgvKey === undefined && value.commandText !== undefined) {
        return value.commandText === explicitText || (bothAgree && staticArgvKey(value.commandText) === argvKey);
      }
      if (value.commandText === undefined && value.commandArgvKey !== undefined) {
        return value.commandArgvKey === argvKey;
      }
      if (bothAgree && value.commandText !== undefined && value.commandArgvKey === argvKey) {
        return staticArgvKey(value.commandText) === argvKey;
      }
      return false;
    }
    if ((explicitText !== undefined) !== (argvKey !== undefined)) {
      if (value.commandText !== undefined && value.commandArgvKey !== undefined) {
        if (explicitText !== undefined) {
          return value.commandText === explicitText ||
            (parsedArgvKey !== undefined && parsedArgvKey === value.commandArgvKey && staticArgvKey(value.commandText) === value.commandArgvKey);
        }
        return value.commandArgvKey === argvKey;
      }
      if (explicitText !== undefined && value.commandText === undefined && value.commandArgvKey !== undefined) {
        return parsedArgvKey !== undefined && parsedArgvKey === value.commandArgvKey;
      }
      if (argvKey !== undefined && value.commandArgvKey === undefined && value.commandText !== undefined) {
        return staticArgvKey(value.commandText) === argvKey;
      }
    }
    return false;
  });
  return { matchedKey: candidates.length === 1 ? candidates[0][0] : undefined, ambiguous: candidates.length > 1 };
}

interface ActiveJob extends UsageBaselines {
  meta: JobMeta;
  driver: WorkerDriver;
  parser: JsonlStreamParser;
  handle: WorkerHandle;
  startedAtMs: number;
  completionPromise: Promise<JobBrief>;
  resolveCompletion: (brief: JobBrief) => void;
  timeoutTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  anonCommandSeq: number;
  activeCommands: Map<string, {
    activity: string;
    phase: CommandPhase | "verifying";
    startedAt: number;
    commandIdentity?: string;
    rawCommandText?: string;
    commandText?: string;
    commandArgv?: string[];
    commandArgvKey?: string;
    verifyStep?: string;
    verifyMatches?: Array<{ index: number; safePass: boolean }>;
  }>;
  activityTimer?: NodeJS.Timeout;
  lastActivityPersistMs: number;
  bridgeTimer?: NodeJS.Timeout;
  lastBridgeWriteMs: number;
  lastBridgePhase?: JobPhase;
  lastBridgeVerifyStep?: string;
  lastBridgeFilesCount: number;
  filesTouchedCount: number;
  verifyCommands?: string[];
  verifyOutcomes: Map<number, { executed: boolean; exitCode?: number; verifiedPass: boolean }>;
  lastCommandKey?: string;
  commandRepeatCount: number;
  commandRepeatSince?: number;
  deadlineAt?: number;
  before?: WorkspaceSnapshot;
  locks: FileLock[];
  knownGroupMembers?: ProcessGroupMemberSnapshot[];
  launched: boolean;
  settled: boolean;
  pendingTerminalStatus?: "cancelled" | "timed_out";
  pendingTerminalError?: string;
  persistBinding: boolean;
  resumedSession: boolean;
  networkAccess?: boolean;
  existingCreatedAt?: string;
  structuredReview: boolean;
  progressListeners: Set<ProgressListener>;
  progressTimer?: NodeJS.Timeout;
  lastProgressAt: number;
  stderrBuffer: string;
  lastReconnectError?: string;
}

export interface SendInput {
  networkAccess?: boolean;
  contextPacket?: ContextPacket;
  acceptanceCriteria?: string[];
  verifyCommands?: string[];
  onFailure?: OnFailurePolicy;
  reasoningEffort?: ReasoningEffort;
  allowedPaths?: string[];
  images?: string[];
  onProgress?: ProgressListener;
  message: string;
  cwd: string;
  conversationId?: string;
  worker?: string;
  model?: string;
  permissionMode?: PermissionMode;
  extraArgs?: string[];
  waitSeconds?: number;
  async?: boolean;
  timeoutSeconds?: number;
  idleTimeoutSeconds?: number;
  newSession?: boolean;
}

export interface ReviewInput {
  baseRef?: string;
  reasoningEffort?: ReasoningEffort;
  structured?: boolean;
  images?: string[];
  onProgress?: ProgressListener;
  cwd: string;
  conversationId?: string;
  mode?: ReviewMode;
  scopeHint?: string;
  focus?: string;
  worker?: string;
  model?: string;
  extraArgs?: string[];
  waitSeconds?: number;
  async?: boolean;
  timeoutSeconds?: number;
  idleTimeoutSeconds?: number;
  freshSession?: boolean;
}

export interface SessionActionInput {
  action: "get" | "reset" | "bind" | "list" | "history";
  limit?: number;
  offset?: number;
  verbose?: boolean;
  conversationId?: string;
  sessionId?: string;
  cwd?: string;
  worker?: string;
}

function normalizeConversationId(
  rawConversationId: string | undefined,
  resolvedCwd: string,
): string {
  const trimmed = rawConversationId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : `cwd:${resolvedCwd}`;
}

function buildDriftSyncNote(
  binding: SessionBinding,
  cwd: string,
  currentFp: GitFingerprint | undefined,
  committedFiles: string[],
): string | undefined {
  const notes: string[] = [];
  if (binding.cwd !== cwd) {
    notes.push(`working directory moved from ${binding.cwd} to ${cwd}`);
  }
  if (
    currentFp &&
    ((binding.last_git_fingerprint && currentFp.fingerprint !== binding.last_git_fingerprint) ||
      (binding.last_git_head && currentFp.head && binding.last_git_head !== currentFp.head))
  ) {
    const fileSummary =
      currentFp.files.length > 0
        ? currentFp.files.slice(0, 20).join(", ")
        : committedFiles.length ? "none" : "clean/committed";
    const committed = committedFiles.length ? `committed files: ${committedFiles.join(", ")}; ` : "";
    notes.push(
      `repository changed since your last turn (HEAD=${currentFp.head ?? "?"}, ${committed}dirty files: ${fileSummary}). Re-read relevant files before making assumptions`,
    );
  }
  if (notes.length === 0) return undefined;
  return `[Workspace sync note: ${notes.join("; ")}.]\n\n`;
}

function buildSandboxBoundaryNote(
  permissionMode: PermissionMode,
  networkAccess: boolean | undefined,
  cwd: string,
  updated = false,
): string | undefined {
  const prefix = updated ? "Sandbox environment updated" : "Sandbox environment";
  if (permissionMode === "read-only") {
    return `[${prefix}: mode=read-only, writable_root=none, network=disabled.]`;
  }
  if (permissionMode === "workspace-write") {
    const netDesc = networkAccess === true
      ? "enabled (general + 127.0.0.1 loopback)"
      : networkAccess === false
        ? "disabled (127.0.0.1 bind fails with EPERM)"
        : "cli-default (often disabled; 127.0.0.1 bind fails with EPERM unless enabled)";
    return `[${prefix}: mode=workspace-write, writable_root=${cwd}, network=${netDesc}.]`;
  }
  if (updated && permissionMode === "inherit") return `[${prefix}: mode=inherit (using configured permissions).]`;
  if (updated && permissionMode === "bypass") return `[${prefix}: mode=bypass (full access).]`;
  return undefined;
}

function resolveImagePaths(cwd: string, images?: string[]): string[] | undefined {
  if (!images?.length) return undefined;
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of images) {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error("Image path must not be empty");
    if (trimmed.includes("\0") || trimmed.includes(",")) {
      throw new Error(`Invalid image path "${trimmed}": must not contain null bytes or commas`);
    }
    const candidate = path.resolve(cwd, expandHome(trimmed));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(candidate);
    } catch {
      throw new Error(`Image file not found: ${candidate}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Image path is not a regular file: ${candidate}`);
    }
    let canonical = candidate;
    try { canonical = fs.realpathSync.native(candidate); } catch {}
    if (!seen.has(canonical)) {
      seen.add(canonical);
      resolved.push(canonical);
    }
  }
  return resolved.length ? resolved : undefined;
}

function buildReviewPrompt(
  mode: ReviewMode,
  scopeHint?: string,
  focus?: string,
  reviewScope?: ReviewScope,
  structured = true,
): string {
  const scope =
    scopeHint?.trim() ||
    (reviewScope?.base_ref ? "branch changes from the resolved merge base through HEAD, plus current uncommitted changes"
      : "current uncommitted working tree changes and recent local diff");
  const evidence = reviewScope ? `Resolved review scope (use these pinned commits):\n${JSON.stringify(reviewScope, null, 2)}` : "";
  const output = structured ? [
    "End your response with a fenced ```json block containing exactly { verdict, summary, findings }.",
    "verdict must be APPROVE, REQUEST_CHANGES, or INCOMPLETE. findings must be an array.",
    "Each finding: { severity: critical|high|medium|low|info, file?: string, line?: positive integer, issue: string, suggestion?: string }.",
    "Use INCOMPLETE if you cannot finish the requested review; findings may be empty. Put no text after the JSON block.",
  ].join("\n") : "";
  const focusLine = focus?.trim()
    ? `\nSpecific review focus:\n${focus.trim()}\n`
    : "";

  if (mode === "standard") {
    return [
      "You are performing a READ-ONLY code review. Do NOT modify any files.",
      `Review scope: ${scope}.`,
      focusLine,
      evidence,
      "Inspect the relevant code and git diff, then report:",
      "1. Concrete bugs, regressions, or missing error handling (with file:line).",
      "2. Missing tests or verification gaps.",
      "3. Clear verdict: APPROVE, REQUEST_CHANGES, or INCOMPLETE (if the review cannot be completed).",
      output,
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    "You are performing a SKEPTICAL ADVERSARIAL CODE REVIEW (read-only). Do NOT modify any files.",
    `Review scope: ${scope}.`,
    focusLine,
    evidence,
    "Assume subtle bugs exist. Actively hunt for:",
    "- Architecture flaws, leaky abstractions, and violated invariants",
    "- Race conditions, async/cleanup leaks, process/file locking bugs",
    "- Edge cases, silent failures, and security/data-loss hazards",
    "- Degenerate parameters, mutually shadowing thresholds, simplex/normalization violations, or metric false positives",
    "- Missing tests or unverified claims",
    "",
    "Only cite issues you directly observed in files or diff, with exact file paths and line numbers.",
    "Conclude with severity-ranked findings and verdict: APPROVE, REQUEST_CHANGES, or INCOMPLETE (if the review cannot be completed).",
    output,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Orchestrates 1:1 paired worker sessions bound to Antigravity conversations,
 * serial turn execution, Auto-Async deferral, workspace drift sync, and git evidence.
 */
export class JobManager {
  private readonly waitBridge: WaitBridge;
  private readonly detachedRunnerEntry?: string;
  private closing = false;
  private readonly orphanJobs = new Map<string, JobMeta>();
  private readonly activeJobs = new Map<string, ActiveJob>();
  private readonly preparingDetachedJobs = new Map<string, { cancelled: boolean; done: Promise<void>; resolveDone: () => void }>();
  private readonly activeByCwd = new Map<string, string>();
  private readonly activeByConversation = new Map<string, string>();
  private readonly pendingGroupCleanup = new Map<
    string,
    { handle: WorkerHandle; timer: NodeJS.Timeout; pgid?: number; pidIdentity?: string; knownMembers?: ProcessGroupMemberSnapshot[] }
  >();
  private readonly retainedLockCleanups = new Set<{
    pgid?: number;
    pidIdentity?: string;
    knownMembers?: ProcessGroupMemberSnapshot[];
    locks: FileLock[];
    timer: NodeJS.Timeout;
  }>();

  constructor(
    private readonly config: AppConfig,
    private readonly store: RunStore,
    private readonly bindingStore: BindingStore,
    private readonly registry: DriverRegistry,
    options: JobManagerOptions = {},
  ) {
    this.waitBridge = new WaitBridge(config.waitDir);
    this.detachedRunnerEntry = options.detachedRunnerEntry;
    if (!options.skipOrphanScan) {
      this.reconcileOrphans(true);
    }
  }

  async send(input: SendInput): Promise<JobBrief> {
    const cwd = this.validateCwd(input.cwd);
    const conversationId = normalizeConversationId(input.conversationId, cwd);
    const repoRoot = resolveGitRootSync(cwd);
    this.assertNotBusy(conversationId, repoRoot ?? cwd);

    const workerName = input.worker ?? this.config.defaultWorker;
    const driver = this.registry.get(workerName);
    const permissionMode = input.permissionMode ?? this.config.defaultPermissionMode;
    const readOnly = permissionMode === "read-only";
    if (readOnly && driver.capabilities && !driver.capabilities.readOnly) {
      throw new Error(`Worker "${driver.name}" does not support read-only mode`);
    }
    const images = resolveImagePaths(cwd, input.images);
    if (images?.length && driver.capabilities && !driver.capabilities.images) {
      throw new Error(`Worker "${driver.name}" does not support image attachments`);
    }

    return this.launchAndWait({
      kind: "send",
      bindingOrigin: input.conversationId?.trim() ? "conversation" : "cwd",
      useExistingBinding: !input.newSession,
      cwd,
      repoRoot,
      conversationId,
      prompt: input.message,
      contextPacket: input.contextPacket,
      acceptanceCriteria: input.acceptanceCriteria,
      verifyCommands: input.verifyCommands,
      onFailure: input.onFailure,
      reasoningEffort: input.reasoningEffort,
      allowedPaths: input.allowedPaths,
      images,
      onProgress: input.onProgress,
      worker: driver.name,
      model: input.model ?? this.config.defaultModel,
      permissionMode,
      networkAccess: input.networkAccess !== undefined ? input.networkAccess
        : permissionMode === "workspace-write" && this.config.defaultWorkspaceNetwork ? true : undefined,
      extraArgs: input.extraArgs ?? (readOnly && driver.sanitizeReadOnlyArgs
        ? driver.sanitizeReadOnlyArgs(this.config.extraArgs) : this.config.extraArgs),

      waitSeconds: input.async === true ? 0 : input.waitSeconds,
      timeoutSeconds: input.timeoutSeconds,
      idleTimeoutSeconds: input.idleTimeoutSeconds,
      readOnly,
      persistBinding: true,
    });
  }

  async review(input: ReviewInput): Promise<JobBrief> {
    const cwd = this.validateCwd(input.cwd);
    const conversationId = normalizeConversationId(input.conversationId, cwd);
    const repoRoot = resolveGitRootSync(cwd);
    this.assertNotBusy(conversationId, repoRoot ?? cwd);

    const driver = this.registry.get(input.worker ?? this.config.defaultWorker);
    if (driver.capabilities && !driver.capabilities.readOnly) {
      throw new Error(`Worker "${driver.name}" does not support read-only mode`);
    }
    const images = resolveImagePaths(cwd, input.images);
    if (images?.length && driver.capabilities && !driver.capabilities.images) {
      throw new Error(`Worker "${driver.name}" does not support image attachments`);
    }

    const mode: ReviewMode = input.mode ?? "adversarial";
    const prompt = buildReviewPrompt(mode, input.scopeHint, input.focus);

    const effectiveExtraArgs =
      input.extraArgs ??
      (driver.sanitizeReadOnlyArgs
        ? driver.sanitizeReadOnlyArgs(this.config.extraArgs)
        : this.config.extraArgs);

    return this.launchAndWait({
      kind: "review",
      bindingOrigin: input.conversationId?.trim() ? "conversation" : "cwd",
      useExistingBinding: !input.freshSession,
      cwd,
      repoRoot,
      conversationId,
      prompt,
      reviewInput: input,
      reasoningEffort: input.reasoningEffort,
      images,
      onProgress: input.onProgress,
      worker: driver.name,
      model: input.model ?? this.config.defaultModel,
      permissionMode: "read-only",
      extraArgs: effectiveExtraArgs,

      waitSeconds: input.async === true ? 0 : input.waitSeconds,
      timeoutSeconds: input.timeoutSeconds,
      idleTimeoutSeconds: input.idleTimeoutSeconds,
      readOnly: true,
      persistBinding: false,
    });
  }

  session(input: SessionActionInput): Record<string, unknown> {
    this.reconcileOrphans();
    if (input.action === "history") {
      const conversationId = input.conversationId?.trim() || (input.cwd ? `cwd:${this.validateCwd(input.cwd)}` : undefined);
      const all = this.store.queryRuns({ conversationId, worker: input.worker, limit: Infinity });
      const offset = Math.max(0, input.offset ?? 0);
      const limit = Math.min(200, Math.max(1, input.limit ?? 20));
      return { conversation_id: conversationId, total: all.length, offset, limit,
        usage_totals: aggregateConversationUsage(all), recent_trend: computeRecentTrend(all),
        jobs: all.slice(offset, offset + limit).map((meta) => {
          const brief = this.briefForMeta(meta);
          return input.verbose ? brief : historyRow(meta, brief);
        }) };
    }
    if (input.action === "list") {
      return { bindings: this.bindingStore.list().map(formatBindingView) };
    }

    const cwd = input.cwd ? this.validateCwd(input.cwd) : undefined;
    const conversationId = input.conversationId?.trim() || (cwd ? `cwd:${cwd}` : undefined);
    if (!conversationId) {
      throw new Error(
        `conversation_id (or cwd) is required for worker_session action "${input.action}".`,
      );
    }

    const bindingJobId = this.bindingStore.get(conversationId)?.latest_job_id;
    if (bindingJobId) this.reconcileJob(bindingJobId);
    const latestJobId = this.store.queryRuns({ conversationId, limit: 1 })[0]?.job_id;
    if (latestJobId && latestJobId !== bindingJobId) this.reconcileJob(latestJobId);

    if (input.action === "get") {
      const binding = this.bindingStore.get(conversationId);
      const activeJobId = this.activeByConversation.get(conversationId);
      const all = this.store.queryRuns({ conversationId, limit: Infinity });
      return {
        conversation_id: conversationId,
        bound: Boolean(binding),
        binding: binding ? formatBindingView(binding) : null,
        usage_totals: aggregateConversationUsage(all),
        recent_trend: computeRecentTrend(all),
        active_job_id: activeJobId ?? null,
        binding_origin: conversationId.startsWith("cwd:") ? "cwd" : "conversation",
        permission_mode: activeJobId ? this.store.getMeta(activeJobId)?.permission_mode : binding?.last_permission_mode,
        takeover_command: binding
          ? this.resolveTakeoverCommand(binding.worker, binding.session_id, binding.cwd)
          : undefined,
      };
    }

    if (input.action === "reset") {
      const activeJobId = this.activeByConversation.get(conversationId);
      if (activeJobId) {
        throw new Error(
          `Cannot reset binding while job ${activeJobId} is still running. Call worker_wait or worker_cancel first.`,
        );
      }
      const lock = this.acquireSlotLock(`conversation:${conversationId}`);
      try {
        const prev = this.bindingStore.get(conversationId);
        const removed = this.bindingStore.delete(conversationId);
        return { reset: removed, conversation_id: conversationId, previous_session_id: prev?.session_id ?? null };
      } finally { lock.release(); }
    }

    // action === "bind"
    if (!input.sessionId?.trim()) {
      throw new Error("session_id is required for worker_session action 'bind'.");
    }
    if (!cwd) {
      throw new Error("cwd is required for worker_session action 'bind'.");
    }
    const activeJobId = this.activeByConversation.get(conversationId);
    if (activeJobId) {
      throw new Error(
        `Cannot rebind while job ${activeJobId} is still running. Call worker_wait or worker_cancel first.`,
      );
    }
    const workerName = input.worker ?? this.config.defaultWorker;
    const driver = this.registry.get(workerName);
    const now = new Date().toISOString();
    const lock = this.acquireSlotLock(`conversation:${conversationId}`);
    try {
      const existing = this.bindingStore.get(conversationId);
      const binding: SessionBinding = {
        conversation_id: conversationId,
        worker: driver.name,
        session_id: input.sessionId.trim(),
        cwd,
        turn_count: existing?.session_id === input.sessionId.trim() && existing.worker === driver.name ? existing.turn_count : 0,
        last_job_id: existing?.session_id === input.sessionId.trim() && existing.worker === driver.name ? existing.last_job_id : "",
        latest_job_id: existing?.latest_job_id,
        last_session_turn_job_id: undefined,
        last_session_usage: undefined,
        last_session_usage_job_id: undefined,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      this.bindingStore.set(binding);
      return {
        bound: true,
        binding,
        takeover_command: driver.takeoverCommand(binding.session_id, cwd),
      };
    } finally { lock.release(); }
  }

  async wait(
    jobId?: string,
    waitSeconds?: number,
    conversationId?: string,
    onProgress?: ProgressListener,
  ): Promise<JobBrief> {
    this.reconcileOrphans();
    const resolvedJobId = this.resolveJobIdForControl(jobId, conversationId);
    this.reconcileJob(resolvedJobId);
    const active = this.activeJobs.get(resolvedJobId);
    if (!active) {
      if (this.orphanJobs.has(resolvedJobId) || this.preparingDetachedJobs.has(resolvedJobId)) {
        return this.waitForExternalJob(resolvedJobId, waitSeconds, onProgress);
      }
      const meta = this.store.getMeta(resolvedJobId);
      if (meta) return this.briefForMeta(meta);
      throw new Error(`Job "${resolvedJobId}" not found.`);
    }

    const boundedWait = this.clampWaitSeconds(
      waitSeconds ?? this.config.defaultWaitSeconds,
    );
    const unsubscribe = this.subscribeProgress(active, onProgress);
    try { return await this.waitForCompletionOrDefer(active, boundedWait); }
    finally { unsubscribe(); }
  }

  status(
    jobId?: string,
    limit = 10,
    conversationId?: string,
  ): JobBrief | {
    conversation_id?: string;
    binding: BindingView | null;
    active_job_id: string | null;
    jobs: JobBrief[];
  } {
    this.reconcileOrphans();
    if (conversationId !== undefined && !conversationId.trim()) throw new Error("conversation_id must not be empty");
    if (jobId) {
      jobId = this.resolveJobIdForControl(jobId, conversationId);
      this.reconcileJob(jobId);
      const active = this.activeJobs.get(jobId);
      if (active) {
        return this.buildRunningBrief(active);
      }
      const meta = this.store.getMeta(jobId);
      if (meta) return this.briefForMeta(meta);
      throw new Error(`Job "${jobId}" not found.`);
    }

    const trimmedConv = conversationId?.trim();
    const bindingJobId = trimmedConv ? this.bindingStore.get(trimmedConv)?.latest_job_id : undefined;
    if (bindingJobId) this.reconcileJob(bindingJobId);
    const metas = this.store.queryRuns({ conversationId: trimmedConv, limit });
    const jobs = metas.map((meta) => {
      if (meta.status !== "running" || this.activeJobs.has(meta.job_id)) return this.briefForMeta(meta);
      this.reconcileJob(meta.job_id);
      return this.briefForMeta(this.store.getMeta(meta.job_id) ?? meta);
    });
    const binding = trimmedConv ? this.bindingStore.get(trimmedConv) : undefined;
    return {
      conversation_id: trimmedConv,
      binding: binding ? formatBindingView(binding) : null,
      active_job_id: trimmedConv ? this.activeByConversation.get(trimmedConv) ?? null : null,
      jobs,
    };
  }

  async cancel(jobId?: string, conversationId?: string): Promise<JobBrief> {
    this.reconcileOrphans();
    const resolvedJobId = this.resolveJobIdForControl(jobId, conversationId);
    const prep = this.preparingDetachedJobs.get(resolvedJobId);
    if (prep) {
      prep.cancelled = true;
      await prep.done;
      return this.wait(resolvedJobId, 0, conversationId);
    }
    this.reconcileJob(resolvedJobId);
    const active = this.activeJobs.get(resolvedJobId);
    if (!active) {
      const meta = this.store.getMeta(resolvedJobId);
      if (!meta) {
        throw new Error(`Job "${resolvedJobId}" not found.`);
      }
      if (meta.status === "running") {
        const runnerPid = meta.runner_pid;
        const runnerAlive = () => isProcessAlive(runnerPid, meta.runner_identity);
        if (runnerPid && runnerAlive()) {
          let currentMeta = meta;
          let knownWorkerMembers = snapshotProcessGroupMembers(meta.pgid ?? meta.pid, meta.pid_identity);
          const refreshWorkerMembers = () => {
            const workerPgid = currentMeta.pgid ?? currentMeta.pid;
            const refreshedMembers = snapshotProcessGroupMembers(workerPgid, currentMeta.pid_identity);
            if (!refreshedMembers.length) return;
            const merged = new Map<number, ProcessGroupMemberSnapshot>();
            for (const member of [...knownWorkerMembers, ...refreshedMembers]) merged.set(member.pid, member);
            knownWorkerMembers = [...merged.values()];
          };
          const survivingKnownMembers = () =>
            knownWorkerMembers.filter((member) => isProcessAlive(member.pid, member.identity));
          const workerStillAlive = () =>
            this.workerAlive(currentMeta) || survivingKnownMembers().length > 0;
          const cleanupSurvivingWorker = async () => {
            currentMeta = this.store.getMeta(resolvedJobId) ?? currentMeta;
            refreshWorkerMembers();
            if (!workerStillAlive()) return;
            const workerPgid = currentMeta.pgid ?? currentMeta.pid;
            const canForceKillWorkerGroup = workerPgid !== undefined &&
              isProcessGroupAlive(workerPgid, currentMeta.pid_identity, { strictIdentity: true, knownMembers: knownWorkerMembers });
            const canForceKillWorkerPid = currentMeta.pid !== undefined &&
              isProcessAlive(currentMeta.pid, currentMeta.pid_identity, { strictIdentity: true });
            let killedMember = false;
            if (canForceKillWorkerGroup) {
              forceKillProcessGroup(workerPgid, {
                expectedIdentity: currentMeta.pid_identity,
                strictIdentity: true,
                knownMembers: knownWorkerMembers,
              });
            }
            if (canForceKillWorkerPid && currentMeta.pid !== undefined && (!canForceKillWorkerGroup || currentMeta.pid !== workerPgid)) {
              forceKillProcessGroup(currentMeta.pid, {
                expectedIdentity: currentMeta.pid_identity,
                strictIdentity: true,
              });
            }
            for (const member of knownWorkerMembers) {
              if (isProcessAlive(member.pid, member.identity, { strictIdentity: true })) {
                try {
                  process.kill(member.pid, "SIGKILL");
                  killedMember = true;
                } catch { /* Worker member may have exited. */ }
              }
            }
            if (canForceKillWorkerGroup || canForceKillWorkerPid || killedMember) {
              const workerDeadline = Date.now() + 1000;
              while (workerStillAlive() && Date.now() < workerDeadline) await delay(50);
            }
          };
          const finalizeTerminalIfClean = async (): Promise<{ terminal?: JobBrief; dirty?: boolean }> => {
            currentMeta = this.store.getMeta(resolvedJobId) ?? currentMeta;
            if (currentMeta.status === "running") return {};
            if (workerStillAlive()) {
              await cleanupSurvivingWorker();
              if (workerStillAlive()) return { dirty: true };
            }
            this.forgetOrphan(currentMeta);
            return { terminal: this.briefForMeta(currentMeta) };
          };
          if (isProcessAlive(runnerPid, meta.runner_identity, { strictIdentity: true })) {
            try { process.kill(runnerPid, "SIGTERM"); } catch { /* Runner may have exited. */ }
          }
          const graceDeadline = Date.now() + 3500;
          while (Date.now() < graceDeadline) {
            if (!runnerAlive()) {
              const check = await finalizeTerminalIfClean();
              if (check.terminal) return check.terminal;
              if (check.dirty) break;
            }
            await delay(50);
          }
          let terminalCheck = await finalizeTerminalIfClean();
          if (terminalCheck.terminal) return terminalCheck.terminal;
          await cleanupSurvivingWorker();
          if (!workerStillAlive()) {
            const finalizeDeadline = Date.now() + 5000;
            while (runnerAlive() && Date.now() < finalizeDeadline) {
              terminalCheck = await finalizeTerminalIfClean();
              if (terminalCheck.terminal) return terminalCheck.terminal;
              if (terminalCheck.dirty) break;
              await delay(50);
            }
          }
          terminalCheck = await finalizeTerminalIfClean();
          if (terminalCheck.terminal) return terminalCheck.terminal;
          if (isProcessGroupAlive(runnerPid, meta.runner_identity, { strictIdentity: true }) ||
              isProcessAlive(runnerPid, meta.runner_identity, { strictIdentity: true })) {
            forceKillProcessGroup(runnerPid, {
              expectedIdentity: meta.runner_identity,
              strictIdentity: true,
            });
          }
          const forceDeadline = Date.now() + 1000;
          while ((workerStillAlive() || runnerAlive()) && Date.now() < forceDeadline) {
            await delay(50);
          }
          const stillWorker = workerStillAlive();
          const stillRunner = runnerAlive();
          if (stillWorker || stillRunner) {
            const workerTarget = describeWorkerTarget(currentMeta);
            const workerPgid = currentMeta.pgid ?? currentMeta.pid;
            const workerProbe = {
              pid: stillWorker && isProcessAlive(currentMeta.pid, currentMeta.pid_identity) ? currentMeta.pid : undefined,
              pgid: stillWorker && isProcessGroupAlive(workerPgid, currentMeta.pid_identity) ? workerPgid : undefined,
            };
            const targets = [
              stillRunner ? `detached runner pid ${runnerPid}` : undefined,
              stillWorker ? workerTarget : undefined,
            ].filter(Boolean).join(" and ");
            const notices = [
              stillRunner ? darwinStrictIdentityNotice(meta.runner_identity, `detached runner pid ${runnerPid}`, { pid: runnerPid }) : undefined,
              stillWorker ? darwinStrictIdentityNotice(currentMeta.pid_identity, workerTarget, workerProbe) : undefined,
            ].filter((value): value is string => Boolean(value));
            const uniqueNotices = [...new Set(notices)];
            throw new Error(uniqueNotices.length
              ? `${targets} still alive; cancellation refused because ${uniqueNotices.join("; ")}`
              : `${targets} still alive; cancellation has not completed`);
          }
          terminalCheck = await finalizeTerminalIfClean();
          if (terminalCheck.terminal) return terminalCheck.terminal;
          this.forgetOrphan(currentMeta);
          currentMeta.status = "cancelled";
          currentMeta.finished_at = new Date().toISOString();
          currentMeta.updated_at = currentMeta.finished_at;
          currentMeta.duration_ms = Math.max(0, Date.now() - Date.parse(currentMeta.created_at));
          currentMeta.error = "Cancelled by supervisor";
          this.ensureIncompleteReviewResult(currentMeta, "Review job cancelled before completion.");
          const brief = this.briefFromStoredMeta(currentMeta, true);
          this.store.writeSummary(resolvedJobId, brief);
          this.store.writeMeta(currentMeta);
          this.waitBridge.writeTerminal(brief);
          return brief;
        }
        if (this.workerAlive(meta)) {
          const pgid = meta.pgid ?? meta.pid;
          const knownMembers = snapshotProcessGroupMembers(pgid, meta.pid_identity);
          const orphanAlive = () => this.workerAlive(meta) || this.hasLiveKnownMembers(knownMembers);
          const strictGroupTarget = () =>
            pgid && isProcessGroupAlive(pgid, meta.pid_identity, { strictIdentity: true, knownMembers }) ? -pgid : undefined;
          const strictPidTarget = () =>
            isProcessAlive(meta.pid, meta.pid_identity, { strictIdentity: true }) ? meta.pid : undefined;
          const target = strictGroupTarget() ?? strictPidTarget();
          if (target) {
            try { process.kill(target, "SIGTERM"); } catch { /* Worker may have exited. */ }
          }
          const forceAt = Date.now() + 500;
          const deadline = target ? Date.now() + 2000 : Date.now();
          let forced = false;
          while (orphanAlive() && Date.now() < deadline) {
            if (!forced && Date.now() >= forceAt) {
              if (pgid !== undefined) {
                forceKillProcessGroup(pgid, {
                  expectedIdentity: meta.pid_identity,
                  strictIdentity: true,
                  knownMembers,
                });
              }
              if (meta.pid !== undefined && meta.pid !== pgid) {
                forceKillProcessGroup(meta.pid, {
                  expectedIdentity: meta.pid_identity,
                  strictIdentity: true,
                });
              }
              for (const member of knownMembers) {
                if (isProcessAlive(member.pid, member.identity, { strictIdentity: true })) {
                  try { process.kill(member.pid, "SIGKILL"); } catch { /* Member may have exited. */ }
                }
              }
              forced = true;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          if (orphanAlive()) {
            const workerTarget = describeWorkerTarget(meta);
            const workerProbe = {
              pid: isProcessAlive(meta.pid, meta.pid_identity) ? meta.pid : undefined,
              pgid: isProcessGroupAlive(pgid, meta.pid_identity) ? pgid : undefined,
            };
            const notice = darwinStrictIdentityNotice(meta.pid_identity, workerTarget, workerProbe);
            throw new Error(notice
              ? `${workerTarget} is still alive; cancellation refused because ${notice}`
              : `${workerTarget} is still alive; cancellation has not completed`);
          }
        } else if (this.isJobAlive(meta)) {
          throw new Error("This job is being prepared by another live supervisor; cancel it there");
        }
        this.forgetOrphan(meta);
        meta.status = "cancelled";
        meta.finished_at = new Date().toISOString();
        meta.updated_at = meta.finished_at;
        meta.duration_ms = Math.max(0, Date.now() - Date.parse(meta.created_at));
        meta.error = "Cancelled; worker process is no longer alive";
        this.ensureIncompleteReviewResult(meta, "Review job cancelled before completion.");
        const brief = this.briefFromStoredMeta(meta, true);
        this.store.writeSummary(resolvedJobId, brief);
        this.store.writeMeta(meta);
        this.waitBridge.writeTerminal(brief);
        return brief;
      }
      return this.store.getSummary(resolvedJobId) ?? this.briefFromStoredMeta(meta);
    }

    if (active.settled) return active.completionPromise;
    const prevTerminalStatus = active.pendingTerminalStatus;
    const prevTerminalError = active.pendingTerminalError;
    active.pendingTerminalStatus = "cancelled";
    active.pendingTerminalError = "Cancelled by supervisor";
    this.captureActiveGroupMembers(active);
    this.scheduleGroupCleanup(active, 3200);
    const signaled = active.handle.cancel(undefined, { knownMembers: active.knownGroupMembers ?? [] });
    if (signaled === false && !active.settled &&
        (this.workerAlive(active.meta) || this.hasLiveKnownMembers(active.knownGroupMembers))) {
      active.pendingTerminalStatus = prevTerminalStatus;
      active.pendingTerminalError = prevTerminalError;
      const pendingCleanup = this.pendingGroupCleanup.get(active.meta.job_id);
      if (pendingCleanup) {
        clearTimeout(pendingCleanup.timer);
        this.pendingGroupCleanup.delete(active.meta.job_id);
      }
      const target = describeWorkerTarget(active.meta);
      const pgid = active.meta.pgid ?? active.meta.pid;
      const probe = {
        pid: isProcessAlive(active.meta.pid, active.meta.pid_identity) ? active.meta.pid : undefined,
        pgid: isProcessGroupAlive(pgid, active.meta.pid_identity) ? pgid : undefined,
      };
      const notice = darwinStrictIdentityNotice(active.meta.pid_identity, target, probe);
      throw new Error(notice
        ? `${target} is still alive; cancellation refused because ${notice}`
        : `${target} is still alive; cancellation was refused by strict identity verification`);
    }
    return active.completionPromise;
  }

  async inspect(
    jobId: string,
    section: InspectSection,
    options: { tailLines?: number; maxChars?: number; offset?: number; conversationId?: string } = {},
  ): Promise<Record<string, unknown>> {
    const meta = this.activeJobs.get(jobId)?.meta ?? this.store.getMeta(jobId);
    if (!meta) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    const conversationId = options.conversationId?.trim();
    if (conversationId && meta.conversation_id !== conversationId) {
      throw new Error(`Job "${jobId}" belongs to a different conversation`);
    }

    if (section === "diff") {
      const diff = await collectFullDiff(meta.cwd, options.maxChars, options.offset);
      return {
        job_id: jobId,
        cwd: meta.cwd,
        section,
        live_workspace: true,
        ...diff,
      };
    }

    if (section === "failed_commands") {
      const commands: { command: string; exit_code: number; output_tail: string }[] = [];
      let log: Buffer = Buffer.alloc(0);
      let firstLine = 0;
      let truncated = meta.logs_truncated === true;
      try {
        const fd = fs.openSync(this.store.artifactPath(jobId, "events.jsonl"), "r");
        try {
          const size = fs.fstatSync(fd).size;
          const length = Math.min(size, 4 * 1024 * 1024);
          log = readFileRange(fd, size - length, length, 64 * 1024);
          if (size > length) {
            truncated = true;
            const newline = log.indexOf(10);
            firstLine = newline < 0 ? log.length : newline + 1;
          }
        } finally { fs.closeSync(fd); }
      } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
      const seen = new Set<string>();
      for (let end = log.length; end > firstLine;) {
        const newline = log.lastIndexOf(10, end - 1);
        const line = log.toString("utf8", Math.max(firstLine, newline + 1), end);
        end = Math.max(firstLine, newline);
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        const item = obj?.item;
        if (!item || !Number.isFinite(item.exit_code) || item.exit_code === 0) continue;
        const command = typeof item.command === "string" ? item.command :
          Array.isArray(item.cmd) ? item.cmd.map((arg: unknown) => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" ") : undefined;
        if (command === undefined) continue;
        if (typeof item.id === "string") {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
        }
        if (commands.length === 20) {
          truncated = true;
          break;
        }
        const output = item.aggregated_output ?? item.output ?? "";
        const text = typeof output === "string" ? output : JSON.stringify(output);
        const outputTail = safeSliceTail(text, 4000);
        if (outputTail.length < text.length) truncated = true;
        commands.push({ command, exit_code: item.exit_code, output_tail: outputTail });
      }
      commands.reverse();
      const maxChars = Math.max(2, options.maxChars ?? DEFAULT_INSPECT_MAX_CHARS);
      const serializedLength = () => JSON.stringify(commands).length;
      while (commands.length > 1 && serializedLength() > maxChars) {
        truncated = true;
        commands.shift();
      }
      if (serializedLength() > maxChars) {
        truncated = true;
        const item = commands[0];
        for (const [field, slice] of [["output_tail", safeSliceTail], ["command", safeSliceHead]] as const) {
          const original = item[field];
          let low = 0, high = original.length;
          while (low < high) {
            const middle = Math.floor((low + high + 1) / 2);
            item[field] = slice(original, middle);
            if (serializedLength() <= maxChars) low = middle;
            else high = middle - 1;
          }
          item[field] = slice(original, low);
          if (serializedLength() <= maxChars) break;
        }
        if (serializedLength() > maxChars) commands.pop();
      }
      return { job_id: jobId, section, count: commands.length, commands, truncated };
    }

    const artifact = this.store.readArtifact(jobId, section, options);
    return {
      job_id: jobId,
      section,
      ...artifact,
    };
  }

  async shutdown(graceMs = 2000): Promise<void> {
    this.closing = true;
    this.sweepRetainedLocks();
    const pending = Array.from(this.activeJobs.values());
    const preparing = Array.from(this.preparingDetachedJobs.values());
    const cancelGrace = Math.max(200, graceMs - 500);
    for (const active of pending) {
      if (!active.settled) {
        active.pendingTerminalStatus = "cancelled";
        active.pendingTerminalError = "Server shutting down";
        const verifiedLive = this.captureActiveGroupMembers(active);
        const pgid = active.meta.pgid ?? active.meta.pid;
        const canSignal = !pgid || verifiedLive ||
          isProcessGroupAlive(pgid, active.meta.pid_identity, {
            strictIdentity: true,
            knownMembers: active.knownGroupMembers,
          }) ||
          isProcessAlive(active.meta.pid, active.meta.pid_identity, { strictIdentity: true });
        if (canSignal) active.handle.cancel(cancelGrace, { knownMembers: active.knownGroupMembers ?? [] });
      }
    }
    if (pending.length || preparing.length) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...pending.map((active) => active.completionPromise), ...preparing.map((prep) => prep.done)]),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); }),
        ]);
      } finally { clearTimeout(timer); }
    }
    for (const active of pending) {
      const tracked = this.pendingGroupCleanup.get(active.meta.job_id);
      if (tracked) {
        clearTimeout(tracked.timer);
        this.pendingGroupCleanup.delete(active.meta.job_id);
      }
      if (active.settled) continue;
      const pgid = active.meta.pgid ?? active.meta.pid;
      if (!pgid ||
          isProcessGroupAlive(pgid, active.meta.pid_identity, {
            strictIdentity: true,
            knownMembers: active.knownGroupMembers,
          }) ||
          isProcessAlive(active.meta.pid, active.meta.pid_identity, { strictIdentity: true }) ||
          active.knownGroupMembers?.some((member) => isProcessAlive(member.pid, member.identity, { strictIdentity: true }))) {
        active.handle.forceKill?.({ knownMembers: active.knownGroupMembers ?? [] });
      }
    }
    for (const [jobId, entry] of this.pendingGroupCleanup.entries()) {
      clearTimeout(entry.timer);
      if (!entry.pgid || isProcessGroupAlive(entry.pgid, entry.pidIdentity, {
        strictIdentity: true,
        knownMembers: entry.knownMembers,
      }) || entry.knownMembers?.some((member) => isProcessAlive(member.pid, member.identity, { strictIdentity: true }))) {
        entry.handle.forceKill?.({ knownMembers: entry.knownMembers ?? [] });
      }
      this.pendingGroupCleanup.delete(jobId);
    }
    this.sweepRetainedLocks();
    for (const entry of this.retainedLockCleanups) {
      clearInterval(entry.timer);
    }
    this.retainedLockCleanups.clear();
    this.waitBridge.close();
  }

  private acquireSlotLock(key: string): FileLock {
    const name = crypto.createHash("sha256").update(key).digest("hex");
    return acquireFileLock(path.join(this.config.runsDir, ".locks", `${name}.lock`), 0);
  }

  private workerAlive(meta: JobMeta): boolean {
    return isProcessAlive(meta.pid, meta.pid_identity) || isProcessGroupAlive(meta.pgid ?? meta.pid, meta.pid_identity);
  }

  private isJobAlive(meta: JobMeta): boolean {
    return this.workerAlive(meta) || isProcessAlive(meta.owner_pid, meta.owner_identity) ||
      isJobHeartbeatAlive(this.config.waitDir ?? defaultWaitDir(), meta.job_id);
  }

  private workspaceKey(meta: JobMeta): string {
    if (meta.workspace_root) return meta.workspace_root;
    // Older running artifacts did not persist the repository root.
    for (let dir = meta.cwd; ; dir = path.dirname(dir)) {
      const git = path.join(dir, ".git");
      if (fs.existsSync(path.join(git, "HEAD"))) return dir;
      try { if (fs.statSync(git).isFile() && fs.readFileSync(git, "utf8").startsWith("gitdir:")) return dir; } catch {}
      if (path.dirname(dir) === dir) return meta.cwd;
    }
  }

  private forgetOrphan(meta: JobMeta): void {
    this.orphanJobs.delete(meta.job_id);
    const workspace = this.workspaceKey(meta);
    if (this.activeByCwd.get(workspace) === meta.job_id) this.activeByCwd.delete(workspace);
    if (meta.conversation_id && this.activeByConversation.get(meta.conversation_id) === meta.job_id) {
      this.activeByConversation.delete(meta.conversation_id);
    }
  }

  /** Retain live processes as reservations; a restart is not proof that a worker exited. */
  private reconcileOrphans(scan = false): void {
    this.sweepRetainedLocks();
    const jobIds = scan ? this.store.listRuns(Infinity).map((meta) => meta.job_id) : [...this.orphanJobs.keys()];
    for (const jobId of jobIds) this.reconcileJob(jobId);
  }

  private reconcileJob(jobId: string): void {
    if (this.activeJobs.has(jobId) || this.preparingDetachedJobs.has(jobId)) return;
    const previous = this.orphanJobs.get(jobId);
    let meta = this.store.getMeta(jobId) ?? previous;
    if (!meta) return;
    let alive = meta.status === "running" && this.isJobAlive(meta);
    if (meta.status === "running" && !alive) {
      meta = this.store.getMeta(jobId) ?? meta;
      alive = meta.status === "running" && this.isJobAlive(meta);
    }
    this.forgetOrphan(previous ?? meta);
    if (meta.status !== "running") {
      if (this.waitBridge.hasRunningRecord(jobId)) this.waitBridge.writeTerminal(this.briefForMeta(meta));
      return;
    }
    if (alive) {
      try { meta.cwd = fs.realpathSync.native(meta.cwd); } catch { meta.cwd = path.resolve(meta.cwd); }
      this.orphanJobs.set(jobId, meta);
      this.activeByCwd.set(this.workspaceKey(meta), jobId);
      if (meta.conversation_id) this.activeByConversation.set(meta.conversation_id, jobId);
      return;
    }

    const summary: (JobBrief & { finished_at?: string }) | undefined = this.store.getSummary(jobId);
    if (summary && summary.status !== "running") {
      const finishedAt = summary.finished_at ?? new Date(Date.parse(meta.created_at) + summary.duration_ms).toISOString();
      Object.assign(meta, {
        status: summary.status, exit_code: summary.exit_code, duration_ms: summary.duration_ms, error: boundError(summary.error),
        session_id: summary.session_id ?? meta.session_id, warnings: mergeWarnings(meta.warnings, summary.warnings),
        finished_at: finishedAt, updated_at: finishedAt, phase: summary.phase, last_error: summary.last_error,
        current_activity: summary.current_activity, review_result: summary.review_result,
        has_turn_diff: summary.has_turn_diff, has_reasoning: summary.has_reasoning, reasoning_truncated: summary.reasoning_truncated,
        usage: summary.usage, turn_usage: summary.turn_usage, session_usage: summary.session_usage,
        turn_usage_unavailable_reason: summary.turn_usage_unavailable_reason,
        usage_delta_since_last_recorded: summary.usage_delta_since_last_recorded,
        usage_delta_since_job_id: summary.usage_delta_since_job_id,
      });
      this.store.writeMeta(meta);
      this.waitBridge.writeTerminal(summary);
      return;
    }
    meta.status = "failed";
    meta.finished_at = new Date().toISOString();
    meta.updated_at = meta.finished_at;
    meta.duration_ms = Math.max(0, Date.now() - Date.parse(meta.created_at));
    meta.error = "Supervisor disconnected and worker is no longer alive; exit status is unavailable";
    meta.current_activity = "interrupted";
    this.ensureIncompleteReviewResult(meta, "Review job interrupted before completion (orphan recovery).");
    const recovered = this.recoverLogDiagnostics(jobId, true, true);
    const saved = this.readExistingLastMessage(jobId);
    if (!saved && recovered.lastMessage) {
      try { this.store.writeLastMessage(jobId, recovered.lastMessage); } catch {}
    }
    const brief = this.briefFromStoredMeta(meta, true, recovered, saved);
    if (brief.session_id && !meta.session_id) meta.session_id = brief.session_id;
    if (brief.warnings?.length) meta.warnings = mergeWarnings(meta.warnings, brief.warnings);
    if (meta.kind === "send" && meta.conversation_id && meta.session_id) {
      try {
        const sends = this.store.queryRuns({ conversationId: meta.conversation_id, sessionId: meta.session_id, limit: Infinity })
          .filter((run) => run.kind === "send").length;
        this.bindingStore.update(meta.conversation_id, (binding) => binding.session_id === meta.session_id
          ? {
              ...binding,
              turn_count: Math.max(binding.turn_count, sends),
              latest_job_id: binding.latest_job_id || jobId,
              last_session_turn_job_id: binding.last_session_turn_job_id || jobId,
              updated_at: meta.finished_at!,
            }
          : binding);
      } catch { /* Best-effort monotonic binding recovery. */ }
    }
    this.store.writeSummary(jobId, brief);
    this.store.writeMeta(meta);
    this.waitBridge.writeTerminal(brief);
  }

  private ensureIncompleteReviewResult(meta: JobMeta, reason: string): void {
    if (meta.kind === "review" && meta.structured_review !== false && !meta.review_result) {
      meta.review_result = {
        verdict: "INCOMPLETE",
        summary: reason,
        findings: [],
        parse_error: "Review job did not complete",
      };
    }
  }

  private briefForMeta(meta: JobMeta): JobBrief {
    const active = this.activeJobs.get(meta.job_id);
    if (active) return this.buildRunningBrief(active);
    const summary = meta.status === "running" ? undefined : this.store.getSummary(meta.job_id);
    const base = summary ?? this.briefFromStoredMeta(meta);
    return { ...base, ...activityFields(meta),
      warnings: mergeWarnings(base.warnings, meta.warnings),
      takeover_command: meta.session_id ? this.resolveTakeoverCommand(meta.worker, meta.session_id, meta.cwd) : undefined };
  }

  private updateLatestJob(active: ActiveJob): void {
    if (!active.launched || !active.meta.conversation_id) return;
    this.bindingStore.update(active.meta.conversation_id, (binding) => ({
      ...binding, latest_job_id: active.meta.job_id,
      ...(binding.session_id === active.meta.session_id ? {
        last_session_turn_job_id: active.meta.job_id, last_permission_mode: active.meta.permission_mode,
      } : {}),
      ...(active.meta.session_usage && binding.session_id === active.meta.session_id ? {
        last_session_usage: active.meta.session_usage, last_session_usage_job_id: active.meta.job_id,
      } : {}),
      updated_at: new Date().toISOString(),
    }));
  }

  private deliverProgress(listener: ProgressListener, brief: JobBrief): void {
    try { void Promise.resolve(listener(brief)).catch(() => {}); }
    catch { /* Observers cannot affect a worker turn. */ }
  }

  private notifyProgress(active: ActiveJob): void {
    if (!active.progressListeners.size || Date.now() - active.lastProgressAt < 1500) return;
    active.lastProgressAt = Date.now();
    const brief = this.buildRunningBrief(active);
    for (const listener of active.progressListeners) this.deliverProgress(listener, brief);
  }

  private subscribeProgress(active: ActiveJob, listener?: ProgressListener): () => void {
    if (!listener) return () => {};
    active.progressListeners.add(listener);
    this.deliverProgress(listener, this.buildRunningBrief(active));
    active.lastProgressAt = Date.now();
    active.progressTimer ??= setInterval(() => this.notifyProgress(active), 1500);
    active.progressTimer.unref();
    return () => {
      active.progressListeners.delete(listener);
      if (!active.progressListeners.size) {
        clearInterval(active.progressTimer);
        active.progressTimer = undefined;
      }
    };
  }

  private runningContext(active: ActiveJob): WaitRunningContext {
    const current = [...active.activeCommands.entries()].at(-1);
    return {
      timeout_seconds: active.meta.timeout_seconds,
      deadline_at: active.deadlineAt,
      verify_step: active.meta.phase === "verifying" ? current?.[1].verifyStep : undefined,
      files_touched_count: active.filesTouchedCount || undefined,
      command_started_at: current?.[0].startsWith("cmd:") ? current[1].startedAt : undefined,
      command_repeat_count: active.commandRepeatCount >= 2 ? active.commandRepeatCount : undefined,
      command_repeat_since: active.commandRepeatCount >= 2 ? active.commandRepeatSince : undefined,
    };
  }

  private writeActiveRunning(active: ActiveJob, now = Date.now(), ctx = this.runningContext(active)): void {
    clearTimeout(active.bridgeTimer);
    active.bridgeTimer = undefined;
    if (active.settled || active.meta.status !== "running") return;
    this.waitBridge.writeRunning(active.meta, ctx);
    active.lastBridgeWriteMs = now;
    active.lastBridgePhase = active.meta.phase;
    active.lastBridgeVerifyStep = ctx.verify_step;
    active.lastBridgeFilesCount = active.filesTouchedCount;
  }

  private captureActiveGroupMembers(active: ActiveJob): boolean {
    const pgid = active.meta.pgid ?? active.meta.pid;
    if (!pgid || !active.meta.pid_identity) return false;
    const captured = snapshotProcessGroupMembers(pgid, active.meta.pid_identity);
    if (!captured.length) return false;
    const merged = new Map<number, ProcessGroupMemberSnapshot>();
    for (const member of active.knownGroupMembers ?? []) merged.set(member.pid, member);
    for (const member of captured) merged.set(member.pid, member);
    active.knownGroupMembers = [...merged.values()];
    return true;
  }

  private recordActivity(active: ActiveJob, event?: ParsedEvent): void {
    if (active.settled) return;
    if (active.pendingTerminalStatus && !active.knownGroupMembers?.length) this.captureActiveGroupMembers(active);
    const now = Date.now();
    active.meta.last_activity_at = new Date(now).toISOString();
    active.meta.updated_at = active.meta.last_activity_at;
    if (event) {
      if (["command", "mcp_tool_call", "file_change", "reasoning", "agent_message", "turn_completed"].includes(event.kind) && active.meta.phase === "reconnecting") {
        active.meta.last_error = undefined;
      }
      switch (event.kind) {
        case "mcp_tool_call":
        case "command": {
          const mcp = event.kind === "mcp_tool_call";
          const name = mcp ? event.tool ?? "mcp_tool" : event.command ?? "command";
          const explicitCommand = mcp ? undefined : explicitCommandText(event);
          const explicitText = explicitCommand !== undefined && explicitCommand.trim().length > 0 ? explicitCommand : undefined;
          const commandArgv = mcp ? undefined : event.commandArgv;
          const commandArgvKey = commandArgv !== undefined ? JSON.stringify(commandArgv) : undefined;
          const commandIdentity = commandArgvKey !== undefined
            ? explicitText !== undefined ? `both:${JSON.stringify([explicitText, commandArgv])}`
              : `argv:${commandArgvKey}`
            : explicitText !== undefined ? `str:${explicitText}` : undefined;
          const command = mcp ? name : formatCommandForActivity(name);
          const commandKey = command.replace(/\s+/g, " ").trim();
          const activity = mcp ? `mcp: ${name}` : `running: ${commandKey}`;
          const key = mcp ? "mcp:" + (event.itemId ?? name) : event.itemId ? "cmd:id:" + event.itemId : undefined;
          const completed = event.exitCode !== undefined || /^(completed|failed|cancelled|item\.completed)$/i.test(event.status ?? "");
          if (completed) {
            let matchedKey = key;
            let ambiguous = false;
            if (!mcp) {
              if (matchedKey === undefined) {
                if (commandIdentity !== undefined) {
                  const found = findAnonymousPendingKey(active.activeCommands, commandIdentity, explicitText, commandArgv);
                  matchedKey = found.matchedKey;
                  ambiguous = found.ambiguous;
                } else if (!active.verifyCommands?.length && event.command === undefined) {
                  const pendingCmds = [...active.activeCommands.keys()].filter((id) => id.startsWith("cmd:"));
                  const pendingAnonCmds = pendingCmds.filter((id) => id.startsWith("cmd:anon:"));
                  if (pendingAnonCmds.length > 0) matchedKey = pendingAnonCmds[0];
                  else if (pendingCmds.length === 1) matchedKey = pendingCmds[0];
                }
              } else if (!active.activeCommands.has(matchedKey) && commandIdentity !== undefined) {
                const found = findAnonymousPendingKey(active.activeCommands, commandIdentity, explicitText, commandArgv, true);
                if (found.matchedKey !== undefined) matchedKey = found.matchedKey;
                else if (found.ambiguous) {
                  matchedKey = undefined;
                  ambiguous = true;
                }
              }
            }
            const finished = matchedKey !== undefined ? active.activeCommands.get(matchedKey) : undefined;
            if (matchedKey !== undefined) active.activeCommands.delete(matchedKey);
            if (!mcp && !ambiguous && active.verifyCommands?.length) {
              const failedStatus = /^(failed|cancelled)$/i.test(event.status ?? "");
              const effectiveCommand = explicitCommand ?? finished?.rawCommandText;
              const effectiveArgv = commandArgv ?? finished?.commandArgv;
              const matches = effectiveCommand !== undefined || effectiveArgv !== undefined
                ? matchVerifyCommands(effectiveCommand ?? "", active.verifyCommands, effectiveArgv)
                : finished?.verifyMatches ?? [];
              for (const { index, safePass } of matches) {
                active.verifyOutcomes.set(index, {
                  executed: true,
                  exitCode: event.exitCode,
                  verifiedPass: event.exitCode === 0 && safePass && !failedStatus,
                });
              }
            }
          } else {
            const isUpdate = !mcp && (event.isUpdate === true || /^item\.updated$/i.test(event.status ?? ""));
            let pendingKey = key;
            let migratedAnonKey: string | undefined;
            if (!mcp && pendingKey === undefined) {
              if (isUpdate && commandIdentity !== undefined) {
                const found = findAnonymousPendingKey(active.activeCommands, commandIdentity, explicitText, commandArgv);
                if (found.matchedKey !== undefined) pendingKey = found.matchedKey;
                else if (found.ambiguous) break;
              }
              if (pendingKey === undefined) {
                if (isUpdate && commandIdentity === undefined) break;
                pendingKey = "cmd:anon:" + (++active.anonCommandSeq);
              }
            }
            let priorKey = pendingKey!;
            if (!mcp && isUpdate && pendingKey !== undefined && !active.activeCommands.has(pendingKey) && commandIdentity !== undefined) {
              const found = findAnonymousPendingKey(active.activeCommands, commandIdentity, explicitText, commandArgv, true);
              if (found.ambiguous) break;
              if (found.matchedKey !== undefined) {
                priorKey = found.matchedKey;
                migratedAnonKey = found.matchedKey;
              }
            }
            const prior = active.activeCommands.get(priorKey);
            if (!mcp && !prior) {
              if (commandKey === active.lastCommandKey) active.commandRepeatCount++;
              else {
                active.lastCommandKey = commandKey;
                active.commandRepeatCount = 1;
                active.commandRepeatSince = now;
              }
            }
            if (!prior || mcp || commandIdentity !== undefined || migratedAnonKey !== undefined) {
              const mergedRawCommand = explicitCommand ?? prior?.rawCommandText;
              const mergedText = explicitText ?? prior?.commandText;
              const mergedArgv = commandArgv ?? prior?.commandArgv;
              const mergedArgvKey = mergedArgv !== undefined ? JSON.stringify(mergedArgv) : undefined;
              const mergedIdentity = mergedArgvKey !== undefined
                ? mergedText !== undefined ? `both:${JSON.stringify([mergedText, mergedArgv])}`
                  : `argv:${mergedArgvKey}`
                : mergedText !== undefined ? `str:${mergedText}` : undefined;
              const verifyMatches = !mcp && (mergedRawCommand !== undefined || mergedArgv !== undefined)
                ? matchVerifyCommands(mergedRawCommand ?? "", active.verifyCommands, mergedArgv) : [];
              const firstMatch = verifyMatches[0];
              const verifyStep = firstMatch ? `${firstMatch.index + 1}/${active.verifyCommands!.length}` : undefined;
              if (migratedAnonKey !== undefined) active.activeCommands.delete(migratedAnonKey);
              active.activeCommands.set(pendingKey!, {
                activity: verifyStep ? `verifying (${verifyStep}): ${commandKey}` : activity,
                phase: verifyStep ? "verifying" : mcp ? "executing" : commandPhase(command),
                startedAt: prior?.startedAt ?? now, verifyStep,
                ...(mergedIdentity !== undefined ? { commandIdentity: mergedIdentity } : {}),
                ...(mergedRawCommand !== undefined ? { rawCommandText: mergedRawCommand } : {}),
                ...(mergedText !== undefined ? { commandText: mergedText } : {}),
                ...(mergedArgv !== undefined ? { commandArgv: mergedArgv } : {}),
                ...(mergedArgvKey !== undefined ? { commandArgvKey: mergedArgvKey } : {}),
                ...(verifyMatches.length ? { verifyMatches } : {}),
              });
            }
          }
          const current = [...active.activeCommands.values()].at(-1);
          active.meta.phase = current?.phase ?? "thinking";
          active.meta.current_activity = current ? safeSliceHead(current.activity, 300) : "thinking";
          break;
        }
        case "file_change":
          active.lastCommandKey = undefined;
          active.commandRepeatCount = 0;
          active.commandRepeatSince = undefined;
          active.filesTouchedCount = active.parser.getSnapshot().filesTouched.length;
          active.meta.phase = "editing";
          active.meta.current_activity = safeSliceHead(`editing: ${formatEditedFilesForActivity(event.files, active.meta.cwd)}`, 300);
          break;
        case "reasoning":
        case "agent_message":
          if (!active.activeCommands.size) {
            active.meta.phase = event.kind === "reasoning" ? "thinking" : "responding";
            active.meta.current_activity = active.meta.phase;
          }
          break;
        case "turn_started": active.meta.phase = "preparing"; active.meta.current_activity = "working"; break;
        case "turn_completed": active.meta.phase = "finalizing"; active.meta.current_activity = "finalizing workspace evidence"; break;
        case "error": case "turn_failed":
          active.meta.last_error = clipLabel(event.text ?? "Unknown worker error", 200);
          active.meta.current_activity = "worker reported an error";
          if (event.kind === "error" && isReconnectMessage(event.text ?? "")) {
            active.lastReconnectError = event.text;
            active.meta.phase = "reconnecting";
            active.meta.reconnect_count = (active.meta.reconnect_count ?? 0) + 1;
            active.meta.current_activity = "reconnecting: " + clipLabel(event.text!, 120);
          }
          break;
      }
    }
    const ctx = this.runningContext(active);
    const sinceBridgeWrite = Math.max(0, now - active.lastBridgeWriteMs);
    if (active.meta.phase !== active.lastBridgePhase || ctx.verify_step !== active.lastBridgeVerifyStep ||
        active.filesTouchedCount !== active.lastBridgeFilesCount || sinceBridgeWrite >= 1000) {
      this.writeActiveRunning(active, now, ctx);
    } else if (!active.bridgeTimer) {
      active.bridgeTimer = setTimeout(() => this.writeActiveRunning(active), 1000 - sinceBridgeWrite);
      active.bridgeTimer.unref();
    }
    this.notifyProgress(active);
    const persist = () => {
      active.activityTimer = undefined;
      if (active.settled) return;
      try { this.store.writeMeta(active.meta); active.lastActivityPersistMs = Date.now(); }
      catch (err) { console.error("[commandcodex] activity persistence failed:", err); }
    };
    if (now - active.lastActivityPersistMs >= 500) {
      clearTimeout(active.activityTimer);
      persist();
    } else if (!active.activityTimer) {
      active.activityTimer = setTimeout(persist, 500 - (now - active.lastActivityPersistMs));
      active.activityTimer.unref();
    }
  }

  private recordStderr(active: ActiveJob, chunk: string): void {
    active.stderrBuffer += chunk;
    const lines = active.stderrBuffer.split(/\r?\n|\r/);
    active.stderrBuffer = lines.pop()!.slice(-4096);
    for (const line of lines) {
      if (isReconnectMessage(line)) {
        this.recordActivity(active, { kind: "error", timestamp: new Date().toISOString(), text: line });
      }
    }
  }

  private resetIdleTimer(active: ActiveJob): void {
    if (active.settled || active.pendingTerminalStatus) return;
    const idleTimeoutSec = active.meta.idle_timeout_seconds ?? 0;
    if (idleTimeoutSec <= 0) return;
    clearTimeout(active.idleTimer);
    active.idleTimer = setTimeout(() => {
      if (active.settled || active.pendingTerminalStatus) return;
      active.pendingTerminalStatus = "timed_out";
      const elapsedSec = Math.round((Date.now() - active.startedAtMs) / 1000);
      active.pendingTerminalError = `Timed out after ${idleTimeoutSec}s of inactivity (elapsed ${elapsedSec}s)`;
      this.captureActiveGroupMembers(active);
      this.scheduleGroupCleanup(active, 3200);
      active.handle.cancel(undefined, { knownMembers: active.knownGroupMembers ?? [] });
    }, idleTimeoutSec * 1000);
    active.idleTimer.unref();
  }

  private assertNotBusy(conversationId: string, cwd: string): void {
    if (this.closing) throw new Error("Supervisor is shutting down");
    this.reconcileOrphans();
    const convJob = this.activeByConversation.get(conversationId);
    const busyJob = convJob ?? this.activeByCwd.get(cwd);
    if (busyJob) {
      const scope = convJob ? `Conversation "${conversationId}"` : `Working directory "${cwd}"`;
      const command = this.waitBridge.awaitCommand(busyJob);
      throw new Error(
        `${scope} already has an active turn running (job: ${busyJob}). ` +
          (command ? `await_command: ${command}. ` : "") +
          "Wait for it with worker_wait or abort it with worker_cancel before sending another turn.",
      );
    }
  }

  private resolveJobIdForControl(
    explicitJobId?: string,
    conversationId?: string,
  ): string {
    const trimmedConv = conversationId?.trim();
    if (conversationId !== undefined && !trimmedConv) throw new Error("conversation_id must not be empty");
    if (explicitJobId?.trim()) {
      const id = explicitJobId.trim();
      const meta = this.activeJobs.get(id)?.meta ?? this.store.getMeta(id);
      if (meta && trimmedConv && meta.conversation_id !== trimmedConv) {
        throw new Error(`Job "${id}" belongs to a different conversation`);
      }
      return id;
    }
    if (trimmedConv) {
      const activeForConv = this.activeByConversation.get(trimmedConv);
      if (activeForConv) return activeForConv;
      const binding = this.bindingStore.get(trimmedConv);
      const boundJobId = binding?.latest_job_id || binding?.last_job_id;
      if (boundJobId && this.store.getMeta(boundJobId)?.conversation_id === trimmedConv) return boundJobId;
      const latest = this.store.queryRuns({ conversationId: trimmedConv, limit: 1 })[0];
      if (latest) return latest.job_id;
      throw new Error(`No job found for conversation "${trimmedConv}"`);
    }
    const jobs = this.store.listRuns(Infinity);
    const conversations = new Set([...jobs, ...this.bindingStore.list()].map((row) => row.conversation_id ?? `cwd:${row.cwd}`));
    if (conversations.size > 1) throw new Error("job_id or conversation_id is required when multiple conversations exist.");
    const activeIds = [...this.activeJobs.keys(), ...this.orphanJobs.keys(), ...this.preparingDetachedJobs.keys()];
    if (activeIds.length === 1) return activeIds[0];
    if (jobs.length) return jobs[0].job_id;
    throw new Error(
      "job_id is required (no single active job could be inferred for this conversation).",
    );
  }

  private hasLiveKnownMembers(members?: ProcessGroupMemberSnapshot[]): boolean {
    return Boolean(members?.some((member) => isProcessAlive(member.pid, member.identity)));
  }

  private sweepRetainedLocks(): void {
    for (const entry of [...this.retainedLockCleanups]) {
      if ((entry.pgid && isProcessGroupAlive(entry.pgid, entry.pidIdentity)) ||
          this.hasLiveKnownMembers(entry.knownMembers)) {
        continue;
      }
      const remaining: FileLock[] = [];
      for (const lock of entry.locks) {
        try { lock.release(); }
        catch (err) {
          remaining.push(lock);
          console.error("[commandcodex] retained lock cleanup failed:", err);
        }
      }
      entry.locks = remaining;
      if (!remaining.length) {
        clearInterval(entry.timer);
        this.retainedLockCleanups.delete(entry);
      }
    }
  }

  private scheduleRetainedLockCleanup(
    pgid: number | undefined,
    pidIdentity: string | undefined,
    locks: FileLock[],
    knownMembers?: ProcessGroupMemberSnapshot[],
  ): void {
    if (!locks.length) return;
    const entry = {
      pgid,
      pidIdentity,
      knownMembers: knownMembers?.length ? [...knownMembers] : undefined,
      locks: [...locks],
      timer: undefined as unknown as NodeJS.Timeout,
    };
    entry.timer = setInterval(() => this.sweepRetainedLocks(), 250);
    entry.timer.unref();
    this.retainedLockCleanups.add(entry);
    this.sweepRetainedLocks();
  }

  private scheduleGroupCleanup(
    active: ActiveJob,
    ttlMs: number,
  ): void {
    const jobId = active.meta.job_id;
    const existing = this.pendingGroupCleanup.get(jobId);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      this.pendingGroupCleanup.delete(jobId);
    }, ttlMs);
    timer.unref();
    this.pendingGroupCleanup.set(jobId, {
      handle: active.handle,
      timer,
      pgid: active.meta.pgid ?? active.meta.pid,
      pidIdentity: active.meta.pid_identity,
      knownMembers: active.knownGroupMembers ? [...active.knownGroupMembers] : undefined,
    });
  }

  private validateCwd(rawCwd: string): string {
    const resolved = path.resolve(expandHome(rawCwd));
    if (!fs.existsSync(resolved)) {
      throw new Error(`Working directory does not exist: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${resolved}`);
    }
    try { return fs.realpathSync.native(resolved); }
    catch { return resolved; }
  }

  private clampWaitSeconds(seconds: number): number {
    if (!Number.isFinite(seconds)) return this.config.defaultWaitSeconds;
    return Math.min(this.config.maxWaitSeconds, Math.max(0, seconds));
  }

  private recordUsage(active: ActiveJob, usage: TokenUsage): void {
    active.meta.usage = usage;
    delete active.meta.turn_usage;
    delete active.meta.turn_usage_unavailable_reason;
    delete active.meta.usage_delta_since_last_recorded;
    delete active.meta.usage_delta_since_job_id;
    if (active.driver.capabilities?.usageMode !== "cumulative") {
      active.meta.turn_usage = usage;
      return;
    }
    active.meta.session_usage = usage;
    if (!active.resumedSession) {
      active.meta.turn_usage = usage;
      return;
    }
    const baseline = active.sessionUsageBaseline;
    if (baseline) {
      const delta = computeValidDelta(usage, baseline);
      if (delta) active.meta.turn_usage = delta;
      else active.meta.turn_usage_unavailable_reason = "usage_baseline_mismatch";
    } else {
      active.meta.turn_usage_unavailable_reason = active.usageUnavailableReason ?? "no_usage_baseline";
      const delta = active.lastRecordedSessionUsage && computeValidDelta(usage, active.lastRecordedSessionUsage);
      if (delta) {
        active.meta.usage_delta_since_last_recorded = delta;
        if (active.lastRecordedUsageJobId !== undefined) active.meta.usage_delta_since_job_id = active.lastRecordedUsageJobId;
      }
    }
  }

  private persistBindingRecord(
    active: ActiveJob,
    fp?: GitFingerprint,
  ): void {
    if (!active.launched || !active.persistBinding || !active.meta.conversation_id || !active.meta.session_id) {
      return;
    }
    const now = new Date().toISOString();
    const prev = this.bindingStore.get(active.meta.conversation_id);
    const binding: SessionBinding = {
      conversation_id: active.meta.conversation_id,
      worker: active.meta.worker,
      session_id: active.meta.session_id,
      cwd: active.meta.cwd,
      turn_count: active.resumedSession && prev?.session_id === active.meta.session_id ? prev.turn_count : 1,
      latest_job_id: active.meta.job_id,
      last_permission_mode: active.meta.permission_mode,
      last_network_access: active.networkAccess,
      last_job_id: active.meta.job_id,
      last_session_turn_job_id: active.meta.job_id,
      last_session_usage: active.meta.session_usage ??
        (active.resumedSession && prev?.session_id === active.meta.session_id ? prev.last_session_usage : undefined),
      last_session_usage_job_id: active.meta.session_usage ? active.meta.job_id
        : active.resumedSession && prev?.session_id === active.meta.session_id ? prev.last_session_usage_job_id : undefined,
      last_git_fingerprint: fp?.fingerprint ?? (active.resumedSession ? prev?.last_git_fingerprint : undefined),
      last_git_head: fp?.head ?? (active.resumedSession ? prev?.last_git_head : undefined),
      last_git_files: fp?.files ?? (active.resumedSession ? prev?.last_git_files : undefined),
      created_at: active.existingCreatedAt ?? (active.resumedSession ? prev?.created_at : undefined) ?? now,
      updated_at: now,
    };
    this.bindingStore.set(binding);
  }

  private async launchAndWait(params: {
    kind: JobKind;
    bindingOrigin: BindingOrigin;
    useExistingBinding: boolean;
    cwd: string;
    repoRoot?: string;
    conversationId: string;
    prompt: string;
    contextPacket?: ContextPacket;
    acceptanceCriteria?: string[];
    verifyCommands?: string[];
    onFailure?: OnFailurePolicy;
    reviewInput?: ReviewInput;
    reasoningEffort?: ReasoningEffort;
    allowedPaths?: string[];
    images?: string[];
    onProgress?: ProgressListener;
    worker: string;
    model?: string;
    permissionMode: PermissionMode;
    networkAccess?: boolean;
    extraArgs: string[];

    waitSeconds?: number;
    timeoutSeconds?: number;
    idleTimeoutSeconds?: number;
    readOnly: boolean;
    persistBinding: boolean;
  }): Promise<JobBrief> {
    const driver = this.registry.get(params.worker);

    const workspace = params.repoRoot ?? params.cwd;
    this.assertNotBusy(params.conversationId, workspace);
    const jobId = this.store.createJobId();
    const locks: FileLock[] = [];
    let existingBinding: SessionBinding | undefined;
    let turnNumber = 1;
    try {
      for (const key of [`cwd:${workspace}`, `conversation:${params.conversationId}`]) {
        locks.push(this.acquireSlotLock(key));
      }
      const binding = params.useExistingBinding ? this.bindingStore.get(params.conversationId) : undefined;
      if (binding?.worker === driver.name && driver.capabilities?.resume !== false) {
        if (driver.name === "codex" && binding.cwd !== params.cwd) {
          throw new Error(`Paired session "${binding.session_id}" is bound to "${binding.cwd}", but cwd is "${params.cwd}". ` +
            `Codex resume stays in its original cwd; pass cwd="${binding.cwd}", or pass ${params.kind === "review" ? "fresh_session=true" : "new_session=true"} to start a new session.`);
        }
        existingBinding = binding;
        const turns = this.store.queryRuns({ conversationId: params.conversationId, sessionId: binding.session_id, limit: Infinity });
        turnNumber = turns.reduce((latest, turn) => Math.max(latest, turn.turn_number), binding.turn_count) + 1;
      }
    } catch (err) {
      for (const lock of locks) lock.release();
      if (err instanceof Error && err.message.startsWith("Resource is busy")) {
        this.reconcileOrphans(true);
        this.assertNotBusy(params.conversationId, workspace);
      }
      throw err;
    }
    // Reserve synchronously, before snapshotting, resume drift checks, or spawning.
    this.activeByCwd.set(workspace, jobId);
    this.activeByConversation.set(params.conversationId, jobId);
    const resume = Boolean(existingBinding);
    const sessionId = existingBinding?.session_id;
    const parentJobId = existingBinding?.latest_job_id || existingBinding?.last_job_id;
    const sessionUsageBaseline = resume && existingBinding?.last_session_usage &&
      existingBinding.session_id === sessionId && existingBinding.last_session_usage_job_id ===
        (existingBinding.last_session_turn_job_id ?? existingBinding.latest_job_id ?? existingBinding.last_job_id)
      ? existingBinding.last_session_usage : undefined;
    const usageBaselines: UsageBaselines = {
      sessionUsageBaseline,
      lastRecordedSessionUsage: existingBinding?.last_session_usage,
      lastRecordedUsageJobId: existingBinding?.last_session_usage_job_id,
      usageUnavailableReason: resume && !sessionUsageBaseline
        ? existingBinding?.last_session_usage || existingBinding?.last_session_turn_job_id
          ? "previous_turn_missing_usage" : "no_usage_baseline"
        : undefined,
    };
    const verifyCommands = (params.verifyCommands?.length ? params.verifyCommands
      : !resume ? params.contextPacket?.verify_commands : undefined)?.filter((cmd) => cmd.trim().length > 0);
    const defaultCapability = driver.name === "codex" || !driver.capabilities;
    const supportsModel = driver.capabilities?.model ?? defaultCapability;
    const supportsEffort = driver.capabilities?.reasoningEffort ?? defaultCapability;
    const now = new Date().toISOString();
    const timeoutSec = params.timeoutSeconds ?? this.config.defaultTimeoutSeconds;
    const idleTimeoutSec = params.idleTimeoutSeconds ?? this.config.defaultIdleTimeoutSeconds;
    const meta: JobMeta = {
      job_id: jobId,
      worker: driver.name,
      kind: params.kind,
      ...(params.kind === "review" ? { structured_review: params.reviewInput?.structured !== false } : {}),
      cwd: params.cwd,
      workspace_root: workspace,
      status: "running",
      permission_mode: params.permissionMode,
      reasoning_effort: supportsEffort ? params.reasoningEffort : undefined,
      allowed_paths: params.allowedPaths ? [...params.allowedPaths] : undefined,
      binding_origin: params.bindingOrigin,
      owner_pid: process.pid,
      owner_identity: readProcessIdentity(process.pid),
      last_activity_at: now,
      current_activity: "preparing workspace snapshot",
      phase: "preparing",
      timeout_seconds: timeoutSec,
      idle_timeout_seconds: idleTimeoutSec,
      model: !supportsModel ? undefined : driver.name === "codex" ? resolveEffectiveCodexModel(params.model, params.extraArgs) : params.model,
      conversation_id: params.conversationId,
      session_id: sessionId,
      parent_job_id: parentJobId,
      turn_number: turnNumber,
      resumed_session: resume,
      read_only: params.readOnly,
      created_at: now,
      updated_at: now,
    };

    try {
      this.store.createRun(meta, params.prompt);
    } catch (err) {
      this.activeByCwd.delete(workspace);
      this.activeByConversation.delete(params.conversationId);
      for (const lock of locks) lock.release();
      const finishedAt = new Date().toISOString();
      meta.status = "failed";
      meta.finished_at = finishedAt;
      meta.updated_at = finishedAt;
      meta.duration_ms = Math.max(0, Date.now() - Date.parse(meta.created_at));
      meta.error = boundError(err instanceof Error ? err.message : String(err));
      this.ensureIncompleteReviewResult(meta, "Review job failed before completion.");
      const failedBrief = this.briefFromStoredMeta(meta);
      if (this.store.getMeta(jobId)) {
        try {
          this.store.writeMeta(meta);
          this.store.writeSummary(jobId, failedBrief);
        } catch {
          // Best effort rollback metadata write.
        }
      }
      this.waitBridge.writeTerminal(failedBrief);
      throw err;
    }

    const useDetachedRunner = Boolean(this.detachedRunnerEntry && this.config.detachJobs);
    if (useDetachedRunner) {
      return this.launchDetachedAndWait({
        jobId,
        meta,
        driver,
        workspace,
        locks,
        existingBinding,
        resume,
        sessionId,
        ...usageBaselines,
        verifyCommands,
        timeoutSec,
        idleTimeoutSec,
        params,
      });
    }

    const active = this.createActiveJob({
      meta,
      driver,
      locks,
      timeoutSec,
      persistBinding: params.persistBinding,
      resumedSession: resume,
      networkAccess: params.networkAccess,
      ...usageBaselines,
      verifyCommands,
      existingCreatedAt: resume ? existingBinding?.created_at : undefined,
      structuredReview: params.reviewInput?.structured !== false,
    });
    this.activeJobs.set(jobId, active);
    this.writeActiveRunning(active);

    const unsubscribe = this.subscribeProgress(active, params.onProgress);
    try {
      try {
        const prepared = await this.prepareTurnPromptAndSnapshot({
          jobId,
          meta: active.meta,
          existingBinding,
          resume,
          params,
        });
        active.before = prepared.before;
        const prompt = prepared.prompt;

        if (active.pendingTerminalStatus || this.closing) {
          active.pendingTerminalStatus ??= "cancelled";
          active.pendingTerminalError ??= "Server shutting down";
          await this.finalizeJob(active, { exitCode: null, signal: null });
          return active.completionPromise;
        }
        const runRequest = {
          jobId,
          kind: params.kind,
          resume,
          cwd: params.cwd,
          prompt,
          sessionId,
          model: params.model,
          reasoningEffort: params.reasoningEffort,
          permissionMode: params.permissionMode,
          networkAccess: params.networkAccess,
          images: params.images,
          extraArgs: params.extraArgs,
        };
        driver.validateRequest?.(runRequest);
        await this.startDriverForActive(active, runRequest);
      } catch (err) {
        active.settled = true;
        clearTimeout(active.timeoutTimer);
        clearTimeout(active.idleTimer);
        clearTimeout(active.activityTimer);
        clearTimeout(active.bridgeTimer);
        this.activeJobs.delete(jobId);
        if (this.activeByCwd.get(workspace) === jobId) {
          this.activeByCwd.delete(workspace);
        }
        if (this.activeByConversation.get(params.conversationId) === jobId) {
          this.activeByConversation.delete(params.conversationId);
        }
        const message = err instanceof Error ? err.message : String(err);
        active.meta.status = "failed";
        active.meta.finished_at = new Date().toISOString();
        active.meta.updated_at = active.meta.finished_at;
        active.meta.duration_ms = Date.now() - active.startedAtMs;
        active.meta.error = boundError(message);
        this.ensureIncompleteReviewResult(active.meta, "Review job failed before completion.");
        const failedBrief = this.briefFromStoredMeta(active.meta);
        try {
          this.store.writeMeta(active.meta);
          this.store.writeSummary(jobId, failedBrief);
        } catch {
          // Best effort rollback metadata write.
        }
        this.waitBridge.writeTerminal(failedBrief);
        for (const lock of locks) lock.release();
        active.resolveCompletion(failedBrief);
        throw err;
      }

      const waitSeconds = this.clampWaitSeconds(
        params.waitSeconds ?? this.config.defaultWaitSeconds,
      );
      return await this.waitForCompletionOrDefer(active, waitSeconds);
    } finally { unsubscribe(); }
  }

  private async prepareTurnPromptAndSnapshot(args: {
    jobId: string;
    meta: JobMeta;
    existingBinding?: SessionBinding;
    resume: boolean;
    params: {
      kind: JobKind;
      cwd: string;
      prompt: string;
      contextPacket?: ContextPacket;
      acceptanceCriteria?: string[];
      verifyCommands?: string[];
      onFailure?: OnFailurePolicy;
      reviewInput?: ReviewInput;
      allowedPaths?: string[];
      permissionMode: PermissionMode;
      networkAccess?: boolean;
    };
  }): Promise<{ before: WorkspaceSnapshot; prompt: string }> {
    const { jobId, meta, existingBinding, resume, params } = args;
    const before = await collectWorkspaceSnapshot(params.cwd);
    meta.turn_baseline_ref = before.baseline;
    let prompt = params.prompt;
    if (params.reviewInput) {
      meta.review_scope = await resolveReviewScope(params.cwd, params.reviewInput.baseRef);
      prompt = buildReviewPrompt(params.reviewInput.mode ?? "adversarial", params.reviewInput.scopeHint,
        params.reviewInput.focus, meta.review_scope, params.reviewInput.structured !== false);
    }
    if (params.kind === "send") {
      const turnContract = formatTurnContract({
        acceptance_criteria: params.acceptanceCriteria,
        verify_commands: params.verifyCommands,
        on_failure: params.onFailure,
      });
      if (turnContract) prompt = `${turnContract}\n\n${prompt}`;
    }
    if (!resume && params.contextPacket) prompt = `${formatContextPacket(params.contextPacket)}\n\n${prompt}`;
    if (params.kind === "send" && this.config.executorCharter) {
      const sandboxChanged = Boolean(
        resume && existingBinding && (
          (existingBinding.last_permission_mode !== undefined && existingBinding.last_permission_mode !== params.permissionMode) ||
          (params.permissionMode === "workspace-write" && existingBinding.last_network_access !== params.networkAccess)
        ),
      );
      if (!resume || sandboxChanged) {
        const sandboxNote = buildSandboxBoundaryNote(params.permissionMode, params.networkAccess, params.cwd, sandboxChanged);
        if (sandboxNote) prompt = `${sandboxNote}\n\n${prompt}`;
      }
      if (!resume) {
        prompt = `${this.config.executorCharter}\n\n${prompt}`;
      }
    }
    if (params.kind === "send" && params.allowedPaths !== undefined) {
      const scopeRule = params.allowedPaths.length
        ? `Only modify files within allowed_paths: ${params.allowedPaths.join(", ")}. Do not manually edit files outside this scope`
        : "No manual file edits are allowed in this turn (allowed_paths is empty). Do not manually edit any files";
      prompt = `[Scope guardrail: ${scopeRule}, including gitignored local docs/configs, unless explicitly instructed. Gitignored build/test/cache outputs (e.g. dist/, build/, __pycache__/) generated by running commands do not violate allowed_paths; run build/verify commands directly on the real workspace — never wrap them in read-only bwrap overlays or temp copies.]\n\n${prompt}`;
    }
    this.store.writeMeta(meta);
    fs.writeFileSync(this.store.artifactPath(jobId, "prompt.md"), prompt, "utf8");
    if (resume && existingBinding && !before.error) {
      const currentFp = fingerprintSnapshot(before);
      const from = existingBinding.last_git_head;
      const to = currentFp?.head;
      const committedFiles = from && to && from !== to && currentFp.files.length === 0
        ? await collectCommittedDiffFiles(params.cwd, from, to, 20)
        : [];
      const note = buildDriftSyncNote(existingBinding, params.cwd, currentFp, committedFiles);
      if (note) {
        prompt = note + prompt;
        fs.writeFileSync(this.store.artifactPath(jobId, "prompt.md"), prompt, "utf8");
      }
    }
    return { before, prompt };
  }

  private recordResumedLaunch(
    active: ActiveJob,
    sessionId: string | undefined,
  ): void {
    const { conversation_id, job_id } = active.meta;
    if (!active.resumedSession || !conversation_id || !sessionId) return;
    this.bindingStore.update(conversation_id, (binding) => binding.session_id === sessionId
      ? {
          ...binding,
          last_session_turn_job_id: job_id,
          ...(active.persistBinding ? {
            turn_count: binding.turn_count + 1,
            latest_job_id: job_id,
          } : {}),
        }
      : binding);
  }

  private createActiveJob(args: UsageBaselines & {
    meta: JobMeta;
    driver: WorkerDriver;
    locks: FileLock[];
    timeoutSec: number;
    persistBinding: boolean;
    resumedSession: boolean;
    networkAccess?: boolean;
    verifyCommands?: string[];
    existingCreatedAt?: string;
    structuredReview: boolean;
    before?: WorkspaceSnapshot;
  }): ActiveJob {
    const parser = new JsonlStreamParser();
    let resolveCompletion!: (brief: JobBrief) => void;
    const completionPromise = new Promise<JobBrief>((resolve) => {
      resolveCompletion = resolve;
    });
    const jobId = args.meta.job_id;
    const now = Date.now();
    const deadlineAt = args.timeoutSec > 0 ? now + args.timeoutSec * 1000 : undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    if (args.timeoutSec > 0) {
      timeoutTimer = setTimeout(() => {
        const job = this.activeJobs.get(jobId);
        if (!job || job.settled || job.pendingTerminalStatus) return;
        job.pendingTerminalStatus = "timed_out";
        job.pendingTerminalError = `Timed out after ${args.timeoutSec}s`;
        this.captureActiveGroupMembers(job);
        this.scheduleGroupCleanup(job, 3200);
        job.handle.cancel(undefined, { knownMembers: job.knownGroupMembers ?? [] });
      }, args.timeoutSec * 1000);
      timeoutTimer.unref();
    }
    return {
      meta: args.meta,
      driver: args.driver,
      parser,
      handle: { pid: undefined, cancel: () => {} },
      startedAtMs: Number.isFinite(Date.parse(args.meta.created_at)) ? Date.parse(args.meta.created_at) : Date.now(),
      completionPromise,
      resolveCompletion,
      timeoutTimer,
      deadlineAt,
      anonCommandSeq: 0,
      activeCommands: new Map(),
      verifyCommands: args.verifyCommands,
      verifyOutcomes: new Map(),
      commandRepeatCount: 0,
      filesTouchedCount: 0,
      lastActivityPersistMs: now,
      lastBridgeWriteMs: now,
      lastBridgeFilesCount: 0,
      before: args.before,
      locks: args.locks,
      launched: false,
      settled: false,
      persistBinding: args.persistBinding,
      resumedSession: args.resumedSession,
      networkAccess: args.networkAccess,
      sessionUsageBaseline: args.sessionUsageBaseline,
      lastRecordedSessionUsage: args.lastRecordedSessionUsage,
      lastRecordedUsageJobId: args.lastRecordedUsageJobId,
      usageUnavailableReason: args.usageUnavailableReason,
      existingCreatedAt: args.existingCreatedAt,
      structuredReview: args.structuredReview,
      progressListeners: new Set(),
      lastProgressAt: -Infinity,
      stderrBuffer: "",
    };
  }

  private async startDriverForActive(active: ActiveJob, runRequest: {
    jobId: string;
    kind: JobKind;
    resume: boolean;
    cwd: string;
    prompt: string;
    sessionId?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    permissionMode: PermissionMode;
    networkAccess?: boolean;
    images?: string[];
    extraArgs: string[];
  }): Promise<void> {
    const jobId = active.meta.job_id;
    let spawned = false;
    let startFinished = false;
    let earlyExit: DriverExitResult | undefined;
    let pendingSessionCapture = false;
    const markTruncated = () => {
      if (active.meta.logs_truncated) return;
      active.meta.logs_truncated = true;
      active.meta.updated_at = new Date().toISOString();
      this.store.writeMeta(active.meta);
    };
    const handle = active.driver.start(
      runRequest,
      {
        onActivity: () => {
          this.resetIdleTimer(active);
          this.recordActivity(active);
        },
        onSpawned: (pid) => {
          spawned = true;
          this.resetIdleTimer(active);
          active.meta.pid = pid;
          active.meta.pid_identity = readProcessIdentity(pid);
          active.meta.pgid = pid;
          for (const lock of active.locks) {
            try { lock.setWorkerPid(pid); }
            catch (err) { console.error("[commandcodex] worker ownership persistence failed:", err); }
          }
          this.recordActivity(active, { kind: "turn_started", timestamp: new Date().toISOString() });
          active.meta.updated_at = new Date().toISOString();
          try {
            this.store.writeMeta(active.meta);
          } catch (err) {
            console.error(
              `[commandcodex] writeMeta error for ${jobId}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        },
        onLineTruncated: () => {
          try {
            markTruncated();
            this.store.appendEventLine(jobId, JSON.stringify({ type: "warning", message: "...(oversized JSONL line truncated)" }));
          } catch (err) { console.error("[commandcodex] line truncation persistence failed:", err); }
        },
        onStdoutLine: (line, truncated) => {
          this.resetIdleTimer(active);
          this.recordActivity(active);
          try {
            if (truncated || this.store.appendEventLine(jobId, line).truncated) markTruncated();
          } catch (err) {
            console.error(
              `[commandcodex] appendEventLine error for ${jobId}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
          try {
            const events = truncated ? [active.parser.parseTruncatedLine(line.endsWith(LINE_TRUNCATED_SUFFIX)
              ? line.slice(0, -LINE_TRUNCATED_SUFFIX.length) : line)] : active.parser.push(`${line}\n`);
            let metaChanged = false;
            let sessionCaptured = false;
            for (const ev of events) {
              this.recordActivity(active, ev);
              if (ev.sessionId && active.meta.session_id !== ev.sessionId) {
                if (active.resumedSession && active.meta.session_id) {
                  active.sessionUsageBaseline = undefined;
                  active.lastRecordedSessionUsage = undefined;
                  active.lastRecordedUsageJobId = undefined;
                  active.usageUnavailableReason = "session_changed";
                }
                active.meta.session_id = ev.sessionId;
                metaChanged = true;
                sessionCaptured = true;
              }
              if (ev.usage) {
                this.recordUsage(active, ev.usage);
                metaChanged = true;
              }
            }
            const warnings = parserWarnings(active.parser.getSnapshot());
            if (warnings.some((warning) => !active.meta.warnings?.includes(warning))) {
              active.meta.warnings = mergeWarnings(active.meta.warnings, warnings);
              metaChanged = true;
            }
            if (metaChanged) {
              active.meta.updated_at = new Date().toISOString();
              this.store.writeMeta(active.meta);
            }
            if (sessionCaptured) {
              if (active.launched) this.persistBindingRecord(active);
              else pendingSessionCapture = true;
            }
          } catch (err) {
            console.error(
              `[commandcodex] stdout parse/meta error for ${jobId}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        },
        onStderrChunk: (chunk) => {
          this.resetIdleTimer(active);
          this.recordActivity(active);
          this.recordStderr(active, chunk);
          try {
            const appendResult = this.store.appendStderr(jobId, chunk);
            if (appendResult.truncated) markTruncated();
          } catch (err) {
            console.error(
              `[commandcodex] appendStderr error for ${jobId}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        },
        onExit: (result) => {
          if (startFinished) void this.finalizeJob(active, result);
          else earlyExit = result;
        },
      },
    );
    active.handle = handle;
    if (!spawned) this.resetIdleTimer(active);
    if (spawned && !handle.pid && !earlyExit) await nextTurn();
    active.launched = Boolean(handle.pid || !earlyExit?.error);
    startFinished = true;
    if (active.launched) {
      if (spawned) this.writeActiveRunning(active);
      try {
        this.recordResumedLaunch(active, runRequest.sessionId);
        if (active.meta.kind === "review") this.updateLatestJob(active);
        if (pendingSessionCapture) this.persistBindingRecord(active);
      } catch (err) { console.error("[commandcodex] launch binding persistence failed:", err); }
    }
    if (earlyExit) void this.finalizeJob(active, earlyExit);
  }

  private async launchDetachedAndWait(args: UsageBaselines & {
    jobId: string;
    meta: JobMeta;
    driver: WorkerDriver;
    workspace: string;
    locks: FileLock[];
    existingBinding?: SessionBinding;
    resume: boolean;
    sessionId?: string;
    verifyCommands?: string[];
    timeoutSec: number;
    idleTimeoutSec: number;
    params: {
      kind: JobKind;
      cwd: string;
      conversationId: string;
      prompt: string;
      contextPacket?: ContextPacket;
      acceptanceCriteria?: string[];
      verifyCommands?: string[];
      onFailure?: OnFailurePolicy;
      reviewInput?: ReviewInput;
      reasoningEffort?: ReasoningEffort;
      allowedPaths?: string[];
      images?: string[];
      onProgress?: ProgressListener;
      model?: string;
      permissionMode: PermissionMode;
      networkAccess?: boolean;
      extraArgs: string[];
      waitSeconds?: number;
      persistBinding: boolean;
    };
  }): Promise<JobBrief> {
    const { jobId, meta, driver, workspace, locks, existingBinding, resume, sessionId, timeoutSec, idleTimeoutSec, params } = args;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const prep = { cancelled: false, done, resolveDone };
    this.preparingDetachedJobs.set(jobId, prep);

    const finishPreparation = (status: "cancelled" | "failed", error: string): JobBrief => {
      meta.status = status;
      meta.finished_at = new Date().toISOString();
      meta.updated_at = meta.finished_at;
      meta.duration_ms = Math.max(0, Date.now() - Date.parse(meta.created_at));
      meta.error = boundError(error);
      this.ensureIncompleteReviewResult(meta, `Review job ${status} before completion.`);
      const brief = this.briefFromStoredMeta(meta);
      this.store.writeSummary(jobId, brief);
      this.store.writeMeta(meta);
      this.waitBridge.writeTerminal(brief);
      return brief;
    };
    let spawnedRunnerPid: number | undefined;
    let handedOff = false;
    try {
      this.waitBridge.writeRunning(meta, { timeout_seconds: timeoutSec });
      const prepared = await this.prepareTurnPromptAndSnapshot({
        jobId,
        meta,
        existingBinding,
        resume,
        params,
      });
      if (prep.cancelled || this.closing) {
        return finishPreparation("cancelled", prep.cancelled ? "Cancelled by supervisor" : "Server shutting down");
      }
      driver.validateRequest?.({
        jobId,
        kind: params.kind,
        resume,
        cwd: params.cwd,
        prompt: prepared.prompt,
        sessionId,
        model: params.model,
        reasoningEffort: params.reasoningEffort,
        permissionMode: params.permissionMode,
        networkAccess: params.networkAccess,
        images: params.images,
        extraArgs: params.extraArgs,
      });
      const codexBin = this.config.codexBin;
      const runnerEnv: NodeJS.ProcessEnv = {
        ...process.env,
        COMMANDCODEX_RUNS_DIR: path.resolve(this.config.runsDir),
        COMMANDCODEX_BINDINGS_FILE: path.resolve(this.config.bindingsFile),
        COMMANDCODEX_WAIT_DIR: path.resolve(this.config.waitDir ?? defaultWaitDir()),
        COMMANDCODEX_CODEX_BIN: codexBin.includes(path.sep) ? path.resolve(codexBin) : codexBin,
        COMMANDCODEX_MAX_LOG_BYTES: String(this.config.maxLogBytes),
        COMMANDCODEX_MAX_BRIEF_CHARS: String(this.config.maxBriefChars ?? DEFAULT_MAX_BRIEF_CHARS),
        COMMANDCODEX_DEFAULT_WORKER: this.config.defaultWorker,
        ...(this.config.workersFile ? { COMMANDCODEX_WORKERS_FILE: path.resolve(this.config.workersFile) } : {}),
        ...(this.config.workersJson !== undefined ? { COMMANDCODEX_WORKERS_JSON: this.config.workersJson } : {}),
      };

      const stderrFd = fs.openSync(this.store.artifactPath(jobId, "stderr.log"), "a", 0o600);
      let runner;
      try {
        runner = spawn(process.execPath, [this.detachedRunnerEntry!, "_runner", jobId], {
          cwd: params.cwd,
          env: runnerEnv,
          detached: true,
          stdio: ["pipe", "ignore", stderrFd],
        });
      } finally {
        fs.closeSync(stderrFd);
      }
      runner.on("error", () => {});
      if (!runner.pid || !runner.stdin) {
        throw new Error("Failed to spawn detached job runner");
      }
      spawnedRunnerPid = runner.pid;
      runner.stdin.on("error", () => {});

      for (const lock of locks) lock.transferTo(runner.pid);
      const runnerIdentity = readProcessIdentity(runner.pid);
      if (darwinStrictIdentityNotice(runnerIdentity)) {
        meta.warnings = [...new Set([...(meta.warnings ?? []), "darwin_strict_identity_probe_unavailable"])];
      }
      meta.owner_pid = runner.pid;
      meta.owner_identity = runnerIdentity;
      meta.runner_pid = runner.pid;
      meta.runner_identity = runnerIdentity;
      meta.updated_at = new Date().toISOString();
      this.store.writeMeta(meta);
      this.waitBridge.writeDetachedRunning(meta, runner.pid, { timeout_seconds: timeoutSec });

      const spec: DetachedRunnerSpec = {
        jobId,
        kind: params.kind,
        resume,
        cwd: params.cwd,
        workspaceRoot: workspace,
        conversationId: params.conversationId,
        sessionId,
        worker: driver.name,
        model: params.model,
        reasoningEffort: params.reasoningEffort,
        permissionMode: params.permissionMode,
        networkAccess: params.networkAccess,
        images: params.images,
        extraArgs: params.extraArgs,
        timeoutSeconds: timeoutSec,
        idleTimeoutSeconds: idleTimeoutSec,
        persistBinding: params.persistBinding,
        structuredReview: params.reviewInput?.structured !== false,
        existingCreatedAt: resume ? existingBinding?.created_at : undefined,
        sessionUsageBaseline: args.sessionUsageBaseline,
        lastRecordedSessionUsage: args.lastRecordedSessionUsage,
        lastRecordedUsageJobId: args.lastRecordedUsageJobId,
        usageUnavailableReason: args.usageUnavailableReason,
        verifyCommands: args.verifyCommands,
        before: prepared.before,
        locks: locks.map((lock) => ({ file: path.resolve(lock.file), token: lock.token })),
      };
      if (!resume && params.kind === "review" && meta.conversation_id) {
        this.bindingStore.update(meta.conversation_id, (binding) => ({
          ...binding, latest_job_id: jobId, updated_at: meta.updated_at,
        }));
      }
      runner.stdin.end(JSON.stringify(spec));
      runner.unref();
      this.orphanJobs.set(jobId, meta);
      handedOff = true;
    } catch (err) {
      if (spawnedRunnerPid) forceKillProcessGroup(spawnedRunnerPid);
      if (meta.status !== "running") throw err;
      if (prep.cancelled || this.closing) {
        return finishPreparation("cancelled", prep.cancelled ? "Cancelled by supervisor" : "Server shutting down");
      }
      finishPreparation("failed", err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      if (!handedOff) {
        this.forgetOrphan(meta);
        for (const lock of locks) {
          try { lock.release(); } catch (err) { console.error("[commandcodex] lock cleanup failed:", err); }
        }
      }
      this.preparingDetachedJobs.delete(jobId);
      prep.resolveDone();
    }

    return this.waitForExternalJob(jobId, params.waitSeconds, params.onProgress);
  }

  /** Execute a previously prepared job inside a detached per-job runner process. */
  async runDetachedJob(spec: DetachedRunnerSpec): Promise<void> {
    const adoptedLocks: FileLock[] = [];
    let meta: JobMeta | undefined;
    try {
      meta = this.store.getMeta(spec.jobId);
      if (!meta) throw new Error(`Detached job "${spec.jobId}" metadata not found`);
      const prompt = fs.readFileSync(this.store.artifactPath(spec.jobId, "prompt.md"), "utf8");
      const driver = this.registry.get(spec.worker);
      for (const { file, token } of spec.locks) {
        adoptedLocks.push(adoptFileLock(file, token));
      }

      const identity = readProcessIdentity(process.pid);
      meta.owner_pid = process.pid;
      meta.owner_identity = identity;
      meta.runner_pid = process.pid;
      meta.runner_identity = identity;
      meta.updated_at = new Date().toISOString();
      this.store.writeMeta(meta);

      const active = this.createActiveJob({
        meta,
        driver,
        locks: adoptedLocks,
        timeoutSec: spec.timeoutSeconds,
        persistBinding: spec.persistBinding,
        resumedSession: spec.resume,
        networkAccess: spec.networkAccess,
        sessionUsageBaseline: spec.sessionUsageBaseline,
        lastRecordedSessionUsage: spec.lastRecordedSessionUsage,
        lastRecordedUsageJobId: spec.lastRecordedUsageJobId,
        usageUnavailableReason: spec.usageUnavailableReason,
        verifyCommands: spec.verifyCommands,
        existingCreatedAt: spec.existingCreatedAt,
        structuredReview: spec.structuredReview,
        before: spec.before,
      });
      this.activeJobs.set(spec.jobId, active);
      this.activeByCwd.set(spec.workspaceRoot, spec.jobId);
      this.activeByConversation.set(spec.conversationId, spec.jobId);
      this.writeActiveRunning(active);

      const onCancelSignal = () => {
        if (active.settled) return;
        active.pendingTerminalStatus = "cancelled";
        active.pendingTerminalError = "Cancelled by supervisor";
        this.captureActiveGroupMembers(active);
        this.scheduleGroupCleanup(active, 1700);
        active.handle.cancel(1500);
      };
      process.on("SIGTERM", onCancelSignal);
      process.on("SIGINT", onCancelSignal);
      try {
        if (active.pendingTerminalStatus) {
          await this.finalizeJob(active, { exitCode: null, signal: null });
        } else {
          try {
            await this.startDriverForActive(active, {
              jobId: spec.jobId,
              kind: spec.kind,
              resume: spec.resume,
              cwd: spec.cwd,
              prompt,
              sessionId: spec.sessionId,
              model: spec.model,
              reasoningEffort: spec.reasoningEffort,
              permissionMode: spec.permissionMode,
              networkAccess: spec.networkAccess,
              images: spec.images,
              extraArgs: spec.extraArgs,
            });
          } catch (err) {
            await this.finalizeJob(active, {
              exitCode: null,
              signal: null,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        await active.completionPromise;
      } finally {
        process.off("SIGTERM", onCancelSignal);
        process.off("SIGINT", onCancelSignal);
        for (const [id, entry] of this.pendingGroupCleanup.entries()) {
          clearTimeout(entry.timer);
          this.pendingGroupCleanup.delete(id);
        }
        this.waitBridge.close();
      }
    } catch (err) {
      if (!this.activeJobs.has(spec.jobId)) {
        const stack = err instanceof Error ? err.stack ?? err.message : String(err);
        try { fs.writeSync(2, `${stack}\n`); } catch {}
        const currentMeta = meta ?? this.store.getMeta(spec.jobId);
        if (currentMeta && currentMeta.status === "running") {
          const message = err instanceof Error ? err.message : String(err);
          currentMeta.status = "failed";
          currentMeta.finished_at = new Date().toISOString();
          currentMeta.updated_at = currentMeta.finished_at;
          currentMeta.duration_ms = Math.max(0, Date.now() - Date.parse(currentMeta.created_at));
          currentMeta.error = boundError(message);
          this.ensureIncompleteReviewResult(currentMeta, "Review job failed before completion.");
          const brief = this.briefFromStoredMeta(currentMeta, true);
          try { this.store.writeSummary(spec.jobId, brief); } catch {}
          try { this.store.writeMeta(currentMeta); } catch {}
          this.waitBridge.writeTerminal(brief);
        }
        for (const lock of adoptedLocks) {
          try { lock.release(); } catch {}
        }
        for (const { file, token } of spec.locks) {
          if (adoptedLocks.some((l) => l.file === file)) continue;
          try { adoptFileLock(file, token).release(); } catch {}
        }
        this.waitBridge.close();
        process.exitCode = 1;
        return;
      }
      throw err;
    }
  }

  private async waitForExternalJob(
    jobId: string,
    waitSeconds?: number,
    onProgress?: ProgressListener,
  ): Promise<JobBrief> {
    this.reconcileOrphans();
    const isPending = () => this.orphanJobs.has(jobId) || this.preparingDetachedJobs.has(jobId);
    const boundedWait = this.clampWaitSeconds(waitSeconds ?? this.config.defaultWaitSeconds);
    if (boundedWait <= 0 || !isPending()) {
      const meta = this.store.getMeta(jobId);
      if (!meta) throw new Error(`Job "${jobId}" not found.`);
      return this.briefForMeta(meta);
    }

    const deadline = Date.now() + boundedWait * 1000;
    let lastProgress = -Infinity;
    let watcher: fs.FSWatcher | undefined;
    let wake: (() => void) | undefined;
    try {
      try {
        watcher = fs.watch(this.store.runDir(jobId), () => { wake?.(); });
        watcher.on("error", () => {});
      } catch { /* Fallback to bounded polling if watch unavailable. */ }

      while (Date.now() < deadline && isPending()) {
        if (onProgress && Date.now() - lastProgress >= 1500) {
          const current = this.store.getMeta(jobId);
          if (current) this.deliverProgress(onProgress, this.briefForMeta(current));
          lastProgress = Date.now();
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { wake = undefined; resolve(); }, Math.min(50, remaining));
          timer.unref();
          wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
        });
        this.reconcileOrphans();
      }
    } finally {
      watcher?.close();
    }
    const finalMeta = this.store.getMeta(jobId);
    if (!finalMeta) throw new Error(`Job "${jobId}" not found.`);
    return this.briefForMeta(finalMeta);
  }

  private async waitForCompletionOrDefer(
    active: ActiveJob,
    waitSeconds: number,
  ): Promise<JobBrief> {
    if (waitSeconds <= 0) {
      return this.buildRunningBrief(active);
    }

    const sentinel = Symbol("timeout");
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        active.completionPromise,
        new Promise<typeof sentinel>((resolve) => {
          timer = setTimeout(() => resolve(sentinel), waitSeconds * 1000);
          timer.unref();
        }),
      ]);
      return result === sentinel ? this.buildRunningBrief(active) : result;
    } finally {
      clearTimeout(timer);
    }
  }

  private async finalizeJob(
    active: ActiveJob,
    exitResult: DriverExitResult,
  ): Promise<void> {
    if (active.settled) return;
    this.recordStderr(active, "\n");
    active.settled = true;
    clearTimeout(active.timeoutTimer);
    clearTimeout(active.idleTimer);
    clearTimeout(active.activityTimer);
    clearTimeout(active.bridgeTimer);

    let brief: JobBrief | undefined;
    let latestJobUpdated = false;
    let bridgeTerminalWritten = false;
    const durationMs = Date.now() - active.startedAtMs;
    let status: JobStatus = active.pendingTerminalStatus ?? active.meta.status;
    active.meta.error = active.pendingTerminalError ?? active.meta.error;
    let retainLocks = false;

    try {
      const pgid = active.meta.pgid ?? active.meta.pid;
      const groupOrMembersAlive = () =>
        (Boolean(pgid) && isProcessGroupAlive(pgid, active.meta.pid_identity)) ||
        this.hasLiveKnownMembers(active.knownGroupMembers);
      if ((status === "cancelled" || status === "timed_out") && groupOrMembersAlive()) {
        if (pgid && isProcessGroupAlive(pgid, active.meta.pid_identity) && !active.knownGroupMembers?.length) {
          this.captureActiveGroupMembers(active);
        }
        const canForceKillGroup = Boolean(pgid) && isProcessGroupAlive(pgid, active.meta.pid_identity, {
          strictIdentity: true,
          knownMembers: active.knownGroupMembers,
        });
        let signaled = false;
        if (canForceKillGroup) {
          if (active.handle.forceKill) {
            signaled = active.handle.forceKill({ knownMembers: active.knownGroupMembers ?? [] }) !== false;
          } else {
            signaled = forceKillProcessGroup(pgid, {
              expectedIdentity: active.meta.pid_identity,
              strictIdentity: true,
              knownMembers: active.knownGroupMembers,
            });
          }
        }
        for (const member of active.knownGroupMembers ?? []) {
          if (isProcessAlive(member.pid, member.identity, { strictIdentity: true })) {
            try {
              process.kill(member.pid, "SIGKILL");
              signaled = true;
            } catch { /* Member exited concurrently. */ }
          }
        }
        if (signaled) {
          const deadline = Date.now() + 1500;
          while (Date.now() < deadline && groupOrMembersAlive()) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
        if (groupOrMembersAlive()) {
          retainLocks = true;
          const lockNotice = "Worker process group still has live descendants after cancellation; workspace lock retained.";
          active.meta.error = [active.meta.error, lockNotice].filter(Boolean).join("; ");
        }
      }
      active.parser.flush();
      const snap = active.parser.getSnapshot();

      if (snap.sessionId && !active.meta.session_id) {
        active.meta.session_id = snap.sessionId;
      }
      if (snap.usage) {
        this.recordUsage(active, snap.usage);
      }

      const finishedAt = new Date().toISOString();
      if (status === "running") {
        if (exitResult.error || exitResult.exitCode !== 0 || snap.turnFailed) status = "failed";
        else if (active.driver.capabilities?.requireTurnCompleted && !snap.turnCompleted) {
          status = "failed";
          active.meta.error = "Worker exited 0 without completing a turn";
        } else status = "completed";
      }

      active.meta.status = status;
      if (status === "completed") active.meta.phase = undefined;
      active.meta.finished_at = finishedAt;
      active.meta.updated_at = finishedAt;
      active.meta.duration_ms = durationMs;
      active.meta.exit_code = exitResult.exitCode;
      active.meta.signal = exitResult.signal;
      active.meta.error ??= exitResult.error;
      const reconnectError = active.lastReconnectError ?? snap.lastReconnectError;
      const errors = snap.errors.length ? snap.errors
        : (status === "failed" || status === "timed_out") && reconnectError ? [reconnectError] : undefined;
      if (status === "completed" && !errors?.length) active.meta.last_error = undefined;
      if (status === "failed" && !active.meta.error) {
        active.meta.error = errors?.at(-1) ?? safeSliceTail(this.readStderrTail(active.meta.job_id, 3)?.join("\n") ?? "", 400);
      }
      active.meta.error = boundError(active.meta.error || undefined);

      const fullMessage = snap.lastAgentMessage || snap.rawTailLines.filter((line) => {
        try {
          const parsed: unknown = JSON.parse(line);
          return parsed === null || typeof parsed !== "object";
        } catch { return true; }
      }).join("\n");

      const artifactErrors: string[] = [];
      if (active.meta.kind === "review" && active.structuredReview) {
        active.meta.review_result = parseReviewResult(fullMessage);
        if (status !== "completed") active.meta.review_result = { ...active.meta.review_result,
          verdict: "INCOMPLETE", parse_error: active.meta.review_result.parse_error ?? `Worker turn ${status}` };
      }
      if (snap.reasoningTruncated) active.meta.reasoning_truncated = true;
      if (snap.reasoningBlocks.length) {
        try {
          const notice = snap.reasoningTruncated ? "...(earlier reasoning blocks omitted due to 500-block / 2 MiB retention cap)\n\n" : "";
          this.store.writeReasoning(active.meta.job_id, notice + snap.reasoningBlocks.join("\n\n---\n\n"));
          active.meta.has_reasoning = true;
        } catch (err) { artifactErrors.push(`writeReasoning failed: ${err instanceof Error ? err.message : String(err)}`); }
      }
      let lastMessageSaved = false;
      if (fullMessage) {
        try {
          this.store.writeLastMessage(active.meta.job_id, fullMessage);
          lastMessageSaved = true;
        } catch (err) {
          artifactErrors.push(
            `writeLastMessage failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      let gitEvidence;
      let outsideRepo: string[] = [];
      try {
        const after = await collectWorkspaceSnapshot(active.meta.cwd);
        gitEvidence = await collectGitEvidence(active.meta.cwd);
        gitEvidence.repo_dirty_count = gitEvidence.changed_files?.length ?? 0;
        const turnChangeErrors: string[] = [];
        gitEvidence.turn_changed_files = active.before ? await collectTurnChangedFiles(active.before, after, turnChangeErrors) : undefined;
        gitEvidence.turn_baseline_ref = active.meta.turn_baseline_ref;
        const touched = after.root
          ? await collectTouchedIgnoredFiles(after.root, active.meta.cwd, snap.filesTouched)
          : { ignored: [], outsideRepo: [] };
        outsideRepo = touched.outsideRepo;
        if (touched.ignored.length) gitEvidence.edited_ignored_files = touched.ignored;
        if (touched.error) gitEvidence.error = [gitEvidence.error, touched.error].filter(Boolean).join("; ");
        const removed = active.before && gitEvidence.turn_changed_files
          ? await collectRemovedUntrackedFiles(active.before, after, gitEvidence.turn_changed_files) : [];
        if (removed.length) gitEvidence.removed_untracked_files = removed;
        const removedSet = new Set(removed);
        if (gitEvidence.turn_changed_files || touched.ignored.length || outsideRepo.length) {
          const repoRoot = active.before?.root ?? active.meta.cwd;
          gitEvidence.unexpected_changed_files = findUnexpectedChangedFiles([
            ...(gitEvidence.turn_changed_files ?? []),
            ...touched.ignored, ...outsideRepo,
          ].filter((file) => !removedSet.has(file)), active.meta.allowed_paths,
          path.relative(repoRoot, active.meta.cwd).replaceAll(path.sep, "/"), repoRoot);
        }
        if (gitEvidence.turn_changed_files) {
          const excluded = new Set([...touched.ignored, ...outsideRepo]);
          const patchFiles = gitEvidence.turn_changed_files.filter((file) => !excluded.has(file));
          if (patchFiles.length) {
            try {
              gitEvidence.turn_diff_stat = await collectTurnDiffStat(active.meta.cwd, active.meta.turn_baseline_ref,
                patchFiles, active.before?.untracked);
            } catch (err) { artifactErrors.push(`collectTurnDiffStat failed: ${err instanceof Error ? err.message : String(err)}`); }
            try {
              const patch = await collectTurnPatch(active.meta.cwd, active.meta.turn_baseline_ref, patchFiles,
                undefined, active.before?.untracked);
              this.store.writeTurnPatch(active.meta.job_id, patch);
              active.meta.has_turn_diff = true;
            } catch (err) { artifactErrors.push(`writeTurnPatch failed: ${err instanceof Error ? err.message : String(err)}`); }
          }
        }
        const snapshotErrors = [active.before?.error, after.error, ...turnChangeErrors].filter(Boolean);
        if (snapshotErrors.length) gitEvidence.error = [gitEvidence.error, ...snapshotErrors].filter(Boolean).join("; ");
        if (active.persistBinding && active.meta.session_id) {
          try { this.persistBindingRecord(active, after.error ? undefined : fingerprintSnapshot(after)); }
          catch (err) { artifactErrors.push(`persistBinding failed: ${err instanceof Error ? err.message : String(err)}`); }
        }
        const diffStat = gitEvidence.diff_stat ?? "";
        if (diffStat.length > MAX_BRIEF_DIFF_STAT_CHARS) {
          const notice = "...(truncated; inspect diff for full details)";
          const head = safeSliceHead(diffStat, MAX_BRIEF_DIFF_STAT_CHARS - notice.length - 1);
          const boundary = diffStat[head.length] === "\n" ? head.length : head.lastIndexOf("\n");
          const rows = safeSliceHead(head, boundary);
          gitEvidence.diff_stat = rows ? `${rows}\n${notice}` : notice;
        } else {
          gitEvidence.diff_stat = diffStat;
        }
      } catch (err) {
        gitEvidence = {
          is_git_repo: false,
          changed_files: [],
          diff_stat: "",
          error: err instanceof Error ? err.message : String(err),
        };
      }

      let resumeHint: string | undefined;
      if (
        status === "failed" &&
        active.resumedSession &&
        !snap.lastAgentMessage
      ) {
        resumeHint =
          "Resuming the bound session failed before producing a reply. " +
          "Inspect stderr with worker_inspect(job_id, section='stderr'), or pass new_session=true / call worker_session(action='reset') to start a fresh paired session.";
      }

      if (gitEvidence.unexpected_changed_files?.length) {
        const patchPath = this.store.artifactPath(active.meta.job_id, "turn.patch");
        const ignored = new Set(gitEvidence.edited_ignored_files ?? []);
        const outside = new Set(outsideRepo);
        const paths = gitEvidence.unexpected_changed_files.filter((file) => !ignored.has(file) && !outside.has(file) &&
          !path.isAbsolute(file) && file !== ".." && !file.startsWith("../")).map(shellQuote).join(" ");
        const patchHint = active.meta.has_turn_diff ? `Inspect the saved turn patch at ${patchPath}; ` : "";
        const diffHint = paths ? `compare with git diff ${active.meta.turn_baseline_ref ?? "HEAD"} -- ${paths} before choosing any rollback.` : "";
        const ignoredHint = gitEvidence.unexpected_changed_files.filter((file) => ignored.has(file));
        const outsideHint = gitEvidence.unexpected_changed_files.filter((file) => outside.has(file));
        resumeHint = [resumeHint, `Changes outside allowed_paths: ${gitEvidence.unexpected_changed_files.join(", ")}. ` +
          patchHint + diffHint,
          ignoredHint.length ? `Ignored edits (not included in the saved patch): ${ignoredHint.join(", ")}.` : undefined,
          outsideHint.length ? `Paths outside the repository (not included in the saved patch): ${outsideHint.join(", ")}.` : undefined,
        ].filter(Boolean).join("\n");
      }
      const boundedMsg = truncateHeadAtBoundary(fullMessage, this.config.maxBriefChars ?? DEFAULT_MAX_BRIEF_CHARS);
      const lastMessageFile = boundedMsg.truncated && lastMessageSaved
        ? this.store.artifactPath(active.meta.job_id, "last-message.md")
        : undefined;
      if (lastMessageFile) {
        resumeHint = [
          resumeHint,
          truncatedMessageHint(lastMessageFile, boundedMsg.content.length, fullMessage.length, messageOffset(fullMessage, boundedMsg.content)),
        ].filter(Boolean).join("\n");
      }
      if (snap.oversizedAgentMessageTruncated) {
        resumeHint = [resumeHint, "An oversized final reply JSONL line was truncated during capture."].filter(Boolean).join("\n");
      }
      let unverifiedVerify = false;
      if (active.meta.kind === "send" && status === "completed" && active.verifyCommands?.length) {
        const missingVerify: string[] = [];
        const failedVerify: string[] = [];
        for (const [index, cmd] of active.verifyCommands.entries()) {
          const outcome = active.verifyOutcomes.get(index);
          if (!outcome) {
            missingVerify.push(clipLabel(cmd, 80));
          } else if (!outcome.verifiedPass) {
            const reason = outcome.exitCode === undefined
              ? "unverified exit/chaining"
              : outcome.exitCode === 0
                ? "unverified chaining"
                : `exit ${outcome.exitCode}`;
            failedVerify.push(`${clipLabel(cmd, 80)} (${reason})`);
          }
        }
        if (missingVerify.length || failedVerify.length) {
          unverifiedVerify = true;
          const details = [
            missingVerify.length ? `missing: ${missingVerify.join(", ")}` : undefined,
            failedVerify.length ? `failed/unverified: ${failedVerify.join(", ")}` : undefined,
          ].filter(Boolean).join("; ");
          resumeHint = [
            resumeHint,
            `Verify commands not confirmed passing (${details}). Inspect failed_commands or re-run verification before accepting.`,
          ].filter(Boolean).join("\n");
        }
      }
      const warnings = mergeWarnings(active.meta.warnings, parserWarnings(snap),
        exitResult.pipeDrainTimedOut ? ["stdout_drain_timed_out"] : undefined,
        snap.oversizedAgentMessageTruncated ? ["oversized_jsonl_line_truncated"] : undefined,
        unverifiedVerify ? [VERIFY_COMMANDS_UNVERIFIED_WARNING] : undefined);
      if (warnings) active.meta.warnings = warnings;
      if (warnings?.includes(ISOLATED_BWRAP_WARNING)) {
        resumeHint = [resumeHint, ISOLATED_BWRAP_HINT].filter(Boolean).join("\n");
      }
      const takeover = active.meta.session_id
        ? active.driver.takeoverCommand(active.meta.session_id, active.meta.cwd)
        : "";

      brief = {
        job_id: active.meta.job_id,
        ...activityFields(active.meta),
        worker: active.meta.worker,
        kind: active.meta.kind,
        status: active.meta.status,
        cwd: active.meta.cwd,
        conversation_id: active.meta.conversation_id,
        session_id: active.meta.session_id,
        parent_job_id: active.meta.parent_job_id,
        turn_number: active.meta.turn_number,
        resumed_session: active.resumedSession,
        duration_ms: durationMs,
        exit_code: active.meta.exit_code,
        usage: active.meta.usage,
        turn_usage: active.meta.turn_usage,
        session_usage: active.meta.session_usage,
        ...usageDiagnostics(active.meta),
        ...(active.meta.reasoning_truncated ? { reasoning_truncated: true } : {}),
        git_evidence: gitEvidence,
        commands_run: snap.commandsRun.slice(-8).map((c) => clipLabel(c, 120)),
        last_message: boundedMsg.content || undefined,
        last_message_truncated: boundedMsg.truncated || snap.oversizedAgentMessageTruncated || undefined,
        last_message_file: lastMessageFile,
        logs_truncated: active.meta.logs_truncated || undefined,
        warnings,
        errors,
        error: active.meta.error,
        takeover_command: takeover || undefined,
        watch_command: `commandcodex watch ${active.meta.job_id}`,
        artifacts_dir: this.store.runDir(active.meta.job_id),
        hint: resumeHint,
      };

      if (artifactErrors.length) brief.error = boundError([active.meta.error, ...artifactErrors].filter(Boolean).join("; "));
      try {
        this.store.writeSummary(active.meta.job_id, brief);
      } catch (err) {
        artifactErrors.push(
          `writeSummary failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      try {
        this.updateLatestJob(active);
        latestJobUpdated = true;
      } catch (err) {
        console.error("[commandcodex] latest job persistence failed:", err);
      }
      try {
        this.store.writeMeta(active.meta);
      } catch (err) {
        artifactErrors.push(
          `writeMeta failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (artifactErrors.length > 0) {
        const joined = artifactErrors.join("; ");
        console.error(
          `[commandcodex] artifact persistence warning for ${active.meta.job_id}: ${joined}`,
        );
        brief.error = boundError([active.meta.error, joined].filter(Boolean).join("; "));
        try { this.store.writeSummary(active.meta.job_id, brief); } catch { /* Already recorded in brief.error. */ }
      }
      this.waitBridge.writeTerminal(brief);
      bridgeTerminalWritten = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[commandcodex] finalizeJob error for ${active.meta.job_id}: ${message}`,
      );
      if (active.meta.status === "running") {
        active.meta.status = active.pendingTerminalStatus ?? "failed";
      }
      active.meta.error = boundError([active.meta.error, message].filter(Boolean).join("; "));
      active.meta.duration_ms = durationMs;
      brief = this.briefFromStoredMeta(active.meta, true);
      try { this.store.writeSummary(active.meta.job_id, brief); } catch {}
    } finally {
      clearInterval(active.progressTimer);
      active.progressListeners.clear();
      if (!latestJobUpdated) {
        try { this.updateLatestJob(active); }
        catch (err) { console.error("[commandcodex] latest job persistence failed:", err); }
      }
      const terminal = brief ?? this.briefFromStoredMeta(active.meta);
      if (!bridgeTerminalWritten) {
        try { this.store.writeMeta(active.meta); } catch {}
        this.waitBridge.writeTerminal(terminal);
      }
      const pendingCleanup = this.pendingGroupCleanup.get(active.meta.job_id);
      if (pendingCleanup) {
        clearTimeout(pendingCleanup.timer);
        this.pendingGroupCleanup.delete(active.meta.job_id);
      }
      const lockPgid = active.meta.pgid ?? active.meta.pid;
      if (retainLocks && (lockPgid || active.knownGroupMembers?.length) && active.locks.length) {
        this.scheduleRetainedLockCleanup(lockPgid, active.meta.pid_identity, active.locks, active.knownGroupMembers);
      } else {
        for (const lock of active.locks) {
          try { lock.release(); } catch (err) { console.error("[commandcodex] lock cleanup failed:", err); }
        }
      }
      const workspace = this.workspaceKey(active.meta);
      if (this.activeByCwd.get(workspace) === active.meta.job_id) {
        this.activeByCwd.delete(workspace);
      }
      if (
        active.meta.conversation_id &&
        this.activeByConversation.get(active.meta.conversation_id) ===
          active.meta.job_id
      ) {
        this.activeByConversation.delete(active.meta.conversation_id);
      }
      this.activeJobs.delete(active.meta.job_id);
      active.resolveCompletion(terminal);
    }
  }

  private resolveTakeoverCommand(worker: string, sessionId: string, cwd?: string): string | undefined {
    try {
      const command = this.registry.get(worker).takeoverCommand(sessionId, cwd);
      return command || undefined;
    } catch {
      return undefined;
    }
  }

  private buildRunningBrief(active: ActiveJob): JobBrief {
    const snap = active.parser.getSnapshot();
    const sessionId = active.meta.session_id ?? snap.sessionId;
    const takeover = sessionId ? active.driver.takeoverCommand(sessionId, active.meta.cwd) : "";
    const warnings = mergeWarnings(active.meta.warnings, parserWarnings(snap));
    const awaitCommand = this.waitBridge.awaitCommand(active.meta.job_id);
    const hint = [
      awaitCommand ? RUNNING_HINT : WAIT_HINT,
      warnings?.includes(ISOLATED_BWRAP_WARNING) ? ISOLATED_BWRAP_HINT : undefined,
    ].filter(Boolean).join("\n");
    return {
      job_id: active.meta.job_id,
      ...activityFields(active.meta),
      worker: active.meta.worker,
      kind: active.meta.kind,
      status: "running",
      cwd: active.meta.cwd,
      conversation_id: active.meta.conversation_id,
      session_id: sessionId,
      parent_job_id: active.meta.parent_job_id,
      turn_number: active.meta.turn_number,
      resumed_session: active.resumedSession,
      duration_ms: Date.now() - active.startedAtMs,
      usage: active.meta.usage ?? snap.usage,
      turn_usage: active.meta.turn_usage,
      session_usage: active.meta.session_usage,
      ...usageDiagnostics(active.meta),
      ...(active.meta.reasoning_truncated || snap.reasoningTruncated ? { reasoning_truncated: true } : {}),
      logs_truncated: active.meta.logs_truncated || undefined,
      warnings,
      commands_run: snap.commandsRun.slice(-3).map((c) => clipLabel(c, 100)),
      recent_activity: [...new Set(snap.recentActivity)].slice(-3).map((a) => clipLabel(a, 120)),
      errors: snap.errors.length > 0 ? snap.errors : undefined,
      takeover_command: takeover || undefined,
      watch_command: `commandcodex watch ${active.meta.job_id}`,
      ...(awaitCommand && { await_command: awaitCommand }),
      artifacts_dir: this.store.runDir(active.meta.job_id),
      hint,
    };
  }

  private readStderrTail(jobId: string, limit: number): string[] | undefined {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.store.artifactPath(jobId, "stderr.log"), "r");
      const size = fs.fstatSync(fd).size;
      const buffer = Buffer.alloc(Math.min(size, 16_384));
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      const content = buffer.toString("utf8", 0, bytes).slice(-4000);
      const lines = content.split(/\r\n?|\n/).map((line) => line.trim()).filter(Boolean);
      return lines.length ? lines.slice(-limit) : undefined;
    } catch { return undefined; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  private readExistingLastMessage(jobId: string) {
    try {
      const raw = fs.readFileSync(this.store.artifactPath(jobId, "last-message.md"), "utf8");
      const leftTrimmed = raw.trimStart();
      const content = leftTrimmed.trimEnd();
      if (content) return { content, totalChars: raw.length, leadingChars: raw.length - leftTrimmed.length };
    } catch {}
  }

  private recoverLogDiagnostics(jobId: string, includeFullDiagnostics: boolean, includeReconnectError: boolean): {
    commandsRun: string[];
    recentActivity?: string[];
    stderrTail?: string[];
    warnings?: string[];
    errors?: string[];
    lastMessage?: string;
    sessionId?: string;
  } {
    let commandsRun: string[] = [];
    let recentActivity: string[] | undefined;
    let warnings: string[] | undefined;
    let errors: string[] | undefined;
    let lastMessage: string | undefined;
    let sessionId: string | undefined;
    try {
      const eventsPath = this.store.artifactPath(jobId, "events.jsonl");
      if (fs.existsSync(eventsPath)) {
        const events = this.store.readArtifact(jobId, "events", { maxChars: (includeFullDiagnostics ? 4 * 1024 : 512) * 1024 });
        if (events.content.trim()) {
          const parser = new JsonlStreamParser();
          parser.push(events.content);
          parser.flush();
          const snap = parser.getSnapshot();
          const cmdLimit = includeFullDiagnostics ? 8 : 3;
          const cmdChars = includeFullDiagnostics ? 120 : 100;
          commandsRun = snap.commandsRun.slice(-cmdLimit).map((c) => clipLabel(c, cmdChars));
          const actLimit = includeFullDiagnostics ? 15 : 3;
          const uniqueActivity = [...new Set(snap.recentActivity)].slice(-actLimit).map((a) => clipLabel(a, 140));
          if (uniqueActivity.length) recentActivity = uniqueActivity;
          warnings = parserWarnings(snap);
          if (snap.errors.length) errors = snap.errors;
          else if (includeReconnectError && snap.lastReconnectError) errors = [snap.lastReconnectError];
          lastMessage = snap.lastAgentMessage;
          sessionId = snap.sessionId;
        }
      }
    } catch { /* Best-effort recovery from persisted event logs. */ }

    const stderrTail = includeFullDiagnostics ? this.readStderrTail(jobId, 15)?.map((line) => clipLabel(line, 200)) : undefined;
    return { commandsRun, recentActivity, stderrTail, warnings, errors, lastMessage, sessionId };
  }

  private briefFromStoredMeta(meta: JobMeta, includeFullDiagnostics = false,
    recovered = (meta.status === "running" || includeFullDiagnostics)
      ? this.recoverLogDiagnostics(meta.job_id, includeFullDiagnostics, meta.status === "failed" || meta.status === "timed_out")
      : { commandsRun: [] as string[], warnings: undefined },
    saved = this.readExistingLastMessage(meta.job_id),
  ): JobBrief {
    const sessionId = meta.session_id ?? recovered.sessionId;
    const fullMessage = saved?.content ?? (includeFullDiagnostics ? recovered.lastMessage : undefined);
    const boundedMsg = fullMessage ? truncateHeadAtBoundary(fullMessage, this.config.maxBriefChars ?? DEFAULT_MAX_BRIEF_CHARS) : undefined;
    const lastMessageFile = boundedMsg?.truncated && saved ? this.store.artifactPath(meta.job_id, "last-message.md") : undefined;
    const warnings = mergeWarnings(meta.warnings, recovered.warnings);
    const awaitCommand = meta.status === "running" ? this.waitBridge.awaitCommand(meta.job_id) : undefined;
    const hint = [
      meta.status === "running" ? (awaitCommand ? RUNNING_HINT : WAIT_HINT) : undefined,
      warnings?.includes(ISOLATED_BWRAP_WARNING) ? ISOLATED_BWRAP_HINT : undefined,
      warnings?.includes(VERIFY_COMMANDS_UNVERIFIED_WARNING) ? VERIFY_COMMANDS_UNVERIFIED_HINT : undefined,
      lastMessageFile && saved && boundedMsg ? truncatedMessageHint(lastMessageFile, boundedMsg.content.length, saved.totalChars,
        saved.leadingChars + messageOffset(saved.content, boundedMsg.content)) : undefined,
    ].filter(Boolean).join("\n") || undefined;
    return {
      job_id: meta.job_id,
      ...activityFields(meta),
      worker: meta.worker,
      kind: meta.kind,
      status: meta.status,
      cwd: meta.cwd,
      conversation_id: meta.conversation_id,
      session_id: sessionId,
      parent_job_id: meta.parent_job_id,
      turn_number: meta.turn_number,
      resumed_session: meta.resumed_session,
      duration_ms: meta.duration_ms ?? (meta.status === "running" ? Math.max(0, Date.now() - Date.parse(meta.created_at)) : 0),
      exit_code: meta.exit_code,
      usage: meta.usage,
      turn_usage: meta.turn_usage,
      session_usage: meta.session_usage,
      ...usageDiagnostics(meta),
      ...(meta.reasoning_truncated ? { reasoning_truncated: true } : {}),
      logs_truncated: meta.logs_truncated || undefined,
      warnings,
      commands_run: recovered.commandsRun,
      recent_activity: recovered.recentActivity,
      stderr_tail: recovered.stderrTail,
      last_message: boundedMsg?.content || undefined,
      last_message_truncated: boundedMsg?.truncated || undefined,
      last_message_file: lastMessageFile,
      errors: recovered.errors,
      error: boundError(meta.error),
      takeover_command: sessionId
        ? this.resolveTakeoverCommand(meta.worker, sessionId, meta.cwd)
        : undefined,
      watch_command: `commandcodex watch ${meta.job_id}`,
      ...(awaitCommand && { await_command: awaitCommand }),
      artifacts_dir: this.store.runDir(meta.job_id),
      hint,
    };
  }
}
