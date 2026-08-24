#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const fakeDir = join(here, 'fake-codex');
const temp = mkdtempSync(join(tmpdir(), 'aa-review-e2e-'));
const repo = join(temp, 'candidate');
const config = join(temp, 'aa.config.jsonc');
const fakeLog = join(temp, 'fake.log');

function git(args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function check(name, fn) {
  fn();
  process.stdout.write(`PASS ${name}\n`);
}

try {
  execFileSync('git', ['init', repo]);
  git(['config', 'user.name', 'AA E2E']);
  git(['config', 'user.email', 'aa-e2e@example.invalid']);
  writeFileSync(join(repo, 'sample.txt'), 'base\n');
  git(['add', 'sample.txt']);
  git(['commit', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'sample.txt'), `candidate\n${'x'.repeat(1024 * 1024)}\n`);
  git(['commit', '-am', 'candidate']);
  const candidate = git(['rev-parse', 'HEAD']);

  writeFileSync(config, JSON.stringify({
    version: 2, entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'codex' }] },
      qa: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', model: 'fake-model' }] },
    },
  }));
  process.env.AA_CONFIG = config;
  process.env.AA_STATE = join(temp, 'state.json');
  process.env.AA_CODEX_DIR = fakeDir;
  process.env.PATH = `${fakeDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH || ''}`;
  process.env.FAKE_LOG = fakeLog;
  const { handleToolCall } = await import('../aa-impl.mjs');
  const { supportsCodexReviewBase } = await import('../adapters/codex.mjs');
  const review = () => handleToolCall('aa_review', {
    agent: 'qa', cwd: repo, base_sha: base, candidate_sha: candidate,
  });

  check('capability token matcher', () => {
    assert.equal(supportsCodexReviewBase('--base'), true);
    assert.equal(supportsCodexReviewBase('  --base, --commit'), true);
    assert.equal(supportsCodexReviewBase('--baseurl'), false);
  });
  let result = await review();
  check('native adapter selected', () => {
    assert.equal(result.review_adapter, 'native');
    assert.equal(result.downgrade_reason, null);
  });
  const nativeArgs = JSON.parse(readFileSync(fakeLog, 'utf8').trim().split(/\r?\n/).at(-1));
  check('native argv has no prompt or stdin marker', () => {
    assert.deepEqual(nativeArgs.slice(0, 3), ['review', '--base', base]);
    assert.equal(nativeArgs.includes('-'), false);
  });

  process.env.FAKE_NO_BASE = '1';
  result = await review();
  check('missing capability downgrades to prompt', () => {
    assert.equal(result.review_adapter, 'prompt');
    assert.equal(result.downgrade_reason, 'codex review --base is unavailable');
  });

  process.env.FAKE_QUICK_EXIT = '1';
  result = await review();
  check('prompt EPIPE is structured failure', () => assert.equal(result.execution_status, 'FAILED'));
  delete process.env.FAKE_QUICK_EXIT;
  delete process.env.FAKE_NO_BASE;

  process.env.FAKE_MUTATE = '1';
  const sourceBefore = readFileSync(join(repo, 'sample.txt'), 'utf8');
  result = await review();
  check('reviewer mutation is isolated and indeterminate', () => {
    assert.equal(readFileSync(join(repo, 'sample.txt'), 'utf8'), sourceBefore);
    assert.equal(result.execution_status, 'READ_ONLY_VIOLATION');
    assert.equal(result.review_verdict, 'INDETERMINATE');
    assert.equal(git(['status', '--porcelain']), '');
  });
  process.stdout.write('RESULT_OK::aa-review-e2e\n');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
