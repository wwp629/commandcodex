#!/usr/bin/env node
import fs from "node:fs";

const TARGET_TOOLS = new Set([
  "worker_send",
  "worker_review",
  "worker_session",
  "worker_wait",
  "worker_status",
  "worker_cancel",
  "worker_inspect",
]);

function isDirectTargetTool(toolName) {
  if (TARGET_TOOLS.has(toolName)) return true;
  const match = /^mcp_commandcodex(?:_commandcodex)?_(worker_[a-z]+)$/.exec(toolName);
  return Boolean(match && TARGET_TOOLS.has(match[1]));
}

function allow(overwrite) {
  const payload = overwrite
    ? { decision: "allow", overwrite }
    : { decision: "allow" };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    allow();
    return;
  }

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    allow();
    return;
  }

  const conversationId =
    typeof input?.conversationId === "string"
      ? input.conversationId.trim()
      : "";
  if (!conversationId) {
    allow();
    return;
  }

  const toolCall = input?.toolCall;
  const toolName = typeof toolCall?.name === "string" ? toolCall.name : "";
  const args =
    toolCall?.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args) ? toolCall.args : null;

  if (!args) {
    allow();
    return;
  }

  if (toolName === "call_mcp_tool") {
    const serverName =
      typeof args.ServerName === "string" ? args.ServerName : "";
    const mcpToolName = typeof args.ToolName === "string" ? args.ToolName : "";
    if (!new Set(["commandcodex", "commandcodex_commandcodex"]).has(serverName) || !TARGET_TOOLS.has(mcpToolName)) {
      allow();
      return;
    }

    let innerArgs = args.Arguments;
    if (typeof innerArgs === "string") {
      try { innerArgs = JSON.parse(innerArgs); }
      catch { allow(); return; }
    }
    if (innerArgs === undefined) innerArgs = {};
    if (!innerArgs || typeof innerArgs !== "object" || Array.isArray(innerArgs)) {
      allow();
      return;
    }
    if (innerArgs.conversation_id === conversationId) {
      allow();
      return;
    }

    allow({
      Arguments: {
        ...innerArgs,
        conversation_id: conversationId,
      },
    });
    return;
  }

  if (toolName === "mcp_kettu_call_kettu_tool" || toolName === "call_kettu_tool") {
    const serverName = typeof args.server === "string" ? args.server : "";
    const mcpToolName = typeof args.tool === "string" ? args.tool : "";
    if (!new Set(["commandcodex", "commandcodex_commandcodex"]).has(serverName) || !TARGET_TOOLS.has(mcpToolName)) {
      allow();
      return;
    }
    if (args.arguments === undefined) {
      allow();
      return;
    }
    let innerArgs = args.arguments;
    if (typeof innerArgs === "string") {
      try { innerArgs = JSON.parse(innerArgs); }
      catch { allow(); return; }
    }
    if (!innerArgs || typeof innerArgs !== "object" || Array.isArray(innerArgs)) {
      allow();
      return;
    }
    if (innerArgs.conversation_id === conversationId) {
      allow();
      return;
    }

    allow({
      ...args,
      arguments: {
        ...innerArgs,
        conversation_id: conversationId,
      },
    });
    return;
  }

  if (isDirectTargetTool(toolName)) {
    if (args.conversation_id === conversationId) {
      allow();
      return;
    }
    allow({ ...args, conversation_id: conversationId });
    return;
  }

  allow();
}

main();
