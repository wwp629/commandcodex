#!/usr/bin/env node
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { runHandoffCli } from "./cli/handoff.js";
import { runConfigCli, runDiff, runDoctor, runGc, runHistory, runList, runSessions, runTakeover, runWatch } from "./cli/watch.js";
import { createDriverRegistry } from "./drivers/registry.js";
import { JobManager, type DetachedRunnerSpec } from "./jobs/manager.js";
import { runMcpStdioServer } from "./mcp/server.js";
import { BindingStore } from "./store/binding-store.js";
import { RunStore } from "./store/run-store.js";

function printHelp(): void {
  console.error(`commandcodex (alias: ccx) — Antigravity ⇄ Codex CLI 1:1 pairing

Usage:
  commandcodex [mcp]             Start the MCP stdio server (default)
  commandcodex install [...]     Install the Antigravity plugin; install --help lists flags
  commandcodex watch [job_id] [--conversation <id>] [--once] [--bell]
                                Follow one conversation; --once stops after one turn
  commandcodex takeover [job_id] [--conversation <id>]
                                Print a safe human handoff command
  commandcodex history [--conversation <id>] [--limit N] [--offset N] [--json]
                                Show the paired conversation timeline
  commandcodex diff <job_id>     Print the immutable patch recorded for one turn
  commandcodex gc [--keep N] [--days D] [--dry-run]
                                Remove old run directories (protects running & bound jobs)
  commandcodex list [limit]      List recent worker turns
  commandcodex sessions          List 1:1 Antigravity conversation <-> worker session bindings
  commandcodex doctor            Inspect Node, Codex CLI, CodeBuddy CLI, agy CLI, and RunStore health
  ccx use <preset>               Switch active role preset (e.g., daily, deep, codex, or Chinese alias)
  ccx presets                    List built-in and custom role presets
  commandcodex config [show|set|unset|presets|use|save-preset]
                                Show or update hot-reloaded role worker/model routing in config.json
  ccx handoff --open <id> | --list | --show <id>
                                Open a new conversation for a pending handoff (with graceful fallback)
  commandcodex --help            Show this help message
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "mcp";

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "install") {
    const script = fileURLToPath(new URL("../scripts/install-agy.mjs", import.meta.url));
    process.exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, [script, ...args.slice(1)], { stdio: "inherit" });
      child.once("error", reject);
      child.once("close", (code) => resolve(code ?? 1));
    });
    return;
  }

  const config = loadConfig();
  const registry = createDriverRegistry(config);

  if (cmd === "_runner") {
    process.on("SIGHUP", () => {});
    const jobId = args[1];
    if (!jobId) throw new Error("_runner requires a job_id");
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    }
    const spec = JSON.parse(Buffer.concat(chunks).toString("utf8")) as DetachedRunnerSpec;
    if (spec.jobId !== jobId) throw new Error("_runner job_id mismatch");
    const store = new RunStore(config.runsDir, config.maxLogBytes);
    const bindingStore = new BindingStore(config.bindingsFile);
    const jobManager = new JobManager(config, store, bindingStore, registry, { skipOrphanScan: true });
    await jobManager.runDetachedJob(spec);
    return;
  }

  if (cmd === "mcp") {
    const store = new RunStore(config.runsDir, config.maxLogBytes);
    const bindingStore = new BindingStore(config.bindingsFile);
    const jobManager = new JobManager(config, store, bindingStore, registry, {
      detachedRunnerEntry: fileURLToPath(import.meta.url),
    });
    await runMcpStdioServer(jobManager);
    return;
  }

  if (cmd !== "_runner" && cmd !== "mcp" && args.slice(1).some((a) => a === "--help" || a === "-h")) {
    printHelp();
    return;
  }

  if (cmd === "watch") {
    const parsed = parseArgs({ args: args.slice(1), allowPositionals: true,
      options: { once: { type: "boolean" }, bell: { type: "boolean" }, conversation: { type: "string" } } });
    if (parsed.positionals.length > 1) throw new Error("watch accepts at most one job_id");
    const code = await runWatch(config, parsed.positionals[0], registry,
      { once: parsed.values.once, bell: parsed.values.bell, conversationId: parsed.values.conversation });
    process.exitCode = code;
    return;
  }

  if (cmd === "takeover") {
    const parsed = parseArgs({ args: args.slice(1), allowPositionals: true,
      options: { conversation: { type: "string" } } });
    if (parsed.positionals.length > 1) throw new Error("takeover accepts at most one job_id");
    process.exitCode = runTakeover(config, parsed.positionals[0], parsed.values.conversation, registry);
    return;
  }

  if (cmd === "history") {
    const parsed = parseArgs({ args: args.slice(1), options: {
      conversation: { type: "string" }, limit: { type: "string" }, offset: { type: "string" }, json: { type: "boolean" },
    } });
    const limit = parsed.values.limit === undefined ? 20 : Number(parsed.values.limit);
    const offset = parsed.values.offset === undefined ? 0 : Number(parsed.values.offset);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("history requires --limit 1..200 and a nonnegative --offset");
    }
    process.exitCode = runHistory(config, { conversationId: parsed.values.conversation, limit, offset, json: parsed.values.json });
    return;
  }

  if (cmd === "diff") {
    if (args.length !== 2 || args[1].startsWith("-")) throw new Error("Usage: commandcodex diff <job_id>");
    process.exitCode = runDiff(config, args[1]);
    return;
  }

  if (cmd === "gc") {
    const parsed = parseArgs({
      args: args.slice(1),
      options: { keep: { type: "string" }, days: { type: "string" }, "dry-run": { type: "boolean" } },
    });
    const keep = parsed.values.keep === undefined ? undefined : Number(parsed.values.keep);
    const days = parsed.values.days === undefined ? undefined : Number(parsed.values.days);
    if (keep !== undefined && (!Number.isSafeInteger(keep) || keep < 0)) {
      throw new Error("gc requires a non-negative integer for --keep");
    }
    if (days !== undefined && (!Number.isFinite(days) || days < 0)) {
      throw new Error("gc requires a non-negative number for --days");
    }
    process.exitCode = runGc(config, { keep, days, dryRun: parsed.values["dry-run"] });
    return;
  }

  if (cmd === "list") {
    if (args.length > 2) throw new Error("Usage: commandcodex list [limit]");
    const limit = args[1] === undefined ? 20 : Number(args[1]);
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("list requires a positive integer limit");
    }
    const code = runList(config, limit);
    process.exitCode = code;
    return;
  }

  if (cmd === "sessions") {
    const code = runSessions(config);
    process.exitCode = code;
    return;
  }

  if (cmd === "doctor") {
    const code = await runDoctor(config, registry);
    process.exitCode = code;
    return;
  }

  if (cmd === "use" || cmd === "presets") {
    process.exitCode = runConfigCli(config, [cmd, ...args.slice(1)]);
    return;
  }

  if (cmd === "config") {
    process.exitCode = runConfigCli(config, args.slice(1));
    return;
  }

  if (cmd === "handoff") {
    process.exitCode = await runHandoffCli(config, args.slice(1));
    return;
  }

  console.error(`Unknown subcommand: ${cmd}`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
