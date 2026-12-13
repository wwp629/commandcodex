import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { RunStore, aggregateConversationUsage } from "../src/store/run-store.js";
import type { JobMeta } from "../src/types.js";

function createStore(t: TestContext, maxLogBytes = 4096): { store: RunStore; jobId: string } {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-store-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RunStore(dir, maxLogBytes);
  const jobId = "test-job";
  fs.mkdirSync(store.runDir(jobId));
  return { store, jobId };
}

test("RunStore caps each job and stream independently, preserves JSONL, and writes one marker", (t) => {
  const { store, jobId } = createStore(t, 64);
  const event = JSON.stringify({ text: "é".repeat(12) });
  const eventsFile = store.artifactPath(jobId, "events.jsonl");
  assert.deepEqual(store.appendEventLine(jobId, event), { truncated: false });
  assert.deepEqual(store.appendEventLine(jobId, event), { truncated: true });
  const events = fs.readFileSync(eventsFile, "utf8");
  const parsed = events.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(parsed[0], JSON.parse(event));
  assert.deepEqual(parsed[1], { type: "warning", message: "...(log truncated at 64 bytes)" });
  assert.equal(parsed.length, 2);
  assert.ok(Buffer.byteLength(events) <= 64 + Buffer.byteLength(JSON.stringify(parsed[1]) + "\n"));
  for (let i = 0; i < 10; i++) assert.deepEqual(store.appendEventLine(jobId, event), { truncated: true });
  assert.equal(fs.readFileSync(eventsFile, "utf8"), events);

  assert.deepEqual(store.appendStderr(jobId, "diagnostic\n"), { truncated: false });
  assert.deepEqual(store.appendStderr(jobId, "汉".repeat(100)), { truncated: true });
  const stderrFile = store.artifactPath(jobId, "stderr.log");
  const stderr = fs.readFileSync(stderrFile, "utf8");
  const marker = "...(log truncated at 64 bytes)\n";
  assert.ok(stderr.startsWith("diagnostic\n"));
  assert.equal(stderr.includes("�"), false);
  assert.equal(stderr.split(marker).length - 1, 1);
  assert.ok(Buffer.byteLength(stderr) <= 64 + 1 + Buffer.byteLength(marker));
  assert.deepEqual(store.appendStderr(jobId, "ignored"), { truncated: true });
  assert.equal(fs.readFileSync(stderrFile, "utf8"), stderr);

  fs.mkdirSync(store.runDir("another-job"));
  assert.deepEqual(store.appendStderr("another-job", "fresh"), { truncated: false });
});

test("RunStore marks streams as truncated when output exactly reaches the byte cap", (t) => {
  const event = '{"x":1}\n';
  const { store, jobId } = createStore(t, Buffer.byteLength(event));
  assert.deepEqual(store.appendEventLine(jobId, event), { truncated: true });
  const events = fs.readFileSync(store.artifactPath(jobId, "events.jsonl"), "utf8");
  assert.ok(events.startsWith(event));
  assert.equal(events.trimEnd().split("\n").length, 2);
  assert.deepEqual(store.appendStderr(jobId, "é".repeat(4)), { truncated: true });
  const stderr = fs.readFileSync(store.artifactPath(jobId, "stderr.log"), "utf8");
  assert.ok(stderr.startsWith("é".repeat(4) + "\n...(log truncated"));
});

test("RunStore initializes byte counts from existing files before appending", (t) => {
  const { store, jobId } = createStore(t, 50);
  const stderrFile = store.artifactPath(jobId, "stderr.log");
  fs.writeFileSync(stderrFile, "é".repeat(15)); // 30 bytes, not 15.
  assert.deepEqual(store.appendStderr(jobId, "x".repeat(30)), { truncated: true });
  assert.equal(fs.readFileSync(stderrFile, "utf8"),
    "é".repeat(15) + "x".repeat(20) + "\n...(log truncated at 50 bytes)\n");

  const eventsFile = store.artifactPath(jobId, "events.jsonl");
  const event = JSON.stringify({ value: "abc" }) + "\n";
  fs.writeFileSync(eventsFile, event.repeat(3)); // 48 bytes of 50-byte cap.
  assert.deepEqual(store.appendEventLine(jobId, event), { truncated: true });
  const events = fs.readFileSync(eventsFile, "utf8").trimEnd().split("\n");
  assert.equal(events.length, 4);
  assert.equal(JSON.parse(events[3]).type, "warning");
});

test("RunStore recognizes existing markers across restart even when a dropped event left unused bytes", (t) => {
  const { store, jobId } = createStore(t);
  const event = JSON.stringify({ text: "x".repeat(8192) });
  assert.deepEqual(store.appendEventLine(jobId, event), { truncated: true });
  assert.deepEqual(store.appendStderr(jobId, "x".repeat(8192)), { truncated: true });
  const files = ["events.jsonl", "stderr.log"] as const;
  const originals = files.map((file) => fs.readFileSync(store.artifactPath(jobId, file), "utf8"));
  assert.ok(Buffer.byteLength(originals[0]) < store.maxLogBytes);
  const restarted = new RunStore(store.runsDir, store.maxLogBytes);
  assert.deepEqual(restarted.appendEventLine(jobId, '{"new":true}'), { truncated: true });
  assert.deepEqual(restarted.appendStderr(jobId, "new output"), { truncated: true });
  assert.deepEqual(files.map((file) => fs.readFileSync(store.artifactPath(jobId, file), "utf8")), originals);
});

for (const section of ["events", "stderr"] as const) {
  test(`RunStore reads only the trailing byte window of ${section} and discards a partial UTF-8 line`, (t) => {
    const { store, jobId } = createStore(t);
    const file = store.artifactPath(jobId, section === "events" ? "events.jsonl" : "stderr.log");
    const prefix = JSON.stringify({ text: "中文🙂".repeat(20_000) }) + "\n";
    const tail = ["one", "two", "last 中文🙂"].map((text) => JSON.stringify({ text })).join("\n") + "\n";
    fs.writeFileSync(file, prefix + tail);
    const size = fs.statSync(file).size;
    const fullRead = t.mock.method(fs, "readFileSync", () => { throw new Error("log read must use a byte range"); });
    const rangeRead = t.mock.method(fs, "readSync");
    let artifact: ReturnType<RunStore["readArtifact"]>;
    try {
      artifact = store.readArtifact(jobId, section, { maxChars: 20_000 });
    } finally {
      fullRead.mock.restore();
      rangeRead.mock.restore();
    }
    assert.equal(artifact.content, tail);
    assert.equal(artifact.truncated, true); // Only the byte-window offset clipped content.
    assert.equal(artifact.file_path, file);
    assert.equal(fullRead.mock.callCount(), 0);
    const call: readonly unknown[] = rangeRead.mock.calls[0].arguments;
    assert.equal(Number(call[3]), 80_000);
    assert.equal(Number(call[4]), size - 80_000);
    assert.ok(artifact.content.split("\n").filter(Boolean).every((line) => JSON.parse(line)));
  });
}

test("RunStore combines byte-window, tailLines, and maxChars clipping without splitting JSON", (t) => {
  const { store, jobId } = createStore(t);
  const file = store.artifactPath(jobId, "events.jsonl");
  const lastLines = Array.from({ length: 5 }, (_, i) => JSON.stringify({ index: i, text: "汉".repeat(80) }) + "\n");
  fs.writeFileSync(file, JSON.stringify({ text: "x".repeat(100_000) }) + "\n" + lastLines.join(""));
  const maxChars = lastLines[4].length + 10;
  const artifact = store.readArtifact(jobId, "events", { tailLines: 3, maxChars });
  assert.equal(artifact.content, lastLines[4]);
  assert.ok(artifact.content.length <= maxChars);
  assert.equal(JSON.parse(artifact.content).index, 4);
  assert.equal(artifact.truncated, true);
});

test("RunStore tailLines counts actual lines, including files with a final newline", (t) => {
  const { store, jobId } = createStore(t);
  const file = store.artifactPath(jobId, "stderr.log");
  fs.writeFileSync(file, "first\nsecond\nlast\n");
  assert.deepEqual(store.readArtifact(jobId, "stderr", { tailLines: 1 }), {
    file_path: file, content: "last\n", truncated: true,
    total_chars: 18, offset: 13, returned_chars: 5,
  });
  assert.equal(store.readArtifact(jobId, "stderr", { tailLines: 3 }).truncated, false);
  fs.writeFileSync(file, "first\nsecond\nlast");
  assert.equal(store.readArtifact(jobId, "stderr", { tailLines: 2 }).content, "second\nlast");
  const clipped = store.readArtifact(jobId, "stderr", { maxChars: 4 });
  assert.equal(clipped.content, "last");
  assert.equal(clipped.truncated, true);
});

test("RunStore previews oversized unterminated lines whose start is outside the byte window", (t) => {
  const { store, jobId } = createStore(t);
  for (const section of ["events", "stderr"] as const) {
    fs.writeFileSync(store.artifactPath(jobId, section === "events" ? "events.jsonl" : "stderr.log"), "x".repeat(100_000));
    const artifact = store.readArtifact(jobId, section, { maxChars: 500 });
    assert.equal(artifact.content.length, 500);
    if (section === "events") assert.match(artifact.content, /^x+\.\.\.\(event line truncated\)$/);
    else assert.equal(artifact.content, "x".repeat(500));
    assert.equal(artifact.truncated, true);
  }
});

test("RunStore reports unclipped small artifacts and missing logs accurately", (t) => {
  const { store, jobId } = createStore(t);
  assert.equal(store.readArtifact(jobId, "events").truncated, false);
  store.appendEventLine(jobId, '{"ok":true}');
  assert.deepEqual(store.readArtifact(jobId, "events"), {
    file_path: store.artifactPath(jobId, "events.jsonl"), content: '{"ok":true}\n', truncated: false,
    total_chars: 12, offset: 0, returned_chars: 12,
  });
});

test("history filters before pagination and orders same-timestamp turns by persistent sequence", (t) => {
  const { store } = createStore(t);
  const created_at = "2026-11-28T01:02:03.000Z";
  const base: JobMeta = { job_id: "z-first", cwd: "/repo", worker: "codex", kind: "send", status: "failed",
    permission_mode: "inherit", turn_number: 1, read_only: false, conversation_id: "pair", created_at, updated_at: created_at };
  store.createRun(base, "first");
  store.createRun({ ...base, job_id: "a-second", kind: "review", status: "completed" }, "second");
  store.createRun({ ...base, job_id: "m-third", status: "cancelled", session_id: "rebound-session" }, "third");
  for (let i = 0; i < 5; i++) store.createRun({ ...base, job_id: `other-${i}`, conversation_id: "other" }, "other");
  const reloaded = new RunStore(store.runsDir);
  assert.deepEqual(reloaded.queryRuns({ conversationId: "pair", limit: 2 }).map((meta) => meta.job_id), ["m-third", "a-second"]);
  assert.deepEqual(reloaded.queryRuns({ conversationId: "pair", limit: 1, offset: 2 }).map((meta) => meta.job_id), ["z-first"]);
  assert.deepEqual(reloaded.queryRuns({ conversationId: "unknown" }), []);
  assert.deepEqual(reloaded.queryRuns({ conversationId: "pair", worker: "unavailable" }), []);
  assert.throws(() => store.runDir(".."), /Invalid job_id/);
});

test("usage aggregation deduplicates jobs, weights cache hits, separates sessions, and handles missing/zero usage", () => {
  const now = new Date().toISOString();
  const base: JobMeta = { job_id: "first", worker: "codex", kind: "send", status: "completed", cwd: "/repo",
    permission_mode: "workspace-write", turn_number: 1, read_only: false, created_at: now, updated_at: now, session_id: "one" };
  const first = { ...base, usage: { input_tokens: 100, cached_input_tokens: 90, output_tokens: 10 } };
  const second = { ...base, job_id: "second", session_id: "two", usage: { input_tokens: 900, cached_input_tokens: 0, output_tokens: 20 } };
  const totals = aggregateConversationUsage([first, second, first, { ...base, job_id: "missing" }]);
  assert.equal(totals.total_input_tokens, 1000);
  assert.equal(totals.total_output_tokens, 30);
  assert.equal(totals.cache_hit_rate, 0.09);
  assert.equal(totals.jobs_with_usage, 2);
  assert.equal(totals.jobs_missing_usage, 1);
  assert.equal(totals.by_session.one.cache_hit_rate, 0.9);
  assert.equal(totals.by_session.one.jobs, 2);
  assert.equal(totals.by_session.two.jobs, 1);
  const empty = aggregateConversationUsage([{ ...base, usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 } }]);
  assert.equal(empty.cache_hit_rate, null);
  assert.equal(empty.jobs_with_usage, 1);
  assert.equal(empty.by_session.one.cache_hit_rate, null);
  assert.ok(!JSON.stringify(aggregateConversationUsage([{ ...base, usage: { input_tokens: NaN, output_tokens: Infinity } }])).includes("NaN"));
});

test("reasoning and immutable turn patch artifacts support bounded inspection", (t) => {
  const { store, jobId } = createStore(t);
  store.writeReasoning(jobId, "Reasoning supplied by worker\n");
  store.writeTurnPatch(jobId, "--- a/file\n+++ b/file\n-old\n+new\n");
  assert.equal(store.readArtifact(jobId, "reasoning").content, "Reasoning supplied by worker\n");
  assert.match(store.readArtifact(jobId, "turn_diff").content, /\+new/);
  assert.equal(store.readArtifact(jobId, "reasoning", { maxChars: 8 }).truncated, true);
});
