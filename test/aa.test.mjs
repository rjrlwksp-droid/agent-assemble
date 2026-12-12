import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { loadConfig } from '../lib/config.mjs';
import {
  autoCommitWorktree,
  cleanWorktrees,
  collectGitReport,
  createWorktree,
  mergeWorktree,
  toWslPath,
} from '../lib/git.mjs';
import { formatReceipt, parseArgs } from '../bin/aa.mjs';

test('toWslPath converts Windows paths including Korean characters', () => {
  assert.equal(toWslPath('C:\\Users\\허동호\\AA'), '/mnt/c/Users/허동호/AA');
  assert.equal(toWslPath('D:/work/repo/'), '/mnt/d/work/repo');
  assert.equal(toWslPath('/home/ubuntu/repo'), '/home/ubuntu/repo');
});

test('loadConfig merges workers.local.json overrides cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-cfg-'));
  try {
    writeFileSync(join(dir, 'workers.json'), JSON.stringify({
      defaultWorker: 'codex',
      timeoutSec: 600,
      workers: {
        codex: { enabled: true, type: 'codex', model: 'gpt-6.2-sol' },
        agy2: { enabled: false, type: 'agy', transport: 'wsl', wslDistro: 'Ubuntu-24.04' },
      },
    }));
    writeFileSync(join(dir, 'workers.local.json'), JSON.stringify({
      workers: {
        agy2: { enabled: true },
      },
    }));

    const cfg = loadConfig(dir, {});
    assert.equal(cfg.workers.codex.enabled, true);
    assert.equal(cfg.workers.agy2.enabled, true);
    assert.equal(cfg.workers.agy2.wslDistro, 'Ubuntu-24.04');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseArgs parses subcommands and flags accurately', () => {
  const parsed = parseArgs([
    'run', '--worker', 'agy2', '--cwd', 'C:\\repo', '--worktree', '--readonly',
    '--verify', 'npm test', '--timeout', '120', '--task', 'Fix bug',
  ]);
  assert.equal(parsed.command, 'run');
  assert.equal(parsed.flags.worker, 'agy2');
  assert.equal(parsed.flags.cwd, 'C:\\repo');
  assert.equal(parsed.flags.worktree, true);
  assert.equal(parsed.flags.readonly, true);
  assert.equal(parsed.flags.verify, 'npm test');
  assert.equal(parsed.flags.timeout, '120');
  assert.equal(parsed.flags.task, 'Fix bug');

  const merged = parseArgs(['merge', '20261212-codex-ab12', '--cwd', 'C:\\repo']);
  assert.equal(merged.command, 'merge');
  assert.deepEqual(merged.positional, ['20261212-codex-ab12']);
  assert.equal(merged.flags.cwd, 'C:\\repo');
});

test('formatReceipt strictly caps oversized noisy summaries and file lists', () => {
  const hugeSummary = Array.from({ length: 200 }, (_, i) => `line-${i}: ` + 'x'.repeat(300)).join('\n');
  const manyFiles = Array.from({ length: 35 }, (_, i) => `src/file-${i}.mjs`);
  const receipt = formatReceipt({
    runId: 'test-run-1',
    worker: 'codex',
    workerOk: true,
    exitCode: 0,
    timedOut: false,
    elapsedSec: 4.2,
    branch: 'aa/test-run-1',
    files: manyFiles,
    diffStat: '35 files changed, 100 insertions(+)',
    diffCheckOk: true,
    verifyOk: true,
    verifyStatus: 'PASS',
    summaryText: hugeSummary,
    logPath: 'C:\\temp\\test.log',
  });

  assert.ok(receipt.length < 1800, `Expected compact receipt (<1800 chars), got ${receipt.length}`);
  assert.match(receipt, /STATUS: OK/);
  assert.match(receipt, /\(\+15 more\)/);
  assert.match(receipt, /DIFF_CHECK: OK/);
  assert.match(receipt, /VERIFY: PASS/);
});

test('git worktree lifecycle: create -> autocommit -> diffCheck -> merge -> clean', () => {
  const repo = mkdtempSync(join(tmpdir(), 'aa-git-test-'));
  const runId = `unit-${Date.now()}`;
  const gitExec = args => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });

  try {
    gitExec(['init', '-b', 'main']);
    gitExec(['config', 'user.name', 'test']);
    gitExec(['config', 'user.email', 'test@example.com']);
    writeFileSync(join(repo, 'index.js'), 'export const a = 1;\n');
    gitExec(['add', 'index.js']);
    gitExec(['commit', '-m', 'init']);

    const { worktreeDir, branch } = createWorktree(repo, runId);
    assert.equal(branch, `aa/${runId}`);
    assert.ok(existsSync(worktreeDir));

    writeFileSync(join(worktreeDir, 'feature.js'), 'export const b = 2;\n');
    const committed = autoCommitWorktree(worktreeDir, runId);
    assert.equal(committed.committed, true);

    const report = collectGitReport(worktreeDir, 'HEAD~1');
    assert.deepEqual(report.files, ['feature.js']);
    assert.equal(report.diffCheckOk, true);

    const merged = mergeWorktree(repo, runId);
    assert.equal(merged.merged, true);
    assert.equal(merged.removedWorktree, true);
    assert.equal(readFileSync(join(repo, 'feature.js'), 'utf8').replace(/\r\n/g, '\n'), 'export const b = 2;\n');

    const cleaned = cleanWorktrees(repo);
    assert.equal(cleaned.removedWorktrees.length, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(join(tmpdir(), 'aa-worktrees', runId), { recursive: true, force: true });
  }
});
