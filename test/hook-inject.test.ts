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
