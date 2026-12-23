#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const distEntry = path.join(repoRoot, "dist", "index.js");
const pluginSrc = path.join(repoRoot, "plugin");

function parseFlags(argv) {
  const flags = {
    permissionMode: process.env.COMMANDCODEX_PERMISSION_MODE || "inherit",
    explicitPermissionMode: false,
    mcpOnly: false,
    noPluginMcp: /^(?:1|true)$/i.test(process.env.COMMANDCODEX_NO_PLUGIN_MCP ?? ""),
    skipValidate: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") flags.help = true;
    else if (arg === "--mcp-only") flags.mcpOnly = true;
    else if (arg === "--no-plugin-mcp" || arg === "--kettu-mcp") flags.noPluginMcp = true;
    else if (arg === "--with-plugin-mcp") flags.noPluginMcp = false;
    else if (arg === "--skip-validate") flags.skipValidate = true;
    else if (arg === "--permission-mode" && argv[i + 1]) {
      flags.permissionMode = argv[++i];
      flags.explicitPermissionMode = true;
    } else throw new Error(`Unknown or incomplete option: ${arg}. Use --help.`);
  }
  if (!flags.help && flags.mcpOnly && flags.noPluginMcp) {
    throw new Error("Cannot combine --mcp-only with --no-plugin-mcp.");
  }
  if (!flags.help && !["inherit", "read-only", "workspace-write", "bypass"].includes(flags.permissionMode)) {
    throw new Error(`Invalid --permission-mode: ${flags.permissionMode}`);
  }
  return flags;
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    stdio: "inherit",
    ...opts,
  });
}

const CLI_LINK_NAMES = ["commandcodex", "ccx"];

function assertInstallableCliSymlink() {
  const entries = [];
  for (const name of CLI_LINK_NAMES) {
    const linkPath = path.join(os.homedir(), ".local", "bin", name);
    const stat = fs.lstatSync(linkPath, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite an existing non-symlink at ${linkPath}`);
    }
    entries.push({ linkPath, stat });
  }
  return entries;
}

function resolveExtraBinDirs() {
  if (Object.hasOwn(process.env, "COMMANDCODEX_EXTRA_BIN_DIRS")) {
    return (process.env.COMMANDCODEX_EXTRA_BIN_DIRS ?? "")
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (process.platform === "darwin") {
    try {
      const homeReal = fs.realpathSync.native(os.homedir());
      const userHomeReal = fs.realpathSync.native(os.userInfo().homedir);
      if (homeReal === userHomeReal) {
        const brewBin = "/opt/homebrew/bin";
        if (fs.existsSync(brewBin) && fs.statSync(brewBin).isDirectory()) {
          fs.accessSync(brewBin, fs.constants.W_OK);
          return [brewBin];
        }
      }
    } catch {
      // Ignore inaccessible user home or Homebrew bin dir.
    }
  }
  return [];
}

function installCliSymlink() {
  if (!fs.existsSync(distEntry)) {
    throw new Error(`Build output missing at ${distEntry}. Run "npm run build" first.`);
  }
  fs.chmodSync(distEntry, 0o755);
  const entries = assertInstallableCliSymlink();
  for (const { linkPath, stat } of entries) {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    if (stat) fs.unlinkSync(linkPath);
    fs.symlinkSync(distEntry, linkPath);
    console.log(`[install] Symlinked CLI: ${linkPath} -> ${distEntry}`);
  }
  const primaryDir = path.join(os.homedir(), ".local", "bin");
  for (const extraDir of resolveExtraBinDirs()) {
    try {
      if (path.resolve(extraDir) === path.resolve(primaryDir)) continue;
      if (!fs.existsSync(extraDir) || !fs.statSync(extraDir).isDirectory()) continue;
      fs.accessSync(extraDir, fs.constants.W_OK);
    } catch {
      continue;
    }
    for (const name of CLI_LINK_NAMES) {
      const linkPath = path.join(extraDir, name);
      const stat = fs.lstatSync(linkPath, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink()) {
        console.log(`[install] Skipping existing non-symlink at ${linkPath}`);
        continue;
      }
      if (stat) fs.unlinkSync(linkPath);
      fs.symlinkSync(distEntry, linkPath);
      console.log(`[install] Symlinked CLI: ${linkPath} -> ${distEntry}`);
    }
  }
}

function expandHome(value) {
  if (value === "~") return os.homedir();
  return value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
}

function shellQuote(value) {
  return /^[a-zA-Z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function installEnv(permissionMode, explicitPermissionMode = false) {
  const envBlock = {};
  const pathKeys = new Set([
    "COMMANDCODEX_HOME", "COMMANDCODEX_CONFIG_FILE", "COMMANDCODEX_RUNS_DIR", "COMMANDCODEX_BINDINGS_FILE",
    "COMMANDCODEX_GUARD_DIR", "COMMANDCODEX_WAIT_DIR", "COMMANDCODEX_WORKERS_FILE",
  ]);
  if (permissionMode && (permissionMode !== "inherit" || explicitPermissionMode)) {
    envBlock.COMMANDCODEX_PERMISSION_MODE = permissionMode;
  }
  for (const name of [
    "COMMANDCODEX_CODEX_BIN",
    "COMMANDCODEX_CODEBUDDY_BIN",
    "COMMANDCODEX_AGY_BIN",
    "COMMANDCODEX_DEFAULT_MODEL",
    "COMMANDCODEX_DEFAULT_WORKER",
    "COMMANDCODEX_EXTRA_ARGS",
    "COMMANDCODEX_WORKSPACE_NETWORK",
    "COMMANDCODEX_WAIT_DIR",
    "COMMANDCODEX_HOME",
    "COMMANDCODEX_CONFIG_FILE",
    "COMMANDCODEX_RUNS_DIR",
    "COMMANDCODEX_BINDINGS_FILE",
    "COMMANDCODEX_GUARD_DIR",
    "COMMANDCODEX_GUARD_MODE",
    "COMMANDCODEX_WORKERS_FILE",
    "COMMANDCODEX_WORKERS_JSON",
    "COMMANDCODEX_MAX_LOG_BYTES",
    "COMMANDCODEX_DEFAULT_WAIT_SECONDS",
    "COMMANDCODEX_MAX_WAIT_SECONDS",
    "COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS",
    "COMMANDCODEX_DEFAULT_IDLE_TIMEOUT_SECONDS",
    "COMMANDCODEX_MAX_BRIEF_CHARS",
    "COMMANDCODEX_DETACH_JOBS",
    "COMMANDCODEX_EXECUTOR_CHARTER",
  ]) {
    const value = process.env[name];
    if (value === undefined) continue;
    const trimmed = value.trim();
    const binaryPath =
      (name === "COMMANDCODEX_CODEX_BIN" ||
        name === "COMMANDCODEX_CODEBUDDY_BIN" ||
        name === "COMMANDCODEX_AGY_BIN") &&
      (trimmed === "~" || /[\\/]/.test(trimmed));
    envBlock[name] = trimmed && (pathKeys.has(name) || binaryPath) ? path.resolve(expandHome(trimmed)) : value;
  }
  return envBlock;
}

function buildStagedPlugin(permissionMode, explicitPermissionMode = false, noPluginMcp = false) {
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "commandcodex-plugin-"));
  const stagedPlugin = path.join(stagingRoot, "commandcodex");
  fs.cpSync(pluginSrc, stagedPlugin, { recursive: true });
  const hooksFile = path.join(stagedPlugin, "hooks.json");
  const hooks = JSON.parse(fs.readFileSync(hooksFile, "utf8"), (key, value) =>
    key === "command" && typeof value === "string" && value.startsWith("node ")
      ? shellQuote(process.execPath) + value.slice(4) : value);
  fs.writeFileSync(hooksFile, JSON.stringify(hooks, null, 2) + "\n");
  const envBlock = installEnv(permissionMode, explicitPermissionMode);
  const stagedMcpConfig = path.join(stagedPlugin, "mcp_config.json");
  const stagedInstallMeta = path.join(stagedPlugin, "hooks", "install-meta.json");

  if (noPluginMcp) {
    fs.rmSync(stagedMcpConfig, { force: true });
    fs.mkdirSync(path.dirname(stagedInstallMeta), { recursive: true });
    const meta = {
      mcp_mode: "external",
      mcp_entrypoint: distEntry,
      ...(Object.keys(envBlock).length > 0 ? { env: envBlock } : {}),
    };
    fs.writeFileSync(stagedInstallMeta, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  } else {
    const serverConfig = {
      command: process.execPath,
      args: [distEntry, "mcp"],
    };
    if (Object.keys(envBlock).length > 0) {
      serverConfig.env = envBlock;
    }

    fs.writeFileSync(
      stagedMcpConfig,
      `${JSON.stringify({ mcpServers: { commandcodex: serverConfig } }, null, 2)}\n`,
      "utf8",
    );
    fs.rmSync(stagedInstallMeta, { force: true });
  }

  return { stagingRoot, stagedPlugin };
}

function main() {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.help) {
    console.log("Usage: commandcodex install [--permission-mode inherit|read-only|workspace-write|bypass] [--no-plugin-mcp|--kettu-mcp|--with-plugin-mcp] [--mcp-only] [--skip-validate]\nInstalls the Antigravity plugin and CLI link. Default permission mode is 'inherit' (respects ~/.codex/config.toml); use '--permission-mode bypass' for explicit full access. --no-plugin-mcp (alias: --kettu-mcp) omits plugin mcp_config.json for external MCP hosts such as Kettu MCP Library; --with-plugin-mcp overrides COMMANDCODEX_NO_PLUGIN_MCP. --mcp-only registers MCP without hooks or rules.");
    return;
  }
  if (repoRoot.includes(`${path.sep}_npx${path.sep}`)) {
    throw new Error("Cannot install from an ephemeral npx cache. Run npm i -g commandcodex, or clone to a stable directory before running commandcodex install.");
  }
  if (!fs.existsSync(distEntry)) throw new Error(`Build output missing at ${distEntry}. Run "npm run build" first.`);
  assertInstallableCliSymlink();

  if (flags.mcpOnly) {
    const args = ["mcp", "add"];
    for (const [name, value] of Object.entries(installEnv(flags.permissionMode, flags.explicitPermissionMode))) args.push("--env", `${name}=${value}`);
    args.push("commandcodex", process.execPath, distEntry, "mcp");
    run("agy", args);
    installCliSymlink();
    console.log("[install] Registered commandcodex MCP server via `agy mcp add`.");
    return;
  }

  const { stagingRoot, stagedPlugin } = buildStagedPlugin(flags.permissionMode, flags.explicitPermissionMode, flags.noPluginMcp);
  try {
    if (!flags.skipValidate) {
      console.log("[install] Validating staged plugin with `agy plugin validate --strict`...");
      run("agy", ["plugin", "validate", stagedPlugin, "--strict"]);
    }
    console.log("[install] Installing plugin into Antigravity...");
    run("agy", ["plugin", "install", stagedPlugin]);
    if (flags.noPluginMcp) {
      fs.rmSync(
        path.join(os.homedir(), ".gemini", "config", "plugins", "commandcodex", "mcp_config.json"),
        { force: true },
      );
    }
    installCliSymlink();
    console.log("[install] Done! Start a new `agy` session to use `commandcodex`.");
    console.log("[install] Live watch command: commandcodex watch (alias: ccx watch)");
    console.log("[install] Short CLI alias: ccx (e.g., ccx use daily | ccx presets)");
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

try { main(); }
catch (err) { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 1; }
