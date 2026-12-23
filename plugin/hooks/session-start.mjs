#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const expand = (value) => value === "~" ? os.homedir()
  : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;

const quote = (value) => /^[a-zA-Z0-9_@%+=:,./-]+$/.test(value)
  ? value
  : `'${value.replaceAll("'", "'\\''")}'`;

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
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return undefined; }
}

function hasLiveHeartbeat(waitDir, record) {
  const file = record?.heartbeat_file;
  if (record?.status !== "running" || typeof file !== "string" || !/^supervisor-\d+\.hb$/.test(file)) return false;
  const ttl = record.heartbeat_ttl_ms;
  try {
    const stat = fs.statSync(path.join(waitDir, file));
    return stat.isFile() && Date.now() - stat.mtimeMs <= (Number.isFinite(ttl) && ttl > 0 ? ttl : 60000);
  } catch { return false; }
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
  return [meta.owner_pid, meta.pid].some(pid => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (error) { return error.code === "EPERM"; }
  });
}

function newestRunningJob(runs, conversationId, waitDir) {
  let entries;
  try { entries = fs.readdirSync(runs, { withFileTypes: true }); }
  catch { return undefined; }
  const running = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => conversationJob(runs, entry.name, conversationId))
    .filter((meta) => meta?.status === "running")
    .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "") ||
      (b.timeline_sequence ?? 0) - (a.timeline_sequence ?? 0) || b.job_id.localeCompare(a.job_id));
  return running.find(meta => liveJob(meta, waitDir)) ?? running[0];
}

const HANDOFF_FILE_RE = /^handoff-([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})\.json$/;

function canonicalizePath(target) {
  try { return fs.realpathSync.native(target); }
  catch { return path.resolve(target); }
}

function isSameOrInside(target, base) {
  if (target === base) return true;
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  return target.startsWith(prefix);
}

function isChildWithinDepth(child, parent, maxDepth = 2) {
  if (parent === canonicalizePath(os.homedir()) || parent === path.parse(parent).root) {
    return false;
  }
  const rel = path.relative(parent, child);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return rel.split(path.sep).filter(Boolean).length <= maxDepth;
}

function findPendingHandoff(handoffsDir, inputCwd, conversationId) {
  if (!inputCwd) return undefined;
  let entries;
  try { entries = fs.readdirSync(handoffsDir); }
  catch { return undefined; }
  const canonInput = canonicalizePath(inputCwd);
  const nowMs = Date.now();
  const pending = [];
  for (const name of entries) {
    const match = HANDOFF_FILE_RE.exec(name);
    if (!match) continue;
    const rec = readJson(path.join(handoffsDir, name));
    if (!rec || typeof rec !== "object" || rec.handoff_id !== match[1]) continue;
    if (rec.adopted_at !== undefined) continue;
    if (typeof rec.expires_at !== "string" || !(Date.parse(rec.expires_at) > nowMs)) continue;
    if (typeof rec.cwd !== "string" || !rec.cwd) continue;
    pending.push(rec);
  }
  const candidates = [];
  for (const rec of pending) {
    if (rec.target_conversation_id && rec.target_conversation_id !== conversationId) continue;
    if (rec.from_conversation_id === conversationId) continue;
    if (
      pending.some(
        (other) =>
          other.from_conversation_id === rec.from_conversation_id &&
          Boolean(other.target_conversation_id) &&
          other.target_conversation_id !== conversationId,
      )
    ) {
      continue;
    }
    const canonRecCwd = canonicalizePath(rec.cwd);
    const canonRecRoot = typeof rec.repo_root === "string" && rec.repo_root ? canonicalizePath(rec.repo_root) : undefined;
    let tier;
    if (canonInput === canonRecCwd || (canonRecRoot !== undefined && isSameOrInside(canonInput, canonRecRoot))) {
      tier = 0;
    } else if (isChildWithinDepth(canonRecRoot ?? canonRecCwd, canonInput, 2)) {
      tier = 1;
    } else {
      continue;
    }
    candidates.push({ rec, tier });
  }
  candidates.sort((a, b) =>
    a.tier - b.tier ||
    String(b.rec.created_at ?? "").localeCompare(String(a.rec.created_at ?? "")) ||
    String(b.rec.handoff_id ?? "").localeCompare(String(a.rec.handoff_id ?? "")),
  );
  return candidates[0]?.rec;
}

function restoreNotice() {
  try {
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const conversationId = typeof input?.conversationId === "string" ? input.conversationId.trim() : "";
    if (!conversationId) return {};
    const mcpEnv = loadPluginMcpEnv();
    const stateDir = expand(readEnv("COMMANDCODEX_HOME", mcpEnv) || "~/.commandcodex");
    const file = expand(readEnv("COMMANDCODEX_BINDINGS_FILE", mcpEnv) || path.join(stateDir, "bindings.json"));
    const bindings = readJson(file);
    const saved = bindings && Object.hasOwn(bindings, conversationId) ? bindings[conversationId] : undefined;
    const binding = typeof saved?.session_id === "string" && saved.session_id && typeof saved.cwd === "string" ? saved : undefined;
    const runs = expand(readEnv("COMMANDCODEX_RUNS_DIR", mcpEnv) || path.join(stateDir, "runs"));
    const waitDir = expand(readEnv("COMMANDCODEX_WAIT_DIR", mcpEnv) || defaultWaitDir());
    const boundJobId = binding?.latest_job_id || binding?.last_job_id;
    const activeId = binding?.active_job_id;
    let meta;
    let resolved = false;
    for (const id of new Set([activeId, boundJobId, binding?.last_job_id])) {
      const candidate = conversationJob(runs, id, conversationId);
      if (!candidate) continue;
      if (liveJob(candidate, waitDir) ||
          (activeId === null && id === boundJobId && ["completed", "failed", "timed_out", "cancelled"].includes(candidate.status))) {
        meta = candidate;
        resolved = true;
        break;
      }
      if (id === boundJobId) meta = candidate;
    }
    if (!resolved) meta = newestRunningJob(runs, conversationId, waitDir) ?? meta;
    if (!binding && !meta) {
      const handoffsDir = expand(readEnv("COMMANDCODEX_HANDOFFS_DIR", mcpEnv) || path.join(stateDir, "handoffs"));
      const inputCwd = typeof input?.cwd === "string" ? input.cwd.trim() : "";
      const pending = findPendingHandoff(handoffsDir, inputCwd, conversationId);
      if (!pending) return {};
      const goal = typeof pending.packet?.goal === "string" && pending.packet.goal.trim()
        ? ` — ${pending.packet.goal.replace(/\s+/g, " ").trim().slice(0, 80)}`
        : "";
      const message = [
        `Pending ccx handoff: ${pending.handoff_id}${goal}`,
        `From ${pending.from_conversation_id} (${pending.worker}:${pending.session_id}) @ ${pending.cwd}`,
        `To continue, call: worker_session(action="adopt", handoff_id=${JSON.stringify(pending.handoff_id)}, cwd=${JSON.stringify(pending.cwd)})`,
      ].join("\n");
      return { injectSteps: [{ systemMessage: { systemMessage: message, metadata: { user_markdown: message } } }] };
    }
    const jobId = meta?.job_id ?? boundJobId;
    const lastJob = meta ? ` (${meta.kind}, ${meta.status})` : "";
    const extraLines = [];
    if (meta?.status === "running") {
      const waitScript = path.join(waitDir, "wait.mjs");
      const waitRecord = readJson(path.join(waitDir, "jobs", `${jobId}.json`));
      const lastReply = path.join(runs, jobId, "last-message.md");
      const act = typeof meta.current_activity === "string" && meta.current_activity.trim()
        ? ` (${meta.current_activity.replace(/\s+/g, " ").trim().slice(0, 120)})` : "";
      extraLines.push(`Active job phase: ${meta.phase || "running"}${act}`);
      if (["completed", "failed", "timed_out", "cancelled"].includes(waitRecord?.status) && fs.existsSync(lastReply)) {
        extraLines.push(`Last reply file: ${lastReply}`);
      } else if (waitRecord?.job_id === jobId && fs.existsSync(waitScript) && hasLiveHeartbeat(waitDir, waitRecord)) {
        extraLines.push(`Resume waiting with await_command: ${quote(process.execPath)} ${quote(waitScript)} ${quote(jobId)}`);
      } else {
        extraLines.push(`Resume waiting with: worker_wait(job_id=${JSON.stringify(jobId)})`);
      }
    } else if (meta) {
      const lastReply = path.join(runs, jobId, "last-message.md");
      if (fs.existsSync(lastReply)) extraLines.push(`Last reply file: ${lastReply}`);
    }
    const worker = binding?.worker || meta?.worker || "codex";
    const session = binding?.session_id || meta?.session_id || "pending";
    const workspace = meta?.cwd ?? binding?.cwd;
    const diagnostic = (binding && workspace !== binding.cwd) ||
      (input.cwd && input.cwd !== workspace) || !meta?.cwd || !["running", "completed"].includes(meta.status);
    const message = [
      `${binding ? "Paired" : "Active"} ${worker} (${session}) @ ${workspace}`,
      `Send turns: ${binding?.turn_count ?? 0}; last job: ${jobId || "none"}${lastJob}`,
      ...extraLines,
      ...(diagnostic ? [
        `Conversation: ${conversationId}`,
        `Workspace: ${workspace} (paired: ${binding?.cwd ?? "none"}, current: ${input.cwd ?? "unknown"})`,
        meta?.error,
        "Check worker_status before continuing with worker_send.",
      ] : []),
    ].filter(Boolean).join("\n");
    return { injectSteps: [{ systemMessage: { systemMessage: message, metadata: { user_markdown: message } } }] };
  } catch { return {}; }
}

process.stdout.write(`${JSON.stringify(restoreNotice())}\n`);
