import { readFileSync } from "node:fs";
import { normalize } from "node:path";
import {
  classifyPath,
  mergeWriteLedger,
  utcNow,
} from "./lib/ledger.mjs";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function readInput() {
  const parsed = JSON.parse(readFileSync(0, "utf8"));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

function changedPaths(input) {
  if (!EDIT_TOOLS.has(String(input.tool_name || ""))) return [];
  const toolInput = input.tool_input;
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return [];
  const paths = [];
  for (const key of ["file_path", "notebook_path", "path"]) {
    if (typeof toolInput[key] === "string") paths.push(toolInput[key]);
  }
  for (const collection of [toolInput.files, toolInput.edits]) {
    if (!Array.isArray(collection)) continue;
    for (const item of collection) {
      if (!item || typeof item !== "object") continue;
      const value = item.file_path || item.notebook_path || item.path;
      if (typeof value === "string") paths.push(value);
    }
  }
  const seen = new Set();
  return paths
    .map((value) => normalize(value.trim()))
    .filter((value) => {
      if (!value) return false;
      const key = process.platform === "win32" ? value.toLowerCase() : value;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function commandFrom(input) {
  const toolInput = input.tool_input;
  if (typeof toolInput === "string") return toolInput.trim();
  if (toolInput && typeof toolInput.command === "string") return toolInput.command.trim();
  return "";
}

function responseText(value, output = []) {
  if (typeof value === "string") output.push(value);
  else if (Array.isArray(value)) value.slice(0, 30).forEach((item) => responseText(item, output));
  else if (value && typeof value === "object") {
    for (const key of ["stdout", "stderr", "output", "message", "text", "content", "error"]) {
      if (key in value) responseText(value[key], output);
    }
  }
  return output.join(" ").slice(0, 8000);
}

function exitCodeFrom(input) {
  const candidates = [input, input.tool_response, input.tool_result, input.tool_output];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    for (const key of ["exit_code", "exitCode", "returncode", "return_code", "exit"]) {
      const value = candidate[key];
      if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
      if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value);
    }
    if (candidate.success === true || candidate.ok === true) return 0;
    // is_error 는 양방향으로 읽어야 한다. false 를 빼두면 성공한 명령이 전부
    // exit=null 로 떨어져 검증 기록에서 사라진다 — 실측 63건 중 56건(89%)이
    // 이 구멍으로 유실됐고 done-gate 가 증거의 11%만 보고 판정했다. (사고 G5)
    if (candidate.is_error === false) return 0;
    if (candidate.success === false || candidate.ok === false || candidate.is_error === true) return 1;
    if (typeof candidate.status === "number") return Math.trunc(candidate.status);
    if (typeof candidate.status === "string") {
      if (/^\d+$/.test(candidate.status.trim())) return Number(candidate.status);
      if (/^(success|succeeded|ok)$/i.test(candidate.status.trim())) return 0;
      if (/^(failed|failure|error)$/i.test(candidate.status.trim())) return 1;
    }
  }
  const match = responseText(candidates).match(/(?:exit(?:ed)?(?:\s+with)?(?:\s+code)?|return\s*code)\s*[:=]?\s*(-?\d+)/i);
  return match ? Number(match[1]) : null;
}

function redactCommand(command) {
  return command
    .replace(/\b(api[_-]?key|token|secret|password)\s*[:=]\s*([^\s]+)/gi, "$1=[REDACTED]")
    .replace(/\b(?:sk-|gh[pousr]_|xox[baprs]-)[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]")
    .slice(0, 2000);
}

function main() {
  if (process.env.POST_TOOL_LEDGER_OFF === "1") return;
  const input = readInput();
  const tool = String(input.tool_name || "");
  const paths = changedPaths(input);
  const command = SHELL_TOOLS.has(tool) ? commandFrom(input) : "";
  if (!paths.length && !command) return emit({});

  mergeWriteLedger(input, (ledger) => {
    if (paths.length) {
      const existing = new Set(ledger.changed_files.map((value) =>
        process.platform === "win32" ? value.toLowerCase() : value));
      for (const file of paths) {
        const key = process.platform === "win32" ? file.toLowerCase() : file;
        if (!existing.has(key)) ledger.changed_files.push(file);
        existing.add(key);
        ledger.file_kinds[file] = classifyPath(file);
      }
    }
    if (command) {
      const record = {
        cmd: redactCommand(command),
        cwd: typeof input.cwd === "string" ? input.cwd : process.cwd(),
        exit: exitCodeFrom(input),
        ts: utcNow(),
      };
      ledger.commands.push(record);
      if (record.exit === 0) ledger.verifications.push({ ...record });
    }
  });
  emit({});
}

try {
  main();
} catch (error) {
  emit({ systemMessage: `[done-gate] PostToolUse ledger failed open: ${error?.message || "unknown error"}` });
}
process.exitCode = 0;

