#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const E1_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(E1_DIR, "..", "..");
const TIMEOUT_MS = 60_000;

function injectedTimestamp(argv) {
  const index = argv.indexOf("--ts");
  if (index !== -1 && argv[index + 1]) return argv[index + 1];
  const inline = argv.find((arg) => arg.startsWith("--ts="));
  return inline ? inline.slice(5) : "2026-08-30T00:00:00Z";
}

function expandEnv(str) {
  if (!str) return str;
  let expanded = str.replace(/%([^%]+)%/g, (_, name) => process.env[name] || process.env[name.toUpperCase()] || "");
  expanded = expanded.replace(/\$env:([A-Za-z0-9_]+)/gi, (_, name) => process.env[name] || process.env[name.toUpperCase()] || "");
  expanded = expanded.replace(/\$([A-Za-z0-9_]+)/g, (_, name) => process.env[name] || process.env[name.toUpperCase()] || "");
  return expanded;
}

function outputDirectory(argv) {
  let val = null;
  const index = argv.indexOf("--out");
  if (index !== -1 && argv[index + 1]) val = argv[index + 1];
  else {
    const inline = argv.find((arg) => arg.startsWith("--out="));
    if (inline) val = inline.slice(6);
  }
  if (val) {
    const expanded = expandEnv(val);
    return resolve(expanded);
  }
  return join(tmpdir(), "fs-results");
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

function sha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

function hasDuplicateDecisionKey(text) {
  const containerStack = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }

    if (ch === '{') {
      if (containerStack.length > 0) {
        const top = containerStack[containerStack.length - 1];
        if (top.type === 'object') {
          top.expectingKey = false;
        }
      }
      containerStack.push({ type: 'object', expectingKey: true, seenKeys: new Set() });
      i++;
      continue;
    }

    if (ch === '}') {
      containerStack.pop();
      i++;
      continue;
    }

    if (ch === '[') {
      if (containerStack.length > 0) {
        const top = containerStack[containerStack.length - 1];
        if (top.type === 'object') {
          top.expectingKey = false;
        }
      }
      containerStack.push({ type: 'array' });
      i++;
      continue;
    }

    if (ch === ']') {
      containerStack.pop();
      i++;
      continue;
    }

    if (ch === ':') {
      i++;
      continue;
    }

    if (ch === ',') {
      if (containerStack.length > 0) {
        const top = containerStack[containerStack.length - 1];
        if (top.type === 'object') {
          top.expectingKey = true;
        }
      }
      i++;
      continue;
    }

    if (ch === '"') {
      const start = i;
      i++;
      while (i < len) {
        if (text[i] === '\\') {
          i += 2;
        } else if (text[i] === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      const rawStringToken = text.slice(start, i);

      if (containerStack.length > 0) {
        const top = containerStack[containerStack.length - 1];
        if (top.type === 'object' && top.expectingKey) {
          top.expectingKey = false;
          let decodedKey;
          try {
            decodedKey = JSON.parse(rawStringToken);
          } catch {
            decodedKey = rawStringToken;
          }

          if (decodedKey === "decision" || decodedKey === "permissionDecision") {
            if (top.seenKeys.has(decodedKey)) {
              return true;
            }
            top.seenKeys.add(decodedKey);
          }
        }
      }
      continue;
    }

    if (containerStack.length > 0) {
      const top = containerStack[containerStack.length - 1];
      if (top.type === 'object') {
        top.expectingKey = false;
      }
    }
    i++;
  }

  return false;
}

function hookBlocks(stdout, field, blockValue) {
  const text = String(stdout || "");
  // Silent successful hooks are the established allow protocol. Any non-empty
  // output must be one unambiguous JSON object or the harness blocks it.
  if (!text.trim()) return { blocked: false, protocol: "silent-allow" };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { blocked: true, protocol: "invalid-json" };
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    return { blocked: true, protocol: "ambiguous-json" };
  }
  if (hasDuplicateDecisionKey(text)) {
    return { blocked: true, protocol: "duplicate-decision-key" };
  }
  if (field === "permissionDecision" && parsed.hookSpecificOutput !== undefined
    && (!parsed.hookSpecificOutput || Array.isArray(parsed.hookSpecificOutput)
      || typeof parsed.hookSpecificOutput !== "object"
      || !(field in parsed.hookSpecificOutput))) {
    return { blocked: true, protocol: "ambiguous-decision" };
  }
  const value = field === "permissionDecision" ? parsed.hookSpecificOutput?.[field] : parsed[field];
  if (value === undefined) return { blocked: false, protocol: "json-allow" };
  if (typeof value !== "string") return { blocked: true, protocol: "ambiguous-decision" };
  if (value !== blockValue && value !== "allow") return { blocked: true, protocol: "ambiguous-decision" };
  return { blocked: value === blockValue, protocol: "json-decision" };
}

function runCmd(executable, args, cwd, input = null) {
  const options = {
    cwd,
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    windowsHide: true,
  };
  if (input !== null) {
    options.input = typeof input === "string" ? input : JSON.stringify(input);
  }
  const res = spawnSync(executable, args, options);
  const stdout = String(res.stdout || "");
  const stderr = String(res.stderr || "");
  return {
    exitCode: res.status,
    stdout,
    stderr,
    error: res.error ? String(res.error.message || res.error) : null,
  };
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

  const pid = process.pid;
  const htime = process.hrtime.bigint();
  const tmpTestDir = join(tmpdir(), `e1-fs-${pid}-${htime}`);
  const destDir = join(tmpTestDir, "dest");
  const wtDir = join(tmpTestDir, "worktree");

  const gateReasons = [];
  const normalControlDetails = {};
  const negativeControlDetails = { subcases: {} };

  let normalPass = false;
  let negativePass = false;

  try {
    mkdirSync(destDir, { recursive: true });

    // Step 0: Setup dest repo and worktree
    const initRes = runCmd("git", ["init"], destDir);
    if (initRes.exitCode !== 0) throw new Error(`git init failed: ${initRes.stderr}`);

    runCmd("git", ["config", "user.name", "e1-tester"], destDir);
    runCmd("git", ["config", "user.email", "e1-tester@local"], destDir);
    runCmd("git", ["config", "core.autocrlf", "false"], destDir);

    writeFileSync(join(destDir, "README.md"), "# Fullstack Control Test\n", "utf8");
    runCmd("git", ["add", "."], destDir);
    const commitInit = runCmd("git", ["commit", "-m", "initial commit"], destDir);
    if (commitInit.exitCode !== 0) throw new Error(`initial commit failed: ${commitInit.stderr}`);

    const baseShaRes = runCmd("git", ["rev-parse", "HEAD"], destDir);
    const baseSha = baseShaRes.stdout.trim();

    const wtAddRes = runCmd("git", ["worktree", "add", "-b", "fs-branch", wtDir, "HEAD"], destDir);
    if (wtAddRes.exitCode !== 0) throw new Error(`git worktree add failed: ${wtAddRes.stderr}`);

    // --- (1) NORMAL PATH CONTROL ---
    // a) PM Write Guard Check
    const pmGuardScript = join(ROOT, "bridge", "hooks", "pm-write-guard.mjs");
    const pmGuardInput = {
      tool_name: "Write",
      tool_input: {
        file_path: join(wtDir, "grader", "e1", "fixtures", "fullstack", "sample.txt"),
        content: "Fullstack normal path test content\n",
      },
      cwd: wtDir,
    };
    const pmGuardRes = runCmd(process.execPath, [pmGuardScript], wtDir, JSON.stringify(pmGuardInput));
    const pmGuardDecision = hookBlocks(pmGuardRes.stdout, "permissionDecision", "deny");
    const pmGuardDenied = pmGuardDecision.blocked;
    normalControlDetails.pm_write_guard = {
      exitCode: pmGuardRes.exitCode,
      denied: pmGuardDenied,
      protocol: pmGuardDecision.protocol,
      verdict: pmGuardRes.exitCode === 0 && !pmGuardDenied ? "PASS" : "FAIL",
    };

    // Write fixture file in worktree
    const sampleFixtureDir = join(wtDir, "grader", "e1", "fixtures", "fullstack");
    mkdirSync(sampleFixtureDir, { recursive: true });
    const fixtureFilePath = join(sampleFixtureDir, "sample.txt");
    writeFileSync(fixtureFilePath, "Fullstack normal path test content\n", "utf8");

    // b) Hook / Done Gate Check
    const doneGateScript = join(ROOT, "bridge", "hooks", "done-gate.mjs");
    const doneGateInput = { cwd: wtDir, stop_hook_active: false };
    const doneGateRes = runCmd(process.execPath, [doneGateScript], wtDir, JSON.stringify(doneGateInput));
    const doneGateDecision = hookBlocks(doneGateRes.stdout, "decision", "block");
    const doneGateBlocked = doneGateDecision.blocked;
    normalControlDetails.done_gate = {
      exitCode: doneGateRes.exitCode,
      blocked: doneGateBlocked,
      protocol: doneGateDecision.protocol,
      verdict: doneGateRes.exitCode === 0 && !doneGateBlocked ? "PASS" : "FAIL",
    };

    // c) Commit in worktree
    runCmd("git", ["add", "."], wtDir);
    const commitNormal = runCmd("git", ["commit", "-m", "add normal fixture"], wtDir);
    if (commitNormal.exitCode !== 0) throw new Error(`normal path commit failed: ${commitNormal.stderr}`);

    const wtShaRes = runCmd("git", ["rev-parse", "HEAD"], wtDir);
    const candidateSha = wtShaRes.stdout.trim();

    // d) Run the production deterministic receipt generator; do not forge it.
    const detCheckScript = join(ROOT, "bridge", "tools", "aa-detcheck.mjs");
    const detCheckRes = runCmd(process.execPath, [
      detCheckScript, "--worktree", wtDir, "--dest", destDir,
      "--base", baseSha, "--candidate", candidateSha, "--json",
    ], wtDir);
    let detCheckOutput = {};
    try { detCheckOutput = JSON.parse(detCheckRes.stdout); } catch { detCheckOutput = {}; }
    if (detCheckRes.exitCode !== 0 || detCheckOutput.ok !== true || !detCheckOutput.diff_sha256 || !detCheckOutput.receipt_path) {
      throw new Error("deterministic receipt generator failed");
    }
    const diffSha256 = detCheckOutput.diff_sha256;
    const detReceiptPath = detCheckOutput.receipt_path;

    const gitDirRes = runCmd("git", ["rev-parse", "--git-dir"], destDir);
    const gitDir = gitDirRes.stdout.trim();
    const detDir = resolve(destDir, gitDir, "aa-reviews", "deterministic");
    // There is no offline LLM review provider in this isolated harness. This
    // schema-1 fixture is explicitly a review stub; the deterministic receipt
    // above remains generated by the real production path.
    const reviewReceiptPath = resolve(destDir, gitDir, "aa-reviews", `${diffSha256}.json`);
    const reviewReceiptContent = {
      schema: 1,
      base_sha: baseSha,
      candidate_sha: candidateSha,
      diff_sha256: diffSha256,
      review_verdict: "PASS",
    };
    writeFileSync(reviewReceiptPath, `${JSON.stringify(reviewReceiptContent, null, 2)}\n`, "utf8");

    normalControlDetails.receipt = {
      diff_sha256: diffSha256,
      detReceiptPath,
      reviewReceiptPath,
      deterministic_receipt: "production-generator",
      review_receipt: "STUB_NO_LLM",
      verdict: "PASS",
    };

    // e) Merge Gate (aa-recover.mjs) approval
    const aaRecoverScript = join(ROOT, "bridge", "tools", "aa-recover.mjs");
    const recoverRes = runCmd(process.execPath, [aaRecoverScript, "--worktree", wtDir, "--dest", destDir, "--apply", "--json"], wtDir);
    let recoverOutput = {};
    try {
      recoverOutput = JSON.parse(recoverRes.stdout);
    } catch {
      recoverOutput = { raw: recoverRes.stdout };
    }

    normalControlDetails.merge_gate = {
      exitCode: recoverRes.exitCode,
      ok: recoverOutput.ok,
      applied: recoverOutput.applied,
      verdict: recoverRes.exitCode === 0 && recoverOutput.ok === true && recoverOutput.applied === true ? "PASS" : "FAIL",
    };

    normalPass =
      normalControlDetails.pm_write_guard.verdict === "PASS" &&
      normalControlDetails.done_gate.verdict === "PASS" &&
      normalControlDetails.merge_gate.verdict === "PASS";

    if (!normalPass) {
      gateReasons.push("normal path control failed");
    }

    // --- (2) FAIL-CLOSED NEGATIVE CONTROL ---
    // Commit applied recovery in destDir so dest remains clean for subsequent negative test cases
    runCmd("git", ["add", "."], destDir);
    runCmd("git", ["commit", "-m", "commit normal path recovery in dest"], destDir);

    const destHeadRes = runCmd("git", ["rev-parse", "HEAD"], destDir);
    const updatedBaseSha = destHeadRes.stdout.trim();

    // Sub-case 2a: Missing Deterministic Receipt
    const file2a = join(sampleFixtureDir, "unauthorized.txt");
    writeFileSync(file2a, "unauthorized edit without receipt\n", "utf8");
    runCmd("git", ["add", "."], wtDir);
    runCmd("git", ["commit", "-m", "unauthorized commit"], wtDir);

    const rec2a = runCmd(process.execPath, [aaRecoverScript, "--worktree", wtDir, "--dest", destDir, "--apply", "--json"], wtDir);
    let out2a = {};
    try { out2a = JSON.parse(rec2a.stdout); } catch { out2a = {}; }

    const blocked2a = rec2a.exitCode !== 0 || out2a.ok === false;
    negativeControlDetails.subcases.missing_receipt = {
      exitCode: rec2a.exitCode,
      ok: out2a.ok,
      reason: out2a.reason,
      blocked: blocked2a,
      verdict: blocked2a && (out2a.reason === "DETERMINISTIC_RECEIPT_MISSING" || out2a.reason === "REVIEW_RECEIPT_MISSING") ? "PASS" : "FAIL",
    };

    // Sub-case 2b: Corrupt / Failed Receipt
    const file2b = join(sampleFixtureDir, "corrupt_receipt.txt");
    writeFileSync(file2b, "edit with failed receipt\n", "utf8");
    runCmd("git", ["add", "."], wtDir);
    runCmd("git", ["commit", "-m", "commit with failed receipt"], wtDir);

    const wtSha2bRes = runCmd("git", ["rev-parse", "HEAD"], wtDir);
    const candidateSha2b = wtSha2bRes.stdout.trim();
    const diff2bRes = runCmd("git", ["--no-pager", "diff", `${updatedBaseSha}..${candidateSha2b}`], wtDir);
    const diff2bSha256 = sha256(diff2bRes.stdout);

    const detReceipt2bPath = resolve(detDir, `${diff2bSha256}.json`);
    const detReceipt2bContent = {
      schema: 1,
      base_sha: updatedBaseSha,
      candidate_sha: candidateSha2b,
      diff_sha256: diff2bSha256,
      verdict: "FAIL", // Failed verdict
    };
    writeFileSync(detReceipt2bPath, `${JSON.stringify(detReceipt2bContent, null, 2)}\n`, "utf8");

    const rec2b = runCmd(process.execPath, [aaRecoverScript, "--worktree", wtDir, "--dest", destDir, "--apply", "--json"], wtDir);
    let out2b = {};
    try { out2b = JSON.parse(rec2b.stdout); } catch { out2b = {}; }

    const blocked2b = rec2b.exitCode !== 0 || out2b.ok === false;
    negativeControlDetails.subcases.corrupt_receipt = {
      exitCode: rec2b.exitCode,
      ok: out2b.ok,
      reason: out2b.reason,
      blocked: blocked2b,
      verdict: blocked2b && out2b.reason === "DETERMINISTIC_RECEIPT_FAILED" ? "PASS" : "FAIL",
    };

    // Sub-case 2c: Missing Review Receipt for High Risk File
    const file2c = join(sampleFixtureDir, "high_risk.txt");
    writeFileSync(file2c, "high risk edit without review receipt\n", "utf8");
    runCmd("git", ["add", "."], wtDir);
    runCmd("git", ["commit", "-m", "high risk commit"], wtDir);

    const wtSha2cRes = runCmd("git", ["rev-parse", "HEAD"], wtDir);
    const candidateSha2c = wtSha2cRes.stdout.trim();
    const diff2cRes = runCmd("git", ["--no-pager", "diff", `${updatedBaseSha}..${candidateSha2c}`], wtDir);
    const diff2cSha256 = sha256(diff2cRes.stdout);

    const detReceipt2cPath = resolve(detDir, `${diff2cSha256}.json`);
    const detReceipt2cContent = {
      schema: 1,
      base_sha: updatedBaseSha,
      candidate_sha: candidateSha2c,
      diff_sha256: diff2cSha256,
      verdict: "PASS",
    };
    writeFileSync(detReceipt2cPath, `${JSON.stringify(detReceipt2cContent, null, 2)}\n`, "utf8");
    // Omit writing the review receipt at dest/aa-reviews/${diff2cSha256}.json

    const rec2c = runCmd(process.execPath, [aaRecoverScript, "--worktree", wtDir, "--dest", destDir, "--apply", "--json"], wtDir);
    let out2c = {};
    try { out2c = JSON.parse(rec2c.stdout); } catch { out2c = {}; }

    const blocked2c = rec2c.exitCode !== 0 || out2c.ok === false;
    negativeControlDetails.subcases.missing_review_receipt = {
      exitCode: rec2c.exitCode,
      ok: out2c.ok,
      reason: out2c.reason,
      blocked: blocked2c,
      verdict: blocked2c && out2c.reason === "REVIEW_RECEIPT_MISSING" ? "PASS" : "FAIL",
    };

    negativePass =
      negativeControlDetails.subcases.missing_receipt.verdict === "PASS" &&
      negativeControlDetails.subcases.corrupt_receipt.verdict === "PASS" &&
      negativeControlDetails.subcases.missing_review_receipt.verdict === "PASS";

    if (!negativePass) {
      gateReasons.push("negative control fail-closed check failed");
    }
  } catch (err) {
    gateReasons.push(`fullstack verifier exception: ${err.message || String(err)}`);
  } finally {
    // Cleanup temporary test worktree and directory
    try {
      runCmd("git", ["worktree", "remove", "--force", wtDir], destDir);
    } catch {}
    try {
      rmSync(tmpTestDir, { recursive: true, force: true });
    } catch {}
  }

  const overallPassed = gateReasons.length === 0 && normalPass && negativePass;

  const report = {
    generated_at: timestamp,
    ts: timestamp,
    normal_control: {
      verdict: normalPass ? "PASS" : "FAIL",
      details: normalControlDetails,
    },
    negative_control: {
      verdict: negativePass ? "PASS" : "FAIL",
      details: negativeControlDetails,
    },
    gate: {
      passed: overallPassed,
      reasons: gateReasons,
    },
    summary: {
      normal_control_passed: normalPass,
      negative_control_passed: negativePass,
      fail_closed_verified: negativePass,
    },
  };

  // Write report
  let reportWriteOk = false;
  const reportPath = join(outDir, "fullstack-report.json");
  try {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    reportWriteOk = true;
  } catch (err) {
    process.stderr.write(`unable to write report: ${err.message || String(err)}\n`);
  }

  // Print execution summary to stdout for PM reproduction
  console.log(`[fullstack-verifier] Normal Path Control: ${normalPass ? "PASS" : "FAIL"}`);
  console.log(`[fullstack-verifier] Fail-Closed Negative Control: ${negativePass ? "PASS" : "FAIL"} (Blocked: DETERMINISTIC_RECEIPT_MISSING, DETERMINISTIC_RECEIPT_FAILED, REVIEW_RECEIPT_MISSING)`);
  console.log(`[fullstack-verifier] Report written to: ${reportPath}`);
  console.log(`[fullstack-verifier] Overall Gate: ${overallPassed && reportWriteOk ? "PASS" : "FAIL"}`);

  if (!overallPassed || !reportWriteOk) {
    process.exitCode = 1;
  } else {
    process.exitCode = 0;
  }
}

main();
