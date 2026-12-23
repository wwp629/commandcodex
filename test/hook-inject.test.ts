import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

const HOOK_SCRIPT = path.resolve(
  import.meta.dirname,
  "../..",
  "plugin",
  "hooks",
  "inject-conversation.mjs",
);

function runHook(stdinText: string): Record<string, unknown> {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: stdinText,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(res.status, 0);
  assert.equal(res.stderr, "");
  return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
}

test("PreToolUse hook injects conversation_id into commandcodex call_mcp_tool calls when missing or mismatched", () => {
  const injected = runHook(
    JSON.stringify({
      conversationId: "conv-abc-123",
      toolCall: {
        id: "call-1",
        name: "call_mcp_tool",
        args: {
          ServerName: "commandcodex_commandcodex",
          ToolName: "worker_send",
          Arguments: {
            message: "implement feature",
            cwd: "/repo",
          },
        },
      },
    }),
  );

  assert.deepEqual(injected, {
    decision: "allow",
    overwrite: {
      Arguments: {
        message: "implement feature",
        cwd: "/repo",
        conversation_id: "conv-abc-123",
      },
    },
  });

  // Already matching -> clean allow without overwrite.
  const matching = runHook(
    JSON.stringify({
      conversationId: "conv-abc-123",
      toolCall: {
        id: "call-2",
        name: "call_mcp_tool",
        args: {
          ServerName: "commandcodex_commandcodex",
          ToolName: "worker_review",
          Arguments: {
            cwd: "/repo",
            conversation_id: "conv-abc-123",
          },
        },
      },
    }),
  );
  assert.deepEqual(matching, { decision: "allow" });
});

test("PreToolUse hook leaves unrelated MCP servers and malformed stdin untouched", () => {
  const unrelated = runHook(
    JSON.stringify({
      conversationId: "conv-abc-123",
      toolCall: {
        id: "call-3",
        name: "call_mcp_tool",
        args: {
          ServerName: "exa",
          ToolName: "web_search_exa",
          Arguments: { query: "test" },
        },
      },
    }),
  );
  assert.deepEqual(unrelated, { decision: "allow" });

  const malformed = runHook("{not valid json");
  assert.deepEqual(malformed, { decision: "allow" });
});

test("PreToolUse hook handles mcp_kettu_call_kettu_tool and call_kettu_tool safely", () => {
  // Object arguments: injects conversation_id while preserving server/tool/toolSummary
  const objInjected = runHook(
    JSON.stringify({
      conversationId: "conv-kettu-1",
      toolCall: {
        id: "k-1",
        name: "mcp_kettu_call_kettu_tool",
        args: {
          server: "commandcodex",
          tool: "worker_send",
          toolSummary: "Send task",
          arguments: { cwd: "/repo", message: "hi" },
        },
      },
    }),
  );
  assert.deepEqual(objInjected, {
    decision: "allow",
    overwrite: {
      server: "commandcodex",
      tool: "worker_send",
      toolSummary: "Send task",
      arguments: {
        cwd: "/repo",
        message: "hi",
        conversation_id: "conv-kettu-1",
      },
    },
  });

  // JSON string arguments: parses and injects conversation_id while preserving outer fields
  const strInjected = runHook(
    JSON.stringify({
      conversationId: "conv-kettu-2",
      toolCall: {
        id: "k-2",
        name: "call_kettu_tool",
        args: {
          server: "commandcodex_commandcodex",
          tool: "worker_review",
          toolSummary: "Review code",
          arguments: JSON.stringify({ cwd: "/repo", target: "code" }),
        },
      },
    }),
  );
  assert.deepEqual(strInjected, {
    decision: "allow",
    overwrite: {
      server: "commandcodex_commandcodex",
      tool: "worker_review",
      toolSummary: "Review code",
      arguments: {
        cwd: "/repo",
        target: "code",
        conversation_id: "conv-kettu-2",
      },
    },
  });

  // Omitted arguments (schema inspection): MUST NOT inject arguments object
  const schemaLookup = runHook(
    JSON.stringify({
      conversationId: "conv-kettu-3",
      toolCall: {
        id: "k-3",
        name: "mcp_kettu_call_kettu_tool",
        args: {
          server: "commandcodex",
          tool: "worker_send",
        },
      },
    }),
  );
  assert.deepEqual(schemaLookup, { decision: "allow" });

  // Already matching conversation_id: no overwrite
  const alreadyMatching = runHook(
    JSON.stringify({
      conversationId: "conv-kettu-4",
      toolCall: {
        id: "k-4",
        name: "call_kettu_tool",
        args: {
          server: "commandcodex",
          tool: "worker_status",
          arguments: { job_id: "j-1", conversation_id: "conv-kettu-4" },
        },
      },
    }),
  );
  assert.deepEqual(alreadyMatching, { decision: "allow" });

  // Unrelated server or built-in tool: untouched
  const unrelatedServer = runHook(
    JSON.stringify({
      conversationId: "conv-kettu-5",
      toolCall: {
        id: "k-5",
        name: "mcp_kettu_call_kettu_tool",
        args: {
          server: "github",
          tool: "worker_send",
          arguments: { cwd: "/repo" },
        },
      },
    }),
  );
  assert.deepEqual(unrelatedServer, { decision: "allow" });

  const builtinTool = runHook(
    JSON.stringify({
      conversationId: "conv-kettu-6",
      toolCall: {
        id: "k-6",
        name: "read_file",
        args: { Path: "/repo/a.ts" },
      },
    }),
  );
  assert.deepEqual(builtinTool, { decision: "allow" });
});
