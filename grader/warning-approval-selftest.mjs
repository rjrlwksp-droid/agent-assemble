#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { recover } from '../bridge/tools/aa-recover.mjs';

function git(repo, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function gitRaw(repo, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', '-C', repo, ...args], { encoding: 'utf8' });
}

let assertionCount = 0;

function check(name, fn) {
  fn();
  assertionCount += 1;
  process.stdout.write(`PASS ${name}\n`);
}

const tempBase = mkdtempSync(join(tmpdir(), 'aa-warning-approval-selftest-'));
const dest = join(tempBase, 'dest');
const worktree = join(tempBase, 'worktree');

try {
  mkdirSync(dest, { recursive: true });
  git(dest, ['init']);
  git(dest, ['config', 'user.name', 'AA Selftest']);
  git(dest, ['config', 'user.email', 'aa-selftest@example.invalid']);
  writeFileSync(join(dest, 'sample.js'), 'console.log("base");\n');
  git(dest, ['add', 'sample.js']);
  git(dest, ['commit', '-m', 'base']);
  const base_sha = git(dest, ['rev-parse', 'HEAD']);

  git(dest, ['worktree', 'add', '-b', 'wt-branch', worktree, 'HEAD']);
  git(worktree, ['config', 'user.name', 'AA Selftest']);
  git(worktree, ['config', 'user.email', 'aa-selftest@example.invalid']);
  writeFileSync(join(worktree, 'sample.js'), 'console.log("candidate");\n');
  git(worktree, ['commit', '-am', 'candidate']);
  const candidate_sha = git(worktree, ['rev-parse', 'HEAD']);

  const diffRes = gitRaw(worktree, ['--no-pager', 'diff', `${base_sha}..${candidate_sha}`]);
  const diff_sha256 = createHash('sha256').update(diffRes).digest('hex');

  const gitDirRes = git(dest, ['rev-parse', '--git-dir']);
  const receiptDir = join(dest, gitDirRes, 'aa-reviews');
  mkdirSync(receiptDir, { recursive: true });
  const receiptPath = join(receiptDir, `${diff_sha256}.json`);
  const receipt = {
    schema: 1,
    base_sha,
    candidate_sha,
    diff_sha256,
    review_verdict: 'WARNING',
    reviewer_vendor: 'x',
    reviewer_backend: 'x',
    reviewer_family: 'x',
    author_vendor: 'y',
    diversity_ok: true,
  };
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

  check('assert A: unapproved WARNING recover rejected', () => {
    const resA = recover({ worktree, dest, apply: true });
    assert.equal(resA.ok, false);
    assert.equal(resA.reason, 'REVIEW_WARNING_UNAPPROVED');
    assert.equal(resA.applied, false);
  });

  check('assert B: approved WARNING recover accepted and ledger written', () => {
    const approvalReason = 'PM approved: minor nit';
    const resB = recover({
      worktree,
      dest,
      apply: true,
      warningApproved: true,
      approvalReason,
    });
    assert.equal(resB.ok, true);
    assert.equal(resB.applied, true);

    const approvalPath = join(dest, gitDirRes, 'aa-reviews', 'approvals', `${diff_sha256}.json`);
    assert.equal(existsSync(approvalPath), true);

    const ledger = JSON.parse(readFileSync(approvalPath, 'utf8'));
    assert.equal(ledger.reason, approvalReason);
    assert.equal(ledger.approved, true);
    assert.equal(ledger.diff_sha256, diff_sha256);
  });
} finally {
  try {
    git(dest, ['worktree', 'remove', '--force', worktree]);
  } catch {}
  rmSync(tempBase, { recursive: true, force: true });
}

process.stdout.write(`TOTAL assertions: ${assertionCount}\n`);
