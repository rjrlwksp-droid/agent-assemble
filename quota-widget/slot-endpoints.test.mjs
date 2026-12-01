import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { startServer } from './server.mjs';
import { SlotError } from './slot-manager.mjs';

function req(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolvePromise, reject) => {
    const u = new URL(url);
    const r = http.request(u, { method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolvePromise({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    r.on('error', reject);
    if (body !== null) r.write(body);
    r.end();
  });
}

function fakeSlotManager(overrides = {}) {
  return {
    startLogin: () => ({ slotId: 's1', state: 'starting', loginUrl: null, error: null, account: null }),
    getLoginStatus: slotId => (slotId === 's1' ? { slotId: 's1', state: 'awaiting_auth', loginUrl: 'https://auth.example/x', error: null, account: null } : { state: 'not_found' }),
    cancelLogin: slotId => (slotId === 's1' ? { slotId: 's1', state: 'cancelled', loginUrl: null, error: '사용자가 취소했습니다', account: null } : { state: 'not_found' }),
    removeSlot: async () => ({ ok: true, state: 'removed' }),
    getSlotIdentities: async () => [],
    ...overrides,
  };
}

async function withServer(t, { slotManager } = {}) {
  const mockUpstream = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{}');
  });
  const listening = once(mockUpstream, 'listening');
  mockUpstream.listen(0, '127.0.0.1');
  await listening;

  let app;
  t.after(async () => {
    try {
      await app?.stop();
    } finally {
      await new Promise((resolve, reject) => {
        mockUpstream.close(error => error ? reject(error) : resolve());
      });
    }
  });
  const mockUpstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}/teamclaude/status`;
  app = await startServer({ port: 0, upstream: mockUpstreamUrl, slotManager });
  return app;
}

test('slot endpoints reject cross-host and missing-header requests', async t => {
  const app = await withServer(t, { slotManager: fakeSlotManager() });

  const badHost = await req(`${app.url}/api/slots/login/start`, {
    method: 'POST',
    headers: { host: 'evil.example', 'content-type': 'application/json', 'x-slot-manage': '1' },
    body: '{}',
  });
  assert.equal(badHost.status, 403);

  const noHeader = await req(`${app.url}/api/slots/login/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(noHeader.status, 403);

  const wrongMethod = await req(`${app.url}/api/slots/login/start`, { method: 'GET' });
  assert.equal(wrongMethod.status, 405);
});

test('POST /api/slots/login/start returns the slot manager result and GET /api/slots/status polls it', async t => {
  const app = await withServer(t, { slotManager: fakeSlotManager() });

  const start = await req(`${app.url}/api/slots/login/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slot-manage': '1' },
    body: '{}',
  });
  assert.equal(start.status, 200);
  assert.equal(start.json.ok, true);
  assert.equal(start.json.slotId, 's1');

  const status = await req(`${app.url}/api/slots/status?slotId=s1`);
  assert.equal(status.status, 200);
  assert.equal(status.json.state, 'awaiting_auth');
  assert.equal(status.json.loginUrl, 'https://auth.example/x');
});

test('POST /api/slots/login/start surfaces a SlotError as HTTP 409, not a silent 500', async t => {
  const app = await withServer(t, {
    slotManager: fakeSlotManager({
      startLogin: () => { throw new SlotError('LOGIN_IN_PROGRESS', '이미 진행 중인 로그인 요청이 있습니다'); },
    }),
  });
  const start = await req(`${app.url}/api/slots/login/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slot-manage': '1' },
    body: '{}',
  });
  assert.equal(start.status, 409);
  assert.equal(start.json.ok, false);
  assert.equal(start.json.code, 'LOGIN_IN_PROGRESS');
});

test('POST /api/slots/login/cancel forwards slotId and returns cancelled state', async t => {
  const app = await withServer(t, { slotManager: fakeSlotManager() });
  const res = await req(`${app.url}/api/slots/login/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slot-manage': '1' },
    body: JSON.stringify({ slotId: 's1' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.state, 'cancelled');
});

test('POST /api/slots/remove requires JSON content-type and rejects oversized bodies', async t => {
  const app = await withServer(t, { slotManager: fakeSlotManager() });

  const badType = await req(`${app.url}/api/slots/remove`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'x-slot-manage': '1' },
    body: '{}',
  });
  assert.equal(badType.status, 415);

  const huge = await req(`${app.url}/api/slots/remove`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slot-manage': '1' },
    body: JSON.stringify({ accountId: 'x'.repeat(4000), confirm: true }),
  });
  assert.equal(huge.status, 413);
});

test('POST /api/slots/remove calls slotManager.removeSlot with accountId/confirm and returns its result', async t => {
  let receivedArgs = null;
  const app = await withServer(t, {
    slotManager: fakeSlotManager({
      removeSlot: async args => { receivedArgs = args; return { ok: true, state: 'removed' }; },
    }),
  });
  const res = await req(`${app.url}/api/slots/remove`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slot-manage': '1' },
    body: JSON.stringify({ accountId: 'widget-slot-1', confirm: true }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.state, 'removed');
  assert.equal(receivedArgs.accountId, 'widget-slot-1');
  assert.equal(receivedArgs.confirm, true);
});

test('POST /api/slots/relogin/start missing X-Slot-Manage header returns 403', async t => {
  const app = await withServer(t, { slotManager: fakeSlotManager({ startRelogin: () => ({ slotId: 'r1', state: 'starting' }) }) });
  const res = await req(`${app.url}/api/slots/relogin/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountId: 'codex-2' }),
  });
  assert.equal(res.status, 403);
});

test('POST /api/slots/relogin/start with extra body key returns 400', async t => {
  const app = await withServer(t, { slotManager: fakeSlotManager({ startRelogin: () => ({ slotId: 'r1', state: 'starting' }) }) });
  const res = await req(`${app.url}/api/slots/relogin/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slot-manage': '1' },
    body: JSON.stringify({ accountId: 'codex-2', extraKey: true }),
  });
  assert.equal(res.status, 400);
  assert.equal(res.json.code, 'INVALID_REQUEST');
});

test('POST /api/slots/relogin/start valid call forwards accountId to startRelogin', async t => {
  let calledWith = null;
  const app = await withServer(t, {
    slotManager: fakeSlotManager({
      startRelogin: (accountId) => { calledWith = accountId; return { slotId: 'r1', state: 'starting', loginUrl: null, error: null, account: null }; },
    }),
  });
  const res = await req(`${app.url}/api/slots/relogin/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slot-manage': '1' },
    body: JSON.stringify({ accountId: 'codex-5' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.slotId, 'r1');
  assert.equal(calledWith, 'codex-5');
});

test('GET /api/slots/identities returns identities and obeys security guards', async t => {
  const fakeIdentities = [
    { name: 'codex-1', expectedEmail: 'a@example.com', loggedInEmail: 'a@example.com', match: 'ok' },
    { name: 'codex-2', expectedEmail: 'b@example.com', loggedInEmail: 'c@example.com', match: 'mismatch' },
  ];
  const app = await withServer(t, {
    slotManager: fakeSlotManager({
      getSlotIdentities: async () => fakeIdentities,
    }),
  });

  // Valid GET request
  const validRes = await req(`${app.url}/api/slots/identities`, { method: 'GET' });
  assert.equal(validRes.status, 200);
  assert.equal(validRes.json.ok, true);
  assert.deepEqual(validRes.json.identities, fakeIdentities);

  // Method guard: POST returns 405
  const postRes = await req(`${app.url}/api/slots/identities`, { method: 'POST', body: '{}' });
  assert.equal(postRes.status, 405);

  // External origin guard: returns 403
  const badOriginRes = await req(`${app.url}/api/slots/identities`, {
    method: 'GET',
    headers: { origin: 'http://malicious.example.com' },
  });
  assert.equal(badOriginRes.status, 403);
});
