import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { parseReviewFindings } from '../aa-impl.mjs';
import { dispatchGeminiApi, REVIEW_FINDINGS_RESPONSE_SCHEMA } from '../adapters/gemini-api.mjs';
import { applicableHealth, QUARANTINE_TTL_MS, recordHealth } from '../core/account-health.mjs';

test('Gemini REST dispatch with a local mock', async t => {
  const requests = [];
  let reply;
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8');
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body) });
    if (reply) res.writeHead(reply.status, { 'content-type': 'application/json' }).end(reply.body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const keyEnv = 'AA_TEST_GEMINI_REST_KEY';
  const original = process.env[keyEnv];
  t.after(async () => {
    if (original === undefined) delete process.env[keyEnv];
    else process.env[keyEnv] = original;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const key = 'fake-gemini-mock-key';
  const tier = { api_key_env: keyEnv, api_base_url: `http://127.0.0.1:${server.address().port}/v1beta/?key=not-forwarded` };
  const cwd = process.cwd();
  const dispatch = (options, computeDiff) => dispatchGeminiApi(tier, 'Review this change', cwd, 'mock', computeDiff, options);

  await t.test('missing key skips the request', async () => {
    delete process.env[keyEnv];
    const result = await dispatch({ inPlace: true });
    assert.equal(result.process_started, false);
    assert.equal(result.verdict.verdict, 'DEAD');
    assert.equal(result.worktree, cwd);
    assert.equal(requests.length, 0);
  });

  process.env[keyEnv] = ` ${key} `;
  await t.test('rejects insecure non-loopback and invalid base URLs without fetch', async testContext => {
    const fetch = testContext.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected fetch'); });
    for (const api_base_url of ['http://example.com', 'not-a-url']) {
      const result = await dispatchGeminiApi({ ...tier, api_base_url }, 'Review', cwd, 'mock');
      assert.equal(result.process_started, false);
      assert.deepEqual(result.verdict, {
        verdict: 'FAILED',
        reason: 'Insecure or invalid gemini-api base URL (HTTPS required for non-loopback)',
        reset_hint: null,
      });
    }
    assert.equal(fetch.mock.callCount(), 0);
  });

  await t.test('uses header-only auth and formats structured findings', async () => {
    const findings = [{ severity: 'LOW', category: 'correctness', file: 'sample.mjs', line: 1,
      title: 'Finding', failure_scenario: 'An input is missing', evidence: 'Mock source line' }];
    const text = JSON.stringify({ findings, summary: `Mock summary ${key}`, verdict: 'WARNING' });
    reply = { status: 200, body: JSON.stringify({ candidates: [{ content: { parts: [
      { text: text.slice(0, 10) }, { text: text.slice(10) },
    ] } }] }) };
    const diffInfo = { diff: 'mock diff', files: ['sample.mjs'] };
    let diffCwd;
    const result = await dispatch({ reviewMode: true, inPlace: true }, async path => {
      diffCwd = path;
      return diffInfo;
    });
    const [request] = requests;
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1beta/models/gemini-2.5-flash:generateContent');
    assert.equal(request.headers['x-goog-api-key'], key);
    assert.equal(request.headers['content-type'], 'application/json');
    assert.deepEqual(request.body, {
      contents: [{ role: 'user', parts: [{ text: 'Review this change' }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: REVIEW_FINDINGS_RESPONSE_SCHEMA, temperature: 0.1 },
    });
    assert.equal(result.process_started, true);
    assert.equal(result.result.code, 0);
    assert.equal(result.review_adapter, 'gemini-api-rest');
    assert.equal(result.result.stdout, `Mock summary [REDACTED]\nREVIEW_FINDINGS_JSON: ${JSON.stringify({ findings })}\nWARNING`);
    const parsed = parseReviewFindings(result.result.stdout);
    assert.equal(parsed.error, null);
    assert.equal(parsed.findings.length, 1);
    assert.ok(!JSON.stringify(result).includes(key));
    assert.equal(diffCwd, cwd);
    assert.deepEqual(result.diffInfo, diffInfo);
  });

  for (const [status, message, expected, scope, retryDelay = null] of [
    [401, 'Invalid credential', 'DEAD'],
    [400, 'API_KEY_INVALID', 'DEAD'],
    [400, 'Unauthenticated', 'FAILED'],
    [403, 'Account suspended: API_KEY_INVALID', 'TOS_RECERT_REQUIRED', 'account'],
    [403, 'Permission denied: API_KEY_INVALID', 'DEAD'],
    [429, 'Too many requests', 'RATE_LIMITED'],
    [429, 'You exceeded your current quota. RATE_LIMIT_EXCEEDED', 'RATE_LIMITED', undefined, '12s'],
    [429, 'GenerateRequestsPerDayPerProjectPerModel', 'QUOTA_EXHAUSTED', 'account', '12s'],
    [429, 'Requests per day exhausted', 'QUOTA_EXHAUSTED', 'account'],
    [429, 'Billing credits depleted', 'QUOTA_EXHAUSTED', 'account'],
    [503, 'Service unavailable: API_KEY_INVALID', 'TRANSIENT'],
  ]) {
    await t.test(`${status} ${message} -> ${expected}`, async () => {
      const details = retryDelay ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }] : [];
      reply = { status, body: JSON.stringify({ error: { message: `${message} ${key}`, details } }) };
      const result = await dispatch();
      assert.equal(result.process_started, true);
      assert.equal(result.verdict.verdict, expected);
      assert.equal(result.verdict.quota_scope, scope);
      assert.equal(result.verdict.reset_hint, retryDelay);
      assert.notEqual(result.result.code, 0);
      assert.ok(!JSON.stringify(result).includes(key));
    });
  }

  await t.test('treats HTTP 200 without candidate text as a silent bail', async () => {
    reply = { status: 200, body: JSON.stringify({ candidates: [] }) };
    const result = await dispatch();
    assert.equal(result.verdict.verdict, 'SILENT_BAIL');
    assert.equal(result.result.code, -1);
  });

  await t.test('drops a retry hint that echoes the key', async () => {
    reply = { status: 429, body: JSON.stringify({ error: { details: [{ retryDelay: key }] } }) };
    const result = await dispatch();
    assert.equal(result.verdict.verdict, 'RATE_LIMITED');
    assert.equal(result.verdict.reset_hint, null);
    assert.ok(!JSON.stringify(result).includes(key));
  });

  await t.test('aborts a stalled request at the wall timeout', async () => {
    reply = null;
    const result = await dispatch({ wallMs: 50 });
    assert.equal(result.verdict.verdict, 'TIMEOUT');
    assert.equal(result.result.timedOut, true);
  });
});

test('ToS recertification stores an account-wide quarantine for seven days', () => {
  const state = {};
  const entry = { vendor: 'antigravity', account_id: 'mock', model: 'gemini-mock' };
  const now = Date.UTC(2026, 0, 1);
  recordHealth(state, { entry, verdict: 'TOS_RECERT_REQUIRED', processStarted: false, now });
  assert.deepEqual(state.account_health, {});
  recordHealth(state, { entry, scope: 'model_family', verdict: 'TOS_RECERT_REQUIRED', resetHint: '1h', now });
  const [row] = Object.values(state.account_health);
  const expiresAt = now + 7 * 24 * 60 * 60_000;
  assert.equal(QUARANTINE_TTL_MS, expiresAt - now);
  assert.equal(row.scope, 'account');
  assert.equal(row.family, null);
  assert.equal(row.kind, 'tos_quarantine');
  assert.equal(row.quarantined, true);
  assert.equal(Date.parse(row.expires_at), expiresAt);
  assert.equal(row.reset_at, null);
  recordHealth(state, { entry, verdict: 'OK', now: now + 1, clearQuarantine: false });
  recordHealth(state, { entry, verdict: 'DEAD', now: now + 2 });
  assert.equal(applicableHealth(state, { ...entry, model: 'other-model' }, { now: expiresAt - 1 }), row);
  assert.equal(applicableHealth(state, entry, { now: expiresAt }), null);
  recordHealth(state, { entry, verdict: 'OK', now: now + 3, clearQuarantine: true });
  assert.deepEqual(state.account_health, {});
});
