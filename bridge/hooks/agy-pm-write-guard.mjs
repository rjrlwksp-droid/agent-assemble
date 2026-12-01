#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson, readStdinSync } from "./lib/stdin.mjs";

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

const tools = new Set([
  "write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content",
]);
const allow = { decision: "allow" };
const deny = reason => ({ decision: "deny", reason: `[agy-pm-write-guard] ${reason}` });

function replacementLineCount(target, replacement) {
  return Math.max(splitLines(target).length, splitLines(replacement).length);
}

function assessWrite() {
  if (process.env.PM_WRITE_GUARD_OFF === "1") return allow;

  let input;
  try {
    input = parseJson(readStdinSync());
  } catch {
    return allow;
  }
  const tool = input?.toolCall?.name;
  if (!tools.has(tool)) return allow;

  let rules;
  try {
    rules = loadRules();
  } catch (error) {
    return deny(`fail-closed: rule load failed (${error.message})`);
  }

  const args = input.toolCall.args || {};
  const suppliedPath = args.Path || args.TargetFile || args.path || args.file_path || "";
  if (!suppliedPath) return allow;
  const cwd = input.cwd || process.cwd();
  const target = resolve(cwd, suppliedPath);
  if (isAllowedPath(target, rules.allowedPaths, repositoryRoots(cwd))) return allow;

  const extension = extname(target).toLowerCase();
  if (rules.nonsourceExtensions.has(extension)) return allow;
  if (!rules.sourceExtensions.has(extension)) {
    return deny(`deny-by-default: extension ${extension || "<none>"} is not in nonsource_extensions`);
  }
  if (!existsSync(target)) return deny("new source files are denied outside allowed_paths");

  let lines;
  switch (tool) {
    case "edit_file":
      lines = replacementLineCount(args.Target, args.Replacement);
      break;
    case "replace_file_content":
      lines = replacementLineCount(args.TargetContent, args.ReplacementContent);
      break;
    case "multi_replace_file_content":
      lines = (args.ReplacementChunks || []).reduce((sum, chunk) =>
        sum + replacementLineCount(chunk?.TargetContent, chunk?.ReplacementContent), 0);
      break;
    default: {
      const content = args.Content ?? args.CodeContent ?? "";
      lines = args.Append === true ? splitLines(content).length : writeLineCount(target, content);
    }
  }
  return lines <= rules.maxSourceLines
    ? allow
    : deny(`existing source change exceeds max_source_lines=${rules.maxSourceLines}`);
}

let response;
try {
  response = assessWrite();
} catch (error) {
  response = deny(`fail-closed: write inspection failed (${error.message})`);
}
process.stdout.write(JSON.stringify(response));
