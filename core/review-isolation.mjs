import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function git(repo, args, { timeout = 15_000, quietExit = false } = {}) {
  try {
    const { stdout } = await exec('git', ['--no-optional-locks', '-c', 'core.quotepath=false', '-C', repo, ...args], {
      timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
    });
    return stdout;
  } catch (error) {
    if (quietExit && error.code === 1 && !error.stderr) return '';
    throw error;
  }
}

const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path;

function excludedReviewPaths(worktree, excludePaths) {
  const root = resolve(worktree);
  const excluded = new Set();
  const lockDirectories = [];
  for (const path of excludePaths) {
    if (!path) continue;
    const rel = relative(root, resolve(root, path));
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) continue;
    const key = pathKey(rel.split(sep).join('/'));
    excluded.add(key);
    excluded.add(`${key}.lock`);
    lockDirectories.push(`${key}.lock/`);
  }
  return {
    size: excluded.size,
    matches(path) {
      const key = pathKey(path);
      return excluded.has(key) || lockDirectories.some(directory => key.startsWith(directory));
    },
  };
}

export async function gitMetaDigest(repo, scope = 'strict', { excludePaths = [] } = {}) {
  const excluded = excludedReviewPaths(repo, excludePaths);
  const symbolicHead = await git(repo, ['symbolic-ref', '--quiet', 'HEAD'], { quietExit: true });
  const parts = [
    await git(repo, ['rev-parse', 'HEAD']),
    symbolicHead,
    await git(repo, ['ls-files', '--stage', '-z']),
    await git(repo, ['config', '--local', '--list']),
  ];
  const statusArgs = ['status', '--porcelain=v1', '--untracked-files=all'];
  if (!excluded.size) {
    parts.push(await git(repo, statusArgs));
  } else {
    const records = (await git(repo, [...statusArgs, '-z'])).split('\0');
    const kept = [];
    for (let index = 0; index < records.length - 1; index++) {
      const record = records[index];
      const flags = record.slice(0, 2);
      if (flags === '??' && excluded.matches(record.slice(3))) continue;
      kept.push(record);
      if (/[RC]/.test(flags)) kept.push(records[++index]);
    }
    parts.push(kept.length ? `${kept.join('\0')}\0` : '');
  }
  if (scope === 'source') {
    const branch = symbolicHead.replace(/\r?\n$/, '');
    parts.push(branch && await git(repo, ['rev-parse', '--verify', '--quiet', branch], { quietExit: true }));
  } else {
    parts.push(await git(repo, ['for-each-ref', '--format=%(refname) %(objectname)']));
  }
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export async function snapshotReviewTree(worktree, { scope = 'strict', excludePaths = [] } = {}) {
  const excluded = excludedReviewPaths(worktree, excludePaths);
  const paths = stdout => stdout.split('\0').filter(Boolean);
  const groups = [
    ['tracked', ['ls-files', '-z']],
    ['untracked', ['ls-files', '-z', '-o', '--exclude-standard']],
  ];
  const hashes = {};
  const visible = new Set();
  for (const [name, args] of groups) {
    const digest = createHash('sha256');
    for (const path of paths(await git(worktree, args))) {
      if (name === 'untracked' && excluded.matches(path)) continue;
      visible.add(path);
      const contents = createHash('sha256').update(readFileSync(join(worktree, path))).digest();
      digest.update(path).update('\0').update(contents).update('\0');
    }
    hashes[name] = digest.digest('hex');
  }

  const ignored = paths(await git(worktree, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'])).sort();
  const digest = createHash('sha256');
  const pending = ignored.filter((path, index) => !path.endsWith('/') || !ignored[index + 1]?.startsWith(path)).reverse();
  while (pending.length) {
    const path = pending.pop();
    if (excluded.matches(path) || visible.has(path) || /(^|\/)node_modules\//.test(path)) continue;
    let metadata;
    try {
      if (path.endsWith('/')) {
        const directory = path.slice(0, -1);
        if (!lstatSync(join(worktree, directory)).isDirectory()) continue;
        const entries = readdirSync(join(worktree, directory), { withFileTypes: true });
        const children = entries.filter(entry => entry.name !== '.git')
          .map(entry => path + entry.name + (entry.isDirectory() ? '/' : '')).sort();
        for (const child of children.reverse()) pending.push(child);
        continue;
      }
      const { size, mtimeMs, mode } = lstatSync(join(worktree, path));
      metadata = `${size}:${mtimeMs}:${mode}`;
    } catch (error) {
      metadata = `unavailable:${error.code ?? 'unknown'}`;
    }
    digest.update(path).update('\0').update(metadata).update('\0');
  }
  return { ...hashes, ignored: digest.digest('hex'), gitmeta: await gitMetaDigest(worktree, scope, { excludePaths }) };
}

export function reviewSnapshotsMatch(before, after) {
  return ['tracked', 'untracked', 'ignored', 'gitmeta'].every(group => before[group] === after[group]);
}

export async function createReviewClone(target, candidateSha) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(candidateSha)) {
    throw new Error('Review clone requires a full candidate SHA.');
  }
  target = resolve(target);
  const commonPath = (await git(target, ['rev-parse', '--git-common-dir'])).replace(/\r?\n$/, '');
  const commonDir = resolve(target, commonPath);
  const cloneSource = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
  const root = mkdtempSync(resolve(tmpdir(), 'aa-review-'));
  const clone = join(root, 'candidate');
  try {
    let clone_mode = 'shared';
    try {
      await git(target, ['clone', '--shared', '--no-checkout', '--', cloneSource, clone], { timeout: 60_000 });
    } catch {
      rmSync(clone, { recursive: true, force: true });
      clone_mode = 'no-local';
      await git(target, ['clone', '--no-local', '--no-checkout', '--', target, clone], { timeout: 60_000 });
    }

    await git(clone, ['checkout', '--detach', candidateSha]);
    if ((await git(clone, ['rev-parse', 'HEAD'])).trim() !== candidateSha) {
      throw new Error(`Review clone HEAD does not match candidate_sha ${candidateSha}.`);
    }
    await git(clone, ['remote', 'remove', 'origin']);
    if ((await git(clone, ['remote'])).trim()) {
      throw new Error('Review clone origin not neutralized.');
    }
    return { root, clone, clone_mode };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
