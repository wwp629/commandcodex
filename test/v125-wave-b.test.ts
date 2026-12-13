import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runWatch } from "../src/cli/watch.js";
import { inspectCodexConfig, loadConfig } from "../src/config.js";
import { buildCodexArgs, CodexExecDriver, resolveEffectiveCodexModel } from "../src/drivers/codex.js";
import { GenericExecDriver } from "../src/drivers/generic.js";
import { JsonlStreamParser } from "../src/drivers/jsonl-parser.js";
import { createBoundedLineReader } from "../src/drivers/process-group.js";
import { collectTurnChangedFiles, collectTurnPatch, collectWorkspaceSnapshot, findUnexpectedChangedFiles } from "../src/git/inspector.js";
import { RunStore } from "../src/store/run-store.js";
import type { DriverExitResult, WorkerRunRequest } from "../src/types.js";

function tempDir(t: TestContext): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-wave-b-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const request: WorkerRunRequest = {
  jobId: "wave-b", kind: "send", cwd: process.cwd(), prompt: "test",
  permissionMode: "inherit", extraArgs: [],
};
const resumed: WorkerRunRequest = {
  ...request, resume: true, sessionId: "paired",
  inheritedCodexConfig: { sandbox_mode: "workspace-write", approval_policy: "never" },
};

test("Codex top-level TOML reads quoted keys, escapes and granular approvals through to resume argv", (t) => {
  const dir = tempDir(t);
  const table = "{ reject = { sandbox_approval = true, mcp_elicitations = false } }";
  fs.writeFileSync(path.join(dir, "config.toml"), [
    '\uFEFFdeveloper_instructions = """', "[ignored.inside.string]", 'model = "wrong"', '"""',
    String.raw`"mo\u0064el" = "a\"b\\c\n\t\r\u03bb\U0001F642" # "ignored"`,
    "'sandbox_mode' = 'read-only'",
    '"model_reasoning_effort" = """high"""',
    "'approval_policy' = " + table + " # trailing comment",
    "profile = 'unused'", "[section]", "model = 'nested'",
  ].join("\n"));
  const { values } = inspectCodexConfig({ CODEX_HOME: dir });
  assert.deepEqual(values, {
    model: 'a"b\\c\n\t\rλ🙂', sandbox_mode: "read-only", model_reasoning_effort: "high", approval_policy: table,
  });
  const args = buildCodexArgs({ ...resumed, inheritedCodexConfig: values! });
  assert.deepEqual(args.slice(3, 7), ["-c", 'sandbox_mode="read-only"', "-c", "approval_policy=" + table]);
});

test("Codex TOML preserves literal and triple-quoted contents and balances only unquoted braces", (t) => {
  const dir = tempDir(t);
  const table = String.raw`{ reject = { '}' = "}\"#{", "other" = '{#}' } }`;
  for (const [literal, expected] of [
    ["'a\\n#b'", "a\\n#b"],
    ["'''can't\\t'''", "can't\\t"],
    [String.raw`"""a "b"\\c"""`, 'a "b"\\c'],
    [String.raw`"\b\f\x41\e" `, "\b\fA\x1b"],
  ]) {
    fs.writeFileSync(path.join(dir, "config.toml"),
      "model = " + literal + "\napproval_policy = " + table + " # }\n");
    assert.deepEqual(inspectCodexConfig({ CODEX_HOME: dir }).values, { model: expected, approval_policy: table });
  }
  fs.writeFileSync(path.join(dir, "config.toml"), 'approval_policy = { reject = { key = "}" }\nmodel = "present"\n');
  assert.deepEqual(inspectCodexConfig({ CODEX_HOME: dir }).values, { model: "present" });
});

test("Codex rejects structural flags and multiple CLI model selectors before spawning", () => {
  const driver = new CodexExecDriver(process.execPath);
  assert.deepEqual(driver.capabilities, {
    resume: true, readOnly: true, images: true, model: true, reasoningEffort: true,
    requireTurnCompleted: true, usageMode: "cumulative",
  });
  for (const base of [request, resumed]) {
    for (const flag of ["--help", "-h", "-hV", "--version", "-V", "-Vh", "--worktree", "--worktree=other", "--ephemeral"]) {
      assert.throws(() => buildCodexArgs({ ...base, extraArgs: [flag] }), { message: "Reserved structural extra_args flag: " + flag });
    }
    for (const modelArgs of [["-m", "chosen"], ["-m=chosen"], ["-mchosen"], ["--model", "chosen"], ["--model=chosen"]]) {
      for (const req of [
        { ...base, model: "explicit", extraArgs: modelArgs },
        { ...base, extraArgs: [...modelArgs, "--model=chosen"] },
      ]) {
        assert.throws(() => driver.validateRequest(req), /duplicate.*model/i);
        assert.throws(() => driver.start(req, { onStdoutLine() {}, onStderrChunk() {}, onExit() {} }), /duplicate.*model/i);
      }
    }
  }
});

test("attached model and config options retain their values and override the matching defaults", (t) => {
  const dir = tempDir(t);
  const env = { CODEX_HOME: dir };
  fs.writeFileSync(path.join(dir, "config.toml"), 'model = "base"\n');
  for (const selector of ["-mchosen", '-cmodel="chosen"']) {
    assert.equal(resolveEffectiveCodexModel(undefined, [selector], env), "chosen");
    assert.ok(buildCodexArgs({ ...resumed, extraArgs: [selector] }).includes(selector));
  }
  assert.equal(resolveEffectiveCodexModel(undefined, ["-mfirst", "-cmodel='last'"], env), "last");
  assert.equal(resolveEffectiveCodexModel(undefined, ["-cmodel='first'", "-mlast"], env), "last");
  assert.equal(resolveEffectiveCodexModel(undefined, ["-cmodel_reasoning_effort='high'"], env), "base");
  const overrides = ['-csandbox_mode="read-only"', '-capproval_policy="on-request"'];
  const args = buildCodexArgs({ ...resumed, model: "chosen", extraArgs: ["-cmodel='other'", ...overrides] });
  for (const override of overrides) assert.ok(args.includes(override));
  assert.ok(!args.includes('approval_policy="never"'));
  assert.ok(!args.includes('sandbox_mode="workspace-write"'));
  assert.ok(args.includes("-cmodel='other'"));
});

test("profile selectors and --ignore-user-config suppress base model and permission restoration", (t) => {
  const env = { CODEX_HOME: tempDir(t) };
  fs.writeFileSync(path.join(env.CODEX_HOME, "config.toml"), 'model = "base"\n');
  for (const extraArgs of [
    ["--ignore-user-config"], ["-p", "audit"], ["--profile", "audit"], ["--profile=audit"], ["-paudit"], ["-p=audit"],
  ]) {
    assert.equal(resolveEffectiveCodexModel(undefined, extraArgs, env), undefined);
    assert.equal(resolveEffectiveCodexModel(undefined, [...extraArgs, "-mchosen"], env), "chosen");
    assert.equal(resolveEffectiveCodexModel(undefined, [...extraArgs, '-cmodel="chosen"'], env), "chosen");
    assert.equal(resolveEffectiveCodexModel("explicit", extraArgs, env), "explicit");
    const args = buildCodexArgs({ ...resumed, extraArgs });
    assert.ok(!args.includes('approval_policy="never"'));
    assert.ok(!args.includes('sandbox_mode="workspace-write"'));
  }
});

test("Codex 0.174 approval, profile and sandbox options occupy their accepted subcommand positions", () => {
  const other = ["--skip-git-repo-check", "-mchosen", "-cmodel_reasoning_effort='high'"];
  for (const [approval, profile, sandbox] of [
    [["-a", "never"], ["-p", "audit"], ["-s", "read-only"]],
    [["--ask-for-approval", "never"], ["--profile", "audit"], ["--sandbox", "read-only"]],
    [["--ask-for-approval=never"], ["--profile=audit"], ["--sandbox=read-only"]],
    [["-anever"], ["-paudit"], ["-sread-only"]],
    [["-a=never"], ["-p=audit"], ["-s=read-only"]],
  ]) {
    const extraArgs = [...other, ...profile, ...approval, ...sandbox];
    assert.deepEqual(buildCodexArgs({ ...resumed, extraArgs }), [
      ...approval, "exec", ...profile, ...sandbox, "resume", "--json", ...other, "paired", "-",
    ]);
    assert.deepEqual(buildCodexArgs({ ...request, extraArgs }), [
      ...approval, "exec", "--json", ...other, ...profile, ...sandbox, "-",
    ]);
  }
});

test("bounded lines report actual clipping once, including at chunk and UTF-8 boundaries", () => {
  const lines: [string, boolean][] = [];
  const reader = createBoundedLineReader((line, truncated) => lines.push([line, truncated]), 4);
  reader.push("1234");
  reader.push("\n1234");
  reader.push("56");
  reader.push("78\nok\r\n");
  reader.push("123🙂");
  reader.flush();
  reader.push("last");
  reader.flush();
  assert.deepEqual(lines, [
    ["1234", false], ["1234...(line truncated)", true], ["ok", false],
    ["123...(line truncated)", true], ["last", false],
  ]);
});

for (const name of ["codex", "generic"]) {
  test(name + " signals each clipped line before delivering its prefix", async (t) => {
    const limit = 64;
    const dir = tempDir(t);
    const bin = path.join(dir, "lines.mjs");
    fs.writeFileSync(bin, [
      "#!/usr/bin/env node",
      "const limit = Number(process.env.LINE_BYTES);",
      'process.stdout.write("x".repeat(limit) + "\\n" + "y".repeat(limit + 1) + "\\nafter\\n");',
    ].join("\n"), { mode: 0o755 });
    const driver = name === "codex" ? new CodexExecDriver(bin, limit) : new GenericExecDriver({ name, command: bin }, limit);
    const calls: (number | string | boolean | undefined)[] = [];
    const result = await new Promise<DriverExitResult>((resolve) => {
      driver.start({ ...request, cwd: dir, env: { ...process.env, LINE_BYTES: String(limit) } }, {
        onLineTruncated: () => calls.push("truncated"),
        onStdoutLine: (line, truncated) => calls.push(line.length, line.slice(-19), truncated),
        onStderrChunk() {}, onExit: resolve,
      });
    });
    assert.equal(result.exitCode, 0, result.error);
    assert.deepEqual(calls, [limit, "x".repeat(19), false, "truncated", limit + 19, "...(line truncated)", true, 5, "after", false]);
  });
}

test("only turn.completed signals completion and structured replies take priority over fallback text", () => {
  const parser = new JsonlStreamParser();
  parser.parseLine('{"type":"turn.started"}');
  assert.equal(parser.getSnapshot().turnCompleted, false);
  parser.parseLine('{"type":"future.notice","text":"initial fallback"}');
  parser.parseLine('{"type":"other.notice","message":"fallback reply"}');
  assert.equal(parser.getSnapshot().lastAgentMessage, "fallback reply");
  for (const type of ["agent_message", "assistant_message", "message"]) {
    parser.parseLine(JSON.stringify({ type: "item.completed", item: { type, text: type } }));
    const notice = parser.parseLine('{"type":"future.notice","message":"diagnostic"}');
    assert.equal(notice.kind, "unknown");
    assert.equal(notice.text, "diagnostic");
    assert.equal(parser.getSnapshot().lastAgentMessage, type);
  }
  parser.parseLine('{"type":"turn.failed","message":"failed"}');
  assert.equal(parser.getSnapshot().turnCompleted, false);
  parser.parseLine('{"type":"turn.completed"}');
  assert.equal(parser.getSnapshot().turnCompleted, true);
  assert.equal(parser.getSnapshot().turnFailed, true);
});

const mcpItem = { id: "call-1", type: "mcp_tool_call", server: "docs", tool: "lookup" };
const mcpEvents = [
  { type: "item.started", item: { ...mcpItem, status: "in_progress", arguments: { query: "a" } } },
  { type: "item.completed", item: { ...mcpItem, status: "completed", result: { content: [] }, error: null } },
  { type: "item.completed", item: { ...mcpItem, id: "call-2", status: "failed", error: { message: "unavailable" } } },
];

test("MCP lifecycle retains tool identity, outcome and diagnostics without recording a turn failure", () => {
  const parser = new JsonlStreamParser();
  const events = mcpEvents.map((raw) => parser.parseLine(JSON.stringify(raw)));
  assert.deepEqual(events.map(({ kind, itemId, tool, text, status }) => [kind, itemId, tool, text, status]), [
    ["mcp_tool_call", "call-1", "docs/lookup", undefined, "in_progress"],
    ["mcp_tool_call", "call-1", "docs/lookup", undefined, "completed"],
    ["mcp_tool_call", "call-2", "docs/lookup", "unavailable", "failed"],
  ]);
  assert.deepEqual(parser.getSnapshot().recentActivity, [
    "mcp: docs/lookup", "mcp: docs/lookup (ok)", "mcp failed: docs/lookup: unavailable",
  ]);
  for (const [item, label, outcome] of [
    [{ server: "docs", name: "search", error: "offline" }, "docs/search", "failed"],
    [{ name: "search", status: "completed" }, "search", "completed"],
    [{ server: "docs", status: "error" }, "docs", "failed"],
    [{}, "mcp_tool", "item.updated"],
  ] as const) {
    const event = parser.parseLine(JSON.stringify({ type: "item.updated", item: { type: "mcp_tool_call", ...item } }));
    assert.equal(event.tool, label);
    assert.equal(event.status, outcome);
  }
  assert.deepEqual(parser.getSnapshot().errors, []);
  assert.equal(parser.getSnapshot().turnFailed, false);
});

test("watch replays MCP calls in yellow and failures in red", async (t) => {
  const dir = tempDir(t);
  const config = loadConfig({ COMMANDCODEX_HOME: dir });
  const store = new RunStore(config.runsDir);
  const now = new Date().toISOString();
  store.createRun({
    job_id: "watch-mcp", kind: "send", worker: "codex", cwd: dir, status: "completed",
    permission_mode: "inherit", read_only: false, turn_number: 1, created_at: now, updated_at: now,
  }, "test");
  for (const event of mcpEvents) store.appendEventLine("watch-mcp", JSON.stringify(event));
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  t.after(() => {
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else Reflect.deleteProperty(process.stdout, "isTTY");
  });
  const log = t.mock.method(console, "log", () => {});
  assert.equal(await runWatch(config, "watch-mcp", undefined, { once: true }), 0);
  const lines = log.mock.calls.map((call) => call.arguments[0]);
  assert.deepEqual(lines.filter((line: string) => line.includes("[mcp]")), [
    "\x1b[33m[mcp] docs/lookup (in_progress)\x1b[0m",
    "\x1b[33m[mcp] docs/lookup (completed)\x1b[0m",
    "\x1b[31m[mcp] docs/lookup (failed): unavailable\x1b[0m",
  ]);
});

test("absolute allowed_paths use the repository root, including when the worker cwd is nested", (t) => {
  const root = tempDir(t);
  const outside = root + "-sibling/file";
  const files = ["packages/app/src/index", "shared/lib", "..metadata/file", "shared-old/lib", outside];
  const allowed = ["src", path.join(root, "shared"), path.join(root, "..metadata"), outside];
  assert.deepEqual(findUnexpectedChangedFiles(files, allowed, "packages/app", root), [outside, "shared-old/lib"].sort());
  assert.deepEqual(findUnexpectedChangedFiles(files, [root], "packages/app", root), [outside]);
  assert.deepEqual(findUnexpectedChangedFiles(files, [outside], "", root), [...files].sort());
  assert.deepEqual(findUnexpectedChangedFiles(files, [path.join(root, "shared")]), [...files].sort());
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function commit(cwd: string): void {
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.name=test", "-c", "user.email=test@local", "-c", "commit.gpgsign=false", "commit", "-qm", "snapshot");
}

test("an unborn repo's first commit contributes its entire tree, and missing Git refs return their diagnostics", async (t) => {
  const dir = tempDir(t);
  git(dir, "init", "-q");
  const before = await collectWorkspaceSnapshot(dir);
  assert.equal(before.baseline, undefined);
  fs.mkdirSync(path.join(dir, "nested"));
  fs.writeFileSync(path.join(dir, "nested", "a\nb"), "first\n");
  fs.writeFileSync(path.join(dir, "other"), "second\n");
  commit(dir);
  fs.writeFileSync(path.join(dir, "new untracked"), "third\n");
  const after = await collectWorkspaceSnapshot(dir);
  const errors: string[] = [];
  assert.deepEqual(await collectTurnChangedFiles(before, after, errors), ["nested/a\nb", "new untracked", "other"]);
  assert.deepEqual(errors, []);
  const absent = "0".repeat(40);
  assert.equal(await collectTurnChangedFiles({ ...before, baseline: absent }, after, errors), undefined);
  assert.equal(await collectTurnChangedFiles(before, { ...after, head: absent }, errors), undefined);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /git diff .*0000/);
  assert.match(errors[1], /git ls-tree .*0000/);
});

test("tracked and untracked patches fit at the exact byte budget and truncate one byte below it", async (t) => {
  const dir = tempDir(t);
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "tracked"), "before\n");
  commit(dir);
  const head = git(dir, "rev-parse", "HEAD").trim();
  fs.appendFileSync(path.join(dir, "tracked"), "新🙂\n".repeat(10000));
  fs.writeFileSync(path.join(dir, "new"), "added\n");
  for (const files of [["tracked"], ["new"], ["tracked", "new"], ["tracked", "missing"]]) {
    const full = await collectTurnPatch(dir, head, files);
    assert.match(full, /diff --git/);
    assert.doesNotMatch(full, /truncated/);
    const bytes = Buffer.byteLength(full);
    assert.equal(await collectTurnPatch(dir, head, files, bytes), full);
    const short = await collectTurnPatch(dir, head, files, bytes - 1);
    assert.match(short, /truncated/);
    assert.ok(Buffer.byteLength(short) <= bytes - 1);
  }
});
