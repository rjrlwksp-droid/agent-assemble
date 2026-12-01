import assert from 'node:assert/strict';
import test from 'node:test';
import { healthKey, recordHealth } from '../core/account-health.mjs';
import { buildCandidateSchedule } from '../core/candidate-scheduler.mjs';

const now = Date.parse('2026-12-01T00:00:00Z');
const ordinary = { vendor: 'codex', account_pool: 'teamcodex', account_id: 'codex-1', model: 'gpt-6.2-sol' };
const reserve = { ...ordinary, model: 'gpt-6-luna' };
const successor = { ...ordinary, account_id: 'codex-2' };
const agy = { vendor: 'antigravity', account_id: 'agy-1', model: 'gemini-flash' };
const pmAgy = { ...agy, account_id: 'agy-2' };
const worker = (...chain) => ({ role: 'worker', chain });
const agents = {
  'worker-1': worker(ordinary, reserve),
  'worker-2': worker(successor),
  'worker-3': worker(pmAgy),
  'worker-4': worker({ ...pmAgy, model: 'gemini-pro' }),
  'worker-5': worker(agy),
  'worker-6': worker({ ...agy, model: 'gemini-pro' }),
};
const sample = (remaining, age = 0) => ({
  source: 'fixture', status: 'healthy', observed_at: new Date(now - age).toISOString(),
  remaining_5h: remaining, remaining_7d: 80,
});
const schedule = (options = {}) => buildCandidateSchedule({
  requestedAgent: 'worker-1', requestedChain: agents['worker-1'].chain, agents, now, ...options,
});
const fallbackAgents = (plan) => plan.candidates.filter(entry => entry.candidate_origin === 'cross_provider_fallback')
  .map(entry => entry.candidate_agent);

test('fresh exhausted Codex quota skips ordinary tier, not Luna or a healthy successor', () => {
  const telemetry = { 'codex-1': sample(0), 'codex-2': sample(50) };
  const plan = schedule({ telemetry });
  assert.deepEqual(plan.candidates.map(entry => [entry.account_id, entry.model, entry.candidate_tier, entry.candidate_origin]), [
    ['codex-1', reserve.model, 1, 'requested_chain'],
    ['codex-2', successor.model, 0, 'registered_successor'],
  ]);
  assert.deepEqual(plan.exclusions, [{ agent: 'worker-1', tier: 0, reason: 'fresh telemetry quota_exhausted' }]);
  assert.equal(schedule({ telemetry, skipExhaustedRequested: false }).candidates[0].model, ordinary.model);
  const chained = schedule({ telemetry, requestedTier: 3, requestedChain: [reserve, ordinary] });
  assert.deepEqual(chained.exclusions, [{ agent: 'worker-1', tier: 4, reason: 'fresh telemetry quota_exhausted' }]);
});

test('missing or older than 60s quota telemetry does not proactively skip Codex', () => {
  for (const telemetry of [{}, { 'codex-1': sample(0, 60_001) }]) {
    const plan = schedule({ telemetry });
    assert.equal(plan.candidates[0].model, ordinary.model);
    assert.equal(plan.candidates[0].candidate_origin, 'requested');
    assert.deepEqual(plan.exclusions, []);
  }
});

test('opt-in cross-provider fallback follows Codex successors and deduplicates accounts', () => {
  for (const pmExclusion of [{ pmAccountIds: ['agy-2'], activePmAccount: 'codex-4' },
    { primaryPmAccount: 'agy-2' }, { activePmAccount: 'agy-2' }]) {
    const plan = schedule({ allowCrossProviderFailover: true, ...pmExclusion });
    assert.deepEqual(plan.candidates.map(entry => [entry.candidate_agent, entry.candidate_origin, entry.successor_order]), [
      ['worker-1', 'requested', 0], ['worker-1', 'requested_chain', 1],
      ['worker-2', 'registered_successor', 2], ['worker-5', 'cross_provider_fallback', 3],
    ]);
  }
});

test('cross-provider fallback rejects active unavailable health according to its scope', () => {
  const options = { allowCrossProviderFailover: true, primaryPmAccount: 'agy-2' };
  for (const [verdict, scope, expected] of [
    ['TOS_RECERT_REQUIRED', undefined, []],
    ['DEAD', undefined, []],
    ['QUOTA_EXHAUSTED', 'account', []],
    ['QUOTA_EXHAUSTED', 'model_family', ['worker-6']],
  ]) {
    const state = {};
    recordHealth(state, { entry: agy, scope, verdict, now });
    const persistedScope = scope ?? 'account';
    assert.equal(state.account_health[healthKey(agy, persistedScope)]?.verdict, verdict);
    assert.deepEqual(fallbackAgents(schedule({ ...options, state })), expected, `${verdict} (${persistedScope})`);
  }
  for (const verdict of ['QUARANTINED', 'SUNSET', 'COOLDOWN']) {
    const state = { account_health: { [healthKey(agy, 'account')]: { verdict, expires_at: new Date(now + 1).toISOString() } } };
    assert.deepEqual(fallbackAgents(schedule({ ...options, state })), []);
    assert.deepEqual(fallbackAgents(schedule({ ...options, state, now: now + 1 })), ['worker-5']);
  }
});

test('ineligible cross-provider workers and tiers leave room for an eligible tier on the same account', () => {
  const plan = schedule({ allowCrossProviderFailover: true, agents: {
    ...agents,
    pm: { role: 'pm', chain: [agy] },
    orchestrator: { role: 'orchestrator', chain: [agy] },
    'worker-3': { ...worker(pmAgy), review_only: true },
    'worker-4': { ...worker(pmAgy), enabled: false },
    'worker-5': worker({ ...agy, shares_pm_quota: true }, { ...agy, sunset: true }, { ...agy, sunset_after: new Date(now).toISOString() }, { ...agy, disabled: true }),
  } });
  assert.deepEqual(fallbackAgents(plan), ['worker-6']);
});

test('cross-provider fallback is not added without opt-in or when a route is pinned', () => {
  assert.deepEqual(fallbackAgents(schedule()), []);
  for (const restriction of [{ explicitVendor: 'codex' }, { explicitModel: ordinary.model },
    { singleTierOnly: true }, { requestedAgent: 'worker-5', requestedChain: [agy] }]) {
    assert.deepEqual(fallbackAgents(schedule({ allowCrossProviderFailover: true, ...restriction })), []);
  }
});
