import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { readAntigravitySnapshot, readTosQuarantineAlerts, startServer } from './server.mjs';

const now = Date.now();
const observed_at = new Date(now - 1000).toISOString();
const expires_at = new Date(now + 3600000).toISOString();
const active = { provider: 'antigravity', account: 'agy-1', reason: 'Recertify', observed_at, expires_at };

function fixture(context) {
  const dir = mkdtempSync(join(process.cwd(), '.tos-quarantine-'));
  const paths = {
    AA_STATE: join(dir, '.aa-state.json'),
    AGY_QUOTA_SNAPSHOT_PATH: join(dir, 'agy2.json'),
    AGY_WSL_QUOTA_SNAPSHOT_PATH: join(dir, 'agy1.json'),
  };
  const previous = Object.fromEntries(Object.keys(paths).map(key => [key, process.env[key]]));
  Object.assign(process.env, paths);
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  });
  return paths;
}

test('returns no quarantine alerts for missing or invalid state', context => {
  const { AA_STATE } = fixture(context);
  assert.deepEqual(readTosQuarantineAlerts(AA_STATE, now), []);
  writeFileSync(AA_STATE, '{');
  assert.deepEqual(readTosQuarantineAlerts(AA_STATE, now), []);
});

test('returns only active TOS quarantine records and normalizes optional fields', context => {
  const { AA_STATE } = fixture(context);
  writeFileSync(AA_STATE, JSON.stringify({ account_health: {
    malformed: { ...active, kind: 'tos_quarantine', expires_at: {} },
    coercionTrap: { ...active, kind: 'tos_quarantine', expires_at: { toString: null, valueOf: null } },
    active: { ...active, verdict: 'TOS_RECERT_REQUIRED' },
    expired: { ...active, verdict: 'TOS_RECERT_REQUIRED', expires_at: new Date(now - 1).toISOString() },
    boundary: { ...active, kind: 'tos_quarantine', expires_at: new Date(now).toISOString() },
    invalidDate: { ...active, kind: 'tos_quarantine', expires_at: 'invalid' },
    quota: { ...active, verdict: 'QUOTA_EXHAUSTED' },
    kind: { kind: 'tos_quarantine', provider: 1, account: {}, reason: false, expires_at },
  } }));
  assert.deepEqual(readTosQuarantineAlerts(AA_STATE, now), [
    active,
    { provider: null, account: null, reason: null, observed_at: null, expires_at },
  ]);
});

test('marks only pools with an active Antigravity quarantine', context => {
  const { AA_STATE } = fixture(context);
  const codex = { ...active, provider: 'codex' };
  writeFileSync(AA_STATE, JSON.stringify({ account_health: { codex: { ...codex, kind: 'tos_quarantine' } } }));
  const snapshot = readAntigravitySnapshot(undefined, now);
  assert.deepEqual(snapshot.tosQuarantine, [codex]);
  assert.ok(snapshot.pools.every(pool => !Object.hasOwn(pool, 'quarantined') && !Object.hasOwn(pool, 'quarantineReason')));

  const agy1 = { ...active, provider: 'Antigravity' };
  const agy2 = { ...active, account: 'agy-2', reason: 'Renew terms' };
  for (const [alert, prefix] of [[agy1, 'agy1-'], [agy2, 'agy2-']]) {
    writeFileSync(AA_STATE, JSON.stringify({ account_health: {
      codex: { ...codex, kind: 'tos_quarantine' },
      agy: { ...alert, kind: 'tos_quarantine' },
    } }));
    assert.deepEqual(readAntigravitySnapshot(undefined, now), {
      ...snapshot,
      tosQuarantine: [codex, alert],
      pools: snapshot.pools.map(pool => pool.accountId.startsWith(prefix)
        ? { ...pool, quarantined: true, quarantineReason: alert.reason }
        : pool),
    });
  }
});

test('preserves AGY snapshots and HTTP status without quarantine', async context => {
  const paths = fixture(context);
  writeFileSync(paths.AA_STATE, JSON.stringify({ account_health: {} }));
  const group = remainingPercent => ({
    updatedAt: observed_at,
    fiveHour: { remainingPercent, resetsAt: expires_at },
    weekly: { remainingPercent: remainingPercent + 1, resetsAt: expires_at },
  });
  const older = new Date(now - 2000).toISOString();
  writeFileSync(paths.AGY_WSL_QUOTA_SNAPSHOT_PATH, JSON.stringify({
    updatedAt: observed_at, source: 'wsl-source', groups: { gemini: group(31), claude: group(42) },
  }));
  writeFileSync(paths.AGY_QUOTA_SNAPSHOT_PATH, JSON.stringify({
    updatedAt: older, source: 'windows-source', groups: { gemini: group(53), claude: group(64) },
  }));

  const snapshot = readAntigravitySnapshot(undefined, now);
  assert.equal(snapshot.checkedAt, observed_at);
  assert.equal(snapshot.source, 'windows-source');
  assert.deepEqual(snapshot.tosQuarantine, []);
  assert.deepEqual(snapshot.pools.map(pool => pool.accountId), ['agy1-gemini', 'agy1-claude', 'agy2-gemini', 'agy2-claude']);
  for (const [index, pool] of snapshot.pools.entries()) {
    const percent = [31, 42, 53, 64][index];
    assert.deepEqual(pool.quota, {
      unified5h: percent, unified7d: percent + 1, unified5hReset: expires_at, unified7dReset: expires_at,
    });
    assert.equal(pool.status, 'active');
    assert.equal(pool.quotaAvailable, true);
    assert.equal(pool.error, null);
    assert.equal(Object.hasOwn(pool, 'quarantined'), false);
    assert.equal(Object.hasOwn(pool, 'quarantineReason'), false);
  }

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ ok: true, accounts: [] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  context.after(() => new Promise(resolve => upstream.close(resolve)));
  const { server, url } = await startServer({
    port: 0, upstream: `http://127.0.0.1:${upstream.address().port}/teamclaude/status`, slotManager: {},
  });
  context.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(new URL('/api/status', url));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).antigravity, snapshot);
});
