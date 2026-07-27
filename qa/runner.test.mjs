import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { runCases, resumeFrom } from './runner.mjs';

// Child process worker for crash test
if (process.argv.includes('--child-worker')) {
  const fileIdx = process.argv.indexOf('--child-worker') + 1;
  const outFile = process.argv[fileIdx];
  const cases = Array.from({ length: 10 }, (_, idx) => `case-${idx}`);

  await runCases({
    cases,
    outFile,
    scoreOne: async (item, index) => {
      if (index === 4) {
        process.exit(1);
      }
      return { ok: true, detail: `scored-${index}` };
    }
  });
  process.exit(0);
}

test('Resumes grading after child process crash at index 4', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-test-runner-'));
  const outFile = path.join(tmpDir, 'results.jsonl');

  try {
    // 1. Run worker that crashes at index 4
    const res = spawnSync(process.execPath, [import.meta.filename, '--child-worker', outFile], {
      encoding: 'utf8'
    });
    assert.notStrictEqual(res.status, 0, 'Worker should exit with non-zero code due to crash');

    // 2. Check resume status
    const state = resumeFrom(outFile);
    assert.strictEqual(state.done, false);
    assert.strictEqual(state.nextIndex, 4);
    assert.strictEqual(state.results.length, 4);

    // 3. Resume from nextIndex (4) to completion (10 cases)
    const cases = Array.from({ length: 10 }, (_, idx) => `case-${idx}`);
    await runCases({
      cases,
      outFile,
      startIndex: state.nextIndex,
      scoreOne: async (item, index) => {
        return { ok: true, detail: `resumed-${index}` };
      }
    });

    // 4. Verify all 10 cases recorded & done flag set
    const finalState = resumeFrom(outFile);
    assert.strictEqual(finalState.done, true);
    assert.strictEqual(finalState.results.length, 10);
    assert.strictEqual(finalState.nextIndex, 10);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Recovers gracefully from corrupted/incomplete last line', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-test-runner-corrupt-'));
  const outFile = path.join(tmpDir, 'corrupt.jsonl');

  try {
    // Write valid records for index 0..2
    fs.writeFileSync(outFile, JSON.stringify({ i: 0, ok: true, detail: 'a' }) + '\n');
    fs.appendFileSync(outFile, JSON.stringify({ i: 1, ok: true, detail: 'b' }) + '\n');
    fs.appendFileSync(outFile, JSON.stringify({ i: 2, ok: true, detail: 'c' }) + '\n');

    // Append corrupted partial line
    fs.appendFileSync(outFile, '{"i": 3, "ok": tru');

    const state = resumeFrom(outFile);
    assert.strictEqual(state.done, false);
    assert.strictEqual(state.nextIndex, 3);
    assert.strictEqual(state.results.length, 3);
    assert.deepStrictEqual(state.results.map(r => r.i), [0, 1, 2]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Handles scoreOne throw cleanly with THREW detail', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-test-runner-throw-'));
  const outFile = path.join(tmpDir, 'throw.jsonl');

  try {
    const cases = ['item0', 'item1'];
    await runCases({
      cases,
      outFile,
      scoreOne: async (item, index) => {
        if (index === 0) throw new Error('Boom');
        return { ok: true, detail: 'ok' };
      }
    });

    const state = resumeFrom(outFile);
    assert.strictEqual(state.done, true);
    assert.strictEqual(state.results.length, 2);
    assert.strictEqual(state.results[0].ok, false);
    assert.strictEqual(state.results[0].detail, 'THREW Boom');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
