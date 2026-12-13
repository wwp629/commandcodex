import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { shellQuote } from "../src/drivers/shell-quote.js";

function hook(name: string, input: unknown, env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../..", "plugin/hooks", name)], {
    input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8", timeout: 3000,
    env: { ...process.env, COMMANDCODEX_BINDINGS_FILE: "", COMMANDCODEX_HOME: "", COMMANDCODEX_RUNS_DIR: "", ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

test("PreToolUse preserves string arguments, scopes exact server names, and preserves direct arguments", () => {
  const input = (server: string, args: unknown) => ({ conversationId: "pair", toolCall: { name: "call_mcp_tool",
    args: { ServerName: server, ToolName: "worker_send", Arguments: args } } });
  const args = { message: "keep this", cwd: "/repo", conversation_id: "incorrect" };
  for (const server of ["commandcodex", "commandcodex_commandcodex"]) {
    assert.deepEqual(hook("inject-conversation.mjs", input(server, JSON.stringify(args))), {
      decision: "allow", overwrite: { Arguments: { ...args, conversation_id: "pair" } },
    });
  }
  for (const server of ["evil-commandcodex", "commandcodex_other", "other_commandcodex", "COMMANDCODEX"]) {
    assert.deepEqual(hook("inject-conversation.mjs", input(server, args)), { decision: "allow" });
  }
  for (const malformed of ["{broken", "[]", "null", "42"]) {
    assert.deepEqual(hook("inject-conversation.mjs", input("commandcodex", malformed)), { decision: "allow" });
  }
  assert.deepEqual(hook("inject-conversation.mjs", { conversationId: "pair", toolCall: { name: "worker_send", args } }),
    { decision: "allow", overwrite: { ...args, conversation_id: "pair" } });
});

test("SessionStart restores the pairing through the exact injectSteps contract without modifying state", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-session-hook-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bindings.json");
  const binding = { conversation_id: "pair", worker: "codex", session_id: "session-42", cwd: "/repo with spaces",
    last_job_id: "send-job", latest_job_id: "review-job", turn_count: 3 };
  fs.writeFileSync(file, JSON.stringify({ pair: binding }));
  fs.mkdirSync(path.join(dir, "runs", "review-job"), { recursive: true });
  fs.writeFileSync(path.join(dir, "runs", "review-job", "meta.json"), JSON.stringify({ conversation_id: "pair", kind: "review", status: "completed" }));
  const before = fs.statSync(file).mtimeMs;
  const result = hook("session-start.mjs", { conversationId: "pair" }, { COMMANDCODEX_HOME: dir });
  assert.equal(result.injectSteps.length, 1);
  const { systemMessage } = result.injectSteps[0];
  assert.equal(systemMessage.metadata.user_markdown, systemMessage.systemMessage);
  for (const expected of ["pair", "session-42", "/repo with spaces", "review-job", "review, completed", "Send turns: 3"]) {
    assert.ok(systemMessage.systemMessage.includes(expected));
  }
  assert.equal(fs.statSync(file).mtimeMs, before);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { pair: binding });
  assert.deepEqual(hook("session-start.mjs", { conversationId: "missing" }, { COMMANDCODEX_HOME: dir }), {});
  fs.renameSync(file, path.join(dir, "custom-bindings.json"));
  assert.ok(hook("session-start.mjs", { conversationId: "pair" }, {
    COMMANDCODEX_HOME: path.join(dir, "unused"), COMMANDCODEX_BINDINGS_FILE: path.join(dir, "custom-bindings.json"),
    COMMANDCODEX_RUNS_DIR: path.join(dir, "runs"),
  }).injectSteps);
  fs.writeFileSync(file, "{broken");
  for (const input of ["{malformed", {}, { conversationId: "pair" }]) {
    assert.deepEqual(hook("session-start.mjs", input, { COMMANDCODEX_HOME: dir }), {});
  }
  const manifest = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../..", "plugin/hooks.json"), "utf8"))["commandcodex-conversation-bind"];
  assert.ok(manifest.PreToolUse.length);
  assert.deepEqual(manifest.SessionStart, [{ type: "command", command: "node ./hooks/session-start.mjs", timeout: 5 }]);
});

test("SessionStart uses active and idle indexes without scanning and falls back for foreign jobs", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-hook-index-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runs = path.join(dir, "runs");
  const scans = path.join(dir, "scans");
  const preload = path.join(dir, "observe.mjs");
  fs.writeFileSync(preload, `import fs from "node:fs";
const read = fs.readdirSync;
fs.readdirSync = (file, ...args) => {
  if (file === ${JSON.stringify(runs)}) fs.appendFileSync(${JSON.stringify(scans)}, "x");
  return read(file, ...args);
};`);
  for (const job_id of ["active", "completed", "foreign"]) {
    fs.mkdirSync(path.join(runs, job_id), { recursive: true });
    fs.writeFileSync(path.join(runs, job_id, "meta.json"), JSON.stringify({
      job_id, conversation_id: job_id === "foreign" ? "other" : "pair", cwd: dir, kind: "send",
      status: job_id === "completed" ? "completed" : "running", owner_pid: process.pid,
    }));
  }
  const notice = (active_job_id?: string | null) => {
    fs.writeFileSync(path.join(dir, "bindings.json"), JSON.stringify({
      pair: { conversation_id: "pair", session_id: "session", cwd: dir, active_job_id, latest_job_id: "completed" },
    }));
    return hook("session-start.mjs", { conversationId: "pair" }, {
      COMMANDCODEX_HOME: dir, COMMANDCODEX_WAIT_DIR: path.join(dir, "wait"), NODE_OPTIONS: `--import="${preload}"`,
    }).injectSteps[0].systemMessage.systemMessage;
  };
  assert.match(notice("active"), /last job: active/);
  assert.match(notice(null), /last job: completed/);
  assert.equal(fs.existsSync(scans), false);
  assert.match(notice("foreign"), /last job: active/);
  assert.match(notice(), /last job: active/);
  assert.equal(fs.readFileSync(scans, "utf8"), "xx");
});

test("SessionStart offers one usable wait action for running jobs and the reply path for completed jobs", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-session-live-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const waitDir = path.join(dir, "wait dir");
  const bindingsPath = path.join(dir, "bindings.json");
  fs.writeFileSync(bindingsPath, JSON.stringify({
    live: {
      conversation_id: "live", worker: "codex", session_id: "sess-live", cwd: "/repo",
      last_job_id: "job-running", latest_job_id: "job-running", turn_count: 2,
    },
    done: {
      conversation_id: "done", worker: "codex", session_id: "sess-done", cwd: "/repo",
      last_job_id: "job-done", latest_job_id: "job-done", turn_count: 4,
    },
  }));
  fs.mkdirSync(path.join(dir, "runs", "job-running"), { recursive: true });
  fs.writeFileSync(path.join(dir, "runs", "job-running", "meta.json"), JSON.stringify({
    conversation_id: "live", kind: "send", status: "running", phase: "testing", current_activity: "running: pytest",
  }));
  fs.mkdirSync(path.join(dir, "runs", "job-done"), { recursive: true });
  fs.writeFileSync(path.join(dir, "runs", "job-done", "meta.json"), JSON.stringify({
    conversation_id: "done", kind: "send", status: "completed",
  }));
  const replyFile = path.join(dir, "runs", "job-done", "last-message.md");
  fs.writeFileSync(replyFile, "All 20 cases passed.");

  const runningNotice = () => hook("session-start.mjs", { conversationId: "live" }, {
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: waitDir,
  }).injectSteps[0].systemMessage.systemMessage as string;
  const assertFallback = (notice: string) => {
    assert.match(notice, /Resume waiting with: worker_wait\(job_id="job-running"\)/);
    assert.doesNotMatch(notice, /await_command/);
  };
  assertFallback(runningNotice());
  const waitScript = path.join(waitDir, "wait.mjs");
  fs.mkdirSync(path.join(waitDir, "jobs"), { recursive: true });
  fs.writeFileSync(waitScript, "");
  assertFallback(runningNotice());
  const heartbeat = `supervisor-${process.pid}.hb`;
  fs.writeFileSync(path.join(waitDir, heartbeat), "");
  fs.writeFileSync(path.join(waitDir, "jobs", "job-running.json"), JSON.stringify({
    job_id: "job-running", status: "running", heartbeat_file: heartbeat,
  }));
  const live = runningNotice();
  assert.match(live, /Active job phase: testing \(running: pytest\)/);
  assert.ok(live.includes(`Resume waiting with await_command: ${shellQuote(process.execPath)} ${shellQuote(waitScript)} job-running`));
  assert.doesNotMatch(live, /worker_wait/);
  fs.unlinkSync(waitScript);
  assertFallback(runningNotice());

  const doneNotice = hook("session-start.mjs", { conversationId: "done" }, {
    COMMANDCODEX_HOME: dir,
    COMMANDCODEX_WAIT_DIR: waitDir,
  }).injectSteps[0].systemMessage.systemMessage as string;
  assert.ok(doneNotice.includes(`Last reply file: ${replyFile}`));
});
