import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function dryRun(args = []) {
  return spawnSync(process.execPath, ['grader/aa-audit.mjs', '--dry-run', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, AA_AUDIT_CONTEXT: '', AA_AUDIT_PASEO: '', AA_AUDIT_ROUNDS: '' },
  });
}

test('audit dry-run defaults to the repository-owned standalone context without dispatch', () => {
  const result = dryRun();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^DRY_OK::context=docs[\\/]standalone-aa\.md /);
  assert.doesNotMatch(result.stderr, /Documents.*PASEO/i);
  assert.match(result.stderr, /codex NOT dispatched/);
});

test('explicit context and legacy option alias remain caller-controlled', () => {
  for (const option of ['--context', '--paseo']) {
    const result = dryRun([option, 'README.md']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^DRY_OK::context=README\.md /);
  }
});
