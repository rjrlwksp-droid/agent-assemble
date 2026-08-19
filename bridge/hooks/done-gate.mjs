import { existsSync, readFileSync } from "node:fs";
import {
  basename,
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

const MAX_BLOCKS = 2;
const PROJECT_MARKERS = [
  ".git", "package.json", "pyproject.toml", "Cargo.toml", "go.mod", "pom.xml",
  "build.gradle", "build.gradle.kts", ".sln",
];
const VERIFY_RE = /\b(pytest|unittest|test|tests|lint|eslint|ruff|flake8|mypy|pyright|tsc|typecheck|build|check|validate|verify|vitest|jest|playwright|cypress|rspec|cargo|gradle|mvn)\b/i;
const INTERPRETERS = [
  { extensions: new Set([".py", ".pyw"]), names: /^(?:python(?:\d+(?:\.\d+)?)?|py)$/i },
  { extensions: new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"]), names: /^(?:node|nodejs|deno|bun)$/i },
  { extensions: new Set([".rb"]), names: /^ruby$/i },
  { extensions: new Set([".php"]), names: /^php$/i },
  { extensions: new Set([".sh"]), names: /^(?:bash|sh|zsh)$/i },
  { extensions: new Set([".ps1"]), names: /^(?:pwsh|powershell)$/i },
  { extensions: new Set([".pl"]), names: /^perl$/i },
  { extensions: new Set([".lua"]), names: /^lua(?:\d+(?:\.\d+)?)?$/i },
];

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function readInput() {
  const raw = readFileSync(0, "utf8");
  if (!raw.trim()) return {};
  const value = JSON.parse(raw);
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function comparable(value) {
  const normalized = normalize(resolve(value));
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

function executableName(tokens) {
  const ignored = new Set(["&", "call", "command", "env"]);
  const token = tokens.find((value) => value && !ignored.has(value.toLowerCase()) && !/^[;&|]$/.test(value));
  return basename(token || "").replace(/\.exe$/i, "");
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
    const resolved = isAbsolute(value) ? normalize(value) : resolve(cwd, value);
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

function interpreterCovers(command, changedFiles) {
  const extensions = changedFiles.map((file) => extname(file).toLowerCase());
  const executable = executableName(tokenize(command));
  return INTERPRETERS.some((entry) =>
    extensions.length > 0 && extensions.every((extension) => entry.extensions.has(extension)) && entry.names.test(executable));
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

  const explicitPathArgument = candidates.some((candidate) => candidate.pathLike);
  const cwdAbsolute = comparable(cwd);
  const projectRoot = nearestProjectRoot(cwd);
  if (!explicitPathArgument && VERIFY_RE.test(command) && projectRoot === cwdAbsolute
      && [...absoluteChanged.values()].every((file) => isContained(file, cwdAbsolute))) {
    return { via: "cwd-project-root", files: [...absoluteChanged.keys()] };
  }

  if (interpreterCovers(command, changedFiles)) {
    return { via: "interpreter", files: [...absoluteChanged.keys()] };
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

function main() {
  if (process.env.DONE_GATE_OFF === "1") return;
  const input = readInput();
  if (input.stop_hook_active === true) return emit({});

  const ledger = readLedger(input);
  const changedFiles = ledger.changed_files.filter((value) => typeof value === "string" && value.trim());
  const codeFiles = changedFiles.filter((file) => classifyPath(file) === "code");
  const verifications = ledger.verifications.map((verification) => ({
    ...verification,
    coverage: coverageFor(verification, codeFiles, typeof input.cwd === "string" ? input.cwd : process.cwd()),
  }));
  const covered = new Set(verifications.flatMap((verification) => verification.coverage.files));
  const uncovered = codeFiles.filter((file) => !covered.has(file));

  const updated = mergeWriteLedger(input, (draft) => {
    draft.verifications = verifications;
    for (const file of changedFiles) draft.file_kinds[file] = classifyPath(file);
    if (uncovered.length && Number(draft.stop_blocks) < MAX_BLOCKS) draft.stop_blocks += 1;
  });

  if (!changedFiles.length || !codeFiles.length || !uncovered.length) return emit({});
  const reason = blockReason(uncovered);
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

