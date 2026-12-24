#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCOPED_LANE_RE = /^(.*)#lane:([a-z0-9][a-z0-9_-]{0,31})$/;
const SAFE_HOST_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DIRECT_PATCH_TTL_MS = 5 * 60_000;
const CLOSEOUT_TTL_MS = 30 * 60_000;
const REVIEW_REWORK_TTL_MS = 30 * 60_000;
const CLOSEOUT_BUDGET_LIMIT = 25;
const CLOSEOUT_TEST_FILE_LIMIT = 2;
const CLOSEOUT_TEST_BUDGET_LIMIT = 30;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 3_000;
const MCP_SERVERS = new Set(["commandcodex", "commandcodex_commandcodex"]);
const DIRECT_WORKER_SEND_RE = /^(?:mcp_commandcodex(?:_commandcodex)?_)?worker_send$/;
const LANE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function isManagedTestFile(canonPath) {
  const normalized = String(canonPath ?? "").replaceAll("\\", "/");
  return (
    /(?:^|\/)[^/]+[._-](?:test|tests|spec|specs)\.(?:[cm]?[jt]sx?|ets|java|kt|kts|m|mm|swift|py|go|rs)$/i.test(normalized) ||
    /(?:^|\/)(?:test|tests|__tests__|androidTest|ohosTest|[A-Za-z0-9_.-]+Tests)\/(?:.*\/)?(?:[A-Za-z0-9_]*[a-z0-9])?(?:Test|Tests|Spec|Specs)\.(?:java|kt|kts|m|mm|swift|ets|[cm]?[jt]sx?)$/.test(normalized)
  );
}

function parseInnerObject(raw) {
  let obj = raw;
  if (typeof obj === "string") {
    try { obj = JSON.parse(obj); } catch { return undefined; }
  }
  return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : undefined;
}

function extractWorkerSendArgs(toolName, args) {
  if (DIRECT_WORKER_SEND_RE.test(toolName)) {
    return args && typeof args === "object" && !Array.isArray(args) ? args : undefined;
  }
  if (toolName === "call_mcp_tool") {
    const server = typeof args.ServerName === "string" ? args.ServerName : "";
    const tool = typeof args.ToolName === "string" ? args.ToolName : "";
    if (!MCP_SERVERS.has(server) || tool !== "worker_send") return undefined;
    return parseInnerObject(args.Arguments);
  }
  if (toolName === "mcp_kettu_call_kettu_tool" || toolName === "call_kettu_tool") {
    const server = typeof args.server === "string" ? args.server : "";
    const tool = typeof args.tool === "string" ? args.tool : "";
    if (!MCP_SERVERS.has(server) || tool !== "worker_send") return undefined;
    return parseInnerObject(args.arguments);
  }
  return undefined;
}

function applyCloseoutEdit(state, cw, cwCwd, canonTarget, changedLines, now) {
  const isTestFile = isManagedTestFile(canonTarget);
  if (isTestFile) {
    const nextTestFiles = [...new Set([...(Array.isArray(cw.touched_test_files) ? cw.touched_test_files : []), canonTarget])];
    const nextTestLines = (Number(cw.used_test_lines) || 0) + changedLines;
    if (nextTestFiles.length > CLOSEOUT_TEST_FILE_LIMIT || nextTestLines > CLOSEOUT_TEST_BUDGET_LIMIT) {
      state.closeout_window = { ...cw, exhausted: true };
      state.updated_at = now;
      return {
        allowed: false,
        exhausted: true,
        exceededReason: `closeout test window exceeded (test files: ${nextTestFiles.length}/2, test lines: ${nextTestLines}/25+5 buffer)`,
      };
    }
    state.closeout_window = {
      ...cw,
      touched_test_files: nextTestFiles,
      used_test_lines: nextTestLines,
    };
  } else {
    const nextFiles = [...new Set([...(Array.isArray(cw.touched_files) ? cw.touched_files : []), canonTarget])];
    const nextLines = (Number(cw.used_lines) || 0) + changedLines;
    if (nextFiles.length > 2 || nextLines > CLOSEOUT_BUDGET_LIMIT) {
      state.closeout_window = { ...cw, exhausted: true };
      state.updated_at = now;
      return {
        allowed: false,
        exhausted: true,
        exceededReason: `closeout window exceeded (files: ${nextFiles.length}/2, lines: ${nextLines}/20+5 buffer)`,
      };
    }
    state.closeout_window = {
      ...cw,
      touched_files: nextFiles,
      used_lines: nextLines,
    };
  }
  const prevGate = state.code_review_gate;
  if (prevGate && typeof prevGate === "object") {
    const mergedChanged = [
      ...new Set([...(Array.isArray(prevGate.changed_source_files) ? prevGate.changed_source_files : []), canonTarget]),
    ];
    const nextGate = {
      ...prevGate,
      needs_review: true,
      require_review: true,
      changed_source_files: mergedChanged,
      updated_at: now,
    };
    delete nextGate.stop_reminded_job_id;
    state.code_review_gate = nextGate;
  } else {
    state.code_review_gate = {
      needs_review: true,
      require_review: true,
      send_job_id: cw.send_job_id,
      cwd: cwCwd,
      changed_source_files: [canonTarget],
      updated_at: now,
    };
  }
  state.updated_at = now;
  return { allowed: true };
}

const USER_EXEMPTION_RE =
  /直接修改|直接改|本地直改|不用派|(?:不走|不用)\s*(?:commandcodex|ccx)(?![A-Za-z0-9_-])|跳过审查|不用审查|skip\s+review|direct\s+edit/i;

const WRITE_TOOLS = new Set(["write_file", "write_to_file"]);
const EDIT_TOOLS = new Set([
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
]);

const EXEMPT_EXTS = new Set([".md", ".mdx", ".txt", ".rst"]);
const EXEMPT_PATH_SEGMENTS = [
  "/.gemini/",
  "/.agent-tmp/",
  "/tmp/",
  "/private/tmp/",
  "/var/folders/",
  "/private/var/folders/",
];

const MANAGED_SOURCE_FILE_RE =
  /(?:^|[\s`"'(,/])([A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|cjs|ets|py|go|rs|java|kt|swift|c|cpp|cc|h|hpp|vue|svelte|css|scss|html|json|json5|yaml|yml|toml|sh|sql))(?=$|[\s`"'),:;\]])/gi;

const EDIT_INTENT_RE =
  /编辑|修改|新增|创建|重构|写入|实现|补上|替换|\bedit\b|\bmodify\b|\bcreate\b|\badd\b|\bupdate\b|\bimplement\b|\brefactor\b|\bwrite\b/i;

const DIRECT_PATCH_DIRECTIVE_RE = /\[DIRECT_PATCH\s*:\s*([^\]]+)\]/i;
const EDIT_TOOL_NAME_RE =
  /\b(edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|sed_file)\b/;

const expand = (value) =>
  value === "~"
    ? os.homedir()
    : value.startsWith("~/")
      ? path.join(os.homedir(), value.slice(2))
      : value;

function defaultWaitDir() {
  return path.join(
    process.platform === "win32" ? os.tmpdir() : "/tmp",
    `commandcodex-${process.getuid?.() ?? "user"}`,
  );
}

function loadPluginMcpEnv() {
  try {
    const cfgPath = fileURLToPath(new URL("../mcp_config.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const srv = parsed?.mcpServers?.commandcodex;
    if (srv && typeof srv === "object" && !Array.isArray(srv)) {
      const env = srv.env;
      return env && typeof env === "object" && !Array.isArray(env) ? env : {};
    }
  } catch {
    // Fall back to external MCP host metadata when plugin mcp_config.json is absent or invalid.
  }
  try {
    const metaPath = fileURLToPath(new URL("./install-meta.json", import.meta.url));
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (meta?.mcp_mode === "external" && meta?.env && typeof meta.env === "object" && !Array.isArray(meta.env)) {
      return meta.env;
    }
  } catch {
    // No external install metadata present.
  }
  return {};
}

function readEnv(name, fallbackEnv) {
  const direct = process.env[name]?.trim();
  if (direct) return direct;
  const fromCfg = typeof fallbackEnv[name] === "string" ? fallbackEnv[name].trim() : "";
  return fromCfg || undefined;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function readJsonStrict(filePath, expectedConversationId) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return undefined;
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.conversation_id !== expectedConversationId
  ) {
    throw new Error(`Invalid guard state for "${expectedConversationId}"`);
  }
  return parsed;
}

function writeJsonAtomic(filePath, value) {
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

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function waitMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function unlinkIfPresent(file) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

function writeLockOwner(file, owner) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { unlinkIfPresent(tmp); } catch {}
    throw err;
  }
}

function lockMovePending(file) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.stale.`;
  try {
    return fs.readdirSync(dir).some((name) => {
      if (!name.startsWith(prefix) || !name.endsWith(".moving")) return false;
      const owner = readJson(path.join(dir, name));
      return owner !== undefined && Number.isSafeInteger(owner.pid) && isPidAlive(owner.pid);
    });
  } catch {
    return false;
  }
}

function moveLock(file, stat, token, owner) {
  const tombstone = `${file}.stale.${owner.token}`;
  const moving = `${tombstone}.moving`;
  writeLockOwner(moving, owner);
  try {
    const current = fs.statSync(file, { throwIfNoEntry: false });
    if (current?.ino !== stat.ino || current.dev !== stat.dev || readJson(file)?.token !== token) {
      return false;
    }
    try {
      fs.renameSync(file, tombstone);
    } catch (err) {
      if (err?.code === "ENOENT") return false;
      throw err;
    }
    const moved = fs.statSync(tombstone);
    if (moved.ino === stat.ino && moved.dev === stat.dev && readJson(tombstone)?.token === token) {
      unlinkIfPresent(tombstone);
      return true;
    }
    try {
      fs.linkSync(tombstone, file);
      unlinkIfPresent(tombstone);
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
    return false;
  } finally {
    try { unlinkIfPresent(moving); } catch {}
  }
}

function tryCreateLock(file, owner) {
  let fd;
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (err) {
    if (err?.code === "EEXIST") return false;
    throw err;
  }
  try {
    fs.writeFileSync(fd, JSON.stringify(owner), "utf8");
  } finally {
    fs.closeSync(fd);
  }
  if (lockMovePending(file)) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat) moveLock(file, stat, owner.token, { pid: process.pid, token: crypto.randomUUID() });
    return false;
  }
  return readJson(file)?.token === owner.token;
}

function isStaleGuardLock(stat, owner) {
  if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
    return !isPidAlive(owner.pid);
  }
  return Date.now() - stat.mtimeMs > LOCK_STALE_MS;
}

function tryAcquireReclaimGuard(file, owner) {
  if (tryCreateLock(file, owner)) return true;
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return tryCreateLock(file, owner);
  const previous = readJson(file);
  if (previous && Number.isSafeInteger(previous.pid) && previous.pid > 0) {
    if (isPidAlive(previous.pid)) return false;
  } else if (Date.now() - stat.mtimeMs <= 5000) {
    return false;
  }
  return !lockMovePending(file) && moveLock(file, stat, previous?.token, owner) && tryCreateLock(file, owner);
}

function withGuardLock(lockFile, fn) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const reclaimFile = `${lockFile}.reclaim`;
  const owner = { pid: process.pid, token: crypto.randomUUID() };
  let acquired = false;
  for (;;) {
    if (tryCreateLock(lockFile, owner)) {
      acquired = true;
      break;
    }
    const stat = fs.statSync(lockFile, { throwIfNoEntry: false });
    const previous = readJson(lockFile);
    if (!stat && tryCreateLock(lockFile, owner)) {
      acquired = true;
      break;
    }
    if (stat && isStaleGuardLock(stat, previous) && tryAcquireReclaimGuard(reclaimFile, owner)) {
      try {
        if (
          readJson(reclaimFile)?.token === owner.token &&
          moveLock(lockFile, stat, previous?.token, owner) &&
          tryCreateLock(lockFile, owner)
        ) {
          acquired = true;
          break;
        }
      } finally {
        if (readJson(reclaimFile)?.token === owner.token) {
          try { unlinkIfPresent(reclaimFile); } catch {}
        }
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`Guard lock busy: ${lockFile}`);
    }
    waitMs(15);
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      const current = readJson(lockFile);
      if (current?.token === owner.token && current.pid === process.pid) {
        try { unlinkIfPresent(lockFile); } catch {}
      }
    }
  }
}

function splitScopedConversation(conversationId) {
  const match = SCOPED_LANE_RE.exec(conversationId);
  if (!match) return { hostId: conversationId };
  return { hostId: match[1], lane: match[2] };
}

function encodeHostKey(hostId) {
  return SAFE_HOST_KEY_RE.test(hostId) && !hostId.includes("__lane_")
    ? hostId
    : `${hostId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32)}_${crypto
        .createHash("sha256")
        .update(hostId)
        .digest("hex")
        .slice(0, 12)}`;
}

function encodeConversationKey(conversationId) {
  const { hostId, lane } = splitScopedConversation(conversationId);
  const hostKey = encodeHostKey(hostId);
  return lane ? `${hostKey}__lane_${lane}` : hostKey;
}

function canonicalizeGuardPath(filePath, baseCwd) {
  const resolved = baseCwd ? path.resolve(baseCwd, filePath) : path.resolve(filePath);
  const tail = [];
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

function isInsideDir(targetPath, dirPath) {
  const normDir = dirPath.endsWith(path.sep) ? dirPath : dirPath + path.sep;
  return targetPath === dirPath || targetPath.startsWith(normDir);
}

function isExemptSourcePath(filePath, artifactDir, baseCwd) {
  const canonFile = canonicalizeGuardPath(String(filePath), baseCwd);
  const normalized = canonFile.replaceAll("\\", "/");
  if (typeof artifactDir === "string" && artifactDir.trim()) {
    const canonArtifact = canonicalizeGuardPath(artifactDir.trim());
    if (isInsideDir(canonFile, canonArtifact)) return true;
  }
  const probe = normalized.startsWith("/") ? normalized : `/${normalized}`;
  if (EXEMPT_PATH_SEGMENTS.some((seg) => probe.includes(seg))) return true;
  const ext = path.extname(normalized).toLowerCase();
  return EXEMPT_EXTS.has(ext);
}

function hasLiveHeartbeat(waitDir, record) {
  const file = record?.heartbeat_file;
  if (record?.status !== "running" || typeof file !== "string" || !/^supervisor-\d+\.hb$/.test(file)) return false;
  const ttl = record.heartbeat_ttl_ms;
  try {
    const stat = fs.statSync(path.join(waitDir, file));
    return stat.isFile() && Date.now() - stat.mtimeMs <= (Number.isFinite(ttl) && ttl > 0 ? ttl : 60000);
  } catch {
    return false;
  }
}

function conversationJob(runs, jobId, conversationId) {
  if (typeof jobId !== "string" || !jobId || path.basename(jobId) !== jobId || jobId === "." || jobId === "..") return;
  const meta = readJson(path.join(runs, jobId, "meta.json"));
  if (meta?.conversation_id === conversationId && (meta.job_id === undefined || meta.job_id === jobId)) {
    return { ...meta, job_id: jobId };
  }
}

function liveJob(meta, waitDir) {
  if (meta?.status !== "running") return false;
  const record = readJson(path.join(waitDir, "jobs", meta.job_id + ".json"));
  if (record?.job_id === meta.job_id && hasLiveHeartbeat(waitDir, record)) return true;
  return [meta.owner_pid, meta.pid].some((pid) => isPidAlive(pid));
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function computeTurnKey(lastUserInput) {
  if (typeof lastUserInput !== "string") return undefined;
  const trimmed = lastUserInput.trim();
  if (!trimmed) return undefined;
  return crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
}

function splitLines(text) {
  const s = String(text ?? "");
  if (!s) return [];
  return s.split(/\r?\n/);
}

function diffLineCount(before, after) {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return Math.max(endA - start, endB - start);
}

function countChangedLines(toolName, args) {
  if (WRITE_TOOLS.has(toolName)) {
    const content = args.Content ?? args.CodeContent ?? "";
    return splitLines(content).length;
  }
  if (Array.isArray(args.Edits)) {
    return args.Edits.reduce(
      (sum, entry) => sum + diffLineCount(entry?.Target ?? "", entry?.Replacement ?? ""),
      0,
    );
  }
  if (Array.isArray(args.ReplacementChunks)) {
    return args.ReplacementChunks.reduce(
      (sum, entry) => sum + diffLineCount(entry?.TargetContent ?? "", entry?.ReplacementContent ?? ""),
      0,
    );
  }
  if (args.Target !== undefined || args.Replacement !== undefined) {
    return diffLineCount(args.Target ?? "", args.Replacement ?? "");
  }
  if (args.TargetContent !== undefined || args.ReplacementContent !== undefined) {
    return diffLineCount(args.TargetContent ?? "", args.ReplacementContent ?? "");
  }
  return 1;
}

function shouldKeepExhaustedCloseout(cw, state, nowMs) {
  if (!cw || cw.exhausted !== true) return false;
  const openedMs = Date.parse(cw.opened_at);
  return Number.isFinite(openedMs) && nowMs - openedMs <= CLOSEOUT_TTL_MS &&
    state?.code_review_gate?.needs_review === true;
}

function targetMatchesWorkspace(canonTarget, cwd, repoRoot) {
  if (typeof cwd === "string" && cwd.trim() && isInsideDir(canonTarget, canonicalizeGuardPath(cwd))) return true;
  if (typeof repoRoot === "string" && repoRoot.trim() &&
      isInsideDir(canonTarget, canonicalizeGuardPath(repoRoot))) return true;
  return false;
}

function activeReviewReworkForTarget(state, canonTarget, nowMs) {
  const rr = state?.review_rework_required;
  if (!rr || typeof rr !== "object") return undefined;
  const updated = Date.parse(rr.updated_at);
  if (!Number.isFinite(updated) || nowMs - updated > REVIEW_REWORK_TTL_MS) return undefined;
  if (typeof rr.cwd !== "string" || !rr.cwd.trim()) return undefined;
  if (!targetMatchesWorkspace(canonTarget, rr.cwd, rr.repo_root)) return undefined;
  return rr;
}

function activeExhaustedCloseoutForTarget(state, canonTarget, nowMs) {
  const cw = state?.closeout_window;
  if (!cw || cw.exhausted !== true) return undefined;
  if (state?.code_review_gate?.needs_review !== true) return undefined;
  const opened = Date.parse(cw.opened_at);
  if (!Number.isFinite(opened) || nowMs - opened > CLOSEOUT_TTL_MS) return undefined;
  if (typeof cw.cwd !== "string" || !cw.cwd.trim()) return undefined;
  const gateRoot = typeof state.code_review_gate?.repo_root === "string"
    ? state.code_review_gate.repo_root
    : undefined;
  if (!targetMatchesWorkspace(canonTarget, cw.cwd, gateRoot)) return undefined;
  return cw;
}

function collectGuardStatesForHost(conversationId, guardDir, extraStates = []) {
  const { hostId } = splitScopedConversation(conversationId);
  const hostKey = encodeHostKey(hostId);
  const files = new Set([path.join(guardDir, `${hostKey}.json`)]);
  try {
    const laneFileRe = new RegExp(`^${escapeRegex(hostKey)}__lane_[a-z0-9][a-z0-9_-]{0,31}\.json$`);
    for (const name of fs.readdirSync(guardDir)) {
      if (laneFileRe.test(name)) files.add(path.join(guardDir, name));
    }
  } catch {
    // Missing guard directory has no guard state.
  }
  const states = [];
  for (const filePath of files) {
    const state = readJson(filePath);
    if (!state || typeof state !== "object" || typeof state.conversation_id !== "string") continue;
    if (state.conversation_id !== hostId && !state.conversation_id.startsWith(`${hostId}#lane:`)) continue;
    states.push(state);
  }
  for (const extra of extraStates) {
    if (!extra || typeof extra !== "object" || typeof extra.conversation_id !== "string") continue;
    const idx = states.findIndex((item) => item.conversation_id === extra.conversation_id);
    if (idx >= 0) states[idx] = extra;
    else states.push(extra);
  }
  return states;
}

function findBlockingReworkInStates(states, canonTarget, nowMs) {
  for (const state of states) {
    const rr = activeReviewReworkForTarget(state, canonTarget, nowMs);
    if (rr) return rr;
  }
  return undefined;
}

function findBlockingExhaustedInStates(states, canonTarget, nowMs) {
  for (const state of states) {
    const cw = activeExhaustedCloseoutForTarget(state, canonTarget, nowMs);
    if (cw) return cw;
  }
  return undefined;
}

function reworkDeny(rr) {
  return {
    decision: "deny",
    reason: `[commandcodex Orchestration Guard] Code review "${rr.review_job_id}" requested changes (${rr.blocking_count} blocking). Delegate fixes and regression tests via worker_send (reusing the warm worker session) instead of local edits.`,
  };
}

function exhaustedDeny(cw) {
  return {
    decision: "deny",
    reason: `[commandcodex Orchestration Guard] Post-send closeout window was already exhausted for "${cw.send_job_id}". Delegate remaining work via worker_send (reuse the warm worker session) instead of local edits.`,
  };
}

function postSendDeny(exceededReason) {
  return {
    decision: "deny",
    reason: `[commandcodex Orchestration Guard] Post-send ${exceededReason}. Delegate remaining work via worker_send (reuse the warm worker session) instead of local edits.`,
  };
}

function isReadGuardEnabled(mcpEnv) {
  if (readEnv("COMMANDCODEX_GUARD_MODE", mcpEnv) === "off") return false;
  const raw = readEnv("COMMANDCODEX_READ_GUARD", mcpEnv);
  return !(raw && /^(?:off|0|false)$/i.test(raw.trim()));
}

const READ_MEDIA_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif", ".gif", ".bmp", ".ico",
  ".pdf", ".docx", ".doc", ".pptx", ".ppt", ".odt", ".odp", ".xlsx", ".xls", ".ods",
  ".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac", ".mp4", ".webm",
]);

function parsePositiveLine(value) {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isInteger(num) && num > 0 ? num : undefined;
}

function parseReadBudgetLimit(raw, fallback) {
  if (raw === undefined) return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed) return fallback;
  if (/^(?:0|off|false)$/i.test(trimmed)) return Infinity;
  if (!/^\d+$/.test(trimmed)) return fallback;
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value)) return fallback;
  return value <= 0 ? Infinity : value;
}

function formatBudgetLimit(limit) {
  return Number.isFinite(limit) ? String(limit) : "off";
}

function isReadExemptPath(normalized, canonTarget, artifactDir) {
  const base = path.posix.basename(normalized);
  if (base === "SKILL.md" || base === "AGENTS.md") return true;
  if (normalized.includes("/.gemini/config/plugins/")) return true;
  if (normalized.includes("/.commandcodex/config.json")) return true;
  if (typeof artifactDir === "string" && artifactDir.trim()) {
    const canonArtifact = canonicalizeGuardPath(artifactDir.trim());
    if (isInsideDir(canonTarget, canonArtifact) && !normalized.includes("/.system_generated/")) return true;
  }
  return false;
}

function handleReadFileGuard(input, args, ctx) {
  const { mcpEnv, guardDir, conversationId, cwd, artifactDir, currentTurnKey, lastUserInput } = ctx;
  if (!isReadGuardEnabled(mcpEnv)) return { decision: "allow" };
  const subagentSnapshot = loadPreToolSubagentSnapshot(input, conversationId, mcpEnv, lastUserInput);
  if (isSubagentSession(input, subagentSnapshot, mcpEnv, lastUserInput)) return { decision: "allow" };
  if (USER_EXEMPTION_RE.test(lastUserInput)) return { decision: "allow" };
  const rawPath = String(args.Path ?? args.path ?? "").trim();
  if (!rawPath) return { decision: "allow" };
  const canonTarget = canonicalizeGuardPath(rawPath, cwd);
  let stat;
  try {
    stat = fs.statSync(canonTarget);
  } catch {
    return { decision: "allow" };
  }
  if (!stat.isFile()) return { decision: "allow" };
  const startLine = parsePositiveLine(
    args.StartLine ?? args.startLine ?? args.start_line ?? args.StartLineNumber ??
      args.startLineNumber ?? args.start_line_number ?? args.Start ?? args.start,
  );
  const endLine = parsePositiveLine(
    args.EndLine ?? args.endLine ?? args.end_line ?? args.EndLineNumber ??
      args.endLineNumber ?? args.end_line_number ?? args.End ?? args.end,
  );
  const hasRange = startLine !== undefined || endLine !== undefined;
  const spanLines = startLine !== undefined && endLine !== undefined && endLine >= startLine
    ? endLine - startLine + 1
    : undefined;
  const normalized = canonTarget.replaceAll("\\", "/");
  if (
    /\/\.system_generated\/steps\/[^/]+\/output\.txt$/i.test(normalized) &&
    stat.size > 10_240 &&
    (!hasRange || spanLines === undefined || spanLines > 120)
  ) {
    return {
      decision: "deny",
      reason: `[commandcodex Orchestration Guard] read_file blocked oversized output.txt (${stat.size} bytes > 10240). Read a bounded slice (<=120 lines), or delegate broad log/output inspection to invoke_subagent(TypeName="research", Model="flash").`,
    };
  }
  if (
    /\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/i.test(normalized) &&
    stat.size > 10_240 &&
    (!hasRange || spanLines === undefined || spanLines > 120)
  ) {
    const brainMatch = /\/brain\/([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/i.exec(normalized);
    const targetBrainId = brainMatch?.[1];
    const currentHostId = conversationId ? splitScopedConversation(conversationId).hostId : "";
    if (conversationId && targetBrainId && targetBrainId !== currentHostId) {
      return {
        decision: "deny",
        reason: `[commandcodex Orchestration Guard] read_file blocked oversized historical transcript (${stat.size} bytes > 10240). Delegate cross-session log analysis to invoke_subagent(TypeName="research", Model="flash"), or read a bounded slice (<=120 lines).`,
      };
    }
    return {
      decision: "deny",
      reason: `[commandcodex Orchestration Guard] read_file blocked oversized transcript (${stat.size} bytes > 10240). Delegate log analysis to invoke_subagent(TypeName="research", Model="flash"), or read a bounded slice (<=120 lines).`,
    };
  }
  if (READ_MEDIA_EXTS.has(path.extname(normalized).toLowerCase())) return { decision: "allow" };
  if (isReadExemptPath(normalized, canonTarget, artifactDir)) return { decision: "allow" };
  if (
    stat.size > 20_480 &&
    (!hasRange || spanLines === undefined || spanLines > 260)
  ) {
    return {
      decision: "deny",
      reason: `[commandcodex Orchestration Guard] read_file blocked wide read of ${rawPath} (${stat.size} bytes > 20480). Read <=260 lines at a time, delegate broad exploration to invoke_subagent(TypeName="research", Model="flash"), or warm the worker via worker_send(allowed_paths:[]).`,
    };
  }
  if (!conversationId) return { decision: "allow" };
  const estLines = spanLines !== undefined
    ? spanLines
    : Math.min(800, Math.max(1, Math.ceil(stat.size / 45)));
  const maxCalls = parseReadBudgetLimit(
    readEnv("COMMANDCODEX_READ_GUARD_MAX_CALLS", mcpEnv),
    8,
  );
  const maxLines = parseReadBudgetLimit(
    readEnv("COMMANDCODEX_READ_GUARD_MAX_LINES", mcpEnv),
    1600,
  );
  const stateFile = path.join(guardDir, `${encodeConversationKey(conversationId)}.json`);
  const lockFile = `${stateFile}.lock`;
  return withGuardLock(lockFile, () => {
    try {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const existing = readJsonStrict(stateFile, conversationId);
      const { state, dirty } = refreshTurnState(existing, conversationId, currentTurnKey, nowMs);
      const rb = state.read_budget;
      const prevCalls = Number.isInteger(rb?.calls) && rb.calls >= 0 ? rb.calls : 0;
      const prevLines = Number.isFinite(rb?.lines) && rb.lines >= 0 ? rb.lines : 0;
      const nextCalls = prevCalls + 1;
      const nextLines = prevLines + estLines;
      if (nextCalls > maxCalls || nextLines > maxLines) {
        if (dirty) {
          state.updated_at = now;
          writeJsonAtomic(stateFile, state);
        }
        return {
          decision: "deny",
          reason: `[commandcodex Orchestration Guard] read_file budget exceeded for this turn (calls: ${nextCalls}/${formatBudgetLimit(maxCalls)}, lines: ${nextLines}/${formatBudgetLimit(maxLines)}). Use targeted slices, or delegate remaining exploration to invoke_subagent(TypeName="research", Model="flash") / worker_send(allowed_paths:[]).`,
        };
      }
      const uniqueFiles = [
        ...new Set([...(Array.isArray(rb?.unique_files) ? rb.unique_files : []), canonTarget]),
      ];
      state.read_budget = {
        ...(currentTurnKey ? { turn_key: currentTurnKey } : {}),
        calls: nextCalls,
        lines: nextLines,
        unique_files: uniqueFiles,
        updated_at: now,
      };
      state.updated_at = now;
      writeJsonAtomic(stateFile, state);
      return { decision: "allow" };
    } catch {
      return { decision: "allow" };
    }
  });
}

function parsePlannerTokensFromLine(rawLine) {
  const line = rawLine.trim();
  if (!line || !line.includes("PLANNER_RESPONSE")) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      parsed.type !== "PLANNER_RESPONSE") return undefined;
  const hasTop = parsed.input_tokens !== undefined || parsed.cache_read_tokens !== undefined;
  const usage = !hasTop && parsed.usage && typeof parsed.usage === "object" ? parsed.usage : parsed;
  const nonNeg = (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const total = nonNeg(usage.input_tokens) + nonNeg(usage.cache_read_tokens);
  return total > 0 ? total : undefined;
}

function emptyTranscriptSnapshot() {
  return {
    latestTokens: undefined,
    userInputCount: 0,
    lastUserStepIndex: undefined,
    firstRecordType: undefined,
    firstRecordSource: undefined,
    totalRecords: 0,
  };
}

function readTranscriptSnapshot(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath.trim()) {
    return emptyTranscriptSnapshot();
  }
  const candidates = [transcriptPath];
  if (path.basename(transcriptPath) === "transcript.jsonl") {
    candidates.push(path.join(path.dirname(transcriptPath), "transcript_full.jsonl"));
  }
  let raw;
  for (const candidate of candidates) {
    try {
      raw = fs.readFileSync(candidate, "utf8");
      break;
    } catch {
      // Try the next fallback transcript candidate.
    }
  }
  if (typeof raw !== "string") return emptyTranscriptSnapshot();
  const snapshot = emptyTranscriptSnapshot();
  const lines = raw.split(/\r?\n/);
  let firstRecord = true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    snapshot.totalRecords++;
    if (firstRecord) {
      firstRecord = false;
      snapshot.firstRecordType = typeof parsed.type === "string" ? parsed.type : undefined;
      snapshot.firstRecordSource = typeof parsed.source === "string" ? parsed.source : undefined;
    }
    if (parsed.type === "PLANNER_RESPONSE") {
      const tokens = parsePlannerTokensFromLine(line);
      if (tokens !== undefined) snapshot.latestTokens = tokens;
    }
    if (parsed.type === "USER_INPUT") {
      snapshot.userInputCount++;
      let stepIndex;
      if (typeof parsed.step_index === "number") stepIndex = parsed.step_index;
      else if (typeof parsed.step_index === "string" && parsed.step_index.trim()) {
        stepIndex = Number(parsed.step_index.trim());
      }
      snapshot.lastUserStepIndex = Number.isFinite(stepIndex) ? stepIndex : i;
    }
  }
  return snapshot;
}

function resolveTranscriptPath(input, conversationId, mcpEnv) {
  const rawTranscriptPath = input?.transcriptPath ?? input?.transcript_path;
  if (typeof rawTranscriptPath === "string" && rawTranscriptPath.trim()) {
    return path.resolve(expand(rawTranscriptPath.trim()));
  }
  const appDataDir = expand(
    readEnv("ANTIGRAVITY_APP_DATA_DIR", mcpEnv)?.trim() || "~/.gemini/antigravity-cli",
  );
  const { hostId } = splitScopedConversation(String(conversationId ?? "").trim());
  if (!SAFE_HOST_KEY_RE.test(hostId)) return undefined;
  return path.join(appDataDir, "brain", hostId, ".system_generated", "logs", "transcript.jsonl");
}

function hasExplicitSubagentFields(input) {
  return (
    input?.isSubagent === true ||
    input?.is_subagent === true ||
    Boolean(input?.parentConversationId ?? input?.parent_conversation_id)
  );
}

function isSubagentSession(input, snapshot, mcpEnv, lastUserInput) {
  if (String(readEnv("COMMANDCODEX_SUBAGENT_READ_GUARD", mcpEnv) ?? "").trim().toLowerCase() === "strict") {
    return false;
  }
  if (hasExplicitSubagentFields(input)) return true;
  return (
    !String(lastUserInput ?? "").trim() &&
    Boolean(snapshot) &&
    snapshot.totalRecords > 0 &&
    snapshot.userInputCount === 0 &&
    snapshot.firstRecordType === "SYSTEM_MESSAGE" &&
    snapshot.firstRecordSource === "SYSTEM"
  );
}

function loadPreToolSubagentSnapshot(input, conversationId, mcpEnv, lastUserInput) {
  if (!hasExplicitSubagentFields(input) && String(lastUserInput ?? "").trim()) return undefined;
  const transcriptPath = resolveTranscriptPath(input, conversationId, mcpEnv);
  return transcriptPath ? readTranscriptSnapshot(transcriptPath) : undefined;
}

function parseTurnDeltaTokens(raw) {
  if (raw === undefined) return 35_000;
  const trimmed = String(raw).trim();
  if (!trimmed) return 35_000;
  if (/^(?:0|off|false)$/i.test(trimmed)) return 0;
  if (!/^\d+$/.test(trimmed)) return 35_000;
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function handlePreInvocation(input, ctx) {
  const { mcpEnv, guardDir } = ctx;
  if (!isReadGuardEnabled(mcpEnv)) return {};
  const conversationId = String(input.conversationId ?? input.conversation_id ?? "").trim();
  if (!conversationId) return {};
  const turnDeltaWarnTokens = parseTurnDeltaTokens(
    readEnv("COMMANDCODEX_TURN_DELTA_WARN_TOKENS", mcpEnv),
  );
  if (turnDeltaWarnTokens <= 0) return {};
  const lastUserInput = String(input.lastUserInput ?? input.last_user_input ?? "");
  const currentTurnKey = computeTurnKey(lastUserInput);
  const invRaw = input.invocationNum ?? input.invocation_num;
  const invocationNum = typeof invRaw === "number"
    ? invRaw
    : typeof invRaw === "string" && /^\d+$/.test(invRaw.trim())
      ? Number(invRaw.trim())
      : undefined;
  const transcriptPath = resolveTranscriptPath(input, conversationId, mcpEnv);
  if (!transcriptPath) return {};
  const snapshot = readTranscriptSnapshot(transcriptPath);
  if (isSubagentSession(input, snapshot, mcpEnv, lastUserInput)) return {};
  const currentTokens = snapshot.latestTokens;
  const stateFile = path.join(guardDir, `${encodeConversationKey(conversationId)}.json`);
  const lockFile = `${stateFile}.lock`;
  return withGuardLock(lockFile, () => {
    try {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const existing = readJsonStrict(stateFile, conversationId);
      const { state } = refreshTurnState(existing, conversationId, currentTurnKey, nowMs);
      const guard = state.turn_context_guard;
      const stepIndex = snapshot.lastUserStepIndex;
      let isNewTurn = false;
      if (!guard || typeof guard !== "object" || (currentTurnKey && currentTurnKey !== guard.turn_key)) {
        isNewTurn = true;
      } else if (stepIndex !== undefined) {
        isNewTurn = guard.user_step_index !== undefined && stepIndex !== guard.user_step_index;
      } else {
        isNewTurn = invocationNum === 0;
      }
      if (isNewTurn) {
        delete state.read_budget;
        delete state.turn_context_guard;
        if (currentTurnKey) state.turn_key = currentTurnKey;
        state.turn_context_guard = {
          ...(currentTurnKey ? { turn_key: currentTurnKey } : {}),
          ...(stepIndex !== undefined ? { user_step_index: stepIndex } : {}),
          turn_start_tokens: currentTokens ?? 0,
          warned_delta: false,
          updated_at: now,
        };
        state.updated_at = now;
        writeJsonAtomic(stateFile, state);
        return {};
      }
      let activeGuard = guard;
      let backfilled = false;
      if (stepIndex !== undefined && guard.user_step_index === undefined) {
        activeGuard = { ...guard, user_step_index: stepIndex, updated_at: now };
        state.turn_context_guard = activeGuard;
        backfilled = true;
      }
      if (
        currentTokens !== undefined &&
        currentTokens > 0 &&
        (!Number.isFinite(activeGuard.turn_start_tokens) || activeGuard.turn_start_tokens <= 0)
      ) {
        state.turn_context_guard = { ...activeGuard, turn_start_tokens: currentTokens, updated_at: now };
        state.updated_at = now;
        writeJsonAtomic(stateFile, state);
        return {};
      }
      if (
        currentTokens !== undefined &&
        activeGuard.turn_start_tokens > 0 &&
        currentTokens >= activeGuard.turn_start_tokens + turnDeltaWarnTokens &&
        !activeGuard.warned_delta
      ) {
        state.turn_context_guard = { ...activeGuard, warned_delta: true, updated_at: now };
        state.updated_at = now;
        writeJsonAtomic(stateFile, state);
        return {
          injectSteps: [{
            systemMessage: {
              systemMessage: `[commandcodex Context Guard] This turn grew rapidly (${activeGuard.turn_start_tokens} -> ${currentTokens} tokens, delta >= ${turnDeltaWarnTokens}). Delegate read-only log/codebase analysis to invoke_subagent(TypeName="research", Model="flash"), delegate edits via worker_send/worker_review, or hand off to a new session before context loss.`,
            },
          }],
          terminationBehavior: "",
        };
      }
      if (backfilled) {
        state.updated_at = now;
        writeJsonAtomic(stateFile, state);
      }
      return {};
    } catch {
      return {};
    }
  });
}

function refreshTurnState(state, conversationId, currentTurnKey, nowMs) {
  const next = state && typeof state === "object" && state.conversation_id === conversationId
    ? { ...state }
    : { conversation_id: conversationId, updated_at: new Date(nowMs).toISOString() };
  let dirty = false;

  if (currentTurnKey && next.turn_key !== currentTurnKey) {
    dirty = true;
    const dp = next.direct_patch;
    if (dp && dp.turn_key === undefined && nowMs - Date.parse(dp.updated_at) <= DIRECT_PATCH_TTL_MS) {
      next.direct_patch = { ...dp, turn_key: currentTurnKey };
    } else if (dp) {
      delete next.direct_patch;
    }
    const cw = next.closeout_window;
    if (cw && cw.turn_key !== currentTurnKey) {
      const keepExhausted = shouldKeepExhaustedCloseout(cw, next, nowMs);
      if (!keepExhausted && cw.turn_key !== undefined) {
        delete next.closeout_window;
      }
    }
    next.turn_key = currentTurnKey;
    delete next.read_budget;
    delete next.turn_context_guard;
  }
  return { state: next, dirty };
}

function planMentionsManagedSourceFile(planText, artifactDir) {
  MANAGED_SOURCE_FILE_RE.lastIndex = 0;
  let match;
  while ((match = MANAGED_SOURCE_FILE_RE.exec(planText)) !== null) {
    const candidate = match[1];
    if (!isExemptSourcePath(candidate, artifactDir)) {
      return candidate;
    }
  }
  return undefined;
}

function runCommandDeny(detail) {
  return {
    decision: "deny",
    reason: `[commandcodex Orchestration Guard] run_command blocked ${detail}. Use bounded output (--stat/--name-only, | head -n <=150, bounded sed slices), or delegate read-only log/codebase analysis to invoke_subagent(TypeName="research", Model="flash") / worker_send(allowed_paths:[]).`,
  };
}

function extractHeredocDelimiters(line) {
  const delims = [];
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      i++;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) break;
    if (ch === "<" && line[i + 1] === "<") {
      if (line[i + 2] === "<") {
        i += 2;
        continue;
      }
      let j = i + 2;
      let stripTabs = false;
      if (line[j] === "-") {
        stripTabs = true;
        j++;
      }
      while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
      let delim = "";
      if (line[j] === "'" || line[j] === '"') {
        const q = line[j++];
        while (j < line.length && line[j] !== q) delim += line[j++];
        if (line[j] === q) j++;
      } else {
        while (j < line.length && !/[\s;|&<>()]/.test(line[j])) delim += line[j++];
      }
      if (delim) delims.push({ delim, stripTabs });
      i = j - 1;
    }
  }
  return delims;
}

function stripHeredocBodies(command) {
  const lines = command.split(/\r?\n/);
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++];
    out.push(line);
    const delims = extractHeredocDelimiters(line);
    for (const { delim, stripTabs } of delims) {
      while (i < lines.length) {
        const raw = lines[i++];
        const candidate = stripTabs ? raw.replace(/^\t+/, "") : raw;
        if (candidate.trim() === delim) break;
      }
    }
  }
  return out.join("\n");
}

function splitShellSegments(input, separators) {
  const segments = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        cur += input[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      cur += ch + input[++i];
      continue;
    }
    let matched = "";
    for (const sep of separators) {
      if (input.startsWith(sep, i)) {
        matched = sep;
        break;
      }
    }
    if (matched) {
      segments.push(cur);
      cur = "";
      i += matched.length - 1;
      continue;
    }
    cur += ch;
  }
  segments.push(cur);
  return segments;
}

function tokenizeShellSegment(segment) {
  const tokens = [];
  let cur = "";
  let quote = null;
  let hasToken = false;
  const push = () => {
    if (hasToken) {
      tokens.push(cur);
      cur = "";
      hasToken = false;
    }
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        cur += segment[++i];
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      cur += segment[++i];
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  push();
  return tokens;
}

function stripCommandPrefix(tokens) {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i++;
      continue;
    }
    if (tok === "env" || tok === "command") {
      i++;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function hasStdoutRedirection(clause) {
  let quote = null;
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < clause.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < clause.length) {
      i++;
      continue;
    }
    if (ch !== ">") continue;
    const endIdx = clause[i + 1] === ">" ? i + 1 : i;
    const prev = i > 0 ? clause[i - 1] : "";
    if (prev === "&") {
      const after = clause.slice(endIdx + 1).trimStart();
      if (/^\/dev\/null(?:\s|$|[;|&])/.test(after)) {
        i = endIdx;
        continue;
      }
      return true;
    }
    if (/^\d$/.test(prev) && (i - 1 === 0 || /[\s;|&(]/.test(clause[i - 2]))) {
      if (prev === "1" && clause[endIdx + 1] !== "&") return true;
      i = endIdx;
      continue;
    }
    if (clause[endIdx + 1] === "&") {
      i = endIdx;
      continue;
    }
    return true;
  }
  return false;
}

function parseHeadTailArgs(args) {
  const files = [];
  let endOpts = false;
  let bounded = true;
  let hasLineSpec = false;
  let hasByteSpec = false;
  let num = 10;
  let bytes;
  let offset = false;
  let reasonDesc = "";
  const markUnbounded = (desc) => {
    bounded = false;
    if (!reasonDesc) reasonDesc = desc;
  };
  const applyLineValue = (value) => {
    hasLineSpec = true;
    const raw = value === undefined ? "" : String(value);
    if (!raw) {
      markUnbounded("unbounded options");
      return;
    }
    if (raw.startsWith("+")) {
      offset = true;
      markUnbounded("+offset window");
      return;
    }
    if (!/^\d+$/.test(raw)) {
      markUnbounded(`line window (${raw})`);
      return;
    }
    const parsed = Number.parseInt(raw, 10);
    num = parsed;
    if (!(parsed >= 1 && parsed <= 150)) {
      markUnbounded(`${parsed} lines`);
    }
  };
  const applyByteValue = (value) => {
    hasByteSpec = true;
    const raw = value === undefined ? "" : String(value);
    if (!raw) {
      markUnbounded("unbounded options");
      return;
    }
    if (!/^\d+$/.test(raw)) {
      markUnbounded(`byte window (${raw})`);
      return;
    }
    bytes = Number.parseInt(raw, 10);
    if (!(bytes >= 1 && bytes <= 10_240)) {
      markUnbounded(`byte window (${bytes})`);
    }
  };
  const harmlessFlags = new Set([
    "-q", "--quiet", "--silent", "-v", "--verbose", "-z", "--zero-terminated",
  ]);
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (!endOpts && tok === "--") {
      endOpts = true;
      continue;
    }
    if (!endOpts && tok.startsWith("-") && tok !== "-") {
      if (harmlessFlags.has(tok)) continue;
      if (tok === "-n" || tok === "--lines") {
        if (i + 1 < args.length) applyLineValue(args[++i]);
        else markUnbounded("unbounded options");
        continue;
      }
      if (tok.startsWith("--lines=")) {
        applyLineValue(tok.slice("--lines=".length));
        continue;
      }
      if (/^-n.+/.test(tok)) {
        applyLineValue(tok.slice(2));
        continue;
      }
      if (/^-\d+$/.test(tok)) {
        applyLineValue(tok.slice(1));
        continue;
      }
      if (/^-\+\d+$/.test(tok)) {
        applyLineValue(tok.slice(1));
        continue;
      }
      if (tok === "-c" || tok === "--bytes") {
        if (i + 1 < args.length) applyByteValue(args[++i]);
        else markUnbounded("unbounded options");
        continue;
      }
      if (tok.startsWith("--bytes=")) {
        applyByteValue(tok.slice("--bytes=".length));
        continue;
      }
      if (/^-c.+/.test(tok)) {
        applyByteValue(tok.slice(2));
        continue;
      }
      markUnbounded("unbounded options");
      continue;
    }
    files.push(tok);
  }
  if (!reasonDesc) {
    if (hasByteSpec && bytes !== undefined) reasonDesc = `byte window (${bytes})`;
    else if (hasLineSpec && offset) reasonDesc = "+offset window";
    else reasonDesc = `${num} lines`;
  }
  return {
    files,
    explicit: hasLineSpec || hasByteSpec,
    bounded,
    offset,
    num,
    bytes,
    reasonDesc,
  };
}

function isBoundedPipelineStage(stage) {
  const tokens = stripCommandPrefix(tokenizeShellSegment(stage));
  if (tokens.length === 0) return false;
  const cmd = path.basename(tokens[0]).toLowerCase();
  const args = tokens.slice(1);
  if (cmd === "wc" || cmd === "jq" || cmd === "awk" || cmd === "python" || cmd === "python3" || cmd === "node") {
    return true;
  }
  if (cmd === "grep") {
    return args.some((arg) => arg === "--count" || /^-[A-Za-z]*c/.test(arg));
  }
  if (cmd === "head" || cmd === "tail") {
    return parseHeadTailArgs(args).bounded;
  }
  return false;
}

function splitSimpleFileArgs(args) {
  const files = [];
  let endOpts = false;
  for (const arg of args) {
    if (!endOpts && arg === "--") {
      endOpts = true;
      continue;
    }
    if (!endOpts && arg.startsWith("-")) continue;
    files.push(arg);
  }
  return files;
}

function parseSedArgs(args) {
  const files = [];
  const expressions = [];
  let endOpts = false;
  let inPlace = false;
  let silent = false;
  let hasScriptFile = false;
  let gotExpression = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (!endOpts && tok === "--") {
      endOpts = true;
      continue;
    }
    if (!endOpts && tok.startsWith("-") && tok !== "-") {
      if (tok.startsWith("--")) {
        if (tok === "--in-place" || tok.startsWith("--in-place=")) {
          inPlace = true;
        } else if (tok === "--quiet" || tok === "--silent") {
          silent = true;
        } else if (tok === "--expression") {
          gotExpression = true;
          if (i + 1 < args.length) expressions.push(args[++i]);
        } else if (tok.startsWith("--expression=")) {
          gotExpression = true;
          expressions.push(tok.slice("--expression=".length));
        } else if (tok === "--file") {
          gotExpression = true;
          hasScriptFile = true;
          if (i + 1 < args.length) i++;
        } else if (tok.startsWith("--file=")) {
          gotExpression = true;
          hasScriptFile = true;
        } else if (tok === "--line-length") {
          i++;
        }
        continue;
      }
      if (tok === "-l") {
        i++;
        continue;
      }
      for (let j = 1; j < tok.length; j++) {
        const ch = tok[j];
        if (ch === "i") {
          inPlace = true;
          break;
        }
        if (ch === "n") {
          silent = true;
          continue;
        }
        if (ch === "f") {
          gotExpression = true;
          hasScriptFile = true;
          if (j + 1 < tok.length) {
            break;
          }
          if (i + 1 < args.length) i++;
          break;
        }
        if (ch === "e") {
          gotExpression = true;
          if (j + 1 < tok.length) {
            expressions.push(tok.slice(j + 1));
            break;
          }
          if (i + 1 < args.length) expressions.push(args[++i]);
          break;
        }
      }
      continue;
    }
    if (!gotExpression) {
      gotExpression = true;
      expressions.push(tok);
    } else {
      files.push(tok);
    }
  }
  return { files, expressions, inPlace, silent, hasScriptFile };
}

function sedRangeSpan(expressions, hasScriptFile = false) {
  if (hasScriptFile || !Array.isArray(expressions) || expressions.length === 0) return undefined;
  let totalSpan = 0;
  let matchedPrint = false;
  for (const expr of expressions) {
    const text = String(expr);
    for (const rawClause of text.split(/[;\n]/)) {
      const clause = rawClause.trim();
      if (!clause) continue;
      if (/^(?:\d+\s*)?[qQ]$/.test(clause)) continue;
      const range = /^(\d+)\s*,\s*(\d+)\s*p$/.exec(clause);
      if (range) {
        const start = Number(range[1]);
        const end = Number(range[2]);
        if (start < 1) return undefined;
        if (end >= start) totalSpan += end - start + 1;
        matchedPrint = true;
        continue;
      }
      const single = /^(\d+)\s*p$/.exec(clause);
      if (single) {
        const line = Number(single[1]);
        if (line < 1) return undefined;
        totalSpan += 1;
        matchedPrint = true;
        continue;
      }
      return undefined;
    }
  }
  return matchedPrint ? totalSpan : undefined;
}

function inspectGuardFileArg(rawArg, effectiveCwd, artifactDir) {
  if (!rawArg || rawArg.startsWith("-") || rawArg.startsWith("/dev/")) return undefined;
  const canonTarget = canonicalizeGuardPath(rawArg, effectiveCwd);
  let stat;
  try {
    stat = fs.statSync(canonTarget);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;
  const normalized = canonTarget.replaceAll("\\", "/");
  const base = path.posix.basename(normalized);
  const isLogOutput = base.toLowerCase() === "output.txt" || /^transcript(?:_full)?\.jsonl$/i.test(base);
  if (!isLogOutput) {
    if (READ_MEDIA_EXTS.has(path.extname(normalized).toLowerCase())) return undefined;
    if (isReadExemptPath(normalized, canonTarget, artifactDir)) return undefined;
  }
  const threshold = isLogOutput ? 10_240 : 20_480;
  const lineLimit = isLogOutput ? 120 : 260;
  if (stat.size <= threshold) return undefined;
  return { canonTarget, normalized, base, isLogOutput, size: stat.size, threshold, lineLimit, display: rawArg };
}

function checkGitUnboundedOutput(args) {
  let i = 0;
  while (i < args.length) {
    const tok = args[i];
    if (tok === "-C" || tok === "-c" || tok === "--git-dir" || tok === "--work-tree") {
      i += 2;
      continue;
    }
    if (tok === "--no-pager" || tok === "-P") {
      i++;
      continue;
    }
    if (tok.startsWith("--git-dir=") || tok.startsWith("--work-tree=")) {
      i++;
      continue;
    }
    break;
  }
  const subcmd = args[i];
  if (!subcmd) return undefined;
  const rest = args.slice(i + 1);
  if (subcmd === "diff") {
    let patchMode = "default";
    let summary = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--") break;
      if (arg === "--quiet" || arg === "-q" || arg === "--check") {
        return undefined;
      }
      if (arg === "--no-patch") {
        patchMode = "suppress";
        continue;
      }
      if (
        arg === "--patch" ||
        arg === "-p" ||
        arg === "-u" ||
        arg === "--unified" ||
        arg.startsWith("--unified=")
      ) {
        patchMode = "patch";
        continue;
      }
      if (/^-U\d+$/.test(arg)) {
        patchMode = "patch";
        continue;
      }
      if (arg === "-U") {
        patchMode = "patch";
        if (i + 1 < rest.length && /^\d+$/.test(rest[i + 1])) i++;
        continue;
      }
      if (/^-[SGLXOICM].+/.test(arg)) {
        continue;
      }
      if (!arg.startsWith("--") && /^-[A-Za-z]/.test(arg)) {
        for (let j = 1; j < arg.length; j++) {
          const ch = arg[j];
          if (ch === "p" || ch === "u") {
            patchMode = "patch";
          } else if (ch === "s") {
            patchMode = "suppress";
          } else if (ch === "U") {
            patchMode = "patch";
            if (j + 1 < arg.length) break;
            if (i + 1 < rest.length && /^\d+$/.test(rest[i + 1])) i++;
            break;
          } else if ("SGLXOICIM".includes(ch)) {
            if (j + 1 < arg.length) break;
            if ("SGLXOIC".includes(ch) && i + 1 < rest.length && !rest[i + 1].startsWith("-")) i++;
            break;
          }
        }
        continue;
      }
      if (
        arg === "--stat" ||
        arg.startsWith("--stat=") ||
        arg === "--numstat" ||
        arg === "--shortstat" ||
        arg === "--dirstat" ||
        arg.startsWith("--dirstat=") ||
        arg === "--summary" ||
        arg === "--name-only" ||
        arg === "--name-status" ||
        arg === "--raw"
      ) {
        summary = true;
      }
    }
    if (patchMode === "suppress") return undefined;
    if (patchMode === "patch") {
      return runCommandDeny("unbounded git diff patch output; use --stat/--name-only or pipe to | head -n <=150");
    }
    if (summary) return undefined;
    return runCommandDeny("unbounded git diff output; use --stat/--name-only or pipe to | head -n <=150");
  }
  if (subcmd === "log") {
    let patchEnabled = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--") break;
      if (arg === "--no-patch") {
        patchEnabled = false;
        continue;
      }
      if (arg === "--patch" || arg === "--unified" || arg.startsWith("--unified=")) {
        patchEnabled = true;
        continue;
      }
      if (arg.startsWith("--")) continue;
      if (/^-[SGLIn].+$/.test(arg)) continue;
      if (/^-[CM]\d/.test(arg)) continue;
      if (/^-U\d+$/.test(arg)) {
        patchEnabled = true;
        continue;
      }
      if (/^-(?:S|G|L|n)$/.test(arg)) {
        if (i + 1 < rest.length && !rest[i + 1].startsWith("-")) i++;
        continue;
      }
      if (arg === "-I") {
        if (i + 1 < rest.length) i++;
        continue;
      }
      if (arg === "-U") {
        patchEnabled = true;
        if (i + 1 < rest.length && /^\d+$/.test(rest[i + 1])) i++;
        continue;
      }
      if (!/^-[A-Za-z]/.test(arg)) continue;
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j];
        if (ch === "p" || ch === "u") {
          patchEnabled = true;
        } else if (ch === "s") {
          patchEnabled = false;
        } else if (ch === "U") {
          patchEnabled = true;
          if (j + 1 < arg.length) break;
          if (i + 1 < rest.length && /^\d+$/.test(rest[i + 1])) i++;
          break;
        } else if (ch === "I") {
          if (j + 1 < arg.length) break;
          if (i + 1 < rest.length) i++;
          break;
        } else if ("SGLn".includes(ch)) {
          if (j + 1 < arg.length) break;
          if (i + 1 < rest.length && !rest[i + 1].startsWith("-")) i++;
          break;
        } else if ("CM".includes(ch)) {
          break;
        }
      }
    }
    if (patchEnabled) {
      return runCommandDeny("unbounded git log -p output; use --stat/--name-only or pipe to | head -n <=150");
    }
    return undefined;
  }
  return undefined;
}

function handleRunCommandGuard(args, ctx) {
  const { mcpEnv, cwd, artifactDir, lastUserInput, input, conversationId } = ctx;
  try {
    if (!isReadGuardEnabled(mcpEnv)) return { decision: "allow" };
    const subagentSnapshot = loadPreToolSubagentSnapshot(input, conversationId, mcpEnv, lastUserInput);
    if (isSubagentSession(input, subagentSnapshot, mcpEnv, lastUserInput)) return { decision: "allow" };
    if (USER_EXEMPTION_RE.test(lastUserInput)) return { decision: "allow" };
    const rawCmd = args.CommandLine ?? args.commandLine ?? args.command ?? args.cmd;
    if (typeof rawCmd !== "string" || !rawCmd.trim()) return { decision: "allow" };
    const command = stripHeredocBodies(rawCmd);
    const clauses = splitShellSegments(command, ["&&", "||", ";", "\n"]);
    let effectiveCwd = cwd || process.cwd();
    for (const clauseRaw of clauses) {
      const clause = clauseRaw.trim();
      if (!clause) continue;
      const prefixed = stripCommandPrefix(tokenizeShellSegment(clause));
      if (prefixed.length > 0 && path.basename(prefixed[0]) === "cd") {
        const target = prefixed[1];
        if (target && !target.startsWith("-") && !target.includes("$")) {
          effectiveCwd = path.resolve(effectiveCwd, expand(target));
        }
        continue;
      }
      if (hasStdoutRedirection(clause)) continue;
      const stages = splitShellSegments(clause, ["|"])
        .map((stage) => stage.trim())
        .filter((stage) => stage.length > 0);
      if (stages.length === 0) continue;
      if (stages.length > 1 && stages.slice(1).some((stage) => isBoundedPipelineStage(stage))) {
        continue;
      }
      const tokens = stripCommandPrefix(tokenizeShellSegment(stages[0]));
      if (tokens.length === 0) continue;
      const cmd = path.basename(tokens[0]).toLowerCase();
      const cmdArgs = tokens.slice(1);
      if (cmd === "git") {
        const denied = checkGitUnboundedOutput(cmdArgs);
        if (denied) return denied;
        continue;
      }
      if (cmd === "cat" || cmd === "less" || cmd === "more" || cmd === "nl") {
        for (const fileArg of splitSimpleFileArgs(cmdArgs)) {
          const info = inspectGuardFileArg(fileArg, effectiveCwd, artifactDir);
          if (info) {
            return runCommandDeny(
              `unbounded file read via ${cmd} on ${info.display} (${info.size} bytes > ${info.threshold}); read a bounded slice instead`,
            );
          }
        }
        continue;
      }
      if (cmd === "head" || cmd === "tail") {
        const parsed = parseHeadTailArgs(cmdArgs);
        if (!parsed.bounded) {
          for (const fileArg of parsed.files) {
            const info = inspectGuardFileArg(fileArg, effectiveCwd, artifactDir);
            if (info) {
              return runCommandDeny(
                `unbounded ${cmd} ${parsed.reasonDesc} on ${info.display} (${info.size} bytes > ${info.threshold}); use -n <= 150 or -c <= 10240 instead`,
              );
            }
          }
        }
        continue;
      }
      if (cmd === "sed") {
        const parsed = parseSedArgs(cmdArgs);
        if (parsed.inPlace) continue;
        for (const fileArg of parsed.files) {
          const info = inspectGuardFileArg(fileArg, effectiveCwd, artifactDir);
          if (!info) continue;
          if (!parsed.silent) {
            return runCommandDeny(
              `unbounded sed output on ${info.display} (${info.size} bytes > ${info.threshold}); use a bounded range such as sed -n '1,${Math.min(info.lineLimit, 120)}p'`,
            );
          }
          const span = sedRangeSpan(parsed.expressions, parsed.hasScriptFile);
          if (span === undefined || span > info.lineLimit) {
            return runCommandDeny(
              `oversized sed range${span !== undefined ? ` (${span} lines > ${info.lineLimit})` : ""} on ${info.display} (${info.size} bytes > ${info.threshold}); use a range <= ${info.lineLimit} lines`,
            );
          }
        }
        continue;
      }
    }
    return { decision: "allow" };
  } catch {
    return { decision: "allow" };
  }
}

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function handlePreTool(input, ctx) {
  const { mcpEnv, guardDir } = ctx;
  if (readEnv("COMMANDCODEX_GUARD_MODE", mcpEnv) === "off") {
    return { decision: "allow" };
  }

  const lastUserInput = String(input.lastUserInput ?? input.last_user_input ?? "");
  if (USER_EXEMPTION_RE.test(lastUserInput)) {
    return { decision: "allow" };
  }

  const toolName = String(
    input.toolName ?? input.tool_name ?? input.toolCall?.name ?? input.tool ?? "",
  ).trim();
  const args =
    (input.args && typeof input.args === "object" ? input.args : undefined) ??
    (input.toolInput && typeof input.toolInput === "object" ? input.toolInput : undefined) ??
    (input.tool_input && typeof input.tool_input === "object" ? input.tool_input : undefined) ??
    (input.toolCall?.args && typeof input.toolCall.args === "object" ? input.toolCall.args : undefined) ??
    (input.toolCall?.arguments && typeof input.toolCall.arguments === "object" ? input.toolCall.arguments : undefined) ??
    {};

  const artifactDir = input.artifactDirectoryPath ?? input.artifact_directory_path ?? "";
  const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : process.cwd();
  const currentTurnKey = computeTurnKey(lastUserInput);
  const conversationId = String(input.conversationId ?? input.conversation_id ?? "").trim();

  if (toolName === "invoke_subagent") {
    if (!isReadGuardEnabled(mcpEnv)) return { decision: "allow" };
    if (args.TypeName === "research") {
      const rawModel = args.Model;
      const missingModel =
        rawModel === undefined ||
        rawModel === null ||
        String(rawModel).trim() === "" ||
        String(rawModel).trim() === "inherit";
      if (missingModel) {
        return { decision: "allow", overwrite: { ...args, Model: "flash" } };
      }
    }
    return { decision: "allow" };
  }

  if (toolName === "run_command") {
    return handleRunCommandGuard(args, {
      mcpEnv,
      cwd,
      artifactDir,
      lastUserInput,
      input,
      conversationId,
    });
  }

  if (toolName === "read_file") {
    return handleReadFileGuard(input, args, {
      mcpEnv,
      guardDir,
      conversationId,
      cwd,
      artifactDir,
      currentTurnKey,
      lastUserInput,
    });
  }
  if (!conversationId) {
    return { decision: "allow" };
  }

  const stateFile = path.join(guardDir, `${encodeConversationKey(conversationId)}.json`);
  const lockFile = `${stateFile}.lock`;

  if (toolName === "exit_plan_mode") {
    const plan = String(args.plan ?? args.Plan ?? "");
    if (plan.includes("[NO_SOURCE_EDIT]")) {
      return { decision: "allow" };
    }

    const dpMatch = DIRECT_PATCH_DIRECTIVE_RE.exec(plan);
    if (dpMatch) {
      const rawItems = dpMatch[1]
        .split(/[,;]/)
        .map((item) => item.trim())
        .filter(Boolean);
      const canonFiles = [
        ...new Set(
          rawItems
            .map((item) => canonicalizeGuardPath(item, cwd))
            .filter((item) => !isExemptSourcePath(item, artifactDir)),
        ),
      ];
      if (canonFiles.length > 2) {
        return {
          decision: "deny",
          reason: `[commandcodex Orchestration Guard] [DIRECT_PATCH] allows at most 2 source files (got ${canonFiles.length}). Split into a worker_send wave or route through Codex plan review first.`,
        };
      }
      if (canonFiles.length >= 1) {
        let blocked;
        withGuardLock(lockFile, () => {
          const nowMs = Date.now();
          const now = new Date(nowMs).toISOString();
          const existing = readJson(stateFile);
          const { state, dirty } = refreshTurnState(existing, conversationId, currentTurnKey, nowMs);
          const workspaceStates = collectGuardStatesForHost(conversationId, guardDir, [state]);
          for (const canonFile of canonFiles) {
            const rework = findBlockingReworkInStates(workspaceStates, canonFile, nowMs);
            if (rework) {
              if (dirty) {
                state.updated_at = now;
                writeJsonAtomic(stateFile, state);
              }
              blocked = reworkDeny(rework);
              return;
            }
            const exhausted = findBlockingExhaustedInStates(workspaceStates, canonFile, nowMs);
            if (exhausted) {
              if (dirty) {
                state.updated_at = now;
                writeJsonAtomic(stateFile, state);
              }
              blocked = exhaustedDeny(exhausted);
              return;
            }
          }
          state.direct_patch = {
            ...(currentTurnKey ? { turn_key: currentTurnKey } : {}),
            cwd: canonicalizeGuardPath(cwd),
            allowed_files: canonFiles,
            used_lines: 0,
            max_lines: canonFiles.every(isManagedTestFile) ? 80 : 50,
            granted_by: "exit_plan_mode",
            updated_at: now,
          };
          state.updated_at = now;
          writeJsonAtomic(stateFile, state);
        });
        if (blocked) return blocked;
      }
      return { decision: "allow" };
    }

    if (/\bworker_send\b/.test(plan)) {
      return { decision: "allow" };
    }

    if (/\bworker_review\b/.test(plan) && !EDIT_TOOL_NAME_RE.test(plan)) {
      return { decision: "allow" };
    }

    const sourceFile = planMentionsManagedSourceFile(plan, artifactDir);
    if (sourceFile && EDIT_INTENT_RE.test(plan)) {
      return {
        decision: "deny",
        reason: `[commandcodex Orchestration Guard] Plan edits managed source file (${sourceFile}) without a dual-engine pipeline or [DIRECT_PATCH: path1, path2] declaration. Include worker_send/worker_review in the plan, or mark small 1-2 file fixes (<=50 lines) with [DIRECT_PATCH: ...] (or [NO_SOURCE_EDIT] for docs/analysis only).`,
      };
    }

    return { decision: "allow" };
  }

  const isMcpWrapper =
    toolName === "call_mcp_tool" ||
    toolName === "call_kettu_tool" ||
    toolName === "mcp_kettu_call_kettu_tool";
  const sendInnerArgs = extractWorkerSendArgs(toolName, args);
  if (sendInnerArgs) {
    if (currentTurnKey) {
      const { hostId, lane: convLane } = splitScopedConversation(conversationId);
      const hostKey = encodeHostKey(hostId);
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const hostStateFile = path.join(guardDir, `${hostKey}.json`);
      const hostLockFile = `${hostStateFile}.lock`;
      try {
        withGuardLock(hostLockFile, () => {
          const existing = readJson(hostStateFile);
          const { state } = refreshTurnState(existing, hostId, currentTurnKey, nowMs);
          state.turn_key = currentTurnKey;
          state.updated_at = now;
          writeJsonAtomic(hostStateFile, state);
        });
      } catch {
        // Fail-open: never block worker_send.
      }
      const rawLane = typeof sendInnerArgs.lane === "string" ? sendInnerArgs.lane.trim() : "";
      const hasExplicitLane = rawLane.length > 0;
      const effectiveLane = hasExplicitLane
        ? (LANE_NAME_RE.test(rawLane) ? rawLane : undefined)
        : convLane;
      if (effectiveLane) {
        const laneConvId = `${hostId}#lane:${effectiveLane}`;
        const laneStateFile = path.join(guardDir, `${hostKey}__lane_${effectiveLane}.json`);
        const laneLockFile = `${laneStateFile}.lock`;
        try {
          withGuardLock(laneLockFile, () => {
            const existing = readJson(laneStateFile);
            const { state } = refreshTurnState(existing, laneConvId, currentTurnKey, nowMs);
            state.conversation_id = laneConvId;
            state.turn_key = currentTurnKey;
            state.updated_at = now;
            writeJsonAtomic(laneStateFile, state);
          });
        } catch {
          // Fail-open: never block worker_send.
        }
      }
    }
    return { decision: "allow" };
  }
  if (isMcpWrapper) {
    return { decision: "allow" };
  }

  if (!WRITE_TOOLS.has(toolName) && !EDIT_TOOLS.has(toolName)) {
    return { decision: "allow" };
  }

  const targetPath = WRITE_TOOLS.has(toolName)
    ? String(args.Path ?? args.path ?? args.TargetFile ?? "")
    : String(args.Path ?? args.path ?? args.TargetFile ?? args.file ?? "");
  if (!targetPath.trim()) {
    return { decision: "allow" };
  }

  const canonTarget = canonicalizeGuardPath(targetPath, cwd);
  if (isExemptSourcePath(canonTarget, artifactDir)) {
    return { decision: "allow" };
  }
  const changedLines = countChangedLines(toolName, args);

  return withGuardLock(lockFile, () => {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const existing = readJson(stateFile);
    const { state, dirty } = refreshTurnState(existing, conversationId, currentTurnKey, nowMs);

    const workspaceStates = collectGuardStatesForHost(conversationId, guardDir, [state]);
    const blockingRework = findBlockingReworkInStates(workspaceStates, canonTarget, nowMs);
    if (blockingRework) {
      if (dirty) {
        state.updated_at = now;
        writeJsonAtomic(stateFile, state);
      }
      return reworkDeny(blockingRework);
    }
    const blockingExhausted = findBlockingExhaustedInStates(workspaceStates, canonTarget, nowMs);
    if (blockingExhausted) {
      if (dirty) {
        state.updated_at = now;
        writeJsonAtomic(stateFile, state);
      }
      return exhaustedDeny(blockingExhausted);
    }

    const cw = state.closeout_window;
    const cwCwd =
      cw !== undefined && typeof cw.cwd === "string" && cw.cwd.trim()
        ? canonicalizeGuardPath(cw.cwd)
        : undefined;
    const cwValid =
      cw !== undefined &&
      cwCwd !== undefined &&
      isInsideDir(canonTarget, cwCwd) &&
      (!cw.turn_key || !currentTurnKey || cw.turn_key === currentTurnKey) &&
      nowMs - Date.parse(cw.opened_at) <= CLOSEOUT_TTL_MS;
    if (cwValid) {
      if (hasLiveJobForHost(splitScopedConversation(conversationId).hostId, mcpEnv)) {
        return {
          decision: "deny",
          reason: "[commandcodex Orchestration Guard] Blocked closeout edit while a worker/review job is actively running for this conversation. Wait for the active job to finish before editing so the review gate cannot be bypassed.",
        };
      }
      const res = applyCloseoutEdit(state, cw, cwCwd, canonTarget, changedLines, now);
      if (res.allowed) {
        writeJsonAtomic(stateFile, state);
        return { decision: "allow" };
      }
      writeJsonAtomic(stateFile, state);
      return postSendDeny(res.exceededReason);
    }

    const { hostId, lane: activeLane } = splitScopedConversation(conversationId);
    if (!cwValid && !activeLane) {
      const hostKey = encodeHostKey(hostId);
      const laneFileRe = new RegExp(`^${escapeRegex(hostKey)}__lane_[a-z0-9][a-z0-9_-]{0,31}\\.json$`);
      let laneCandidates = [];
      try {
        laneCandidates = fs.readdirSync(guardDir)
          .filter((name) => laneFileRe.test(name))
          .map((name) => {
            const laneFile = path.join(guardDir, name);
            const snap = readJson(laneFile);
            const openedMs = Date.parse(snap?.closeout_window?.opened_at ?? "");
            return {
              name,
              laneFile,
              hasCw: Boolean(snap?.closeout_window),
              openedMs: Number.isFinite(openedMs) ? openedMs : -Infinity,
            };
          })
          .filter((entry) => entry.hasCw)
          .sort((a, b) => b.openedMs - a.openedMs);
      } catch {
        laneCandidates = [];
      }

      for (const candidate of laneCandidates) {
        const laneLockFile = `${candidate.laneFile}.lock`;
        const outcome = withGuardLock(laneLockFile, () => {
          const laneState = readJson(candidate.laneFile);
          if (
            !laneState ||
            typeof laneState !== "object" ||
            typeof laneState.conversation_id !== "string" ||
            !laneState.conversation_id.startsWith(`${hostId}#lane:`) ||
            encodeConversationKey(laneState.conversation_id) !== path.basename(candidate.laneFile, ".json")
          ) {
            return { action: "skip" };
          }
          const laneCw = laneState.closeout_window;
          const laneCwCwd =
            laneCw !== undefined && typeof laneCw.cwd === "string" && laneCw.cwd.trim()
              ? canonicalizeGuardPath(laneCw.cwd)
              : undefined;
          if (!laneCw || !laneCwCwd || !isInsideDir(canonTarget, laneCwCwd)) {
            return { action: "skip" };
          }
          if (nowMs - Date.parse(laneCw.opened_at) > CLOSEOUT_TTL_MS) {
            return { action: "skip" };
          }
          if (!currentTurnKey || laneCw.turn_key === undefined) {
            return { action: "skip" };
          }
          if (laneCw.turn_key !== currentTurnKey) {
            if (!shouldKeepExhaustedCloseout(laneCw, laneState, nowMs)) {
              delete laneState.closeout_window;
              laneState.updated_at = now;
              writeJsonAtomic(candidate.laneFile, laneState);
            }
            return { action: "skip" };
          }
          if (hasLiveJobForHost(hostId, mcpEnv)) {
            return { action: "deny_live" };
          }
          const res = applyCloseoutEdit(laneState, laneCw, laneCwCwd, canonTarget, changedLines, now);
          if (res.allowed) {
            writeJsonAtomic(candidate.laneFile, laneState);
            return { action: "allow" };
          }
          writeJsonAtomic(candidate.laneFile, laneState);
          return { action: "exceeded", reason: res.exceededReason };
        });
        if (outcome.action === "deny_live") {
          return {
            decision: "deny",
            reason: "[commandcodex Orchestration Guard] Blocked closeout edit while a worker/review job is actively running for this conversation. Wait for the active job to finish before editing so the review gate cannot be bypassed.",
          };
        }
        if (outcome.action === "allow") {
          if (dirty) {
            state.updated_at = now;
            writeJsonAtomic(stateFile, state);
          }
          return { decision: "allow" };
        }
        if (outcome.action === "exceeded") {
          if (dirty) {
            state.updated_at = now;
            writeJsonAtomic(stateFile, state);
          }
          return postSendDeny(outcome.reason);
        }
      }
    }

    const dp = state.direct_patch;
    const dpValid =
      dp !== undefined &&
      ((currentTurnKey && dp.turn_key === currentTurnKey) ||
        (!dp.turn_key && nowMs - Date.parse(dp.updated_at) <= DIRECT_PATCH_TTL_MS));
    if (dpValid) {
      const allowed = Array.isArray(dp.allowed_files) ? dp.allowed_files : [];
      if (allowed.includes(canonTarget)) {
        const dpMaxLines =
          allowed.length > 0 && allowed.every(isManagedTestFile)
            ? Math.max(Number(dp.max_lines) || 50, 80)
            : (Number(dp.max_lines) || 50);
        const dpBudgetLimit = dpMaxLines + 5;
        const nextLines = (Number(dp.used_lines) || 0) + changedLines;
        if (nextLines <= dpBudgetLimit) {
          state.direct_patch = {
            ...dp,
            ...(currentTurnKey && !dp.turn_key ? { turn_key: currentTurnKey } : {}),
            used_lines: nextLines,
            updated_at: now,
          };
          state.updated_at = now;
          writeJsonAtomic(stateFile, state);
          return { decision: "allow" };
        }
        if (dirty) {
          state.updated_at = now;
          writeJsonAtomic(stateFile, state);
        }
        return {
          decision: "deny",
          reason: `[commandcodex Orchestration Guard] direct_patch line budget exceeded for ${targetPath} (${nextLines}/${dpMaxLines}+5 buffer). Delegate this change via worker_send instead.`,
        };
      }
      if (dirty) {
        state.updated_at = now;
        writeJsonAtomic(stateFile, state);
      }
      return {
        decision: "deny",
        reason: `[commandcodex Orchestration Guard] ${targetPath} is outside the active direct_patch whitelist (${allowed.join(", ")}). Call worker_session(action="direct_patch", ...) for small 1-2 file fixes (<=50 lines) or delegate via worker_send.`,
      };
    }

    if (dirty) {
      state.updated_at = now;
      writeJsonAtomic(stateFile, state);
    }
    return {
      decision: "deny",
      reason: `[commandcodex Orchestration Guard] Blocked direct edit to ${targetPath} without a direct_patch ticket or active closeout window. For small 1-2 file fixes (<=50 lines), call worker_session(action="direct_patch", cwd=..., paths=[...]) or include [DIRECT_PATCH: ...] in exit_plan_mode. For larger edits, delegate via worker_send.`,
    };
  });
}

const shellQuote = (value) => /^[a-zA-Z0-9_@%+=:,./-]+$/.test(value)
  ? value
  : `'${value.replaceAll("'", "'\\''")}'`;

function isTrustedWaitDirAndScript(waitDir, waitScript) {
  try {
    const resolved = path.resolve(waitDir);
    const dirStat = fs.lstatSync(waitDir);
    if (!dirStat.isDirectory()) return false;
    const sharedRoot =
      resolved === path.parse(resolved).root ||
      resolved === path.resolve(os.tmpdir()) ||
      resolved === "/tmp" ||
      (dirStat.mode & 0o1000) !== 0;
    if (sharedRoot) return false;
    if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) return false;
    const scriptStat = fs.lstatSync(waitScript);
    if (!scriptStat.isFile()) return false;
    if (typeof process.getuid === "function" && scriptStat.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

function hasLiveWaiter(waitDir, jobId) {
  const waitersDir = path.join(waitDir, "waiters");
  let names;
  try {
    names = fs.readdirSync(waitersDir);
  } catch {
    return false;
  }
  const prefix = `${jobId}-`;
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
    const file = path.join(waitersDir, name);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || now - stat.mtimeMs > 60_000) continue;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (
        parsed?.job_id === jobId &&
        Number.isInteger(parsed?.pid) &&
        parsed.pid > 0 &&
        isPidAlive(parsed.pid)
      ) {
        return true;
      }
    } catch {
      // Ignore unreadable or concurrently removed waiter files.
    }
  }
  return false;
}

function collectLiveJobsForHost(hostId, mcpEnv) {
  const stateDir = expand(readEnv("COMMANDCODEX_HOME", mcpEnv) || "~/.commandcodex");
  const bindingsFile = expand(readEnv("COMMANDCODEX_BINDINGS_FILE", mcpEnv) || path.join(stateDir, "bindings.json"));
  const runs = expand(readEnv("COMMANDCODEX_RUNS_DIR", mcpEnv) || path.join(stateDir, "runs"));
  const waitDir = path.resolve(expand(readEnv("COMMANDCODEX_WAIT_DIR", mcpEnv) || defaultWaitDir()));
  const waitScript = path.join(waitDir, "wait.mjs");
  const matchesHost = (convId) =>
    typeof convId === "string" && (convId === hostId || convId.startsWith(`${hostId}#lane:`));

  const found = new Map();
  const recordMeta = (meta) => {
    if (!meta || found.has(meta.job_id) || !liveJob(meta, waitDir)) return;
    const waitRecord = readJson(path.join(waitDir, "jobs", `${meta.job_id}.json`));
    const bridgeActive =
      waitRecord?.job_id === meta.job_id &&
      waitRecord?.status === "running" &&
      isTrustedWaitDirAndScript(waitDir, waitScript) &&
      hasLiveHeartbeat(waitDir, waitRecord);
    const unwatched = bridgeActive && !hasLiveWaiter(waitDir, meta.job_id);
    found.set(meta.job_id, {
      job_id: meta.job_id,
      conversation_id: meta.conversation_id,
      unwatched,
      ...(unwatched
        ? { await_command: `${shellQuote(process.execPath)} ${shellQuote(waitScript)} ${shellQuote(meta.job_id)}` }
        : {}),
    });
  };

  const bindings = readJson(bindingsFile);
  if (bindings && typeof bindings === "object") {
    for (const [convId, saved] of Object.entries(bindings)) {
      if (!matchesHost(convId) || !saved || typeof saved !== "object") continue;
      for (const id of new Set([saved.active_job_id, saved.latest_job_id, saved.last_job_id])) {
        const meta = conversationJob(runs, id, convId);
        if (meta) recordMeta(meta);
      }
    }
  }

  let entries;
  try {
    entries = fs.readdirSync(runs, { withFileTypes: true });
  } catch {
    return [...found.values()];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const meta = readJson(path.join(runs, entry.name, "meta.json"));
    if (!meta || meta.status !== "running" || !matchesHost(meta.conversation_id)) continue;
    const withId = meta.job_id === undefined ? { ...meta, job_id: entry.name } : meta;
    if (withId.job_id === entry.name) recordMeta(withId);
  }
  return [...found.values()];
}

function hasLiveJobForHost(hostId, mcpEnv) {
  return collectLiveJobsForHost(hostId, mcpEnv).length > 0;
}

function handleStop(input, ctx) {
  const { mcpEnv, guardDir } = ctx;
  if (readEnv("COMMANDCODEX_GUARD_MODE", mcpEnv) === "off") {
    return { decision: "allow" };
  }

  const terminationReason = input.terminationReason ?? input.termination_reason;
  if (terminationReason && terminationReason !== "NO_TOOL_CALL") {
    return { decision: "allow" };
  }
  if (input.fullyIdle === false || input.continuationActive === true) {
    return { decision: "allow" };
  }

  const lastUserInput = String(input.lastUserInput ?? input.last_user_input ?? "");
  if (USER_EXEMPTION_RE.test(lastUserInput)) {
    return { decision: "allow" };
  }

  const conversationId = String(input.conversationId ?? input.conversation_id ?? "").trim();
  if (!conversationId) {
    return { decision: "allow" };
  }

  const { hostId } = splitScopedConversation(conversationId);
  const liveJobs = collectLiveJobsForHost(hostId, mcpEnv);
  if (liveJobs.length > 0) {
    const unwatched = liveJobs.filter((j) => j.unwatched);
    if (unwatched.length === 0) {
      return { decision: "allow" };
    }
    const unwatchedPrompts = [];
    for (const job of unwatched) {
      const targetConvId = job.conversation_id;
      const filePath = path.join(guardDir, `${encodeConversationKey(targetConvId)}.json`);
      const lockFile = `${filePath}.lock`;
      try {
        const shouldRemind = withGuardLock(lockFile, () => {
          const rawState = readJson(filePath);
          const state = rawState && typeof rawState === "object" && rawState.conversation_id === targetConvId
            ? { ...rawState }
            : { conversation_id: targetConvId, updated_at: new Date().toISOString() };
          const prevReminders =
            state.unwatched_stop_reminders &&
            typeof state.unwatched_stop_reminders === "object" &&
            !Array.isArray(state.unwatched_stop_reminders)
              ? state.unwatched_stop_reminders
              : {};
          const count = Number.isInteger(prevReminders[job.job_id]) && prevReminders[job.job_id] > 0
            ? prevReminders[job.job_id]
            : 0;
          if (count >= 2) return false;
          const nextReminders = { ...prevReminders };
          delete nextReminders[job.job_id];
          nextReminders[job.job_id] = count + 1;
          const entries = Object.entries(nextReminders);
          state.unwatched_stop_reminders = Object.fromEntries(entries.length > 16 ? entries.slice(-16) : entries);
          state.updated_at = new Date().toISOString();
          writeJsonAtomic(filePath, state);
          return true;
        });
        if (shouldRemind) {
          unwatchedPrompts.push(`${targetConvId} (job ${job.job_id}) -> ${job.await_command}`);
        }
      } catch {
        // Fail-open per guard file.
      }
    }
    if (unwatchedPrompts.length > 0) {
      return {
        decision: "continue",
        reason: `[commandcodex Stop Guard] Active background job(s) running without an attached wakeup listener: ${unwatchedPrompts.join("; ")}. Ending your turn now will cause an apparent hang. Immediately call run_command with WaitMsBeforeAsync=500 (omit NotificationTimeoutSeconds) to execute each await_command before ending your turn.`,
      };
    }
    return { decision: "allow" };
  }

  const hostKey = encodeHostKey(hostId);
  const laneFileRe = new RegExp(`^${escapeRegex(hostKey)}__lane_[a-z0-9][a-z0-9_-]{0,31}\\.json$`);
  const baseFile = `${hostKey}.json`;

  let files;
  try {
    files = fs.readdirSync(guardDir).filter((name) => name === baseFile || laneFileRe.test(name));
  } catch {
    return { decision: "allow" };
  }

  const summaries = [];
  for (const name of files) {
    const filePath = path.join(guardDir, name);
    const lockFile = `${filePath}.lock`;
    try {
      const reminder = withGuardLock(lockFile, () => {
        const state = readJson(filePath);
        if (!state || typeof state !== "object") return undefined;
        const convId = state.conversation_id;
        if (typeof convId !== "string" || (convId !== hostId && !convId.startsWith(`${hostId}#lane:`))) {
          return undefined;
        }
        const gate = state.code_review_gate;
        if (!gate?.needs_review || !gate.send_job_id) {
          return undefined;
        }
        if (gate.require_review !== true && gate.stop_reminded_job_id === gate.send_job_id) {
          return undefined;
        }
        state.code_review_gate = {
          ...gate,
          stop_reminded_job_id: gate.send_job_id,
        };
        state.updated_at = new Date().toISOString();
        writeJsonAtomic(filePath, state);
        const changed = Array.isArray(gate.changed_source_files) ? gate.changed_source_files : [];
        return `${convId} (job ${gate.send_job_id}, ${changed.length} file${changed.length === 1 ? "" : "s"}: ${changed.slice(0, 10).join(", ")})`;
      });
      if (reminder) summaries.push(reminder);
    } catch {
      // Fail-open per guard file.
    }
  }

  if (summaries.length > 0) {
    return {
      decision: "continue",
      reason: `[commandcodex Stop Guard] Source files were modified by worker_send without a completed code review: ${summaries.join("; ")}. Run worker_review(target="code", ...) before finishing.`,
    };
  }
  return { decision: "allow" };
}

function defaultResult(mode) {
  return mode === "pre-invocation" ? {} : { decision: "allow" };
}

function main() {
  const mode = process.argv[2];
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    emit(defaultResult(mode));
    return;
  }

  let input;
  try {
    input = JSON.parse(raw);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      emit(defaultResult(mode));
      return;
    }
  } catch {
    emit(defaultResult(mode));
    return;
  }

  const mcpEnv = loadPluginMcpEnv();
  const stateDir = expand(readEnv("COMMANDCODEX_HOME", mcpEnv) || "~/.commandcodex");
  const bindingsFile = expand(readEnv("COMMANDCODEX_BINDINGS_FILE", mcpEnv) || path.join(stateDir, "bindings.json"));
  const guardDir = path.resolve(
    expand(readEnv("COMMANDCODEX_GUARD_DIR", mcpEnv) || path.join(path.dirname(bindingsFile), "guards")),
  );

  const result = mode === "stop"
    ? handleStop(input, { mcpEnv, guardDir })
    : mode === "pre-tool"
      ? handlePreTool(input, { mcpEnv, guardDir })
      : mode === "pre-invocation"
        ? handlePreInvocation(input, { mcpEnv, guardDir })
        : defaultResult(mode);
  emit(result);
}

const hookMode = process.argv[2];
try {
  main();
} catch {
  emit(defaultResult(hookMode));
}
