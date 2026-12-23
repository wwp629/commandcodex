import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { DEFAULT_INSPECT_MAX_CHARS, paginateText, safeSliceHead, safeSliceTail } from "../store/run-store.js";
import type { GitEvidence, ReviewScope } from "../types.js";

const execFileAsync = promisify(execFile);

export function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_CONFIG_")) delete env[key];
  }
  return env;
}

async function runGit(cwd: string, args: string[], allowedExitCodes: number[] = [0]) {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd, timeout: 15000, maxBuffer: 16 * 1024 * 1024,
      env: { ...gitEnvironment(), GIT_OPTIONAL_LOCKS: "0" },
    });
    return { ok: true, stdout, stderr, error: undefined as string | undefined };
  } catch (err) {
    const result = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    const stderr = result.stderr ?? "";
    if (result.code !== undefined && allowedExitCodes.includes(result.code)) {
      return { ok: true, stdout: result.stdout ?? "", stderr, error: undefined };
    }
    return { ok: false, stdout: result.stdout ?? "", stderr,
      error: `git ${args.join(" ")}: ${stderr.trim() || result.message || "git error"}` };
  }
}

/** Porcelain v1 -z renames contain destination NUL source NUL, without arrow syntax. */
export function parseStatusFiles(porcelain: string): string[] {
  const entries = porcelain.split("\0");
  const files = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    files.add(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  return [...files].sort();
}

async function probe(cwd: string) {
  const result = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return {
    root: result.ok ? result.stdout.replace(/\r?\n$/, "") : undefined,
    error: result.ok || /not a git repository/i.test(result.stderr) ? undefined : result.error,
  };
}

export function resolveGitRootSync(cwd: string): string | undefined {
  let current: string;
  try { current = fs.realpathSync.native(path.resolve(cwd)); }
  catch { current = path.resolve(cwd); }
  while (true) {
    const dotGit = path.join(current, ".git");
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isFile() || (stat.isDirectory() && fs.existsSync(path.join(dotGit, "HEAD")))) {
        return current;
      }
    } catch { /* Keep walking up ancestors. */ }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export async function resolveGitRoot(cwd: string): Promise<string | undefined> {
  const { root, error } = await probe(cwd);
  if (error) throw new Error(error);
  return root;
}

async function trackedBaseline(root: string, head: string, porcelain?: string): Promise<string> {
  if (porcelain === undefined) {
    const status = await runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=no"]);
    if (!status.ok) throw new Error(status.error);
    porcelain = status.stdout;
  }
  if (!porcelain.split("\0").some((entry) => entry && !entry.startsWith("?? "))) return head;
  const created = await runGit(root, ["stash", "create"]);
  if (!created.ok) throw new Error(`Cannot capture turn baseline: ${created.error}`);
  return created.stdout.trim() || head;
}

export interface WorkspaceSnapshot {
  is_git_repo: boolean;
  root?: string;
  head?: string;
  baseline?: string;
  lightweight?: boolean;
  staged?: Record<string, string>;
  worktreeTree?: string;
  indexTree?: string;
  status?: string;
  untracked: Record<string, string>;
  untrackedPaths: string[];
  error?: string;
}

/** Paths whose state cannot be diffed against baseline commit: untracked files, or all dirty paths when HEAD is unborn. */
function snapshotStatPaths(porcelain: string, hasHead: boolean): string[] {
  if (!hasHead) return parseStatusFiles(porcelain);
  const entries = porcelain.split("\0");
  const files = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    if (xy === "??") files.add(entry.slice(3));
    if (/[RC]/.test(xy)) i++;
  }
  return [...files].sort();
}

async function statSignature(root: string, file: string): Promise<string> {
  const absolute = path.join(root, file);
  try {
    const stat = await fs.promises.lstat(absolute, { bigint: true });
    const mode = stat.mode.toString(8);
    if (stat.isSymbolicLink()) return `link:${mode}:${await fs.promises.readlink(absolute)}`;
    if (!stat.isFile()) return `other:${mode}`;
    return `file:${mode}:${stat.size}:${stat.mtimeNs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw new Error(`Cannot stat ${JSON.stringify(file)}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Collect Git-native workspace state without reading or hashing full-repo file contents. */
export async function collectWorkspaceSnapshot(cwd: string, options?: { lightweight?: boolean }): Promise<WorkspaceSnapshot> {
  const { root, error } = await probe(cwd);
  const snapshot: WorkspaceSnapshot = { is_git_repo: Boolean(root), root, untracked: Object.create(null), untrackedPaths: [], error };
  if (!root) return snapshot;
  const [status, head] = await Promise.all([
    runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", ...(options?.lightweight ? ["--no-renames"] : [])]),
    runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]),
  ]);
  snapshot.status = status.ok ? status.stdout : undefined;
  snapshot.head = head.ok ? head.stdout.trim() : undefined;
  const errors = [status.error].filter((value): value is string => Boolean(value));
  // A missing HEAD is normal before the first commit; other Git failures are not.
  if (!head.ok && head.stderr.trim()) errors.push(head.error!);

  if (options?.lightweight) {
    snapshot.lightweight = true;
    snapshot.baseline = snapshot.head;
    const staged = status.ok && /(?:^|\0)[MADRCUT]. /.test(status.stdout);
    const [tree, index] = await Promise.all([
      snapshot.head && runGit(root, ["rev-parse", "--verify", `${snapshot.head}^{tree}`]),
      staged && runGit(root, ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z", "--"]),
    ]);
    if (tree) {
      if (tree.ok) snapshot.worktreeTree = tree.stdout.trim();
      else if (tree.error) errors.push(tree.error);
    }
    if (index) {
      if (index.ok) {
        const entries = index.stdout.split("\0");
        snapshot.staged = Object.create(null);
        for (let i = 0; i + 1 < entries.length; i += 2) snapshot.staged![entries[i + 1]] = entries[i];
      } else if (index.error) errors.push(index.error);
    } else snapshot.indexTree = snapshot.worktreeTree;
    snapshot.error = errors.length ? errors.join("; ") : undefined;
    return snapshot;
  }

  if (snapshot.head && status.ok) {
    try {
      snapshot.baseline = await trackedBaseline(root, snapshot.head, status.stdout);
      const refs = [snapshot.baseline];
      if (snapshot.baseline !== snapshot.head) refs.push(`${snapshot.baseline}^2`);
      const trees = await Promise.all(refs.map((ref) => runGit(root, ["rev-parse", "--verify", "--quiet", `${ref}^{tree}`])));
      const [worktree, index = worktree] = trees;
      snapshot.worktreeTree = worktree.ok ? worktree.stdout.trim() : undefined;
      snapshot.indexTree = index.ok ? index.stdout.trim() : undefined;
      for (const tree of trees) if (tree.error) errors.push(tree.error);
    } catch (err) { errors.push(err instanceof Error ? err.message : String(err)); }
  } else if (status.ok) {
    const index = await runGit(root, ["write-tree"]);
    if (index.ok) snapshot.indexTree = index.stdout.trim();
    else errors.push(index.error!);
  }

  if (status.ok) {
    snapshot.untrackedPaths = snapshotStatPaths(status.stdout, true);
    const paths = snapshotStatPaths(status.stdout, Boolean(snapshot.head));
    for (let i = 0; i < paths.length; i += 16) {
      await Promise.all(paths.slice(i, i + 16).map(async (file) => {
        try { snapshot.untracked[file] = await statSignature(root, file); }
        catch (err) { errors.push(err instanceof Error ? err.message : String(err)); }
      }));
    }
  }
  snapshot.error = errors.length ? errors.join("; ") : undefined;
  return snapshot;
}

export async function collectTurnChangedFiles(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  errors?: string[],
  snapshots: TurnSnapshots = { before, after },
): Promise<string[] | undefined> {
  if (!before.is_git_repo || !after.is_git_repo || before.error || after.error || before.root !== after.root) return undefined;
  const changed = new Set<string>();
  try {
    const root = before.root!;
    if (before.lightweight && after.lightweight) {
      if (before.worktreeTree !== after.worktreeTree) {
        if (before.worktreeTree && after.worktreeTree) {
          for (const file of await changedTreePaths(root, before.worktreeTree, after.worktreeTree)) changed.add(file);
        } else {
          const tree = await runGit(root, ["ls-tree", "-r", "--name-only", "-z", (before.worktreeTree ?? after.worktreeTree)!]);
          if (!tree.ok) throw new Error(tree.error);
          for (const file of tree.stdout.split("\0")) if (file) changed.add(file);
        }
      }
      if (before.status !== after.status) {
        const previous = new Set(before.status?.split("\0"));
        for (const entry of after.status?.split("\0") ?? []) {
          if (!previous.delete(entry) && entry) changed.add(entry.slice(3));
        }
        for (const entry of previous) if (entry) changed.add(entry.slice(3));
      }
      for (const file of new Set([...Object.keys(before.staged ?? {}), ...Object.keys(after.staged ?? {})])) {
        if (before.staged?.[file] !== after.staged?.[file]) changed.add(file);
      }
      return [...changed].sort();
    }
    const worktree = snapshotWorktreeChanges(root, snapshots);
    if (worktree) {
      for (const file of await worktree) changed.add(file);
    } else {
      const ref = before.baseline ?? after.head;
      if (ref) {
        const result = await runGit(root, before.baseline
          ? ["diff", "--no-renames", "--name-only", "-z", ref, "--"]
          : ["ls-tree", "-r", "--name-only", "-z", ref]);
        if (!result.ok) throw new Error(result.error);
        for (const file of result.stdout.split("\0")) if (file) changed.add(file);
      }
    }
    const indexDiff = await snapshotIndexChanges(root, snapshots);
    for (const file of indexDiff?.files ?? []) changed.add(file);
  } catch (err) {
    errors?.push(err instanceof Error ? err.message : String(err));
    return undefined;
  }
  for (const file of new Set([...Object.keys(before.untracked), ...Object.keys(after.untracked)])) {
    if ((before.untracked[file] ?? "missing") !== (after.untracked[file] ?? "missing")) {
      changed.add(file);
    }
  }
  return [...changed].sort();
}

interface TurnSnapshots {
  before: WorkspaceSnapshot;
  after: WorkspaceSnapshot;
  indexChanges?: Promise<TreeChanges | undefined>;
  worktreeChanges?: Promise<string[]>;
}

interface TreeChanges {
  oldTree: string;
  newTree: string;
  files: string[];
}

async function changedTreePaths(root: string, before: string, after: string): Promise<string[]> {
  if (before === after) return [];
  const diff = await runGit(root, ["diff-tree", "-r", "--no-renames", "--no-commit-id", "--name-only", "-z", before, after]);
  if (!diff.ok) throw new Error(diff.error);
  return diff.stdout.split("\0").filter(Boolean);
}

async function collectIndexTreeChanges(root: string, { before, after }: TurnSnapshots): Promise<TreeChanges | undefined> {
  if (before.indexTree === after.indexTree) return undefined;
  let empty: string | undefined;
  if (!before.indexTree || !after.indexTree) {
    const result = await runGit(root, ["hash-object", "-w", "-t", "tree", "/dev/null"]);
    if (!result.ok) throw new Error(result.error);
    empty = result.stdout.trim();
  }
  const oldTree = before.indexTree ?? empty!;
  const newTree = after.indexTree ?? empty!;
  return { oldTree, newTree, files: await changedTreePaths(root, oldTree, newTree) };
}

function snapshotIndexChanges(root: string, snapshots: TurnSnapshots): Promise<TreeChanges | undefined> {
  return snapshots.indexChanges ??= collectIndexTreeChanges(root, snapshots);
}

function snapshotWorktreeChanges(root: string, snapshots: TurnSnapshots): Promise<string[]> | undefined {
  const { before, after } = snapshots;
  if (before.worktreeTree && after.worktreeTree) {
    return snapshots.worktreeChanges ??= compareWorktreeSnapshots(root, before, after.worktreeTree);
  }
}

async function compareWorktreeSnapshots(root: string, before: WorkspaceSnapshot, afterTree: string): Promise<string[]> {
  if (!before.baseline) return changedTreePaths(root, before.worktreeTree!, afterTree);
  if (before.baseline === before.head && before.worktreeTree === afterTree) return [];
  const diff = await runGit(root, ["diff", "--no-renames", "--name-only", "-z", before.baseline, afterTree, "--"]);
  if (!diff.ok) throw new Error(diff.error);
  return diff.stdout.split("\0").filter(Boolean);
}

async function collectIndexOnlyDiff(root: string, files: string[], snapshots?: TurnSnapshots) {
  if (!snapshots || snapshots.before.error || snapshots.after.error) return undefined;
  const index = await snapshotIndexChanges(root, snapshots);
  if (!index?.files.length) return undefined;
  const { before, after } = snapshots;
  const worktree = await snapshotWorktreeChanges(root, snapshots);
  const worktreeChanges = worktree && new Set(worktree);
  const untrackedAfter = new Set(after.untrackedPaths);
  const requested = new Set(files);
  const onlyIndex: string[] = [];
  for (const file of index.files) {
    if (!requested.has(file)) continue;
    if (untrackedAfter.has(file) || (worktreeChanges && !worktreeChanges.has(file)) ||
        (Object.hasOwn(before.untracked, file) && before.untracked[file] === await statSignature(root, file))) {
      onlyIndex.push(file);
    }
  }
  return onlyIndex.length ? { ...index, files: onlyIndex } : undefined;
}

export async function collectRemovedUntrackedFiles(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  turnChangedFiles: string[],
): Promise<string[]> {
  if (!before.root || before.root !== after.root) return [];
  const prior = new Set(before.untrackedPaths);
  const remaining = new Set([...after.untrackedPaths, ...parseStatusFiles(after.status ?? "")]);
  const removed: string[] = [];
  for (const file of turnChangedFiles) {
    if (!prior.has(file) || remaining.has(file)) continue;
    try { await fs.promises.lstat(path.join(before.root, file)); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      removed.push(file);
    }
  }
  return removed.sort();
}

/** Canonicalize the deepest existing ancestor of a path to resolve platform symlink aliases (e.g. /var -> /private/var). */
export function canonicalizeExistingPath(target: string): string {
  const resolved = path.resolve(target);
  const tail: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const canonical = fs.realpathSync.native(current);
      return tail.length ? path.join(canonical, ...tail.reverse()) : canonical;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return resolved;
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function canonicalizeParentPreservingLeaf(target: string): string {
  const resolved = path.resolve(target);
  const parent = path.dirname(resolved);
  const canonicalParent = canonicalizeExistingPath(parent);
  return parent === resolved ? canonicalParent : path.join(canonicalParent, path.basename(resolved));
}

export async function collectTouchedIgnoredFiles(
  repoRoot: string,
  jobCwd: string,
  filesTouched: string[],
): Promise<{ ignored: string[]; outsideRepo: string[]; error?: string }> {
  const root = path.resolve(repoRoot);
  const canonicalRoot = canonicalizeExistingPath(root);
  const canonicalJobCwd = canonicalizeExistingPath(jobCwd);
  const candidates = new Set<string>(), outsideRepo = new Set<string>();
  const outside = (relative: string) => !relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  try {
    for (const file of filesTouched) {
      let absolute = path.resolve(jobCwd, file);
      let relative = path.relative(root, absolute);
      let rootForWalk = root;
      if (!file) { outsideRepo.add(absolute); continue; }
      if (outside(relative)) {
        const rebased = !path.isAbsolute(file) ? path.resolve(canonicalJobCwd, file) : undefined;
        const rebasedRel = rebased ? path.relative(canonicalRoot, rebased) : "";
        if (rebased && !outside(rebasedRel)) {
          absolute = rebased;
          relative = rebasedRel;
          rootForWalk = canonicalRoot;
        } else {
          const canonicalAbs = canonicalizeParentPreservingLeaf(absolute);
          const canonicalRel = path.relative(canonicalRoot, canonicalAbs);
          if (!outside(canonicalRel)) {
            absolute = canonicalAbs;
            relative = canonicalRel;
            rootForWalk = canonicalRoot;
          } else {
            outsideRepo.add(absolute);
            continue;
          }
        }
      }
      for (let parent = path.dirname(absolute); parent !== rootForWalk && parent !== path.dirname(parent); parent = path.dirname(parent)) {
        try {
          if ((await fs.promises.lstat(parent)).isSymbolicLink()) {
            let target: string;
            try { target = await fs.promises.realpath(parent); }
            catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
              relative = "";
              break;
            }
            absolute = path.resolve(target, path.relative(parent, absolute));
            relative = path.relative(canonicalRoot, absolute);
            break;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
      if (outside(relative)) outsideRepo.add(absolute);
      else candidates.add(relative.replaceAll(path.sep, "/"));
    }
  } catch (err) {
    return { ignored: [], outsideRepo: [...outsideRepo].sort(), error: err instanceof Error ? err.message : String(err) };
  }
  if (!candidates.size) return { ignored: [], outsideRepo: [...outsideRepo].sort() };
  return new Promise((resolve) => {
    const child = execFile("git", ["check-ignore", "-z", "--stdin"], {
      cwd: root, timeout: 15000, maxBuffer: 16 * 1024 * 1024,
      env: { ...gitEnvironment(), GIT_OPTIONAL_LOCKS: "0" },
    }, (err, stdout, stderr) => {
      resolve({
        ignored: err ? [] : stdout.split("\0").filter(Boolean).sort(),
        outsideRepo: [...outsideRepo].sort(),
        error: err && err.code !== 1 ? `git check-ignore: ${stderr.trim() || err.message}` : undefined,
      });
    });
    child.stdin!.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE") return;
      resolve({ ignored: [], outsideRepo: [...outsideRepo].sort(), error: err.message });
    });
    child.stdin!.end([...candidates].join("\0") + "\0");
  });
}

export async function collectGitEvidence(cwd: string, snapshot?: WorkspaceSnapshot): Promise<GitEvidence> {
  const { root, error } = snapshot ?? await probe(cwd);
  if (!root) return { is_git_repo: false, changed_files: [], diff_stat: "", error };
  const [branch, status, head] = await Promise.all([
    runGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    snapshot ? undefined : runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    snapshot ? undefined : runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]),
  ]);
  const headRef = snapshot?.head ?? (head?.ok ? head.stdout.trim() : undefined);
  const porcelain = snapshot?.status ?? (status?.ok ? status.stdout : "");
  const diff = snapshot?.lightweight ? { stdout: "", error: undefined }
    : await runGit(root, headRef ? ["diff", "--stat", headRef, "--"] : ["diff", "--stat", "--cached", "--"]);
  const errors = [error, status?.error, diff.error, head && !head.ok && head.stderr.trim() ? head.error : undefined,
    !branch.ok && branch.stderr.trim() ? branch.error : undefined].filter(Boolean);
  return {
    is_git_repo: true, branch: branch.ok ? branch.stdout.trim() : "HEAD",
    changed_files: parseStatusFiles(porcelain), diff_stat: diff.stdout.trim(),
    error: errors.length ? errors.join("; ") : undefined,
  };
}

interface TurnDiffPlan {
  root?: string;
  baseline?: string;
  tracked: string[];
  untracked: string[];
  index?: TreeChanges;
}

export async function prepareTurnDiff(
  cwd: string,
  baselineRef: string | undefined,
  turnChangedFiles: string[],
  snapshots?: TurnSnapshots,
): Promise<TurnDiffPlan> {
  const { root, error } = snapshots ? { root: snapshots.after.root, error: snapshots.after.root ? undefined : snapshots.after.error }
    : await probe(cwd);
  if (error) throw new Error(error);
  if (!root || !turnChangedFiles.length) return { root, tracked: [], untracked: [] };
  let files = [...new Set(turnChangedFiles)];
  for (const file of files) {
    const relative = path.relative(root, path.resolve(root, file));
    if (!file || !relative || path.isAbsolute(file) || relative === ".." || relative.startsWith(".." + path.sep)) {
      throw new Error("Invalid turn diff path");
    }
  }
  const index = await collectIndexOnlyDiff(root, files, snapshots);
  if (index) {
    const indexFiles = new Set(index.files);
    files = files.filter((file) => !indexFiles.has(file));
  }
  if (!baselineRef || !files.length) return { root, index, tracked: [], untracked: files };
  let baseline = baselineRef;
  const knownBaseline = snapshots && baselineRef === snapshots.before.baseline;
  if (!knownBaseline) {
    const ref = await runGit(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", baselineRef + "^{commit}"]);
    if (!ref.ok) throw new Error("Invalid turn baseline: " + ref.error);
    baseline = ref.stdout.trim();
  }
  const limitPaths = files.reduce((bytes, file) => bytes + Buffer.byteLength(file) + 11, 0) <= 64 * 1024;
  const tree = await runGit(root, ["ls-tree", "-r", "--name-only", "-z",
    (knownBaseline && snapshots.before.worktreeTree) || baseline,
    ...(limitPaths ? ["--", ...files.map((file) => ":(literal)" + file)] : []),
  ]);
  if (!tree.ok) throw new Error(tree.error);
  const tracked = new Set(tree.stdout.split("\0"));
  return {
    root, baseline, index,
    tracked: files.filter((file) => tracked.has(file)),
    untracked: files.filter((file) => !tracked.has(file)),
  };
}

const MAX_UNTRACKED_DIFFS = 128;

/** Native per-turn stats; pre-existing untracked contents have no saved preimage. */
export async function collectTurnDiffStat(
  cwd: string,
  baselineRef: string | undefined,
  turnChangedFiles: string[],
  beforeUntracked: Record<string, string> = {},
  maxChars = 1500,
  snapshots?: TurnSnapshots,
  prepared?: TurnDiffPlan,
): Promise<string> {
  const { root, baseline, tracked, untracked, index } = prepared ?? await prepareTurnDiff(cwd, baselineRef, turnChangedFiles, snapshots);
  if (!root) return "";
  const parts: string[] = [];
  if (index) {
    const diff = await runGit(root, ["diff-tree", "-r", "--no-commit-id", "--stat", "--no-ext-diff", "--no-textconv",
      index.oldTree, index.newTree, "--", ...index.files.map((file) => ":(literal)" + file)]);
    if (!diff.ok) throw new Error(diff.error);
    if (diff.stdout.trim()) parts.push(diff.stdout.trimEnd());
  }
  if (baseline && tracked.length) {
    const diff = await runGit(root, ["diff", "--stat", "--no-ext-diff", "--no-textconv", baseline, "--", ...tracked.map((file) => ":(literal)" + file)]);
    if (!diff.ok) throw new Error(diff.error);
    if (diff.stdout.trim()) parts.push(diff.stdout.trimEnd());
  }
  let used = parts.reduce((total, part) => total + part.length + 1, 0);
  let diffCount = 0;
  let truncated = false;
  for (const file of untracked) {
    if (used >= maxChars || diffCount >= MAX_UNTRACKED_DIFFS) {
      truncated = true;
      break;
    }
    if (Object.hasOwn(beforeUntracked, file)) {
      let removed = false;
      try { await fs.promises.lstat(path.join(root, file)); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; removed = true; }
      parts.push(` (${removed ? "removed" : "modified"} pre-existing untracked: ${file})`);
      used += parts.at(-1)!.length + 1;
      continue;
    }
    try {
      const stat = await fs.promises.lstat(path.join(root, file));
      if (!stat.isFile() && !stat.isSymbolicLink()) continue;
    } catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; throw err; }
    diffCount++;
    const diff = await runGit(root, ["diff", "--no-index", "--stat", "--", "/dev/null", file], [0, 1]);
    if (!diff.ok) throw new Error(diff.error);
    if (diff.stdout.trim()) {
      parts.push(diff.stdout.trimEnd());
      used += parts.at(-1)!.length + 1;
    }
  }
  const content = parts.join("\n");
  if (!truncated && content.length <= maxChars) return content;
  const notice = safeSliceHead("\n...(truncated)", maxChars);
  if (content.length + notice.length <= maxChars) return content + notice;
  const head = safeSliceHead(content, maxChars - notice.length);
  const boundary = head.lastIndexOf("\n");
  return (boundary < 0 ? head : safeSliceHead(head, boundary)) + notice;
}

/** The live diff is distinct from persisted historical turn_changed_files. */
export async function collectFullDiff(cwd: string, maxChars = DEFAULT_INSPECT_MAX_CHARS, offset = 0) {
  const { root, error } = await probe(cwd);
  if (!root) return { ...paginateText(error ? "[git error] " + error : "(not a git repository)", maxChars, offset, true), error };
  const head = await runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const diff = await runGit(root, head.ok ? ["diff", "HEAD", "--"] : ["diff", "--cached", "--"]);
  const status = await runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const failures = [!head.ok && head.stderr.trim() ? head.error : undefined, diff.error, status.error].filter(Boolean).join("; ") || undefined;
  const files = status.ok ? parseStatusFiles(status.stdout) : [];
  const sections: string[] = [];
  if (files.length) {
    const header = ["# live workspace changed files", ...files.slice(0, 50).map((file) => JSON.stringify(file))];
    if (files.length > 50) header.push(`... (+${files.length - 50} more files)`);
    sections.push(header.join("\n"));
  }
  if (failures) sections.push("[git error] " + failures);
  sections.push(diff.stdout || "(no tracked diff)");
  return { ...paginateText(sections.join("\n\n"), maxChars, offset, true), error: failures };
}

export async function collectCommittedDiffFiles(cwd: string, fromSha: string, toSha: string, limit = 20): Promise<string[]> {
  const diff = await runGit(cwd, ["diff", "--name-only", "-z", "--end-of-options", `${fromSha}..${toSha}`, "--"]);
  return diff.ok ? diff.stdout.split("\0").filter(Boolean).slice(0, Math.max(0, limit)) : [];
}

export interface GitFingerprint { fingerprint: string; files: string[]; head?: string }

export function fingerprintSnapshot(snapshot: WorkspaceSnapshot): GitFingerprint | undefined {
  if (snapshot.error) throw new Error(snapshot.error);
  if (!snapshot.is_git_repo) return undefined;
  const hash = crypto.createHash("sha256")
    .update(`${snapshot.head ?? "unborn"}\0${snapshot.worktreeTree ?? ""}\0${snapshot.indexTree ?? ""}\0${snapshot.status ?? ""}`);
  if (snapshot.staged) hash.update(JSON.stringify(snapshot.staged));
  for (const name of Object.keys(snapshot.untracked).sort()) {
    hash.update(JSON.stringify([name, snapshot.untracked[name]]));
  }
  return { fingerprint: hash.digest("hex").slice(0, 16), files: parseStatusFiles(snapshot.status ?? ""), head: snapshot.head };
}

export async function collectGitFingerprint(cwd: string): Promise<GitFingerprint | undefined> {
  return fingerprintSnapshot(await collectWorkspaceSnapshot(cwd));
}

export async function resolveReviewScope(cwd: string, baseRef?: string): Promise<ReviewScope> {
  const { root, error } = await probe(cwd);
  if (error) throw new Error(error);
  if (!root) {
    if (baseRef !== undefined) throw new Error("base_ref requires a Git repository");
    return {};
  }
  const head = await runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const status = await runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!status.ok) throw new Error(status.error);
  const scope: ReviewScope = { head_sha: head.ok ? head.stdout.trim() : undefined, scope_files: parseStatusFiles(status.stdout) };
  if (baseRef === undefined) return scope;
  if (!baseRef.trim()) throw new Error("Invalid base_ref: an empty ref is not allowed");
  const base = await runGit(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${baseRef}^{commit}`]);
  if (!base.ok) throw new Error(`Invalid base_ref ${JSON.stringify(baseRef)}: ${base.error}`);
  if (!head.ok) throw new Error("Cannot review against base_ref before the first HEAD commit");
  const baseSha = base.stdout.trim();
  const merge = await runGit(root, ["merge-base", baseSha, scope.head_sha!]);
  if (!merge.ok) throw new Error(`Cannot resolve merge base: ${merge.error}`);
  const mergeSha = merge.stdout.trim();
  const changed = await runGit(root, ["diff", "--name-only", "-z", `${mergeSha}...${scope.head_sha}`, "--"]);
  if (!changed.ok) throw new Error(changed.error);
  return { ...scope, base_ref: baseRef, base_sha: baseSha, merge_base_sha: mergeSha,
    scope_files: [...new Set([...scope.scope_files!, ...changed.stdout.split("\0").filter(Boolean)])].sort() };
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8));
        i += 3;
        continue;
      }
      const next = inner[++i];
      if (next === "t") bytes.push(0x09);
      else if (next === "n") bytes.push(0x0a);
      else if (next === "r") bytes.push(0x0d);
      else if (next === "\\") bytes.push(0x5c);
      else if (next === '"') bytes.push(0x22);
      else bytes.push(...Buffer.from(next, "utf8"));
    } else {
      bytes.push(...Buffer.from(ch, "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function parseDiffHunks(diffText: string, byFile: Map<string, { deleted: boolean; ranges: string[] }>): void {
  let currentFile: string | undefined;
  let currentOldPath: string | undefined;
  let entry: { deleted: boolean; ranges: string[] } | undefined;
  let inHunk = false;
  const ensureEntry = (file: string) => {
    let found = byFile.get(file);
    if (!found) {
      found = { deleted: false, ranges: [] };
      byFile.set(file, found);
    }
    return found;
  };
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      currentFile = undefined;
      currentOldPath = undefined;
      entry = undefined;
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("--- ")) {
        const oldRaw = line.slice(4);
        if (oldRaw !== "/dev/null") {
          const cleaned = unquoteGitPath(oldRaw);
          currentOldPath = cleaned.startsWith("a/") ? cleaned.slice(2) : cleaned;
        }
        continue;
      }
      if (line.startsWith("+++ ")) {
        const newRaw = line.slice(4);
        if (newRaw === "/dev/null") {
          if (currentOldPath) {
            currentFile = currentOldPath;
            entry = ensureEntry(currentFile);
            entry.deleted = true;
          }
        } else {
          const cleaned = unquoteGitPath(newRaw);
          currentFile = cleaned.startsWith("b/") ? cleaned.slice(2) : cleaned;
          entry = ensureEntry(currentFile);
        }
        continue;
      }
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      if (entry && entry.ranges.length < 8) {
        const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (!match) continue;
        const oldStart = Number(match[1]);
        const newStart = Number(match[3]);
        const newCount = match[4] === undefined ? 1 : Number(match[4]);
        const label = newCount === 0
          ? `-${oldStart}`
          : newCount === 1
            ? `${newStart}`
            : `${newStart}-${newStart + newCount - 1}`;
        if (!entry.ranges.includes(label)) {
          entry.ranges.push(label);
        }
      }
    }
  }
}

export async function collectReviewDiffDigest(
  cwd: string,
  reviewScope?: ReviewScope,
  maxChars = 3500,
): Promise<string | undefined> {
  try {
    if (!reviewScope?.scope_files?.length) return undefined;
    const { root, error } = await probe(cwd);
    if (error || !root) return undefined;

    const targetFiles = reviewScope.scope_files.slice(0, 20);
    const targetSet = new Set(targetFiles);
    const pathspecs = targetFiles.map((f) => `:(literal)${f}`);
    const base = reviewScope.merge_base_sha ?? reviewScope.head_sha;
    const byFile = new Map<string, { deleted: boolean; ranges: string[] }>();

    if (base) {
      const diff = await runGit(root, [
        "-c", "core.quotePath=false",
        "diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv", base, "--", ...pathspecs,
      ]);
      if (diff.ok && diff.stdout) {
        parseDiffHunks(diff.stdout, byFile);
      }
    } else {
      const cached = await runGit(root, [
        "-c", "core.quotePath=false",
        "diff", "--cached", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv", "--", ...pathspecs,
      ]);
      if (cached.ok && cached.stdout) {
        parseDiffHunks(cached.stdout, byFile);
      }
      const worktree = await runGit(root, [
        "-c", "core.quotePath=false",
        "diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv", "--", ...pathspecs,
      ]);
      if (worktree.ok && worktree.stdout) {
        parseDiffHunks(worktree.stdout, byFile);
      }
    }

    const untrackedRes = await runGit(root, [
      "ls-files", "--others", "--exclude-standard", "-z", "--", ...pathspecs,
    ]);
    const untrackedSet = new Set(
      untrackedRes.ok ? untrackedRes.stdout.split("\0").filter(Boolean) : [],
    );

    const lines: string[] = [];
    for (const [file, info] of byFile.entries()) {
      if (!targetSet.has(file)) continue;
      if (info.deleted) {
        lines.push(`- ${file}: (deleted)`);
      } else if (info.ranges.length > 0) {
        lines.push(`- ${file}: lines ${info.ranges.join(", ")}`);
      }
    }
    for (const file of targetFiles) {
      if (!byFile.has(file) && untrackedSet.has(file)) {
        lines.push(`- ${file}: (untracked file)`);
      }
    }
    if (lines.length === 0) return undefined;

    const notice = "...(truncated)";
    const output: string[] = [];
    let used = 0;
    let truncated = false;
    for (const line of lines) {
      const cost = output.length > 0 ? line.length + 1 : line.length;
      if (used + cost > maxChars) {
        truncated = true;
        break;
      }
      output.push(line);
      used += cost;
    }
    if (truncated) {
      while (output.length > 0 && used + 1 + notice.length > maxChars) {
        const removed = output.pop()!;
        used -= output.length > 0 ? removed.length + 1 : removed.length;
      }
      output.push(notice);
    }
    return output.length > 0 ? output.join("\n") : undefined;
  } catch {
    return undefined;
  }
}

/** stash create records tracked preimages without pushing a stash or changing staged content. */
export async function captureTurnBaseline(cwd: string): Promise<string | undefined> {
  const { root, error } = await probe(cwd);
  if (error) throw new Error(error);
  if (!root) return undefined;
  const head = await runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (!head.ok) {
    if (head.stderr.trim()) throw new Error(head.error);
    return undefined;
  }
  return trackedBaseline(root, head.stdout.trim());
}

function relativePath(value: string): string | undefined {
  const windows = process.platform === "win32";
  const normalized = path.posix.normalize(windows ? value.replaceAll("\\", "/") : value);
  if (path.posix.isAbsolute(normalized) || (windows && /^[A-Za-z]:/.test(normalized)) ||
      normalized === ".." || normalized.startsWith("../")) return undefined;
  return normalized.replace(/\/$/, "") || ".";
}

export function findUnexpectedChangedFiles(files: string[], allowedPaths?: string[], cwdRelativePrefix = "", repoRoot?: string): string[] | undefined {
  if (allowedPaths === undefined) return undefined;
  const prefix = relativePath(cwdRelativePrefix) ?? ".";
  const canonicalRoot = repoRoot ? canonicalizeExistingPath(repoRoot) : undefined;
  const allowed = allowedPaths.flatMap((entry) => {
    const absolute = path.isAbsolute(entry);
    let value: string | undefined;
    if (absolute && repoRoot) {
      if (canonicalRoot) {
        value = relativePath(path.relative(canonicalRoot, canonicalizeParentPreservingLeaf(entry)));
        if (value === undefined && canonicalizeExistingPath(entry) === canonicalRoot) {
          value = ".";
        }
      }
      if (value === undefined) {
        value = relativePath(path.relative(repoRoot, entry));
      }
    } else {
      value = relativePath(entry);
    }
    if (value === undefined) return [];
    if (absolute || prefix === "." || value === prefix || value.startsWith(`${prefix}/`)) return [value];
    return [value === "." ? prefix : `${prefix}/${value}`];
  });
  return [...new Set(files.map((file) => relativePath(file) ?? file))].filter((file) =>
    relativePath(file) === undefined || !allowed.some((prefix) => prefix === "." || file === prefix || file.startsWith(`${prefix}/`))).sort();
}

const PATCH_NOTICE = "\n...(turn diff truncated; inspect the workspace for omitted content)\n";

function limitPatch(content: Buffer, maxBytes: number, truncated: boolean): string {
  const text = content.toString("utf8");
  if (!truncated && Buffer.byteLength(text) <= maxBytes) return text;
  const notice = [PATCH_NOTICE, "\n...(truncated)\n", "truncated"].find((text) => Buffer.byteLength(text) <= maxBytes) ?? "!";
  const available = maxBytes - Buffer.byteLength(notice);
  const prefix = new StringDecoder("utf8").write(Buffer.from(text).subarray(0, available));
  const end = prefix.lastIndexOf("\n") + 1;
  let complete = 0;
  let inFile = false;
  let hasHunks = false;
  let oldLines = 0, newLines = 0;
  for (let start = 0; start < end;) {
    const next = prefix.indexOf("\n", start) + 1;
    const line = prefix.slice(start, next - 1);
    if (line.startsWith("diff --git ")) {
      if (inFile && !hasHunks) complete = start;
      inFile = true;
      hasHunks = false;
      oldLines = newLines = 0;
    } else if (!inFile) {
      complete = next;
    } else {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        hasHunks = true;
        oldLines = Number(hunk[1] ?? 1);
        newLines = Number(hunk[2] ?? 1);
      } else if (oldLines || newLines) {
        if (line[0] === " " || line[0] === "-") oldLines--;
        if (line[0] === " " || line[0] === "+") newLines--;
        if (!oldLines && !newLines) complete = next;
      } else if (complete === start && line.startsWith("\\ No newline at end of file")) {
        complete = next;
      }
    }
    start = next;
  }
  if (inFile && !hasHunks && prefix.startsWith("diff --git ", end)) complete = end;
  return safeSliceHead(prefix, complete) + notice;
}

function runGitDiffStream(
  cwd: string,
  args: string[],
  maxBytes: number,
  allowedExitCodes = new Set([0]),
): Promise<{ content: Buffer; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...gitEnvironment(), GIT_OPTIONAL_LOCKS: "0" },
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Turn diff timed out")); }, 15000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      if (bytes + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - bytes));
        truncated = true;
        child.kill("SIGTERM");
      } else {
        chunks.push(chunk);
        bytes += chunk.length;
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr = safeSliceTail(stderr + chunk, 2000); });
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (!truncated && (code === null || !allowedExitCodes.has(code))) {
        reject(new Error(`Cannot collect turn diff: ${stderr}`));
      } else {
        resolve({ content: Buffer.concat(chunks), truncated });
      }
    });
  });
}

/** Generate a bounded unified patch natively via `git diff` without temp directory copies. */
export async function collectTurnPatch(
  cwd: string,
  baselineRef: string | undefined,
  turnChangedFiles: string[],
  maxBytes = 2 * 1024 * 1024,
  beforeUntracked: Record<string, string> = {},
  snapshots?: TurnSnapshots,
  prepared?: TurnDiffPlan,
): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("maxBytes must be a positive safe integer");
  const { root, baseline, tracked, untracked, index } = prepared ?? await prepareTurnDiff(cwd, baselineRef, turnChangedFiles, snapshots);
  if (!root) return "(turn diff unavailable outside a Git repository)\n";

  const parts: Buffer[] = [];
  let remaining = maxBytes;
  let truncated = false;

  if (index) {
    const res = await runGitDiffStream(root, [
      "diff-tree", "-r", "--no-commit-id", "-p", "--binary", "--no-color", "--no-ext-diff", "--no-textconv",
      index.oldTree, index.newTree, "--", ...index.files.map((file) => ":(literal)" + file),
    ], remaining);
    parts.push(res.content);
    remaining -= res.content.length;
    truncated = res.truncated;
  }
  if (!truncated && baseline && tracked.length) {
    const res = await runGitDiffStream(root,
      ["diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", baseline, "--", ...tracked.map((file) => ":(literal)" + file)],
      remaining);
    parts.push(res.content);
    remaining -= res.content.length;
    truncated = res.truncated;
  }

  let diffCount = 0;
  for (const file of untracked) {
    if (truncated) break;
    if (Object.hasOwn(beforeUntracked, file)) {
      let removed = false;
      try { await fs.promises.lstat(path.join(root, file)); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; removed = true; }
      const note = Buffer.from(`# ${removed ? "removed" : "skipped"} pre-existing untracked file (no saved preimage): ${file}\n`);
      parts.push(note.subarray(0, remaining));
      if (note.length > remaining) truncated = true;
      remaining = Math.max(0, remaining - note.length);
      continue;
    }
    let stat: fs.Stats | undefined;
    try { stat = await fs.promises.lstat(path.join(root, file)); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    if (!stat || (!stat.isFile() && !stat.isSymbolicLink())) continue;
    if (diffCount >= MAX_UNTRACKED_DIFFS) {
      truncated = true;
      break;
    }
    diffCount++;
    const res = await runGitDiffStream(
      root,
      ["diff", "--no-index", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", "--", "/dev/null", file],
      remaining,
      new Set([0, 1]),
    );
    if (res.content.length > 0) {
      parts.push(res.content);
      remaining = Math.max(0, remaining - res.content.length);
    }
    if (res.truncated) { truncated = true; break; }
  }

  return limitPatch(Buffer.concat(parts), maxBytes, truncated);
}
