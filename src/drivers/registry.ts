import { loadGenericWorkerConfigs } from "../config.js";
import type { AppConfig } from "../types.js";
import { AgyExecDriver } from "./agy.js";
import { CodeBuddyExecDriver } from "./codebuddy.js";
import { CodexExecDriver } from "./codex.js";
import { DriverRegistry } from "./driver.js";
import { GenericExecDriver } from "./generic.js";

/** Build the same configured registry for MCP, diagnostics, and the watcher. */
export function createDriverRegistry(config: AppConfig): DriverRegistry {
  const registry = new DriverRegistry();
  registry.register(new CodexExecDriver(config.codexBin));
  registry.register(new CodeBuddyExecDriver(config.codebuddyBin ?? "codebuddy-lowmem"));
  registry.register(new AgyExecDriver(config.agyBin ?? "agy"));
  const names = new Set(registry.list());
  for (const worker of loadGenericWorkerConfigs(config)) {
    if (names.has(worker.name)) {
      console.error(`[commandcodex] Skipping duplicate worker "${worker.name}"`);
      continue;
    }
    registry.register(new GenericExecDriver(worker));
    names.add(worker.name);
  }
  return registry;
}
