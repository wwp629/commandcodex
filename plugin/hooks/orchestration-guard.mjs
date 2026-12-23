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
const CLOSEOUT_BUDGET_LIMIT = 35;
const CLOSEOUT_TEST_FILE_LIMIT = 4;
const CLOSEOUT_TEST_BUDGET_LIMIT = 85;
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
      return {
        allowed: false,
        exceededReason: `closeout test window exceeded (test files: ${nextTestFiles.length}/4, test lines: ${nextTestLines}/80+5 buffer)`,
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
      return {
        allowed: false,
        exceededReason: `closeout window exceeded (files: ${nextFiles.length}/2, lines: ${nextLines}/30+5 buffer)`,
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
    if (cw && cw.turn_key !== undefined && cw.turn_key !== currentTurnKey) {
      delete next.closeout_window;
    }
    next.turn_key = currentTurnKey;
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

  const conversationId = String(input.conversationId ?? input.conversation_id ?? "").trim();
  if (!conversationId) {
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
        withGuardLock(lockFile, () => {
          const nowMs = Date.now();
          const now = new Date(nowMs).toISOString();
          const existing = readJson(stateFile);
          const { state } = refreshTurnState(existing, conversationId, currentTurnKey, nowMs);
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
    let cwExceededReason;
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
      cwExceededReason = res.exceededReason;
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
            delete laneState.closeout_window;
            laneState.updated_at = now;
            writeJsonAtomic(candidate.laneFile, laneState);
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
        if (outcome.action === "exceeded" && !cwExceededReason) {
          cwExceededReason = outcome.reason;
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
    if (cwExceededReason) {
      return {
        decision: "deny",
        reason: `[commandcodex Orchestration Guard] Post-send ${cwExceededReason}. Delegate remaining work via worker_send or obtain a direct_patch ticket.`,
      };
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

function main() {
  const mode = process.argv[2];
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    emit({ decision: "allow" });
    return;
  }

  let input;
  try {
    input = JSON.parse(raw);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      emit({ decision: "allow" });
      return;
    }
  } catch {
    emit({ decision: "allow" });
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
      : { decision: "allow" };
  emit(result);
}

try {
  main();
} catch {
  emit({ decision: "allow" });
}
