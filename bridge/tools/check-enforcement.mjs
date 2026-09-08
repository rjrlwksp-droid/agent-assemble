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

console.log(`[Claude Code PreToolUse] configured: ${settingsWired}, observed: untested`);
console.log(`[Claude Code Stop Hook] configured: ${settingsWired}, observed: untested`);

let hooksPath = "";
try {
  hooksPath = execSync("git config core.hooksPath", { encoding: "utf8" }).trim();
} catch {
  hooksPath = "";
}

const hooksConfigured = hooksPath === "bridge/githooks" || hooksPath.endsWith("bridge/githooks");
console.log(`[Git Hook Enforcement] core.hooksPath: "${hooksPath || "unset"}" (configured: ${hooksConfigured}, observed: untested)`);
if (hooksConfigured) {
  console.log("[Status] Git pre-merge-commit fallback enforcement is ACTIVE (configured: true, observed: untested).");
} else {
  console.log("[Status] Git pre-merge-commit fallback enforcement is INACTIVE (configured: false, observed: untested).");
}

process.exit(0);
