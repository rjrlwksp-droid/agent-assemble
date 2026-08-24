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

let assertionCount = 0;

function check(name, fn) {
  fn();
  assertionCount += 1;
  process.stdout.write(`PASS ${name}\n`);
}

check('parse FAIL', () => assert.equal(parseReviewVerdict('...\nFAIL: bug'), 'FAIL'));
check('parse PASS', () => assert.equal(parseReviewVerdict('...\nPASS'), 'PASS'));
check('parse WARNING', () => assert.equal(parseReviewVerdict('...\nWARNING x'), 'WARNING'));
check('parse missing verdict', () => assert.equal(parseReviewVerdict('no verdict line'), 'INDETERMINATE'));
check('timeout forces indeterminate', () => assert.equal(parseReviewVerdict('PASS', 'TIMEOUT'), 'INDETERMINATE'));
check('parse ANSI PASS', () => assert.equal(parseReviewVerdict('[2K\rPASS[0m'), 'PASS'));
check('parse ANSI WARNING', () => assert.equal(parseReviewVerdict('[33mWARNING[0m: minor nit'), 'WARNING'));
check('parse carriage-return FAIL', () => assert.equal(parseReviewVerdict('building...\rFAIL'), 'FAIL'));
check('failed status forces ANSI PASS indeterminate', () => assert.equal(parseReviewVerdict('[2K\rPASS[0m', 'FAILED'), 'INDETERMINATE'));
check('parse standalone PASS', () => assert.equal(parseReviewVerdict('PASS'), 'PASS'));
check('parse final ANSI PASS', () => assert.equal(parseReviewVerdict('[2K\rWARNING[0m\r\n[2K\rPASS[0m'), 'PASS'));
check('parse cursor-addressed PASS', () => assert.equal(parseReviewVerdict('No findings.[15;1HPASS[17;1HRESULT_OK::x'), 'PASS'));
check('parse cursor-addressed WARNING', () => assert.equal(parseReviewVerdict('[3;1H### Review[5;1HWARNING[6;1HReason: nit'), 'WARNING'));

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

process.stdout.write(`TOTAL assertions: ${assertionCount}\n`);
