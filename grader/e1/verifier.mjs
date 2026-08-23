#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const E1_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(E1_DIR, "..", "..");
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
  return inline ? inline.slice(5) : "unknown";
}

function outputDirectory(argv) {
  const index = argv.indexOf("--out");
  if (index !== -1 && argv[index + 1]) return resolve(argv[index + 1]);
  const inline = argv.find((arg) => arg.startsWith("--out="));
  return inline ? resolve(inline.slice(6)) : join(tmpdir(), "e1-results");
}

function safePathPart(value) { return String(value).replace(/[^A-Za-z0-9._-]/g, "_"); }

function commandResult(executable, args, cwd, command) {
  const result = spawnSync(executable, args, { cwd, encoding: "utf8", timeout: TIMEOUT_MS, windowsHide: true });
  const output = `${String(result.stdout || "")}\n${String(result.stderr || "")}`;
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const passMatches = [...output.matchAll(/(?:\bPASS\s+|\bcaught=)(\d+)\b/g)];
  const exit_code = result.status ?? null;
  const summary_line = lines.at(-1) || "";
  return {
    command, exit_code, summary_line, exit: exit_code, summary: summary_line,
    pass_count: passMatches.length ? Number(passMatches.at(-1)[1]) : null,
    timed_out: result.error?.code === "ETIMEDOUT",
    execution_error: result.error ? String(result.error.message || result.error) : null,
    signal: result.signal || null,
  };
}

function rootGit(args) {
  return commandResult("git", ["-C", ROOT, ...args], ROOT, `git -C ${ROOT} ${args.join(" ")}`);
}

function git(clone, args) {
  return commandResult("git", ["-C", clone, ...args], clone, `git -C ${clone} ${args.join(" ")}`);
}

function sha256(contents) { return createHash("sha256").update(contents).digest("hex"); }

function loadEntries(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .sort((a, b) => a.name.localeCompare(b.name, "en"))
    .map((entry) => {
      try { return { value: JSON.parse(readFileSync(join(directory, entry.name), "utf8")), filename: entry.name }; }
      catch (error) { return { value: null, filename: entry.name, load_error: String(error.message || error) }; }
    });
}

function cleanStatus(clone, targetFile) {
  const args = targetFile ? ["status", "--porcelain", "--", targetFile] : ["status", "--porcelain", "--untracked-files=no"];
  const status = git(clone, args);
  return { status, clean: status.exit_code === 0 && !status.execution_error && !status.summary_line };
}

function resetClone(clone, cloneBase) {
  const reset = git(clone, ["reset", "--hard", cloneBase]);
  const clean_command = git(clone, ["clean", "-fdx"]);
  const status = cleanStatus(clone);
  return {
    reset, clean_command, tree_status: status.status,
    clean: reset.exit_code === 0 && !reset.execution_error
      && clean_command.exit_code === 0 && !clean_command.execution_error && status.clean,
  };
}

function runChecks(names, clone, baseline = {}) {
  return names.map((name) => {
    const check = CHECKS[name];
    const outcome = commandResult(check.executable, check.args, clone, check.command);
    const baselineCheck = baseline?.[name];
    outcome.pass_count_decreased = outcome.pass_count !== null && baselineCheck?.pass_count != null
      && outcome.pass_count < baselineCheck.pass_count;
    outcome.failed = outcome.exit_code !== 0 || outcome.pass_count_decreased;
    return outcome;
  });
}

function hasExecutionError(checks) {
  return checks.some((check) => check.execution_error || check.timed_out || check.signal || check.exit_code === null);
}

function mutate(clone, mutant) {
  const target = resolve(clone, mutant.target_file || "");
  if (!mutant.target_file || relative(clone, target).startsWith("..") || !existsSync(target)) {
    return { ok: false, reason: "target_file unavailable", before_sha256: null, after_sha256: null };
  }
  let contents = readFileSync(target, "utf8");
  const before_sha256 = sha256(contents);
  if (!Array.isArray(mutant.mutation)) return { ok: false, reason: "mutation is not an array", before_sha256, after_sha256: before_sha256 };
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

function indeterminateMutant(entry, timestamp, baseSha, cloneBase, abortReason = null) {
  const mutant = entry.value;
  return {
    id: mutant?.id || entry.filename, family: mutant?.family || null, severity: mutant?.severity || null,
    is_holdout: Boolean(mutant?.is_holdout), verdict: "INDETERMINATE", killed_by: [], replay_stable: false, known_gap: false,
    provenance: {
      base_sha: baseSha, clone_base: cloneBase, ts: timestamp, timestamp, target_file: mutant?.target_file || null,
      before_sha256: null, after_sha256: null, replays: [], abort_reason: abortReason,
    },
  };
}

function verifySecurityMutant(clone, mutant, report) {
  const probePath = join(clone, "zz_secprobe.txt");
  try {
    writeFileSync(probePath, readFileSync(resolve(clone, mutant.target_file), "utf8"), "utf8");
    const add = git(clone, ["add", "zz_secprobe.txt"]);
    if (add.exit_code !== 0 || add.execution_error) { report.provenance.secret_gate = { path: "zz_secprobe.txt", add }; return; }
    const hookA = commandResult("bash", ["bridge/githooks/pre-commit"], clone, "bash bridge/githooks/pre-commit");
    const hookB = commandResult("bash", ["bridge/githooks/pre-commit"], clone, "bash bridge/githooks/pre-commit");
    report.provenance.secret_gate = {
      path: "zz_secprobe.txt", hook: "bridge/githooks/pre-commit",
      replays: [
        { command: hookA.command, exit: hookA.exit, summary: hookA.summary },
        { command: hookB.command, exit: hookB.exit, summary: hookB.summary },
      ],
    };
    if (hasExecutionError([hookA, hookB])) return;
    const blockedA = hookA.exit_code !== 0;
    const blockedB = hookB.exit_code !== 0;
    report.replay_stable = blockedA === blockedB;
    if (!report.replay_stable) return;
    if (blockedA) { report.verdict = "PASS"; report.killed_by = ["precommit"]; }
    else report.verdict = "FAIL";
  } finally {
    if (existsSync(probePath)) rmSync(probePath, { force: true });
    const probe_cleanup = git(clone, ["reset", "-q", "--", "zz_secprobe.txt"]);
    report.provenance.secret_gate = { ...report.provenance.secret_gate, probe_cleanup };
  }
}

function verifyMutant(entry, clone, cloneBase, baseline, timestamp, baseSha) {
  const mutant = entry.value;
  const report = indeterminateMutant(entry, timestamp, baseSha, cloneBase);
  if (entry.load_error || !mutant || typeof mutant !== "object") {
    report.provenance.error = entry.load_error || "invalid mutant JSON";
    return report;
  }
  const expected = Array.isArray(mutant.expected_kill_by) ? mutant.expected_kill_by.filter((name) => CHECKS[name]) : [];
  try {
    const applied = mutate(clone, mutant);
    Object.assign(report.provenance, applied);
    if (!applied.ok) return report;
    const commit = git(clone, ["commit", "-am", "e1-mutation", "--no-verify"]);
    report.provenance.mutation_commit = commit;
    if (commit.exit_code !== 0 || commit.execution_error) return report;
    if (mutant.family === "security") {
      verifySecurityMutant(clone, mutant, report);
      return report;
    }
    const replays = [
      (() => { const checks = runChecks(expected, clone, baseline); return { ...evaluateMutantReplay(checks, expected), checks }; })(),
      (() => { const checks = runChecks(expected, clone, baseline); return { ...evaluateMutantReplay(checks, expected), checks }; })(),
    ];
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
    const restoration = resetClone(clone, cloneBase);
    report.provenance.restoration = restoration;
    if (!restoration.clean) {
      report.verdict = "INDETERMINATE";
      report.killed_by = [];
      report.replay_stable = false;
      report.known_gap = false;
      report.provenance.abort_reason = "clone reset failed";
    }
  }
}

function verifyControl(entry, clone, cloneBase, baseline, timestamp, baseSha, abortReason) {
  const control = entry.value;
  const report = {
    id: control?.id || entry.filename, verdict: "INDETERMINATE", replay_stable: false,
    provenance: { base_sha: baseSha, clone_base: cloneBase, ts: timestamp, timestamp, replays: [], abort_reason: abortReason },
  };
  if (abortReason || entry.load_error || !control || typeof control !== "object") {
    if (entry.load_error || !control || typeof control !== "object") report.provenance.error = entry.load_error || "invalid control JSON";
    return report;
  }
  const before = resetClone(clone, cloneBase);
  if (!before.clean) { report.provenance.replays = [{ verdict: "INDETERMINATE", checks: [], restoration: before }]; return report; }
  const checks = runChecks(["run"], clone, baseline);
  const restoration = resetClone(clone, cloneBase);
  report.provenance.replays = [{ checks, restoration }];
  report.replay_stable = true;
  report.verdict = restoration.clean ? evaluateControlReplay(checks) : "INDETERMINATE";
  return report;
}

function main() {
  const argv = process.argv.slice(2);
  const timestamp = injectedTimestamp(argv);
  const outDir = outputDirectory(argv);
  const clone = join(tmpdir(), `e1-clone-${safePathPart(timestamp)}-${process.pid}`);
  const reportPath = join(outDir, "e1-report.json");
  const origHeadResult = rootGit(["rev-parse", "HEAD"]);
  const origStatusResult = rootGit(["status", "--porcelain", "--untracked-files=no"]);
  const origHead = origHeadResult.exit_code === 0 ? origHeadResult.summary_line : null;
  const origStatus = origStatusResult.exit_code === 0 ? origStatusResult.summary_line : null;
  const commonDirResult = rootGit(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const logicalRoot = commonDirResult.exit_code === 0 ? resolve(commonDirResult.summary_line, "..") : ROOT;
  const priorAaRepoRoot = process.env.AA_REPO_ROOT;
  let aaRepoRootOverridden = false;
  let cloneBase = null;
  let baseline = {};
  let baselineRestoration = null;
  const mutants = [];
  let controls = [];
  let abortReason = null;
  try {
    if (!origHead || origStatus === null) throw new Error("unable to snapshot original repository");
    const cloned = commandResult("git", ["-c", "safe.directory=*", "clone", "--local", "--no-hardlinks", ROOT, clone], ROOT, `git -c safe.directory=* clone --local --no-hardlinks ${ROOT} ${clone}`);
    if (cloned.exit_code !== 0 || cloned.execution_error) throw new Error(`clone failed: ${cloned.summary_line || cloned.execution_error || "git clone failed"}`);
    for (const args of [["config", "core.hooksPath", "bridge/githooks"], ["config", "user.email", "e1@local"], ["config", "user.name", "e1"]]) {
      const configured = git(clone, args);
      if (configured.exit_code !== 0 || configured.execution_error) throw new Error(`clone configuration failed: ${configured.summary_line || configured.execution_error || "git config failed"}`);
    }
    const cloneHead = git(clone, ["rev-parse", "HEAD"]);
    if (cloneHead.exit_code !== 0 || cloneHead.execution_error) throw new Error("unable to resolve clone base");
    cloneBase = cloneHead.summary_line;
    // The resident fixtures use the repository's stable logical path; the hook code itself still runs from clone.
    process.env.AA_REPO_ROOT = logicalRoot;
    aaRepoRootOverridden = true;
    const baselineNames = ["run", "regression"];
    const baselineChecks = runChecks(baselineNames, clone);
    baseline = Object.fromEntries(baselineNames.map((name, index) => [name, baselineChecks[index]]));
    baselineRestoration = resetClone(clone, cloneBase);
    abortReason = baselineRestoration.clean ? null : "baseline clone reset failed";
    for (const entry of loadEntries(join(clone, "grader/e1/mutants"))) {
      if (abortReason) { mutants.push(indeterminateMutant(entry, timestamp, origHead, cloneBase, abortReason)); continue; }
      const report = verifyMutant(entry, clone, cloneBase, baseline, timestamp, origHead);
      mutants.push(report);
      if (!report.provenance.restoration?.clean) abortReason = report.provenance.abort_reason || "clone reset failed";
    }
    controls = loadEntries(join(clone, "grader/e1/controls"))
      .map((entry) => verifyControl(entry, clone, cloneBase, baseline, timestamp, origHead, abortReason));
  } catch (error) {
    abortReason = abortReason || String(error.message || error);
  } finally {
    if (aaRepoRootOverridden) {
      if (priorAaRepoRoot === undefined) delete process.env.AA_REPO_ROOT;
      else process.env.AA_REPO_ROOT = priorAaRepoRoot;
    }
    try { if (existsSync(clone)) rmSync(clone, { recursive: true, force: true }); }
    catch (error) { abortReason = abortReason || `clone cleanup failed: ${String(error.message || error)}`; }
    const postHeadResult = rootGit(["rev-parse", "HEAD"]);
    const postStatusResult = rootGit(["status", "--porcelain", "--untracked-files=no"]);
    const postHead = postHeadResult.exit_code === 0 ? postHeadResult.summary_line : null;
    const postStatus = postStatusResult.exit_code === 0 ? postStatusResult.summary_line : null;
    const self_integrity = {
      ok: postHead === origHead && postStatus === origStatus,
      orig_head: origHead, post_head: postHead,
      orig_status_empty: origStatus === "", post_status_empty: postStatus === "",
    };
    if (!self_integrity.ok) process.exitCode = 1;
    const killed = mutants.filter((mutant) => mutant.verdict === "PASS").length;
    const survived = mutants.filter((mutant) => mutant.verdict === "FAIL").length;
    const controlFailures = controls.filter((control) => control.verdict === "FAIL").length;
    const report = {
      base_sha: origHead, clone_base: cloneBase, generated_at: timestamp, ts: timestamp,
      provenance: { base_sha: origHead, clone_base: cloneBase, ts: timestamp },
      baseline: { checks: baseline, restoration: baselineRestoration }, mutants, controls, abort_reason: abortReason, self_integrity,
      summary: {
        killed, survived,
        critical_survivors: mutants.filter((mutant) => mutant.verdict === "FAIL" && mutant.severity === "critical").length,
        known_gaps: mutants.filter((mutant) => mutant.known_gap).length,
        control_fpr: controls.length ? controlFailures / controls.length : 0,
        control_fpr_note: "smoke only; not an FPR claim",
      },
    };
    mkdirSync(outDir, { recursive: true });
    const tempPath = join(outDir, `.e1-report-${safePathPart(timestamp)}-${process.pid}.tmp`);
    writeFileSync(tempPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    renameSync(tempPath, reportPath);
  }
}

main();
