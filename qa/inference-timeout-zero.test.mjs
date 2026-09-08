import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAgyArgv,
  supportsAgyEffort,
  AGY_PRINT_TIMEOUT,
  AGY_IDLE_MS,
  runProc,
} from '../adapters/agy.mjs';

test('inference timeout defaults and agy print-timeout 24h fallback', () => {
  // Unset or 0 AA_AGY_PRINT_TIMEOUT maps to 24h to avoid agy CLI instant exit code 1
  assert.equal(AGY_PRINT_TIMEOUT, '24h');
  assert.equal(AGY_IDLE_MS, 0);
});

test('supportsAgyEffort model capability guard fails closed on unknown models', () => {
  assert.equal(supportsAgyEffort('Gemini 3.6 Flash'), false);
  assert.equal(supportsAgyEffort('Gemini 3.5 Pro'), false);
  assert.equal(supportsAgyEffort('Claude Sonnet 3.7'), false);
  assert.equal(supportsAgyEffort('claude-3-5-sonnet'), false);
  assert.equal(supportsAgyEffort('GPT-4o'), true);
  assert.equal(supportsAgyEffort('codex-3'), true);
  assert.equal(supportsAgyEffort('o1-mini'), true);
  assert.equal(supportsAgyEffort('o3-mini'), true);
  assert.equal(supportsAgyEffort('terra'), true);
  // Unknown or unobservable models (e.g. unknownGPT4o) return false (fail closed)
  assert.equal(supportsAgyEffort('unknownGPT4o'), false);
  assert.equal(supportsAgyEffort('unknown-model'), false);
  assert.equal(supportsAgyEffort('unknown'), false);
  assert.equal(supportsAgyEffort(''), false);
  assert.equal(supportsAgyEffort(null), false);
  assert.equal(supportsAgyEffort(undefined), false);
});

test('buildAgyArgv respects capability guard and print-timeout', () => {
  const wt = 'C:\\tmp\\wt';

  // Gemini model -> no --effort flag in argv
  const gemArgv = buildAgyArgv({ cliModel: 'Gemini 3.6 Flash', effort: 'high' }, 'hello', wt);
  assert.deepEqual(gemArgv, [
    '--dangerously-skip-permissions',
    '--add-dir', wt,
    '--model', 'Gemini 3.6 Flash',
    '--print-timeout', '24h',
    '-p', 'hello',
  ]);
  assert.equal(gemArgv.includes('--effort'), false);

  // Claude model -> no --effort flag in argv
  const claArgv = buildAgyArgv({ cliModel: 'Claude Sonnet 3.7', effort: 'medium' }, 'hello', wt);
  assert.equal(claArgv.includes('--effort'), false);

  // Unknown model -> no --effort flag in argv (unsupported/unobservable)
  const unkArgv = buildAgyArgv({ cliModel: 'unknownGPT4o', effort: 'high' }, 'hello', wt);
  assert.equal(unkArgv.includes('--effort'), false);

  // GPT model -> includes --effort flag in argv
  const gptArgv = buildAgyArgv({ cliModel: 'GPT-4o', effort: 'high' }, 'hello', wt);
  assert.deepEqual(gptArgv, [
    '--dangerously-skip-permissions',
    '--add-dir', wt,
    '--model', 'GPT-4o',
    '--print-timeout', '24h',
    '-p', 'hello',
    '--effort', 'medium', // capped/normalized
  ]);

  // Invalid effort throws
  assert.throws(() => buildAgyArgv({ cliModel: 'GPT-4o', effort: 'invalid_effort' }, 'hello', wt), /Invalid AGY effort/);
});

test('runProc with wallMs=0 and idleMs=0 completes without setting timers', async () => {
  const nodeBin = process.execPath;
  const res = await runProc(nodeBin, ['-e', 'console.log("ok")'], {
    cwd: process.cwd(),
    env: process.env,
    wallMs: 0,
    idleMs: 0,
  });
  assert.equal(res.code, 0);
  assert.equal(res.timedOut, false);
  assert.equal(res.idleTimedOut, false);
  assert.match(res.stdout, /ok/);
});

test('slow quiet process (>300ms without stdout) survives cleanly under zero timeout (wallMs=0, idleMs=0)', async () => {
  const nodeBin = process.execPath;
  const started = Date.now();
  const res = await runProc(nodeBin, ['-e', 'setTimeout(() => console.log("quiet_done"), 400)'], {
    cwd: process.cwd(),
    env: process.env,
    wallMs: 0,
    idleMs: 0,
  });
  const duration = Date.now() - started;
  assert.equal(res.code, 0);
  assert.equal(res.timedOut, false);
  assert.equal(res.idleTimedOut, false);
  assert.match(res.stdout, /quiet_done/);
  assert.ok(duration >= 350, `Expected duration >= 350ms, got ${duration}ms`);
});

test('runProc with explicit positive opt-in timeout triggers wall timeout when exceeded', async () => {
  const nodeBin = process.execPath;
  // Sleep for 2 seconds while wallMs is 100ms
  const res = await runProc(nodeBin, ['-e', 'setTimeout(() => {}, 2000)'], {
    cwd: process.cwd(),
    env: process.env,
    wallMs: 100,
    idleMs: 0,
  });
  assert.equal(res.timedOut, true);
  assert.equal(res.idleTimedOut, false);
});

test('runProc preserves non-zero exit code and error output', async () => {
  const nodeBin = process.execPath;
  const res = await runProc(nodeBin, ['-e', 'console.error("fatal error"); process.exit(42)'], {
    cwd: process.cwd(),
    env: process.env,
    wallMs: 0,
    idleMs: 0,
  });
  assert.equal(res.code, 42);
  assert.equal(res.timedOut, false);
  assert.equal(res.idleTimedOut, false);
  assert.match(res.stderr, /fatal error/);
});
