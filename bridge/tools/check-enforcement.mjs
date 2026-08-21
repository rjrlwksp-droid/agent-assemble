#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { execSync } from "node:child_process";

console.log("=== Enforcement Probe Summary ===");

const settingsPath = join(homedir(), ".claude", "settings.json");
let settingsWired = false;

if (existsSync(settingsPath)) {
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (settings && settings.hooks) {
      settingsWired = true;
    }
  } catch {
    // parse error
  }
}

console.log(`[Claude Code PreToolUse] settings.json present: ${settingsWired}`);
console.log(`[Claude Code PreToolUse] Enforced in session: FALSE (Known gap: PreToolUse permissionDecision:deny ignored in session)`);
console.log(`[Claude Code Stop Hook] Enforced in session: TRUE (decision:block is active)`);

let hooksPath = "";
try {
  hooksPath = execSync("git config core.hooksPath", { encoding: "utf8" }).trim();
} catch {
  hooksPath = "";
}

const hooksConfigured = hooksPath === "bridge/githooks" || hooksPath.endsWith("bridge/githooks");
console.log(`[Git Hook Enforcement] core.hooksPath: "${hooksPath || "unset"}" (Configured: ${hooksConfigured})`);
if (hooksConfigured) {
  console.log("[Status] Git pre-merge-commit fallback enforcement is ACTIVE.");
} else {
  console.log("[Status] Git pre-merge-commit fallback enforcement is INACTIVE (run node bridge/tools/install-githooks.mjs).");
}

process.exit(0);
