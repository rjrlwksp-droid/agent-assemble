import test from 'node:test';
import assert from 'node:assert/strict';
import { quotaState } from '../core/operating-model.mjs';
import { createTeamcodexQuotaProvider, mapStatusToTelemetry } from '../pm-relay/quota-adapter.mjs';
import { normalizeStatus } from '../quota-widget/server.mjs';

const payload = () => ({
  currentAccount: 'Codex 1',
  switchThreshold: 20,
  accounts: [
    { name: 'Codex 1', status: 'active', enabled: true, priority: 1, quota: { unified5h: 0.3, unified7d: 0.4 } },
    { name: 'Codex 2', status: 'healthy', enabled: false, priority: 2, quota: { unified5h: 0.3, unified7d: 0.4 } },
    { name: 'Codex 3', status: 'error', enabled: true, priority: 3, quota: {} },
  ],
});

test('mapStatusToTelemetry only emits accounts with a real quota observation, never invents one', () => {
  const status = normalizeStatus(payload());
  const telemetry = mapStatusToTelemetry(status, 'test-source');
  assert.deepEqual(Object.keys(telemetry), ['codex-1', 'codex-3']);
  assert.equal(telemetry['codex-1'].source, 'test-source');
  assert.equal(telemetry['codex-1'].status, 'healthy');
  assert.equal(quotaState(telemetry['codex-1'], Date.now()).status, 'healthy');
});

test('mapStatusToTelemetry passes through an unrecognized upstream status safely to unavailable', () => {
  const status = normalizeStatus({ accounts: [{ name: 'Codex 2', status: 'cooldown', enabled: true, quota: { unified5h: 0.1, unified7d: 0.1 } }] });
  const telemetry = mapStatusToTelemetry(status, 'test-source');
  assert.equal(quotaState(telemetry['codex-2'], Date.now()).status, 'unavailable');
});

test('provider returns {} (never a fabricated observation) on connection failure, bad status, or malformed JSON', async () => {
  const refused = createTeamcodexQuotaProvider({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.deepEqual(await refused(), {});
  const serverError = createTeamcodexQuotaProvider({ fetchImpl: async () => new Response('', { status: 500 }) });
  assert.deepEqual(await serverError(), {});
  const malformed = createTeamcodexQuotaProvider({ fetchImpl: async () => new Response('not json', { status: 200 }) });
  assert.deepEqual(await malformed(), {});
});

test('provider maps a live loopback response end to end without a real network call', async () => {
  const provider = createTeamcodexQuotaProvider({
    fetchImpl: async (url) => {
      assert.equal(url, 'http://127.0.0.1:3457/teamclaude/status');
      return new Response(JSON.stringify(payload()), { status: 200 });
    },
  });
  const telemetry = await provider();
  assert.deepEqual(Object.keys(telemetry), ['codex-1', 'codex-3']);
  assert.equal(telemetry['codex-1'].source, 'teamcodex-status:http://127.0.0.1:3457/teamclaude/status');
});

test('createTeamcodexQuotaProvider rejects a non-loopback or off-schema upstream at construction, not per-request', () => {
  assert.throws(() => createTeamcodexQuotaProvider({ upstream: 'http://example.com/teamcodex/status' }));
  assert.throws(() => createTeamcodexQuotaProvider({ upstream: 'http://127.0.0.1:3457/other' }));
});

for (const [name, timestamp, age] of [
  ['stale source', new Date(Date.now() - 120_000).toISOString(), null],
  ['invalid source', 'invalid', null],
  ['future source', new Date(Date.now() + 120_000).toISOString(), null],
  ['HTTP cache age', undefined, '120'],
]) test('provider rejects freshness: ' + name, async () => {
  const p = payload();
  if (timestamp !== undefined) p.timestamp = timestamp;
  const telemetry = await createTeamcodexQuotaProvider({ fetchImpl: async () => new Response(JSON.stringify(p), { headers: age ? { age } : {} }) })();
  assert.equal(quotaState(telemetry['codex-1']).status, 'unavailable');
  if (timestamp && timestamp !== 'invalid') assert.equal(telemetry['codex-1'].observed_at, timestamp);
});

test('real status contract maps active utilization and throttled/exhausted without quota', async () => {
  const telemetry = await createTeamcodexQuotaProvider({ fetchImpl: async () => new Response(JSON.stringify({ accounts: [
    { name: 'codex-1', status: 'active', quota: { unified5h: 0.85, unified7d: 0.6 } },
    { name: 'codex-2', status: 'exhausted' },
    { name: 'codex-3', status: 'throttled' },
  ] })) })();
  assert.equal(quotaState(telemetry['codex-1']).remaining, 15);
  assert.equal(quotaState(telemetry['codex-2']).status, 'quota_exhausted');
  assert.equal(quotaState(telemetry['codex-3']).status, 'rate_limited');
});

test('unnamed accounts and explicit upstream failure never become routed telemetry', async () => {
  for (const p of [{ accounts: [{ status: 'active', quota: { unified5h: 0.2, unified7d: 0.3 } }] }, { ...payload(), ok: false }]) {
    assert.deepEqual(await createTeamcodexQuotaProvider({ fetchImpl: async () => new Response(JSON.stringify(p)) })(), {});
  }
});

test('UI fallback names cannot borrow an explicit account identity; duplicates fail closed', async () => {
  const real = { name: 'codex-1', status: 'active', quota: { unified5h: 0.2, unified7d: 0.3 } };
  const unnamed = { status: 'active', priority: 10, quota: { unified5h: 1, unified7d: 1 } };
  const run = accounts => createTeamcodexQuotaProvider({ fetchImpl: async () => new Response(JSON.stringify({ accounts })) })();
  const telemetry = await run([unnamed, real]);
  assert.equal(quotaState(telemetry['codex-1']).remaining, 70);
  assert.deepEqual(await run([real, { ...real, name: 'Codex 1' }]), {});
});
