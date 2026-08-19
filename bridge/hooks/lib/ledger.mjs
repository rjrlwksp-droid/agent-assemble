import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { randomUUID } from "node:crypto";

const CODE_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".cxx", ".cs", ".css", ".go", ".h", ".hpp",
  ".html", ".java", ".js", ".jsx", ".kt", ".kts", ".lua", ".mjs",
  ".cjs", ".php", ".pl", ".ps1", ".py", ".pyw", ".rb", ".rs", ".scss",
  ".sh", ".sql", ".swift", ".ts", ".tsx", ".vue", ".svelte", ".ipynb",
]);
const DOC_EXTENSIONS = new Set([
  ".adoc", ".md", ".mdx", ".rst", ".txt",
]);
const CONFIG_EXTENSIONS = new Set([
  ".cfg", ".conf", ".env", ".ini", ".json", ".jsonc", ".lock", ".toml",
  ".xml", ".yaml", ".yml",
]);
const CONFIG_NAMES = new Set([
  "dockerfile", "makefile", "procfile", ".editorconfig", ".gitattributes",
  ".gitignore", ".npmrc", ".prettierrc", ".eslintrc",
]);

const listFields = ["changed_files", "commands", "verifications"];

export function utcNow() {
  return new Date().toISOString();
}

export function emptyLedger(sessionId = "") {
  return {
    schema_version: 1,
    session_id: String(sessionId || ""),
    changed_files: [],
    file_kinds: {},
    commands: [],
    verifications: [],
    stop_blocks: 0,
    last_updated: "",
  };
}

export function sessionIdFrom(inputOrSession) {
  if (typeof inputOrSession === "string") return inputOrSession || "no-session";
  return String(inputOrSession?.session_id || "no-session");
}

function safeSessionFilename(sessionId) {
  let value = String(sessionId || "no-session")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "")
    .slice(0, 180);
  if (!value) value = "no-session";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) value = `_${value}`;
  return value;
}

export function ledgerPath(inputOrSession) {
  return join(tmpdir(), "aa-harness", `${safeSessionFilename(sessionIdFrom(inputOrSession))}.json`);
}

function uniqueStrings(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) continue;
    const key = process.platform === "win32" ? value.trim().toLowerCase() : value.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value.trim());
  }
  return result;
}

function normalizeLedger(value, sessionId) {
  const base = emptyLedger(sessionId);
  if (!value || typeof value !== "object" || Array.isArray(value)) return base;
  const ledger = { ...base, ...value };
  for (const field of listFields) {
    if (!Array.isArray(ledger[field])) ledger[field] = [];
  }
  ledger.changed_files = uniqueStrings(ledger.changed_files);
  if (!ledger.file_kinds || typeof ledger.file_kinds !== "object" || Array.isArray(ledger.file_kinds)) {
    ledger.file_kinds = {};
  }
  ledger.stop_blocks = Number.isInteger(Number(ledger.stop_blocks))
    ? Math.max(0, Number(ledger.stop_blocks))
    : 0;
  ledger.schema_version = 1;
  ledger.session_id = String(sessionId === "no-session" ? ledger.session_id || "" : sessionId);
  return ledger;
}

export function readLedger(inputOrSession) {
  const sessionId = sessionIdFrom(inputOrSession);
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath(inputOrSession), "utf8"));
    return normalizeLedger(parsed, sessionId);
  } catch {
    // Missing and corrupt ledgers both recover to a clean session state.
    return emptyLedger(sessionId === "no-session" ? "" : sessionId);
  }
}

function mergePatch(current, patch) {
  const next = { ...current, ...patch };
  if (patch.changed_files) {
    next.changed_files = uniqueStrings([...current.changed_files, ...patch.changed_files]);
  }
  for (const field of ["commands", "verifications"]) {
    if (patch[field]) next[field] = [...current[field], ...patch[field]];
  }
  if (patch.file_kinds) next.file_kinds = { ...current.file_kinds, ...patch.file_kinds };
  return next;
}

export function writeLedger(inputOrSession, ledger) {
  const sessionId = sessionIdFrom(inputOrSession);
  const path = ledgerPath(inputOrSession);
  const normalized = normalizeLedger(ledger, sessionId);
  normalized.last_updated = utcNow();
  mkdirSync(join(tmpdir(), "aa-harness"), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
  return normalized;
}

export function mergeWriteLedger(inputOrSession, patchOrMutator) {
  const current = readLedger(inputOrSession);
  let next;
  if (typeof patchOrMutator === "function") {
    const draft = structuredClone(current);
    next = patchOrMutator(draft) || draft;
  } else {
    next = mergePatch(current, patchOrMutator || {});
  }
  return writeLedger(inputOrSession, next);
}

export function classifyPath(filePath) {
  const name = basename(String(filePath || "")).toLowerCase();
  const extension = extname(name).toLowerCase();
  if (DOC_EXTENSIONS.has(extension)) return "docs";
  if (CODE_EXTENSIONS.has(extension)) return "code";
  if (CONFIG_EXTENSIONS.has(extension) || CONFIG_NAMES.has(name) || name.startsWith(".env.")) {
    return "config";
  }
  return "other";
}

