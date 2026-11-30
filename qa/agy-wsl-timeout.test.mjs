import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildWslSpawnArgs, classifyAgy, computeWslHostWallMs, normalizeWslResult } from '../adapters/agy.mjs';

const wsl = { wslDistro: 'Ubuntu-24.04', worktree: 'C:\\work tree', wslBin: '/home/ubuntu/.local/bin/agy' };
const wslPrefix = (user) => ['-d', wsl.wslDistro, '-u', user, '--cd', wsl.worktree, '-e'];
const timeoutPrefix = ['timeout', '--kill-after=10s', '--signal=TERM'];

test('buildWslSpawnArgs skips the timeout when disabled or invalid', () => {
  for (const wallMs of [0, NaN]) {
    assert.deepEqual(buildWslSpawnArgs({ ...wsl, wallMs }), [...wslPrefix('ubuntu'), wsl.wslBin]);
  }
});

test('buildWslSpawnArgs defaults, coerces and rounds up timeout seconds', () => {
  const agyArgs = ['-p', 'prompt with spaces', '--model', 'model-a'];
  for (const [wallMs, duration] of [['10000', '10s'], [undefined, '900s'], [1001, '2s']]) {
    assert.deepEqual(buildWslSpawnArgs({ ...wsl, wallMs, wslUser: 'worker', agyArgs }), [
      ...wslPrefix('worker'), ...timeoutPrefix, duration, wsl.wslBin, ...agyArgs,
    ]);
  }
});

test('computeWslHostWallMs adds grace only for enabled deadlines', () => {
  for (const [wallMs, expected] of [[0, 0], [NaN, 0], [undefined, 915_000], ['10000', 25_000]]) {
    assert.equal(computeWslHostWallMs(wallMs), expected);
  }
});

test('normalizeWslResult marks 124 and numeric 137 at or beyond the threshold', () => {
  for (const [code, ms] of [[124, 500], [137, 9000], [137, 10_000]]) {
    const result = { code, ms, timedOut: false };
    assert.deepEqual(normalizeWslResult(result, true, '10000'), { ...result, timedOut: true });
    assert.equal(result.timedOut, false);
  }
});

test('normalizeWslResult preserves early OOM, disabled deadlines and native results', () => {
  const earlyOom = { code: 137, ms: 500, timedOut: false };
  const stringMs = { code: 137, ms: '10000' };
  assert.strictEqual(normalizeWslResult(earlyOom, true, 10_000), earlyOom);
  assert.strictEqual(normalizeWslResult(stringMs, true, 10_000), stringMs);
  for (const code of [124, 137]) {
    const result = { code, ms: 10_000 };
    assert.strictEqual(normalizeWslResult(result, true, 0), result);
    assert.strictEqual(normalizeWslResult(result, true, NaN), result);
    assert.strictEqual(normalizeWslResult(result, false, 10_000), result);
  }
});

test('classifyAgy reports wall-timeout without misclassifying early OOM', () => {
  const diffInfo = { diff: '', files: [] };
  for (const [code, ms, verdict, reason] of [
    [124, 10_000, 'TIMEOUT', 'agy wall-timeout'],
    [137, 9000, 'TIMEOUT', 'agy wall-timeout'],
    [137, 500, 'FAILED', 'agy exit 137'],
  ]) {
    const result = { code, ms, stdout: '', stderr: '', timedOut: false, idleTimedOut: false };
    assert.deepEqual(classifyAgy(normalizeWslResult(result, true, 10_000), diffInfo), {
      verdict, reason, reset_hint: null,
    });
  }
});
