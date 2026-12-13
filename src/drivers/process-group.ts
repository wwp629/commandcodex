import { StringDecoder } from "node:string_decoder";
import {
  isProcessAlive,
  isProcessGroupAlive,
  snapshotProcessGroupMembers,
  type ProcessGroupMemberSnapshot,
} from "../store/process-identity.js";

export const LINE_TRUNCATED_SUFFIX = "...(line truncated)";

export interface ProcessGroupKillOptions {
  expectedIdentity?: string;
  strictIdentity?: boolean;
  knownMembers?: ProcessGroupMemberSnapshot[];
}

function mergeGroupMembers(
  base: ProcessGroupMemberSnapshot[] | undefined,
  extra: ProcessGroupMemberSnapshot[] | undefined,
): ProcessGroupMemberSnapshot[] {
  if (!base?.length && !extra?.length) return [];
  const merged = new Map<number, ProcessGroupMemberSnapshot>();
  for (const member of [...(base ?? []), ...(extra ?? [])]) {
    merged.set(member.pid, member);
  }
  return [...merged.values()];
}

/** Send SIGKILL to the child process group, falling back to the single pid. */
export function forceKillProcessGroup(pid: number | undefined, options?: ProcessGroupKillOptions): boolean {
  if (!pid || pid <= 0) return false;
  if (!options?.strictIdentity) {
    try {
      process.kill(-pid, "SIGKILL");
      return true;
    } catch {
      try {
        process.kill(pid, "SIGKILL");
        return true;
      } catch {
        return false;
      }
    }
  }

  let signaled = false;
  let killedGroup = false;
  if (isProcessGroupAlive(pid, options.expectedIdentity, { strictIdentity: true, knownMembers: options.knownMembers })) {
    try {
      process.kill(-pid, "SIGKILL");
      killedGroup = true;
      signaled = true;
    } catch {
      // Group may have exited; fall through to verified leader and known members.
    }
  }
  if (!killedGroup && isProcessAlive(pid, options.expectedIdentity, { strictIdentity: true })) {
    try {
      process.kill(pid, "SIGKILL");
      signaled = true;
    } catch {
      // Process already gone.
    }
  }
  for (const member of options.knownMembers ?? []) {
    if (isProcessAlive(member.pid, member.identity, { strictIdentity: true })) {
      try {
        process.kill(member.pid, "SIGKILL");
        signaled = true;
      } catch {
        // Member already gone.
      }
    }
  }
  return signaled;
}

/** Terminate a process group, escalating to SIGKILL after the grace period. */
export function killProcessGroup(
  pid: number | undefined,
  graceMs = 3000,
  options?: ProcessGroupKillOptions,
): NodeJS.Timeout | undefined {
  if (!pid || pid <= 0) return undefined;
  if (!options?.strictIdentity) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        return undefined;
      }
    }

    const timer = setTimeout(() => forceKillProcessGroup(pid), Math.max(50, graceMs));
    timer.unref();
    return timer;
  }

  const currentMembers = options.knownMembers !== undefined
    ? []
    : options.expectedIdentity
      ? snapshotProcessGroupMembers(pid, options.expectedIdentity)
      : [];
  const mergedMembers = mergeGroupMembers(options.knownMembers, currentMembers);
  let signaled = false;
  if (isProcessGroupAlive(pid, options.expectedIdentity, { strictIdentity: true, knownMembers: mergedMembers })) {
    try {
      process.kill(-pid, "SIGTERM");
      signaled = true;
    } catch {
      // Group signal failed; fall back only when verified leader is still alive.
    }
  }
  if (!signaled && isProcessAlive(pid, options.expectedIdentity, { strictIdentity: true })) {
    try {
      process.kill(pid, "SIGTERM");
      signaled = true;
    } catch {
      return undefined;
    }
  }
  if (!signaled) return undefined;

  const timer = setTimeout(
    () => forceKillProcessGroup(pid, { ...options, knownMembers: mergedMembers }),
    Math.max(50, graceMs),
  );
  timer.unref();
  return timer;
}

/**
 * Read UTF-8 lines using a fixed-size buffer. Emit an oversized line's prefix
 * once, then discard its remaining bytes through the next newline.
 */
export function createBoundedLineReader(
  onLine: (line: string, truncated: boolean) => void,
  maxLineBytes = 256 * 1024,
): { push: (chunk: string | Buffer) => void; flush: () => void } {
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes <= 0) {
    throw new RangeError("maxLineBytes must be a positive safe integer");
  }

  const buffer = Buffer.allocUnsafe(maxLineBytes);
  let length = 0;
  let discarding = false;

  const emit = (truncated: boolean): void => {
    const bytes = buffer.subarray(0, length);
    // A clipped prefix may end inside a UTF-8 character. Leave that character out.
    const text = truncated
      ? new StringDecoder("utf8").write(bytes)
      : bytes.toString("utf8");
    length = 0;
    onLine(text.replace(/\r$/, "") + (truncated ? LINE_TRUNCATED_SUFFIX : ""), truncated);
  };

  return {
    push(chunk) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      let start = 0;
      while (start < bytes.length) {
        const newline = bytes.indexOf(10, start);
        const end = newline === -1 ? bytes.length : newline;
        if (!discarding) {
          const remaining = maxLineBytes - length;
          const copied = Math.min(end - start, remaining);
          bytes.copy(buffer, length, start, start + copied);
          length += copied;
          if (end - start > remaining) {
            emit(true);
            discarding = true;
          }
        }
        if (newline === -1) break;
        if (!discarding) emit(false);
        discarding = false;
        start = end + 1;
      }
    },
    flush() {
      if (!discarding && length > 0) emit(false);
      length = 0;
      discarding = false;
    },
  };
}
