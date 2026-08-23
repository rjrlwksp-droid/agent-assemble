#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  computeReviewDiff,
  parseReviewVerdict,
  reviewDiversityOk,
  selectReviewVendor,
} from '../aa-impl.mjs';

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function check(name, fn) {
  fn();
  process.stdout.write(`PASS ${name}\n`);
}

check('parse FAIL', () => assert.equal(parseReviewVerdict('...\nFAIL: bug'), 'FAIL'));
check('parse PASS', () => assert.equal(parseReviewVerdict('...\nPASS'), 'PASS'));
check('parse WARNING', () => assert.equal(parseReviewVerdict('...\nWARNING x'), 'WARNING'));
check('parse missing verdict', () => assert.equal(parseReviewVerdict('no verdict line'), 'INDETERMINATE'));
check('timeout forces indeterminate', () => assert.equal(parseReviewVerdict('PASS', 'TIMEOUT'), 'INDETERMINATE'));

const reviewer = selectReviewVendor('codex', ['codex', 'claude']);
check('cross-provider reviewer', () => {
  assert.notEqual(reviewer, 'codex');
  assert.equal(reviewDiversityOk('codex', reviewer), true);
});
check('forced same-provider reviewer', () => assert.equal(reviewDiversityOk('codex', 'codex'), false));

const repo = mkdtempSync(join(tmpdir(), 'aa-review-selftest-'));
try {
  git(repo, ['init']);
  git(repo, ['config', 'user.name', 'AA Selftest']);
  git(repo, ['config', 'user.email', 'aa-selftest@example.invalid']);
  writeFileSync(join(repo, 'sample.txt'), 'base\n');
  git(repo, ['add', 'sample.txt']);
  git(repo, ['commit', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'sample.txt'), 'candidate\n');
  git(repo, ['commit', '-am', 'candidate']);
  const candidate = git(repo, ['rev-parse', 'HEAD']);
  const diffInfo = await computeReviewDiff(repo, base, candidate);
  check('base..candidate diff survives auto-commit', () => assert.notEqual(diffInfo.diff, ''));
} finally {
  rmSync(repo, { recursive: true, force: true });
}
