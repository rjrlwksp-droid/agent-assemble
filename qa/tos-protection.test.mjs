import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyAgy, dispatchAgy } from '../adapters/agy.mjs';

const hook = `export async function load(url, context, nextLoad) {
  const match = /\\/adapters\\/(agy|codex)\\.mjs\\?v=/.exec(url);
  if (!match) return nextLoad(url, context);
  return { format: 'module', shortCircuit: true, source:
    'export const resolveCodexDir = () => ""; export const ' +
    (match[1] === 'agy' ? 'dispatchAgy' : 'dispatchCodex') + ' = (...args) => globalThis.tosFixtureDispatch(...args);' };
}`;
register(`data:text/javascript,${encodeURIComponent(hook)}`, import.meta.url);

const first = { vendor: 'antigravity', account_id: 'agy-1', model: 'gemini-4-hydrogen-high' };
const second = { ...first, account_id: 'agy-2' };
const codex = { vendor: 'codex', model: 'gpt-6.2-sol' };
const gemini = { vendor: 'gemini-api', model: 'gemini-2.5-flash', account_id: 'fixture-api',
  api_key_env: 'AA_TEST_GEMINI', api_base_url: 'http://127.0.0.1:9999/v1beta' };
const tos = 'ERROR: HTTP/2 403 PERMISSION_DENIED: account recertification required';
const quota = 'ERROR: quota limit reached for this account';
const classify = stderr => classifyAgy({ code: 1, stdout: '', stderr }, { files: [] });
const leaseDir = mkdtempSync(join(process.cwd(), '.tos-leases-'));
const priorLeaseDir = process.env.AA_ACCOUNT_LEASE_DIR;
process.env.AA_ACCOUNT_LEASE_DIR = leaseDir;
test.after(() => {
  if (priorLeaseDir === undefined) delete process.env.AA_ACCOUNT_LEASE_DIR;
  else process.env.AA_ACCOUNT_LEASE_DIR = priorLeaseDir;
  rmdirSync(leaseDir);
});
let importCount = 0;
const loadAa = () => import(`../aa-impl.mjs?tos-fixture=${++importCount}`);

test('ToS classification takes precedence over normal authentication and quota errors', async () => {
  const verdict = classify(`${tos}\nERROR: please login`);
  assert.equal(verdict.verdict, 'TOS_RECERT_REQUIRED');
  assert.equal(verdict.quota_scope, 'account');
  assert.equal(classify(quota).verdict, 'QUOTA_EXHAUSTED');
  const noKey = await dispatchAgy({ ...second, api_key_env: 'AA_TEST_MISSING_AGY_KEY' }, '', process.cwd(), 'test');
  assert.equal(noKey.process_started, false);
  assert.match(noKey.verdict.reason, /refusing OAuth fallback/);
});

test('example config validates, rotation policy distinguishes OAuth and API routes, and state is compacted', async t => {
  const prior = process.env.AA_CONFIG;
  t.after(() => { if (prior === undefined) delete process.env.AA_CONFIG; else process.env.AA_CONFIG = prior; });
  process.env.AA_CONFIG = fileURLToPath(new URL('../config/aa.config.example.jsonc', import.meta.url));
  const aa = await loadAa();
  const listing = await aa.handleToolCall('aa_agents');
  assert.equal(listing.error, undefined);
  const example = listing.agents.find(agent => agent.id === 'reviewer-gemini-api');
  assert.equal(example.enabled, false);
  assert.equal(example.review_only, true);
  assert.equal(example.chain[0].api_key_env, 'GEMINI_API_KEY');
  assert.deepEqual(aa.reviewIdentity(gemini), { backend: 'gemini-api', family: 'gemini', model: gemini.model });
  assert.equal(aa.reviewDiversityOk(first, gemini), false);

  const blocked = aa.isConsumerRotationBlocked;
  assert.equal(blocked(first, second, 'QUOTA_EXHAUSTED'), true);
  assert.equal(blocked(first, second, 'RATE_LIMITED'), true);
  assert.equal(blocked(first, second, 'DEAD'), true);
  const optOut = { policy: { no_consumer_account_rotation: false } };
  assert.equal(blocked(first, second, 'QUOTA_EXHAUSTED', optOut), false);
  assert.equal(blocked(first, { ...first, model: 'gemini-4-hydrogen-xhigh' }, 'QUOTA_EXHAUSTED'), false);
  assert.equal(blocked(first, first, 'TOS_RECERT_REQUIRED', optOut), true);
  for (const fallback of [codex, gemini, { ...second, api_key_env: 'AGY_API_KEY' }]) {
    assert.equal(blocked(first, fallback, 'TOS_RECERT_REQUIRED'), false);
    assert.equal(blocked(first, fallback, 'QUOTA_EXHAUSTED'), false);
  }

  const priorLimit = process.env.AA_MAX_PERSISTED_TASKS;
  process.env.AA_MAX_PERSISTED_TASKS = '2';
  t.after(() => { if (priorLimit === undefined) delete process.env.AA_MAX_PERSISTED_TASKS; else process.env.AA_MAX_PERSISTED_TASKS = priorLimit; });
  const { compactPersistedState, MAX_PERSISTED_TASKS, MAX_STATE_TEXT_CHARS } = await loadAa();
  assert.equal(MAX_PERSISTED_TASKS, 2);
  const huge = 'x'.repeat(3 * 1024 * 1024);
  const state = { tasks: {
    newest: { created_ts: '2026-03-01', status: 'FAILED', result: { file_diff: huge, raw_tail: huge } },
    oldest: { created_ts: '2026-01-01', status: 'SUCCESS' },
    running: { created_ts: '2025-01-01', status: 'RUNNING', result: { file_diff: huge } },
    killing: { created_ts: '2025-02-01', status: 'STOPPED', phase: 'KILLING' },
    middle: { created_ts: '2026-02-01', status: 'SUCCESS' },
  } };
  compactPersistedState(state);
  assert.deepEqual(Object.keys(state.tasks).sort(), ['killing', 'middle', 'newest', 'running']);
  const truncated = 'x'.repeat(MAX_STATE_TEXT_CHARS) + '\n...[truncated in state store]';
  assert.equal(state.tasks.newest.result.file_diff, truncated);
  assert.equal(state.tasks.newest.result.raw_tail, truncated);
  assert.equal(state.tasks.running.result.file_diff.length, huge.length);
});

test('delegateTask records policy-skips, executes eligible fallbacks, and persists ToS quarantine', async t => {
  const root = mkdtempSync(join(tmpdir(), '.tos-fixture-'));
  const configPath = join(root, 'aa.config.jsonc');
  const env = ['AA_CONFIG', 'AA_STATE', 'AA_TEST_GEMINI'];
  const prior = Object.fromEntries(env.map(key => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  t.after(() => {
    for (const key of env) { if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key]; }
    globalThis.fetch = originalFetch;
    delete globalThis.tosFixtureDispatch;
    rmSync(root, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  git('init', '--quiet');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@test.local', 'commit', '--quiet', '--allow-empty', '-m', 'baseline');
  const config = chain => ({ version: 2, entry: 'pm', agents: {
    pm: { role: 'orchestrator', delegates_to: ['worker'] }, worker: { role: 'worker', chain },
  } });
  process.env.AA_CONFIG = configPath;
  process.env.AA_TEST_GEMINI = 'mock-api-key';
  for (const [index, extra] of [{ api_key_env: 'AIza_LITERAL' }, { api_base_url: 'http://example.test' }].entries()) {
    writeFileSync(configPath, JSON.stringify(config([{ ...gemini, ...extra }])));
    const invalid = await loadAa();
    assert.match((await invalid.handleToolCall('aa_agents')).error, index === 0 ? /api_key_env/ : /api_base_url/);
  }
  for (const [index, [failure, fallback, skipVerdict]] of [
    [tos, gemini, 'BLOCKED_TOS_BRAKE'],
    [quota, codex, 'BLOCKED_CONSUMER_ROTATION'],
    [tos, null, 'BLOCKED_TOS_BRAKE'],
  ].entries()) {
    const launched = [];
    globalThis.tosFixtureDispatch = entry => {
      launched.push(entry.account_id || entry.vendor);
      const verdict = entry.vendor === 'antigravity' ? classify(failure) : { verdict: 'OK' };
      return { result: { code: verdict.verdict === 'OK' ? 0 : 1 }, verdict, process_started: true,
        worktree: null, branch: null, diffInfo: { diff: '', files: [] }, rawTail: '' };
    };
    globalThis.fetch = async (url, options) => {
      assert.equal(url.hostname, '127.0.0.1');
      assert.equal(options.headers['x-goog-api-key'], 'mock-api-key');
      launched.push(gemini.account_id);
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'mock_result' }] } }] }));
    };
    const statePath = join(root, `state-${index}.json`);
    process.env.AA_STATE = statePath;
    writeFileSync(configPath, JSON.stringify(config([first, second, ...(fallback ? [fallback] : [])])));
    const aa = await loadAa();
    const args = { agent: 'worker', cwd: root, task: 'isolated fixture' };
    const result = await aa.delegateTask(args);
    assert.equal(result.status, fallback ? 'SUCCESS' : 'ACCOUNT_QUARANTINED');
    assert.deepEqual(launched, ['agy-1', ...(fallback ? [fallback.account_id || fallback.vendor] : [])]);
    const skipped = result.chain_attempts[1];
    assert.equal(skipped.account_id, 'agy-2');
    assert.equal(skipped.status, 'BLOCKED_POLICY');
    assert.equal(skipped.verdict, skipVerdict);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.process_started, false);
    if (!fallback) {
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      assert.equal(state.agents['worker::agy-1'].state, 'QUARANTINED');
      assert.equal(Object.values(state.tasks)[0].status, 'ACCOUNT_QUARANTINED');
      const [agent] = (await aa.handleToolCall('aa_quota', { agent: 'worker' })).agents;
      assert.equal(agent.state, 'QUARANTINED');
      assert.equal(aa.shouldSkipKnownState(agent), true);
      assert.equal(aa.shouldSkipKnownState(agent, new Date(agent.quarantined_until)), false);
      const repeated = await aa.delegateTask(args);
      assert.equal(repeated.status, 'ACCOUNT_QUARANTINED');
      assert.deepEqual(launched, ['agy-1']);
    }
  }

  const codexFallback = { ...codex, account_id: 'codex-1', codex_home: join(root, 'mock-codex-home') };
  const transientDispatch = (launched, failure) => entry => {
    launched.push(entry.account_id);
    const verdict = entry.vendor === 'antigravity' ? classify(failure) : { verdict: 'TRANSIENT' };
    return { result: { code: 1, stdout: '', stderr: '' }, verdict, process_started: true,
      worktree: null, branch: null, diffInfo: { diff: '', files: [] }, rawTail: '' };
  };

  await t.test('delegate skips a cooling-down OAuth tier without rotating accounts', async () => {
    const statePath = join(root, 'state-delegate-cooldown.json');
    process.env.AA_STATE = statePath;
    writeFileSync(configPath, JSON.stringify(config([first, second])));
    const aa = await loadAa();
    const launched = [];
    globalThis.tosFixtureDispatch = transientDispatch(launched, quota);
    const args = { agent: 'worker', cwd: root, task: 'isolated fixture' };
    await aa.delegateTask(args);
    assert.deepEqual(launched, ['agy-1']);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).agents['worker::agy-1'].state, 'COOLDOWN');
    launched.length = 0;

    const result = await aa.delegateTask(args);
    assert.deepEqual(launched, []);
    assert.deepEqual(result.chain_attempts.map(({ account_id, verdict, skipped, process_started }) =>
      [account_id, verdict, skipped, process_started]), [
      ['agy-1', 'QUOTA_EXHAUSTED', true, false],
      ['agy-2', 'BLOCKED_CONSUMER_ROTATION', true, false],
    ]);
  });

  await t.test('delegate blocks OAuth after an intervening Codex failure', async () => {
    process.env.AA_STATE = join(root, 'state-delegate-sticky.json');
    writeFileSync(configPath, JSON.stringify(config([first, codexFallback, second])));
    const aa = await loadAa();
    const launched = [];
    globalThis.tosFixtureDispatch = transientDispatch(launched, tos);
    const args = { agent: 'worker', cwd: root, task: 'isolated fixture' };
    for (const expected of [['agy-1', 'codex-1'], ['codex-1']]) {
      launched.length = 0;
      const result = await aa.delegateTask(args);
      assert.deepEqual(launched, expected);
      assert.deepEqual(result.chain_attempts.map(attempt => attempt.verdict),
        ['TOS_RECERT_REQUIRED', 'TRANSIENT', 'BLOCKED_TOS_BRAKE']);
      assert.equal(result.chain_attempts[2].skipped, true);
      assert.equal(result.chain_attempts[2].process_started, false);
    }
  });

  for (const [label, chain, failure, expected] of [
    ['review skips blocked OAuth and disabled tiers and reaches Gemini API',
      [first, second, { ...codexFallback, enabled: false }, gemini], quota, ['agy-1', 'fixture-api']],
    ['review keeps the ToS brake after Codex fails', [first, codexFallback, second], tos, ['agy-1', 'codex-1']],
    ['review keeps the OAuth rotation block after Codex fails', [first, codexFallback, second], quota, ['agy-1', 'codex-1']],
  ]) {
    await t.test(label, async () => {
      process.env.AA_STATE = join(root, `state-review-${++importCount}.json`);
      writeFileSync(configPath, JSON.stringify(config(chain)));
      const aa = await loadAa();
      const launched = [];
      globalThis.tosFixtureDispatch = transientDispatch(launched, failure);
      globalThis.fetch = async url => {
        assert.equal(url.hostname, '127.0.0.1');
        launched.push(gemini.account_id);
        const text = JSON.stringify({ findings: [], verdict: 'PASS' });
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }));
      };
      const args = {
        agent: 'worker', cwd: root, base_sha: 'HEAD', candidate_sha: 'HEAD',
      };
      const result = await aa.handleToolCall('aa_review', args);
      assert.deepEqual(launched, expected, JSON.stringify(result));
      if (chain.at(-1) === gemini) {
        assert.equal(result.vendor_used, 'gemini-api');
        assert.equal(result.review_tier, 3);
        assert.equal(result.review_verdict, 'PASS');

        launched.length = 0;
        const repeated = await aa.handleToolCall('aa_review', args);
        assert.deepEqual(launched, ['fixture-api']);
        assert.equal(repeated.review_verdict, 'PASS');
        assert.deepEqual(repeated.chain_attempts.map(({ tier, execution_status, skipped }) =>
          [tier, execution_status, skipped]), [[0, 'SKIPPED_KNOWN_STATE', true], [3, 'OK', false]]);
      } else {
        assert.equal(result.vendor_used, 'codex');
        assert.equal(result.review_tier, 1);
        assert.equal(result.execution_status, 'FAILED');
      }
    });
  }

  await t.test('deep review accepts bare JSON from sandboxed discovery and verification', async () => {
    process.env.AA_STATE = join(root, 'state-deep-review.json');
    const fixtureConfig = config([first]);
    fixtureConfig.agents['agy-discovery'] = { role: 'worker', chain: [second] };
    fixtureConfig.agents['codex-discovery'] = { role: 'worker', chain: [codexFallback] };
    fixtureConfig.agents.pm.delegates_to.push('agy-discovery', 'codex-discovery');
    writeFileSync(configPath, JSON.stringify(fixtureConfig));
    const aa = await loadAa();
    const finding = { id: 'f1', severity: 'LOW', file: 'fixture.mjs', line: 1,
      title: 'Fixture finding', failure_scenario: 'Fixture scenario', evidence: 'Fixture evidence' };
    globalThis.tosFixtureDispatch = entry => {
      const isAgy = entry.vendor === 'antigravity';
      const findings = !isAgy ? [] : entry.account_id === first.account_id
        ? [{ ...finding, status: 'rejected' }] : [finding];
      const json = JSON.stringify({ findings, verdict: 'PASS' });
      const stdout = isAgy ? json : `REVIEW_FINDINGS_JSON: ${json}\nPASS`;
      return { result: { code: 0, stdout, stderr: '' }, verdict: { verdict: 'OK' }, process_started: true,
        review_adapter: isAgy ? 'agy-plan-sandbox' : 'native', worktree: null, branch: null,
        diffInfo: { diff: '', files: [] }, rawTail: '' };
    };

    const result = await aa.handleToolCall('aa_review', {
      mode: 'deep', agents: ['worker', 'agy-discovery', 'codex-discovery'], author_vendor: 'codex',
      cwd: root, base_sha: 'HEAD', candidate_sha: 'HEAD',
    });
    assert.equal(result.execution_status, 'OK', JSON.stringify(result));
    assert.equal(result.review_verdict, 'PASS');
    assert.equal(result.deduped_finding_count, 1);
    assert.equal(result.findings[0]?.status, 'rejected');
    assert.equal(result.passes.filter(pass => pass.adapter === 'agy-plan-sandbox').length, 2);
  });
});
