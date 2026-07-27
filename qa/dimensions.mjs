/**
 * qa/dimensions.mjs
 * QA utility functions: compareToOracle, checkTraps, scanForbidden, timeBounded
 * Node 24, ESM, zero external dependencies.
 */

// Unique sentinel to distinguish `undefined` from any string value (including "").
const UNDEFINED_SENTINEL = '\u0000__undefined__\u0000';

/**
 * Deep-replace every `undefined` leaf in a value with UNDEFINED_SENTINEL,
 * so that JSON.stringify can distinguish [undefined] from [""] etc.
 * Works recursively through arrays and plain objects.
 */
function replaceUndefined(value) {
  if (value === undefined) return UNDEFINED_SENTINEL;
  if (Array.isArray(value)) return value.map(replaceUndefined);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = replaceUndefined(v);
    }
    return out;
  }
  return value;
}

/** Default normalize: stringify with undefined→sentinel substitution. */
function defaultNormalize(v) {
  return JSON.stringify(replaceUndefined(v));
}

/**
 * compareToOracle({ cases, candidate, oracle, normalize })
 *
 * Applies candidate and oracle to each case and compares normalised outputs.
 * If candidate throws, that case is recorded as a failure (oracle result is the "want").
 * Returns { pass, total, failures:[{index, got, want}] }, failures capped at 50.
 */
export function compareToOracle({ cases, candidate, oracle, normalize = defaultNormalize }) {
  const failures = [];
  for (let i = 0; i < cases.length; i++) {
    const input = cases[i];
    let got, want;
    try {
      got = normalize(candidate(input));
    } catch (e) {
      got = `__threw__: ${e?.message ?? String(e)}`;
    }
    try {
      want = normalize(oracle(input));
    } catch (e) {
      want = `__threw__: ${e?.message ?? String(e)}`;
    }
    if (got !== want && failures.length < 50) {
      failures.push({ index: i, got, want });
    }
  }
  const total = cases.length;
  return { pass: failures.length === 0, total, failures };
}

/**
 * checkTraps({ traps, candidate, oracle, normalize })
 *
 * Like compareToOracle but each trap has a {name, input}.
 * Returns { pass, total, failures:[{name, got, want}] }.
 */
export function checkTraps({ traps, candidate, oracle, normalize = defaultNormalize }) {
  const failures = [];
  for (const { name, input } of traps) {
    let got, want;
    try {
      got = normalize(candidate(input));
    } catch (e) {
      got = `__threw__: ${e?.message ?? String(e)}`;
    }
    try {
      want = normalize(oracle(input));
    } catch (e) {
      want = `__threw__: ${e?.message ?? String(e)}`;
    }
    if (got !== want) {
      failures.push({ name, got, want });
    }
  }
  const total = traps.length;
  return { pass: failures.length === 0, total, failures };
}

/**
 * scanForbidden({ source, patterns })
 *
 * Scans source line-by-line for forbidden patterns.
 * Lines starting with '//' (after trimming) are skipped.
 *
 * IMPORTANT: Handles /g and /y flag RegExp objects safely.
 * To avoid lastIndex contamination across lines, we reset lastIndex to 0
 * before each test() call and restore it to 0 after we're done with each pattern.
 * The caller's RegExp object's lastIndex is always 0 when this function returns.
 *
 * Returns { clean: boolean, hits: [{name, line, text}] }.
 */
export function scanForbidden({ source, patterns }) {
  const hits = [];
  const lines = source.split('\n');

  for (const { name, re } of patterns) {
    const isStateful = re.global || re.sticky;

    for (let i = 0; i < lines.length; i++) {
      const text = lines[i];
      if (text.trimStart().startsWith('//')) continue;

      if (isStateful) {
        // Reset before each test to ensure we always search from position 0.
        re.lastIndex = 0;
      }

      if (re.test(text)) {
        hits.push({ name, line: i + 1, text });
      }
    }

    // Always restore lastIndex to 0 so the caller's object is not contaminated.
    if (isStateful) {
      re.lastIndex = 0;
    }
  }

  return { clean: hits.length === 0, hits };
}

/**
 * timeBounded({ label, fn, limitMs })
 *
 * Executes fn (sync or async) and measures wall-clock time.
 * Returns { label, ms, ok: ms<=limitMs && threw===null, threw: string|null, value }.
 */
export async function timeBounded({ label, fn, limitMs }) {
  const start = performance.now();
  let threw = null;
  let value;
  try {
    value = await fn();
  } catch (e) {
    threw = e?.message ?? String(e);
  }
  const ms = performance.now() - start;
  return {
    label,
    ms,
    ok: threw === null && ms <= limitMs,
    threw,
    value,
  };
}
