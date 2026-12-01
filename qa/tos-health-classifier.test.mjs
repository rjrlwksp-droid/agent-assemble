import assert from 'node:assert/strict';
import test from 'node:test';
import { buildErrorRegion, TOS_RECERT_RE } from '../adapters/error-classifier.mjs';
import { healthKey, QUARANTINE_TTL_MS, recordHealth } from '../core/account-health.mjs';

test('error region preserves 403, recertification, and suspension evidence but not prose, echo, or MCP noise', () => {
  const lines = ['HTTP/2 403', 'ERROR: Recertification required', 'WARN: Account has been suspended'];
  for (const line of lines) assert.match(line, TOS_RECERT_RE);
  assert.doesNotMatch('request id=403', TOS_RECERT_RE);
  const stderr = [
    'The article discusses recertification and HTTP/2 403.',
    'ERROR rmcp::transport::worker: account suspended',
    ...lines,
    'user',
    'recertification required',
  ].join('\n');
  assert.equal(buildErrorRegion('', stderr), lines.join('\n'));
  assert.equal(buildErrorRegion('', 'recertification required'), 'recertification required');
});

test('ToS evidence matches 403 status variants without matching partial words', () => {
  for (const line of ['status code 403', 'status_code=403', '403 Forbidden']) {
    assert.match(line, TOS_RECERT_RE);
    assert.equal(buildErrorRegion('', line), line);
  }
  for (const line of ['incomplete verification', 'substatus: 403']) {
    assert.doesNotMatch(line, TOS_RECERT_RE);
    assert.equal(buildErrorRegion('', line), '');
  }
});

const now = Date.parse('2026-12-01T00:00:00Z');
const entry = { vendor: 'codex', account_id: 'test-account', model: 'sol' };
const key = healthKey(entry, 'account');
const tos = { entry, scope: 'model_family', verdict: 'TOS_RECERT_REQUIRED', resetHint: '1 minute', now };
const ok = { entry: { ...entry, model: 'luna' }, verdict: 'OK', now: now + 1_000 };

test('ToS verdict records a seven-day account quarantine that only explicit OK clearance removes', () => {
  const state = {};
  recordHealth(state, { ...tos, processStarted: false });
  assert.deepEqual(state.account_health, {});
  recordHealth(state, tos);
  const row = state.account_health[key];
  assert.equal(QUARANTINE_TTL_MS, 7 * 24 * 60 * 60_000);
  assert.equal(row.verdict, 'TOS_RECERT_REQUIRED');
  assert.equal(row.scope, 'account');
  assert.equal(row.family, null);
  assert.equal(row.kind, 'tos_quarantine');
  assert.equal(row.quarantined, true);
  assert.equal(row.expires_at, '2026-12-08T00:00:00.000Z');
  assert.equal(row.reset_at, null);

  recordHealth(state, ok);
  assert.equal(state.account_health[key], row);
  recordHealth(state, { ...ok, clearQuarantine: false });
  assert.equal(state.account_health[key], row);
  recordHealth(state, { ...ok, clearQuarantine: true });
  assert.equal(Object.hasOwn(state.account_health, key), false);
});

test('DEAD and account quota verdicts do not overwrite active ToS quarantine', () => {
  for (const verdict of ['DEAD', 'QUOTA_EXHAUSTED']) {
    const state = {};
    recordHealth(state, tos);
    const row = state.account_health[key];
    const followup = { entry, scope: 'account', verdict };
    recordHealth(state, { ...followup, now: now + 1_000 });
    assert.equal(state.account_health[key], row);
    assert.equal(row.expires_at, '2026-12-08T00:00:00.000Z');
    recordHealth(state, { ...followup, now: now + QUARANTINE_TTL_MS });
    assert.equal(state.account_health[key].verdict, verdict);
  }
});

test('OK requires boolean true to clear either quarantine marker on its own', () => {
  for (const marker of [{ quarantined: true }, { kind: 'tos_quarantine' }]) {
    const row = { provider: 'codex', pool: 'direct', account: entry.account_id, scope: 'account', ...marker };
    const state = { account_health: { [key]: row } };
    recordHealth(state, { ...ok, clearQuarantine: 'true' });
    assert.equal(state.account_health[key], row);
    recordHealth(state, { ...ok, clearQuarantine: true });
    assert.equal(Object.hasOwn(state.account_health, key), false);
  }
});
