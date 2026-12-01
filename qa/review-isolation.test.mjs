import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { createReviewClone, gitMetaDigest, reviewSnapshotsMatch, snapshotReviewTree } from '../core/review-isolation.mjs';

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function write(repo, path, contents) {
  const file = join(repo, path);
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function fixture(context) {
  const root = fs.mkdtempSync(resolve(tmpdir(), 'aa-review-test-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'main repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '--initial-branch=main');
  git(repo, 'config', 'user.name', 'Review Fixture');
  git(repo, 'config', 'user.email', 'review@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  write(repo, 'tracked.txt', 'original');
  write(repo, '.gitignore', 'node_modules/\ndist/\n.venv/\nbuild/\n');
  git(repo, 'add', '--', 'tracked.txt', '.gitignore');
  git(repo, 'commit', '-m', 'Base');
  return { root, repo, base: git(repo, 'rev-parse', 'HEAD') };
}

for (const linked of [false, true]) {
  test(`creates a shared isolated clone from a ${linked ? 'linked worktree' : 'normal repository'}`, async context => {
    const { root, repo, base } = fixture(context);
    const target = linked ? join(root, 'linked worktree') : repo;
    if (linked) git(repo, 'worktree', 'add', '--detach', target, base);
    write(target, 'tracked.txt', 'candidate');
    git(target, 'commit', '-am', 'Candidate');
    const candidate = git(target, 'rev-parse', 'HEAD');
    git(target, 'checkout', '--detach', base);
    assert.notEqual(candidate, base);
    if (linked) assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
    const before = await snapshotReviewTree(target);

    const review = await createReviewClone(target, candidate);
    context.after(() => fs.rmSync(review.root, { recursive: true, force: true }));
    assert.equal(review.clone_mode, 'shared');
    const objects = join(review.clone, '.git', 'objects');
    const alternates = fs.readFileSync(join(objects, 'info', 'alternates'), 'utf8').trim();
    assert.equal(fs.realpathSync(alternates), fs.realpathSync(join(repo, '.git', 'objects')));
    assert.deepEqual(fs.readdirSync(join(objects, 'pack')), []);
    assert.equal(git(review.clone, 'rev-parse', 'HEAD'), candidate);
    assert.equal(spawnSync('git', ['-C', review.clone, 'symbolic-ref', '--quiet', 'HEAD'], { timeout: 15_000 }).status, 1);
    assert.equal(git(review.clone, 'remote'), '');
    assert.equal(fs.readFileSync(join(review.clone, 'tracked.txt'), 'utf8'), 'candidate');

    write(review.clone, 'tracked.txt', 'review-only edit');
    git(review.clone, 'add', '--', 'tracked.txt');
    git(review.clone, 'branch', 'review-only');
    git(review.clone, 'config', '--local', 'aa.review', 'changed');
    assert.ok(reviewSnapshotsMatch(before, await snapshotReviewTree(target)));
    assert.equal(fs.readFileSync(join(target, 'tracked.txt'), 'utf8'), 'original');
  });
}

test('snapshots detect tracked content, untracked content, Git refs, index, and local config', async context => {
  const { repo, base } = fixture(context);
  const initial = await snapshotReviewTree(repo);
  assert.deepEqual(Object.keys(initial), ['tracked', 'untracked', 'ignored', 'gitmeta']);
  assert.match(initial.gitmeta, /^[a-f0-9]{64}$/);
  assert.ok(reviewSnapshotsMatch(initial, await snapshotReviewTree(repo)));

  write(repo, 'tracked.txt', 'modified');
  const unstaged = await snapshotReviewTree(repo);
  assert.notEqual(unstaged.tracked, initial.tracked);
  git(repo, 'add', '--', 'tracked.txt');
  const staged = await snapshotReviewTree(repo);
  assert.equal(staged.tracked, unstaged.tracked);
  assert.notEqual(staged.gitmeta, unstaged.gitmeta);

  write(repo, 'untracked.txt', 'first');
  const first = await snapshotReviewTree(repo);
  assert.notEqual(first.untracked, staged.untracked);
  write(repo, 'untracked.txt', 'other');
  const other = await snapshotReviewTree(repo);
  assert.equal(other.gitmeta, first.gitmeta);
  assert.notEqual(other.untracked, first.untracked);
  assert.ok(!reviewSnapshotsMatch(first, other));

  const source = await snapshotReviewTree(repo, { scope: 'source' });
  git(repo, 'branch', 'unrelated', base);
  assert.notEqual(await gitMetaDigest(repo), other.gitmeta);
  assert.ok(reviewSnapshotsMatch(source, await snapshotReviewTree(repo, { scope: 'source' })));

  git(repo, 'config', '--local', 'aa.review', 'changed');
  const configured = await snapshotReviewTree(repo, { scope: 'source' });
  assert.notEqual(configured.gitmeta, source.gitmeta);
  git(repo, 'commit', '-m', 'Advance current branch');
  assert.notEqual(await gitMetaDigest(repo, 'source'), configured.gitmeta);
});

test('review exclusions ignore state and lock files without hiding unrelated or tracked changes', async context => {
  const { repo } = fixture(context);
  for (const stateFile of ['state.json', 'dist/state.json']) {
    const options = { excludePaths: [stateFile] };
    const before = await snapshotReviewTree(repo, options);
    write(repo, stateFile, 'state');
    write(repo, `${stateFile}.lock`, '123');
    assert.deepEqual(await snapshotReviewTree(repo, options), before);
    fs.unlinkSync(join(repo, `${stateFile}.lock`));
    write(repo, `${stateFile}.lock/pid`, '123');
    assert.deepEqual(await snapshotReviewTree(repo, options), before);
  }

  const options = { excludePaths: ['state.json'] };
  const before = await snapshotReviewTree(repo, options);
  write(repo, 'state.json.lock-other/pid', '456');
  const untracked = await snapshotReviewTree(repo, options);
  assert.notEqual(untracked.untracked, before.untracked);
  assert.notEqual(untracked.gitmeta, before.gitmeta);

  git(repo, 'add', 'state.json.lock/pid');
  git(repo, 'commit', '-m', 'Track lock file');
  const tracked = await snapshotReviewTree(repo, options);
  write(repo, 'state.json.lock/pid', '789');
  const modified = await snapshotReviewTree(repo, options);
  assert.notEqual(modified.tracked, tracked.tracked);
  assert.notEqual(modified.gitmeta, tracked.gitmeta);
});

test('ignored files use metadata only and node_modules paths are not inspected', async context => {
  const { repo } = fixture(context);
  const skipped = ['node_modules/pkg/file.js', 'packages/app/node_modules/pkg/file.js', 'dist/node_modules/pkg/file.js'];
  const ignored = ['dist/data', '.venv/data', 'build/data'];
  for (const path of [...skipped, ...ignored]) write(repo, path, 'initial');

  const read = fs.readFileSync;
  const stat = fs.lstatSync;
  const reads = [];
  const stats = [];
  const directories = [];
  const spy = (original, calls) => (path, ...args) => {
    if (typeof path === 'string' && path.startsWith(`${repo}${sep}`)) calls.push(path);
    return original(path, ...args);
  };
  const readMock = context.mock.method(fs, 'readFileSync', spy(read, reads));
  const statMock = context.mock.method(fs, 'lstatSync', spy(stat, stats));
  const directoryMock = context.mock.method(fs, 'readdirSync', spy(fs.readdirSync, directories));
  syncBuiltinESMExports();
  try {
    const before = await snapshotReviewTree(repo);
    for (const path of skipped) write(repo, path, 'different size');
    assert.ok(reviewSnapshotsMatch(before, await snapshotReviewTree(repo)));
    write(repo, 'dist/data', 'different size');
    const after = await snapshotReviewTree(repo);
    assert.notEqual(after.ignored, before.ignored);
    assert.ok(!reviewSnapshotsMatch(before, after));
    for (const path of [...ignored, ...skipped]) assert.ok(!reads.includes(join(repo, path)), path);
    assert.deepEqual([...new Set(stats)].sort(), [...ignored, 'dist', '.venv', 'build'].map(path => join(repo, path)).sort());
    assert.ok(directories.length > 0);
    assert.ok(!directories.some(path => path.split(sep).includes('node_modules')));
  } finally {
    readMock.mock.restore();
    statMock.mock.restore();
    directoryMock.mock.restore();
    syncBuiltinESMExports();
  }
});
