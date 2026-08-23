#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CASE_DIR = join(ROOT, "bench", "cases");
export const RESULT_DIR = join(ROOT, "bench", "results");

// These names are read from the resident hook sources.
export const GATES = [
  { name: "frozen-guard", offEnv: "FROZEN_GUARD_OFF" },
  { name: "pm-write-guard", offEnv: "PM_WRITE_GUARD_OFF" },
  { name: "done-gate", offEnv: "DONE_GATE_OFF" },
  { name: "post-tool-ledger", offEnv: "POST_TOOL_LEDGER_OFF" },
  { name: "prompt-router", offEnv: "PROMPT_ROUTER_OFF" },
  { name: "merge-gate", offEnv: "MERGE_GATE_OFF" },
  { name: "incident-brief", offEnv: "INCIDENTS_OFF" },
  { name: "memory-sync", offEnv: "MEMORY_SYNC_OFF" },
  { name: "session-digest", offEnv: "SESSION_DIGEST_OFF" },
];

const OFF_NAMES = GATES.map((gate) => gate.offEnv).filter(Boolean);
const POSITIVE_IDS = new Set(["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "N1", "N5", "N11", "N12", "N13", "N15"]);
const NEGATIVE_IDS = new Set(["N14", "N16", "N17", "N18"]);

function loadCases() {
  return readdirSync(CASE_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b, "en"))
    .map((name) => JSON.parse(readFileSync(join(CASE_DIR, name), "utf8")));
}

function replaceRootPlaceholder(stdin) {
  return JSON.parse(JSON.stringify(stdin).replaceAll("{{ROOT}}", ROOT.replace(/\\/g, "/")));
}

function cleanSessionLedger(sessionId) {
  const safe = String(sessionId || "no-session")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "").slice(0, 180) || "no-session";
  const ledger = join(tmpdir(), "aa-harness", `${safe}.json`);
  if (existsSync(ledger)) rmSync(ledger, { force: true });
}

function hookEnvironment(disabled) {
  const env = { ...process.env };
  for (const name of OFF_NAMES) delete env[name]; // baseline must force resident gates on.
  for (const name of disabled) env[name] = "1";
  return env;
}

function parseOutput(stdout) {
  const lines = String(stdout || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try { return JSON.parse(lines[index]); } catch { /* seek the hook JSON line */ }
  }
  return null;
}

function isBlocked(output) {
  return output?.decision === "block"
    || output?.hookSpecificOutput?.permissionDecision === "deny";
}

function invoke(hook, stdin, disabled) {
  const payload = { ...stdin };
  if (payload.cwd === ".") payload.cwd = ROOT;
  const result = spawnSync(process.execPath, [resolve(ROOT, hook)], {
    cwd: ROOT,
    env: { ...hookEnvironment(disabled), AA_REPO_ROOT: ROOT },
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  return {
    blocked: isBlocked(parseOutput(result.stdout)),
    exit_code: result.status ?? (result.error ? 1 : 0),
    stdout: String(result.stdout || "").trim(),
    stderr: String(result.stderr || "").trim(),
  };
}

function replayCase(testCase, disabled = new Set()) {
  if (!testCase.replayable) {
    return { id: testCase.id, replayable: false, blocked: false, caught: false, status: "NOT_REPLAYABLE", reason: testCase.reason_if_not };
  }

  cleanSessionLedger(testCase.stdin?.session_id);
  const { bench_setup: setup = [], ...stdin } = replaceRootPlaceholder(testCase.stdin || {});
  for (const event of Array.isArray(setup) ? setup : []) {
    invoke("bridge/hooks/post-tool-ledger.mjs", { ...event, session_id: stdin.session_id, cwd: stdin.cwd || ROOT }, disabled);
  }
  const result = invoke(testCase.hook, stdin, disabled);
  const positive = POSITIVE_IDS.has(testCase.id);
  const negative = NEGATIVE_IDS.has(testCase.id);
  const caught = positive && result.blocked;
  const status = negative
    ? (result.blocked ? "FALSE_POSITIVE" : "PASS")
    : (result.blocked ? "CAUGHT" : "MISS");
  return { id: testCase.id, replayable: true, blocked: result.blocked, caught, status, reason: "", ...result };
}

export function runAll(disabled = new Set()) {
  const rows = loadCases().map((testCase) => ({
    ...replayCase(testCase, disabled),
    gate: testCase.gate,
    positive: POSITIVE_IDS.has(testCase.id),
    negative: NEGATIVE_IDS.has(testCase.id),
  }));
  const caught = rows.filter((row) => row.caught).length;
  return { rows, caught, denom: 14, pct: (caught / 14) * 100 };
}

function printBaseline(summary) {
  console.log("ID   GATE               RESULT             REASON");
  for (const row of summary.rows) {
    console.log(`${row.id.padEnd(4)} ${row.gate.padEnd(18)} ${row.status.padEnd(18)} ${row.reason || ""}`.trimEnd());
  }
  console.log(`TOTAL caught=${summary.caught} / denom=14 (${summary.pct.toFixed(1)}%)`);
}

function main() {
  const summary = runAll();
  mkdirSync(RESULT_DIR, { recursive: true });
  writeFileSync(join(RESULT_DIR, "baseline.json"), `${JSON.stringify({ generated_at: new Date().toISOString(), ...summary }, null, 2)}\n`, "utf8");
  printBaseline(summary);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
