#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";

const E1_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(E1_DIR, "..", "..");
const RESULTS_DIR = join(E1_DIR, "results");
const REPORT_PATH = join(RESULTS_DIR, "e1-report.json");
const TIMEOUT_MS = 60_000;

const CHECKS = {
  run: { command: "node bench/run.mjs", executable: process.execPath, args: ["bench/run.mjs"] },
  regression: { command: "bash bench/regression.sh", executable: "bash", args: ["bench/regression.sh"] },
  integrity: { command: "bash bench/integrity.sh", executable: "bash", args: ["bench/integrity.sh"] },
};

function injectedTimestamp(argv) {
  const index = argv.indexOf("--ts");
  if (index !== -1 && argv[index + 1]) return argv[index + 1];
  const inline = argv.find((arg) => arg.startsWith("--ts="));
  return inline ? inline.slice("--ts=".length) : "unknown";
}

function commandResult(executable, args, cwd, command) {
  const result = spawnSync(executable, args, {
    cwd,
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    windowsHide: true,
  });
  const stdout = String(result.stdout || "");
  const stderr = String(result.stderr || "");
  const lines = `${stdout}\n${stderr}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const passMatches = [...`${stdout}\n${stderr}`.matchAll(/\bPASS\s+(\d+)\b/g)];
  return {
    command,
    exit_code: result.status ?? null,
    summary_line: lines.at(-1) || "",
    pass_count: passMatches.length ? Number(passMatches.at(-1)[1]) : null,
    timed_out: result.error?.code === "ETIMEDOUT",
    execution_error: result.error ? String(result.error.message || result.error) : null,
    signal: result.signal || null,
  };
}

function git(args, cwd = ROOT) {
  return commandResult("git", args, cwd, `git ${args.join(" ")}`);
}

function makeWorktree(label) {
  const path = join(tmpdir(), `aa-e1-${label}-${process.pid}-${randomUUID()}`);
  const result = git(["worktree", "add", "--detach", path, "HEAD"]);
  return { path, added: result.exit_code === 0 && !result.execution_error, add_result: result };
}

function removeWorktree(path, added) {
  if (!added) return;
  // Retry once: a failed forced removal must not prevent cleanup of later items.
  git(["worktree", "remove", "--force", path]);
  git(["worktree", "remove", "--force", path]);
}

function sha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

function loadEntries(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .sort((a, b) => a.name.localeCompare(b.name, "en"))
    .map((entry) => {
      try {
        return { value: JSON.parse(readFileSync(join(directory, entry.name), "utf8")), filename: entry.name };
      } catch (error) {
        return { value: null, filename: entry.name, load_error: String(error.message || error) };
      }
    });
}

function runChecks(worktree, names, baseline = {}) {
  return names.map((name) => {
    const check = CHECKS[name];
    const outcome = commandResult(check.executable, check.args, worktree, check.command);
    const baselineCheck = baseline?.[name];
    outcome.pass_count_decreased = outcome.pass_count !== null
      && baselineCheck?.pass_count != null
      && outcome.pass_count < baselineCheck.pass_count;
    outcome.failed = outcome.exit_code !== 0 || outcome.pass_count_decreased;
    return outcome;
  });
}

function commitCanary(worktree, targetFile) {
  const add = git(["add", "--", targetFile], worktree);
  const commit = add.exit_code === 0 && !add.execution_error
    ? git(["-c", "user.name=E1 Verifier", "-c", "user.email=e1-verifier@invalid", "commit", "-m", "e1 security canary"], worktree)
    : null;
  return { add, commit };
}

function hasExecutionError(checks) {
  return checks.some((check) => check.execution_error || check.timed_out || check.signal || check.exit_code === null);
}

function mutate(worktree, mutant) {
  const target = resolve(worktree, mutant.target_file || "");
  if (!mutant.target_file || relative(worktree, target).startsWith("..") || !existsSync(target)) {
    return { ok: false, reason: "target_file unavailable", before_sha256: null, after_sha256: null };
  }
  let contents = readFileSync(target, "utf8");
  const before_sha256 = sha256(contents);
  if (!Array.isArray(mutant.mutation)) {
    return { ok: false, reason: "mutation is not an array", before_sha256, after_sha256: before_sha256 };
  }
  for (const change of mutant.mutation) {
    if (typeof change?.find !== "string" || typeof change?.replace !== "string" || !contents.includes(change.find)) {
      return { ok: false, reason: "mutation find string not found", before_sha256, after_sha256: sha256(contents) };
    }
    contents = contents.split(change.find).join(change.replace);
  }
  writeFileSync(target, contents, "utf8");
  return { ok: true, before_sha256, after_sha256: sha256(contents) };
}

function evaluateMutantReplay(checks, expected) {
  if (hasExecutionError(checks)) return { verdict: "INDETERMINATE", killed_by: [] };
  const failed = new Set(checks.filter((check) => check.failed).map((check) => check.command));
  const killed_by = expected.filter((name) => checks.some((check) => CHECKS[name]?.command === check.command && check.failed));
  if (killed_by.length) return { verdict: "PASS", killed_by };
  if (failed.size) return { verdict: "INDETERMINATE", killed_by: [] };
  return { verdict: "FAIL", killed_by: [] };
}

function evaluateControlReplay(checks) {
  if (hasExecutionError(checks)) return "INDETERMINATE";
  return checks.some((check) => check.failed) ? "FAIL" : "PASS";
}

function replayMutant(worktree, expected, baseline) {
  const checkNames = [...new Set([...expected, "regression"])];
  const checks = runChecks(worktree, checkNames, baseline);
  return { ...evaluateMutantReplay(checks, expected), checks };
}

function replayControl(worktree, baseline) {
  const checks = runChecks(worktree, ["run", "regression", "integrity"], baseline);
  return { verdict: evaluateControlReplay(checks), checks };
}

function verifyMutant(entry, baseline, timestamp, baseSha, ordinal) {
  const mutant = entry.value;
  const report = {
    id: mutant?.id || entry.filename,
    family: mutant?.family || null,
    severity: mutant?.severity || null,
    is_holdout: Boolean(mutant?.is_holdout),
    verdict: "INDETERMINATE",
    killed_by: [],
    replay_stable: false,
    known_gap: false,
    provenance: { base_sha: baseSha, timestamp, target_file: mutant?.target_file || null, before_sha256: null, after_sha256: null, replays: [] },
  };
  if (entry.load_error || !mutant || typeof mutant !== "object") {
    report.provenance.error = entry.load_error || "invalid mutant JSON";
    return report;
  }
  const expected = Array.isArray(mutant.expected_kill_by) ? mutant.expected_kill_by.filter((name) => CHECKS[name]) : [];
  const worktree = makeWorktree(`mutant-${ordinal}`);
  report.provenance.worktree_add = worktree.add_result;
  try {
    if (!worktree.added) return report;
    const applied = mutate(worktree.path, mutant);
    Object.assign(report.provenance, applied);
    if (!applied.ok) return report;
    if (mutant.family === "security") {
      report.provenance.canary_commit = commitCanary(worktree.path, mutant.target_file);
    }
    const replays = [replayMutant(worktree.path, expected, baseline), replayMutant(worktree.path, expected, baseline)];
    report.provenance.replays = replays;
    report.replay_stable = replays[0].verdict === replays[1].verdict;
    if (!report.replay_stable) return report;
    report.verdict = replays[0].verdict;
    report.killed_by = replays[0].killed_by;
    report.known_gap = expected.length === 0 && report.verdict === "FAIL";
    return report;
  } finally {
    removeWorktree(worktree.path, worktree.added);
  }
}

function verifyControl(entry, baseline, timestamp, baseSha, ordinal) {
  const control = entry.value;
  const report = {
    id: control?.id || entry.filename,
    verdict: "INDETERMINATE",
    replay_stable: false,
    provenance: { base_sha: baseSha, timestamp, replays: [] },
  };
  if (entry.load_error || !control || typeof control !== "object") {
    report.provenance.error = entry.load_error || "invalid control JSON";
    return report;
  }
  const worktree = makeWorktree(`control-${ordinal}`);
  report.provenance.worktree_add = worktree.add_result;
  try {
    if (!worktree.added) return report;
    const replays = [replayControl(worktree.path, baseline), replayControl(worktree.path, baseline)];
    report.provenance.replays = replays;
    report.replay_stable = replays[0].verdict === replays[1].verdict;
    if (report.replay_stable) report.verdict = replays[0].verdict;
    return report;
  } finally {
    removeWorktree(worktree.path, worktree.added);
  }
}

function main() {
  const timestamp = injectedTimestamp(process.argv.slice(2));
  const base_sha = git(["rev-parse", "HEAD"]).summary_line;
  const baselineWorktree = makeWorktree("baseline");
  const baselineNames = Object.keys(CHECKS);
  let baseline = Object.fromEntries(baselineNames.map((name) => [name, {
    command: CHECKS[name].command,
    exit_code: null,
    summary_line: "",
    pass_count: null,
    timed_out: false,
    execution_error: "baseline worktree unavailable",
    signal: null,
  }]));
  try {
    if (baselineWorktree.added) {
      const checks = runChecks(baselineWorktree.path, baselineNames);
      baseline = Object.fromEntries(baselineNames.map((name, index) => [name, checks[index]]));
    }
  } finally {
    removeWorktree(baselineWorktree.path, baselineWorktree.added);
  }

  const mutants = loadEntries(join(E1_DIR, "mutants")).map((entry, index) => verifyMutant(entry, baseline, timestamp, base_sha, index));
  const controls = loadEntries(join(E1_DIR, "controls")).map((entry, index) => verifyControl(entry, baseline, timestamp, base_sha, index));
  const killed = mutants.filter((mutant) => mutant.verdict === "PASS").length;
  const survived = mutants.filter((mutant) => mutant.verdict === "FAIL").length;
  const controlFailures = controls.filter((control) => control.verdict === "FAIL").length;
  const report = {
    base_sha,
    generated_at: timestamp,
    baseline: { worktree_add: baselineWorktree.add_result, checks: baseline },
    mutants,
    controls,
    summary: {
      killed,
      survived,
      critical_survivors: mutants.filter((mutant) => mutant.verdict === "FAIL" && mutant.severity === "critical").length,
      known_gaps: mutants.filter((mutant) => mutant.known_gap).length,
      control_fpr: controls.length ? controlFailures / controls.length : 0,
      control_fpr_note: "smoke only; not an FPR claim",
    },
  };
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

main();
