#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const E1_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(E1_DIR, "..", "..");
const RESULTS_DIR = join(E1_DIR, "results");
const REPORT_PATH = join(RESULTS_DIR, "e1-report.json");
const TIMEOUT_MS = 120_000;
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
  const result = spawnSync(executable, args, { cwd, encoding: "utf8", timeout: TIMEOUT_MS, windowsHide: true });
  const output = `${String(result.stdout || "")}\n${String(result.stderr || "")}`;
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const passMatches = [...output.matchAll(/(?:\bPASS\s+|\bcaught=)(\d+)\b/g)];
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

function git(args) {
  return commandResult("git", args, ROOT, `git ${args.join(" ")}`);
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

function cleanStatus(targetFile) {
  const args = targetFile
    ? ["status", "--porcelain", "--", targetFile]
    : ["status", "--porcelain", "--untracked-files=no"];
  const status = git(args);
  return { status, clean: status.exit_code === 0 && !status.execution_error && !status.summary_line };
}

function assertCleanBase() {
  const result = cleanStatus();
  if (!result.clean) {
    throw new Error(`dirty base worktree: ${result.status.summary_line || result.status.execution_error || "git status failed"}`);
  }
}

function runChecks(names, baseline = {}) {
  return names.map((name) => {
    const check = CHECKS[name];
    const outcome = commandResult(check.executable, check.args, ROOT, check.command);
    const baselineCheck = baseline?.[name];
    outcome.pass_count_decreased = outcome.pass_count !== null
      && baselineCheck?.pass_count != null
      && outcome.pass_count < baselineCheck.pass_count;
    outcome.failed = outcome.exit_code !== 0 || outcome.pass_count_decreased;
    return outcome;
  });
}

function hasExecutionError(checks) {
  return checks.some((check) => check.execution_error || check.timed_out || check.signal || check.exit_code === null);
}

function mutate(mutant) {
  const target = resolve(ROOT, mutant.target_file || "");
  if (!mutant.target_file || relative(ROOT, target).startsWith("..") || !existsSync(target)) {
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

function restoreTarget(targetFile) {
  const checkout = targetFile ? git(["checkout", "--", targetFile]) : null;
  const target = targetFile ? cleanStatus(targetFile) : null;
  const before_cleanup = cleanStatus();
  const cleanup = before_cleanup.clean ? null : git(["checkout", "--", "."]);
  const wholeTree = cleanStatus();
  return {
    checkout,
    target_status: target?.status || null,
    tree_status_before_cleanup: before_cleanup.status,
    cleanup,
    tree_status: wholeTree.status,
    clean: Boolean(checkout && checkout.exit_code === 0 && !checkout.execution_error && target?.clean && wholeTree.clean),
  };
}

function restoreTree() {
  const before_cleanup = cleanStatus();
  const checkout = before_cleanup.clean ? null : git(["checkout", "--", "."]);
  const after_cleanup = cleanStatus();
  return {
    tree_status_before_cleanup: before_cleanup.status,
    checkout,
    tree_status: after_cleanup.status,
    clean: Boolean(after_cleanup.clean && (!checkout || (checkout.exit_code === 0 && !checkout.execution_error))),
  };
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

function replayMutant(expected, baseline) {
  const checks = runChecks(expected, baseline);
  return { ...evaluateMutantReplay(checks, expected), checks };
}

function verifyControlRun(baseline) {
  const checks = runChecks(["run"], baseline);
  const restoration = restoreTree();
  return { verdict: restoration.clean ? evaluateControlReplay(checks) : "INDETERMINATE", checks, restoration };
}

function indeterminateMutant(entry, timestamp, baseSha, abortReason = null) {
  const mutant = entry.value;
  return {
    id: mutant?.id || entry.filename,
    family: mutant?.family || null,
    severity: mutant?.severity || null,
    is_holdout: Boolean(mutant?.is_holdout),
    verdict: "INDETERMINATE",
    killed_by: [],
    replay_stable: false,
    known_gap: false,
    provenance: {
      base_sha: baseSha,
      timestamp,
      target_file: mutant?.target_file || null,
      before_sha256: null,
      after_sha256: null,
      replays: [],
      abort_reason: abortReason,
    },
  };
}

function verifyMutant(entry, baseline, timestamp, baseSha) {
  const mutant = entry.value;
  const report = indeterminateMutant(entry, timestamp, baseSha);
  if (entry.load_error || !mutant || typeof mutant !== "object") {
    report.provenance.error = entry.load_error || "invalid mutant JSON";
    return report;
  }
  const expected = Array.isArray(mutant.expected_kill_by) ? mutant.expected_kill_by.filter((name) => CHECKS[name]) : [];
  try {
    const applied = mutate(mutant);
    Object.assign(report.provenance, applied);
    if (!applied.ok) return report;
    if (mutant.family === "security") {
      // 상주 secret 게이트를 실제로 돌린다: 변이된 픽스처를 스테이징하고 pre-commit 훅 실행.
      // exit!=0 => 게이트가 secret 차단 => killed(PASS). 커밋은 만들지 않고 훅만 호출한다.
      const probe = () => {
        git(["add", "--", mutant.target_file]);
        const hook = commandResult("bash", ["bridge/githooks/pre-commit"], ROOT, "bash bridge/githooks/pre-commit");
        git(["reset", "-q", "--", mutant.target_file]);
        return hook;
      };
      const hookA = probe();
      const hookB = probe();
      report.provenance.secret_gate = {
        path: mutant.target_file,
        hook: "bridge/githooks/pre-commit",
        replays: [
          { exit_code: hookA.exit_code, summary: hookA.summary_line },
          { exit_code: hookB.exit_code, summary: hookB.summary_line },
        ],
        restored_by: "git checkout --",
      };
      if (hasExecutionError([hookA, hookB])) return report;
      const blockedA = hookA.exit_code !== 0;
      const blockedB = hookB.exit_code !== 0;
      report.replay_stable = blockedA === blockedB;
      if (!report.replay_stable) return report;
      if (blockedA) {
        report.verdict = "PASS";
        report.killed_by = ["precommit"];
        report.known_gap = false;
      } else {
        report.verdict = "FAIL";
        report.known_gap = false;
      }
      return report;
    }
    const replays = [replayMutant(expected, baseline), replayMutant(expected, baseline)];
    report.provenance.replays = replays;
    report.replay_stable = replays[0].verdict === replays[1].verdict;
    if (!report.replay_stable) return report;
    report.verdict = replays[0].verdict;
    report.killed_by = replays[0].killed_by;
    report.known_gap = expected.length === 0 && report.verdict === "FAIL";
    return report;
  } catch (error) {
    report.provenance.error = String(error.message || error);
    return report;
  } finally {
    const restoration = restoreTarget(mutant.target_file);
    report.provenance.restoration = restoration;
    if (!restoration.clean) {
      report.verdict = "INDETERMINATE";
      report.killed_by = [];
      report.replay_stable = false;
      report.known_gap = false;
      report.provenance.abort_reason = "target restoration failed";
    }
  }
}

function verifyControl(entry, baseline, timestamp, baseSha, abortReason = null) {
  const control = entry.value;
  const report = {
    id: control?.id || entry.filename,
    verdict: "INDETERMINATE",
    replay_stable: false,
    provenance: { base_sha: baseSha, timestamp, replays: [], abort_reason: abortReason },
  };
  if (abortReason || entry.load_error || !control || typeof control !== "object") {
    if (entry.load_error || !control || typeof control !== "object") report.provenance.error = entry.load_error || "invalid control JSON";
    return report;
  }
  const outcome = verifyControlRun(baseline);
  report.provenance.replays = [outcome];
  report.replay_stable = true;
  report.verdict = outcome.verdict;
  return report;
}

function main() {
  const timestamp = injectedTimestamp(process.argv.slice(2));
  let base_sha = null;
  let baseline = {};
  let baselineRestoration = null;
  const mutants = [];
  let controls = [];
  let abortReason = null;
  try {
    assertCleanBase();
    base_sha = git(["rev-parse", "HEAD"]).summary_line;
    const baselineNames = ["run", "regression"];
    const baselineChecks = runChecks(baselineNames);
    baseline = Object.fromEntries(baselineNames.map((name, index) => [name, baselineChecks[index]]));
    baselineRestoration = restoreTree();
    abortReason = baselineRestoration.clean ? null : "baseline restoration failed";
    for (const entry of loadEntries(join(E1_DIR, "mutants"))) {
      if (abortReason) {
        mutants.push(indeterminateMutant(entry, timestamp, base_sha, abortReason));
        continue;
      }
      const report = verifyMutant(entry, baseline, timestamp, base_sha);
      mutants.push(report);
      if (!report.provenance.restoration?.clean) abortReason = report.provenance.abort_reason || "target restoration failed";
    }
    controls = loadEntries(join(E1_DIR, "controls"))
      .map((entry) => verifyControl(entry, baseline, timestamp, base_sha, abortReason));
  } catch (error) {
    abortReason = abortReason || String(error.message || error);
  } finally {
    const killed = mutants.filter((mutant) => mutant.verdict === "PASS").length;
    const survived = mutants.filter((mutant) => mutant.verdict === "FAIL").length;
    const controlFailures = controls.filter((control) => control.verdict === "FAIL").length;
    const report = {
      base_sha,
      generated_at: timestamp,
      baseline: { checks: baseline, restoration: baselineRestoration },
      mutants,
      controls,
      abort_reason: abortReason,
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
}

main();
