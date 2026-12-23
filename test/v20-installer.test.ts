import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const INSTALL_SCRIPT = path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs");
const DIST_ENTRY = path.resolve(import.meta.dirname, "../..", "dist/index.js");

function buildIsolatedEnv(home: string, binDir: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    COMMANDCODEX_EXTRA_BIN_DIRS: "",
    COMMANDCODEX_NO_PLUGIN_MCP: "0",
    ...overrides,
  };
}

test("installer rejects a blocking regular CLI file before mutating AGY", (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v20-install-preflight-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "commandcodex"), "#!/bin/sh\necho keep\n", { mode: 0o755 });
  const marker = path.join(home, "agy-called");
  fs.writeFileSync(path.join(binDir, "agy"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });

  const env = buildIsolatedEnv(home, binDir);
  for (const extra of [[], ["--mcp-only"]]) {
    const res = spawnSync(process.execPath, [INSTALL_SCRIPT, ...extra], { env, encoding: "utf8", timeout: 5000 });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Refusing to overwrite an existing non-symlink/);
    assert.equal(fs.existsSync(marker), false, `agy must not be called before symlink preflight (${extra.join(" ") || "plugin"})`);
  }
});

test("installer serializes explicit --permission-mode inherit to override ambient env", (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v20-install-inherit-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const binDir = path.join(home, ".local", "bin");
  const captured = path.join(home, "captured-mcp.json");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, "agy"),
    `#!/bin/sh\nif [ "$1" = "plugin" ] && [ "$2" = "install" ]; then cp "$3/mcp_config.json" ${JSON.stringify(captured)}; fi\nexit 0\n`,
    { mode: 0o755 },
  );

  const env = buildIsolatedEnv(home, binDir, {
    COMMANDCODEX_PERMISSION_MODE: "workspace-write",
  });
  const res = spawnSync(process.execPath, [INSTALL_SCRIPT, "--permission-mode", "inherit"], {
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(res.status, 0, res.stderr);
  const cfg = JSON.parse(fs.readFileSync(captured, "utf8"));
  assert.equal(cfg.mcpServers.commandcodex.env.COMMANDCODEX_PERMISSION_MODE, "inherit");
  const mainLink = path.join(binDir, "commandcodex");
  const aliasLink = path.join(binDir, "ccx");
  assert.equal(fs.lstatSync(mainLink).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(aliasLink).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(mainLink), fs.readlinkSync(aliasLink));
});

test("installer rejects a blocking regular ccx file before mutating AGY", (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v20-install-ccx-block-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "ccx"), "#!/bin/sh\necho keep\n", { mode: 0o755 });
  const marker = path.join(home, "agy-called");
  fs.writeFileSync(path.join(binDir, "agy"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });

  const env = buildIsolatedEnv(home, binDir);
  const res = spawnSync(process.execPath, [INSTALL_SCRIPT], { env, encoding: "utf8", timeout: 5000 });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Refusing to overwrite an existing non-symlink/);
  assert.equal(fs.existsSync(marker), false, "agy must not be called before ccx symlink preflight");
});

test("installer --no-plugin-mcp and --kettu-mcp omit mcp_config.json, write install-meta.json, and remove stale plugin mcp_config.json", (t) => {
  for (const flag of ["--no-plugin-mcp", "--kettu-mcp"]) {
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v20-install-kettu-")));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const binDir = path.join(home, ".local", "bin");
    const capturedDir = path.join(home, "captured-plugin");
    const staleMcp = path.join(home, ".gemini", "config", "plugins", "commandcodex", "mcp_config.json");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.dirname(staleMcp), { recursive: true });
    fs.writeFileSync(staleMcp, JSON.stringify({ mcpServers: { commandcodex: {} } }), "utf8");
    fs.writeFileSync(
      path.join(binDir, "agy"),
      `#!/bin/sh\nif [ "$1" = "plugin" ] && [ "$2" = "install" ]; then rm -rf ${JSON.stringify(capturedDir)} && cp -R "$3" ${JSON.stringify(capturedDir)}; fi\nexit 0\n`,
      { mode: 0o755 },
    );

    const env = buildIsolatedEnv(home, binDir);
    const res = spawnSync(process.execPath, [INSTALL_SCRIPT, flag, "--permission-mode", "inherit"], {
      env,
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(path.join(capturedDir, "mcp_config.json")), false);
    const meta = JSON.parse(fs.readFileSync(path.join(capturedDir, "hooks", "install-meta.json"), "utf8"));
    assert.equal(meta.mcp_mode, "external");
    assert.equal(meta.mcp_entrypoint, DIST_ENTRY);
    assert.equal(meta.env.COMMANDCODEX_PERMISSION_MODE, "inherit");
    assert.equal(fs.existsSync(staleMcp), false, "stale plugin mcp_config.json must be removed");
  }
});

test("COMMANDCODEX_NO_PLUGIN_MCP=true defaults to external mode and --with-plugin-mcp overrides it", (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v20-install-env-toggle-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const binDir = path.join(home, ".local", "bin");
  const capturedDir = path.join(home, "captured-plugin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, "agy"),
    `#!/bin/sh\nif [ "$1" = "plugin" ] && [ "$2" = "install" ]; then rm -rf ${JSON.stringify(capturedDir)} && cp -R "$3" ${JSON.stringify(capturedDir)}; fi\nexit 0\n`,
    { mode: 0o755 },
  );

  const env = buildIsolatedEnv(home, binDir, { COMMANDCODEX_NO_PLUGIN_MCP: "true" });
  const extRes = spawnSync(process.execPath, [INSTALL_SCRIPT], { env, encoding: "utf8", timeout: 5000 });
  assert.equal(extRes.status, 0, extRes.stderr);
  assert.equal(fs.existsSync(path.join(capturedDir, "mcp_config.json")), false);
  assert.equal(fs.existsSync(path.join(capturedDir, "hooks", "install-meta.json")), true);

  const pluginRes = spawnSync(process.execPath, [INSTALL_SCRIPT, "--with-plugin-mcp"], { env, encoding: "utf8", timeout: 5000 });
  assert.equal(pluginRes.status, 0, pluginRes.stderr);
  assert.equal(fs.existsSync(path.join(capturedDir, "mcp_config.json")), true);
  assert.equal(fs.existsSync(path.join(capturedDir, "hooks", "install-meta.json")), false);
});

test("COMMANDCODEX_EXTRA_BIN_DIRS links symlinks and skips existing non-symlink without failing", (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v20-install-extra-bin-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const binDir = path.join(home, ".local", "bin");
  const extraDir = path.join(home, "extra-bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  const blockingFile = path.join(extraDir, "ccx");
  fs.writeFileSync(blockingFile, "#!/bin/sh\necho custom\n", { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const env = buildIsolatedEnv(home, binDir, { COMMANDCODEX_EXTRA_BIN_DIRS: extraDir });
  const res = spawnSync(process.execPath, [INSTALL_SCRIPT], { env, encoding: "utf8", timeout: 5000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Skipping existing non-symlink at .*ccx/);
  assert.equal(fs.lstatSync(path.join(extraDir, "commandcodex")).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(extraDir, "commandcodex")), DIST_ENTRY);
  assert.equal(fs.lstatSync(blockingFile).isSymbolicLink(), false);
  assert.match(fs.readFileSync(blockingFile, "utf8"), /echo custom/);
});

test("installer rejects combining --mcp-only and --no-plugin-mcp before calling agy", (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v20-install-conflict-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const binDir = path.join(home, ".local", "bin");
  const marker = path.join(home, "agy-called");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "agy"), `#!/bin/sh\necho called > ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });

  const env = buildIsolatedEnv(home, binDir);
  const res = spawnSync(process.execPath, [INSTALL_SCRIPT, "--mcp-only", "--no-plugin-mcp"], {
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Cannot combine --mcp-only with --no-plugin-mcp/);
  assert.equal(fs.existsSync(marker), false);
});

test("orchestration-guard hook falls back to hooks/install-meta.json env when mcp_config.json is absent", (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v20-hook-meta-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const pluginDir = path.join(home, "plugin");
  const hooksDir = path.join(pluginDir, "hooks");
  fs.mkdirSync(hooksDir, { recursive: true });
  const guardCopy = path.join(hooksDir, "orchestration-guard.mjs");
  fs.copyFileSync(path.resolve(import.meta.dirname, "../..", "plugin/hooks/orchestration-guard.mjs"), guardCopy);
  fs.writeFileSync(
    path.join(hooksDir, "install-meta.json"),
    JSON.stringify({ mcp_mode: "external", mcp_entrypoint: DIST_ENTRY, env: { COMMANDCODEX_GUARD_MODE: "off" } }),
    "utf8",
  );

  const env = { ...process.env, HOME: home, COMMANDCODEX_GUARD_MODE: "" };
  const res = spawnSync(process.execPath, [guardCopy, "pre-tool"], {
    input: JSON.stringify({
      conversationId: "conv-meta-off",
      cwd: "/synthetic/repo",
      toolName: "edit_file",
      args: { Path: "/synthetic/repo/src/a.ts", Target: "a", Replacement: "b" },
    }),
    encoding: "utf8",
    env,
    timeout: 5000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).decision, "allow");
});
