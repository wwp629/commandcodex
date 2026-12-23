import path from "node:path";
import { parseExtraArgs } from "../config.js";
import type { ParsedEvent } from "../types.js";
import { clipLabel } from "./projection.js";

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
const timeoutWrapperSpec = {
  flags: new Set(["--preserve-status", "--foreground", "-v", "--verbose"]),
  valueOpts: new Set(["-s", "--signal", "-k", "--kill-after"]),
  eqPrefixes: ["--signal=", "--kill-after="], consumesDuration: true,
};
const wrapperOptions = new Map<string, {
  flags: Set<string>; valueOpts: Set<string>; eqPrefixes?: string[]; consumesDuration?: boolean;
}>([
  ["env", {
    flags: new Set(["-", "-i", "-0", "--ignore-environment", "--null"]),
    valueOpts: new Set(["-u", "--unset", "-C", "--chdir"]), eqPrefixes: ["--unset=", "--chdir="],
  }],
  ["timeout", timeoutWrapperSpec],
  ["gtimeout", timeoutWrapperSpec],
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
const perlAlarmExecScript = /^\s*alarm(?:\s*\(\s*\d+\s*\)|\s+\d+)\s*;\s*exec(?:\s*\(\s*@ARGV\s*\)|\s+@ARGV)\s*;?\s*$/;

function perlAlarmWrapperEnd(words: string[], start: number, rawWords?: string[]): number | undefined {
  if (start + 3 > words.length) return undefined;
  if (rawWords && (
    staticCommandWord(rawWords[start]) === undefined ||
    staticCommandWord(rawWords[start + 1]) === undefined ||
    staticCommandWord(rawWords[start + 2]) === undefined
  )) {
    return undefined;
  }
  const flag = words[start + 1];
  const script = words[start + 2];
  if ((flag !== "-e" && flag !== "-E") || !perlAlarmExecScript.test(script)) return undefined;
  let next = start + 3;
  if (words[next] === "--") {
    if (rawWords && staticCommandWord(rawWords[next]) === undefined) return undefined;
    next++;
  } else if (words[next]?.startsWith("-")) {
    return undefined;
  }
  return next < words.length ? next : undefined;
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
    if (!spec) {
      if (base === "perl") {
        const perlNext = perlAlarmWrapperEnd(words, wrapperIdx, rawWords);
        if (perlNext !== undefined) {
          i = perlNext;
          allowAssignments = false;
          inShellBuiltinContext = false;
          checkRawAssignment = false;
          continue;
        }
      }
      return wrapperIdx;
    }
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
  segments: string[];
  separators: Array<"&&" | "|" | ";" | "||" | "&" | "\n">;
  hasAny: boolean;
  onlyAnd: boolean;
  onlyAndOrPipe: boolean;
  unbalanced: boolean;
  effectiveEnd: number;
} {
  const nestParamBraces = options?.nestParamBraces !== false;
  const allowAmpRedirect = options?.allowAmpRedirect !== false;
  const segments: string[] = [];
  const separators: Array<"&&" | "|" | ";" | "||" | "&" | "\n"> = [];
  const frames: Array<{ kind: "root" | "$(" | "${" | "(" | "`" | "{"; quote: "'" | '"' | null; braceDepth?: number }> = [
    { kind: "root", quote: null },
  ];
  let start = 0;
  let hasAny = false;
  let onlyAnd = true;
  let onlyAndOrPipe = true;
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
        return { segments: [...segments, text.slice(start)], separators, hasAny, onlyAnd: false, onlyAndOrPipe: false, unbalanced: true, effectiveEnd: text.length };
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
          return { segments, separators, hasAny, onlyAnd, onlyAndOrPipe, unbalanced: false, effectiveEnd: i };
        }
        separators.push("\n");
        hasAny = true;
        onlyAnd = false;
        onlyAndOrPipe = false;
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
          return { segments, separators, hasAny, onlyAnd, onlyAndOrPipe, unbalanced: false, effectiveEnd: i };
        }
        segments.push(text.slice(start, i));
        const and = ch === "&" && text[i + 1] === "&";
        const or = ch === "|" && text[i + 1] === "|";
        const sep: "&&" | "|" | ";" | "||" | "&" | "\n" = and ? "&&" : or ? "||" : (ch as "|" | ";" | "&" | "\n");
        separators.push(sep);
        hasAny = true;
        onlyAnd &&= and;
        onlyAndOrPipe &&= and || sep === "|";
        if (and || or) i++;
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
            return { segments: [...segments, ""], separators, hasAny, onlyAnd: false, onlyAndOrPipe: false, unbalanced: true, effectiveEnd: text.length };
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
  return {
    segments,
    separators,
    hasAny,
    onlyAnd: onlyAnd && !unbalanced,
    onlyAndOrPipe: onlyAndOrPipe && !unbalanced,
    unbalanced,
    effectiveEnd: text.length,
  };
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
  const normalizeExpected = (raw: string): { cmd: string; canonical?: string; andSubsegments?: string[]; dialect: ShellDialect } => {
    const { command: collapsed, dialect } = collapseWithDialect(raw);
    const nest = dialect !== "bash" && dialect !== "sh";
    const split = splitTopLevelShellSegments(collapsed, { nestParamBraces: nest, allowAmpRedirect: dialect !== "sh" });
    const effective = collapsed.slice(0, split.effectiveEnd);
    const cmd = normalizeOutsideQuotes(effective, nest);
    const andSubsegments = split.onlyAnd && !split.unbalanced && split.segments.length > 1
      ? split.segments.map((segment) => normalizeOutsideQuotes(segment, nest)).filter(Boolean)
      : undefined;
    const canonical = andSubsegments && andSubsegments.length > 1
      ? andSubsegments.join(" && ")
      : undefined;
    return { cmd, canonical, andSubsegments, dialect };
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
  const { segments, separators, onlyAnd, onlyAndOrPipe, unbalanced, effectiveEnd } = splitTopLevelShellSegments(full, {
    nestParamBraces,
    allowAmpRedirect,
  });
  const effectiveFull = full.slice(0, effectiveEnd);
  const wholeCandidates: Array<{ actual: string; dialect: ShellDialect; safePass: boolean }> = [
    { actual: normalizeOutsideQuotes(effectiveFull, nestParamBraces), dialect, safePass: !unbalanced },
  ];
  const pushExpandedCandidate = (
    list: Array<{ actual: string; dialect: ShellDialect; safePass: boolean; execOrder: number }>,
    invoked: { command: string; dialect: ShellDialect },
    outerSafe: boolean,
    execOrder: number,
    nextExecOrder: () => number,
    includeSubsegments = false,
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
      execOrder,
    });
    if (invokedSplit.onlyAnd && !invokedSplit.unbalanced && invokedSplit.segments.length > 1) {
      list.push({
        actual: invokedSplit.segments.map((segment) => normalizeOutsideQuotes(segment, invokedNest)).join(" && "),
        dialect: invoked.dialect,
        safePass: invokedSafe,
        execOrder,
      });
    }
    if (includeSubsegments && invokedSplit.segments.length > 1) {
      let subChainSafe = invokedSafe && invokedSplit.onlyAndOrPipe;
      for (let subIdx = 0; subIdx < invokedSplit.segments.length; subIdx++) {
        const sub = invokedSplit.segments[subIdx];
        const subInPipe =
          (subIdx > 0 && invokedSplit.separators[subIdx - 1] === "|") ||
          (subIdx < invokedSplit.separators.length && invokedSplit.separators[subIdx] === "|");
        pushExpandedCandidate(list, invocationWithDialect(sub, invoked.dialect, false), subChainSafe && !subInPipe, nextExecOrder(), nextExecOrder, false);
        if (!subChainSafe) continue;
        const subRawWords = extractSegmentCommandWords(sub);
        const subFirstRaw = subRawWords.find((word) => !shellAssignment.test(word));
        const subResolvedWords = subRawWords.map((word) => staticCommandWord(word) ?? word);
        const subCallIdx = invocationIndex(
          subResolvedWords,
          true,
          invoked.dialect === "zsh" || invoked.dialect === "unknown",
          true,
          subRawWords,
        );
        const subFirst = staticCommandWord(subFirstRaw);
        const subCall = subCallIdx >= 0 && subCallIdx < subRawWords.length ? staticCommandWord(subRawWords[subCallIdx]) : undefined;
        subChainSafe = [subFirst, subCall].every((word) => !!word && !/^[({]/.test(word) && !shellControlWords.has(word));
      }
    }
  };
  let nextOrd = 0;
  const allocExecOrder = () => nextOrd++;
  if (segments.length === 1) {
    const wholeExpanded: Array<{ actual: string; dialect: ShellDialect; safePass: boolean; execOrder: number }> = [];
    pushExpandedCandidate(wholeExpanded, invocationWithDialect(effectiveFull, dialect, true), !unbalanced, 0, allocExecOrder);
    for (const c of wholeExpanded) wholeCandidates.push({ actual: c.actual, dialect: c.dialect, safePass: c.safePass });
  }
  if (onlyAnd && !unbalanced && segments.length > 1) {
    wholeCandidates.push({
      actual: segments.map((segment) => normalizeOutsideQuotes(segment, nestParamBraces)).join(" && "),
      dialect,
      safePass: true,
    });
  }
  const segmentCandidates: Array<{ actual: string; dialect: ShellDialect; safePass: boolean; execOrder: number }> = [];
  let chainSafe = onlyAndOrPipe;
  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const segment = segments[segIdx];
    const segInPipe =
      (segIdx > 0 && separators[segIdx - 1] === "|") ||
      (segIdx < separators.length && separators[segIdx] === "|");
    pushExpandedCandidate(segmentCandidates, invocationWithDialect(segment, dialect, segments.length === 1), chainSafe && !segInPipe, allocExecOrder(), allocExecOrder, true);
    if (!chainSafe) continue;
    const rawWords = extractSegmentCommandWords(segment);
    const firstRaw = rawWords.find((word) => !shellAssignment.test(word));
    const resolvedWords = rawWords.map((word) => staticCommandWord(word) ?? word);
    const callIdx = invocationIndex(resolvedWords, true, dialect === "zsh" || dialect === "unknown", true, rawWords);
    const first = staticCommandWord(firstRaw);
    const call = callIdx >= 0 && callIdx < rawWords.length ? staticCommandWord(rawWords[callIdx]) : undefined;
    chainSafe = [first, call].every((word) => !!word && !/^[({]/.test(word) && !shellControlWords.has(word));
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
      if (matching.length) {
        matches.push({ index, safePass: matching.some((candidate) => candidate.safePass) });
      } else if (entry.andSubsegments && entry.andSubsegments.length > 1) {
        let minExecOrder = 0;
        let allSafe = onlyAndOrPipe && !unbalanced;
        let matchedAll = true;
        for (const subTarget of entry.andSubsegments) {
          const subMatches = segmentCandidates.filter((candidate) =>
            candidate.execOrder >= minExecOrder &&
            dialectCompatible(entry.dialect, candidate.dialect) &&
            segmentMatch(candidate.actual, subTarget, candidate.dialect));
          if (!subMatches.length) {
            matchedAll = false;
            break;
          }
          const minOrd = Math.min(...subMatches.map((c) => c.execOrder));
          const segSafe = subMatches.filter((c) => c.execOrder === minOrd).some((c) => c.safePass);
          allSafe = allSafe && segSafe;
          minExecOrder = minOrd + 1;
        }
        if (matchedAll) {
          matches.push({ index, safePass: allSafe });
        }
      }
    }
  }
  return matches;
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
export const ISOLATED_BWRAP_WARNING = "isolated_bwrap_run_detected";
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
    if (base === "timeout" || base === "gtimeout") {
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const flag = tokens[i++];
        if (flag === "--") break;
        if (flag === "-k" || flag === "--kill-after" || flag === "-s" || flag === "--signal") i++;
      }
      if (i < tokens.length) i++;
      continue;
    }
    if (base === "perl") {
      const perlNext = perlAlarmWrapperEnd(tokens, i);
      if (perlNext !== undefined) {
        i = perlNext;
        continue;
      }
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

export function classifyIsolatedBwrap(command: string | string[]): "single" | "compound" | undefined {
  if (!isIsolatedBwrapCommand(command)) return undefined;
  return isSingleSegmentCommand(command) ? "single" : "compound";
}

export function confirmedIsolatedBwrap(
  candidate: "single" | "compound" | undefined,
  exitCode: number | undefined,
  output: string,
): boolean {
  return candidate !== undefined && exitCode !== undefined &&
    !(exitCode === 127 && candidate === "single") && !BWRAP_MISSING_RE.test(output);
}

interface ActiveCommand {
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
}

export interface CommandTrackingState {
  anonCommandSeq: number;
  activeCommands: Map<string, ActiveCommand>;
  verifyCommands?: string[];
  verifyOutcomes: Map<number, { executed: boolean; exitCode?: number; verifiedPass: boolean }>;
  lastCommandKey?: string;
  commandRepeatCount: number;
  commandRepeatSince?: number;
}

export function describeUnverifiedCommands({ verifyCommands, verifyOutcomes }: CommandTrackingState): string | undefined {
  const missing: string[] = [];
  const failed: string[] = [];
  for (const [index, command] of (verifyCommands ?? []).entries()) {
    const outcome = verifyOutcomes.get(index);
    const name = clipLabel(command, 80);
    if (!outcome) missing.push(name);
    else if (!outcome.verifiedPass) {
      const reason = outcome.exitCode === undefined ? "unverified exit/chaining"
        : outcome.exitCode === 0 ? "unverified chaining" : "exit " + outcome.exitCode;
      failed.push(name + " (" + reason + ")");
    }
  }
  const details = [
    missing.length ? "missing: " + missing.join(", ") : undefined,
    failed.length ? "failed/unverified: " + failed.join(", ") : undefined,
  ].filter(Boolean).join("; ");
  return details ? "Verify commands not confirmed passing (" + details + "). Inspect failed_commands or re-run verification before accepting."
    : undefined;
}

function staticArgvKey(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const parsed = parseStaticShellArgv(stripShellLineContinuations(text));
  return parsed?.length ? JSON.stringify(parsed) : undefined;
}

function findAnonymousPendingKey(
  activeCommands: CommandTrackingState["activeCommands"],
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

export function trackCommandActivity(
  active: CommandTrackingState,
  event: ParsedEvent,
  commandText: string | undefined,
  now: number,
): { phase: CommandPhase | "verifying" | "thinking"; activity: string } | undefined {
  const mcp = event.kind === "mcp_tool_call";
  const name = mcp ? event.tool ?? "mcp_tool" : event.command ?? "command";
  const explicitCommand = mcp ? undefined : commandText;
  const explicitText = explicitCommand !== undefined && explicitCommand.trim().length > 0 ? explicitCommand : undefined;
  const commandArgv = mcp ? undefined : event.commandArgv;
  const commandArgvKey = commandArgv !== undefined ? JSON.stringify(commandArgv) : undefined;
  const commandIdentity = commandArgvKey !== undefined
    ? explicitText !== undefined ? `both:${JSON.stringify([explicitText, commandArgv])}`
      : `argv:${commandArgvKey}`
    : explicitText !== undefined ? `str:${explicitText}` : undefined;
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
    const command = mcp ? name : formatCommandForActivity(name);
    const commandKey = command.replace(/\s+/g, " ").trim();
    const activity = mcp ? `mcp: ${name}` : `running: ${commandKey}`;
    const isUpdate = !mcp && (event.isUpdate === true || /^item\.updated$/i.test(event.status ?? ""));
    let pendingKey = key;
    let migratedAnonKey: string | undefined;
    if (!mcp && pendingKey === undefined) {
      if (isUpdate && commandIdentity !== undefined) {
        const found = findAnonymousPendingKey(active.activeCommands, commandIdentity, explicitText, commandArgv);
        if (found.matchedKey !== undefined) pendingKey = found.matchedKey;
        else if (found.ambiguous) return undefined;
      }
      if (pendingKey === undefined) {
        if (isUpdate && commandIdentity === undefined) return undefined;
        pendingKey = "cmd:anon:" + (++active.anonCommandSeq);
      }
    }
    let priorKey = pendingKey!;
    if (!mcp && isUpdate && pendingKey !== undefined && !active.activeCommands.has(pendingKey) && commandIdentity !== undefined) {
      const found = findAnonymousPendingKey(active.activeCommands, commandIdentity, explicitText, commandArgv, true);
      if (found.ambiguous) return undefined;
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
  let current: ActiveCommand | undefined;
  for (const entry of active.activeCommands.values()) current = entry;
  return { phase: current?.phase ?? "thinking", activity: current?.activity ?? "thinking" };
}
