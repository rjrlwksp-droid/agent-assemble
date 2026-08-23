import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import {
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from "node:path";
import {
  classifyPath,
  mergeWriteLedger,
  readLedger,
} from "./lib/ledger.mjs";
import { readInputSync } from "./lib/stdin.mjs";

const MAX_BLOCKS = 2;
const STATE_CHANGE_TOOLS = ["Write", "Edit", "NotebookEdit"];
// Git operations are protected by merge-gate and pre-commit, so exclude them from this ordering check to avoid repeated PM-session false blocks.
const STATE_CHANGE_COMMAND_RE = /(?:^|\s|[;&|])(?:rm\s+|mv\s+|mkdir\b)/i;
const PROJECT_MARKERS = [
  ".git", "package.json", "pyproject.toml", "Cargo.toml", "go.mod", "pom.xml",
  "build.gradle", "build.gradle.kts", ".sln",
];
const VERIFY_RE = /\b(pytest|unittest|test|tests|lint|eslint|ruff|flake8|mypy|pyright|tsc|typecheck|build|check|validate|verify|vitest|jest|playwright|cypress|rspec|cargo|gradle|mvn)\b/i;
const INLINE_FLAGS = new Set([
  "-e", "--eval", "-c", "-p", "--print",
  "-Command", "-command", "-EncodedCommand", "-encodedcommand",
]);

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function readInput() {
  return readInputSync();
}

function normalizeMsysDrivePath(value) {
  return process.platform === "win32" ? value.replace(/^\/([a-zA-Z])\//, "$1:/") : value;
}

function comparable(value) {
  const normalized = normalize(resolve(normalizeMsysDrivePath(value)));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function absoluteFile(file, base) {
  return comparable(isAbsolute(file) ? file : resolve(base, file));
}

function isContained(child, parent) {
  const result = relative(parent, child);
  return result === "" || (!result.startsWith("..") && !isAbsolute(result));
}

function tokenize(command) {
  const tokens = [];
  let token = "";
  let quote = null;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (quote) {
      if (character === quote) quote = null;
      else token += character;
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
    } else if (/\s/.test(character)) {
      if (token) tokens.push(token), token = "";
    } else if (/[;&|]/.test(character)) {
      if (token) tokens.push(token), token = "";
      tokens.push(character);
    } else {
      token += character;
    }
  }
  if (token) tokens.push(token);
  return tokens;
}

function cleanArgument(token) {
  let value = token;
  const equals = value.indexOf("=");
  if (value.startsWith("-") && equals >= 0) value = value.slice(equals + 1);
  value = value.replace(/^(?:file:\/\/)/i, "").split("::", 1)[0];
  return value.replace(/^[([{]+|[\])},]+$/g, "");
}

function argumentCandidates(command, cwd) {
  const tokens = tokenize(command);
  let executableSeen = false;
  const candidates = [];
  for (const raw of tokens) {
    if (/^[;&|]$/.test(raw)) {
      executableSeen = false;
      continue;
    }
    if (!executableSeen && !["&", "call", "command", "env"].includes(raw.toLowerCase())) {
      executableSeen = true;
      continue;
    }
    if (!executableSeen || (raw.startsWith("-") && !raw.includes("="))) continue;
    const value = cleanArgument(raw);
    if (!value || value === "." || value === "..") continue;
    const pathLike = /[\\/]/.test(value) || /^\.{1,2}[\\/]/.test(value) || /\.[A-Za-z0-9]+(?:[#?].*)?$/.test(value);
    const normalizedValue = normalizeMsysDrivePath(value);
    const resolved = isAbsolute(normalizedValue) ? normalize(normalizedValue) : resolve(cwd, normalizedValue);
    if (pathLike || existsSync(resolved) || !extname(value)) {
      candidates.push({ raw: value, absolute: comparable(resolved), pathLike: pathLike || existsSync(resolved) });
    }
  }
  return candidates;
}

function nearestProjectRoot(cwd) {
  let current = resolve(cwd);
  while (true) {
    if (PROJECT_MARKERS.some((marker) => existsSync(join(current, marker)))) return comparable(current);
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function coverageFor(verification, changedFiles, stopCwd) {
  if (!verification || Number(verification.exit) !== 0) return { via: "none", files: [] };
  const command = String(verification.cmd || verification.command || "");
  if (!command) return { via: "none", files: [] };
  const cwd = typeof verification.cwd === "string" ? verification.cwd : stopCwd;
  const absoluteChanged = new Map(changedFiles.map((file) => [file, absoluteFile(file, stopCwd)]));
  const candidates = argumentCandidates(command, cwd);
  const direct = [];
  for (const [file, absolute] of absoluteChanged) {
    if (candidates.some((candidate) => {
      if (candidate.absolute === absolute) return true;
      const looksDirectory = !extname(candidate.raw) || existsSync(candidate.absolute) && !extname(candidate.absolute);
      return looksDirectory && isContained(absolute, candidate.absolute);
    })) direct.push(file);
  }
  if (direct.length) return { via: "argument", files: direct };

  const tokens = tokenize(command);
  const inline = tokens.some((token) => INLINE_FLAGS.has(token.split("=")[0]));
  const explicitPathArgument = candidates.some((candidate) => candidate.pathLike);
  const cwdAbsolute = comparable(cwd);
  const projectRoot = nearestProjectRoot(cwd);
  if (!inline && !explicitPathArgument && VERIFY_RE.test(command) && projectRoot === cwdAbsolute
      && [...absoluteChanged.values()].every((file) => isContained(file, cwdAbsolute))) {
    return { via: "cwd-project-root", files: [...absoluteChanged.keys()] };
  }

  return { via: "none", files: [] };
}

function recommendation(files) {
  const first = files[0] || "<changed-file>";
  const extension = extname(first).toLowerCase();
  if (extension === ".py" || extension === ".pyw") return `python -m py_compile "${first}"`;
  if ([".js", ".mjs", ".cjs"].includes(extension)) return `node --check "${first}"`;
  if (extension === ".ps1") return `pwsh -NoProfile -File "${first}"`;
  return `<test-or-lint-command> "${dirname(first)}"`;
}

function blockReason(uncovered) {
  const shown = uncovered.slice(0, 8);
  const remainder = uncovered.length > shown.length ? `\n  ... and ${uncovered.length - shown.length} more` : "";
  return `[done-gate] changed code has no successful covering verification.\n`
    + `Unverified files:\n  ${shown.join("\n  ")}${remainder}\n`
    + `Run a verifier that names the changed file/directory, runs project-wide from the project root, `
    + `or uses the matching interpreter. Suggested form: ${recommendation(shown)}`;
}

function recordTime(record) {
  const value = typeof record?.ts === "string" ? Date.parse(record.ts) : NaN;
  return Number.isFinite(value) ? value : null;
}

function isStateChange(record) {
  const tool = String(record?.tool_name || record?.tool || "");
  if (STATE_CHANGE_TOOLS.includes(tool)) return true;
  const command = String(record?.cmd || record?.command || "");
  const unquotedCommand = command.replace(/"[^"]*"|'[^']*'/g, "");
  return STATE_CHANGE_COMMAND_RE.test(unquotedCommand);
}

function latestRecord(records, predicate) {
  let latest = null;
  for (const record of records) {
    const time = recordTime(record);
    if (time === null || !predicate(record)) continue;
    if (!latest || time > latest.time) latest = { record, time };
  }
  return latest;
}

function stateChangeDescription(record) {
  return String(record.cmd || record.command || record.tool_name || record.tool || "unknown");
}

function orderingBlockReason(stateChange) {
  return `[done-gate] 마지막 상태 변경: ${stateChangeDescription(stateChange.record)}, 그 뒤 검증 없음`;
}

function isCleanWorktree(cwd) {
  const result = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd,
    encoding: "utf8",
    timeout: 5_000,
  });
  if (!result.error && result.status === 128 && /not a git repository/i.test(result.stderr || "")) {
    return "not-git";
  }
  return !result.error && result.status === 0 && result.stdout === "";
}

function main() {
  if (process.env.DONE_GATE_OFF === "1") return;
  const input = readInput();
  if (input.stop_hook_active === true) return emit({});

  const ledger = readLedger(input);
  const changedFiles = ledger.changed_files.filter((value) => typeof value === "string" && value.trim());
  const stopCwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  const codeFiles = changedFiles.filter((file) => {
    if (classifyPath(file) !== "code") return false;
    const absPath = absoluteFile(file, stopCwd);
    const norm = file.replace(/\\/g, "/");
    if (!existsSync(absPath) && !norm.startsWith("bench/fixtures/") && !norm.includes("/bench/fixtures/")) {
      process.stderr.write(`[done-gate] skipping non-existent file: ${file}\n`);
      return false;
    }
    return true;
  });
  const verifications = ledger.verifications.map((verification) => ({
    ...verification,
    coverage: coverageFor(verification, codeFiles, typeof input.cwd === "string" ? input.cwd : process.cwd()),
  }));
  const covered = new Set(verifications.flatMap((verification) => verification.coverage.files));
  const uncovered = codeFiles.filter((file) => !covered.has(file));
  const lastStateChange = latestRecord(ledger.commands, isStateChange);
  const lastVerification = latestRecord(ledger.verifications, () => true);
  let missingPostChangeVerification = Boolean(lastStateChange)
    && (!lastVerification || lastVerification.time <= lastStateChange.time);
  // A clean worktree means changes were committed, so exempt the ordering check (N30 follow-up).
  const stopCwdClean = isCleanWorktree(stopCwd);
  const stateChangeCwd = typeof lastStateChange?.record?.cwd === "string"
    && lastStateChange.record.cwd.trim() ? lastStateChange.record.cwd : null;
  const stateChangeCwdClean = stateChangeCwd ? isCleanWorktree(stateChangeCwd) : null;
  if (stopCwdClean === true
      || (stopCwdClean === "not-git" && stateChangeCwd
        && (stateChangeCwdClean === true || stateChangeCwdClean === "not-git"))) {
    missingPostChangeVerification = false;
  }
  const shouldBlock = uncovered.length || missingPostChangeVerification;

  const updated = mergeWriteLedger(input, (draft) => {
    draft.verifications = verifications;
    for (const file of changedFiles) draft.file_kinds[file] = classifyPath(file);
    if (shouldBlock && Number(draft.stop_blocks) < MAX_BLOCKS) draft.stop_blocks += 1;
  });

  if (!shouldBlock) return emit({});
  const reasons = [];
  if (uncovered.length) reasons.push(blockReason(uncovered));
  if (missingPostChangeVerification) reasons.push(orderingBlockReason(lastStateChange));
  const reason = reasons.join("\n");
  if (updated.stop_blocks <= MAX_BLOCKS && Number(ledger.stop_blocks) < MAX_BLOCKS) {
    return emit({ decision: "block", reason });
  }
  const warning = `${reason}\n[done-gate] Two blocks were already issued; allowing stop to avoid a loop.`;
  emit({
    systemMessage: warning,
    hookSpecificOutput: { hookEventName: "Stop", additionalContext: warning },
  });
}

try {
  main();
} catch (error) {
  emit({ systemMessage: `[done-gate] Stop hook failed open: ${error?.message || "unknown error"}` });
}
process.exitCode = 0;

