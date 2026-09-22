// qa/quota-classification-bounded.test.mjs — regression for false QUOTA_EXHAUSTED
// classification from task/prompt echo and bare numeric substrings.
//
// Observed bugs (2026-09-21, synthetic regression fixtures — not evidence of
// any historical upstream provider incident):
//   1. classifyCodexDirect({code:1, stdout:'user\nPlease fix quota exhausted
//      classification\n', stderr:'ERROR: connection reset by peer'}, {files:[]})
//      returned QUOTA_EXHAUSTED — the agent's own echoed task text satisfied
//      QUOTA_RE before the real (generic network) stderr error was considered.
//   2. classifyCodexDirect({code:1, stdout:'request id=14021', stderr:'ERROR:
//      worker connection closed'}, {files:[]}) returned QUOTA_EXHAUSTED because
//      the bare `402` alternative in QUOTA_RE matched inside "14021" with no
//      word boundary.
//
// Fix: adapters/agy.mjs exports buildErrorRegion(stdout, stderr), which scans a
// bounded stderr tail first (real provider errors land on stderr) and only
// falls back to stdout when stderr carries nothing. QUOTA_RE's bare `402`
// alternative was replaced with an explicit "payment required" / "http 402"
// requirement so a bare numeric substring can never match.
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyAgy, buildErrorRegion } from '../adapters/agy.mjs';
import { classifyCodexDirect } from '../adapters/codex.mjs';
import { classifyClaude } from '../adapters/claude.mjs';

const classifiers = [
  ['classifyCodexDirect', classifyCodexDirect],
  ['classifyAgy', classifyAgy],
  ['classifyClaude', classifyClaude],
];

const noFiles = { files: [] };

test('echoed task text containing "quota exhausted" in stdout does not fabricate QUOTA_EXHAUSTED when stderr reports a generic network error', () => {
  const res = {
    code: 1,
    stdout: 'user\nPlease fix quota exhausted classification\n',
    stderr: 'ERROR: connection reset by peer',
    timedOut: false, idleTimedOut: false,
  };
  for (const [name, classify] of classifiers) {
    assert.notEqual(classify(res, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} fabricated quota from echoed task text`);
  }
});

test('a numeric id containing the substring "402" (e.g. request id=14021) does not match bare-402 quota detection', () => {
  const res = {
    code: 1,
    stdout: 'request id=14021',
    stderr: 'ERROR: worker connection closed',
    timedOut: false, idleTimedOut: false,
  };
  for (const [name, classify] of classifiers) {
    assert.notEqual(classify(res, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} fabricated quota from a bare numeric substring`);
  }
});

test('generic network failure quoted alongside task text mentioning "quota" is not classified as quota exhaustion', () => {
  const res = {
    code: 1,
    stdout: 'Task: investigate why "quota" checks fail under load',
    stderr: 'ERROR: ETIMEDOUT connecting to upstream',
    timedOut: false, idleTimedOut: false,
  };
  for (const [name, classify] of classifiers) {
    assert.notEqual(classify(res, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} fabricated quota from mixed network+task-quotation text`);
  }
});

test('a stdout note that merely discusses auth caching is not classified DEAD when stderr reports a terminal auth failure', () => {
  const res = {
    code: 1,
    stdout: 'note: refreshed the local auth token cache before this run',
    stderr: 'ERROR: 401 unauthorized — please login again',
    timedOut: false, idleTimedOut: false,
  };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'DEAD', `${name} should classify the real terminal auth error from stderr`);
  }
});

test('explicit provider quota text in stderr still classifies QUOTA_EXHAUSTED', () => {
  const res = { code: 1, stdout: '', stderr: 'insufficient_quota: account has no remaining balance', timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} must still honor explicit provider quota text`);
  }
});

test('genuine HTTP 402 / payment-required framing classifies QUOTA_EXHAUSTED explicitly', () => {
  const res = { code: 1, stdout: '', stderr: 'HTTP 402 Payment Required', timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} should classify explicit HTTP 402 payment-required text`);
  }
});

test('a bare "402" with no payment/HTTP framing (e.g. "processed 402 files") never classifies QUOTA_EXHAUSTED', () => {
  const res = { code: 1, stdout: '', stderr: 'processed 402 files before failing', timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.notEqual(classify(res, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} fabricated quota from a bare 402 with no payment context`);
  }
});

test('genuine success (exit 0, RESULT_OK) that merely discusses quota in its own output is never reclassified as QUOTA_EXHAUSTED', () => {
  const res = {
    code: 0,
    stdout: 'Investigated the quota exhausted classification bug and fixed it.\nRESULT_OK::t_demo\n',
    stderr: '',
    timedOut: false, idleTimedOut: false,
  };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'OK', `${name} should classify real success as OK, not QUOTA_EXHAUSTED`);
  }
});

test('bare 429 in stderr still classifies RATE_LIMITED, not QUOTA_EXHAUSTED, even with unrelated stdout task text', () => {
  const res = {
    code: 1,
    stdout: 'Task: handle 429 responses gracefully',
    stderr: '429 Too Many Requests',
    timedOut: false, idleTimedOut: false,
  };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'RATE_LIMITED', `${name} should classify bare 429 as RATE_LIMITED`);
  }
});

test('an MCP subsystem WARN mentioning "auth" ahead of a terminal 429 does not become DEAD (2026-09-21 hardening)', () => {
  const res = {
    code: 1,
    stdout: '',
    stderr: 'WARN mcp: auth config ignored\nERROR: HTTP 429 Too Many Requests',
    timedOut: false, idleTimedOut: false,
  };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'RATE_LIMITED', `${name} should ignore the MCP-layer warning and classify the terminal 429`);
  }
});

test('an rmcp transport-worker 401 ahead of a terminal 429 does not become DEAD (2026-09-21 hardening)', () => {
  const res = {
    code: 1,
    stdout: '',
    stderr: 'ERROR rmcp::transport::worker: authentication failed HTTP 401\nERROR: HTTP 429 Too Many Requests',
    timedOut: false, idleTimedOut: false,
  };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'RATE_LIMITED', `${name} should ignore the mcp/rmcp transport-layer error and classify the terminal 429`);
  }
});

test('codex human-readable stderr with an echoed "user" role marker and quoted prompt text does not fabricate QUOTA_EXHAUSTED from the quotation', () => {
  const res = {
    code: 1,
    stdout: '',
    stderr: 'OpenAI Codex\nuser\nPlease fix quota exhausted classification\nERROR: ECONNRESET',
    timedOut: false, idleTimedOut: false,
  };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'TRANSIENT', `${name} should classify the real ECONNRESET, not the echoed prompt quotation`);
  }
});

test('a genuinely unframed provider message with no ERROR/WARN prefix still classifies (unframed messages are not dropped by the terminal-evidence filter)', () => {
  const res = { code: 1, stdout: '', stderr: "You've hit your usage limit; resets in 30m", timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} must still honor an unframed but explicit provider quota message`);
  }
});

test('stderr that is entirely MCP-layer noise falls back to stdout instead of surfacing the noise unfiltered (2026-09-21 2nd hardening)', () => {
  const res = { code: 1, stdout: '', stderr: 'WARN mcp: authentication failed HTTP 401', timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'FAILED', `${name} should not classify DEAD from MCP-only noise with no other evidence`);
  }
});

test('a structured provider error on stdout survives an unrelated MCP warning on stderr (2026-09-21 2nd hardening)', () => {
  const res = { code: 1, stdout: '{"type":"error","message":"insufficient_quota"}', stderr: 'WARN mcp: auth config ignored', timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} should fall back to the stdout structured error once stderr's only content is filtered MCP noise`);
  }
});

test('prose that merely discusses "quota exhausted" as a topic does not classify QUOTA_EXHAUSTED (2026-09-21 2nd hardening)', () => {
  const res = { code: 1, stdout: 'The report explains why quota exhausted is sometimes the wrong classification.', stderr: '', timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'FAILED', `${name} fabricated quota from explanatory prose about the concept`);
  }
});

test('a canonical unframed provider quota message on stdout (no stderr) still classifies QUOTA_EXHAUSTED (2026-09-21 2nd hardening)', () => {
  const res = { code: 1, stdout: "You've hit your usage limit; resets in 30m", stderr: '', timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} must still honor a canonical provider quota message on stdout`);
  }
});

test('an ERROR:-framed generic quota phrase still classifies QUOTA_EXHAUSTED (2026-09-21 3rd hardening)', () => {
  const res = { code: 1, stdout: '', stderr: 'ERROR: quota exhausted; resets in 30m', timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} must honor a terminal-error-framed generic quota phrase`);
  }
});

test('a specific canonical quota phrase quoted inside explanatory prose is not evidence (2026-09-21 3rd hardening)', () => {
  const res = { code: 1, stdout: "The report quotes: You've hit your usage limit; resets in 30m", stderr: '', timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'FAILED', `${name} fabricated quota from a specific phrase embedded in prose`);
  }
});

test('unframed prose merely mentioning auth/oauth/login is not classified DEAD (2026-09-21 3rd hardening)', () => {
  const res = { code: 1, stdout: 'This task improves auth and OAuth login handling.', stderr: '', timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'FAILED', `${name} fabricated DEAD from prose that merely mentions auth/oauth/login`);
  }
});

test('a structured JSON error payload ("type":"error") is framed evidence even without an ERROR: prefix (2026-09-21 3rd hardening)', () => {
  const res = { code: 1, stdout: '{"type":"error","message":"insufficient_quota"}', stderr: '', timedOut: false, idleTimedOut: false };
  for (const [name, classify] of classifiers) {
    assert.equal(classify(res, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} should treat a quoted "error" JSON payload as framed evidence`);
  }
});

test('a positive provider prefix is retained even when another evidence phrase appears later on the same line', () => {
  const region = buildErrorRegion('', '429 Too Many Requests; quota exhausted is only a secondary detail');
  assert.match(region, /^429 Too Many Requests/);
});

test('echo exits on a structured JSON error, but not on ordinary quoted assistant prose', () => {
  const structured = buildErrorRegion('', 'user\nquoted prompt\n{"type":"error","message":"insufficient_quota"}');
  assert.match(structured, /insufficient_quota/);
  const prose = buildErrorRegion('', 'user\nassistant\nThe report mentions an "error" while explaining the task');
  assert.equal(prose, '');
});

test('common bracketed and timestamped provider framing is retained', () => {
  assert.match(buildErrorRegion('', '[ERROR] quota exhausted'), /quota exhausted/);
  assert.match(buildErrorRegion('', '2026-09-21T12:00:00Z ERROR: quota exhausted'), /quota exhausted/);
});

test('IPv6 transient text is not mistaken for a tool namespace', () => {
  const region = buildErrorRegion('', 'ECONNRESET connecting to [2001:db8::1]:443');
  assert.match(region, /ECONNRESET/);
});

test('HTTP/1.1 and HTTP/2 402 are quota evidence, while bare 402 is not', () => {
  for (const protocol of ['HTTP/1.1', 'HTTP/2']) {
    for (const [name, classify] of classifiers) {
      assert.equal(classify({ code: 1, stdout: '', stderr: `${protocol} 402 Payment Required`, timedOut: false, idleTimedOut: false }, noFiles).verdict, 'QUOTA_EXHAUSTED', `${name} should honor ${protocol} 402`);
    }
  }
});
