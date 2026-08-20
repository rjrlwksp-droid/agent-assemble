#!/usr/bin/env node

// bridge/tools/aa-gc.mjs — Worktree and branch garbage collector (Incident N5)
// Zero-dependency Node.js CLI tool with fail-safe preservation guarantees.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Runs a git command safely with core.quotepath=false and fail-closed error handling.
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
 * Normalizes file paths for cross-platform and case-insensitive comparison on Windows.
 */
export function normalizePath(p) {
  if (!p) return '';
  return resolve(p).replace(/\\/g, '/').toLowerCase();
}

/**
 * Parses git worktree list --porcelain output into structured objects.
 */
export function parseWorktreeListPorcelain(output) {
  if (!output || typeof output !== 'string') return [];
  const entries = [];
  const blocks = output.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const lines = block.split(/\r?\n/);
    const entry = {
      worktree: null,
      head: null,
      branch: null,
      bare: false,
      locked: false,
      prunable: false,
    };
    for (const line of lines) {
      if (line.startsWith('worktree ')) entry.worktree = line.slice(9).trim();
      else if (line.startsWith('HEAD ')) entry.head = line.slice(5).trim();
      else if (line.startsWith('branch ')) entry.branch = line.slice(7).trim();
      else if (line === 'bare') entry.bare = true;
      else if (line.startsWith('locked')) entry.locked = line.slice(6).trim() || true;
      else if (line.startsWith('prunable')) entry.prunable = line.slice(8).trim() || true;
    }
    if (entry.worktree) {
      entries.push(entry);
    }
  }
  return entries;
}

/**
 * Recursively computes the total size of a directory in bytes.
 */
export function getDirectorySize(dirPath) {
  let total = 0;
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      try {
        if (entry.isDirectory()) {
          total += getDirectorySize(fullPath);
        } else if (entry.isFile()) {
          total += statSync(fullPath).size;
        }
      } catch {
        // best-effort file stat
      }
    }
  } catch {
    // best-effort dir read
  }
  return total;
}

/**
 * Finds the base branch for the repository (main, master, or HEAD).
 */
export function getBaseBranch(repoRoot) {
  const mainCheck = runGit(['rev-parse', '--verify', 'main'], repoRoot);
  if (mainCheck.ok) return 'main';
  const masterCheck = runGit(['rev-parse', '--verify', 'master'], repoRoot);
  if (masterCheck.ok) return 'master';
  return 'HEAD';
}

/**
 * Scans the worktree root directory (%TEMP%/aa-worktrees) for orphan directories.
 */
export function findOrphanDirs(worktreeRootDir, registeredWorktreePaths) {
  const orphanDirs = [];
  if (!existsSync(worktreeRootDir)) return orphanDirs;

  const registeredSet = new Set(registeredWorktreePaths.map(normalizePath));

  try {
    const taskEntries = readdirSync(worktreeRootDir, { withFileTypes: true });
    for (const taskEntry of taskEntries) {
      if (!taskEntry.isDirectory()) continue;
      const taskPath = join(worktreeRootDir, taskEntry.name);

      let subdirs = [];
      try {
        subdirs = readdirSync(taskPath, { withFileTypes: true }).filter(d => d.isDirectory());
      } catch {
        // cannot read task dir
      }

      if (subdirs.length === 0) {
        // Empty task directory or has no subdirectories
        if (!registeredSet.has(normalizePath(taskPath))) {
          orphanDirs.push(resolve(taskPath));
        }
      } else {
        for (const sub of subdirs) {
          const subPath = join(taskPath, sub.name);
          if (!registeredSet.has(normalizePath(subPath))) {
            orphanDirs.push(resolve(subPath));
          }
        }
      }
    }
  } catch {
    // best-effort directory scan
  }

  return orphanDirs;
}

/**
 * Evaluates worktrees and branches for garbage collection.
 *
 * @param {object} options
 * @param {string} [options.repo] - Path to AA repository root
 * @param {number} [options.keepDays=3] - Days to preserve
 * @param {boolean} [options.apply=false] - Whether to execute cleanup
 * @returns {object} GC result object
 */
export function gc(options = {}) {
  const defaultRepo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const repoRoot = options.repo ? resolve(options.repo) : defaultRepo;
  const keepDaysRaw = options.keepDays ?? options['keep-days'];
  const keepDays = typeof keepDaysRaw === 'number'
    ? keepDaysRaw
    : (keepDaysRaw !== undefined && keepDaysRaw !== null && !isNaN(Number(keepDaysRaw)) ? Number(keepDaysRaw) : 3);
  const apply = Boolean(options.apply);

  if (!existsSync(repoRoot)) {
    throw new Error(`Repository root not found: ${repoRoot}`);
  }

  const baseBranch = getBaseBranch(repoRoot);
  const currentCwd = process.cwd();

  // 1. Enumerate registered worktrees
  const wtListRes = runGit(['worktree', 'list', '--porcelain'], repoRoot);
  if (!wtListRes.ok) {
    throw new Error(`Failed to list worktrees: ${wtListRes.stderr}`);
  }

  const registeredWorktrees = parseWorktreeListPorcelain(wtListRes.stdout);
  const mainWorktreePath = registeredWorktrees[0]?.worktree ? resolve(registeredWorktrees[0].worktree) : repoRoot;

  const keep = [];
  const sweep = [];
  const prunable = [];

  const registeredPaths = [];
  const keptWorktreeBranches = new Set();

  const now = Date.now();
  const keepThresholdMs = now - (keepDays * 24 * 60 * 60 * 1000);

  for (const entry of registeredWorktrees) {
    const rawPath = entry.worktree;
    const wtPath = resolve(rawPath);
    registeredPaths.push(wtPath);

    const normWt = normalizePath(wtPath);
    const normMain = normalizePath(mainWorktreePath);
    const normCwd = normalizePath(currentCwd);

    const branchName = entry.branch ? entry.branch.replace(/^refs\/heads\//, '') : null;

    // A. Main repo worktree check
    if (normWt === normMain) {
      keep.push({ path: wtPath, reason: 'Main repository worktree' });
      if (branchName) keptWorktreeBranches.add(branchName);
      continue;
    }

    // B. Current active working directory worktree check
    if (normWt === normCwd) {
      keep.push({ path: wtPath, reason: 'Current working directory worktree' });
      if (branchName) keptWorktreeBranches.add(branchName);
      continue;
    }

    // C. Prunable check (directory does not exist on disk)
    if (!existsSync(wtPath) || entry.prunable) {
      prunable.push(wtPath);
      continue;
    }

    // Condition 3: Directory exists but git cannot inspect it (fail-safe)
    const statusRes = runGit(['-C', wtPath, 'status', '--porcelain', '-u'], repoRoot);
    if (!statusRes.ok) {
      keep.push({ path: wtPath, reason: 'Git status check failed (inconclusive)' });
      if (branchName) keptWorktreeBranches.add(branchName);
      continue;
    }

    // Condition 1: Uncommitted changes in worktree
    if (statusRes.stdout.trim().length > 0) {
      keep.push({ path: wtPath, reason: 'Uncommitted changes present' });
      if (branchName) keptWorktreeBranches.add(branchName);
      continue;
    }

    // Condition 2: Unmerged commits ahead of base
    const targetRef = branchName || entry.head;
    let hasUnmergedCommits = false;
    let aheadCount = 0;
    if (targetRef) {
      const revRes = runGit(['rev-list', '--count', `${baseBranch}..${targetRef}`], repoRoot);
      if (revRes.ok) {
        aheadCount = parseInt(revRes.stdout.trim(), 10) || 0;
        if (aheadCount > 0) {
          // Check if commit is merged into any other branch in the repo
          const containsRes = runGit(['branch', '--contains', targetRef], repoRoot);
          const containing = containsRes.ok
            ? containsRes.stdout.split(/\r?\n/).map(s => s.trim().replace(/^[*+]\s*/, '')).filter(Boolean)
            : [];
          const otherBranches = containing.filter(b => b !== branchName && b !== targetRef);
          if (otherBranches.length === 0) {
            hasUnmergedCommits = true;
          }
        }
      }
    }

    if (hasUnmergedCommits) {
      keep.push({
        path: wtPath,
        reason: `Unmerged commits ahead of ${baseBranch} (${aheadCount} commit${aheadCount > 1 ? 's' : ''})`,
      });
      if (branchName) keptWorktreeBranches.add(branchName);
      continue;
    }

    // Condition 4: Modified more recently than keepDays
    let dirMtime = 0;
    try {
      dirMtime = statSync(wtPath).mtimeMs;
    } catch {
      // ignore
    }

    let commitMtime = 0;
    const logRes = runGit(['-C', wtPath, 'log', '-1', '--format=%ct'], repoRoot);
    if (logRes.ok && logRes.stdout.trim()) {
      const sec = parseInt(logRes.stdout.trim(), 10);
      if (!isNaN(sec) && sec > 0) {
        commitMtime = sec * 1000;
      }
    }

    const lastModified = Math.max(dirMtime, commitMtime);
    if (lastModified >= keepThresholdMs) {
      keep.push({ path: wtPath, reason: `Recently modified (< ${keepDays} days)` });
      if (branchName) keptWorktreeBranches.add(branchName);
      continue;
    }

    // If none of the keep conditions match -> safe to sweep
    sweep.push(wtPath);
  }

  // 2. Orphan directories scan in %TEMP%/aa-worktrees
  const defaultWorktreeRoot = join(tmpdir(), 'aa-worktrees');
  const orphan_dirs = findOrphanDirs(defaultWorktreeRoot, registeredPaths);

  // 3. Branch evaluation: local aa/ branches
  const branches_to_delete = [];
  const branches_kept = [];

  const branchListRes = runGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads/aa/'], repoRoot);
  const aaBranches = branchListRes.ok
    ? branchListRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    : [];

  for (const branch of aaBranches) {
    // If the branch belongs to a worktree that is kept:
    if (keptWorktreeBranches.has(branch)) {
      branches_kept.push({
        name: branch,
        reason: 'Associated worktree is kept',
      });
      continue;
    }

    // Check if the branch has unmerged commits ahead of baseBranch
    const revRes = runGit(['rev-list', '--count', `${baseBranch}..${branch}`], repoRoot);
    if (!revRes.ok) {
      branches_kept.push({
        name: branch,
        reason: 'Git inspection failed (inconclusive)',
      });
      continue;
    }

    const ahead = parseInt(revRes.stdout.trim(), 10) || 0;
    if (ahead === 0) {
      // 0 commits ahead -> safe to delete
      branches_to_delete.push(branch);
    } else {
      // Check if merged into any other branch in repo
      const containsRes = runGit(['branch', '--contains', branch], repoRoot);
      const containing = containsRes.ok
        ? containsRes.stdout.split(/\r?\n/).map(s => s.trim().replace(/^[*+]\s*/, '')).filter(Boolean)
        : [];
      const otherBranches = containing.filter(b => b !== branch);
      if (otherBranches.length > 0) {
        branches_to_delete.push(branch);
      } else {
        branches_kept.push({
          name: branch,
          reason: `Unmerged commits ahead of ${baseBranch} (${ahead} commit${ahead > 1 ? 's' : ''})`,
        });
      }
    }
  }

  // 4. Disk space computation
  let sweepBytes = 0;
  for (const p of sweep) {
    sweepBytes += getDirectorySize(p);
  }
  const freed_mb = Math.round((sweepBytes / (1024 * 1024)) * 100) / 100;

  // 5. Execution (--apply)
  if (apply) {
    // Step 1: git worktree remove --force
    for (const p of sweep) {
      try {
        runGit(['worktree', 'remove', '--force', p], repoRoot);
      } catch {
        // skip and continue
      }
    }

    // Step 2: git worktree prune
    try {
      runGit(['worktree', 'prune'], repoRoot);
    } catch {
      // skip and continue
    }

    // Step 3: git branch -D
    for (const b of branches_to_delete) {
      try {
        runGit(['branch', '-D', b], repoRoot);
      } catch {
        // skip and continue
      }
    }
  }

  const result = {
    total: registeredWorktrees.length,
    keep,
    sweep,
    orphan_dirs,
    prunable,
    branches_to_delete,
    branches_kept,
    freed_mb,
    applied: apply,
  };

  return result;
}

/**
 * Parses CLI arguments.
 */
export function parseArgs(argv) {
  const args = {
    repo: null,
    keepDays: 3,
    apply: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--apply') {
      args.apply = true;
    } else if (arg === '--json') {
      args.json = true;
    } else if (arg.startsWith('--repo=')) {
      args.repo = arg.slice('--repo='.length);
    } else if (arg === '--repo') {
      args.repo = argv[++i];
    } else if (arg.startsWith('--keep-days=')) {
      args.keepDays = parseInt(arg.slice('--keep-days='.length), 10);
    } else if (arg === '--keep-days') {
      args.keepDays = parseInt(argv[++i], 10);
    }
  }

  return args;
}

/**
 * Formats result for human-readable output.
 */
export function formatHumanOutput(result, options) {
  const lines = [];
  lines.push(`=== AA Garbage Collector (aa-gc) ===`);
  lines.push(`Mode: ${result.applied ? 'APPLY (executed)' : 'DRY-RUN (specify --apply to execute)'}`);
  lines.push(`Total worktrees evaluated: ${result.total}`);
  lines.push(`  - Keep: ${result.keep.length}`);
  lines.push(`  - Sweep: ${result.sweep.length}`);
  lines.push(`  - Prunable: ${result.prunable.length}`);
  lines.push(`  - Orphan directories: ${result.orphan_dirs.length}`);
  lines.push(`Branches:`);
  lines.push(`  - To delete: ${result.branches_to_delete.length}`);
  lines.push(`  - Kept: ${result.branches_kept.length}`);
  lines.push(`Disk space (${result.applied ? 'freed' : 'to free'}): ${result.freed_mb} MB`);

  if (result.keep.length > 0) {
    lines.push(`\nWorktrees Kept (${result.keep.length}):`);
    for (const item of result.keep) {
      lines.push(`  [KEEP] ${item.path} — ${item.reason}`);
    }
  }

  if (result.sweep.length > 0) {
    lines.push(`\nWorktrees to Sweep (${result.sweep.length}):`);
    for (const p of result.sweep) {
      lines.push(`  [SWEEP] ${p}`);
    }
  }

  if (result.branches_kept.length > 0) {
    lines.push(`\nBranches Kept (${result.branches_kept.length}):`);
    for (const item of result.branches_kept) {
      lines.push(`  [KEEP BRANCH] ${item.name} — ${item.reason}`);
    }
  }

  if (result.branches_to_delete.length > 0) {
    lines.push(`\nBranches to Delete (${result.branches_to_delete.length}):`);
    for (const b of result.branches_to_delete) {
      lines.push(`  [DELETE BRANCH] ${b}`);
    }
  }

  return lines.join('\n');
}

/**
 * Main entrypoint for CLI execution.
 */
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);

  if (args.help) {
    console.log(`Usage: node bridge/tools/aa-gc.mjs [--repo <path>] [--keep-days N] [--apply] [--json]

Options:
  --repo <path>     Absolute path to AA repository root (default: auto-detected)
  --keep-days <N>   Preserve worktrees modified within N days (default: 3)
  --apply           Execute garbage collection (default: dry-run)
  --json            Output structured JSON
  -h, --help        Show help`);
    return;
  }

  const result = gc(args);

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatHumanOutput(result, args));
  }
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isDirectRun) {
  await main();
}
