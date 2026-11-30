#!/usr/bin/env node
// PM write guard (N1): PM may write only non-source files, tiny edits to
// existing source files, or files below explicitly allowed paths.
// SAFETY: every unexpected error is fail-open (exit 0).

import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson, readStdinSync } from "./lib/stdin.mjs";

if (process.env.PM_WRITE_GUARD_OFF === "1") process.exit(0);

const pass = () => process.exit(0);

function emit(output) {
  process.stdout.write(JSON.stringify(output));
  process.exit(0);
}

function deny({ tool, target, lines, rule }) {
  const renderedLines = Number.isFinite(lines) ? String(lines) : "N/A";
  emit({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        `[pm-write-guard] ${tool} blocked: ${target}\n` +
        `  Assessed changed lines: ${renderedLines}\n` +
        `  Rule: ${rule}\n` +
        `Delegate implementation: aa_delegate({agent:'worker-1'|'worker-2'|'worker-3'|'worker-4'|'worker-5', task, cwd}) (check aa_agents)\n` +
        `Emergency bypass: PM_WRITE_GUARD_OFF=1`,
    },
  });
}

function revealRuleLoadFailure(error) {
  const detail = error instanceof Error ? error.message : String(error);
  emit({
    systemMessage:
      `[pm-write-guard] Rule load failed; guard is fail-open and this write was not blocked. ` +
      `Check pm-write-rules.json. (${detail})`,
  });
}

const hookDir = dirname(fileURLToPath(import.meta.url));
const rulesPath = resolve(hookDir, "pm-write-rules.json");

function loadRules() {
  const parsed = JSON.parse(readFileSync(rulesPath, "utf8"));
  if (!Array.isArray(parsed.source_extensions) ||
      !Array.isArray(parsed.nonsource_extensions) ||
      !Array.isArray(parsed.allowed_paths) ||
      !Number.isInteger(parsed.max_source_lines) ||
      parsed.max_source_lines < 0) {
    throw new Error("rule file has an invalid schema");
  }
  return {
    sourceExtensions: new Set(parsed.source_extensions.map(normalizeExtension)),
    nonsourceExtensions: new Set(parsed.nonsource_extensions.map(normalizeExtension)),
    allowedPaths: parsed.allowed_paths,
    maxSourceLines: parsed.max_source_lines,
  };
}

function normalizeExtension(value) {
  const extension = String(value).trim().toLowerCase();
  return extension.startsWith(".") ? extension : `.${extension}`;
}

function normalizePath(value) {
  let normalized = resolve(String(value)).replace(/\\/g, "/");
  normalized = normalized.replace(/^([A-Z]):/, (_, drive) => `${drive.toLowerCase()}:`);
  return normalized.replace(/\/+$/, "").toLowerCase();
}

function isWithin(target, parent) {
  const normalizedTarget = normalizePath(target);
  const normalizedParent = normalizePath(parent);
  return normalizedTarget === normalizedParent || normalizedTarget.startsWith(`${normalizedParent}/`);
}

function repositoryRoots(inputCwd) {
  const roots = new Set([
    normalizePath(resolve(hookDir, "../..")),
    normalizePath(inputCwd || process.cwd()),
    normalizePath(process.cwd()),
  ]);

  try {
    const commonDir = execFileSync(
      "git",
      ["-C", resolve(hookDir, "../.."), "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 },
    ).trim();
    roots.add(normalizePath(resolve(commonDir, "..")));
  } catch {
    // The other roots are sufficient when this file is used outside a git worktree.
  }
  return [...roots];
}

function hasRepoRoot(target, roots) {
  if (Array.isArray(roots)) {
    for (const root of roots) {
      if (isWithin(target, root) && existsSync(resolve(root, ".git"))) return true;
    }
  }
  let current = dirname(resolve(target));
  while (true) {
    if (existsSync(resolve(current, ".git"))) return true;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function isAllowedPath(target, allowedPaths, roots) {
  for (const configuredPath of allowedPaths) {
    const value = String(configuredPath).trim();
    if (!value) continue;

    if (value === "<os-temp>" || value === "<os-temp>/") {
      if (isWithin(target, tmpdir()) && !hasRepoRoot(target, roots)) return true;
      continue;
    }

    if (/^(?:[a-zA-Z]:[\\/]|[\\/]{2}|\/)/.test(value)) {
      if (isWithin(target, value)) return true;
      continue;
    }

    for (const root of roots) {
      if (isWithin(target, resolve(root, value))) return true;
    }
  }
  return false;
}

function splitLines(value) {
  const text = String(value ?? "");
  if (text.length === 0) return [];
  return text.split(/\r?\n/);
}

function editLineCount(toolInput) {
  return Math.max(
    splitLines(toolInput.old_string).length,
    splitLines(toolInput.new_string).length,
  );
}

function multiEditLineCount(toolInput) {
  if (!Array.isArray(toolInput.edits)) return 0;
  return toolInput.edits.reduce((total, edit) => total + editLineCount(edit || {}), 0);
}

function writeLineCount(target, content) {
  const before = new Set(splitLines(readFileSync(target, "utf8")));
  const after = new Set(splitLines(content));
  let changed = 0;

  // Approximation by symmetric set difference, intentionally without an LCS.
  // Repeated identical lines are collapsed; this is a simple deterministic approximation.
  for (const line of before) if (!after.has(line)) changed += 1;
  for (const line of after) if (!before.has(line)) changed += 1;
  return changed;
}

function targetFrom(toolInput) {
  return toolInput.file_path || toolInput.notebook_path || "";
}

function main() {
  let input;
  try {
    input = parseJson(readStdinSync(0));
  } catch {
    return pass();
  }

  const tool = input.tool_name || "";
  if (!new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]).has(tool)) return pass();

  let rules;
  try {
    rules = loadRules();
  } catch (error) {
    return revealRuleLoadFailure(error);
  }

  const toolInput = input.tool_input || {};
  const target = targetFrom(toolInput);
  if (!target) return pass();

  const roots = repositoryRoots(input.cwd);
  if (isAllowedPath(target, rules.allowedPaths, roots)) return pass();

  const extension = extname(target).toLowerCase();
  if (rules.nonsourceExtensions.has(extension)) return pass();

  if (tool === "NotebookEdit") {
    return deny({
      tool,
      target,
      lines: Number.NaN,
      rule: "NotebookEdit on a source notebook is denied outside allowed_paths",
    });
  }

  if (!rules.sourceExtensions.has(extension)) {
    return deny({
      tool,
      target,
      lines: Number.NaN,
      rule: `deny-by-default: extension ${extension || "<none>"} is not in nonsource_extensions`,
    });
  }

  const exists = existsSync(target);
  if (!exists) {
    return deny({
      tool,
      target,
      lines: tool === "Write" ? splitLines(toolInput.content).length : Number.NaN,
      rule: "new source files are denied outside allowed_paths",
    });
  }

  let lines;
  if (tool === "Edit") lines = editLineCount(toolInput);
  else if (tool === "MultiEdit") lines = multiEditLineCount(toolInput);
  else lines = writeLineCount(target, toolInput.content);

  if (lines <= rules.maxSourceLines) return pass();
  return deny({
    tool,
    target,
    lines,
    rule: `existing source change exceeds max_source_lines=${rules.maxSourceLines}`,
  });
}

try {
  main();
} catch {
  process.exit(0);
}
