import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { BindingStore } from "../src/store/binding-store.js";
import type { SessionBinding } from "../src/types.js";

test("BindingStore persists, lists newest-first, deletes, and recovers from corrupt JSON", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-bindings-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "bindings.json");
  const store = new BindingStore(filePath);

  assert.equal(store.get("conv-1"), undefined);
  assert.deepEqual(store.list(), []);

  const b1: SessionBinding = {
    conversation_id: "conv-1",
    worker: "codex",
    session_id: "sess-1",
    cwd: "/repo/a",
    turn_count: 1,
    last_job_id: "job-1",
    created_at: "2026-11-28T00:00:00.000Z",
    updated_at: "2026-11-28T00:00:00.000Z",
  };
  const b2: SessionBinding = {
    conversation_id: "conv-2",
    worker: "codex",
    session_id: "sess-2",
    cwd: "/repo/b",
    turn_count: 3,
    last_job_id: "job-2",
    created_at: "2026-11-28T00:01:00.000Z",
    updated_at: "2026-11-28T00:05:00.000Z",
  };

  store.set(b1);
  store.set(b2);

  // Fresh instance simulates process restart.
  const reloaded = new BindingStore(filePath);
  assert.deepEqual(reloaded.get("conv-1"), b1);
  assert.deepEqual(
    reloaded.list().map((b) => b.conversation_id),
    ["conv-2", "conv-1"],
  );

  assert.equal(reloaded.delete("conv-1"), true);
  assert.equal(reloaded.delete("conv-1"), false);
  assert.equal(reloaded.get("conv-1"), undefined);

  // Corrupt JSON degrades safely without crashing.
  const stderr = t.mock.method(console, "error", () => {});
  try {
    fs.writeFileSync(filePath, "{broken json");
    assert.equal(reloaded.get("conv-2"), undefined);
    assert.deepEqual(reloaded.list(), []);
    assert.ok(stderr.mock.callCount() > 0);
  } finally {
    stderr.mock.restore();
  }
});


test("BindingStore backs up corrupt/invalid records before recovery and enforces reverse uniqueness", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-binding-recovery-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bindings.json");
  const store = new BindingStore(file);
  const now = new Date().toISOString();
  const binding: SessionBinding = { conversation_id: "one", worker: "codex", session_id: "session", cwd: dir,
    turn_count: 0, last_job_id: "", created_at: now, updated_at: now };
  t.mock.method(console, "error", () => {});
  fs.writeFileSync(file, '{"invalid":null}');
  assert.deepEqual(store.list(), []);
  assert.deepEqual(fs.readdirSync(dir), ["bindings.json"]); // Reading is read-only.
  store.set(binding);
  const backup = fs.readdirSync(dir).find((name) => name.startsWith("bindings.json.corrupt-"));
  assert.ok(backup);
  assert.equal(fs.readFileSync(path.join(dir, backup), "utf8"), '{"invalid":null}');
  assert.deepEqual(store.get("one"), binding);
  assert.throws(() => store.set({ ...binding, conversation_id: "two" }), /already bound/);
  assert.throws(() => store.set({ ...binding, turn_count: -1 }), /greater than or equal/);
  store.set({ ...binding, conversation_id: "two", worker: "other-worker" });
  assert.equal(store.list().length, 2);
});

test("BindingStore serializes competing process writers without losing pairings", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-binding-writers-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bindings.json");
  const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, "../..", "dist/store/binding-store.js")).href;
  const script = `
    const { BindingStore } = await import(process.argv[1]);
    const store = new BindingStore(process.argv[2]);
    for (let i = 0; i < 20; i++) {
      const id = process.argv[3] + i;
      const now = new Date().toISOString();
      store.set({ conversation_id: id, worker: "codex", session_id: "session-" + id,
        cwd: "/repo", turn_count: 1, last_job_id: id, created_at: now, updated_at: now });
    }
  `;
  await Promise.all(["a", "b", "c"].map((prefix) => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, moduleUrl, file, prefix], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  })));
  assert.equal(new BindingStore(file).list().length, 60);
});
