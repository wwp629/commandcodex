import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("installer rejects a blocking regular CLI file before mutating AGY", (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-v20-install-preflight-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const binDir = path.join(home, ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "commandcodex"), "#!/bin/sh\necho keep\n", { mode: 0o755 });
  const marker = path.join(home, "agy-called");
  fs.writeFileSync(path.join(binDir, "agy"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });

  const env = { ...process.env, HOME: home, PATH: `${binDir}:${process.env.PATH ?? ""}` };
  for (const extra of [[], ["--mcp-only"]]) {
    const res = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs"), ...extra], { env, encoding: "utf8", timeout: 5000 });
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

  const env = {
    ...process.env,
    HOME: home,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    COMMANDCODEX_PERMISSION_MODE: "workspace-write",
  };
  const res = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../..", "scripts/install-agy.mjs"), "--permission-mode", "inherit"], {
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(res.status, 0, res.stderr);
  const cfg = JSON.parse(fs.readFileSync(captured, "utf8"));
  assert.equal(cfg.mcpServers.commandcodex.env.COMMANDCODEX_PERMISSION_MODE, "inherit");
});
