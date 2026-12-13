import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildCodexArgs, filterReadOnlySafeArgs } from "../src/drivers/codex.js";
import { CodexExecDriver } from "../src/drivers/codex.js";
import { execFileSync } from "node:child_process";
import type { WorkerRunRequest } from "../src/types.js";

function makeReq(overrides: Partial<WorkerRunRequest> = {}): WorkerRunRequest {
  return {
    jobId: "job-1",
    kind: "send",
    cwd: "/tmp/non-existent-codex-test-repo",
    prompt: "fix bug",
    permissionMode: "inherit",
    extraArgs: [],
    ...overrides,
  };
}

const FORBIDDEN_FLAGS = ["-C", "-s", "--approve-for-me", "--worktree"];

function assertNoForbiddenFlags(args: string[]): void {
  for (const flag of FORBIDDEN_FLAGS) {
    assert.ok(
      !args.includes(flag),
      `Expected args ${JSON.stringify(args)} NOT to include "${flag}"`,
    );
  }
}

test("buildCodexArgs emits minimal surface for delegate with inherit mode", () => {
  const args = buildCodexArgs(makeReq());
  assert.deepEqual(args, ["exec", "--json", "-"]);
  assertNoForbiddenFlags(args);
});

test("buildCodexArgs handles read-only, bypass, model, and extra_args", () => {
  const readOnly = buildCodexArgs(
    makeReq({
      kind: "review",
      permissionMode: "read-only",
      model: "o3",
      extraArgs: ["--skip-git-repo-check"],
    }),
  );
  assert.deepEqual(readOnly, [
    "exec",
    "--json",
    "-m",
    "o3",
    "--skip-git-repo-check",
    "-c",
    'sandbox_mode="read-only"',
    "-c",
    'approval_policy="never"',
    "-",
  ]);
  assertNoForbiddenFlags(readOnly);

  const bypass = buildCodexArgs(
    makeReq({
      permissionMode: "bypass",
    }),
  );
  assert.deepEqual(bypass, [
    "exec",
    "--json",
    "--dangerously-bypass-approvals-and-sandbox",
    "-",
  ]);
  assertNoForbiddenFlags(bypass);
});

test("buildCodexArgs emits valid resume args when resume=true", () => {
  const args = buildCodexArgs(
    makeReq({
      kind: "send",
      resume: true,
      sessionId: "0199a213-81c0-7800-8aa1-bbab2a035a53",
      permissionMode: "read-only",
      extraArgs: ["-c", "foo=true"],
    }),
  );
  assert.deepEqual(args, [
    "exec",
    "resume",
    "--json",
    "-c",
    "foo=true",
    "-c",
    'sandbox_mode="read-only"',
    "-c",
    'approval_policy="never"',
    "0199a213-81c0-7800-8aa1-bbab2a035a53",
    "-",
  ]);
  assertNoForbiddenFlags(args);
});

test("buildCodexArgs throws if resume lacks sessionId", () => {
  assert.throws(
    () => buildCodexArgs(makeReq({ kind: "send", resume: true, sessionId: undefined })),
    /sessionId/i,
  );
});

const resumeWithDefaults = {
  resume: true,
  sessionId: "paired-session",
  inheritedCodexConfig: { sandbox_mode: "danger-full-access", approval_policy: "never" },
};

test("resumed inherit restores the two Codex permission defaults", () => {
  assert.deepEqual(buildCodexArgs(makeReq(resumeWithDefaults)), [
    "exec", "resume", "--json", "-c", 'sandbox_mode="danger-full-access"', "-c", 'approval_policy="never"',
    "paired-session", "-",
  ]);
});

test("explicit CLI permission overrides suppress the matching inherited defaults", () => {
  for (const [extraArgs, expected] of [
    [["-s", "workspace-write", "-a", "on-request"], ["-a", "on-request", "exec", "-s", "workspace-write", "resume", "--json", "paired-session", "-"]],
    [["-sworkspace-write", "--ask-for-approval=on-request"], ["--ask-for-approval=on-request", "exec", "-sworkspace-write", "resume", "--json", "paired-session", "-"]],
    [["--sandbox=workspace-write", "-a=on-request"], ["-a=on-request", "exec", "--sandbox=workspace-write", "resume", "--json", "paired-session", "-"]],
    [["-c", 'sandbox_mode="workspace-write"', "--config", 'approval_policy="on-request"'], ["exec", "resume", "--json", "-c", 'sandbox_mode="workspace-write"', "--config", 'approval_policy="on-request"', "paired-session", "-"]],
    [["--config=sandbox_mode='workspace-write'", "-c=approval_policy='on-request'"], ["exec", "resume", "--json", "--config=sandbox_mode='workspace-write'", "-c=approval_policy='on-request'", "paired-session", "-"]],
    [["-csandbox_mode='workspace-write'", "--config=approval_policy='on-request'"], ["exec", "resume", "--json", "-csandbox_mode='workspace-write'", "--config=approval_policy='on-request'", "paired-session", "-"]],
    [["--dangerously-bypass-approvals-and-sandbox"], ["exec", "resume", "--json", "--dangerously-bypass-approvals-and-sandbox", "paired-session", "-"]],
    [["--yolo"], ["exec", "resume", "--json", "--yolo", "paired-session", "-"]],
    [["--full-auto"], ["exec", "resume", "--json", "--full-auto", "paired-session", "-"]],
  ] as const) {
    assert.deepEqual(buildCodexArgs(makeReq({ ...resumeWithDefaults, extraArgs: [...extraArgs] })), [...expected]);
  }
  assert.deepEqual(buildCodexArgs(makeReq({ ...resumeWithDefaults, extraArgs: ["--sandbox", "read-only"] })), [
    "exec", "--sandbox", "read-only", "resume", "--json", "-c", 'approval_policy="never"', "paired-session", "-",
  ]);
  assert.deepEqual(buildCodexArgs(makeReq({ ...resumeWithDefaults, extraArgs: ["-c", 'approval_policy="on-request"'] })), [
    "exec", "resume", "--json", "-c", 'sandbox_mode="danger-full-access"', "-c", 'approval_policy="on-request"', "paired-session", "-",
  ]);
});

test("fresh inherit and explicit permission modes ignore the resumed defaults", () => {
  assert.deepEqual(buildCodexArgs(makeReq({ ...resumeWithDefaults, resume: false })), ["exec", "--json", "-"]);
  for (const permissionMode of ["read-only", "workspace-write", "bypass"] as const) {
    assert.deepEqual(
      buildCodexArgs(makeReq({ ...resumeWithDefaults, permissionMode })),
      buildCodexArgs(makeReq({ resume: true, sessionId: resumeWithDefaults.sessionId, permissionMode })),
    );
  }
});

test("CodexExecDriver reads the configured CODEX_HOME and restores defaults in spawned resume argv", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-codex-defaults-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "config.toml"), [
    '\uFEFFsandbox_mode = "danger-full-access"',
    'approval_policy = "never"',
    'developer_instructions = """',
    'sandbox_mode = "read-only"',
    'approval_policy = "on-request"',
    '"""',
    'model = "fixture-model"',
    '[profiles.restricted]',
    'sandbox_mode = "read-only"',
  ].join("\n"));
  const bin = path.join(dir, "codex-fixture.mjs");
  fs.writeFileSync(bin, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
  const driver = new CodexExecDriver(bin);
  const req = makeReq({ cwd: dir, resume: true, sessionId: "paired-session", env: { ...process.env, CODEX_HOME: dir } });
  driver.validateRequest(req);
  const lines: string[] = [];
  const result = await new Promise<{ exitCode: number | null; error?: string }>((resolve) => {
    driver.start(req, { onStdoutLine: (line) => lines.push(line), onStderrChunk() {}, onExit: resolve });
  });
  assert.equal(result.exitCode, 0, result.error);
  const args = JSON.parse(lines[0]) as string[];
  assert.deepEqual(args.slice(0, 7), [
    "exec", "resume", "--json", "-c", 'sandbox_mode="danger-full-access"', "-c", 'approval_policy="never"',
  ]);
  assert.deepEqual(args.slice(-2), ["paired-session", "-"]);
  assert.equal(args.includes("fixture-model"), false);
});

test("workspace-write explicitly overrides sandbox and approval policy on new and resumed turns", () => {
  for (const resume of [false, true]) {
    const args = buildCodexArgs(makeReq({ resume, sessionId: "session", permissionMode: "workspace-write" }));
    assert.deepEqual(args, ["exec", ...(resume ? ["resume"] : []), "--json", "-c", 'sandbox_mode="workspace-write"',
      "-c", 'approval_policy="never"', ...(resume ? ["session"] : []), "-"]);
  }
});

test("reasoning effort follows inherited extra args and precedes permission overrides for exec and resume", () => {
  for (const resume of [false, true]) {
    const args = buildCodexArgs(makeReq({ resume, sessionId: "session", permissionMode: "workspace-write",
      extraArgs: ["-c", 'model_reasoning_effort="low"'], reasoningEffort: "xhigh" }));
    const explicit = args.indexOf('model_reasoning_effort="xhigh"');
    assert.ok(explicit > args.indexOf('model_reasoning_effort="low"'));
    assert.ok(explicit < args.indexOf('sandbox_mode="workspace-write"'));
    assert.equal(args[explicit - 1], "-c");
  }
  assert.ok(!buildCodexArgs(makeReq()).some((arg) => arg.includes("model_reasoning_effort")));
});

test("structural extra arguments cannot change workspace or resume selection", () => {
  for (const flag of ["-C", "-C/tmp", "--cd", "--cd=/tmp", "--cwd=/tmp", "--", "-", "--last", "--all"]) {
    assert.throws(() => buildCodexArgs(makeReq({ extraArgs: [flag] })), /Reserved structural/);
  }
});

test("takeover uses the configured binary and safely quotes cwd and session ID", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-quoted-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "repo ' $(not-executed)");
  fs.mkdirSync(cwd);
  const bin = path.join(dir, "codex ' custom");
  fs.writeFileSync(bin, '#!/usr/bin/env node\nconsole.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));\n', { mode: 0o755 });
  const session = "session ' $(not-executed)";
  const command = new CodexExecDriver(bin).takeoverCommand(session, cwd);
  const result = JSON.parse(execFileSync("sh", ["-c", command], { encoding: "utf8" }));
  assert.deepEqual(result, { cwd, args: ["resume", session] });
});

test("buildCodexArgs auto-adds --skip-git-repo-check only for existing non-git directories", (t) => {
  const nonGitDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-nongit-")));
  t.after(() => fs.rmSync(nonGitDir, { recursive: true, force: true }));
  const args = buildCodexArgs(makeReq({ cwd: nonGitDir }));
  assert.deepEqual(args, ["exec", "--json", "--skip-git-repo-check", "-"]);

  // Does not duplicate if caller already passed --skip-git-repo-check.
  const deduped = buildCodexArgs(
    makeReq({ cwd: nonGitDir, extraArgs: ["--skip-git-repo-check"] }),
  );
  assert.deepEqual(deduped, ["exec", "--json", "--skip-git-repo-check", "-"]);
});

test("buildCodexArgs rejects unsafe extraArgs in read-only mode and filterReadOnlySafeArgs strips them", () => {
  assert.throws(
    () =>
      buildCodexArgs(
        makeReq({
          kind: "review",
          permissionMode: "read-only",
          extraArgs: ["--dangerously-bypass-approvals-and-sandbox"],
        }),
      ),
    /read-only/i,
  );

  assert.throws(
    () =>
      buildCodexArgs(
        makeReq({
          kind: "review",
          permissionMode: "read-only",
          extraArgs: ["-c", 'sandbox_mode="workspace-write"'],
        }),
      ),
    /read-only/i,
  );

  assert.deepEqual(
    filterReadOnlySafeArgs([
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "-sdanger-full-access",
      '-csandbox_mode="workspace-write"',
      "-c",
      'sandbox_mode="workspace-write"',
      "-sread-only",
      "-c",
      "foo=1",
    ]),
    ["--skip-git-repo-check", "-sread-only", "-c", "foo=1"],
  );

  assert.throws(
    () =>
      buildCodexArgs(
        makeReq({
          kind: "review",
          permissionMode: "read-only",
          extraArgs: ["-sdanger-full-access"],
        }),
      ),
    /read-only/i,
  );

  assert.throws(
    () =>
      buildCodexArgs(
        makeReq({
          kind: "review",
          permissionMode: "read-only",
          extraArgs: ['-csandbox_mode="workspace-write"'],
        }),
      ),
    /read-only/i,
  );

  // Explicit read-only compact flags remain allowed.
  const allowedCompact = buildCodexArgs(
    makeReq({
      kind: "review",
      permissionMode: "read-only",
      extraArgs: ["-sread-only", '-csandbox_mode="read-only"'],
    }),
  );
  assert.ok(allowedCompact.includes("-sread-only"));
});
