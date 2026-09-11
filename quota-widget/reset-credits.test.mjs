import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createResetHandlers, normalizeCreditCount, isValidAccountId } from './reset-credits.mjs';
import { startServer } from './server.mjs';
const confirmationId = '00000000-0000-4000-8000-000000000001';
async function mock(t, handler, options = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, headers: req.headers, method: req.method, body: body ? JSON.parse(body) : null });
    handler(req, res, calls.at(-1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const upstream = `http://127.0.0.1:${server.address().port}`;
  return { calls, upstream, handlers: createResetHandlers({ upstream, ...options }) };
}
const json = (res, data) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };

test('four-account whitelist, exact validation and no credential/module/discovery access', async () => {
  for (const id of ['codex-1', 'codex-2', 'codex-3', 'codex-4']) assert.equal(isValidAccountId(id), true);
  for (const id of ['Codex 1', 'codex-5', '__proto__', '', null]) assert.equal(isValidAccountId(id), false);
  assert.equal(normalizeCreditCount(0), 0);
  for (const n of [null, undefined, '0', -1, NaN, Infinity]) assert.equal(normalizeCreditCount(n), null);
  const source = await readFile(new URL('./reset-credits.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /PASEO|discoverAccounts|loadModule|authFile|readFile|import\(/);
  assert.throws(() => createResetHandlers({ upstream: 'https://evil.test' }));
  assert.throws(() => createResetHandlers({ upstream: 'http://user:pass@localhost' }));
});

test('status preserves zero and unknown, always four accounts, safe whitelist', async t => {
  const m = await mock(t, (_req, res) => json(res, { ok: true, accounts: [
    { accountId: 'codex-1', availableCount: 0, supported: true, credential: 'must-not-leak' },
    { accountId: 'codex-2', availableCount: '0', supported: true },
    { accountId: 'codex-3', availableCount: 1 }, { accountId: 'codex-3', availableCount: 2 },
    { accountId: 'codex-4', availableCount: 2, supported: true, expiresAt: '2099-01-01T00:00:00Z' },
  ] }));
  const result = await m.handlers.status();
  assert.deepEqual(result.accounts.map(a => a.availableCount), [0, null, null, 2]);
  assert.equal(result.accounts[3].expiresAt, '2099-01-01T00:00:00.000Z');
  assert.doesNotMatch(JSON.stringify(result), /credential|must-not-leak/);
  assert.equal(m.calls[0].path, '/teamcodex/reset/status'); assert.equal(m.calls[0].method, 'GET');
});

test('prepare/consume wire contract uses localhost Host/custom header and preserves confirmation flow', async t => {
  const m = await mock(t, (req, res, call) => json(res, { ok: true, accountId: call.body.accountId,
    confirmationId, availableCount: 1, beforeCount: 1, afterCount: 0, credit_id: 'private', title: 'untrusted' }));
  const p = await m.handlers.prepare({ accountId: 'codex-4' }); assert.equal(p.ok, true);
  const c = await m.handlers.consume({ accountId: 'codex-4', confirmationId: p.confirmationId });
  assert.equal(c.ok, true); assert.equal(c.beforeCount, 1); assert.equal(c.afterCount, 0);
  for (const call of m.calls) {
    assert.equal(call.headers.host, new URL(m.upstream).host);
    assert.equal(call.headers['x-teamcodex-reset'], '1'); assert.equal(call.headers['content-type'], 'application/json');
    assert.equal(call.method, 'POST'); assert.equal(call.headers.authorization, undefined);
  }
  assert.deepEqual(m.calls.map(c => c.path), ['/teamcodex/reset/prepare', '/teamcodex/reset/consume']);
  assert.deepEqual(m.calls[1].body, { accountId: 'codex-4', confirmationId });
  assert.doesNotMatch(JSON.stringify([p, c]), /private|untrusted/);
});

test('invalid ids/confirmations never dispatch; mismatched response binding refused', async t => {
  const m = await mock(t, (_req, res) => json(res, { ok: true, accountId: 'codex-2', confirmationId, availableCount: 1 }));
  await m.handlers.prepare({ accountId: 'Codex 1' }); await m.handlers.consume({ accountId: 'codex-1', confirmationId: 'bad' });
  assert.equal(m.calls.length, 0);
  assert.equal((await m.handlers.prepare({ accountId: 'codex-1' })).ok, false);
  const result = await m.handlers.consume({ accountId: 'codex-1', confirmationId });
  assert.equal(result.ok, false); assert.equal(result.uncertain, true);
});

test('double-click excluded and uncertain transport is never retried', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const m = await mock(t, async (req) => { await gate; req.socket.destroy(); });
  const input = { accountId: 'codex-1', confirmationId };
  const running = m.handlers.consume(input);
  assert.equal((await m.handlers.consume(input)).ok, false);
  release(); const result = await running;
  assert.equal(result.ok, false); assert.equal(result.uncertain, true); assert.equal(m.calls.length, 1);
});

test('network, timeout, oversized and malformed responses produce bounded safe results', async t => {
  for (const handler of [(_req, res) => res.end('x'.repeat(2000)), (_req, res) => res.end('bad json'),
    () => {}, (_req, res) => { res.writeHead(500); res.end('private error'); }]) {
    const m = await mock(t, handler, { timeoutMs: 25, maxResponseBytes: 1024 });
    const result = await m.handlers.consume({ accountId: 'codex-1', confirmationId });
    assert.equal(result.ok, false); assert.equal(result.uncertain, true); assert.equal(m.calls.length, 1);
    const status = await m.handlers.status(); assert.equal(status.accounts.length, 4);
    assert.ok(status.accounts.every(a => a.availableCount === null));
    assert.doesNotMatch(JSON.stringify(result), /private error/);
  }
});

test('widget default adapter follows configured local proxy port without UI changes', async t => {
  const m = await mock(t, (_req, res) => json(res, { ok: true, accounts: [
    { accountId: 'codex-4', availableCount: 3, supported: true },
  ] }));
  const widget = startServer({ port: 0, upstream: m.upstream + '/teamclaude/status' });
  // startServer returns a listening server; wait for an ephemeral port.
  const server = widget.server || widget;
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const result = await (await fetch(`http://127.0.0.1:${server.address().port}/api/reset/status`)).json();
  assert.equal(result.accounts[3].availableCount, 3);
  assert.equal(m.calls[0].path, '/teamcodex/reset/status');
});
