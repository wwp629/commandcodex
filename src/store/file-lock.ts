import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorkerProcessRef } from "../types.js";
import { isProcessAlive, isProcessGroupAlive, readProcessIdentity, readSelfProcessIdentity } from "./process-identity.js";

export * from "./process-identity.js";

interface Owner {
  pid: number;
  pid_identity?: string;
  worker_pid?: number;
  worker_identity?: string;
  surviving_workers?: WorkerProcessRef[];
  token: string;
}

export interface FileLock {
  readonly file: string;
  readonly token: string;
  setWorkerPid(pid: number | undefined, identity?: string | null): void;
  setSurvivingWorkers(workers: WorkerProcessRef[]): void;
  transferTo(pid: number, identity?: string | null): void;
  release(): void;
}

function readLockOwner(file: string): Owner | undefined {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as Owner; }
  catch { return undefined; }
}

function readLockOwnerForRelease(file: string): Owner | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return JSON.parse(raw) as Owner;
  } catch {
    return undefined;
  }
}

function writeLockOwner(file: string, owner: Owner): void {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* Preserve the original write error. */ }
    throw err;
  }
}

function makeLockHandle(file: string, owner: Owner): FileLock {
  return {
    file,
    token: owner.token,
    setWorkerPid(pid, identity) {
      if (readLockOwner(file)?.token !== owner.token) throw new Error(`Lost ownership of ${file}`);
      const update = { worker_pid: pid, worker_identity: identity === undefined ? readProcessIdentity(pid) : identity ?? undefined };
      writeLockOwner(file, { ...owner, ...update });
      Object.assign(owner, update);
    },
    setSurvivingWorkers(workers) {
      const current = readLockOwner(file);
      if (current?.token !== owner.token) throw new Error("Lost ownership of " + file);
      const updated = { ...current, surviving_workers: workers };
      writeLockOwner(file, updated);
      Object.assign(owner, updated);
    },
    transferTo(pid, identity) {
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid transfer pid for ${file}`);
      if (readLockOwner(file)?.token !== owner.token) throw new Error(`Lost ownership of ${file}`);
      const update = { pid, pid_identity: identity === undefined ? readProcessIdentity(pid) : identity ?? undefined };
      writeLockOwner(file, { ...owner, ...update });
      Object.assign(owner, update);
    },
    release() {
      const current = readLockOwnerForRelease(file);
      if (current?.token !== owner.token) return;
      if (current.pid === process.pid) unlinkIfPresent(file);
      else {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (stat) moveLock(file, stat, owner.token, makeOwner());
      }
    },
  };
}

/** Adopt an exclusive lease transferred from a parent process to a detached job runner. */
export function adoptFileLock(file: string, token: string): FileLock {
  const current = readLockOwner(file);
  if (!current || current.token !== token) {
    throw new Error(`Cannot adopt lock ${file}: ownership token mismatch`);
  }
  const owner: Owner = { ...current, pid: process.pid, pid_identity: readSelfProcessIdentity() };
  writeLockOwner(file, owner);
  return makeLockHandle(file, owner);
}

function unlinkIfPresent(file: string): void {
  try { fs.unlinkSync(file); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
}

function makeOwner(): Owner {
  return { pid: process.pid, pid_identity: readSelfProcessIdentity(), token: crypto.randomUUID() };
}

function lockMovePending(file: string): boolean {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.stale.`;
  return fs.readdirSync(dir).some((name) => {
    if (!name.startsWith(prefix) || !name.endsWith(".moving")) return false;
    const owner = readLockOwner(path.join(dir, name));
    return owner !== undefined && isProcessAlive(owner.pid, owner.pid_identity);
  });
}

function moveLock(file: string, stat: fs.Stats, token: string | undefined, owner: Owner): boolean {
  const tombstone = `${file}.stale.${owner.token}`;
  const moving = `${tombstone}.moving`;
  writeLockOwner(moving, owner);
  try {
    const current = fs.statSync(file, { throwIfNoEntry: false });
    if (current?.ino !== stat.ino || current.dev !== stat.dev || readLockOwner(file)?.token !== token) return false;
    try { fs.renameSync(file, tombstone); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
    const moved = fs.statSync(tombstone);
    if (moved.ino === stat.ino && moved.dev === stat.dev && readLockOwner(tombstone)?.token === token) {
      unlinkIfPresent(tombstone);
      return true;
    }
    try {
      fs.linkSync(tombstone, file);
      unlinkIfPresent(tombstone);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    return false;
  } finally {
    unlinkIfPresent(moving);
  }
}

function tryCreateLock(file: string, owner: Owner): boolean {
  let fd: number;
  try { fd = fs.openSync(file, "wx", 0o600); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try { fs.writeFileSync(fd, JSON.stringify(owner)); }
  finally { fs.closeSync(fd); }
  if (lockMovePending(file)) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat) moveLock(file, stat, owner.token, makeOwner());
    return false;
  }
  return readLockOwner(file)?.token === owner.token;
}

function isStaleLock(stat: fs.Stats, owner: Owner | undefined): boolean {
  if (owner) {
    return Number.isSafeInteger(owner.pid) && !isProcessAlive(owner.pid, owner.pid_identity) &&
      !isProcessAlive(owner.worker_pid, owner.worker_identity) && !isProcessGroupAlive(owner.worker_pid, owner.worker_identity) &&
      !owner.surviving_workers?.some(({ pid, identity }) => pid > 0 && isProcessAlive(pid, identity));
  }
  return Date.now() - stat.mtimeMs > 30_000;
}

function tryAcquireReclaimGuard(file: string, owner: Owner): boolean {
  if (tryCreateLock(file, owner)) return true;
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return tryCreateLock(file, owner);
  const previous = readLockOwner(file);
  if (previous && Number.isSafeInteger(previous.pid) && previous.pid > 0) {
    if (isProcessAlive(previous.pid, previous.pid_identity)) return false;
  } else if (Date.now() - stat.mtimeMs <= 5000) return false;
  return !lockMovePending(file) && moveLock(file, stat, previous?.token, owner) && tryCreateLock(file, owner);
}

/** An exclusive, cross-process lease; live detached workers retain ownership after a crash. */
export function acquireFileLock(file: string, timeoutMs = 5000): FileLock {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const reclaimFile = `${file}.reclaim`;
  for (;;) {
    const owner = makeOwner();
    if (tryCreateLock(file, owner)) return makeLockHandle(file, owner);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    const previous = readLockOwner(file);
    if (!stat && tryCreateLock(file, owner)) return makeLockHandle(file, owner);
    if (stat && isStaleLock(stat, previous) && tryAcquireReclaimGuard(reclaimFile, owner)) {
      try {
        if (readLockOwner(reclaimFile)?.token === owner.token &&
            moveLock(file, stat, previous?.token, owner) && tryCreateLock(file, owner)) return makeLockHandle(file, owner);
      } finally {
        if (readLockOwner(reclaimFile)?.token === owner.token) unlinkIfPresent(reclaimFile);
      }
    }
    if (Date.now() >= deadline) throw new Error(`Resource is busy (lock: ${file})`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

export function withFileLock<T>(file: string, action: () => T): T {
  const lock = acquireFileLock(file);
  try { return action(); }
  finally { lock.release(); }
}
