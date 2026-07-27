import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createWorktree } from '../adapters/agy.mjs';
import { validateManyTasks } from '../aa-mcp.mjs';

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
}

test('createWorktree serializes concurrent additions to one repository', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'aa-parallel-repo-'));
  const sessionId = `parallel-${Date.now()}-${process.pid}`;
  let worktrees = [];

  t.after(() => {
    for (const { worktree } of worktrees) {
      try { git(repo, ['worktree', 'remove', '--force', worktree]); } catch { /* cleanup */ }
    }
    rmSync(join(tmpdir(), 'aa-worktrees', sessionId), { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'parallel-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Parallel Test']);
  writeFileSync(join(repo, 'README.md'), 'parallel worktree test\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'initial']);

  worktrees = await Promise.all([
    createWorktree(repo, sessionId, 'slot-one'),
    createWorktree(repo, sessionId, 'slot-two'),
    createWorktree(repo, sessionId, 'slot-three'),
  ]);

  assert.equal(worktrees.length, 3);
  assert.equal(new Set(worktrees.map(result => result.worktree)).size, 3);
  assert.equal(new Set(worktrees.map(result => result.branch)).size, 3);
});

test('allSettled fan-out runs independent work concurrently', async () => {
  const started = performance.now();
  const results = await Promise.allSettled(Array.from({ length: 3 }, () => new Promise(resolve => {
    setTimeout(resolve, 300);
  })));

  assert.equal(results.every(result => result.status === 'fulfilled'), true);
  assert.ok(performance.now() - started < 500, 'three 300ms jobs should overlap');
});

test('validateManyTasks rejects invalid batches', () => {
  assert.throws(() => validateManyTasks([]), Error);
  assert.throws(() => validateManyTasks(Array.from({ length: 5 }, (_, index) => ({ agent: `agent-${index}` }))), Error);
  assert.throws(() => validateManyTasks([{ agent: 'coder-a' }, { agent: 'coder-a' }]), /coder-a/);
});
