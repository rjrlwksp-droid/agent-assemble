import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { detectTestTamperingRisk, runDeterministicDiffCheck } from '../bridge/hooks/lib/deterministic-diff-check.mjs';
import { inspectGitCommand } from '../bridge/hooks/lib/review-merge-check.mjs';

for (const flag of ['MERGE_GATE_OFF', 'AA_REVIEW_GATE_OFF', 'PROTECTED_PATHS_OFF']) delete process.env[flag];

const branch = 'aa/hardening/0';

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', '-C', repo, ...args], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function write(repo, path, content) {
  const target = join(repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function commit(repo) {
  git(repo, 'add', '--all');
  git(repo, 'commit', '-qm', 'fixture');
  return git(repo, 'rev-parse', 'HEAD').trim();
}

function fixture(t, startFiles = {}) {
  const temp = resolve(tmpdir());
  const root = mkdtempSync(join(temp, 'aa-review-hardening-'));
  assert.equal(dirname(resolve(root)), temp);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'main');
  const linked = join(root, 'linked');
  mkdirSync(repo);
  process.env.AA_STATE = join(root, 'absent-state.json');
  git(repo, 'init', '-q', '--template=');
  for (const [key, value] of Object.entries({
    'user.name': 'Fixture', 'user.email': 'fixture@example.invalid', 'commit.gpgSign': 'false',
    'core.hooksPath': join(root, 'no-hooks'), 'core.autocrlf': 'false',
  })) git(repo, 'config', key, value);
  write(repo, 'bridge/manifests/protected-paths.json', JSON.stringify({ protected: ['protected/**'] }));
  for (const [path, content] of Object.entries(startFiles)) write(repo, path, content);
  const baseSha = commit(repo);
  git(repo, 'worktree', 'add', '-qb', branch, linked);
  return { repo, linked, baseSha };
}

function deterministic(linked, baseSha, candidateSha) {
  const range = `${baseSha}..${candidateSha}`;
  const files = git(linked, 'diff', '--name-only', '-z', range).split('\0').filter(Boolean);
  const diffText = git(linked, '--no-pager', 'diff', range);
  return runDeterministicDiffCheck({ repo: linked, baseSha, candidateSha, files, diffText });
}

function writeReview(linked, diffSha, receipt) {
  const commonDir = git(linked, 'rev-parse', '--git-common-dir').trim();
  write(resolve(linked, commonDir), `aa-reviews/${diffSha}.json`, JSON.stringify({
    review_verdict: 'PASS', author_agent: 'author', reviewer_agent: 'reviewer', ...receipt,
  }));
}

test('A04: deterministic failure written in a linked worktree blocks merge in main', t => {
  const { repo, linked, baseSha } = fixture(t);
  write(linked, 'source.mjs', 'export const value = ;\n');
  const result = deterministic(linked, baseSha, commit(linked));
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.receipt_path, join(repo, '.git', 'aa-reviews', 'deterministic', `${result.diff_sha256}.json`));
  assert.match(inspectGitCommand(`git merge ${branch}`, repo), /deterministic pre-check failed/);
});

test('A04/A02: common review receipt is read in both worktrees; stale candidate is blocked', t => {
  const { repo, linked, baseSha } = fixture(t);
  write(linked, 'source.mjs', 'export const value = 1;\n');
  const candidateSha = commit(linked);
  const { diff_sha256: diffSha, verdict } = deterministic(linked, baseSha, candidateSha);
  assert.equal(verdict, 'PASS');
  const command = `git merge ${branch}`;
  assert.match(inspectGitCommand(command, repo), /independent review receipt missing/);
  writeReview(linked, diffSha, { candidate_sha: baseSha });
  assert.equal(inspectGitCommand(command, repo),
    `[review-gate] review receipt candidate_sha mismatch for ${branch} (expected=${candidateSha.slice(0, 12)}, got=${baseSha.slice(0, 12)}).`);
  writeReview(linked, diffSha, {});
  assert.match(inspectGitCommand(command, repo), /candidate_sha mismatch/);
  writeReview(linked, diffSha, { candidate_sha: candidateSha });
  assert.equal(inspectGitCommand(command, repo), null);
  git(linked, 'checkout', '-q', '--detach', baseSha);
  assert.equal(inspectGitCommand(command, linked), null);
});

test('A07: protected matching ignores case only on Windows', t => {
  const { repo, linked } = fixture(t);
  write(linked, 'PROTECTED/Policy.txt', 'policy\n');
  git(linked, 'branch', 'case-change', commit(linked));
  const reason = inspectGitCommand('git merge case-change', repo);
  if (process.platform === 'win32') assert.match(reason, /PROTECTED\/Policy\.txt \(pattern: protected\/\*\*/);
  else assert.equal(reason, null);
});

test('A07: renames out of and into protected paths are blocked', t => {
  const { repo, linked, baseSha } = fixture(t, {
    'protected/Policy.txt': 'original policy\n', 'public.txt': 'public notes\n',
  });
  git(linked, 'mv', 'protected/Policy.txt', 'moved.txt');
  git(linked, 'mv', 'public.txt', 'protected/Incoming.txt');
  const candidateSha = commit(linked);
  const status = git(repo, 'diff', '--name-status', '-M', `${baseSha}..${candidateSha}`);
  assert.match(status, /R100\tprotected\/Policy\.txt\tmoved\.txt/);
  assert.match(status, /R100\tpublic\.txt\tprotected\/Incoming\.txt/);
  const reason = inspectGitCommand(`git merge ${branch}`, repo);
  assert.match(reason, /protected\/Policy\.txt/);
  assert.match(reason, /protected\/Incoming\.txt/);
});

test('A13: added .skip/.only in test-only commits are flagged', t => {
  const { linked, baseSha } = fixture(t, { 'qa/existing.test.mjs': "it('old', () => {});\n" });
  write(linked, 'qa/existing.test.mjs', "it.skip('old', () => {});\n");
  write(linked, 'qa/new.test.mjs', "describe.only('new', () => {});\n");
  const candidateSha = commit(linked);
  const result = deterministic(linked, baseSha, candidateSha);
  assert.equal(result.test_tampering_suspected, true);
  assert.deepEqual(result.removed_assertions, []);
  assert.deepEqual(result.weakened_tests, [
    { file: 'qa/existing.test.mjs', sample: "it.skip('old', () => {});" },
    { file: 'qa/new.test.mjs', sample: "describe.only('new', () => {});" },
  ]);
  const diff = git(linked, 'diff', `${baseSha}..${candidateSha}`);
  const mixed = detectTestTamperingRisk(['qa/existing.test.mjs', 'qa/new.test.mjs', 'source.mjs'], diff);
  assert.deepEqual(mixed.removedAssertions, [{ file: 'qa/existing.test.mjs', sample: "it('old', () => {});" }]);
});

test('A13: unsupported files are recorded, excluding deletions and supported files', t => {
  const { linked, baseSha } = fixture(t, { 'deleted.py': 'print("retired")\n' });
  git(linked, 'rm', '-q', 'deleted.py');
  write(linked, 'added.py', 'pass\n');
  write(linked, 'added.ts', 'export {};\n');
  write(linked, 'supported.json', '{}\n');
  const result = deterministic(linked, baseSha, commit(linked));
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(result.skipped_files, ['added.py', 'added.ts']);
  assert.deepEqual(JSON.parse(readFileSync(result.receipt_path, 'utf8')).skipped_files, result.skipped_files);
});
