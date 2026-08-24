import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { diffSha256, runDetChecks, writeDetReceipt } from '../bridge/tools/aa-detcheck.mjs';
import { runGit } from '../bridge/tools/aa-recover.mjs';

const repo = mkdtempSync(join(tmpdir(), 'aa-detcheck-'));

function git(...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function commit(message) {
  git('add', '.');
  git('commit', '-m', message);
  return git('rev-parse', 'HEAD');
}

try {
  git('init');
  git('config', 'user.email', 'detcheck@example.test');
  git('config', 'user.name', 'Detcheck Selftest');
  writeFileSync(join(repo, 'x.mjs'), 'export const x = 1;\n');
  writeFileSync(join(repo, 'del.mjs'), 'export const del = true;\n');
  const base = commit('base');
  writeFileSync(join(repo, 'y.mjs'), 'export const y = 2;\n');
  const candidate = commit('candidate');

  const pass = runDetChecks({ worktree: repo, base, candidate });
  const passHash = diffSha256(repo, base, candidate);
  const passReceipt = writeDetReceipt(repo, passHash, pass);
  assert.equal(pass.verdict, 'PASS');
  assert.equal(JSON.parse(readFileSync(passReceipt, 'utf8')).verdict, 'PASS');
  assert.ok(existsSync(passReceipt));
  console.log('assert 1 PASS');

  writeFileSync(join(repo, 'bad.mjs'), 'export const broken = ;\n');
  const badCandidate = commit('syntax error');
  const syntaxFailure = runDetChecks({ worktree: repo, base, candidate: badCandidate });
  assert.equal(syntaxFailure.verdict, 'FAIL');
  assert.equal(syntaxFailure.ok, false);
  console.log('assert 2 PASS');

  const commandFailure = runDetChecks({
    worktree: repo,
    base,
    candidate,
    checkCmd: 'node -e "process.exit(1)"',
  });
  assert.equal(commandFailure.verdict, 'FAIL');
  console.log('assert 3 PASS');

  writeFileSync(join(repo, '한글.mjs'), 'export const korean = true;\n');
  const koreanCandidate = commit('korean filename');
  const reference = runGit(['-C', repo, '--no-pager', 'diff', `${base}..${koreanCandidate}`], repo);
  assert.equal(reference.ok, true);
  const referenceHash = createHash('sha256').update(reference.stdout, 'utf8').digest('hex');
  assert.equal(diffSha256(repo, base, koreanCandidate), referenceHash);
  console.log('assert 4 PASS');

  assert.equal(diffSha256(repo, base, koreanCandidate), diffSha256(repo, base, koreanCandidate));
  console.log('assert 5 PASS');

  git('checkout', '-B', 'deletion-case', base);
  git('rm', 'del.mjs');
  const deletedCandidate = commit('delete normal module');
  const deletionPass = runDetChecks({ worktree: repo, base, candidate: deletedCandidate });
  assert.equal(deletionPass.verdict, 'PASS');
  assert.equal(deletionPass.ok, true);
  console.log('assert 6 PASS');
  console.log('detcheck selftest: assert 1~6 PASS');
} finally {
  rmSync(repo, { recursive: true, force: true });
}
