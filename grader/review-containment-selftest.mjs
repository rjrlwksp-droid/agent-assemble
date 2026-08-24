#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createReviewClone,
  reviewSnapshotsMatch,
  snapshotReviewTree,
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

const target = mkdtempSync(join(tmpdir(), 'aa-review-containment-'));
let reviewRoot = null;
try {
  git(target, ['init']);
  git(target, ['config', 'user.name', 'AA Selftest']);
  git(target, ['config', 'user.email', 'aa-selftest@example.invalid']);
  writeFileSync(join(target, 'sample.txt'), 'base\n');
  git(target, ['add', 'sample.txt']);
  git(target, ['commit', '-m', 'base']);
  writeFileSync(join(target, 'sample.txt'), 'candidate\n');
  git(target, ['commit', '-am', 'candidate']);
  const candidateSha = git(target, ['rev-parse', 'HEAD']);

  const isolated = await createReviewClone(target, candidateSha);
  reviewRoot = isolated.root;
  check('origin removed', () => assert.equal(git(isolated.clone, ['remote']), ''));

  const beforeMutation = await snapshotReviewTree(target);
  git(target, ['update-ref', 'refs/aa-audit-probe', candidateSha]);
  const afterMutation = await snapshotReviewTree(target);
  check('git metadata mutation detected', () => {
    assert.equal(reviewSnapshotsMatch(beforeMutation, afterMutation), false);
    assert.notEqual(beforeMutation.gitmeta, afterMutation.gitmeta);
  });

  const stableBefore = await snapshotReviewTree(target);
  const stableAfter = await snapshotReviewTree(target);
  check('unchanged snapshots match', () => assert.equal(reviewSnapshotsMatch(stableBefore, stableAfter), true));
} finally {
  if (reviewRoot) rmSync(reviewRoot, { recursive: true, force: true });
  rmSync(target, { recursive: true, force: true });
}

process.stdout.write(`TOTAL assertions: ${assertionCount}\n`);
