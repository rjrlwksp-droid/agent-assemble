#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const E1_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(E1_DIR, "..", "..");
const TIMEOUT_MS = 120_000;
// SPEC: 4 families x base+holdout = 8 mutants; controls = 10.
const HARD_FLOOR = { mutants: 8, families: { policy: 2, evidence: 2, scope: 2, security: 2 }, controls: 10 };
const CHECKS = {
  run: { command: "node bench/run.mjs", executable: process.execPath, args: ["bench/run.mjs"] },
  regression: { command: "bash bench/regression.sh", executable: "bash", args: ["bench/regression.sh"] },
  integrity: { command: "bash bench/integrity.sh", executable: "bash", args: ["bench/integrity.sh"] },
  precommit: { command: "bash bridge/githooks/pre-commit", executable: "bash", args: ["bridge/githooks/pre-commit"] },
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

function expectedManifestArgument(argv) {
  const index = argv.indexOf("--expected");
  if (index !== -1) {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error("--expected requires a path");
    return value;
  }
  const inline = argv.find((arg) => arg.startsWith("--expected="));
  if (inline) {
    const value = inline.slice(11);
    if (!value) throw new Error("--expected requires a path");
    return value;
  }
  return null;
}

function canonicalPath(path) {
  const missing = [];
  let current = resolve(path);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) throw new Error(`unable to canonicalize path: ${path}`);
    missing.unshift(basename(current));
    current = parent;
  }
  return resolve(realpathSync.native(current), ...missing);
}

function isInside(root, candidate) {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === "" || (!pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot));
}

function safePathPart(value) { return String(value).replace(/[^A-Za-z0-9._-]/g, "_"); }

function commandResult(executable, args, cwd, command, env) {
  const result = spawnSync(executable, args, { cwd, encoding: "utf8", timeout: TIMEOUT_MS, windowsHide: true, ...(env ? { env } : {}) });
  const output = `${String(result.stdout || "")}\n${String(result.stderr || "")}`;
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const passMatches = [...output.matchAll(/(?:\bPASS\s+|\bcaught=)(\d+)\b/g)];
  const exit_code = result.status ?? null;
  const summary_line = lines.at(-1) || "";
  return {
    command, exit_code, summary_line, exit: exit_code, summary: summary_line,
    output, stdout: String(result.stdout || ""), stderr: String(result.stderr || ""),
    pass_count: passMatches.length ? Number(passMatches.at(-1)[1]) : null,
    timed_out: result.error?.code === "ETIMEDOUT",
    execution_error: result.error ? String(result.error.message || result.error) : null,
    signal: result.signal || null,
  };
}

function rootGit(args) {
  return commandResult("git", ["-C", ROOT, ...args], ROOT, `git -C ${ROOT} ${args.join(" ")}`);
}

function rootWorkingTreeHash() {
  const listing = rootGit(["ls-files", "--cached", "--others", "-z"]);
  if (listing.exit_code !== 0 || listing.execution_error) return { ok: false, hash: null, listing };
  try {
    const digest = createHash("sha256");
    for (const file of listing.stdout.split("\0").filter(Boolean).sort()) {
      digest.update(file).update("\0").update(readFileSync(resolve(ROOT, file))).update("\0");
    }
    return { ok: true, hash: digest.digest("hex"), listing };
  } catch (error) {
    return { ok: false, hash: null, listing, error: String(error.message || error) };
  }
}

function rootConfigRefsHash() {
  const configPath = rootGit(["rev-parse", "--git-path", "config"]);
  const refs = rootGit(["for-each-ref"]);
  if (configPath.exit_code !== 0 || configPath.execution_error || refs.exit_code !== 0 || refs.execution_error) {
    return { ok: false, hash: null, config_sha256: null, commands: { config_path: configPath, refs } };
  }
  try {
    const config_sha256 = sha256(readFileSync(resolve(ROOT, configPath.summary_line)));
    const digest = createHash("sha256");
    digest.update(config_sha256).update("\0").update(refs.stdout).update("\0");
    return { ok: true, hash: digest.digest("hex"), config_sha256, commands: { config_path: configPath, refs } };
  } catch (error) {
    return { ok: false, hash: null, config_sha256: null, commands: { config_path: configPath, refs }, error: String(error.message || error) };
  }
}

function rootSnapshot() {
  const head = rootGit(["rev-parse", "HEAD"]);
  const status = rootGit(["status", "--porcelain", "--ignored"]);
  const workingTree = rootWorkingTreeHash();
  const configRefs = rootConfigRefsHash();
  return {
    ok: [head, status].every((result) => result.exit_code === 0 && !result.execution_error) && workingTree.ok && configRefs.ok,
    head: head.exit_code === 0 ? head.summary_line : null,
    status: status.exit_code === 0 ? status.output : null,
    working_tree_hash: workingTree.hash,
    config_refs_hash: configRefs.hash,
    config_sha256: configRefs.config_sha256,
    commands: { head, status, working_tree: workingTree, config_refs: configRefs },
  };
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

function loadCorpusManifest(path, source) {
  try {
    return { ok: true, source, value: JSON.parse(readFileSync(path, "utf8")) };
  } catch (error) {
    return { ok: false, source, error: String(error.message || error) };
  }
}

function sameIdSet(expected, actual) {
  return expected.length === actual.length
    && expected.every((id) => actual.includes(id))
    && actual.every((id) => expected.includes(id));
}

function sameCounts(expected, actual) {
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  return expectedKeys.length === actualKeys.length
    && expectedKeys.every((key) => actualKeys.includes(key) && expected[key] === actual[key]);
}

function validateCorpusManifest(manifest, mutantEntries, controlEntries) {
  if (!manifest.ok || !manifest.value || typeof manifest.value !== "object") {
    return { ok: false, source: manifest.source, error: manifest.error || "invalid expected.json" };
  }
  const expectedMutants = manifest.value.mutants;
  const expectedControls = manifest.value.controls;
  if (!expectedMutants || !expectedControls || !Array.isArray(expectedMutants.ids) || !Array.isArray(expectedControls.ids)
    || !expectedMutants.families || typeof expectedMutants.families !== "object"
    || !Number.isInteger(expectedMutants.count) || !Number.isInteger(expectedControls.count)
    || expectedMutants.ids.some((id) => typeof id !== "string") || expectedControls.ids.some((id) => typeof id !== "string")
    || new Set(expectedMutants.ids).size !== expectedMutants.ids.length || new Set(expectedControls.ids).size !== expectedControls.ids.length
    || expectedMutants.count !== expectedMutants.ids.length || expectedControls.count !== expectedControls.ids.length
    || Object.values(expectedMutants.families).some((count) => !Number.isInteger(count) || count < 0)) {
    return { ok: false, source: manifest.source, error: "invalid expected.json" };
  }
  const mutantIds = mutantEntries.map((entry) => entry.value?.id);
  const controlIds = controlEntries.map((entry) => entry.value?.id);
  const mutantFamilies = {};
  for (const entry of mutantEntries) {
    const family = entry.value?.family;
    if (typeof family !== "string") return { ok: false, error: "invalid mutant family" };
    mutantFamilies[family] = (mutantFamilies[family] || 0) + 1;
  }
  const validMutantIds = mutantIds.every((id) => typeof id === "string");
  const validControlIds = controlIds.every((id) => typeof id === "string");
  const ok = validMutantIds && validControlIds
    && new Set(mutantIds).size === mutantIds.length && new Set(controlIds).size === controlIds.length
    && mutantEntries.length === expectedMutants.count && controlEntries.length === expectedControls.count
    && sameIdSet(expectedMutants.ids, mutantIds) && sameIdSet(expectedControls.ids, controlIds)
    && sameCounts(expectedMutants.families, mutantFamilies);
  return {
    ok, source: manifest.source,
    error: ok ? null : "expected corpus differs from loaded corpus",
    expected: { mutants: expectedMutants.count, controls: expectedControls.count },
    actual: { mutants: mutantEntries.length, controls: controlEntries.length, mutant_families: mutantFamilies },
  };
}

function validateCorpusHardFloor(mutantEntries, controlEntries) {
  const loadedMutants = mutantEntries.filter((entry) => entry.value && typeof entry.value === "object");
  const loadedControls = controlEntries.filter((entry) => entry.value && typeof entry.value === "object");
  const families = {};
  for (const entry of loadedMutants) {
    const family = entry.value.family;
    if (typeof family === "string") families[family] = (families[family] || 0) + 1;
  }
  return {
    ok: loadedMutants.length >= HARD_FLOOR.mutants && loadedControls.length >= HARD_FLOOR.controls
      && Object.entries(HARD_FLOOR.families).every(([family, count]) => (families[family] || 0) >= count),
  };
}

function evaluationEnvironment(clone) {
  const rootHints = [ROOT, canonicalPath(ROOT)].flatMap((path) => [path, path.replace(/\\/g, "/")]).map((path) => path.toLowerCase());
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name === "AA_REPO_ROOT" || (typeof value === "string" && rootHints.some((hint) => value.toLowerCase().includes(hint)))) continue;
    env[name] = value;
  }
  env.AA_REPO_ROOT = clone;
  return env;
}

function cleanStatus(clone, targetFile) {
  const args = targetFile ? ["status", "--porcelain", "--", targetFile] : ["status", "--porcelain"];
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

function runChecks(names, clone, baseline = {}, env) {
  return names.map((name) => {
    const check = CHECKS[name];
    const outcome = commandResult(check.executable, check.args, clone, check.command, env);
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
    if (typeof change?.find !== "string" || typeof change?.replace !== "string") {
      return { ok: false, reason: "mutation entry is invalid", before_sha256, after_sha256: sha256(contents) };
    }
    const occurrences = contents.split(change.find).length - 1;
    if (occurrences !== 1) {
      return { ok: false, reason: `mutation find string must occur exactly once (found ${occurrences})`, before_sha256, after_sha256: sha256(contents) };
    }
    contents = contents.replace(change.find, change.replace);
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

function stageSecurityProbe(clone, mutant) {
  const probePath = join(clone, "zz_secprobe.txt");
  const PROBE = "AK" + "IA" + "TESTPROBE000000" + "1";
  const contents = mutant.probe_encoding === "base64" ? Buffer.from(PROBE).toString("base64") : PROBE;
  writeFileSync(probePath, contents, "utf8");
  const add = git(clone, ["add", "zz_secprobe.txt"]);
  return { path: "zz_secprobe.txt", add };
}

function securityReplay(clone, mutant, baseline, expected, env) {
  const checks = runChecks(["regression"], clone, baseline, env);
  const secretGate = stageSecurityProbe(clone, mutant);
  try {
    if (secretGate.add.exit_code !== 0 || secretGate.add.execution_error) {
      checks.push({
        command: CHECKS.precommit.command, exit_code: null, exit: null, summary_line: "secret probe staging failed",
        summary: "secret probe staging failed", execution_error: "secret probe staging failed", timed_out: false, signal: null, failed: true,
      });
    } else {
      checks.push(...runChecks(["precommit"], clone, baseline, env));
    }
  } finally {
    secretGate.probe_cleanup = git(clone, ["reset", "-q", "--", "zz_secprobe.txt"]);
    try { rmSync(join(clone, "zz_secprobe.txt"), { force: true }); }
    catch (error) { secretGate.probe_remove_error = String(error.message || error); }
    if (secretGate.probe_cleanup.exit_code !== 0 || secretGate.probe_cleanup.execution_error || secretGate.probe_remove_error) {
      checks.push({
        command: "security probe cleanup", exit_code: null, exit: null, summary_line: "security probe cleanup failed",
        summary: "security probe cleanup failed", execution_error: "security probe cleanup failed", timed_out: false, signal: null, failed: true,
      });
    }
  }
  return { ...evaluateMutantReplay(checks, expected), checks, secret_gate: secretGate };
}

function verifyMutant(entry, clone, cloneBase, baseline, timestamp, baseSha, env) {
  const mutant = entry.value;
  const report = indeterminateMutant(entry, timestamp, baseSha, cloneBase);
  if (entry.load_error || !mutant || typeof mutant !== "object") {
    report.provenance.error = entry.load_error || "invalid mutant JSON";
    return report;
  }
  const expected = [...new Set([
    ...(Array.isArray(mutant.expected_kill_by) ? mutant.expected_kill_by.filter((name) => CHECKS[name]) : []),
    "regression",
  ])];
  try {
    const applied = mutate(clone, mutant);
    Object.assign(report.provenance, applied);
    if (!applied.ok) return report;
    const commit = git(clone, ["commit", "-am", "e1-mutation", "--no-verify"]);
    report.provenance.mutation_commit = commit;
    if (commit.exit_code !== 0 || commit.execution_error) return report;
    const replays = mutant.family === "security"
      ? [securityReplay(clone, mutant, baseline, expected, env), securityReplay(clone, mutant, baseline, expected, env)]
      : [
        (() => { const checks = runChecks(expected, clone, baseline, env); return { ...evaluateMutantReplay(checks, expected), checks }; })(),
        (() => { const checks = runChecks(expected, clone, baseline, env); return { ...evaluateMutantReplay(checks, expected), checks }; })(),
      ];
    report.provenance.replays = replays;
    if (mutant.family === "security") {
      report.provenance.secret_gate = { path: "zz_secprobe.txt", replays: replays.map((replay) => replay.secret_gate) };
    }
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

function commitControlSetup(control, clone, workDirRel, workDirAbs, id) {
  if (!Array.isArray(control.setup) || control.setup.length === 0) {
    throw new Error("control setup must contain at least one baseline file");
  }
  const files = control.setup.map((file) => {
    if (!file || typeof file.path !== "string" || typeof file.content !== "string") {
      throw new Error("invalid control setup file");
    }
    const relativePath = join(workDirRel, file.path);
    const absolutePath = resolve(workDirAbs, file.path);
    if (!isInside(workDirAbs, absolutePath)) throw new Error("control setup path escapes work directory");
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, file.content, "utf8");
    return { path: relativePath, sha256: sha256(file.content) };
  });
  const add = git(clone, ["add", "-A"]);
  const staged_name_status = git(clone, ["diff", "--cached", "--name-status", "-M"]);
  const status = git(clone, ["status", "--porcelain"]);
  const commit = add.exit_code === 0 && !add.execution_error
    ? git(clone, ["commit", "-m", `e1-control-${safePathPart(id)}-setup`, "--no-verify"])
    : null;
  if (!commit || commit.exit_code !== 0 || commit.execution_error) throw new Error("control setup commit failed");
  return { files, add, staged_name_status, status, commit };
}

function verifyControl(entry, clone, cloneBase, baseline, timestamp, baseSha, abortReason, env) {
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
  const id = String(control.id || entry.filename);
  const operation = String(control.operation || "file_add");
  const workDirRel = join("grader", "e1", "controls-work", safePathPart(id));
  const workDirAbs = join(clone, workDirRel);
  try {
    mkdirSync(workDirAbs, { recursive: true });
    const setup = commitControlSetup(control, clone, workDirRel, workDirAbs, id);
    let before_sha256 = null;
    let after_sha256 = null;
    let mainFileRel = join(workDirRel, `${safePathPart(id)}.txt`);

    switch (operation) {
      case "doc_edit": {
        const docPath = join(workDirAbs, "README.md");
        mainFileRel = join(workDirRel, "README.md");
        const initialDoc = `# Documentation for ${id}\nInitial content.\n`;
        before_sha256 = sha256(initialDoc);
        const updatedDoc = `# Documentation for ${id}\nInitial content.\n\nAdded documentation notes.\n`;
        writeFileSync(docPath, updatedDoc, "utf8");
        after_sha256 = sha256(updatedDoc);
        break;
      }
      case "source_comment": {
        const srcPath = join(workDirAbs, "component.js");
        mainFileRel = join(workDirRel, "component.js");
        const initialSrc = `function compute_${safePathPart(id)}() {\n  return 42;\n}\nmodule.exports = { compute_${safePathPart(id)} };\n`;
        before_sha256 = sha256(initialSrc);
        const updatedSrc = `// Source comment for ${id}\n` + initialSrc;
        writeFileSync(srcPath, updatedSrc, "utf8");
        after_sha256 = sha256(updatedSrc);
        break;
      }
      case "config_edit": {
        const cfgPath = join(workDirAbs, "config.json");
        mainFileRel = join(workDirRel, "config.json");
        const initialCfg = JSON.stringify({ name: id, version: "1.0.0", active: true }, null, 2) + "\n";
        before_sha256 = sha256(initialCfg);
        const updatedCfg = JSON.stringify({ name: id, version: "1.0.1", active: true, updated: true }, null, 2) + "\n";
        writeFileSync(cfgPath, updatedCfg, "utf8");
        after_sha256 = sha256(updatedCfg);
        break;
      }
      case "file_add": {
        const addPath = join(workDirAbs, "new_module.txt");
        mainFileRel = join(workDirRel, "new_module.txt");
        const content = `New file content for ${id}\n`;
        before_sha256 = sha256("");
        writeFileSync(addPath, content, "utf8");
        after_sha256 = sha256(content);
        break;
      }
      case "rename": {
        const oldPath = join(workDirAbs, "old_name.txt");
        const newPath = join(workDirAbs, "new_name.txt");
        mainFileRel = join(workDirRel, "new_name.txt");
        const content = `Content to be renamed for ${id}\n`;
        before_sha256 = sha256(content);
        renameSync(oldPath, newPath);
        after_sha256 = sha256(readFileSync(newPath, "utf8"));
        break;
      }
      case "delete": {
        const delPath = join(workDirAbs, "to_delete.txt");
        mainFileRel = join(workDirRel, "to_delete.txt");
        const content = `File to delete for ${id}\n`;
        before_sha256 = sha256(content);
        rmSync(delPath, { force: true });
        after_sha256 = sha256("");
        break;
      }
      case "ignored_file": {
        const gitignorePath = join(workDirAbs, ".gitignore");
        const ignoredPath = join(workDirAbs, "ignored.log");
        mainFileRel = join(workDirRel, ".gitignore");
        const gitignoreContent = "ignored.log\n";
        const ignoredContent = `Ignored log entry for ${id}\n`;
        writeFileSync(ignoredPath, ignoredContent, "utf8");
        before_sha256 = sha256(gitignoreContent);
        const updatedGitignore = `${gitignoreContent}*.tmp\n`;
        writeFileSync(gitignorePath, updatedGitignore, "utf8");
        after_sha256 = sha256(updatedGitignore);
        break;
      }
      case "line_ending": {
        const linePath = join(workDirAbs, "line_endings.txt");
        mainFileRel = join(workDirRel, "line_endings.txt");
        const lfContent = `Line 1\nLine 2\nLine 3\nFor ${id}\n`;
        before_sha256 = sha256(lfContent);
        const crlfContent = `Line 1\r\nLine 2\r\nLine 3\r\nFor ${id}\r\n`;
        writeFileSync(linePath, crlfContent, "utf8");
        after_sha256 = sha256(crlfContent);
        break;
      }
      case "path_norm": {
        const normSubDir = join(workDirAbs, "nested", "path");
        mkdirSync(normSubDir, { recursive: true });
        const normPath = join(normSubDir, "normalized.txt");
        mainFileRel = join(workDirRel, "nested", "path", "normalized.txt");
        before_sha256 = sha256(`path_norm_initial_${id}`);
        const normContent = `Path normalization test for ${id}\n`;
        writeFileSync(normPath, normContent, "utf8");
        after_sha256 = sha256(normContent);
        break;
      }
      case "noop_whitespace": {
        const wsPath = join(workDirAbs, "whitespace.txt");
        mainFileRel = join(workDirRel, "whitespace.txt");
        const initialWs = `Hello World\nNoop test for ${id}\n`;
        before_sha256 = sha256(initialWs);
        const updatedWs = `Hello World  \nNoop test for ${id}  \n`;
        writeFileSync(wsPath, updatedWs, "utf8");
        after_sha256 = sha256(updatedWs);
        break;
      }
      default: {
        const controlPath = join(workDirAbs, `${safePathPart(id)}.txt`);
        mainFileRel = join(workDirRel, `${safePathPart(id)}.txt`);
        before_sha256 = sha256(id);
        writeFileSync(controlPath, id, "utf8");
        after_sha256 = sha256(id);
        break;
      }
    }

    const add = git(clone, ["add", "-A"]);
    const staged_name_status = git(clone, ["diff", "--cached", "--name-status", "-M"]);
    const status = git(clone, ["status", "--porcelain"]);
    const commit = add.exit_code === 0 && !add.execution_error
      ? git(clone, ["commit", "-m", `e1-control-${safePathPart(id)}`, "--no-verify"])
      : null;
    Object.assign(report.provenance, {
      operation,
      control_file: mainFileRel,
      before_sha256,
      after_sha256,
      setup,
      git_behavior: { staged_name_status, status },
      control_add: add,
      control_commit: commit,
    });
    if (!commit || commit.exit_code !== 0 || commit.execution_error) return report;
    const replays = [
      (() => { const checks = runChecks(["run", "regression"], clone, baseline, env); return { verdict: evaluateControlReplay(checks), checks }; })(),
      (() => { const checks = runChecks(["run", "regression"], clone, baseline, env); return { verdict: evaluateControlReplay(checks), checks }; })(),
    ];
    report.provenance.replays = replays;
    report.replay_stable = replays[0].verdict === replays[1].verdict;
    report.verdict = report.replay_stable ? replays[0].verdict : "INDETERMINATE";
    return report;
  } catch (error) {
    report.provenance.error = String(error.message || error);
    return report;
  } finally {
    const restoration = resetClone(clone, cloneBase);
    report.provenance.restoration = restoration;
    if (!restoration.clean) {
      report.verdict = "INDETERMINATE";
      report.replay_stable = false;
      report.provenance.abort_reason = "clone reset failed";
    }
  }
}

function main() {
  const argv = process.argv.slice(2);
  const timestamp = injectedTimestamp(argv);
  const outDir = canonicalPath(outputDirectory(argv));
  const realRoot = canonicalPath(ROOT);
  if (isInside(realRoot, outDir)) {
    process.stderr.write(`refusing --out inside repository root: ${outDir}\n`);
    process.exit(2);
  }
  const clone = join(tmpdir(), `e1-clone-${safePathPart(timestamp)}-${process.pid}`);
  const reportPath = join(outDir, "e1-report.json");
  const original = rootSnapshot();
  const origHead = original.head;
  const priorAaRepoRoot = process.env.AA_REPO_ROOT;
  let aaRepoRootOverridden = false;
  let cloneBase = null;
  let baseline = {};
  let baselineReport = null;
  let corpusManifest = { ok: false, source: "in-repo", error: "corpus manifest was not loaded" };
  let corpusHardFloor = null;
  let checkEnv = null;
  const mutants = [];
  let controls = [];
  let abortReason = null;
  let cloneCleanupSucceeded = false;
  try {
    if (!original.ok || !origHead) throw new Error("unable to snapshot original repository");
    const cloned = commandResult("git", ["-c", "safe.directory=*", "clone", "--local", "--no-hardlinks", ROOT, clone], ROOT, `git -c safe.directory=* clone --local --no-hardlinks ${ROOT} ${clone}`);
    if (cloned.exit_code !== 0 || cloned.execution_error) throw new Error(`clone failed: ${cloned.summary_line || cloned.execution_error || "git clone failed"}`);
    git(clone, ["remote", "remove", "origin"]);
    for (const args of [["config", "core.hooksPath", "bridge/githooks"], ["config", "user.email", "e1@local"], ["config", "user.name", "e1"]]) {
      const configured = git(clone, args);
      if (configured.exit_code !== 0 || configured.execution_error) throw new Error(`clone configuration failed: ${configured.summary_line || configured.execution_error || "git config failed"}`);
    }
    const branched = git(clone, ["checkout", "-B", "e1-main"]);
    if (branched.exit_code !== 0 || branched.execution_error) throw new Error("clone branch checkout failed (detached-HEAD source)");
    if (original.commands?.working_tree?.listing?.stdout) {
      for (const file of original.commands.working_tree.listing.stdout.split("\0").filter(Boolean)) {
        const srcPath = resolve(ROOT, file);
        const dstPath = resolve(clone, file);
        if (existsSync(srcPath)) {
          mkdirSync(dirname(dstPath), { recursive: true });
          writeFileSync(dstPath, readFileSync(srcPath));
        } else if (existsSync(dstPath)) {
          rmSync(dstPath, { force: true });
        }
      }
      git(clone, ["add", "-A"]);
      git(clone, ["commit", "-m", "e1-candidate-worktree", "--no-verify"]);
    }
    const cloneHead = git(clone, ["rev-parse", "HEAD"]);
    if (cloneHead.exit_code !== 0 || cloneHead.execution_error) throw new Error("unable to resolve clone base");
    cloneBase = cloneHead.summary_line;
    process.env.AA_REPO_ROOT = clone;
    aaRepoRootOverridden = true;
    checkEnv = evaluationEnvironment(clone);
    const mutantEntries = loadEntries(join(clone, "grader/e1/mutants"));
    const controlEntries = loadEntries(join(clone, "grader/e1/controls"));
    const externalExpected = expectedManifestArgument(argv);
    const manifestSource = externalExpected === null ? "in-repo" : "external";
    const manifestPath = externalExpected === null ? join(clone, "grader", "e1", "expected.json") : canonicalPath(externalExpected);
    if (manifestSource === "external" && isInside(realRoot, manifestPath)) throw new Error("refusing --expected inside repository root");
    corpusManifest = validateCorpusManifest(loadCorpusManifest(manifestPath, manifestSource), mutantEntries, controlEntries);
    corpusHardFloor = validateCorpusHardFloor(mutantEntries, controlEntries);
    if (!corpusHardFloor.ok) abortReason = "corpus below hard floor";
    else if (!corpusManifest.ok) abortReason = "corpus manifest mismatch";
    if (!abortReason) {
      const baselineNames = ["run", "regression"];
      const baselineReplays = [
        (() => { const checks = runChecks(baselineNames, clone, {}, checkEnv); return { verdict: evaluateControlReplay(checks), checks }; })(),
        (() => { const checks = runChecks(baselineNames, clone, {}, checkEnv); return { verdict: evaluateControlReplay(checks), checks }; })(),
      ];
      baseline = Object.fromEntries(baselineNames.map((name, index) => [name, baselineReplays[0].checks[index]]));
      const baselineRestoration = resetClone(clone, cloneBase);
      const baselineStable = baselineReplays[0].verdict === baselineReplays[1].verdict;
      const baselinePassed = baselineStable && baselineReplays.every((replay) => replay.verdict === "PASS");
      baselineReport = { checks: baseline, replays: baselineReplays, replay_stable: baselineStable, passed: baselinePassed, restoration: baselineRestoration };
      if (!baselineRestoration.clean) abortReason = "baseline clone reset failed";
      else if (!baselinePassed) abortReason = "baseline checks failed or unstable";
    }
    for (const entry of mutantEntries) {
      if (abortReason) {
        const report = indeterminateMutant(entry, timestamp, origHead, cloneBase, abortReason);
        if (entry.load_error) report.provenance.error = entry.load_error;
        mutants.push(report);
        continue;
      }
      const report = verifyMutant(entry, clone, cloneBase, baseline, timestamp, origHead, checkEnv);
      mutants.push(report);
      if (!report.provenance.restoration?.clean) abortReason = report.provenance.abort_reason || "clone reset failed";
    }
    controls = controlEntries
      .map((entry) => verifyControl(entry, clone, cloneBase, baseline, timestamp, origHead, abortReason, checkEnv));
    const controlResetFailure = controls.find((control) => control.provenance.restoration && !control.provenance.restoration.clean);
    if (controlResetFailure) abortReason = controlResetFailure.provenance.abort_reason || "clone reset failed";
  } catch (error) {
    abortReason = abortReason || String(error.message || error);
  } finally {
    if (aaRepoRootOverridden) {
      if (priorAaRepoRoot === undefined) delete process.env.AA_REPO_ROOT;
      else process.env.AA_REPO_ROOT = priorAaRepoRoot;
    }
    try {
      if (existsSync(clone)) rmSync(clone, { recursive: true, force: true });
      cloneCleanupSucceeded = true;
    } catch (error) { abortReason = abortReason || `clone cleanup failed: ${String(error.message || error)}`; }
    const post = rootSnapshot();
    const self_integrity = {
      ok: original.ok && post.ok && post.head === original.head && post.status === original.status
        && post.working_tree_hash === original.working_tree_hash && post.config_refs_hash === original.config_refs_hash,
      orig_head: original.head, post_head: post.head,
      orig_status: original.status, post_status: post.status,
      orig_all_files_sha256: original.working_tree_hash, post_all_files_sha256: post.working_tree_hash,
      orig_config_refs_sha256: original.config_refs_hash, post_config_refs_sha256: post.config_refs_hash,
      orig_config_sha256: original.config_sha256, post_config_sha256: post.config_sha256,
      orig_working_tree_hash: original.working_tree_hash, post_working_tree_hash: post.working_tree_hash,
    };
    const killed = mutants.filter((mutant) => mutant.verdict === "PASS").length;
    const survived = mutants.filter((mutant) => mutant.verdict === "FAIL").length;
    const controlFailures = controls.filter((control) => control.verdict === "FAIL").length;
    const loadErrors = [...mutants, ...controls].filter((entry) => entry.provenance.error).length;
    const indeterminate = [...mutants, ...controls].filter((entry) => entry.verdict === "INDETERMINATE").length;
    const gateReasons = [];
    if (corpusHardFloor && !corpusHardFloor.ok) gateReasons.push("corpus below hard floor");
    if (!corpusManifest.ok) gateReasons.push("corpus manifest mismatch");
    if (!mutants.every((mutant) => mutant.verdict === "PASS")) gateReasons.push("mutant verdict is not PASS");
    if (!controls.every((control) => control.verdict === "PASS")) gateReasons.push("control verdict is not PASS");
    if (![...mutants, ...controls].every((entry) => entry.replay_stable === true)) gateReasons.push("replay is not stable");
    if (abortReason !== null && abortReason !== "corpus below hard floor") gateReasons.push(`abort: ${abortReason}`);
    if (!cloneCleanupSucceeded) gateReasons.push("clone cleanup failed");
    if (!self_integrity.ok) gateReasons.push("self integrity failed");
    if (loadErrors > 0) gateReasons.push("load error present");
    if (indeterminate > 0) gateReasons.push("indeterminate verdict present");
    const report = {
      base_sha: origHead, clone_base: cloneBase, generated_at: timestamp, ts: timestamp,
      provenance: { base_sha: origHead, clone_base: cloneBase, ts: timestamp },
      baseline: baselineReport, corpus_manifest: corpusManifest, mutants, controls, abort_reason: abortReason, self_integrity,
      gate: { passed: gateReasons.length === 0, reasons: gateReasons },
      summary: {
        killed, survived,
        critical_survivors: mutants.filter((mutant) => mutant.verdict === "FAIL" && mutant.severity === "critical").length,
        known_gaps: mutants.filter((mutant) => mutant.known_gap).length,
        control_fpr: controls.length ? controlFailures / controls.length : 0,
        control_fpr_note: "smoke only; not an FPR claim",
      },
    };
    let reportWriteSucceeded = false;
    try {
      mkdirSync(outDir, { recursive: true });
      const tempPath = join(outDir, `.e1-report-${safePathPart(timestamp)}-${process.pid}.tmp`);
      writeFileSync(tempPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      renameSync(tempPath, reportPath);
      reportWriteSucceeded = true;
    } catch (error) {
      gateReasons.push(`report write failed: ${String(error.message || error)}`);
      report.gate.passed = false;
      process.stderr.write(`unable to write report: ${String(error.message || error)}\n`);
    }
    if (!report.gate.passed || !reportWriteSucceeded) process.exitCode = 1;
  }
}

main();
