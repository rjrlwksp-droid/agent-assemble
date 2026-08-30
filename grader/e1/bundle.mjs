#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const E1_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(E1_DIR, "..", "..");
const TIMEOUT_MS = 600_000;

function argument(name) {
  const argv = process.argv.slice(2);
  const index = argv.indexOf(name);
  if (index !== -1) return argv[index + 1] || null;
  const inline = argv.find((value) => value.startsWith(`${name}=`));
  return inline ? inline.slice(name.length + 1) || null : null;
}

function inside(root, candidate) {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === "" || (!pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot));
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

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function sourceHashes() {
  const files = [
    "grader/e1/verifier.mjs",
    "grader/e1/fullstack-verifier.mjs",
    "grader/e1/expected.json",
    ...["mutants", "controls"].flatMap((directory) => readdirSync(join(E1_DIR, directory))
      .filter((name) => name.endsWith(".json"))
      .sort((a, b) => a.localeCompare(b, "en"))
      .map((name) => `grader/e1/${directory}/${name}`)),
  ];
  return Object.fromEntries(files.map((file) => [file, sha256(join(ROOT, file))]));
}

function git(args) {
  const result = spawnSync("git", ["-C", ROOT, ...args], {
    encoding: "utf8", timeout: TIMEOUT_MS, windowsHide: true,
  });
  return {
    exit: result.status ?? null,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
    error: result.error ? String(result.error.message || result.error) : null,
  };
}

function snapshot() {
  const head = git(["rev-parse", "HEAD"]);
  const status = git(["status", "--porcelain"]);
  return {
    head: head.exit === 0 ? head.stdout.trim() : null,
    status: status.exit === 0 ? status.stdout : null,
    ok: head.exit === 0 && status.exit === 0 && !head.error && !status.error,
  };
}

function run(script, out, timestamp) {
  const result = spawnSync(process.execPath, [script, "--out", out, "--ts", timestamp], {
    cwd: ROOT, encoding: "utf8", timeout: TIMEOUT_MS, windowsHide: true,
  });
  return {
    exit: result.status ?? null,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
    error: result.error ? String(result.error.message || result.error) : null,
  };
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch { return null; }
}

function main() {
  const out = argument("--out");
  const timestamp = argument("--ts");
  if (!out || !timestamp) {
    process.stderr.write("usage: node grader/e1/bundle.mjs --out <outside-repo-dir> --ts <ISO>\n");
    process.exitCode = 1;
    return;
  }

  const outDir = canonicalPath(out);
  const realRoot = canonicalPath(ROOT);
  if (inside(realRoot, outDir)) {
    process.stderr.write(`refusing --out inside repository root: ${outDir}\n`);
    process.exitCode = 1;
    return;
  }

  const before = snapshot();
  if (!before.ok || before.status !== "") {
    process.stderr.write("refusing to bundle from a dirty repository\n");
    process.exitCode = 1;
    return;
  }
  let hashes = null;
  let verifierRun = { exit: null, stdout: "", stderr: "", error: "not run" };
  let fullstackRun = { exit: null, stdout: "", stderr: "", error: "not run" };
  let verifierReport = null;
  let fullstackReport = null;

  try {
    hashes = sourceHashes();
    const verifierOut = join(outDir, "verifier");
    const fullstackOut = join(outDir, "fullstack");
    console.log("[bundle] running verifier");
    verifierRun = run("grader/e1/verifier.mjs", verifierOut, timestamp);
    verifierReport = readJson(join(verifierOut, "e1-report.json"));
    console.log("[bundle] running fullstack verifier");
    fullstackRun = run("grader/e1/fullstack-verifier.mjs", fullstackOut, timestamp);
    fullstackReport = readJson(join(fullstackOut, "fullstack-report.json"));
  } catch (error) {
    verifierRun.error = verifierRun.error || String(error.message || error);
  }

  const after = snapshot();
  let hashesAfter = null;
  try { hashesAfter = sourceHashes(); } catch { /* restoration check below fails closed */ }
  const source_hashes_match = hashes !== null && hashesAfter !== null
    && JSON.stringify(hashes) === JSON.stringify(hashesAfter);
  const restoration_ok = before.ok && after.ok && before.head === after.head
    && before.status === after.status && source_hashes_match;
  const summary = verifierReport?.summary ?? null;
  const mutants_killed = Number.isInteger(summary?.killed) ? summary.killed : null;
  const controls_pass = Array.isArray(verifierReport?.controls)
    ? verifierReport.controls.filter((control) => control?.verdict === "PASS").length
    : null;
  const critical_survivors = Number.isInteger(summary?.critical_survivors) ? summary.critical_survivors : null;
  const verifierCorpusManifest = verifierReport?.corpus_manifest ?? null;
  const verifierGate = verifierReport?.gate ?? null;
  const fullstackGate = fullstackReport?.gate ?? null;
  const passed = verifierRun.exit === 0
    && fullstackRun.exit === 0
    && mutants_killed === 8
    && controls_pass === 10
    && critical_survivors === 0
    && verifierCorpusManifest?.ok === true
    && verifierGate?.passed === true
    && fullstackGate?.passed === true
    && restoration_ok;

  const bundle = {
    base_sha: before.head,
    reproduce_command: `node grader/e1/bundle.mjs --out ${outDir} --ts ${timestamp}`,
    source_hashes: hashes,
    verifier: {
      exit: verifierRun.exit,
      summary,
      mutants_killed,
      controls_pass,
      self_integrity: verifierReport?.self_integrity ?? null,
      corpus_manifest: verifierCorpusManifest,
      gate_reasons: verifierGate?.reasons ?? null,
    },
    fullstack: { exit: fullstackRun.exit, gate: fullstackGate },
    restoration: {
      head_before: before.head,
      head_after: after.head,
      status_before: before.status,
      status_after: after.status,
      source_hashes_after: hashesAfter,
      source_hashes_match,
      restoration_ok,
    },
    passed,
  };

  try {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "e1-bundle.json"), `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  } catch (error) {
    process.stderr.write(`unable to write bundle: ${String(error.message || error)}\n`);
    process.exitCode = 1;
    return;
  }

  console.log(`[bundle] verifier exit=${verifierRun.exit} mutants_killed=${mutants_killed} controls_pass=${controls_pass}`);
  console.log(`[bundle] fullstack exit=${fullstackRun.exit} gate=${fullstackGate?.passed === true ? "PASS" : "FAIL"}`);
  console.log(`[bundle] restoration=${restoration_ok ? "PASS" : "FAIL"} bundle=${join(outDir, "e1-bundle.json")}`);
  process.exitCode = passed ? 0 : 1;
}

main();
