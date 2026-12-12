import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

function git(args, cwd) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function tryGit(args, cwd) {
  try {
    return { ok: true, out: git(args, cwd), code: 0 };
  } catch (err) {
    return {
      ok: false,
      out: `${err.stdout || ''}${err.stderr || ''}`.trim(),
      code: err.status ?? 1,
    };
  }
}

/**
 * Convert a Windows path (e.g. C:\Users\허동호\AA) to a WSL /mnt/<drive>/... path.
 */
export function toWslPath(winPath) {
  const str = String(winPath || '');
  const m = str.match(/^([A-Za-z]):[\\/](.*)$/);
  if (!m) return str.replace(/\\/g, '/');
  const drive = m[1].toLowerCase();
  const rest = m[2].replace(/\\/g, '/').replace(/\/+$/, '');
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

export function isGitRepo(cwd) {
  return tryGit(['rev-parse', '--is-inside-work-tree'], cwd).ok;
}

export function getRepoRoot(cwd) {
  return resolve(git(['rev-parse', '--show-toplevel'], cwd).trim());
}

/**
 * Discard partial worker edits inside an isolated worktree before a failover retry.
 */
export function resetWorktreeClean(workDir) {
  git(['reset', '--hard', 'HEAD'], workDir);
  git(['clean', '-fd'], workDir);
}

/**
 * Create an isolated git worktree under temp/aa-worktrees/<runId> on branch aa/<runId>.
 */
export function createWorktree(repoRoot, runId) {
  const baseDir = join(tmpdir(), 'aa-worktrees');
  mkdirSync(baseDir, { recursive: true });
  const worktreeDir = join(baseDir, runId);
  if (existsSync(worktreeDir)) {
    rmSync(worktreeDir, { recursive: true, force: true });
  }
  const branch = `aa/${runId}`;
  git(['worktree', 'add', '-b', branch, worktreeDir, 'HEAD'], repoRoot);
  return { worktreeDir, branch };
}

/**
 * Stage and commit any dirty changes inside a worker worktree.
 */
export function autoCommitWorktree(workDir, runId) {
  const porcelain = git(['status', '--porcelain'], workDir).trim();
  if (!porcelain) return { committed: false, sha: null };
  git(['add', '-A'], workDir);
  git(['commit', '-m', `aa(${runId}): worker changes`], workDir);
  const sha = git(['rev-parse', '--short', 'HEAD'], workDir).trim();
  return { committed: true, sha };
}

/**
 * Collect changed files, diff --stat, and deterministic git diff --check results.
 */
export function collectGitReport(workDir, baseRef = 'HEAD') {
  if (baseRef !== 'HEAD') {
    const filesRaw = git(['diff', '--name-only', `${baseRef}..HEAD`], workDir).trim();
    const files = filesRaw ? filesRaw.split(/\r?\n/).filter(Boolean) : [];
    const diffStat = git(['diff', '--stat', `${baseRef}..HEAD`], workDir).trim();
    const chk = tryGit(['diff', '--check', `${baseRef}..HEAD`], workDir);
    return {
      files,
      diffStat,
      diffCheckOk: chk.ok,
      diffCheckOut: chk.out,
    };
  }

  const statusOut = git(['status', '--porcelain'], workDir);
  const files = statusOut
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => line.slice(3).trim().replace(/^"|"$/g, ''));

  const unstagedStat = git(['diff', '--stat'], workDir).trim();
  const stagedStat = git(['diff', '--cached', '--stat'], workDir).trim();
  const diffStat = [unstagedStat, stagedStat].filter(Boolean).join('\n');

  const chkUnstaged = tryGit(['diff', '--check'], workDir);
  const chkStaged = tryGit(['diff', '--cached', '--check'], workDir);
  const diffCheckOk = chkUnstaged.ok && chkStaged.ok;
  const diffCheckOut = [chkUnstaged.out, chkStaged.out].filter(Boolean).join('\n');

  return { files, diffStat, diffCheckOk, diffCheckOut };
}

function listAaWorktrees(repoRoot) {
  const out = git(['worktree', 'list', '--porcelain'], repoRoot);
  const items = [];
  let current = {};
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current.path) items.push(current);
      current = {};
      continue;
    }
    if (line.startsWith('worktree ')) current.path = line.slice(9).trim();
    else if (line.startsWith('branch ')) current.branch = line.slice(7).trim();
  }
  if (current.path) items.push(current);
  return items.filter(it => it.branch && it.branch.startsWith('refs/heads/aa/'));
}

/**
 * Merge an aa/<runId> branch into repoRoot with --no-ff and clean up its worktree/branch.
 */
export function mergeWorktree(repoRoot, idOrBranch) {
  const branch = idOrBranch.startsWith('aa/') ? idOrBranch : `aa/${idOrBranch}`;
  const runId = branch.slice(3);

  const dirty = git(['status', '--porcelain'], repoRoot).trim();
  if (dirty) {
    throw new Error(`Target repo has uncommitted changes; commit or stash before merging ${branch}.`);
  }

  const aaList = listAaWorktrees(repoRoot);
  const matched = aaList.find(it => it.branch === `refs/heads/${branch}`);
  const wtPath = matched?.path || join(tmpdir(), 'aa-worktrees', runId);

  git(['merge', '--no-ff', branch, '-m', `merge: ${branch}`], repoRoot);

  let removedWorktree = false;
  if (existsSync(wtPath)) {
    const rmRes = tryGit(['worktree', 'remove', '--force', wtPath], repoRoot);
    if (!rmRes.ok) {
      rmSync(wtPath, { recursive: true, force: true });
      tryGit(['worktree', 'prune'], repoRoot);
    }
    removedWorktree = true;
  } else {
    tryGit(['worktree', 'prune'], repoRoot);
  }

  tryGit(['branch', '-d', branch], repoRoot);
  return { branch, merged: true, removedWorktree };
}

/**
 * Remove aa/* worktrees and already-merged aa/* branches.
 */
export function cleanWorktrees(repoRoot) {
  const aaList = listAaWorktrees(repoRoot);
  const removedWorktrees = [];
  for (const wt of aaList) {
    const res = tryGit(['worktree', 'remove', '--force', wt.path], repoRoot);
    if (!res.ok) {
      rmSync(wt.path, { recursive: true, force: true });
    }
    removedWorktrees.push(wt.path);
  }
  tryGit(['worktree', 'prune'], repoRoot);

  const branchOut = git(['branch', '--list', 'aa/*'], repoRoot);
  const deletedBranches = [];
  for (const raw of branchOut.split(/\r?\n/)) {
    const name = raw.replace(/^[*+\s]+/, '').trim();
    if (!name) continue;
    if (tryGit(['branch', '-d', name], repoRoot).ok) {
      deletedBranches.push(name);
    }
  }
  return { removedWorktrees, deletedBranches };
}
