import { spawn } from "node:child_process";
import { isProcessAlive, isProcessGroupAlive, readProcessIdentity, snapshotProcessGroupMembers, type ProcessGroupMemberSnapshot } from "../store/process-identity.js";
import type { DriverCallbacks, WorkerCancelOptions, WorkerHandle } from "../types.js";
import { createBoundedLineReader, forceKillProcessGroup, killProcessGroup } from "./process-group.js";

interface SubprocessRequest {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  maxLineBytes: number;
  workerLabel: string;
  skipBlankLines?: boolean;
}

export function startSubprocess(
  { executable, args, cwd, env, prompt, maxLineBytes, workerLabel, skipBlankLines }: SubprocessRequest,
  callbacks: DriverCallbacks,
): WorkerHandle {
  const stdout = createBoundedLineReader((line, truncated) => {
    if (truncated) callbacks.onLineTruncated?.();
    if (!skipBlankLines || line.trim().length > 0) callbacks.onStdoutLine(line, truncated);
  }, maxLineBytes);

  const child = spawn(executable, args, {
    cwd,
    env,
    detached: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pidIdentity = readProcessIdentity(child.pid);
  callbacks.onSpawned?.(child.pid, pidIdentity ?? null);

  let exited = false;
  let leaderExited = false;
  let knownMembers: ProcessGroupMemberSnapshot[] = [];
  let pipeDrainTimedOut = false;
  let killTimer: NodeJS.Timeout | undefined;
  let drainTimer: NodeJS.Timeout | undefined;

  const finish = (
    exitCode: number | null,
    signal: string | null,
    error?: string,
  ): void => {
    if (exited) return;
    exited = true;
    clearTimeout(drainTimer);
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
    stdout.flush();
    callbacks.onExit({ exitCode, signal, error, ...(pipeDrainTimedOut && { pipeDrainTimedOut }) });
  };

  child.stdout.on("data", (chunk: Buffer) => {
    callbacks.onActivity?.();
    stdout.push(chunk);
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    callbacks.onStderrChunk(chunk);
  });

  child.on("error", (err: Error) => {
    finish(null, null, `Failed to spawn ${workerLabel} (${executable}): ${err.message}`);
  });

  child.on("exit", (code, signal) => {
    leaderExited = true;
    if (exited) return;
    drainTimer = setTimeout(() => {
      pipeDrainTimedOut = true;
      child.stdout.destroy();
      child.stderr.destroy();
      finish(code, signal);
    }, 250);
    drainTimer.unref();
  });
  child.on("close", (code, signal) => {
    finish(code, signal);
  });

  child.stdin.on("error", () => {});
  child.stdin.end(prompt);

  const mergeMembers = (extra?: ProcessGroupMemberSnapshot[]) => {
    if (!extra?.length) return;
    const merged = new Map<number, ProcessGroupMemberSnapshot>();
    for (const member of [...knownMembers, ...extra]) merged.set(member.pid, member);
    knownMembers = [...merged.values()];
  };
  const captureMembers = () => {
    if (leaderExited || !child.pid || !pidIdentity) return;
    mergeMembers(snapshotProcessGroupMembers(child.pid, pidIdentity));
  };

  return {
    pid: child.pid,
    disconnect: () => {
      exited = true;
      clearTimeout(killTimer);
      clearTimeout(drainTimer);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
    },
    cancel: (graceMs?: number, options?: WorkerCancelOptions) => {
      if (exited) return true;
      if (options?.knownMembers !== undefined) mergeMembers(options.knownMembers);
      else captureMembers();
      if (killTimer) clearTimeout(killTimer);
      killTimer = killProcessGroup(child.pid, graceMs, {
        expectedIdentity: pidIdentity,
        strictIdentity: true,
        knownMembers,
      });
      if (killTimer) return true;
      if (child.pid && (isProcessAlive(child.pid, pidIdentity) ||
          isProcessGroupAlive(child.pid, pidIdentity) ||
          knownMembers.some((member) => isProcessAlive(member.pid, member.identity)))) {
        return false;
      }
      return true;
    },
    forceKill: (options?: WorkerCancelOptions) => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (options?.knownMembers !== undefined) mergeMembers(options.knownMembers);
      else if (!exited) captureMembers();
      return forceKillProcessGroup(child.pid, {
        expectedIdentity: pidIdentity,
        strictIdentity: true,
        knownMembers,
      });
    },
  };
}
