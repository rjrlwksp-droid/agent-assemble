import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { autoCommitIfNeeded } from '../aa-impl.mjs';

function runGit(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function createDisposableRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-autocommit-test-'));
  runGit(dir, ['init']);
  runGit(dir, ['config', 'user.name', 'Test Runner']);
  runGit(dir, ['config', 'user.email', 'runner@test.local']);

  fs.writeFileSync(path.join(dir, 'README.md'), '# Initial Repo\n');
  fs.mkdirSync(path.join(dir, '.serena'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.serena', 'initial.txt'), 'serena initial\n');
  fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'initial.txt'), 'agents initial\n');

  runGit(dir, ['add', '-A']);
  runGit(dir, ['commit', '-m', 'initial commit']);

  const baseCommit = runGit(dir, ['rev-parse', 'HEAD']);
  return { dir, baseCommit };
}

test('autoCommitIfNeeded commits normal files and leaves .serena and .agents untouched', async () => {
  const { dir, baseCommit } = createDisposableRepo();
  try {
    // 1. Create normal file + protected files (new, modified, deleted)
    fs.writeFileSync(path.join(dir, 'feature.js'), 'console.log("hello");\n');
    fs.writeFileSync(path.join(dir, '.serena', 'new_serena.txt'), 'new serena file\n');
    fs.writeFileSync(path.join(dir, '.serena', 'initial.txt'), 'serena modified\n');
    fs.unlinkSync(path.join(dir, '.agents', 'initial.txt'));
    fs.writeFileSync(path.join(dir, '.agents', 'new_agent.txt'), 'new agent file\n');
    runGit(dir, ['add', '-A']);

    const result = await autoCommitIfNeeded(dir, baseCommit, 'SUCCESS');
    assert.equal(result.committedBy, 'aa-autocommit');

    // Verify commit tree has normal file only
    const treeFiles = runGit(dir, ['ls-tree', '-r', 'HEAD', '--name-only']).split('\n');
    assert.ok(treeFiles.includes('feature.js'), 'HEAD commit must include normal file');
    assert.ok(!treeFiles.includes('.serena/new_serena.txt'), 'HEAD commit must NOT include new .serena file');
    assert.ok(!treeFiles.includes('.agents/new_agent.txt'), 'HEAD commit must NOT include new .agents file');
    assert.ok(treeFiles.includes('.agents/initial.txt'), 'HEAD commit must keep initial .agents file intact');
    const protectedHeadDiff = spawnSync('git', ['diff', '--quiet', baseCommit, 'HEAD', '--', '.serena', '.agents'], { cwd: dir });
    assert.equal(protectedHeadDiff.status, 0, 'HEAD must not change protected paths');
    assert.equal(runGit(dir, ['diff', '--cached', '--name-only', '--', '.serena', '.agents']), '', 'protected paths must be unstaged');

    // Verify git status shows protected paths remain in working directory
    const status = runGit(dir, ['status', '--porcelain']);
    assert.ok(status.includes('.serena/new_serena.txt'), 'git status must show untracked .serena file');
    assert.ok(status.includes('.serena/initial.txt'), 'git status must show modified .serena file');
    assert.ok(status.includes('.agents/initial.txt'), 'git status must show deleted .agents file');
    assert.ok(status.includes('.agents/new_agent.txt'), 'git status must show untracked .agents file');
    assert.ok(!status.includes('feature.js'), 'git status must NOT show feature.js (it was committed)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('autoCommitIfNeeded returns none and does not commit when only protected paths are modified', async () => {
  const { dir, baseCommit } = createDisposableRepo();
  try {
    fs.writeFileSync(path.join(dir, '.serena', 'only_serena.txt'), 'serena only\n');
    fs.writeFileSync(path.join(dir, '.agents', 'only_agents.txt'), 'agents only\n');
    runGit(dir, ['add', '-A']);

    const result = await autoCommitIfNeeded(dir, baseCommit, 'SUCCESS');
    assert.equal(result.committedBy, 'none');

    const headCommit = runGit(dir, ['rev-parse', 'HEAD']);
    assert.equal(headCommit, baseCommit, 'No new commit should be created');
    assert.equal(runGit(dir, ['diff', '--cached', '--name-only', '--', '.serena', '.agents']), '', 'protected-only changes must be unstaged');

    const status = runGit(dir, ['status', '--porcelain']);
    assert.ok(status.includes('.serena/only_serena.txt'));
    assert.ok(status.includes('.agents/only_agents.txt'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('autoCommitIfNeeded handles 2000+ staged protected files in existing HEAD repo without command line limit exceptions', async () => {
  const { dir, baseCommit } = createDisposableRepo();
  try {
    fs.writeFileSync(path.join(dir, 'feature.js'), 'console.log("2000 test");\n');
    for (let i = 0; i < 2000; i += 1) {
      fs.writeFileSync(path.join(dir, '.serena', `file_${i}.txt`), `data ${i}\n`);
    }
    runGit(dir, ['add', '-A']);

    const result = await autoCommitIfNeeded(dir, baseCommit, 'SUCCESS');
    assert.equal(result.committedBy, 'aa-autocommit');

    const treeFiles = runGit(dir, ['ls-tree', '-r', 'HEAD', '--name-only']).split('\n');
    assert.ok(treeFiles.includes('feature.js'), 'HEAD commit must include normal file');
    assert.ok(!treeFiles.includes('.serena/file_0.txt'), 'HEAD commit must NOT include protected files');

    const cachedDiff = runGit(dir, ['diff', '--cached', '--name-only', '--', '.serena', '.agents']);
    assert.equal(cachedDiff, '', 'protected paths cached diff must be empty');

    const status = runGit(dir, ['status', '--porcelain']);
    assert.ok(status.includes('.serena/file_0.txt'), 'WT must retain protected files');
    assert.ok(!status.includes('feature.js'), 'feature.js must be committed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('autoCommitIfNeeded succeeds in unborn repository with staged protected files and normal file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-autocommit-unborn-test-'));
  try {
    runGit(dir, ['init']);
    runGit(dir, ['config', 'user.name', 'Test Runner']);
    runGit(dir, ['config', 'user.email', 'runner@test.local']);

    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("unborn");\n');
    fs.mkdirSync(path.join(dir, '.serena'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.serena', 'unborn_serena.txt'), 'unborn serena\n');
    fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'unborn_agent.txt'), 'unborn agent\n');
    runGit(dir, ['add', '-A']);

    const result = await autoCommitIfNeeded(dir, null, 'SUCCESS');
    assert.equal(result.committedBy, 'aa-autocommit');

    const treeFiles = runGit(dir, ['ls-tree', '-r', 'HEAD', '--name-only']).split('\n');
    assert.ok(treeFiles.includes('app.js'), 'HEAD commit must include normal file');
    assert.ok(!treeFiles.includes('.serena/unborn_serena.txt'), 'HEAD commit must NOT include .serena');
    assert.ok(!treeFiles.includes('.agents/unborn_agent.txt'), 'HEAD commit must NOT include .agents');

    const cachedDiff = runGit(dir, ['diff', '--cached', '--name-only', '--', '.serena', '.agents']);
    assert.equal(cachedDiff, '', 'protected cached diff must be empty');

    const status = runGit(dir, ['status', '--porcelain', '-uall']);
    assert.ok(status.includes('.serena/unborn_serena.txt'), 'WT must retain .serena file');
    assert.ok(status.includes('.agents/unborn_agent.txt'), 'WT must retain .agents file');
    assert.ok(!status.includes('app.js'), 'app.js must be committed');
    assert.ok(fs.existsSync(path.join(dir, '.serena', 'unborn_serena.txt')), '.serena file exists in WT');
    assert.ok(fs.existsSync(path.join(dir, '.agents', 'unborn_agent.txt')), '.agents file exists in WT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const manifestPath = 'bridge/manifests/protected-paths.json';
const protectedFile = 'bridge/hooks/foo.mjs';

for (const { name, normal, disabled, coder, tampered, committedBy, committedFiles } of [
  { name: 'commits only the normal file and warns about protected files', normal: true, committedBy: 'aa-autocommit', committedFiles: 'app.js' },
  { name: 'does not commit when only manifest-protected files are dirty', committedBy: 'none' },
  { name: 'allows manifest-protected files when PROTECTED_PATHS_OFF=1', disabled: true, committedBy: 'aa-autocommit', committedFiles: protectedFile },
  { name: 'reports an existing coder commit when only protected changes remain', coder: true, committedBy: 'coder', committedFiles: 'app.js' },
  { name: 'cannot be bypassed by editing the worktree manifest', tampered: true, committedBy: 'none' },
]) {
  test(`autoCommitIfNeeded ${name}`, async () => {
    const { dir } = createDisposableRepo();
    const originalOff = process.env.PROTECTED_PATHS_OFF;
    try {
      process.env.PROTECTED_PATHS_OFF = disabled ? '1' : '0';
      const manifest = JSON.stringify({ protected: ['bridge/hooks/**'] });
      fs.mkdirSync(path.dirname(path.join(dir, manifestPath)), { recursive: true });
      fs.mkdirSync(path.dirname(path.join(dir, protectedFile)), { recursive: true });
      fs.writeFileSync(path.join(dir, manifestPath), manifest);
      fs.writeFileSync(path.join(dir, protectedFile), 'export const value = 1;\n');
      runGit(dir, ['add', '--', manifestPath, protectedFile]);
      runGit(dir, ['commit', '-m', 'add protection manifest and hook']);
      const baseCommit = runGit(dir, ['rev-parse', 'HEAD']);

      if (normal || coder) fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("app");\n');
      if (coder) {
        runGit(dir, ['add', '--', 'app.js']);
        runGit(dir, ['commit', '-m', 'coder commit']);
      }
      const headBeforeAutoCommit = runGit(dir, ['rev-parse', 'HEAD']);
      const hookEdit = 'export const value = 2;\n';
      fs.writeFileSync(path.join(dir, protectedFile), hookEdit);
      if (tampered) fs.writeFileSync(path.join(dir, manifestPath), '{"protected":[]}');

      const result = await autoCommitIfNeeded(dir, baseCommit, 'SUCCESS');

      assert.equal(result.committedBy, committedBy);
      assert.equal(runGit(dir, ['diff', '--name-only', baseCommit, 'HEAD']), committedFiles ?? '');
      assert.equal(runGit(dir, ['diff', '--cached', '--name-only']), '');
      if (committedBy !== 'aa-autocommit') assert.equal(runGit(dir, ['rev-parse', 'HEAD']), headBeforeAutoCommit);
      if (disabled) {
        assert.equal(result.warning, null);
      } else {
        assert.ok(result.warning?.includes(protectedFile));
        assert.equal(fs.readFileSync(path.join(dir, protectedFile), 'utf8'), hookEdit);
      }
      if (tampered) {
        assert.ok(result.warning?.includes(manifestPath));
        assert.equal(runGit(dir, ['show', `HEAD:${manifestPath}`]), manifest);
        assert.equal(fs.readFileSync(path.join(dir, manifestPath), 'utf8'), '{"protected":[]}');
      }
    } finally {
      if (originalOff === undefined) delete process.env.PROTECTED_PATHS_OFF;
      else process.env.PROTECTED_PATHS_OFF = originalOff;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('autoCommitIfNeeded catches uncaught exceptions gracefully without escaping', async () => {
  const result = await autoCommitIfNeeded('C:\\invalid\\nonexistent\\path\\worktree', null, 'SUCCESS');
  assert.equal(result.committedBy, 'none');
  assert.ok(result.warning.includes('Auto-commit error') || result.warning.includes('Auto-commit could not inspect worktree changes'));
});
