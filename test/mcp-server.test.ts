import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function createMockCodex(dir: string): string {
  const scriptPath = path.join(dir, "mock-codex.mjs");
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  const isResume = args.includes("resume");
  const sessionId = isResume ? args[args.length - 2] : "sess-e2e-1";
  console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId }));
  console.log(JSON.stringify({
    type: "item.completed",
    item: { id: "a1", type: "agent_message", text: (isResume ? "RESUMED:" : "NEW:") + input.trim() }
  }));
  console.log(JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 5, output_tokens: 3 }
  }));
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

test("MCP Stdio server exposes 7 paired tools and runs 1:1 send/review/session/status/inspect end-to-end", async () => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-mcp-e2e-")));
  const mockBin = createMockCodex(tmpDir);
  const runsDir = path.join(tmpDir, "runs");
  const bindingsFile = path.join(tmpDir, "bindings.json");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });

  const serverEntry = path.resolve(import.meta.dirname, "../..", "dist", "index.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, "mcp"],
    env: {
      ...process.env,
      COMMANDCODEX_CODEX_BIN: mockBin,
      COMMANDCODEX_RUNS_DIR: runsDir,
      COMMANDCODEX_BINDINGS_FILE: bindingsFile,
      COMMANDCODEX_WORKERS_FILE: path.join(tmpDir, "missing-workers.json"),
      COMMANDCODEX_WORKERS_JSON: "",
      COMMANDCODEX_EXECUTOR_CHARTER: "off",
    },
    stderr: "pipe",
  });

  const client = new Client({ name: "commandcodex-test-client", version: "0.3.0" });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const body = JSON.parse((res.content as Array<{ text: string }>)[0].text);
    return { res, body };
  };

  try {
    await client.connect(transport);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "worker_cancel",
      "worker_inspect",
      "worker_review",
      "worker_send",
      "worker_session",
      "worker_status",
      "worker_wait",
    ]);

    const { body: turn1 } = await call("worker_send", {
      conversation_id: "conv-e2e",
      message: "hello from mcp",
      cwd: repoDir,
      wait_seconds: 10,
    });
    assert.equal(turn1.status, "completed");
    assert.equal(turn1.session_id, "sess-e2e-1");
    assert.equal(turn1.turn_number, 1);
    assert.equal(turn1.resumed_session, false);
    assert.equal(turn1.last_message, "NEW:hello from mcp");

    // Second worker_send on same conversation_id auto-resumes!
    const { body: turn2 } = await call("worker_send", {
      conversation_id: "conv-e2e",
      message: "tighten edge cases",
      cwd: repoDir,
    });
    assert.equal(turn2.status, "completed");
    assert.equal(turn2.turn_number, 2);
    assert.equal(turn2.resumed_session, true);
    assert.equal(turn2.session_id, "sess-e2e-1");
    assert.equal(turn2.last_message, "RESUMED:tighten edge cases");

    // worker_review reuses the paired session by default.
    const { body: pairedReview } = await call("worker_review", {
      conversation_id: "conv-e2e",
      cwd: repoDir,
    });
    assert.equal(pairedReview.status, "completed");
    assert.equal(pairedReview.resumed_session, true);
    assert.equal(pairedReview.session_id, "sess-e2e-1");

    // worker_session get & worker_status reflect binding + 3 jobs.
    const { body: sessInfo } = await call("worker_session", {
      action: "get",
      conversation_id: "conv-e2e",
    });
    assert.equal(sessInfo.bound, true);
    assert.equal(sessInfo.binding.session_id, "sess-e2e-1");

    const { body: statusJson } = await call("worker_status", {
      conversation_id: "conv-e2e",
      limit: 5,
    });
    assert.equal(statusJson.binding.session_id, "sess-e2e-1");
    assert.equal(statusJson.jobs.length, 3);

    const { body: inspectJson } = await call("worker_inspect", {
      job_id: turn1.job_id,
      section: "last_message",
    });
    assert.equal(inspectJson.content, "NEW:hello from mcp");

    const { body: history } = await call("worker_session", {
      action: "history", conversation_id: "conv-e2e", limit: 2, offset: 1, worker: "codex",
    });
    assert.equal(history.total, 3);
    assert.deepEqual(history.jobs.map((job: { job_id: string }) => job.job_id), [turn2.job_id, turn1.job_id]);
    const { body: empty } = await call("worker_status", { conversation_id: "missing-pair" });
    assert.deepEqual(empty.jobs, []);
    const { body: writable } = await call("worker_send", {
      conversation_id: "conv-e2e", cwd: repoDir, message: "switch back to editing",
      permission_mode: "workspace-write", wait_seconds: 10,
    });
    assert.equal(writable.resumed_session, true);
    assert.equal(writable.session_id, turn1.session_id);
    assert.equal(writable.permission_mode, "workspace-write");
    const { body: timedReview, res: reviewResponse } = await call("worker_review", {
      conversation_id: "conv-e2e", cwd: repoDir, timeout_seconds: 10, wait_seconds: 10,
    });
    assert.notEqual(reviewResponse.isError, true);
    assert.equal(timedReview.status, "completed");

  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP loads configured workers, keeps warnings on stderr, and reports capped logs end-to-end", async () => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-mcp-generic-")));
  const scriptPath = path.join(tmpDir, "generic.mjs");
  fs.writeFileSync(scriptPath, `
const args = process.argv.slice(2);
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
  const resumeIndex = args.indexOf("--resume");
  const session = resumeIndex < 0 ? "generic-session" : args[resumeIndex + 1];
  console.log(JSON.stringify({ type: "thread.started", thread_id: session }));
  console.log(JSON.stringify({ type: "item.completed", item: {
    type: "agent_message", text: JSON.stringify({ prompt, args })
  } }));
  process.stderr.write("x".repeat(8192));
});`);
  const workersFile = path.join(tmpDir, "workers.json");
  fs.writeFileSync(workersFile, JSON.stringify([{
    name: "generic", command: process.execPath, args: [scriptPath, "--base"],
    readOnlyArgs: ["--read-only"], resumeArgs: ["--resume", "{{session_id}}"],
    takeoverTemplate: "generic attach {{session_id}}",
  }]));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(import.meta.dirname, "../..", "dist", "index.js"), "mcp"],
    env: {
      ...process.env,
      COMMANDCODEX_CODEX_BIN: createMockCodex(tmpDir),
      COMMANDCODEX_RUNS_DIR: path.join(tmpDir, "runs"),
      COMMANDCODEX_BINDINGS_FILE: path.join(tmpDir, "bindings.json"),
      COMMANDCODEX_DEFAULT_WORKER: "generic",
      COMMANDCODEX_MAX_LOG_BYTES: "4096",
      COMMANDCODEX_WORKERS_FILE: workersFile,
      COMMANDCODEX_WORKERS_JSON: JSON.stringify([
        { name: "codex", command: "must-not-replace-codex" },
        { name: "bare", command: process.execPath, args: [scriptPath] },
      ]),
      COMMANDCODEX_EXTRA_ARGS: "[]",
      COMMANDCODEX_EXECUTOR_CHARTER: "off",
    },
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr?.on("data", (chunk: Buffer) => { diagnostics += chunk.toString(); });
  const client = new Client({ name: "commandcodex-generic-test", version: "0.3.0" });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    return { result, body };
  };
  try {
    await client.connect(transport);
    const { body: sent1 } = await call("worker_send", {
      conversation_id: "conv-gen",
      message: "hello generic",
      cwd: tmpDir,
      wait_seconds: 5,
      model: "no-invented-flags",
      extra_args: ["--literal", "$(never-run)"],
    });
    assert.equal(sent1.status, "completed");
    assert.equal(sent1.worker, "generic");
    assert.equal(sent1.logs_truncated, true);
    assert.equal(sent1.takeover_command, "generic attach generic-session");
    assert.deepEqual(JSON.parse(sent1.last_message), {
      prompt: "hello generic", args: ["--base", "--literal", "$(never-run)"],
    });

    const { body: sent2 } = await call("worker_send", {
      conversation_id: "conv-gen",
      message: "follow up",
      cwd: tmpDir,
      wait_seconds: 5,
    });
    assert.equal(sent2.status, "completed");
    assert.equal(sent2.resumed_session, true);
    assert.deepEqual(JSON.parse(sent2.last_message).args, ["--base", "--resume", "generic-session"]);

    const { body: review } = await call("worker_review", {
      conversation_id: "conv-gen",
      cwd: tmpDir,
      fresh_session: true,
      wait_seconds: 5,
    });
    assert.equal(review.status, "completed");
    assert.deepEqual(JSON.parse(review.last_message).args, ["--base", "--read-only"]);

    const unsupportedReview = await call("worker_review", {
      cwd: tmpDir,
      worker: "bare",
      fresh_session: true,
    });
    assert.equal(unsupportedReview.result.isError, true);
    assert.equal(unsupportedReview.body.error, 'Worker "bare" does not support read-only mode');

    const { body: inspected } = await call("worker_inspect", { job_id: sent1.job_id, section: "stderr" });
    assert.match(inspected.content, /log truncated at 4096 bytes/);
    const { body: codex } = await call("worker_send", {
      conversation_id: "conv-codex",
      message: "built-in still works",
      cwd: tmpDir,
      worker: "codex",
      wait_seconds: 5,
    });
    assert.equal(codex.status, "completed");
    assert.equal(codex.worker, "codex");
    assert.match(diagnostics, /Skipping duplicate worker "codex"/);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
