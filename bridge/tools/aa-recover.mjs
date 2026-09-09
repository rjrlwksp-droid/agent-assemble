#!/usr/bin/env node

// bridge/tools/aa-recover.mjs — Single recovery path with multi-point validation (G3)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyRisk } from '../policy/risk.mjs';

/**
 * Runs a git command safely with fail-closed error handling.
 * Quotepath is disabled to support non-ASCII (Korean) paths without octal escaping.
 */
export function runGit(args, cwd) {
  try {
    return {
      ok: true,
      stdout: execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }),
    };
  } catch (err) {
    return {
      ok: false,
      stderr: err.stderr ? err.stderr.toString() : err.message,
      stdout: err.stdout ? err.stdout.toString() : '',
    };
  }
}

/**
 * Parses git status --porcelain v1 output into a list of relative file paths.
 */
export function parsePorcelainLines(output) {
  if (!output || typeof output !== 'string') return [];
  const lines = output.split(/\r?\n/);
  const files = [];
  for (const line of lines) {
    if (!line || line.trim().length === 0) continue;
    let filePath = line.slice(3).trim();
    if (!filePath) continue;

    // Handle rename/copy format: "orig -> dest"
    if (filePath.includes(' -> ')) {
      const parts = filePath.split(' -> ');
      filePath = parts[parts.length - 1].trim();
    }

    // Strip surrounding quotes if present
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }

    // Normalize separators to forward slash
    filePath = filePath.replace(/\\/g, '/');
    if (filePath.startsWith('./')) {
      filePath = filePath.slice(2);
    }
    files.push(filePath);
  }
  return files;
}

/**
 * Parses git diff --name-only output into a list of relative file paths.
 */
export function parseDiffLines(output) {
  if (!output || typeof output !== 'string') return [];
  const lines = output.split(/\r?\n/);
  const files = [];
  for (const line of lines) {
    let filePath = line.trim();
    if (!filePath) continue;

    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }

    filePath = filePath.replace(/\\/g, '/');
    if (filePath.startsWith('./')) {
      filePath = filePath.slice(2);
    }
    files.push(filePath);
  }
  return files;
}

/**
 * Enumerates all worktree artifacts combining uncommitted changes and commit diffs.
 */
export function getWorktreeArtifacts(worktreePath, destPath) {
  const statusRes = runGit(['-C', worktreePath, 'status', '--porcelain', '-u'], worktreePath);
  if (!statusRes.ok) {
    return {
      ok: false,
      error: 'GIT_ERROR',
      detail: statusRes.stderr,
      base_sha: null,
      worktree_sha: null,
      merge_base: null,
      commit_detection: 'unavailable',
    };
  }
  const uncommitted = parsePorcelainLines(statusRes.stdout).filter(file => file !== '.aa-recovered');

  let committed = [];
  let base_sha = null;
  let worktree_sha = null;
  let merge_base = null;
  let commit_detection = 'unavailable';
  let worktree_committed = false;

  let destIsGit = false;
  if (destPath && existsSync(destPath)) {
    const destHeadRes = runGit(['-C', destPath, 'rev-parse', 'HEAD'], destPath);
    if (destHeadRes.ok) {
      base_sha = destHeadRes.stdout.trim();
      destIsGit = true;
    } else {
      const destGitDirRes = runGit(['-C', destPath, 'rev-parse', '--git-dir'], destPath);
      commit_detection = destGitDirRes.ok ? 'unavailable' : 'dest-not-git';
    }
  } else {
    commit_detection = 'dest-not-git';
  }

  const wtHeadRes = runGit(['-C', worktreePath, 'rev-parse', 'HEAD'], worktreePath);
  if (wtHeadRes.ok) {
    worktree_sha = wtHeadRes.stdout.trim();
  }

  if (destIsGit && wtHeadRes.ok) {
    if (base_sha === worktree_sha) {
      commit_detection = 'same-head';
    } else {
      const mergeBaseRes = runGit(['-C', worktreePath, 'merge-base', base_sha, 'HEAD'], worktreePath);
      if (mergeBaseRes.ok) {
        merge_base = mergeBaseRes.stdout.trim();
        const diffRes = runGit(['-C', worktreePath, 'diff', '--name-only', `${merge_base}..HEAD`], worktreePath);
        if (diffRes.ok) {
          committed = parseDiffLines(diffRes.stdout).filter(file => file !== '.aa-recovered');
          commit_detection = 'merge-base';
          // merge-base 경로를 탔다는 것과 코더가 실제로 커밋했다는 것은 다르다.
          // worktree HEAD 가 dest 보다 뒤처져 있어도(오래된 worktree) SHA 는 달라진다.
          worktree_committed = committed.length > 0;
        }
      }
    }
  }

  const allFiles = Array.from(new Set([...uncommitted, ...committed])).sort();

  return {
    ok: true,
    files: allFiles,
    uncommitted,
    committed,
    worktree_committed,
    base_sha,
    worktree_sha,
    merge_base,
    commit_detection,
  };
}

export function classifyRecoveryRisk(files) {
  return classifyRisk(files);
}

export function reviewGate(dest, worktree, files, metadata) {
  const risk = classifyRecoveryRisk(files);
  if (process.env.AA_REVIEW_GATE_OFF === '1') return { risk, status: 'BYPASSED', warning: null };
  if (!metadata.base_sha || !metadata.worktree_sha) {
    return { risk, status: 'BLOCKED', reason: 'REVIEW_RECEIPT_STALE', warning: null };
  }

  const diffRes = runGit(['-C', worktree, '--no-pager', 'diff', `${metadata.base_sha}..${metadata.worktree_sha}`], worktree);
  if (!diffRes.ok) return { risk, status: 'BLOCKED', reason: 'REVIEW_RECEIPT_STALE', warning: null };
  const diff_sha256 = createHash('sha256').update(diffRes.stdout).digest('hex');
  const gitDirRes = runGit(['-C', dest, 'rev-parse', '--git-dir'], dest);
  if (!gitDirRes.ok) return { risk, status: 'BLOCKED', reason: 'REVIEW_RECEIPT_MISSING', warning: null };
  const gitDir = gitDirRes.stdout.trim();

  const detPath = resolve(dest, gitDir, 'aa-reviews', 'deterministic', `${diff_sha256}.json`);
  if (!existsSync(detPath)) {
    return { risk, status: 'BLOCKED', reason: 'DETERMINISTIC_RECEIPT_MISSING', warning: null, diff_sha256 };
  }
  let det;
  try {
    det = JSON.parse(readFileSync(detPath, 'utf8'));
  } catch {
    return { risk, status: 'BLOCKED', reason: 'DETERMINISTIC_RECEIPT_STALE', warning: null, diff_sha256 };
  }
  if (det.schema !== 1
    || det.base_sha !== metadata.base_sha
    || det.candidate_sha !== metadata.worktree_sha
    || det.diff_sha256 !== diff_sha256) {
    return { risk, status: 'BLOCKED', reason: 'DETERMINISTIC_RECEIPT_STALE', warning: null, diff_sha256 };
  }
  if (det.verdict !== 'PASS') {
    return { risk, status: 'BLOCKED', reason: 'DETERMINISTIC_RECEIPT_FAILED', warning: null, diff_sha256 };
  }

  if (risk === 'LOW') return { risk, status: 'NOT_REQUIRED', warning: null, diff_sha256 };

  const receiptPath = resolve(dest, gitDir, 'aa-reviews', `${diff_sha256}.json`);
  if (!existsSync(receiptPath)) {
    const receiptDir = dirname(receiptPath);
    let stale = false;
    try {
      stale = readdirSync(receiptDir).filter(name => name.endsWith('.json')).some(name => {
        try {
          const prior = JSON.parse(readFileSync(resolve(receiptDir, name), 'utf8'));
          return prior.base_sha === metadata.base_sha;
        } catch {
          return false;
        }
      });
    } catch { /* No receipt directory is a genuine missing-receipt case. */ }
    return {
      risk,
      status: 'BLOCKED',
      reason: stale ? 'REVIEW_RECEIPT_STALE' : 'REVIEW_RECEIPT_MISSING',
      warning: null,
      diff_sha256,
    };
  }

  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  } catch {
    return { risk, status: 'BLOCKED', reason: 'REVIEW_RECEIPT_STALE', warning: null, diff_sha256, receipt_path: receiptPath };
  }
  if (receipt.schema !== 1 && receipt.schema !== 2 && receipt.schema !== 3
    || receipt.base_sha !== metadata.base_sha
    || receipt.candidate_sha !== metadata.worktree_sha
    || receipt.diff_sha256 !== diff_sha256) {
    return { risk, status: 'BLOCKED', reason: 'REVIEW_RECEIPT_STALE', warning: null, diff_sha256, receipt_path: receiptPath };
  }
  if (receipt.schema === 3) {
    const { deterministic_receipt_sha256, ...unsigned } = receipt;
    const expectedReceiptHash = createHash('sha256').update(JSON.stringify(unsigned)).digest('hex');
    const requiredPassesOk = receipt.required_pass_success === true
      && Array.isArray(receipt.passes) && receipt.passes.length > 0
      && receipt.passes.every(pass => pass && pass.execution_status === 'OK');
    if (receipt.execution_status !== 'OK'
      || !['PASS', 'WARNING', 'FAIL'].includes(receipt.review_verdict)
      || !requiredPassesOk
      || deterministic_receipt_sha256 !== expectedReceiptHash
      || receipt.deterministic_checks_receipt_sha256 !== createHash('sha256').update(readFileSync(detPath)).digest('hex')) {
      return { risk, status: 'BLOCKED', reason: 'REVIEW_RECEIPT_SCHEMA3_REJECTED', warning: null, diff_sha256, receipt_path: receiptPath };
    }
  }
  if (receipt.review_verdict === 'FAIL' || receipt.review_verdict === 'INDETERMINATE') {
    return { risk, status: 'BLOCKED', reason: 'REVIEW_VERDICT_REJECTED', warning: null, diff_sha256, receipt_path: receiptPath };
  }
  if (receipt.review_verdict === 'WARNING') {
    return { risk, status: 'WARNING', warning: 'REVIEW_WARNING', diff_sha256, receipt_path: receiptPath };
  }
  if (receipt.review_verdict === 'PASS') {
    return { risk, status: 'PASS', warning: null, diff_sha256, receipt_path: receiptPath };
  }
  return { risk, status: 'BLOCKED', reason: 'REVIEW_VERDICT_REJECTED', warning: null, diff_sha256, receipt_path: receiptPath };
}

export function evaluateApply(review_gate, opts = {}) {
  const status = review_gate && review_gate.status;
  if (status === 'BLOCKED') return { allow:false, reason: review_gate.reason || 'REVIEW_BLOCKED' };
  if (status === 'WARNING') {
    const reason = typeof opts.approvalReason === 'string' ? opts.approvalReason.trim() : '';
    if (opts.warningApproved && reason) return { allow:true, approvedWarning:true };
    return { allow:false, reason:'REVIEW_WARNING_UNAPPROVED' };
  }
  return { allow:true };
}

export function writeApprovalLedger(dest, review_gate, meta) {
  try {
    const gitDirRes = runGit(['-C', dest, 'rev-parse', '--git-dir'], dest);
    const gitDir = gitDirRes.ok ? gitDirRes.stdout.trim() : '.git';
    const filePath = resolve(dest, gitDir, 'aa-reviews', 'approvals', `${review_gate.diff_sha256}.json`);
    mkdirSync(dirname(filePath), { recursive: true });
    const content = {
      schema: 1,
      diff_sha256: review_gate.diff_sha256,
      base_sha: meta.base_sha,
      candidate_sha: meta.candidate_sha,
      files: meta.files,
      reason: meta.reason,
      approved: true,
      approved_at: new Date().toISOString(),
    };
    writeFileSync(filePath, `${JSON.stringify(content, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Recovers worktree artifacts to destination after performing 5 verification gates.
 *
 * @param {object} options
 * @param {string} options.worktree - Path to worktree
 * @param {string} options.dest - Path to destination directory / repo
 * @param {string|string[]} [options.scope] - Allowed scope relative path patterns (comma-separated or array)
 * @param {boolean} [options.apply=false] - Whether to copy files (default dry-run)
 * @returns {object} Recovery result including artifact, validation, and commit-detection fields
 */
export function recover(options = {}) {
  const worktree = options.worktree ? resolve(options.worktree) : null;
  const dest = options.dest ? resolve(options.dest) : null;
  const apply = Boolean(options.apply);
  const rawScope = options.scope;
  const unavailableCommitMetadata = {
    base_sha: null,
    worktree_sha: null,
    merge_base: null,
    commit_detection: 'unavailable',
  };

  if (!worktree || !dest) {
    return {
      ok: false,
      reason: 'MISSING_ARGS',
      files: [],
      out_of_scope: [],
      dest_dirty: [],
      applied: false,
      worktree_committed: false,
      ...unavailableCommitMetadata,
    };
  }

  if (!existsSync(worktree)) {
    return {
      ok: false,
      reason: 'WORKTREE_NOT_FOUND',
      files: [],
      out_of_scope: [],
      dest_dirty: [],
      applied: false,
      worktree_committed: false,
      ...unavailableCommitMetadata,
    };
  }

  // 1. Worktree artifacts enumeration
  const artifactsRes = getWorktreeArtifacts(worktree, dest);
  if (!artifactsRes.ok) {
    return {
      ok: false,
      reason: artifactsRes.error || 'GIT_ERROR',
      files: [],
      out_of_scope: [],
      dest_dirty: [],
      applied: false,
      worktree_committed: false,
      base_sha: artifactsRes.base_sha,
      worktree_sha: artifactsRes.worktree_sha,
      merge_base: artifactsRes.merge_base,
      commit_detection: artifactsRes.commit_detection,
    };
  }

  const allFiles = artifactsRes.files;
  const worktree_committed = artifactsRes.worktree_committed;
  const commitMetadata = {
    base_sha: artifactsRes.base_sha,
    worktree_sha: artifactsRes.worktree_sha,
    merge_base: artifactsRes.merge_base,
    commit_detection: artifactsRes.commit_detection,
  };

  // 2. Empty artifacts check (silent-bail signature)
  if (allFiles.length === 0) {
    return {
      ok: false,
      reason: 'EMPTY',
      files: [],
      out_of_scope: [],
      dest_dirty: [],
      applied: false,
      worktree_committed,
      ...commitMetadata,
    };
  }

  // 3. Scope validation
  let out_of_scope = [];
  if (rawScope) {
    const scopeItems = (Array.isArray(rawScope) ? rawScope : String(rawScope).split(','))
      .map(s => s.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter(Boolean);

    if (scopeItems.length > 0) {
      out_of_scope = allFiles.filter(file => {
        return !scopeItems.some(scopeItem => {
          return scopeItem === file || file.startsWith(scopeItem.endsWith('/') ? scopeItem : `${scopeItem}/`);
        });
      });

      if (out_of_scope.length > 0) {
        return {
          ok: false,
          reason: 'OUT_OF_SCOPE',
          files: allFiles,
          out_of_scope,
          dest_dirty: [],
          applied: false,
          worktree_committed,
          ...commitMetadata,
        };
      }
    }
  }

  // 4. Main repo intrusion detection (DEST_DIRTY / G2)
  let dest_dirty = [];
  if (existsSync(dest)) {
    const destStatusRes = runGit(['-C', dest, 'status', '--porcelain', '-u'], dest);
    if (destStatusRes.ok) {
      const destUncommitted = new Set(parsePorcelainLines(destStatusRes.stdout));
      dest_dirty = allFiles.filter(f => destUncommitted.has(f));
      if (dest_dirty.length > 0) {
        return {
          ok: false,
          reason: 'DEST_DIRTY',
          files: allFiles,
          out_of_scope: [],
          dest_dirty,
          applied: false,
          worktree_committed,
          ...commitMetadata,
        };
      }
    }
  }

  // 5. Content-addressed review receipt gate.  It deliberately runs only on
  // apply: dry-runs retain their previous diagnostic behavior.
  const review_gate = apply
    ? reviewGate(dest, worktree, allFiles, commitMetadata)
    : { risk: classifyRecoveryRisk(allFiles), status: 'NOT_APPLIED', warning: null };
  if (apply) {
    const evalRes = evaluateApply(review_gate, options);
    if (!evalRes.allow) {
      return {
        ok: false,
        reason: evalRes.reason,
        files: allFiles,
        out_of_scope: [],
        dest_dirty: [],
        applied: false,
        worktree_committed,
        review_gate,
        ...commitMetadata,
      };
    }
    if (evalRes.approvedWarning) {
      const reason = typeof options.approvalReason === 'string' ? options.approvalReason.trim() : '';
      const ledgerMeta = {
        base_sha: commitMetadata.base_sha,
        candidate_sha: commitMetadata.worktree_sha,
        files: allFiles,
        reason,
      };
      const ledgerOk = writeApprovalLedger(dest, review_gate, ledgerMeta);
      if (!ledgerOk) {
        return {
          ok: false,
          reason: 'APPROVAL_LEDGER_ERROR',
          files: allFiles,
          out_of_scope: [],
          dest_dirty: [],
          applied: false,
          worktree_committed,
          review_gate,
          ...commitMetadata,
        };
      }
    }
  }

  // 6. Copy artifacts only if all checks pass and --apply is present
  if (apply) {
    try {
      for (const file of allFiles) {
        const srcPath = resolve(worktree, file);
        const destPath = resolve(dest, file);
        if (existsSync(srcPath)) {
          mkdirSync(dirname(destPath), { recursive: true });
          copyFileSync(srcPath, destPath);
        } else if (existsSync(destPath)) {
          rmSync(destPath, { force: true });
        }
      }
    } catch (err) {
      return {
        ok: false,
        reason: 'APPLY_ERROR',
        files: allFiles,
        out_of_scope: [],
        dest_dirty: [],
        applied: false,
        worktree_committed,
        review_gate,
        ...commitMetadata,
      };
    }

    try {
      const markerPath = resolve(worktree, '.aa-recovered');
      const markerData = {
        recovered_at: new Date().toISOString(),
        dest: resolve(dest),
        files: allFiles,
      };
      writeFileSync(markerPath, `${JSON.stringify(markerData)}\n`, 'utf8');
    } catch (err) {
      console.error(`[aa-recover] Warning: Failed to write .aa-recovered marker: ${err.message}`);
    }
  }

  return {
    ok: true,
    reason: null,
    files: allFiles,
    out_of_scope: [],
    dest_dirty: [],
    applied: apply,
    worktree_committed,
    review_gate,
    ...commitMetadata,
  };
}

/**
 * Parses CLI arguments.
 */
export function parseArgs(argv) {
  const args = {
    worktree: null,
    dest: null,
    scope: null,
    apply: false,
    json: false,
    help: false,
    warningApproved: false,
    approvalReason: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--apply') {
      args.apply = true;
    } else if (arg === '--json') {
      args.json = true;
    } else if (arg === '--warning-approved') {
      args.warningApproved = true;
    } else if (arg.startsWith('--approval-reason=')) {
      args.approvalReason = arg.slice('--approval-reason='.length);
    } else if (arg === '--approval-reason') {
      args.approvalReason = argv[++i];
    } else if (arg.startsWith('--worktree=')) {
      args.worktree = arg.slice('--worktree='.length);
    } else if (arg === '--worktree' || arg === '-w') {
      args.worktree = argv[++i];
    } else if (arg.startsWith('--dest=')) {
      args.dest = arg.slice('--dest='.length);
    } else if (arg === '--dest' || arg === '-d') {
      args.dest = argv[++i];
    } else if (arg.startsWith('--scope=')) {
      args.scope = arg.slice('--scope='.length);
    } else if (arg === '--scope' || arg === '-s') {
      args.scope = argv[++i];
    }
  }

  return args;
}

/**
 * Formats result for human-readable output.
 */
export function formatHumanOutput(result, options) {
  const lines = [];
  if (result.ok) {
    lines.push(`[aa-recover] OK (${result.applied ? 'applied' : 'dry-run'})`);
    lines.push(`Worktree committed: ${result.worktree_committed}`);
    lines.push(`Commit detection: ${result.commit_detection}`);
    lines.push(`Base SHA: ${result.base_sha ?? 'null'}`);
    lines.push(`Worktree SHA: ${result.worktree_sha ?? 'null'}`);
    lines.push(`Merge base: ${result.merge_base ?? 'null'}`);
    lines.push(`Artifacts (${result.files.length}):`);
    for (const f of result.files) {
      lines.push(`  - ${f}`);
    }
    if (result.applied) {
      lines.push(`Applied: true (copied to ${options.dest})`);
    } else {
      lines.push(`Applied: false (dry-run mode, specify --apply to copy)`);
    }
  } else {
    lines.push(`[aa-recover] REJECTED: ${result.reason}`);
    lines.push(`Worktree committed: ${result.worktree_committed}`);
    lines.push(`Commit detection: ${result.commit_detection}`);
    lines.push(`Base SHA: ${result.base_sha ?? 'null'}`);
    lines.push(`Worktree SHA: ${result.worktree_sha ?? 'null'}`);
    lines.push(`Merge base: ${result.merge_base ?? 'null'}`);
    if (result.reason === 'EMPTY') {
      lines.push(`No committed or uncommitted artifacts found in worktree (silent-bail signature).`);
    } else if (result.reason === 'OUT_OF_SCOPE') {
      lines.push(`Artifacts contain files outside allowed scope (${result.out_of_scope.length}):`);
      for (const f of result.out_of_scope) {
        lines.push(`  - ${f}`);
      }
      lines.push(`Total artifacts (${result.files.length}):`);
      for (const f of result.files) {
        lines.push(`  - ${f}`);
      }
    } else if (result.reason === 'DEST_DIRTY') {
      lines.push(`Uncommitted changes already exist in dest for artifact files (potential G2 leak):`);
      for (const f of result.dest_dirty) {
        lines.push(`  - ${f}`);
      }
    } else if (result.reason === 'WORKTREE_NOT_FOUND') {
      lines.push(`Worktree directory not found: ${options.worktree}`);
    } else if (result.reason === 'MISSING_ARGS') {
      lines.push(`Usage: node bridge/tools/aa-recover.mjs --worktree <path> --dest <path> [--scope "a,b,c"] [--apply] [--json]`);
    } else if (result.reason === 'GIT_ERROR') {
      lines.push(`Git command failed in worktree or destination.`);
    }
  }
  return lines.join('\n');
}

/**
 * Main CLI execution entrypoint.
 */
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);

  if (args.help) {
    console.log(`Usage: node bridge/tools/aa-recover.mjs --worktree <path> --dest <path> [--scope "a,b,c"] [--apply] [--warning-approved] [--approval-reason <text>] [--json]

Options:
  --worktree <path>         Absolute path to the worktree directory
  --dest <path>             Absolute path to the destination directory
  --scope <list>            Allowed files/dirs relative paths (comma-separated)
  --apply                   Execute file copying (default: dry-run)
  --warning-approved        Approve recovery when review status is WARNING
  --approval-reason <text>  Reason text for approving WARNING review
  --json                    Output structured JSON
  -h, --help                Show help`);
    return;
  }

  const result = recover(args);

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatHumanOutput(result, args));
  }

  // Exit nonzero on any rejected result, independent of output format — a
  // structured caller reading --json must not treat {"ok":false} as success.
  if (!result.ok) {
    process.exitCode = 1;
  }
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isDirectRun) {
  await main();
}
