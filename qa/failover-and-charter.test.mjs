import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  canFailoverAttempt,
  consumerFallbackBlock,
  isConsumerOAuth,
  isConsumerOAuthFailure,
  isConsumerRotationBlocked,
  normalizeVendor,
  resolveAccountLockKey,
} from '../core/failover-policy.mjs';
import { checkCharterDrift } from '../bridge/tools/check-charter-drift.mjs';

const consumer = { vendor: ' AGY ', account_id: 'first' };
const otherConsumer = { vendor: 'antigravity', account_id: 'second' };
const apiAccount = { ...otherConsumer, api_key_env: 'TEST_KEY_NAME' };
const rotationOptOut = { policy: { no_consumer_account_rotation: false } };
const luna = { vendor: 'codex', model: 'gpt-6.2-luna' };

test('vendor normalization and consumer OAuth failure classification', () => {
  for (const [input, expected] of [[' ChatGPT ', 'codex'], ['CLAUDE-CODE', 'claude'], [' AGY ', 'antigravity'], [' Other ', 'other'], [null, '']]) {
    assert.equal(normalizeVendor(input), expected);
  }
  assert.equal(isConsumerOAuth(consumer), true);
  assert.equal(isConsumerOAuth(apiAccount), false);
  assert.equal(isConsumerOAuth(null), false);
  for (const verdict of ['QUOTA_EXHAUSTED', 'RATE_LIMITED', 'DEAD', 'TOS_RECERT_REQUIRED']) {
    assert.equal(isConsumerOAuthFailure(consumer, verdict), true);
    assert.equal(isConsumerOAuthFailure(apiAccount, verdict), false);
  }
  assert.equal(isConsumerOAuthFailure(consumer, 'TIMEOUT'), false);
});

test('consumer rotation is blocked across accounts by default and never bypasses the TOS brake', () => {
  assert.equal(isConsumerRotationBlocked(consumer, otherConsumer, 'RATE_LIMITED'), true);
  assert.equal(isConsumerRotationBlocked(consumer, consumer, 'RATE_LIMITED'), false);
  assert.equal(isConsumerRotationBlocked({ vendor: 'agy' }, { vendor: 'agy', account_id: 'default' }, 'DEAD'), false);
  assert.equal(isConsumerRotationBlocked(consumer, otherConsumer, 'RATE_LIMITED', rotationOptOut), false);
  assert.equal(isConsumerRotationBlocked(apiAccount, otherConsumer, 'RATE_LIMITED'), false);
  assert.equal(isConsumerRotationBlocked(consumer, apiAccount, 'TOS_RECERT_REQUIRED'), false);
  assert.equal(isConsumerRotationBlocked(consumer, consumer, 'TOS_RECERT_REQUIRED', rotationOptOut), true);
});

test('consumer fallback reports the TOS brake before actor rotation', () => {
  const failure = { entry: consumer, verdict: 'QUOTA_EXHAUSTED' };
  assert.equal(consumerFallbackBlock(otherConsumer, true, failure), 'BLOCKED_TOS_BRAKE');
  assert.equal(consumerFallbackBlock(otherConsumer, false, failure), 'BLOCKED_CONSUMER_ROTATION');
  assert.equal(consumerFallbackBlock(otherConsumer, false, failure, rotationOptOut), null);
  assert.equal(consumerFallbackBlock(apiAccount, true, failure), null);
  assert.equal(consumerFallbackBlock(otherConsumer, false, null), null);
});

test('timeout failovers default to zero and opt-in retries honor the cap without burning Luna', () => {
  const attempt = { verdict: 'TIMEOUT' };
  const policy = { max_timeout_failovers: 1 };
  const capped = { allow: false, reason: 'TIMEOUT_FAILOVER_CAP_REACHED' };
  assert.deepEqual(canFailoverAttempt(attempt), capped);
  assert.deepEqual(canFailoverAttempt({ ...attempt, policy: { max_timeout_failovers: '1' } }), capped);
  assert.deepEqual(canFailoverAttempt({ ...attempt, policy }), { allow: true, reason: 'TIMEOUT_OPT_IN_RETRY' });
  assert.deepEqual(canFailoverAttempt({ ...attempt, policy, timeoutRetriesUsed: 1 }), capped);
  assert.deepEqual(canFailoverAttempt({ ...attempt, policy, nextEntry: luna }), { allow: false, reason: 'TIMEOUT_NO_LUNA_BURN' });
});

test('transient failovers default to one, honor explicit caps, and never burn Luna', () => {
  const attempt = { verdict: 'TRANSIENT' };
  const capped = { allow: false, reason: 'TRANSIENT_FAILOVER_CAP_REACHED' };
  assert.deepEqual(canFailoverAttempt(attempt), { allow: true, reason: 'TRANSIENT_BOUNDED_RETRY' });
  assert.deepEqual(canFailoverAttempt({ ...attempt, transientRetriesUsed: 1 }), capped);
  assert.deepEqual(canFailoverAttempt({ ...attempt, policy: { max_transient_failovers: 0 } }), capped);
  assert.deepEqual(canFailoverAttempt({ ...attempt, nextEntry: luna }), { allow: false, reason: 'TRANSIENT_NO_LUNA_BURN' });
});

test('managed failover accepts only quota verdicts', () => {
  for (const verdict of ['QUOTA_EXHAUSTED', 'RATE_LIMITED', 'DEAD', 'SILENT_BAIL', 'ACCOUNT_LOCKED', 'TOS_RECERT_REQUIRED']) {
    const allowed = { allow: true, reason: verdict };
    assert.deepEqual(canFailoverAttempt({ verdict }), allowed);
    assert.deepEqual(canFailoverAttempt({ verdict, managedRoute: true }),
      ['QUOTA_EXHAUSTED', 'RATE_LIMITED'].includes(verdict) ? allowed : { allow: false, reason: 'MANAGED_ROUTE_NON_QUOTA' });
  }
  assert.deepEqual(canFailoverAttempt({ verdict: 'TIMEOUT', managedRoute: true, policy: { max_timeout_failovers: 1 } }),
    { allow: false, reason: 'MANAGED_ROUTE_NON_QUOTA' });
  assert.deepEqual(canFailoverAttempt({ verdict: 'SUCCESS' }), { allow: false, reason: 'NON_FAILOVER_VERDICT' });
});

test('lock keys prefer trimmed named accounts and fall back to vendor and route identifiers', () => {
  assert.deepEqual(resolveAccountLockKey({ account_id: ' named ' }), { key: 'named', fallback: false });
  assert.deepEqual(resolveAccountLockKey({ vendor: 'chatgpt', account_pool: 'pool', transport: 'wsl' }, 'worker'),
    { key: '__unnamed:codex:pool', fallback: true });
  assert.deepEqual(resolveAccountLockKey({ vendor: 'agy', transport: 'local', account_id: ' ' }, 'worker'),
    { key: '__unnamed:antigravity:local', fallback: true });
  assert.deepEqual(resolveAccountLockKey({}, 'worker'), { key: '__unnamed:unknown:worker', fallback: true });
  assert.deepEqual(resolveAccountLockKey(), { key: '__unnamed:unknown:default', fallback: true });
});

test('charter drift checker passes matching fixtures and reports missing patterns and targets', (context) => {
  const dir = mkdtempSync(fileURLToPath(new URL('./.charter-drift-', import.meta.url)));
  const invariantsPath = join(dir, 'invariants.json');
  const pm = join(dir, 'pm.md');
  context.after(() => {
    unlinkSync(pm);
    unlinkSync(invariantsPath);
    rmdirSync(dir);
  });
  const targets = {
    'coder-charter': fileURLToPath(new URL('../bridge/charter/coder-charter.md', import.meta.url)),
    pm,
  };
  writeFileSync(invariantsPath, JSON.stringify({ version: 1, invariants: [
    { id: 'author_ne_reviewer', targets: ['coder-charter', 'pm'], required_patterns: ['검증자와 피검증자 분리|author != reviewer'] },
    { id: 'real_verification_output', targets: ['coder-charter', 'pm'], required_patterns: ['실제 출력|command output'] },
    { id: 'effort_ceiling_medium', targets: ['pm'], required_patterns: ['medium ceiling', 'Luna max'] },
  ] }));
  writeFileSync(pm, 'author != reviewer\ncommand output\nmedium ceiling\nLuna max\n');
  assert.deepEqual(checkCharterDrift({ invariantsPath, targets }), {
    ok: true,
    targets: ['coder-charter', 'pm'].map((target) => ({ target, ok: true, skipped: false, missing: [] })),
  });
  writeFileSync(pm, 'author != reviewer\ncommand output\nmedium ceiling\n');
  const drift = checkCharterDrift({ invariantsPath, targets });
  assert.equal(drift.ok, false);
  assert.deepEqual(drift.targets[1].missing, [{ invariant: 'effort_ceiling_medium', pattern: 'Luna max' }]);

  targets.pm = join(dir, 'missing.md');
  const skipped = checkCharterDrift({ invariantsPath, targets });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.targets[1].skipped, true);
  const required = checkCharterDrift({ invariantsPath, targets, requireAll: true });
  assert.equal(required.ok, false);
  assert.equal(required.targets[1].skipped, false);
});
