#!/usr/bin/env node
import { execSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const isCheck = process.argv.includes("--check");

function getGitHooksPath() {
  try {
    return execSync("git config core.hooksPath", { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

const currentHooksPath = getGitHooksPath();
const targetHooksPath = "bridge/githooks";

if (isCheck) {
  const normCurrent = currentHooksPath.replace(/\\/g, "/");
  if (normCurrent === targetHooksPath || normCurrent.endsWith("/bridge/githooks")) {
    console.log(`[install-githooks] core.hooksPath is correctly set: ${currentHooksPath}`);
    process.exit(0);
  } else {
    console.error(`[install-githooks] core.hooksPath is NOT set to ${targetHooksPath} (current: "${currentHooksPath || "unset"}")`);
    process.exit(1);
  }
}

try {
  execSync(`git config core.hooksPath ${targetHooksPath}`, { stdio: "inherit" });
  console.log(`[install-githooks] Successfully set core.hooksPath to ${targetHooksPath}`);

  const hookPath = resolve(process.cwd(), "bridge/githooks/pre-merge-commit");
  if (existsSync(hookPath)) {
    try {
      chmodSync(hookPath, 0o755);
    } catch {
      // ignore chmod error
    }
  }
  process.exit(0);
} catch (err) {
  console.error(`[install-githooks] Failed to set core.hooksPath: ${err.message}`);
  process.exit(1);
}
