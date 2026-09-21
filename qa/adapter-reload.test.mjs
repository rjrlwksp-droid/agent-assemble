import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sourceRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
}

function fakeAgySource(version) {
  const original = pathToFileURL(join(sourceRoot, 'adapters', 'agy.mjs')).href;
  return `export * from ${JSON.stringify(original)};
export async function dispatchAgy(tier, task, cwd, sessionId, computeDiff, options = {}) {
  const review = Boolean(options.reviewMode);
  const stdout = review ? 'REVIEW_FINDINGS_JSON: {"findings":[]}\\nPASS\\n' : 'RESULT_OK::fake-adapter\\n';
  return {
    result: { code: 0, stdout, stderr: '', timedOut: false, idleTimedOut: false, ms: 1 },
    worktree: review ? cwd : null,
    branch: null,
    verdict: { verdict: 'OK', reason: 'fake adapter ${version}', reset_hint: null },
    diffInfo: { diff: '', files: [] },
    rawTail: '${version}',
    process_started: true,
    review_adapter: 'native',
    model_resolution: {
      requested: tier.model || null,
      resolved: 'resolved-${version}',
      source: 'live_catalog',
      observed_at: '2026-09-14T00:00:00.000Z',
      stale: false
    }
  };
}
`;
}

function fakeClaudeSource(version) {
  return `export async function dispatchClaude(tier) {
  return {
    result: { code: 0, stdout: 'RESULT_OK::fake-claude\\n', stderr: '', timedOut: false, idleTimedOut: false, ms: 1 },
    worktree: null,
    branch: null,
    verdict: { verdict: 'OK', reason: 'fake adapter ${version}', reset_hint: null },
    diffInfo: { diff: '', files: [] },
    rawTail: '${version}',
    process_started: true,
    model_resolution: { requested: tier.model || null, resolved: 'claude-${version}', source: 'adapter_catalog', observed_at: '2026-09-14T00:00:00.000Z', stale: false }
  };
}
`;
}

test('long-lived implementation reloads AGY and Claude adapters and propagates honest model resolution', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aa-adapter-reload-'));
  const copy = join(root, 'aa');
  const repo = join(root, 'repo');
  const configPath = join(root, 'config.json');
  const statePath = join(root, 'state.json');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  cpSync(sourceRoot, copy, {
    recursive: true,
    filter: source => !/[\\/](?:\.git|node_modules)(?:[\\/]|$)/.test(source),
  });
  execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
  git(repo, ['config', 'user.name', 'AA Adapter Test']);
  git(repo, ['config', 'user.email', 'adapter-test@example.invalid']);
  writeFileSync(join(repo, 'fixture.txt'), 'one\n', 'utf8');
  git(repo, ['add', 'fixture.txt']);
  git(repo, ['commit', '-m', 'base']);
  writeFileSync(join(repo, 'fixture.txt'), 'two\n', 'utf8');
  git(repo, ['add', 'fixture.txt']);
  git(repo, ['commit', '-m', 'candidate']);

  writeFileSync(configPath, JSON.stringify({
    version: 2,
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'codex' }] },
      agy: { role: 'worker', review_only: true, chain: [{ vendor: 'antigravity', model: 'dynamic-alias' }] },
      claude: { role: 'worker', chain: [{ vendor: 'claude', model: 'claude-alias' }] },
    },
  }), 'utf8');

  const adapterPath = join(copy, 'adapters', 'agy.mjs');
  const claudeAdapterPath = join(copy, 'adapters', 'claude.mjs');
  writeFileSync(adapterPath, fakeAgySource('v1'), 'utf8');
  writeFileSync(claudeAdapterPath, fakeClaudeSource('v1'), 'utf8');
  process.env.AA_CONFIG = configPath;
  process.env.AA_STATE = statePath;
  const impl = await import(`${pathToFileURL(join(copy, 'aa-impl.mjs')).href}?reload-test=${Date.now()}`);

  const first = await impl.handleToolCall('aa_delegate', { agent: 'agy', task: 'first', cwd: repo });
  assert.equal(first.model_used, 'resolved-v1');
  assert.equal(first.requested_model, 'dynamic-alias');
  assert.equal(first.chain_attempts[0].model_resolution.source, 'live_catalog');

  writeFileSync(adapterPath, fakeAgySource('v2'), 'utf8');
  const future = new Date(Date.now() + 2_000);
  utimesSync(adapterPath, future, future);
  const second = await impl.handleToolCall('aa_delegate', { agent: 'agy', task: 'second', cwd: repo });
  assert.equal(second.model_used, 'resolved-v2', 'second request must use the changed adapter without reloading aa-impl');
  assert.equal(second.chain_attempts[0].requested_model, 'dynamic-alias');
  assert.equal(second.chain_attempts[0].resolved_model, 'resolved-v2');

  const review = await impl.handleToolCall('aa_review', {
    agent: 'agy', cwd: repo, base_sha: 'HEAD~1', candidate_sha: 'HEAD', focus: 'adapter metadata',
  });
  assert.equal(review.model_used, 'resolved-v2');
  assert.equal(review.requested_model, 'dynamic-alias');
  assert.equal(review.model_resolution.resolved, 'resolved-v2');
  assert.equal(review.chain_attempts[0].model, 'resolved-v2');

  const claudeFirst = await impl.handleToolCall('aa_delegate', { agent: 'claude', task: 'claude first', cwd: repo });
  assert.equal(claudeFirst.model_used, 'claude-v1');
  writeFileSync(claudeAdapterPath, fakeClaudeSource('v2'), 'utf8');
  const claudeFuture = new Date(Date.now() + 3_000);
  utimesSync(claudeAdapterPath, claudeFuture, claudeFuture);
  const claudeSecond = await impl.handleToolCall('aa_delegate', { agent: 'claude', task: 'claude second', cwd: repo });
  assert.equal(claudeSecond.model_used, 'claude-v2', 'Claude dispatch must also use the changed adapter in the same implementation instance');

  writeFileSync(adapterPath, fakeAgySource('legacy'), 'utf8');
  const legacySource = fakeAgySource('legacy').replace(/,\n    model_resolution: \{[\s\S]*?\n    \}/, '');
  writeFileSync(adapterPath, legacySource, 'utf8');
  const later = new Date(Date.now() + 4_000);
  utimesSync(adapterPath, later, later);
  const legacy = await impl.handleToolCall('aa_delegate', { agent: 'agy', task: 'legacy', cwd: repo });
  assert.equal(legacy.model_used, 'dynamic-alias');
  assert.equal('model_resolution' in legacy, false);
  assert.equal('requested_model' in legacy, false);
});
