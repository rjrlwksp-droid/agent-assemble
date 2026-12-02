import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, linkSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyBucket, formatStatusLine, mergeStatuslinePayload, normalizeWindow,
  processStatuslineInput, toRemainingPercent,
} from '../quota-widget/agy-statusline.mjs';
import { normalizePercentage, readAntigravitySnapshot } from '../quota-widget/server.mjs';

const script = fileURLToPath(new URL('../quota-widget/agy-statusline.mjs', import.meta.url));
const now = '2026-12-02T04:00:00.000Z';
const unknownLine = 'AG2 [Gem 5h/Wk: ?%/?% | Cla 5h/Wk: ?%/?%]';

function fixture(testContext) {
  const parent = realpathSync(fileURLToPath(new URL('./', import.meta.url)));
  const directory = mkdtempSync(join(parent, '.agy-\ud55c\uae00 space-'));
  testContext.after(() => {
    assert.equal(dirname(realpathSync(directory)), parent);
    rmSync(directory, { recursive: true });
  });
  return { directory, path: join(directory, 'nested', 'snapshot.json') };
}

function invoke(path, input, command = process.execPath, args = [script], cwd) {
  const result = spawnSync(command, args, {
    cwd, input, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, AGY_QUOTA_SNAPSHOT_PATH: path },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout.replace(/\r\n/g, '\n');
}

test('classifies recognized models and window aliases, ignoring unknown buckets', () => {
  for (const model of ['claude', 'Anthropic', 'GPT', 'opus', 'sonnet']) {
    assert.deepEqual(classifyBucket(`${model}-7d`), { group: 'claude', window: 'weekly' });
  }
  for (const model of ['gemini', 'gem', 'flash', 'pro', 'neon', 'carbon', 'argon', 'hydrogen']) {
    for (const window of ['5h', 'five', 'hour', 'short']) {
      assert.deepEqual(classifyBucket(`${model}_${window}`), { group: 'gemini', window: 'fiveHour' });
    }
  }
  assert.equal(classifyBucket('unknown-5h'), null);
});

test('classifies third-party buckets without matching 3p inside an alphanumeric token', () => {
  for (const key of ['3p-5h', 'third_party_5h', 'quota-3P-short']) {
    assert.deepEqual(classifyBucket(key), { group: 'claude', window: 'fiveHour' });
  }
  for (const key of ['3p-weekly', 'third-party-weekly', 'thirdparty']) {
    assert.deepEqual(classifyBucket(key), { group: 'claude', window: 'weekly' });
  }
  for (const key of ['foo3pbar', 'v3preview']) assert.equal(classifyBucket(key), null);
});

test('handles fraction, percent, amount and used fields without coercing invalid values', () => {
  for (const [bucket, expected] of [
    [{ remaining_fraction: 0.008 }, 0.8], [{ remaining_fraction: 1 }, 100],
    [{ remaining_fraction: 12.345 }, 12.35], [{ remaining_percent: 1 }, 1],
    [{ remaining_amount: 0.34 }, 34], [{ remaining_amount: 43 }, 43],
    [{ used_fraction: 0.12 }, 88], [{ used_percent: 1 }, 99],
    [{ remaining_fraction: false, remaining_percent: 0, used_percent: 5 }, 0],
  ]) assert.equal(toRemainingPercent(bucket), expected);
  for (const invalid of [true, false, NaN, Infinity, -1, 101, '20', null]) {
    assert.equal(toRemainingPercent({ remaining_percent: invalid }), null);
  }
});

test('uses the first valid reset alias or a positive relative reset', () => {
  const reset = '2026-12-02T05:00:00.000Z';
  for (const field of ['reset_time', 'resets_at', 'resetsAt']) {
    assert.deepEqual(normalizeWindow({ remaining_percent: 1, [field]: reset, reset_in_seconds: 1 }, now), {
      remainingPercent: 1, usedPercent: 99, resetsAt: reset, observedAt: now,
    });
  }
  assert.equal(normalizeWindow({ remaining_percent: 1, reset_time: 'invalid', reset_in_seconds: 3600 }, now).resetsAt, reset);
  assert.equal(normalizeWindow({ remaining_percent: 1, reset_in_seconds: '3600' }, now).resetsAt, null);
});

test('merges valid groups and discards corrupt group strings and arrays', () => {
  const previous = { remainingPercent: 18, observedAt: '2026-12-01T04:00:00.000Z' };
  const payload = { quota: { 'gemini-5h': { remaining_percent: 44 }, 'unknown-5h': { remaining_percent: 50 } } };
  const existing = { groups: { gemini: { weekly: previous }, claude: { fiveHour: previous } } };
  const snapshot = mergeStatuslinePayload(payload, existing, now);
  assert.equal(snapshot.groups.gemini.fiveHour.remainingPercent, 44);
  assert.equal(snapshot.groups.gemini.updatedAt, now);
  assert.deepEqual(snapshot.groups.gemini.weekly, previous);
  assert.deepEqual(snapshot.groups.claude.fiveHour, previous);
  assert.deepEqual(Object.keys(existing.groups.gemini), ['weekly']);
  const clean = mergeStatuslinePayload(payload, {}, now);
  for (const corrupt of [{ groups: 'bad' }, { groups: { gemini: 'bad' } }, { groups: { gemini: ['bad'] } }, { groups: ['bad'] }]) {
    assert.deepEqual(mergeStatuslinePayload(payload, corrupt, now), clean);
  }
  for (const invalid of [true, -1, 101, '45']) {
    assert.equal(formatStatusLine({}, { context_window: { used_percentage: invalid } }), unknownLine);
  }
  assert.equal(processStatuslineInput('[]', {}, now), null);
});

test('parses quota JSON prefixed with a UTF-8 BOM', () => {
  const payload = { quota: { 'gemini-5h': { remaining_percent: 44 } } };
  const result = processStatuslineInput('\uFEFF' + JSON.stringify(payload), {}, now);
  assert.equal(result?.statusLine, 'AG2 [Gem 5h/Wk: 44%/?% | Cla 5h/Wk: ?%/?%]');
});

test('third-party statusline input populates both AG2 Cla quota windows', testContext => {
  const { directory } = fixture(testContext);
  const path = join(directory, 'snapshot.json');
  const { snapshot, statusLine } = processStatuslineInput(JSON.stringify({ quota: {
    '3p-5h': { remaining_percent: 37 }, '3p-weekly': { remaining_percent: 82 },
  } }), {}, now);
  assert.equal(statusLine, 'AG2 [Gem 5h/Wk: ?%/?% | Cla 5h/Wk: 37%/82%]');
  writeFileSync(path, JSON.stringify(snapshot));
  const { pools } = readAntigravitySnapshot(path, Date.parse(now), join(directory, 'absent.json'), []);
  const pool = pools.find(pool => pool.accountId === 'agy2-claude');
  assert.equal(pool?.name, 'AG2 Cla');
  assert.equal(pool.quota.unified5h, 37);
  assert.equal(pool.quota.unified7d, 82);
});

test('epoch reset sentinels preserve 100% remaining in statusline input', () => {
  for (const reset_time of ['1970-01-01T00:00:00Z', 0]) {
    const bucket = { remaining_percent: 100, reset_time };
    const expected = { remainingPercent: 100, usedPercent: 0, resetsAt: null, observedAt: now };
    assert.deepEqual(normalizeWindow(bucket, now), expected);
    const { snapshot } = processStatuslineInput(JSON.stringify({ quota: { '3p-5h': bucket } }), {}, now);
    assert.deepEqual(snapshot.groups.claude.fiveHour, expected);
  }
});

test('snapshot reader preserves quota for epoch resets but expires real past resets', testContext => {
  const { directory } = fixture(testContext);
  const path = join(directory, 'snapshot.json');
  const past = '2026-01-01T00:00:00.000Z';
  for (const [resetsAt, expectedRemaining, expectedReset] of [
    ['1970-01-01T00:00:00.000Z', 100, null],
    [past, null, past],
  ]) {
    writeFileSync(path, JSON.stringify({
      updatedAt: now,
      groups: { claude: { fiveHour: { remainingPercent: 100, resetsAt } } },
    }));
    const { pools } = readAntigravitySnapshot(path, Date.parse(now), join(directory, 'absent.json'), []);
    const { quota } = pools.find(pool => pool.accountId === 'agy2-claude');
    assert.equal(quota.unified5h, expectedRemaining);
    assert.equal(quota.unified5hReset, expectedReset);
  }
});

test('CLI runs from a lowercase Windows drive letter', { skip: process.platform !== 'win32' }, testContext => {
  const { path } = fixture(testContext);
  const lowercaseDriveScript = script.replace(/^[A-Z]:/i, drive => drive.toLowerCase());
  assert.match(lowercaseDriveScript, /^[a-z]:/);
  assert.equal(invoke(path, '{}', process.execPath, [lowercaseDriveScript]), `${unknownLine}\n`);
});

test('CLI atomically replaces snapshots and the server preserves 1% and 0.8%', testContext => {
  const { path, directory } = fixture(testContext);
  assert.equal(invoke(path, '{}'), `${unknownLine}\n`);
  const previousPath = join(directory, 'previous.json');
  linkSync(path, previousPath);
  const previousBytes = readFileSync(previousPath, 'utf8');
  assert.equal(invoke(path, JSON.stringify({
    quota: { 'gemini-5h': { remaining_percent: 1 }, 'gemini-weekly': { remaining_fraction: 0.008 } },
    context_window: { used_percentage: 62 }, model: 'Gemini',
  })), 'AG2 [Gem 5h/Wk: 1%/0.8% | Cla 5h/Wk: ?%/?%] | Ctx: 62%\n');
  assert.equal(readFileSync(previousPath, 'utf8'), previousBytes);
  assert.deepEqual(readdirSync(dirname(path)), ['snapshot.json']);
  const snapshot = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(snapshot.schema, 1);
  assert.equal(snapshot.source, 'antigravity-win-cli-statusline');
  assert.equal(snapshot.groups.gemini.fiveHour.observedAt, snapshot.updatedAt);
  const { pools } = readAntigravitySnapshot(path, Date.parse(snapshot.updatedAt), join(directory, 'absent.json'), []);
  const { quota } = pools.find(pool => pool.accountId === 'agy2-gemini');
  assert.equal(quota.unified5h, 1);
  assert.equal(quota.unified7d, 0.8);
  assert.equal(normalizePercentage(1), 100);
});

test('CLI handles partial payloads and silently ignores malformed, truncated and empty input', testContext => {
  const { path } = fixture(testContext);
  assert.equal(invoke(path, '{"quota":{"sonnet_short":{"used_percent":22}}}'),
    'AG2 [Gem 5h/Wk: ?%/?% | Cla 5h/Wk: 78%/?%]\n');
  const bytes = readFileSync(path, 'utf8');
  for (const input of ['not json', '{"quota":', '', 'null']) assert.equal(invoke(path, input), '');
  assert.equal(readFileSync(path, 'utf8'), bytes);
});

test('Windows CMD wrapper runs from a Korean path containing spaces', { skip: process.platform !== 'win32' }, testContext => {
  const { directory, path } = fixture(testContext);
  const wrapper = 'agy-statusline.cmd';
  copyFileSync(script, join(directory, 'agy-statusline.mjs'));
  copyFileSync(join(dirname(script), wrapper), join(directory, wrapper));
  assert.equal(invoke(path, '{}', process.env.ComSpec || 'cmd.exe', ['/d', '/c', wrapper], directory), `${unknownLine}\n`);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).schema, 1);
});
