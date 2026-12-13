import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function isDeadState(state: string | undefined): boolean {
  return state === "Z" || state === "X" || state === "x";
}

let bootId: string | null | undefined;
let darwinBootId: string | null | undefined;
let darwinPython: string | null | undefined;
let darwinBackend: DarwinBackendHooks | undefined;

function queryDarwinProcWithPython<T>(python: string, kind: "process" | "group", id: number): T | undefined {
  try {
    const output = execFileSync(python, ["-I", "-S", "-c", darwinProcScript, kind, String(id)], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(output) as T;
  } catch {
    return undefined;
  }
}

function probeDarwinPythonCandidate(candidate: string): boolean {
  if (darwinBackend?.probePython) {
    const proc = darwinBackend.probePython(candidate);
    return Boolean(proc?.exists && typeof proc.startUsec === "number" && Number.isSafeInteger(proc.startUsec));
  }
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    if (!fs.statSync(candidate).isFile()) return false;
  } catch {
    return false;
  }
  const proc = queryDarwinProcWithPython<DarwinProcess>(candidate, "process", process.pid);
  return Boolean(proc?.exists && typeof proc.startUsec === "number" && Number.isSafeInteger(proc.startUsec));
}

function resolveDarwinPython(): string | null {
  if (darwinPython === undefined) {
    const candidates = darwinBackend?.pythonCandidates ?? [
      "/opt/homebrew/bin/python3",
      "/usr/local/bin/python3",
      "/Library/Developer/CommandLineTools/usr/bin/python3",
      "/Applications/Xcode.app/Contents/Developer/usr/bin/python3",
      "/Library/Frameworks/Python.framework/Versions/Current/bin/python3",
    ];
    darwinPython = candidates.find((candidate) => probeDarwinPythonCandidate(candidate)) ?? null;
  }
  return darwinPython;
}

const darwinProcScript = `
import ctypes as c
import errno
import json
import struct
import sys

lib = c.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
lib.proc_pidinfo.argtypes = (c.c_int, c.c_int, c.c_uint64, c.c_void_p, c.c_int)
lib.proc_pidinfo.restype = c.c_int
lib.proc_listpids.argtypes = (c.c_uint32, c.c_uint32, c.c_void_p, c.c_int)
lib.proc_listpids.restype = c.c_int

def read_process(pid):
    buf = c.create_string_buffer(136)
    c.set_errno(0)
    size = lib.proc_pidinfo(pid, 3, 0, buf, c.sizeof(buf))
    if size == 0 and c.get_errno() == errno.ESRCH:
        return {"exists": False}
    if size != c.sizeof(buf):
        raise OSError(c.get_errno(), "proc_pidinfo")
    status, = struct.unpack_from("<I", buf, 4)
    member_pgid, = struct.unpack_from("<I", buf, 100)
    sec, usec = struct.unpack_from("<QQ", buf, 120)
    return {"exists": True, "pgid": member_pgid, "state": "Z" if status == 5 else "R", "startUsec": sec * 1000000 + usec}

def read_group(pgid):
    before = read_process(pgid)
    for capacity in (256, 512):
        pids = (c.c_int * capacity)()
        c.set_errno(0)
        size = lib.proc_listpids(2, pgid, pids, c.sizeof(pids))
        if size < 0 or (size == 0 and c.get_errno() not in (0, errno.ESRCH)):
            raise OSError(c.get_errno(), "proc_listpids")
        if size < c.sizeof(pids):
            break
    else:
        raise OSError("process group exceeds buffer")
    members = []
    for pid in pids[:size // c.sizeof(c.c_int)]:
        if pid <= 0 or pid == pgid:
            continue
        proc = read_process(pid)
        if proc["exists"] and proc["pgid"] == pgid:
            members.append({"pid": pid, "pgid": proc["pgid"], "state": proc["state"], "startUsec": proc["startUsec"]})
    after = read_process(pgid)
    if after["exists"] and after["pgid"] == pgid:
        if not before["exists"] or before["startUsec"] != after["startUsec"]:
            return []
        members.append({"pid": pgid, "pgid": after["pgid"], "state": after["state"], "startUsec": after["startUsec"]})
    return members

read = read_process if sys.argv[1] == "process" else read_group
print(json.dumps(read(int(sys.argv[2]))))
`;

function queryDarwinProc<T>(kind: "process" | "group", id: number): T | undefined {
  const python = resolveDarwinPython();
  if (!python) return undefined;
  return queryDarwinProcWithPython<T>(python, kind, id);
}

function readBootId(): string | null {
  if (bootId === undefined) {
    try { bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null; }
    catch { bootId = null; }
  }
  return bootId;
}

function readDarwinBootId(): string | null {
  if (darwinBackend?.readBootId) return darwinBackend.readBootId();
  if (darwinBootId === undefined) {
    try {
      const raw = execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], {
        encoding: "utf8",
        timeout: 1000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const match = /\bsec\s*=\s*(\d+)/.exec(raw);
      darwinBootId = match ? match[1] : null;
    } catch {
      darwinBootId = null;
    }
  }
  return darwinBootId;
}

function parseDarwinLstart(raw: string): number | undefined {
  const ms = Date.parse(`${raw.trim()} UTC`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

export interface DarwinStartTimes {
  startSec?: number;
  startUsec?: number;
}

export type DarwinProcess = DarwinStartTimes & { exists: boolean; pgid?: number; state?: string };
export type DarwinGroupMember = DarwinStartTimes & { pid?: number; pgid?: number; state: string };
export type DarwinMatchStatus = "match" | "mismatch" | "uncertain";

export interface ProcessGroupMemberSnapshot {
  pid: number;
  identity: string;
}

export interface ProcessLivenessOptions {
  strictIdentity?: boolean;
  knownMembers?: ProcessGroupMemberSnapshot[];
}

export interface DarwinBackendHooks {
  readBootId?: () => string | null;
  queryNative?: (kind: "process" | "group", id: number) => DarwinProcess | DarwinGroupMember[] | undefined;
  runPs?: (args: string[]) => string | undefined;
  readProcess?: (pid: number) => DarwinProcess | undefined;
  readGroup?: (pgid: number) => DarwinGroupMember[] | undefined;
  pythonCandidates?: string[];
  probePython?: (candidate: string) => DarwinProcess | undefined;
}

export function setDarwinBackendForTests(hooks?: DarwinBackendHooks): void {
  darwinBackend = hooks;
  darwinBootId = undefined;
  darwinPython = undefined;
}

export function isDarwinNativeProbeAvailable(): boolean {
  if (darwinBackend?.pythonCandidates || darwinBackend?.probePython) {
    return resolveDarwinPython() !== null;
  }
  if (darwinBackend?.queryNative) return darwinBackend.queryNative("process", process.pid) !== undefined;
  if (darwinBackend?.readProcess) return true;
  if (darwinBackend?.runPs) return false;
  return resolveDarwinPython() !== null;
}

export function darwinStrictIdentityNotice(
  identity?: string,
  target = "the process",
  probe?: { pid?: number; pgid?: number },
): string | undefined {
  if (process.platform !== "darwin") return undefined;
  const epermNotice = `signaling ${target} was denied with EPERM (owned by another user or restricted); verify and stop ${target} manually`;
  if ((probe?.pid !== undefined && signalPermissionDenied(probe.pid) && isProcessAlive(probe.pid, identity)) ||
      (probe?.pgid !== undefined && signalPermissionDenied(-probe.pgid) && isProcessGroupAlive(probe.pgid, identity))) {
    return epermNotice;
  }
  const parsed = identity ? parseDarwinStart(identity.split(":")[1] ?? "") : undefined;
  if (parsed?.unit === "sec") {
    return `recorded identity for ${target} has only 1-second resolution (cannot be upgraded for an already-running process); verify and stop ${target} manually (install python3 so future jobs record microsecond identities)`;
  }
  if (!isDarwinNativeProbeAvailable()) {
    return `macOS native microsecond process probe (python3) is unavailable; install python3 (e.g. Xcode Command Line Tools or Homebrew) for strict verification, or verify and stop ${target} manually`;
  }
  if (!identity) {
    return `process identity for ${target} was not recorded; verify and stop ${target} manually`;
  }
  if (probe?.pid !== undefined && isProcessAlive(probe.pid, identity) &&
      !isProcessAlive(probe.pid, identity, { strictIdentity: true })) {
    return `microsecond verification for ${target} fell back to second-resolution or unreadable data; verify and stop ${target} manually`;
  }
  if (probe?.pgid !== undefined && isProcessGroupAlive(probe.pgid, identity) &&
      !isProcessGroupAlive(probe.pgid, identity, { strictIdentity: true })) {
    const leader = readDarwinProcess(probe.pgid);
    if (leader && !leader.exists) {
      return `the original leader for ${target} has already exited and surviving group members could not be strictly attributed; verify and stop ${target} manually`;
    }
    return `microsecond verification for ${target} fell back to second-resolution or unreadable data; verify and stop ${target} manually`;
  }
  return undefined;
}

function signalPermissionDenied(targetPid: number): boolean {
  try {
    process.kill(targetPid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function pidSignalExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readDarwinProcess(pid: number): DarwinProcess | undefined {
  if (darwinBackend?.readProcess) return darwinBackend.readProcess(pid);
  const native = darwinBackend?.queryNative
    ? darwinBackend.queryNative("process", pid) as DarwinProcess | undefined
    : darwinBackend?.runPs
      ? undefined
      : queryDarwinProc<DarwinProcess>("process", pid);
  if (native !== undefined) return native;
  try {
    const args = ["-p", String(pid), "-o", "stat=,lstart="];
    const output = darwinBackend?.runPs
      ? darwinBackend.runPs(args)
      : execFileSync("/bin/ps", args, {
          encoding: "utf8",
          timeout: 1000,
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        });
    if (output === undefined) return undefined;
    const raw = output.trim();
    if (!raw) return pidSignalExists(pid) ? undefined : { exists: false };
    const match = /^(\S+)\s+(.+)$/.exec(raw);
    if (!match) return undefined;
    return { exists: true, state: match[1][0], startSec: parseDarwinLstart(match[2]) };
  } catch (err) {
    if ((err as { status?: number | null }).status === 1) {
      return pidSignalExists(pid) ? undefined : { exists: false };
    }
    return undefined;
  }
}

function readDarwinProcessGroup(pgid: number): DarwinGroupMember[] | undefined {
  if (darwinBackend?.readGroup) return darwinBackend.readGroup(pgid);
  const native = darwinBackend?.queryNative
    ? darwinBackend.queryNative("group", pgid) as DarwinGroupMember[] | undefined
    : darwinBackend?.runPs
      ? undefined
      : queryDarwinProc<DarwinGroupMember[]>("group", pgid);
  if (native !== undefined) return native;
  try {
    const args = ["-A", "-o", "pid=,pgid=,stat=,lstart="];
    const raw = darwinBackend?.runPs
      ? darwinBackend.runPs(args)
      : execFileSync("/bin/ps", args, {
          encoding: "utf8",
          timeout: 1500,
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        });
    if (raw === undefined) return undefined;
    const members: DarwinGroupMember[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      if (match && Number(match[2]) === pgid) {
        members.push({ pid: Number(match[1]), pgid, state: match[3][0], startSec: parseDarwinLstart(match[4]) });
      }
    }
    return members;
  } catch {
    return undefined;
  }
}

export type DarwinStartUnit = "usec" | "sec";

export function parseDarwinStart(raw: string): { value: number; unit: DarwinStartUnit } | undefined {
  const match = /^([us]?)(\d+)$/.exec(raw);
  if (!match) return undefined;
  const value = Number(match[2]);
  if (!Number.isSafeInteger(value)) return undefined;
  const unit = match[1] === "u" || (!match[1] && value >= 1e12) ? "usec" : "sec";
  return { value, unit };
}

function darwinStartInUnit(proc: DarwinStartTimes, unit: DarwinStartUnit): number | undefined {
  if (unit === "usec") return proc.startUsec;
  return proc.startUsec === undefined ? proc.startSec : Math.floor(proc.startUsec / 1_000_000);
}

function statusSatisfiesLiveness(status: DarwinMatchStatus, options?: ProcessLivenessOptions): boolean {
  return status === "match" || (!options?.strictIdentity && status === "uncertain");
}

export function darwinProcessIdentityStatus(
  proc: DarwinProcess | undefined,
  expected: { value: number; unit: DarwinStartUnit },
  permissionDenied = false,
): DarwinMatchStatus {
  if (!proc) return "uncertain";
  if (!proc.exists) return permissionDenied ? "uncertain" : "mismatch";
  if (isDeadState(proc.state)) return "mismatch";
  if (expected.unit === "usec") {
    if (proc.startUsec !== undefined) return proc.startUsec === expected.value ? "match" : "mismatch";
    if (proc.startSec !== undefined) {
      const expectedSec = Math.floor(expected.value / 1_000_000);
      return proc.startSec === expectedSec ? "uncertain" : "mismatch";
    }
    return "uncertain";
  }
  const sec = darwinStartInUnit(proc, "sec");
  if (sec === undefined) return "uncertain";
  return sec === expected.value ? "uncertain" : "mismatch";
}

export function darwinProcessMatchesIdentity(
  proc: DarwinProcess | undefined,
  expected: { value: number; unit: DarwinStartUnit },
  permissionDenied = false,
  options?: ProcessLivenessOptions,
): boolean {
  return statusSatisfiesLiveness(darwinProcessIdentityStatus(proc, expected, permissionDenied), options);
}

export function darwinGroupIdentityStatus(
  leader: DarwinProcess | undefined,
  members: DarwinGroupMember[] | undefined,
  expected: { value: number; unit: DarwinStartUnit } | undefined,
  expectedPgid?: number,
): DarwinMatchStatus {
  const belongsToGroup = (member: DarwinGroupMember): boolean =>
    expectedPgid === undefined || member.pgid === undefined || member.pgid === expectedPgid;
  if (!expected) {
    if (leader?.exists && !isDeadState(leader.state)) return "match";
    if (members === undefined) return "uncertain";
    return members.some((member) => belongsToGroup(member) && !isDeadState(member.state)) ? "match" : "mismatch";
  }
  if (expected.unit === "sec") {
    let replacementSec = Infinity;
    let leaderAmbiguous = false;
    let status: DarwinMatchStatus = "mismatch";
    if (leader?.exists) {
      const leaderSec = darwinStartInUnit(leader, "sec");
      if (leaderSec === undefined || leaderSec === expected.value) {
        leaderAmbiguous = true;
        if (!isDeadState(leader.state)) status = "uncertain";
      } else {
        replacementSec = leaderSec;
      }
    } else if (leader === undefined) {
      leaderAmbiguous = true;
    }
    if (members === undefined) {
      if (replacementSec !== Infinity && !leaderAmbiguous) return "mismatch";
      return "uncertain";
    }
    for (const member of members) {
      if (!belongsToGroup(member) || isDeadState(member.state)) continue;
      const memberSec = darwinStartInUnit(member, "sec");
      let memberStatus: DarwinMatchStatus;
      if (memberSec === undefined) memberStatus = "uncertain";
      else if (memberSec < expected.value) memberStatus = "mismatch";
      else if (replacementSec !== Infinity && memberSec >= replacementSec) memberStatus = "mismatch";
      else memberStatus = "uncertain";

      if (memberStatus === "uncertain") status = "uncertain";
    }
    return status;
  }

  const expectedSec = Math.floor(expected.value / 1_000_000);
  let replacementExact = Infinity;
  let replacementSec = Infinity;
  let leaderAmbiguous = false;
  let leaderAnchored = false;
  let status: DarwinMatchStatus = "mismatch";
  if (leader?.exists) {
    const leaderExact = darwinStartInUnit(leader, "usec");
    if (leaderExact !== undefined) {
      if (!isDeadState(leader.state) && leaderExact === expected.value) return "match";
      if (leaderExact === expected.value) {
        leaderAnchored = true;
      } else {
        replacementExact = leaderExact;
        replacementSec = Math.floor(leaderExact / 1_000_000);
      }
    } else if (leader.startSec !== undefined) {
      if (leader.startSec !== expectedSec) replacementSec = leader.startSec;
      else {
        leaderAmbiguous = true;
        if (!isDeadState(leader.state)) status = "uncertain";
      }
    } else {
      leaderAmbiguous = true;
      if (!isDeadState(leader.state)) status = "uncertain";
    }
  } else if (leader === undefined) {
    leaderAmbiguous = true;
  }

  if (members === undefined) {
    if (replacementExact !== Infinity || (replacementSec !== Infinity && !leaderAmbiguous)) return "mismatch";
    return "uncertain";
  }

  for (const member of members) {
    if (!belongsToGroup(member) || isDeadState(member.state)) continue;
    const start = darwinStartInUnit(member, "usec");
    let memberStatus: DarwinMatchStatus;
    if (start !== undefined) {
      if (replacementExact !== Infinity) {
        memberStatus = start >= expected.value && start < replacementExact ? "uncertain" : "mismatch";
      } else if (replacementSec !== Infinity) {
        const memberSec = Math.floor(start / 1_000_000);
        if (start < expected.value || memberSec > replacementSec) memberStatus = "mismatch";
        else memberStatus = "uncertain";
      } else if (start < expected.value) {
        memberStatus = "mismatch";
      } else {
        memberStatus = leaderAnchored && !leaderAmbiguous ? "match" : "uncertain";
      }
    } else if (member.startSec === undefined) {
      memberStatus = "uncertain";
    } else if (member.startSec < expectedSec) {
      memberStatus = "mismatch";
    } else if (replacementSec !== Infinity && member.startSec >= replacementSec) {
      memberStatus = "mismatch";
    } else if (member.startSec === expectedSec) {
      memberStatus = "uncertain";
    } else {
      memberStatus = leaderAnchored && !leaderAmbiguous ? "match" : "uncertain";
    }

    if (memberStatus === "match") return "match";
    if (memberStatus === "uncertain") status = "uncertain";
  }
  return status;
}

export function darwinGroupMatchesIdentity(
  leader: DarwinProcess | undefined,
  members: DarwinGroupMember[] | undefined,
  expected: { value: number; unit: DarwinStartUnit } | undefined,
  options?: ProcessLivenessOptions,
): boolean {
  return statusSatisfiesLiveness(darwinGroupIdentityStatus(leader, members, expected), options);
}

function processStat(pid: number | string): string[] {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const end = stat.lastIndexOf(") ");
  return end < 0 ? [] : stat.slice(end + 2).split(" ");
}

function processIdentity(fields: string[]): string | undefined {
  const startTime = fields[19];
  const boot = readBootId();
  return boot && /^\d+$/.test(startTime ?? "") ? `${boot}:${startTime}` : undefined;
}

export function readProcessIdentity(pid: number | undefined): string | undefined {
  if (!pid || pid <= 0 || !Number.isSafeInteger(pid)) return undefined;
  if (process.platform === "linux") {
    try { return processIdentity(processStat(pid)); }
    catch { return undefined; }
  }
  if (process.platform === "darwin") {
    const boot = readDarwinBootId();
    if (!boot) return undefined;
    const proc = readDarwinProcess(pid);
    if (!proc?.exists || isDeadState(proc.state)) return undefined;
    if (proc.startUsec !== undefined) return `${boot}:${proc.startUsec}`;
    if (proc.startSec !== undefined) return `${boot}:s${proc.startSec}`;
  }
  return undefined;
}

function bootMatches(
  expectedIdentity: string,
  platform: "linux" | "darwin",
  strict?: boolean,
): boolean {
  const boot = platform === "linux" ? readBootId() : readDarwinBootId();
  if (!boot) return !strict;
  return expectedIdentity.startsWith(`${boot}:`);
}

function isLinuxProcHidepidEnabled(): boolean {
  try {
    const mountinfo = fs.readFileSync("/proc/self/mountinfo", "utf8");
    for (const line of mountinfo.split("\n")) {
      const sep = line.indexOf(" - ");
      if (sep < 0) continue;
      const before = line.slice(0, sep).split(" ");
      const after = line.slice(sep + 3).split(" ");
      if (before[4] !== "/proc" || after[0] !== "proc") continue;
      const opts = [before[5] ?? "", after.slice(2).join(" ")].join(",");
      if (/\bhidepid=(?!0\b|off\b)[^,\s]+/i.test(opts)) return true;
    }
  } catch { /* Non-Linux or unreadable mountinfo relies on explicit read errors. */ }
  return false;
}

export interface LinuxGroupProbeOps {
  readBootId: () => string | null;
  readStat: (pid: number | string) => string[];
  listProcPids: () => string[];
  leaderAlive: (pgid: number, expectedIdentity?: string, options?: ProcessLivenessOptions) => boolean;
  permissionDenied?: boolean;
  groupSignalExists?: (pgid: number) => boolean;
  procVisibilityRestricted?: boolean;
}

export function evaluateLinuxProcessGroup(
  pgid: number,
  expectedIdentity: string | undefined,
  options: ProcessLivenessOptions | undefined,
  ops: LinuxGroupProbeOps,
): boolean {
  if (options?.strictIdentity && !expectedIdentity) return false;
  const boot = ops.readBootId();
  if (expectedIdentity) {
    if (!boot) {
      if (options?.strictIdentity) return false;
    } else if (!expectedIdentity.startsWith(`${boot}:`)) {
      return false;
    }
  }
  if (ops.permissionDenied && options?.strictIdentity) return false;
  let leaderIdentity: string | undefined;
  let leaderUncertain = false;
  let sawGroupMember = false;
  if (expectedIdentity) {
    if (!boot) {
      leaderUncertain = true;
    } else {
      try {
        const fields = ops.readStat(pgid);
        if (Number(fields[2]) === pgid) sawGroupMember = true;
        const startTime = fields[19];
        if (/^\d+$/.test(startTime ?? "")) leaderIdentity = `${boot}:${startTime}`;
        else leaderUncertain = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") leaderUncertain = true;
      }
    }
  }
  const replacementStart = leaderIdentity && leaderIdentity !== expectedIdentity
    ? Number(leaderIdentity.split(":")[1])
    : Infinity;
  const leaderAnchored = Boolean(expectedIdentity && leaderIdentity === expectedIdentity);
  if (replacementStart === Infinity && ops.leaderAlive(pgid, expectedIdentity, options)) return true;

  const leaderStillMatchesExpected = (): boolean => {
    if (!expectedIdentity || !boot) return false;
    try {
      const fields = ops.readStat(pgid);
      const startTime = fields[19];
      return /^\d+$/.test(startTime ?? "") && `${boot}:${startTime}` === expectedIdentity;
    } catch {
      return false;
    }
  };
  const matchesKnownMember = (): boolean => {
    if (!boot || !options?.knownMembers?.length) return false;
    for (const known of options.knownMembers) {
      if (!known.identity.startsWith(`${boot}:`)) continue;
      try {
        const fields = ops.readStat(known.pid);
        if (fields.length >= 20 && Number(fields[2]) === pgid && !isDeadState(fields[0]) &&
            `${boot}:${fields[19]}` === known.identity) {
          return true;
        }
      } catch { /* Member exited or unreadable. */ }
    }
    return false;
  };

  if (options?.strictIdentity && !leaderAnchored) return matchesKnownMember();
  const expectedStart = expectedIdentity ? Number(expectedIdentity.split(":")[1]) : 0;
  if (expectedIdentity && !Number.isFinite(expectedStart)) return false;

  let pids: string[];
  try { pids = ops.listProcPids(); }
  catch {
    if (options?.strictIdentity) return matchesKnownMember();
    return replacementStart === Infinity;
  }

  let memberReadErrors = false;
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const fields = ops.readStat(pid);
      if (fields.length < 20) {
        memberReadErrors = true;
        continue;
      }
      if (Number(fields[2]) === pgid) sawGroupMember = true;
      const start = Number(fields[19]);
      if (Number(fields[2]) === pgid && !isDeadState(fields[0]) && start >= expectedStart && start < replacementStart) {
        if (!options?.strictIdentity) return true;
        if (leaderStillMatchesExpected()) return true;
        return matchesKnownMember();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") memberReadErrors = true;
    }
  }
  if (options?.strictIdentity) return matchesKnownMember();
  const signalIndicatesLive = Boolean(ops.permissionDenied) || ops.groupSignalExists?.(pgid) === true;
  const restrictedVisibility = Boolean(ops.procVisibilityRestricted) || !sawGroupMember;
  const invisibleLiveGroup = signalIndicatesLive && restrictedVisibility;
  return (memberReadErrors || leaderUncertain || invisibleLiveGroup) && replacementStart === Infinity;
}

/** EPERM means the process exists but belongs to another user. Linux/macOS zombies are treated as dead. */
export function isProcessAlive(
  pid: number | undefined,
  expectedIdentity?: string,
  options?: ProcessLivenessOptions,
): boolean {
  if (!pid || !Number.isSafeInteger(pid)) return false;
  const linuxPid = pid > 0 && process.platform === "linux";
  const darwinPid = pid > 0 && process.platform === "darwin";
  if ((linuxPid || darwinPid) && options?.strictIdentity && !expectedIdentity) return false;
  if ((linuxPid || darwinPid) && expectedIdentity &&
    !bootMatches(expectedIdentity, linuxPid ? "linux" : "darwin", options?.strictIdentity)) {
    return false;
  }
  let permissionDenied = false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
    permissionDenied = true;
  }
  if (linuxPid) {
    try {
      const fields = processStat(pid);
      if (isDeadState(fields[0])) return false;
      if (expectedIdentity) {
        const identity = processIdentity(fields);
        if (!identity) return !options?.strictIdentity;
        if (identity !== expectedIdentity) return false;
      }
      if (permissionDenied && options?.strictIdentity) return false;
    } catch (err) {
      if (!permissionDenied && (err as NodeJS.ErrnoException).code === "ENOENT") {
        return !options?.strictIdentity && pidSignalExists(pid);
      }
      if (options?.strictIdentity) return false;
    }
  } else if (darwinPid) {
    if (permissionDenied && options?.strictIdentity) return false;
    const proc = readDarwinProcess(pid);
    if (!expectedIdentity) {
      if (!proc) return !options?.strictIdentity;
      if (!proc.exists) return permissionDenied ? !options?.strictIdentity : false;
      return !isDeadState(proc.state);
    }
    const expected = parseDarwinStart(expectedIdentity.split(":")[1] ?? "");
    if (!expected) return false;
    return darwinProcessMatchesIdentity(proc, expected, permissionDenied, options);
  } else if (permissionDenied && options?.strictIdentity) {
    return false;
  }
  return true;
}

export function isProcessGroupAlive(
  pgid: number | undefined,
  expectedIdentity?: string,
  options?: ProcessLivenessOptions,
): boolean {
  if (!pgid || !Number.isSafeInteger(pgid) || pgid <= 0) return false;
  const linux = process.platform === "linux";
  const darwin = process.platform === "darwin";
  if ((linux || darwin) && options?.strictIdentity && !expectedIdentity) return false;
  if ((linux || darwin) && expectedIdentity &&
    !bootMatches(expectedIdentity, linux ? "linux" : "darwin", options?.strictIdentity)) {
    return false;
  }
  let permissionDenied = false;
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
    permissionDenied = true;
  }
  if (!linux && !darwin) return !permissionDenied || !options?.strictIdentity;

  if (darwin) {
    const expected = expectedIdentity ? parseDarwinStart(expectedIdentity.split(":")[1] ?? "") : undefined;
    if (expectedIdentity && !expected) return false;
    const leader = readDarwinProcess(pgid);
    if (!expected) {
      if (permissionDenied && options?.strictIdentity) return false;
      if (leader?.exists && !isDeadState(leader.state)) return true;
      return darwinGroupMatchesIdentity(leader, readDarwinProcessGroup(pgid), undefined, options);
    }
    if (permissionDenied && options?.strictIdentity) return false;
    if (leader?.exists && !isDeadState(leader.state) && expected.unit === "usec" && leader.startUsec === expected.value) {
      return true;
    }
    const members = readDarwinProcessGroup(pgid);
    const status = darwinGroupIdentityStatus(leader, members, expected, pgid);
    if (status === "match") {
      if (!options?.strictIdentity) return true;
      const leaderMatchedLive = Boolean(leader?.exists && !isDeadState(leader.state) && leader.startUsec === expected.value);
      if (leaderMatchedLive) return true;
      const rechecked = readDarwinProcess(pgid);
      if (rechecked?.exists && rechecked.startUsec === expected.value) return true;
    } else if (!options?.strictIdentity) {
      return statusSatisfiesLiveness(status, options);
    }
    if (options?.strictIdentity && options.knownMembers?.length && expected.unit === "usec" && members) {
      const boot = readDarwinBootId();
      if (boot) {
        for (const known of options.knownMembers) {
          if (!known.identity.startsWith(`${boot}:`)) continue;
          const knownStart = parseDarwinStart(known.identity.split(":")[1] ?? "");
          if (!knownStart || knownStart.unit !== "usec") continue;
          if (members.some((m) =>
            (m.pgid === undefined || m.pgid === pgid) &&
            m.pid === known.pid &&
            !isDeadState(m.state) &&
            m.startUsec === knownStart.value
          )) {
            return true;
          }
        }
      }
    }
    return false;
  }

  return evaluateLinuxProcessGroup(pgid, expectedIdentity, options, {
    readBootId,
    readStat: processStat,
    listProcPids: () => fs.readdirSync("/proc"),
    leaderAlive: isProcessAlive,
    permissionDenied,
    procVisibilityRestricted: isLinuxProcHidepidEnabled(),
    groupSignalExists: (targetPgid) => {
      try {
        process.kill(-targetPgid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    },
  });
}

export function snapshotProcessGroupMembers(
  pgid: number | undefined,
  expectedIdentity?: string,
): ProcessGroupMemberSnapshot[] {
  if (!pgid || !Number.isSafeInteger(pgid) || pgid <= 0 || !expectedIdentity) return [];
  if (process.platform === "linux") {
    if (!isProcessAlive(pgid, expectedIdentity, { strictIdentity: true })) return [];
    const boot = readBootId();
    const expectedStart = Number(expectedIdentity.split(":")[1]);
    if (!boot || !Number.isFinite(expectedStart)) return [];
    const members: ProcessGroupMemberSnapshot[] = [];
    try {
      for (const pid of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(pid)) continue;
        try {
          const fields = processStat(pid);
          const start = Number(fields[19]);
          if (fields.length >= 20 && Number(fields[2]) === pgid && !isDeadState(fields[0]) &&
              /^\d+$/.test(fields[19] ?? "") && start >= expectedStart) {
            members.push({ pid: Number(pid), identity: `${boot}:${fields[19]}` });
          }
        } catch { /* Ignore exited process during scan. */ }
      }
    } catch {
      return [];
    }
    return isProcessAlive(pgid, expectedIdentity, { strictIdentity: true }) ? members : [];
  }
  if (process.platform === "darwin") {
    if (!bootMatches(expectedIdentity, "darwin", true)) return [];
    const boot = readDarwinBootId();
    const expected = parseDarwinStart(expectedIdentity.split(":")[1] ?? "");
    if (!boot || !expected || expected.unit !== "usec") return [];
    try {
      process.kill(pgid, 0);
    } catch {
      return [];
    }
    const members = readDarwinProcessGroup(pgid);
    if (!members?.length) return [];
    const leader = members.find((member) => member.pid === pgid);
    if (leader) {
      if ((leader.pgid !== undefined && leader.pgid !== pgid) ||
          isDeadState(leader.state) ||
          leader.startUsec !== expected.value) {
        return [];
      }
    } else if (!isProcessAlive(pgid, expectedIdentity, { strictIdentity: true })) {
      return [];
    }
    const snapshot: ProcessGroupMemberSnapshot[] = [];
    for (const member of members) {
      if ((member.pgid === undefined || member.pgid === pgid) &&
          member.pid !== undefined && !isDeadState(member.state) &&
          member.startUsec !== undefined && member.startUsec >= expected.value) {
        snapshot.push({ pid: member.pid, identity: `${boot}:${member.startUsec}` });
      }
    }
    return snapshot;
  }
  return [];
}

interface Owner {
  pid: number;
  pid_identity?: string;
  worker_pid?: number;
  worker_identity?: string;
  token: string;
}

export interface FileLock {
  readonly file: string;
  readonly token: string;
  setWorkerPid(pid: number | undefined): void;
  transferTo(pid: number): void;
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
    setWorkerPid(pid) {
      if (readLockOwner(file)?.token !== owner.token) throw new Error(`Lost ownership of ${file}`);
      const update = { worker_pid: pid, worker_identity: readProcessIdentity(pid) };
      writeLockOwner(file, { ...owner, ...update });
      Object.assign(owner, update);
    },
    transferTo(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid transfer pid for ${file}`);
      if (readLockOwner(file)?.token !== owner.token) throw new Error(`Lost ownership of ${file}`);
      const update = { pid, pid_identity: readProcessIdentity(pid) };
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
  const owner: Owner = { ...current, pid: process.pid, pid_identity: readProcessIdentity(process.pid) };
  writeLockOwner(file, owner);
  return makeLockHandle(file, owner);
}

function unlinkIfPresent(file: string): void {
  try { fs.unlinkSync(file); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
}

function makeOwner(): Owner {
  return { pid: process.pid, pid_identity: readProcessIdentity(process.pid), token: crypto.randomUUID() };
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
      !isProcessAlive(owner.worker_pid, owner.worker_identity) && !isProcessGroupAlive(owner.worker_pid, owner.worker_identity);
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
