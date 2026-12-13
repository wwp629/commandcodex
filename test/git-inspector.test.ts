import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { collectGitEvidence, collectGitFingerprint, collectTurnChangedFiles, collectTurnDiffStat, collectWorkspaceSnapshot, parseStatusFiles, captureTurnBaseline, collectTurnPatch, resolveReviewScope, findUnexpectedChangedFiles, prepareTurnDiff, gitEnvironment } from "../src/git/inspector.js";

const exec = promisify(execFile);
async function git(args: string[], cwd: string, input?: string): Promise<string> {
  const pending = exec("git", args, { cwd, env: gitEnvironment(), encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (input !== undefined) pending.child.stdin?.end(input);
  return (await pending).stdout;
}

async function repository(t: TestContext): Promise<string> {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-git-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await git(["init", "-q"], dir);
  return dir;
}

async function commit(cwd: string): Promise<void> {
  await git(["add", "-A"], cwd);
  await git(["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "snapshot"], cwd);
}

test("Git fixtures and inspector leave an external GIT_INDEX_FILE untouched", async (t) => {
  const external = await repository(t);
  const sentinel = path.join(external, "sentinel.index");
  fs.writeFileSync(sentinel, "external index");
  const previous = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = sentinel;
  try {
    const cwd = await repository(t);
    const file = path.join(cwd, "tracked");
    fs.writeFileSync(file, "before\n");
    await commit(cwd);
    const snapshot = await collectWorkspaceSnapshot(cwd);
    assert.equal(snapshot.error, undefined);
    assert.ok(snapshot.baseline);
    fs.writeFileSync(file, "after\n");
    assert.match(await collectTurnPatch(cwd, snapshot.baseline, ["tracked"]), /\+after/);
    assert.equal(fs.readFileSync(sentinel, "utf8"), "external index");
  } finally {
    if (previous === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previous;
  }
});

test("Git snapshots detect dirty-to-dirty content, deletions, modes, renames, and changes committed during a turn", async (t) => {
  const cwd = await repository(t);
  for (const file of ["dirty.ts", "untouched.ts", "delete.ts", "old -> name.ts", "mode.ts", "committed.ts"]) fs.writeFileSync(path.join(cwd, file), "original\n");
  fs.writeFileSync(path.join(cwd, ".gitignore"), "ignored\n");
  await commit(cwd);
  fs.writeFileSync(path.join(cwd, "dirty.ts"), "dirty before\n");
  fs.writeFileSync(path.join(cwd, "untouched.ts"), "preexisting unrelated edit\n");
  fs.writeFileSync(path.join(cwd, "existing untracked"), "before\n");
  const before = await collectWorkspaceSnapshot(cwd);
  assert.deepEqual(Object.keys(before.untracked), ["existing untracked"]);
  const fingerprint = await collectGitFingerprint(cwd);
  fs.writeFileSync(path.join(cwd, "dirty.ts"), "dirty after\n");
  assert.notEqual((await collectGitFingerprint(cwd))?.fingerprint, fingerprint?.fingerprint);
  fs.unlinkSync(path.join(cwd, "delete.ts"));
  fs.chmodSync(path.join(cwd, "mode.ts"), 0o755);
  await git(["mv", "old -> name.ts", "new \"quoted\" name.ts"], cwd);
  fs.writeFileSync(path.join(cwd, "existing untracked"), "after\n");
  fs.mkdirSync(path.join(cwd, "nested"));
  fs.writeFileSync(path.join(cwd, "nested", " space -> \"quote\" 中文\n.ts"), "new\n");
  fs.writeFileSync(path.join(cwd, "ignored"), "excluded\n");
  fs.writeFileSync(path.join(cwd, "committed.ts"), "committed during turn\n");
  await git(["add", "committed.ts"], cwd);
  await git(["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "during"], cwd);
  const after = await collectWorkspaceSnapshot(cwd);
  assert.equal(before.error, undefined);
  assert.equal(after.error, undefined);
  assert.deepEqual(await collectTurnChangedFiles(before, after), ["dirty.ts", "delete.ts", "mode.ts", "old -> name.ts", "new \"quoted\" name.ts", "existing untracked", "committed.ts", "nested/ space -> \"quote\" 中文\n.ts"].sort());
  const evidence = await collectGitEvidence(cwd);
  assert.ok(evidence.changed_files?.includes("untouched.ts"));
  assert.ok(evidence.changed_files?.includes("nested/ space -> \"quote\" 中文\n.ts"));
  assert.ok(!evidence.changed_files?.includes("ignored"));
});

test("lightweight snapshots distinguish staged, committed and untracked path changes without file signatures", async (t) => {
  const cwd = await repository(t);
  const snapshot = () => collectWorkspaceSnapshot(cwd, { lightweight: true });
  const unborn = await snapshot();
  fs.writeFileSync(path.join(cwd, "tracked"), "base");
  await commit(cwd);
  const clean = await snapshot();
  assert.deepEqual(await collectTurnChangedFiles(unborn, clean), ["tracked"]);
  fs.writeFileSync(path.join(cwd, "tracked"), "first");
  await git(["add", "tracked"], cwd);
  for (let i = 0; i < 80; i++) fs.writeFileSync(path.join(cwd, "untracked-" + i), "data");
  const before = await snapshot();
  assert.equal(before.baseline, clean.head);
  assert.equal(Object.keys(before.untracked).length, 0);
  assert.deepEqual(await collectTurnChangedFiles(before, await snapshot()), []);
  fs.writeFileSync(path.join(cwd, "tracked"), "second");
  await git(["add", "tracked"], cwd);
  const after = await snapshot();
  assert.equal(after.status, before.status);
  assert.deepEqual(await collectTurnChangedFiles(before, after), ["tracked"]);
  fs.unlinkSync(path.join(cwd, "untracked-2"));
  fs.writeFileSync(path.join(cwd, "another"), "");
  assert.deepEqual(await collectTurnChangedFiles(after, await snapshot()), ["another", "untracked-2"]);
});

test("NUL porcelain preserves special names and consumes rename source records", () => {
  assert.deepEqual(parseStatusFiles('R  new -> \"name\"\0old -> source\0?? dir/ file \0 M 中文\n.ts\0'), ["new -> \"name\"", "dir/ file ", "中文\n.ts"].sort());
});

test("Unborn and non-Git workspaces are distinguished from Git command failures", async (t) => {
  const cwd = await repository(t);
  fs.writeFileSync(path.join(cwd, "new.ts"), "new\n");
  assert.equal((await collectWorkspaceSnapshot(cwd)).error, undefined);
  assert.equal((await collectGitEvidence(cwd)).error, undefined);
  fs.writeFileSync(path.join(cwd, ".git", "index"), "corrupt index");
  const broken = await collectWorkspaceSnapshot(cwd);
  assert.match(broken.error ?? "", /git status/);
  assert.ok((await collectGitEvidence(cwd)).error);
  assert.equal(await collectTurnChangedFiles(broken, broken), undefined);
  assert.ok((await collectGitEvidence(path.join(cwd, "missing-directory"))).error);
});


test("review base resolves pinned commits and unions branch changes with current dirty paths", async (t) => {
  const cwd = await repository(t);
  fs.writeFileSync(path.join(cwd, "branch.ts"), "base\n");
  await commit(cwd);
  await git(["branch", "base"], cwd);
  const baseSha = (await git(["rev-parse", "HEAD"], cwd)).trim();
  fs.writeFileSync(path.join(cwd, "branch.ts"), "branch commit\n");
  await commit(cwd);
  fs.writeFileSync(path.join(cwd, "dirty -> file.ts"), "untracked\n");
  const scope = await resolveReviewScope(cwd, "base");
  assert.equal(scope.base_sha, baseSha);
  assert.equal(scope.merge_base_sha, baseSha);
  assert.notEqual(scope.head_sha, baseSha);
  assert.deepEqual(scope.scope_files, ["branch.ts", "dirty -> file.ts"]);
  await assert.rejects(resolveReviewScope(cwd, "missing-ref"), /Invalid base_ref/);
  await assert.rejects(resolveReviewScope(cwd, "--all"), /Invalid base_ref/);
  const nongit = path.join(cwd, "..", `non-git-${path.basename(cwd)}`);
  fs.mkdirSync(nongit);
  t.after(() => fs.rmSync(nongit, { recursive: true, force: true }));
  await assert.rejects(resolveReviewScope(nongit, "main"), /requires a Git repository/);
  assert.equal(await captureTurnBaseline(nongit), undefined);
});

test("turn baselines preserve index, working tree, and stash list; patches contain only the turn's changes", async (t) => {
  const cwd = await repository(t);
  for (const file of ["dirty.ts", "delete.ts", "unrelated.ts"]) fs.writeFileSync(path.join(cwd, file), "committed\n");
  await commit(cwd);
  const clean = (await git(["rev-parse", "HEAD"], cwd)).trim();
  assert.equal(await captureTurnBaseline(cwd), clean);
  fs.writeFileSync(path.join(cwd, "unrelated.ts"), "old stash\n");
  await git(["stash", "push", "-qm", "existing stash"], cwd);
  fs.writeFileSync(path.join(cwd, "dirty.ts"), "staged\n");
  await git(["add", "dirty.ts"], cwd);
  fs.writeFileSync(path.join(cwd, "dirty.ts"), "before turn\n");
  fs.writeFileSync(path.join(cwd, "unrelated.ts"), "preexisting unrelated edit\n");
  const staged = (await git(["ls-files", "--stage", "-z"], cwd));
  const dirty = (await git(["diff", "--binary"], cwd));
  const stashes = (await git(["stash", "list"], cwd));
  const baseline = await captureTurnBaseline(cwd);
  assert.ok(baseline && baseline !== clean);
  assert.equal((await git(["show", `${baseline}:dirty.ts`], cwd)), "before turn\n");
  assert.deepEqual((await git(["ls-files", "--stage", "-z"], cwd)), staged);
  assert.deepEqual((await git(["diff", "--binary"], cwd)), dirty);
  assert.deepEqual((await git(["stash", "list"], cwd)), stashes);
  fs.writeFileSync(path.join(cwd, "dirty.ts"), "after turn\n");
  fs.unlinkSync(path.join(cwd, "delete.ts"));
  const added = 'new -> "quoted" 中文.ts';
  fs.writeFileSync(path.join(cwd, added), "brand new\n");
  const patch = await collectTurnPatch(cwd, baseline, ["dirty.ts", "delete.ts", added]);
  assert.match(patch, /-before turn/);
  assert.match(patch, /\+after turn/);
  assert.match(patch, /\+brand new/);
  assert.match(patch, /deleted file mode/);
  assert.doesNotMatch(patch, /unrelated|commandcodex-turn-/);
  await git(["apply", "--reverse", "--check", "-"], cwd, patch);
  fs.writeFileSync(path.join(cwd, "dirty.ts"), "later turn\n");
  assert.doesNotMatch(patch, /later turn/);
});

test("turn evidence includes pure index additions, resets and cached removals", async (t) => {
  const cwd = await repository(t);
  for (const file of ["stage", "reset", "cached"]) fs.writeFileSync(path.join(cwd, file), "head\n");
  await commit(cwd);
  for (const file of ["reset", "cached"]) fs.writeFileSync(path.join(cwd, file), file + "-index\n");
  await git(["add", "reset", "cached"], cwd);
  for (const file of ["reset", "cached"]) fs.writeFileSync(path.join(cwd, file), "head\n");
  fs.writeFileSync(path.join(cwd, "stage"), "stage-worktree\n");
  fs.writeFileSync(path.join(cwd, "untracked"), "new-index-entry\n");
  const before = await collectWorkspaceSnapshot(cwd);
  await git(["add", "stage", "untracked"], cwd);
  await git(["reset", "-q", "HEAD", "--", "reset"], cwd);
  await git(["rm", "-q", "-f", "--cached", "cached"], cwd);
  const after = await collectWorkspaceSnapshot(cwd);
  const snapshots = { before, after };
  const files = await collectTurnChangedFiles(before, after, undefined, snapshots);
  assert.deepEqual(files, ["cached", "reset", "stage", "untracked"]);
  const prepared = await prepareTurnDiff(cwd, before.baseline, files!, snapshots);
  const stat = await collectTurnDiffStat(cwd, before.baseline, files!, before.untracked, undefined, snapshots, prepared);
  for (const file of files!) assert.match(stat, new RegExp(file + "\\s+\\|"));
  const patch = await collectTurnPatch(cwd, before.baseline, files!, undefined, before.untracked, snapshots, prepared);
  assert.match(patch, /-cached-index/);
  assert.match(patch, /-reset-index/);
  assert.match(patch, /\+stage-worktree/);
  assert.match(patch, /\+new-index-entry/);
  await git(["apply", "--cached", "--reverse", "--check", "-"], cwd, patch);
});

test("snapshot audit keeps path coverage while bounding untracked diff subprocesses", async (t) => {
  const cwd = await repository(t);
  fs.writeFileSync(path.join(cwd, "tracked"), "base\n");
  await commit(cwd);
  const before = await collectWorkspaceSnapshot(cwd);
  for (let i = 0; i < 140; i++) {
    fs.writeFileSync(path.join(cwd, "new-" + String(i).padStart(3, "0")), "new\n");
  }
  const after = await collectWorkspaceSnapshot(cwd);
  assert.equal((await collectGitEvidence(cwd, after)).changed_files?.length, 140);
  const snapshots = { before, after };
  const files = await collectTurnChangedFiles(before, after, undefined, snapshots);
  assert.equal(files?.length, 140);
  const prepared = await prepareTurnDiff(cwd, before.baseline, files!, snapshots);
  const stat = await collectTurnDiffStat(cwd, before.baseline, files!, before.untracked, 50000, snapshots, prepared);
  const patch = await collectTurnPatch(cwd, before.baseline, files!, undefined, before.untracked, snapshots, prepared);
  assert.match(stat, /truncated/);
  assert.match(patch, /turn diff truncated/);
  assert.equal((patch.match(/^diff --git /gm) ?? []).length, 128);
  assert.doesNotMatch(stat, /new-128/);
});

test("turn evidence records a pure staged addition in an unborn repository", async (t) => {
  const cwd = await repository(t);
  fs.writeFileSync(path.join(cwd, "initial"), "initial content\n");
  const before = await collectWorkspaceSnapshot(cwd);
  await git(["add", "initial"], cwd);
  const after = await collectWorkspaceSnapshot(cwd);
  const files = await collectTurnChangedFiles(before, after);
  assert.deepEqual(files, ["initial"]);
  const snapshots = { before, after };
  assert.match(await collectTurnDiffStat(cwd, undefined, files!, before.untracked, undefined, snapshots), /initial\s+\|/);
  const patch = await collectTurnPatch(cwd, undefined, files!, undefined, before.untracked, snapshots);
  assert.match(patch, /\+initial content/);
  await git(["apply", "--cached", "--reverse", "--check", "-"], cwd, patch);
});

test("turn patch budgets are explicit and UTF-8 safe; unborn HEAD has no baseline", async (t) => {
  const cwd = await repository(t);
  assert.equal(await captureTurnBaseline(cwd), undefined);
  fs.writeFileSync(path.join(cwd, "init"), "init\n");
  await commit(cwd);
  const baseline = await captureTurnBaseline(cwd);
  fs.writeFileSync(path.join(cwd, "large.ts"), "中文🙂\n".repeat(10000));
  const patch = await collectTurnPatch(cwd, baseline, ["large.ts"], 256);
  assert.ok(Buffer.byteLength(patch) <= 256);
  assert.match(patch, /truncated/);
  assert.ok(!patch.includes("�"));
});

test("allowed paths normalize separators and directory prefixes without matching siblings", () => {
  const files = ["src/mcp/server.ts", "src/mcp2/server.ts", "test/a.ts", "README.md"];
  assert.equal(findUnexpectedChangedFiles(files), undefined);
  assert.deepEqual(findUnexpectedChangedFiles(files, ["./src/mcp/", "test\\a.ts"]),
    process.platform === "win32" ? ["README.md", "src/mcp2/server.ts"] : ["README.md", "src/mcp2/server.ts", "test/a.ts"]);
  assert.deepEqual(findUnexpectedChangedFiles(files, ["src/mcp", "README.md"]), ["src/mcp2/server.ts", "test/a.ts"]);
  assert.deepEqual(findUnexpectedChangedFiles(files, []), [...files].sort());
  assert.deepEqual(findUnexpectedChangedFiles(files, ["."]), []);
  assert.deepEqual(findUnexpectedChangedFiles(files, ["../"]), [...files].sort());
  assert.deepEqual(findUnexpectedChangedFiles(["../outside", "/absolute"], ["."]), ["../outside", "/absolute"]);
});
