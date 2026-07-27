/**
 * qa/dimensions.test.mjs
 * Tests for qa/dimensions.mjs — run with: node --test qa/dimensions.test.mjs
 * Node 24, ESM, zero external dependencies.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareToOracle,
  checkTraps,
  scanForbidden,
  timeBounded,
} from './dimensions.mjs';

// ─── compareToOracle ───────────────────────────────────────────────────────

describe('compareToOracle', () => {
  it('returns pass:true when candidate matches oracle on all cases', () => {
    const result = compareToOracle({
      cases: [1, 2, 3],
      candidate: (x) => x * 2,
      oracle: (x) => x + x,
    });
    assert.equal(result.pass, true);
    assert.equal(result.total, 3);
    assert.deepEqual(result.failures, []);
  });

  it('records failure when candidate differs from oracle', () => {
    const result = compareToOracle({
      cases: [1],
      candidate: () => 'wrong',
      oracle: () => 'right',
    });
    assert.equal(result.pass, false);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].index, 0);
  });

  it('[undefined] vs [""] are distinguished — flat array', () => {
    // candidate returns [undefined], oracle returns [""]
    const result = compareToOracle({
      cases: [null],
      candidate: () => [undefined],
      oracle: () => [''],
    });
    assert.equal(result.pass, false, '[undefined] must differ from [""]');
  });

  it('[undefined] vs [""] are distinguished — nested inside object', () => {
    const result = compareToOracle({
      cases: [null],
      candidate: () => ({ a: { b: [undefined] } }),
      oracle: () => ({ a: { b: [''] } }),
    });
    assert.equal(result.pass, false, 'nested [undefined] must differ from [""]');
  });

  it('candidate throw keeps scoring — other cases still evaluated', () => {
    // case 0 throws, case 1 is correct
    const result = compareToOracle({
      cases: [0, 1],
      candidate: (x) => {
        if (x === 0) throw new Error('boom');
        return x;
      },
      oracle: (x) => x,
    });
    assert.equal(result.total, 2);
    // case 0 fails (threw), case 1 passes
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].index, 0);
    assert.match(result.failures[0].got, /threw/);
  });

  it('caps failures at 50', () => {
    const cases = Array.from({ length: 100 }, (_, i) => i);
    const result = compareToOracle({
      cases,
      candidate: () => 'a',
      oracle: () => 'b',
    });
    assert.equal(result.failures.length, 50);
    assert.equal(result.total, 100);
  });
});

// ─── checkTraps ────────────────────────────────────────────────────────────

describe('checkTraps', () => {
  it('returns pass:true when all traps match oracle', () => {
    const result = checkTraps({
      traps: [{ name: 'add', input: [1, 2] }],
      candidate: ([a, b]) => a + b,
      oracle: ([a, b]) => a + b,
    });
    assert.equal(result.pass, true);
  });

  it('records failure by name when candidate differs', () => {
    const result = checkTraps({
      traps: [{ name: 'multiply', input: [3, 4] }],
      candidate: ([a, b]) => a + b,
      oracle: ([a, b]) => a * b,
    });
    assert.equal(result.pass, false);
    assert.equal(result.failures[0].name, 'multiply');
  });

  it('handles candidate throw inside trap gracefully', () => {
    const result = checkTraps({
      traps: [{ name: 'danger', input: null }],
      candidate: () => { throw new Error('trap!'); },
      oracle: () => 42,
    });
    assert.equal(result.pass, false);
    assert.match(result.failures[0].got, /threw/);
  });
});

// ─── scanForbidden ─────────────────────────────────────────────────────────

describe('scanForbidden', () => {
  it('returns clean:true when no patterns match', () => {
    const { clean, hits } = scanForbidden({
      source: 'const x = 1;\nconst y = 2;',
      patterns: [{ name: 'eval', re: /eval/ }],
    });
    assert.equal(clean, true);
    assert.deepEqual(hits, []);
  });

  it('detects a forbidden pattern and reports line number', () => {
    const { clean, hits } = scanForbidden({
      source: 'const x = 1;\neval("bad");',
      patterns: [{ name: 'eval', re: /eval/ }],
    });
    assert.equal(clean, false);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 2);
    assert.equal(hits[0].name, 'eval');
  });

  it('skips lines that start with // (comment lines)', () => {
    const { clean, hits } = scanForbidden({
      source: '// eval("ok — comment");\neval("real");',
      patterns: [{ name: 'eval', re: /eval/ }],
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 2);
  });

  it('skips comment line with leading whitespace + //', () => {
    const { clean } = scanForbidden({
      source: '  // eval("also a comment");',
      patterns: [{ name: 'eval', re: /eval/ }],
    });
    assert.equal(clean, true);
  });

  // ─── /g flag regression (PM-found defect) ──────────────────────────────

  it('/g flag: detects ALL matching lines, not just the first', () => {
    const re = /eval/g;
    const { hits } = scanForbidden({
      source: 'eval(1);\neval(2);',
      patterns: [{ name: 'eval', re }],
    });
    // PM reproduction case: must find 2, not 1
    assert.equal(hits.length, 2, `Expected 2 hits but got ${hits.length}`);
    assert.equal(hits[0].line, 1);
    assert.equal(hits[1].line, 2);
  });

  it('/g flag: caller RegExp lastIndex remains 0 after scan', () => {
    const re = /eval/g;
    scanForbidden({
      source: 'eval(1);\neval(2);',
      patterns: [{ name: 'eval', re }],
    });
    assert.equal(re.lastIndex, 0, 'caller RegExp.lastIndex must be 0 after scanForbidden');
  });

  it('/y (sticky) flag: all matching lines detected and lastIndex reset', () => {
    const re = /^foo/y;
    const { hits } = scanForbidden({
      source: 'foo bar\nfoo baz',
      patterns: [{ name: 'foo', re }],
    });
    assert.equal(hits.length, 2);
    assert.equal(re.lastIndex, 0);
  });

  it('multiple patterns each reported independently', () => {
    const { hits } = scanForbidden({
      source: 'eval(x);\ndocument.write(y);',
      patterns: [
        { name: 'eval', re: /eval/ },
        { name: 'document.write', re: /document\.write/ },
      ],
    });
    assert.equal(hits.length, 2);
  });
});

// ─── timeBounded ───────────────────────────────────────────────────────────

describe('timeBounded', () => {
  it('returns ok:true for a fast synchronous fn', async () => {
    const result = await timeBounded({
      label: 'fast-sync',
      fn: () => 42,
      limitMs: 1000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.threw, null);
    assert.equal(result.value, 42);
    assert.equal(result.label, 'fast-sync');
  });

  it('returns ok:true for a fast async fn', async () => {
    const result = await timeBounded({
      label: 'fast-async',
      fn: async () => 'hello',
      limitMs: 1000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.value, 'hello');
  });

  it('returns ok:false when fn exceeds limitMs', async () => {
    const result = await timeBounded({
      label: 'slow',
      fn: () => new Promise((res) => setTimeout(res, 80)),
      limitMs: 10,
    });
    assert.equal(result.ok, false, 'fn exceeding limitMs must yield ok:false');
    assert.equal(result.threw, null);
    assert.ok(result.ms > 10);
  });

  it('returns ok:false and records threw when fn throws', async () => {
    const result = await timeBounded({
      label: 'throws',
      fn: () => { throw new Error('kaboom'); },
      limitMs: 1000,
    });
    assert.equal(result.ok, false);
    assert.equal(result.threw, 'kaboom');
  });

  it('ms field reflects actual elapsed time', async () => {
    const result = await timeBounded({
      label: 'timer-check',
      fn: () => new Promise((res) => setTimeout(res, 30)),
      limitMs: 1000,
    });
    assert.ok(result.ms >= 25, `Expected ms>=25, got ${result.ms}`);
  });
});
