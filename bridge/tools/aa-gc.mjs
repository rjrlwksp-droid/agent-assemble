#!/usr/bin/env node

// bridge/tools/aa-gc.mjs — Worktree and branch garbage collector (Incident N5)
// Zero-dependency Node.js CLI tool with fail-safe preservation guarantees.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_VERIFY_FILE_SIZE = 20 * 1024 * 1024; // 20MB guard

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
 * Parses git status --porcelain v1 output into relative file paths, excluding .aa-recovered.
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

    if (filePath === '.aa-recovered' || filePath.endsWith('/.aa-recovered')) {
      continue;
    }

    files.push(filePath);
  }
  return Array.from(new Set(files));
}

/**
 * Verifies uncommitted files in a worktree against the destination repository.
 * Byte-by-byte comparison with 20MB file size guard and fail-closed error handling.
 *
 * @param {string} wtPath - Absolute path to worktree
 * @param {string} destRepo - Absolute path to destination repository root
 * @param {string[]} uncommittedFiles - Relative file paths from git status
 * @returns {{ identical: boolean, mismatchCount: number, totalCount: number, oversizedFile: string|null, reason: string }}
 */
export function verifyWorktreeContent(wtPath, destRepo, uncommittedFiles) {
  if (!uncommittedFiles || uncommittedFiles.length === 0) {
    return {
      identical: true,
      mismatchCount: 0,
      totalCount: 0,
      oversizedFile: null,
      reason: 'No uncommitted files',
    };
  }

  let mismatchCount = 0;
  const totalCount = uncommittedFiles.length;

  for (const relFile of uncommittedFiles) {
    const srcPath = resolve(wtPath, relFile);
    const destPath = resolve(destRepo, relFile);

    // Fail-closed checks: file existence in both worktree and dest repo
    if (!existsSync(srcPath) || !existsSync(destPath)) {
      mismatchCount++;
      continue;
    }

    // Stat checks
    let srcStat, destStat;
    try {
      srcStat = statSync(srcPath);
      destStat = statSync(destPath);
    } catch {
      mismatchCount++;
      continue;
    }

    if (srcStat.isDirectory() || destStat.isDirectory()) {
      mismatchCount++;
      continue;
    }

    // 20MB file size guard: skip comparison and preserve worktree
    if (srcStat.size > MAX_VERIFY_FILE_SIZE || destStat.size > MAX_VERIFY_FILE_SIZE) {
      return {
        identical: false,
        mismatchCount,
        totalCount,
        oversizedFile: relFile,
        reason: `File exceeds 20MB verification limit: ${relFile}`,
      };
    }

    // Byte-by-byte content comparison
    try {
      const srcBuf = readFileSync(srcPath);
      const destBuf = readFileSync(destPath);
      if (!srcBuf.equals(destBuf)) {
        mismatchCount++;
      }
    } catch {
      mismatchCount++;
    }
  }

  if (mismatchCount > 0) {
    return {
      identical: false,
      mismatchCount,
      totalCount,
      oversizedFile: null,
      reason: `Content differs from dest (${mismatchCount} of ${totalCount} files)`,
    };
  }

  return {
    identical: true,
    mismatchCount: 0,
    totalCount,
    oversizedFile: null,
    reason: `Content verified identical in dest (${totalCount} files)`,
  };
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
 * Inspects a directory to compute file count, total byte size, and maximum modification time.
 */
export function inspectDirectory(dirPath) {
  let files = 0;
  let bytes = 0;
  let maxMtime = 0;
  let readError = false;

  function walk(p) {
    let entries;
    try {
      entries = readdirSync(p, { withFileTypes: true });
    } catch {
      readError = true;
      return;
    }
    for (const entry of entries) {
      const full = join(p, entry.name);
      try {
        const st = statSync(full);
        if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
        if (entry.isDirectory()) {
          walk(full);
        } else {
          files++;
          bytes += st.size;
        }
      } catch {
        readError = true;
      }
    }
  }

  try {
    const rootSt = statSync(dirPath);
    maxMtime = rootSt.mtimeMs;
    walk(dirPath);
  } catch {
    readError = true;
  }

  const mb = Math.round((bytes / (1024 * 1024)) * 100) / 100;
  return { files, bytes, mb, maxMtime, readError };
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
 * @param {boolean} [options.includeOrphans=false] - Whether to evaluate and sweep orphan directories
 * @param {boolean} [options.verifyDest=false] - Whether to byte-verify uncommitted files against destination repo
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
  const includeOrphans = Boolean(options.includeOrphans ?? options['include-orphans']);
  const verifyDest = Boolean(options.verifyDest ?? options['verify-dest']);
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
  const recovered_swept = [];
  const content_verified = [];
  const content_mismatch = [];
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

    // D. Git status inspection check (fail-safe)
    const statusRes = runGit(['-C', wtPath, 'status', '--porcelain', '-u'], repoRoot);
    if (!statusRes.ok) {
      keep.push({ path: wtPath, reason: 'Git status check failed (inconclusive)' });
      if (branchName) keptWorktreeBranches.add(branchName);
      continue;
    }

    // E. Unmerged commits ahead of base check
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

    // F. Parse uncommitted changed files
    const uncommittedFiles = parsePorcelainLines(statusRes.stdout);

    // G. Check .aa-recovered marker (Incident N5)
    let isRecovered = false;
    let recoveryReason = null;
    const markerPath = join(wtPath, '.aa-recovered');
    if (existsSync(markerPath)) {
      try {
        const markerRaw = readFileSync(markerPath, 'utf8');
        const marker = JSON.parse(markerRaw.trim());
        const recoveredAt = marker.recovered_at;
        const recoveredAtMs = new Date(recoveredAt).getTime();
        if (!isNaN(recoveredAtMs)) {
          let hasChangesAfter = false;
          for (const filePath of uncommittedFiles) {
            const fullFp = join(wtPath, filePath);
            try {
              if (existsSync(fullFp)) {
                const st = statSync(fullFp);
                if (st.mtimeMs > recoveredAtMs) {
                  hasChangesAfter = true;
                  break;
                }
              }
            } catch {
              hasChangesAfter = true;
              break;
            }
          }

          if (!hasChangesAfter) {
            const logRes = runGit(['-C', wtPath, 'log', '-1', '--format=%ct'], repoRoot);
            if (logRes.ok && logRes.stdout.trim()) {
              const sec = parseInt(logRes.stdout.trim(), 10);
              if (!isNaN(sec) && sec > 0) {
                if (sec * 1000 > recoveredAtMs) {
                  hasChangesAfter = true;
                }
              }
            }
          }

          if (!hasChangesAfter) {
            isRecovered = true;
            recoveryReason = `Recovered at ${recoveredAt}, no changes since`;
          }
        }
      } catch {
        // invalid marker -> fail safe
      }
    }

    // H. Uncommitted changes evaluation
    if (uncommittedFiles.length > 0 && !isRecovered) {
      if (verifyDest) {
        const destRepo = mainWorktreePath || repoRoot;
        const verifyRes = verifyWorktreeContent(wtPath, destRepo, uncommittedFiles);

        if (verifyRes.oversizedFile) {
          keep.push({
            path: wtPath,
            reason: verifyRes.reason,
          });
          if (branchName) keptWorktreeBranches.add(branchName);
          continue;
        }

        if (verifyRes.identical) {
          sweep.push(wtPath);
          content_verified.push({ path: wtPath, files: verifyRes.totalCount });
          continue;
        } else {
          keep.push({
            path: wtPath,
            reason: verifyRes.reason,
          });
          content_mismatch.push({
            path: wtPath,
            mismatched: verifyRes.mismatchCount,
            total: verifyRes.totalCount,
          });
          if (branchName) keptWorktreeBranches.add(branchName);
          continue;
        }
      } else {
        keep.push({ path: wtPath, reason: 'Uncommitted changes present' });
        if (branchName) keptWorktreeBranches.add(branchName);
        continue;
      }
    }

    // I. Recovered marker sweep
    if (isRecovered) {
      sweep.push(wtPath);
      recovered_swept.push({ path: wtPath, reason: recoveryReason });
      continue;
    }

    // J. Condition 4: Modified more recently than keepDays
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

  // 2. Orphan directories scan & evaluation
  const defaultWorktreeRoot = join(tmpdir(), 'aa-worktrees');
  const orphan_dirs = findOrphanDirs(defaultWorktreeRoot, registeredPaths);

  const orphans_swept = [];
  const orphans_kept = [];
  let orphanSweepBytes = 0;

  if (includeOrphans) {
    for (const orphanPath of orphan_dirs) {
      if (!existsSync(orphanPath)) {
        orphans_kept.push({ path: orphanPath, reason: 'Directory not found on disk' });
        continue;
      }

      const dirInfo = inspectDirectory(orphanPath);
      if (dirInfo.readError) {
        orphans_kept.push({ path: orphanPath, reason: 'Read error during directory inspection (inconclusive)' });
        continue;
      }

      // (a) Must be older than keepDays.
      // 단, 완전히 빈 디렉터리는 예외다. 최근수정 가드는 "아직 필요할지 모르는 내용물"을
      // 지키려는 것인데 빈 디렉터리에는 지킬 내용이 없다. sweep 직후 남는 껍데기가
      // mtime 이 신선하다는 이유로 영구 보존되는 것을 막는다.
      if (dirInfo.files > 0 && dirInfo.maxMtime >= keepThresholdMs) {
        orphans_kept.push({ path: orphanPath, reason: `Recently modified (< ${keepDays} days)` });
        continue;
      }

      // (b) & (c) .git check
      const dotGit = join(orphanPath, '.git');
      if (!existsSync(dotGit)) {
        // (c) .git does not exist -> git never managed or completely removed
        orphans_swept.push({ path: orphanPath, files: dirInfo.files, mb: dirInfo.mb });
        orphanSweepBytes += dirInfo.bytes;
      } else {
        try {
          const st = statSync(dotGit);
          if (st.isDirectory()) {
            orphans_kept.push({ path: orphanPath, reason: 'Contains standalone .git directory' });
            continue;
          }
          const content = readFileSync(dotGit, 'utf8').trim();
          if (!content.startsWith('gitdir:')) {
            orphans_kept.push({ path: orphanPath, reason: 'Unrecognized .git file format' });
            continue;
          }
          let gitdir = content.slice(7).trim();
          if (!isAbsolute(gitdir)) {
            gitdir = resolve(orphanPath, gitdir);
          } else {
            gitdir = resolve(gitdir);
          }
          if (existsSync(gitdir)) {
            orphans_kept.push({ path: orphanPath, reason: 'Git worktree admin directory still exists' });
            continue;
          }
          // (b) gitdir does not exist -> git abandoned worktree
          orphans_swept.push({ path: orphanPath, files: dirInfo.files, mb: dirInfo.mb });
          orphanSweepBytes += dirInfo.bytes;
        } catch (err) {
          orphans_kept.push({ path: orphanPath, reason: `Failed to inspect .git: ${err.message}` });
          continue;
        }
      }
    }
  }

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
  const freed_mb = Math.round(((sweepBytes + orphanSweepBytes) / (1024 * 1024)) * 100) / 100;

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

    // Step 4: orphan directories deletion
    if (includeOrphans) {
      for (const orphan of orphans_swept) {
        try {
          rmSync(orphan.path, { recursive: true, force: true });
          const parentDir = dirname(orphan.path);
          if (existsSync(parentDir)) {
            const remaining = readdirSync(parentDir);
            if (remaining.length === 0) {
              rmSync(parentDir, { recursive: true, force: true });
            }
          }
        } catch {
          // skip and continue
        }
      }
    }
  }

  const result = {
    total: registeredWorktrees.length,
    keep,
    sweep,
    recovered_swept,
    verify_dest: verifyDest,
    content_verified,
    content_mismatch,
    orphan_dirs,
    orphans_swept,
    orphans_kept,
    include_orphans: includeOrphans,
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
    includeOrphans: false,
    apply: false,
    verifyDest: false,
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
    } else if (arg === '--verify-dest') {
      args.verifyDest = true;
    } else if (arg.startsWith('--verify-dest=')) {
      args.verifyDest = arg.slice('--verify-dest='.length).toLowerCase() !== 'false';
    } else if (arg === '--include-orphans') {
      args.includeOrphans = true;
    } else if (arg.startsWith('--include-orphans=')) {
      args.includeOrphans = arg.slice('--include-orphans='.length).toLowerCase() !== 'false';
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
  const sweepDetails = [];
  if (result.recovered_swept.length > 0) sweepDetails.push(`${result.recovered_swept.length} recovered`);
  if (result.content_verified.length > 0) sweepDetails.push(`${result.content_verified.length} verified`);
  const sweepSuffix = sweepDetails.length > 0 ? ` (${sweepDetails.join(', ')})` : '';
  lines.push(`  - Sweep: ${result.sweep.length}${sweepSuffix}`);
  lines.push(`  - Prunable: ${result.prunable.length}`);
  if (result.verify_dest) {
    lines.push(`Verify dest: enabled (${result.content_verified.length} verified identical, ${result.content_mismatch.length} mismatched)`);
  }
  lines.push(`Orphans (include_orphans: ${result.include_orphans}):`);
  lines.push(`  - Total detected: ${result.orphan_dirs.length}`);
  if (result.include_orphans) {
    lines.push(`  - Sweep: ${result.orphans_swept.length}`);
    lines.push(`  - Keep: ${result.orphans_kept.length}`);
  } else {
    lines.push(`  - (pass --include-orphans to evaluate for sweep)`);
  }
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
      const rec = result.recovered_swept.find(r => r.path === p);
      const cv = result.content_verified.find(c => c.path === p);
      if (rec) {
        lines.push(`  [SWEEP (RECOVERED)] ${p} — ${rec.reason}`);
      } else if (cv) {
        lines.push(`  [SWEEP (VERIFIED)] ${p} — Content verified identical in dest (${cv.files} files)`);
      } else {
        lines.push(`  [SWEEP] ${p}`);
      }
    }
  }

  if (result.include_orphans && result.orphans_swept.length > 0) {
    lines.push(`\nOrphan Directories to Sweep (${result.orphans_swept.length}):`);
    for (const item of result.orphans_swept) {
      lines.push(`  [SWEEP ORPHAN] ${item.path} (${item.files} files, ${item.mb} MB)`);
    }
  }

  if (result.include_orphans && result.orphans_kept.length > 0) {
    lines.push(`\nOrphan Directories Kept (${result.orphans_kept.length}):`);
    for (const item of result.orphans_kept) {
      lines.push(`  [KEEP ORPHAN] ${item.path} — ${item.reason}`);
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
    console.log(`Usage: node bridge/tools/aa-gc.mjs [--repo <path>] [--keep-days N] [--include-orphans] [--verify-dest] [--apply] [--json]

Options:
  --repo <path>       Absolute path to AA repository root (default: auto-detected)
  --keep-days <N>     Preserve worktrees modified within N days (default: 3)
  --include-orphans   Evaluate and sweep orphan worktree directories (default: false)
  --verify-dest       Verify uncommitted files against destination repository before keeping
  --apply             Execute garbage collection (default: dry-run)
  --json              Output structured JSON
  -h, --help          Show help`);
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
