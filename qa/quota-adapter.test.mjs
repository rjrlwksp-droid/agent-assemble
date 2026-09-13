import test from 'node:test';
import assert from 'node:assert/strict';
import { quotaState } from '../core/operating-model.mjs';
import { createTeamcodexQuotaProvider, mapStatusToTelemetry } from '../pm-relay/quota-adapter.mjs';
import { normalizeStatus } from '../quota-widget/server.mjs';

const names = ['codex-1', 'codex-2', 'codex-3', 'codex-4'];
const timestamp = (offset = -1_000) => Date.now() + offset;
const window = (mins, remaining = 100, checkedAt = timestamp()) => ({
  usedPercent: 100 - remaining,
  remainingPercent: remaining,
  windowDurationMins: mins,
  resetsAt: timestamp(3_600_000),
  checkedAt,
});
const ordinary = (remaining = 100, primaryAt = timestamp(), secondaryAt = timestamp(-2_000)) => ({
  primary: window(300, remaining, primaryAt),
  secondary: window(10080, remaining, secondaryAt),
  checkedAt: Math.min(primaryAt, secondaryAt),
  error: null,
});
const liveStatus = () => ({
  accounts: names.map((name, index) => ({
    name,
    enabled: true,
    status: index === 0 ? 'exhausted' : 'active',
    quota: { unified5h: null, unified7d: null },
  })),
  runtime: { workerPid: 1234 },
});
const liveQuota = () => ({
  checkedAt: timestamp(-2_000),
  accounts: names.map(name => ({
    name,
    ordinary: ordinary(),
    reserve: name === 'codex-4' ? {
      primary: window(10080, 93), secondary: null, checkedAt: timestamp(), error: null,
    } : null,
  })),
});

function providerFor(status = liveStatus(), quota = liveQuota()) {
  return createTeamcodexQuotaProvider({ fetchImpl: async url => {
    if (url === 'http://127.0.0.1:3457/teamcodex/status') return new Response(JSON.stringify(status));
    if (url === 'http://127.0.0.1:3457/teamcodex/quota/status') return new Response(JSON.stringify(quota));
    throw new Error(`unexpected URL: ${url}`);
  } });
}

test('live four-account shape maps only Ordinary 5h/week and preserves source window timestamps', async () => {
  const quota = liveQuota();
  const telemetry = await providerFor(liveStatus(), quota)();
  assert.deepEqual(Object.keys(telemetry), names);
  assert.equal(quotaState(telemetry['codex-1']).status, 'quota_exhausted');
  for (const id of ['codex-2', 'codex-3', 'codex-4']) {
    assert.equal(telemetry[id].remaining_5h, 100);
    assert.equal(telemetry[id].remaining_7d, 100);
    assert.equal(quotaState(telemetry[id]).status, 'healthy');
  }
  assert.equal(telemetry['codex-4'].remaining_7d, 100, 'Reserve 93% must not enter general telemetry');
  assert.equal(Date.parse(telemetry['codex-2'].observed_at), quota.accounts[1].ordinary.secondary.checkedAt);
});

test('stale per-window Ordinary data is not ready, even when the pool timestamp is fresh', async () => {
  const quota = liveQuota();
  quota.accounts[1].ordinary.primary.checkedAt = timestamp(-120_000);
  quota.accounts[1].ordinary.checkedAt = timestamp();
  const telemetry = await providerFor(liveStatus(), quota)();
  assert.ok(telemetry['codex-2']);
  assert.equal(Date.parse(telemetry['codex-2'].observed_at), quota.accounts[1].ordinary.primary.checkedAt);
  assert.equal(quotaState(telemetry['codex-2']).status, 'unavailable');
});

test('missing general or reserve-only data never becomes healthy general telemetry', async () => {
  const quota = liveQuota();
  quota.accounts[1].ordinary = null;
  quota.accounts[2].ordinary = { primary: null, secondary: null, checkedAt: timestamp(), error: 'unavailable' };
  quota.accounts[2].reserve = { primary: window(300, 100), secondary: window(10080, 93), checkedAt: timestamp(), error: null };
  const telemetry = await providerFor(liveStatus(), quota)();
  assert.equal(telemetry['codex-2'], undefined);
  assert.equal(telemetry['codex-3'], undefined);
});

test('malformed, duplicate, unavailable, or failed endpoint data fails closed', async () => {
  const duplicateStatus = liveStatus();
  duplicateStatus.accounts[1].name = 'Codex 1';
  assert.deepEqual(await providerFor(duplicateStatus)(), {});

  const duplicateQuota = liveQuota();
  duplicateQuota.accounts[1].name = 'Codex 1';
  assert.deepEqual(await providerFor(liveStatus(), duplicateQuota)(), {});

  assert.deepEqual(await providerFor(liveStatus(), { ...liveQuota(), ok: false })(), {});

  const unavailable = liveStatus();
  unavailable.accounts[1].status = 'unknown';
  assert.equal((await providerFor(unavailable)())['codex-2'], undefined);

  const failed = createTeamcodexQuotaProvider({ fetchImpl: async url => {
    if (url.endsWith('/teamcodex/status')) return new Response(JSON.stringify(liveStatus()));
    throw new Error('ECONNREFUSED');
  } });
  assert.deepEqual(await failed(), {});
});

test('wrong windows, future checks, and oversized responses cannot produce ready telemetry', async () => {
  for (const mutate of [
    quota => { quota.accounts[1].ordinary.primary.resetsAt = null; },
    quota => { quota.accounts[1].ordinary.secondary.resetsAt = timestamp(-1_000); },
    quota => { quota.accounts[1].ordinary.primary.resetsAt = 'bad-time'; },
    quota => { quota.accounts[1].ordinary.primary.windowDurationMins = 301; },
    quota => { quota.accounts[1].ordinary.secondary.checkedAt = timestamp(120_000); },
    quota => { quota.accounts[1].ordinary.primary.remainingPercent = '100'; },
    quota => { quota.accounts[1].ordinary.primary.usedPercent = 50; },
  ]) {
    const quota = liveQuota();
    mutate(quota);
    assert.equal((await providerFor(liveStatus(), quota)())['codex-2'], undefined);
  }
  const oversized = createTeamcodexQuotaProvider({ fetchImpl: async () => new Response(' '.repeat(65 * 1024)) });
  assert.deepEqual(await oversized(), {});
});

test('explicit legacy endpoint remains opt-in and requires its own source timestamp', async () => {
  const legacy = {
    timestamp: new Date(timestamp()).toISOString(),
    accounts: [{ name: 'codex-2', enabled: true, status: 'active', quota: { unified5h: 0.2, unified7d: 0.3 } }],
  };
  const run = payload => createTeamcodexQuotaProvider({
    upstream: 'http://127.0.0.1:3457/teamclaude/status',
    fetchImpl: async url => {
      assert.equal(url, 'http://127.0.0.1:3457/teamclaude/status');
      return new Response(JSON.stringify(payload));
    },
  })();
  const telemetry = await run(legacy);
  assert.equal(telemetry['codex-2'].remaining_5h, 80);
  assert.equal(telemetry['codex-2'].remaining_7d, 70);
  assert.deepEqual(await run({ ...legacy, timestamp: undefined }), {});
});

test('legacy mapping export retains the public telemetry shape', () => {
  const status = normalizeStatus({ accounts: [{ name: 'Codex 1', enabled: true, status: 'active', quota: { unified5h: 0.2, unified7d: 0.3 } }] });
  const telemetry = mapStatusToTelemetry(status, 'fixture');
  assert.deepEqual(Object.keys(telemetry['codex-1']).sort(), ['observed_at', 'remaining_5h', 'remaining_7d', 'source', 'status']);
});

test('constructor enforces exact loopback endpoint contracts', () => {
  assert.throws(() => createTeamcodexQuotaProvider({ upstream: 'http://example.com/teamcodex/status' }));
  assert.throws(() => createTeamcodexQuotaProvider({ upstream: 'http://127.0.0.1:3457/other' }));
  assert.throws(() => createTeamcodexQuotaProvider({ quotaUpstream: 'http://127.0.0.1:3457/teamcodex/quota/status?x=1' }));
  assert.throws(() => createTeamcodexQuotaProvider({ quotaUpstream: 'http://user:pass@127.0.0.1:3457/teamcodex/quota/status' }));
});
