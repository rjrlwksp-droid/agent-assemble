#!/usr/bin/env node
// qa/review-snapshot.test.mjs
// Regression tests for snapshotReviewTree source vs strict scope.
//
// Key invariants:
//   source scope: detects HEAD/current-branch OID, config, files — NOT unrelated refs
//   strict scope (default): detects all ref mutations (existing behavior)
//
// These tests run offline: no live providers, config, or auth reads.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { snapshotReviewTree, reviewSnapshotsMatch } from '../aa-impl.mjs';

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'aa-snap-test-'));
  git(dir, ['init']);
  git(dir, ['config', 'user.name', 'AA Snaptest']);
  git(dir, ['config', 'user.email', 'aa-snaptest@example.invalid']);
  writeFileSync(join(dir, 'file.txt'), 'initial\n');
  git(dir, ['add', 'file.txt']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

// ── Test 1: unrelated branch ref change passes source scope ──────────────────
test('unrelated ref change: source scope stable, strict scope detects mutation', async (t) => {
  const repo = makeRepo();
  try {
    const headSha = git(repo, ['rev-parse', 'HEAD']);

    // Take source and strict snapshots before mutation
    const srcBefore   = await snapshotReviewTree(repo, { scope: 'source' });
    const strictBefore = await snapshotReviewTree(repo);

    // Write an unrelated ref (simulates a linked worktree committing to another branch)
    git(repo, ['update-ref', 'refs/heads/unrelated-branch', headSha]);

    const srcAfter    = await snapshotReviewTree(repo, { scope: 'source' });
    const strictAfter  = await snapshotReviewTree(repo);

    // Source scope should NOT detect the unrelated ref change
    assert.ok(
      reviewSnapshotsMatch(srcBefore, srcAfter),
      'source scope: unrelated branch ref must not cause mismatch'
    );

    // Strict scope MUST detect it
    assert.ok(
      !reviewSnapshotsMatch(strictBefore, strictAfter),
      'strict scope: unrelated branch ref must be detected'
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── Test 2: HEAD commit change detected by both scopes ───────────────────────
test('HEAD commit change detected by both source and strict scope', async () => {
  const repo = makeRepo();
  try {
    const srcBefore    = await snapshotReviewTree(repo, { scope: 'source' });
    const strictBefore  = await snapshotReviewTree(repo);

    // Make a new commit → HEAD moves
    appendFileSync(join(repo, 'file.txt'), 'extra\n');
    git(repo, ['commit', '-am', 'extra commit']);

    const srcAfter   = await snapshotReviewTree(repo, { scope: 'source' });
    const strictAfter = await snapshotReviewTree(repo);

    assert.ok(
      !reviewSnapshotsMatch(srcBefore, srcAfter),
      'source scope: HEAD commit change must be detected'
    );
    assert.ok(
      !reviewSnapshotsMatch(strictBefore, strictAfter),
      'strict scope: HEAD commit change must be detected'
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── Test 3: local config change detected by both scopes ──────────────────────
test('local config change detected by both source and strict scope', async () => {
  const repo = makeRepo();
  try {
    const srcBefore    = await snapshotReviewTree(repo, { scope: 'source' });
    const strictBefore  = await snapshotReviewTree(repo);

    git(repo, ['config', '--local', 'aa.test-marker', 'injected']);

    const srcAfter   = await snapshotReviewTree(repo, { scope: 'source' });
    const strictAfter = await snapshotReviewTree(repo);

    assert.ok(
      !reviewSnapshotsMatch(srcBefore, srcAfter),
      'source scope: config change must be detected'
    );
    assert.ok(
      !reviewSnapshotsMatch(strictBefore, strictAfter),
      'strict scope: config change must be detected'
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── Test 4: tracked file mutation detected by both scopes ────────────────────
test('tracked file mutation detected by both source and strict scope', async () => {
  const repo = makeRepo();
  try {
    const srcBefore    = await snapshotReviewTree(repo, { scope: 'source' });
    const strictBefore  = await snapshotReviewTree(repo);

    // Mutate tracked file without committing (working-tree change)
    writeFileSync(join(repo, 'file.txt'), 'mutated\n');

    const srcAfter   = await snapshotReviewTree(repo, { scope: 'source' });
    const strictAfter = await snapshotReviewTree(repo);

    assert.ok(
      !reviewSnapshotsMatch(srcBefore, srcAfter),
      'source scope: tracked file mutation must be detected'
    );
    assert.ok(
      !reviewSnapshotsMatch(strictBefore, strictAfter),
      'strict scope: tracked file mutation must be detected'
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── Test 5: stable snapshots match for both scopes ───────────────────────────
test('unchanged repo: both scopes produce matching snapshots', async () => {
  const repo = makeRepo();
  try {
    const srcA    = await snapshotReviewTree(repo, { scope: 'source' });
    const srcB    = await snapshotReviewTree(repo, { scope: 'source' });
    const strictA = await snapshotReviewTree(repo);
    const strictB = await snapshotReviewTree(repo);

    assert.ok(reviewSnapshotsMatch(srcA, srcB),    'source scope: stable repo must match');
    assert.ok(reviewSnapshotsMatch(strictA, strictB), 'strict scope: stable repo must match');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── Test 6: strict scope detects reviewer/tag ref writes in clone ────────────
test('strict scope detects tag write in review clone (simulates reviewer branch write)', async () => {
  const repo = makeRepo();
  try {
    const headSha = git(repo, ['rev-parse', 'HEAD']);
    const before  = await snapshotReviewTree(repo);

    // Simulate a reviewer writing a tag or branch (e.g. storing notes)
    git(repo, ['update-ref', 'refs/tags/reviewer-probe', headSha]);

    const after = await snapshotReviewTree(repo);

    assert.ok(
      !reviewSnapshotsMatch(before, after),
      'strict scope: reviewer tag write must be detected'
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
