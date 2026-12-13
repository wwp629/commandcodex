import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { inspectCodexConfig, loadConfig, parseExtraArgs } from "../src/config.js";
import { DriverRegistry } from "../src/drivers/driver.js";
import { collectCommittedDiffFiles, collectFullDiff, collectTurnPatch, findUnexpectedChangedFiles } from "../src/git/inspector.js";
import { activityFields } from "../src/jobs/activity.js";
import { JobManager } from "../src/jobs/manager.js";
import { createMcpServer } from "../src/mcp/server.js";
import { BindingStore } from "../src/store/binding-store.js";
import { historyRow, RunStore, safeSliceHead, safeSliceTail, truncateHead, truncateHeadAtBoundary, truncateTail } from "../src/store/run-store.js";
import type { DriverCallbacks, JobBrief, JobMeta } from "../src/types.js";

function tempDir(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-wave2-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t: TestContext) {
  const dir = tempDir(t);
  const config = loadConfig({ COMMANDCODEX_HOME: dir, COMMANDCODEX_WAIT_DIR: path.join(dir, "wait") });
  const store = new RunStore(config.runsDir);
  const now = new Date().toISOString();
  const meta: JobMeta = {
    job_id: "job", worker: "codex", kind: "send", cwd: dir, status: "completed", conversation_id: "pair",
    permission_mode: "inherit", turn_number: 1, read_only: false, created_at: now, updated_at: now,
  };
  store.createRun(meta, "test prompt");
  const registry = new DriverRegistry();
  const manager = new JobManager(config, store, new BindingStore(config.bindingsFile), registry, { skipOrphanScan: true });
  t.after(() => manager.shutdown(0));
  return { dir, store, meta, manager, registry };
}

function repo(t: TestContext) {
  const cwd = tempDir(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD").trim();
  };
  return { cwd, git, commit };
}

function assertUnicode(text: string) {
  assert.equal(Buffer.from(text, "utf8").toString("utf8"), text);
}

test("head, tail, activity, and history clips keep complete surrogate pairs", () => {
  assert.equal(safeSliceHead("a🙂b", 2), "a");
  assert.equal(safeSliceHead("a🙂b", 3), "a🙂");
  assert.equal(safeSliceTail("a🙂b", 2), "b");
  assert.equal(safeSliceTail("a🙂b", 3), "🙂b");
  assert.equal(safeSliceHead("🙂", 1), "");
  assert.equal(safeSliceTail("🙂", 1), "");
  assert.equal(safeSliceTail("🙂", 0), "");
  assert.deepEqual(truncateHead("a🙂b", 2), { content: "a", truncated: true });
  assert.deepEqual(truncateTail("a🙂b", 2), { content: "b", truncated: true });
  const created_at = new Date().toISOString();
  const meta = { created_at, current_activity: "x".repeat(116) + "🙂 more" } as JobMeta;
  assert.equal(activityFields(meta).current_activity, "x".repeat(116) + "...");
  const preview = historyRow(meta, { last_message: "x".repeat(236) + "🙂 long\nmessage" } as JobBrief);
  assert.equal(preview.last_message_preview, "x".repeat(236) + "...");
});

test("Markdown clipping closes long fences and keeps complete table rows", () => {
  const ticks = String.fromCharCode(96).repeat(4);
  const longPrefix = "A".repeat(80);
  const open = ticks + "ts\n" + "const data = '🙂';\n".repeat(25);
  assert.deepEqual(truncateHeadAtBoundary(longPrefix + "\n" + open, 160), {
    content: longPrefix, truncated: true,
  });
  const fence = truncateHeadAtBoundary("~~~sh\n" + "echo 🙂\n".repeat(50), 80);
  assert.match(fence.content, /^~~~sh\necho 🙂/);
  assert.match(fence.content, /\necho 🙂\n~~~$/);
  assert.ok(fence.content.length <= 80);
  assertUnicode(fence.content);
  assert.equal(truncateHeadAtBoundary(open, 3).content, "");

  const header = "| Case | Output |\n| --- | :---: |\n";
  const table = header + "| first | " + "x".repeat(120) + " |\n| second | done |";
  assert.equal(truncateHeadAtBoundary("Before table\n" + table, 63).content, "Before table");
  const first = header + "| first | done |";
  assert.equal(truncateHeadAtBoundary(first + "\n| second | " + "x".repeat(120), first.length + 10).content, first);
  const afterTable = truncateHeadAtBoundary(first + "\n~~~a|b\n" + "code\n".repeat(50), 160);
  assert.match(afterTable.content, /\n~~~a\|b\n[\s\S]*\n~~~$/);

  const link = "[guide](https://example.test/" + "a".repeat(60) + ")";
  assert.equal(truncateHeadAtBoundary(link, 40).content, link.slice(0, 40));
  assert.equal(truncateHeadAtBoundary("See " + link, 40).content, "See");
});

test("worker_inspect paginates replies and summary fragments and rejects mismatched conversations", async (t) => {
  const { store, meta, manager } = fixture(t);
  const reply = "a".repeat(19_999) + "🙂" + "next-line\n".repeat(10_000) + "last";
  store.writeLastMessage(meta.job_id, reply);
  store.writeSummary(meta.job_id, { ...meta, duration_ms: 0, last_message: reply, watch_command: "", artifacts_dir: "" });
  const server = createMcpServer(manager);
  const client = new Client({ name: "wave2", version: "2" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  t.after(async () => { await client.close(); await server.close(); });
  const inspect = async (section: string, options: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: "worker_inspect", arguments: {
      job_id: meta.job_id, conversation_id: " pair ", section, ...options,
    } });
    return { isError: result.isError, value: JSON.parse((result.content as { text: string }[])[0].text) };
  };
  let offset = 0, joined = "";
  do {
    const { isError, value } = await inspect("last_message", { offset });
    assert.notEqual(isError, true);
    assert.equal(value.total_chars, reply.length);
    assert.equal(value.offset, offset);
    assert.equal(value.returned_chars, value.content.length);
    assert.ok(value.returned_chars <= 20_000);
    assertUnicode(value.content);
    if (offset === 0) assert.equal(value.next_offset, 19_999);
    if (value.truncated) assert.equal(value.next_offset, offset + value.returned_chars);
    joined += value.content;
    offset = value.next_offset ?? 0;
  } while (offset);
  assert.equal(joined, reply);
  const middle = (await inspect("last_message", { offset: 20_000, max_chars: 200_000 })).value;
  assert.equal(middle.offset, 20_001);
  assert.equal(middle.content, reply.slice(20_001));
  assert.equal(middle.truncated, false);
  const rejectedLimit = await client.callTool({ name: "worker_inspect", arguments: {
    job_id: meta.job_id, section: "last_message", max_chars: 200_001,
  } });
  assert.equal(rejectedLimit.isError, true);
  const summary = (await inspect("summary", { max_chars: 500 })).value;
  assert.equal(summary.partial_json, true);
  assert.equal(summary.next_offset, 500);
  assert.throws(() => JSON.parse(summary.content));
  const suffix = (await inspect("summary", { offset: summary.total_chars - 500 })).value;
  assert.equal(suffix.truncated, false);
  assert.equal(suffix.partial_json, true);
  const missing = (await inspect("reasoning", { offset: 15 })).value;
  assert.deepEqual([missing.total_chars, missing.offset, missing.returned_chars, missing.truncated], [0, 0, 0, false]);
  for (const section of ["last_message", "diff", "failed_commands"]) {
    const foreign = await inspect(section, { conversation_id: "other" });
    assert.equal(foreign.isError, true);
    assert.match(foreign.value.error, /belongs to a different conversation/);
  }
});

test("newline-free stderr and oversized standalone events return safe previews", (t) => {
  const { store, meta } = fixture(t);
  const stderr = "x" + "🙂".repeat(20_480) + "!";
  fs.writeFileSync(store.artifactPath(meta.job_id, "stderr.log"), stderr);
  const diagnostic = store.readArtifact(meta.job_id, "stderr", { maxChars: 500 });
  assert.equal(diagnostic.truncated, true);
  assert.equal(diagnostic.content, safeSliceTail(stderr, 500));
  assertUnicode(diagnostic.content);
  assert.equal(diagnostic.offset, diagnostic.total_chars - diagnostic.returned_chars);
  const event = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "🙂".repeat(35_000) } });
  const file = store.artifactPath(meta.job_id, "events.jsonl");
  for (const end of ["", "\n"]) {
    fs.writeFileSync(file, '{"previous":"discard"}\n' + event + end);
    const page = store.readArtifact(meta.job_id, "events", { maxChars: 500 });
    assert.equal(page.truncated, true);
    assert.equal(page.returned_chars, page.content.length);
    assert.ok(page.returned_chars <= 500);
    assert.match(page.content, /^\{"type":"item\.completed"/);
    assert.match(page.content, /\.\.\.\(event line truncated\)$/);
    assertUnicode(page.content);
  }
});

test("events retain a bounded critical tail and honor it after reopening the store", (t) => {
  const { store, meta } = fixture(t);
  assert.equal(store.maxLogBytes, 50 * 1024 * 1024);
  const bounded = new RunStore(store.runsDir, 128);
  const { job_id: jobId } = meta;
  const first = { type: "thread.started", thread_id: "session", extra: "x".repeat(200) };
  assert.equal(bounded.appendEventLine(jobId, JSON.stringify(first)).truncated, true);
  const big = { type: "item.completed", item: { type: "agent_message", text: "x".repeat(200 * 1024) } };
  bounded.appendEventLine(jobId, JSON.stringify(big));
  const restarted = new RunStore(store.runsDir, 128);
  restarted.appendEventLine(jobId, JSON.stringify({ type: "error", message: "y".repeat(64 * 1024) }));
  restarted.appendEventLine(jobId, '{"type":"item.completed","item":{"type":"command_execution"}}');
  restarted.appendEventLine(jobId, '{"type":"turn.completed"}');
  const reply = { type: "item.completed", item: { type: "assistant_message", text: "Final reply" } };
  restarted.appendEventLine(jobId, JSON.stringify(reply));
  const file = restarted.artifactPath(jobId, "events.jsonl");
  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines, [
    { type: "warning", message: "...(log truncated at 128 bytes)" },
    first, big, { type: "turn.completed" }, reply,
  ]);
  const tail = restarted.readArtifact(jobId, "events", { maxChars: 500 });
  assert.match(tail.content, /turn\.completed/);
  assert.match(tail.content, /Final reply/);
});

test("RunStore removes temporary artifact files after a failed rename", (t) => {
  const { store, meta } = fixture(t);
  store.writeLastMessage(meta.job_id, "previous");
  const file = store.artifactPath(meta.job_id, "last-message.md");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === file) throw new Error("rename failed");
    rename(from, to);
  });
  assert.throws(() => store.writeLastMessage(meta.job_id, "next"), /rename failed/);
  assert.equal(fs.readFileSync(file, "utf8"), "previous");
  assert.ok(!fs.readdirSync(store.runDir(meta.job_id)).some((name) => name.endsWith(".tmp")));
});

test("failed_commands accepts argv and reports count, output, and escaped-size omissions", async (t) => {
  const { store, meta, manager } = fixture(t);
  const file = store.artifactPath(meta.job_id, "events.jsonl");
  const entry = (id: number, output = "failed", cmd = ["npm", "test", String(id)]) =>
    JSON.stringify({ type: "item.completed", item: { id: String(id), type: "command_execution", cmd, exit_code: 1, output } }) + "\n";
  const inspect = async (maxChars = 20_000) => (await manager.inspect(meta.job_id, "failed_commands", { maxChars })) as {
    count: number; truncated: boolean; commands: { command: string; output_tail: string }[];
  };
  fs.writeFileSync(file, Array.from({ length: 20 }, (_, i) => entry(i)).join(""));
  assert.equal((await inspect()).truncated, false);
  fs.appendFileSync(file, entry(20));
  const recent = await inspect();
  assert.equal(recent.count, 20);
  assert.equal(recent.commands[0].command, "npm test 1");
  assert.equal(recent.commands.at(-1)?.command, "npm test 20");
  assert.equal(recent.truncated, true);

  const large = "x".repeat(3_000) + "🙂".repeat(500) + "end";
  fs.writeFileSync(file, entry(20, large));
  const single = await inspect();
  assert.equal(single.count, 1);
  assert.equal(single.truncated, true);
  assert.equal(single.commands[0].output_tail, safeSliceTail(large, 4_000));

  const escaped = "\\\n\"🙂".repeat(700);
  fs.writeFileSync(file, entry(20, escaped));
  const clipped = await inspect(500);
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.commands[0].command, "npm test 20");
  assert.ok(escaped.endsWith(clipped.commands[0].output_tail));
  assertUnicode(clipped.commands[0].output_tail);
  assert.ok(JSON.stringify(clipped.commands).length >= 498 && JSON.stringify(clipped.commands).length <= 500);
  fs.writeFileSync(file, entry(20, "clipped first", [escaped]));
  const command = await inspect(500);
  assert.ok(escaped.startsWith(command.commands[0].command));
  assertUnicode(command.commands[0].command);
  assert.equal(command.commands[0].output_tail, "");
  assert.ok(JSON.stringify(command.commands).length <= 500);
});

test("failed_commands reads at most 4 MiB from the end of the log", async (t) => {
  const { store, meta, manager } = fixture(t);
  const file = store.artifactPath(meta.job_id, "events.jsonl");
  const failure = (command: string) => JSON.stringify({ item: { command, exit_code: 1 } }) + "\n";
  fs.writeFileSync(file, failure("outside window") + "x".repeat(4 * 1024 * 1024) + "\n" + failure("inside window"));
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: BufferEncoding) => {
    assert.notEqual(target, file);
    return read(target, options);
  });
  const range = t.mock.method(fs, "readSync");
  const result = await manager.inspect(meta.job_id, "failed_commands");
  assert.equal(result.truncated, true);
  assert.deepEqual(result.commands, [{ command: "inside window", exit_code: 1, output_tail: "" }]);
  const requested = range.mock.calls.map((call) => {
    const args: readonly unknown[] = call.arguments;
    return Number(args[3]);
  });
  assert.equal(requested.reduce((total, bytes) => total + bytes, 0), 4 * 1024 * 1024);
  assert.ok(requested.every((bytes) => bytes <= 64 * 1024));
});

test("truncated turn patches retain valid hunks and complete mode and binary sections", async (t) => {
  const { cwd, git, commit } = repo(t);
  git("config", "core.filemode", "true");
  const rows = Array.from({ length: 80 }, (_, i) => "row " + i);
  fs.writeFileSync(path.join(cwd, "a-mode"), "original\n");
  fs.writeFileSync(path.join(cwd, "b-binary"), Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(path.join(cwd, "c-text"), rows.join("\n") + "\n");
  const baseline = commit();
  fs.chmodSync(path.join(cwd, "a-mode"), 0o755);
  fs.writeFileSync(path.join(cwd, "b-binary"), Buffer.from([0, 9, 8, 7]));
  rows[4] = "first hunk 🙂";
  rows[71] = "long last hunk " + "日本語🙂".repeat(1_000);
  fs.writeFileSync(path.join(cwd, "c-text"), rows.join("\n") + "\n");
  const files = ["a-mode", "b-binary", "c-text"];
  const full = await collectTurnPatch(cwd, baseline, files);
  const hunks = [...full.matchAll(/^@@ /gm)];
  assert.equal(hunks.length, 2);
  const budget = Buffer.byteLength(full.slice(0, hunks[1].index + 150));
  const patch = await collectTurnPatch(cwd, baseline, files, budget);
  assert.ok(Buffer.byteLength(patch) <= budget);
  assert.match(patch, /turn diff truncated/);
  assert.match(patch, /\+first hunk 🙂/);
  assert.doesNotMatch(patch, /long last hunk/);
  const stat = spawnSync("git", ["apply", "--stat", "-"], { cwd, input: patch, encoding: "utf8" });
  assert.equal(stat.status, 0, stat.stderr);
  assert.match(stat.stdout, /3 files changed/);
  fs.writeFileSync(path.join(cwd, "large"), "line\n".repeat(120_000));
  const large = await collectTurnPatch(cwd, baseline, ["large"]);
  assert.ok(Buffer.byteLength(large) > 512 * 1024);
  assert.doesNotMatch(large, /truncated/);
});

test("live diff limits changed paths, paginates its body, and places Git errors first", async (t) => {
  const { cwd, git, commit } = repo(t);
  fs.writeFileSync(path.join(cwd, "tracked"), "original\n");
  commit();
  fs.writeFileSync(path.join(cwd, "tracked"), "next🙂\n".repeat(200));
  for (let i = 0; i < 61; i++) fs.writeFileSync(path.join(cwd, "file-" + String(i).padStart(2, "0")), "");
  const full = await collectFullDiff(cwd, 200_000);
  const [header] = full.content.split("\n\n");
  assert.equal(header.split("\n").filter((line) => line.startsWith('"')).length, 50);
  assert.match(header, /\.\.\. \(\+12 more files\)/);
  assert.match(full.content, /diff --git a\/tracked b\/tracked/);
  let joined = "", offset = 0;
  do {
    const page = await collectFullDiff(cwd, 500, offset);
    assert.equal(page.offset, offset);
    assert.equal(page.total_chars, full.content.length);
    assert.equal(page.returned_chars, page.content.length);
    assertUnicode(page.content);
    joined += page.content;
    offset = page.next_offset ?? 0;
  } while (offset);
  assert.equal(joined, full.content);

  git("config", "diff.external", "false");
  const failed = await collectFullDiff(cwd);
  assert.match(failed.error ?? "", /external diff died/);
  assert.match(failed.content, /\+12 more files\)\n\n\[git error\][\s\S]*\(no tracked diff\)$/);
});

test("the finalized workspace diff stat reserves space for its notice and keeps complete rows", async (t) => {
  const { manager, registry } = fixture(t);
  const { cwd, commit } = repo(t);
  const files = Array.from({ length: 45 }, (_, i) => "changed-file-with-a-long-name-" + i);
  for (const file of files) fs.writeFileSync(path.join(cwd, file), "before\n");
  commit();
  let callbacks!: DriverCallbacks;
  registry.register({
    name: "fixture",
    start(_request, cb) { callbacks = cb; return { pid: undefined, cancel() {} }; },
    checkHealth: async () => ({ worker: "fixture", ok: true }),
    takeoverCommand: () => "",
  });
  const run = await manager.send({ cwd, worker: "fixture", message: "update files", async: true });
  for (const file of files) fs.writeFileSync(path.join(cwd, file), "after\n");
  callbacks.onExit({ exitCode: 0, signal: null });
  const result = await manager.wait(run.job_id, 5);
  const text = result.git_evidence?.diff_stat ?? "";
  assert.ok(text.length <= 1500);
  const rows = text.split("\n");
  assert.equal(rows.pop(), "...(truncated; inspect diff for full details)");
  assert.ok(rows.length > 0 && rows.every((row) => /\|\s+2 \+-$/.test(row)));
});

test("committed diff names are NUL-safe and path rules preserve POSIX backslashes", async (t) => {
  const { cwd, commit } = repo(t);
  fs.writeFileSync(path.join(cwd, "a"), "old\n");
  const before = commit();
  fs.writeFileSync(path.join(cwd, "a"), "new\n");
  fs.writeFileSync(path.join(cwd, "b file"), "new\n");
  const after = commit();
  assert.deepEqual(await collectCommittedDiffFiles(cwd, before, after), ["a", "b file"]);
  assert.deepEqual(await collectCommittedDiffFiles(cwd, before, after, 1), ["a"]);
  assert.deepEqual(await collectCommittedDiffFiles(cwd, "not-a-revision", after), []);
  if (process.platform !== "win32") {
    const literal = "src\\stray.ts";
    assert.deepEqual(findUnexpectedChangedFiles([literal, "src/real.ts"], ["src"]), [literal]);
    assert.deepEqual(findUnexpectedChangedFiles([literal, "src/real.ts"], [literal]), ["src/real.ts"]);
  }
});

test("run order follows sequence through clock rollback and dates for legacy runs", (t) => {
  const { store, meta } = fixture(t);
  store.writeMeta({ ...meta, job_id: "later", timeline_sequence: 3, created_at: "2026-04-01T10:08:00Z" });
  store.writeMeta({ ...meta, job_id: "earlier", timeline_sequence: 2, created_at: "2026-04-01T10:09:00Z" });
  assert.deepEqual(store.queryRuns({ limit: Infinity }).slice(0, 2).map((run) => run.job_id), ["later", "earlier"]);
  store.writeMeta({ ...meta, job_id: "legacy-a", timeline_sequence: undefined, created_at: "2026-03-01T10:00:00Z" });
  store.writeMeta({ ...meta, job_id: "legacy-b", timeline_sequence: undefined, created_at: "2026-03-02T10:00:00Z" });
  assert.deepEqual(store.queryRuns({ limit: Infinity }).slice(-2).map((run) => run.job_id), ["legacy-b", "legacy-a"]);
});

test("config preserves empty quoted argv tokens and TOML multiline continuations", (t) => {
  assert.deepEqual(parseExtraArgs('--output "" --json'), ["--output", "", "--json"]);
  assert.deepEqual(parseExtraArgs("'' a\"\" '' b\\ c"), ["", "a", "", "b c"]);
  const home = tempDir(t);
  fs.writeFileSync(path.join(home, "config.toml"), [
    'model = """', "gpt-\\", " \t", "  6\\", '  """',
    'sandbox_mode = """read-\\', '  only"""',
  ].join("\r\n"));
  assert.deepEqual(inspectCodexConfig({ CODEX_HOME: home }).values, { model: "gpt-6", sandbox_mode: "read-only" });
});
