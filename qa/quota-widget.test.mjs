import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test, { describe, it } from 'node:test';
import {
  normalizeStatus,
  mergeQuotaStatus,
  createStatusPayload,
  startServer,
  validateUpstreamUrl,
  normalizePercentage,
  normalizeQuotaPercentage,
  normalizeResetTimestamp,
  normalizeAccountName
} from '../quota-widget/server.mjs';

// Helper to start a temporary mock upstream HTTP server
function createMockUpstreamServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const url = `http://127.0.0.1:${port}/teamclaude/status`;
      resolve({
        server,
        url,
        stop: () => new Promise((res) => server.close(res))
      });
    });
    server.on('error', reject);
  });
}

// Helper to fetch HTTP response as string/json
function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (chunk) => body += chunk);
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body
        });
      });
    }).on('error', reject);
  });
}

// Helper to send raw HTTP request without client-side URL normalization
function rawHttpGet(port, path) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ port, host: '127.0.0.1' }, () => {
      client.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    client.on('data', (chunk) => data += chunk.toString('utf8'));
    client.on('end', () => {
      const match = data.match(/^HTTP\/1\.1 (\d+)/);
      const statusCode = match ? parseInt(match[1], 10) : 0;
      resolve({ statusCode, raw: data });
    });
    client.on('error', reject);
  });
}

describe('quota-widget unit tests', () => {
  it('normalizeStatus handles valid normal 3-account fixture correctly with strict whitelist', () => {
    const fixture = {
      currentAccount: 'codex-1',
      switchThreshold: 0.8,
      authSecret: 'secret_token_123', // sensitive field to be excluded
      accounts: [
        {
          name: 'codex-1',
          status: 'active',
          enabled: true,
          priority: 1,
          internalToken: 'abc', // sensitive
          quota: {
            unified5h: 0.855,
            unified7d: 0.92,
            unified5hReset: 1788791400000, // epoch ms number
            unified7dReset: '1789171200000' // epoch ms string
          }
        },
        {
          name: 'codex-2',
          status: 'idle',
          enabled: true,
          priority: 2,
          quota: {
            unified5h: 1, // 1 is 100% utilization -> 0% remaining
            unified7d: 100.0, // 100% utilization -> 0% remaining
            unified5hReset: null,
            unified7dReset: null
          }
        },
        {
          name: 'codex-3',
          status: 'cooling_down',
          enabled: true,
          priority: 3,
          quota: {
            unified5h: 0.12, // 12% utilization -> 88% remaining
            unified7d: 0.45, // 45% utilization -> 55% remaining
            unified5hReset: '2026-09-07T13:00:00Z',
            unified7dReset: '2026-09-10T00:00:00Z'
          }
        }
      ]
    };

    const normalized = normalizeStatus(fixture);
    assert.equal(normalized.ok, true);
    assert.equal(normalized.error, null);
    assert.equal(normalized.currentAccount, 'Codex 1');
    assert.equal(normalized.switchThreshold, 80);
    assert.equal(normalized.accounts.length, 3);
    assert.equal(normalized.authSecret, undefined);

    const acc1 = normalized.accounts[0];
    assert.equal(acc1.name, 'Codex 1');
    assert.equal(acc1.status, 'active');
    assert.equal(acc1.quotaAvailable, true);
    assert.equal(acc1.quota.unified5h, 14.5);
    assert.equal(acc1.quota.unified7d, 8.0);
    assert.equal(acc1.quota.unified5hReset, '2026-09-07T14:30:00.000Z');
    assert.equal(acc1.quota.unified7dReset, '2026-09-12T00:00:00.000Z');
    assert.equal(acc1.internalToken, undefined);

    const acc2 = normalized.accounts[1];
    assert.equal(acc2.name, 'Codex 2');
    assert.equal(acc2.status, 'idle');
    assert.equal(acc2.quotaAvailable, true);
    assert.equal(acc2.quota.unified5h, 0);
    assert.equal(acc2.quota.unified7d, 0);

    const acc3 = normalized.accounts[2];
    assert.equal(acc3.name, 'Codex 3');
    assert.equal(acc3.status, 'cooling_down');
    assert.equal(acc3.quotaAvailable, true);
    assert.equal(acc3.quota.unified5h, 88);
    assert.equal(acc3.quota.unified7d, 55);
  });

  it('normalizePercentage converts 0..1 fractions and preserves 0..100 percentages, rejecting invalid values', () => {
    assert.equal(normalizePercentage(0.61), 61);
    assert.equal(normalizePercentage(1), 100);
    assert.equal(normalizePercentage(0), 0);
    assert.equal(normalizePercentage(85.5), 85.5);
    assert.equal(normalizePercentage(100), 100);

    // Invalid / out of range
    assert.equal(normalizePercentage(-0.5), null);
    assert.equal(normalizePercentage(105), null);
    assert.equal(normalizePercentage(NaN), null);
    assert.equal(normalizePercentage(Infinity), null);
    assert.equal(normalizePercentage(null), null);
    assert.equal(normalizePercentage("50"), null);
  });

  it('normalizeQuotaPercentage converts utilization fraction/percentage to remaining percentage (100 - utilization)', () => {
    assert.equal(normalizeQuotaPercentage(1), 0); // 1.0 utilization -> 0% remaining
    assert.equal(normalizeQuotaPercentage(0.66), 34); // 0.66 utilization -> 34% remaining
    assert.equal(normalizeQuotaPercentage(0.27), 73); // 0.27 utilization -> 73% remaining
    assert.equal(normalizeQuotaPercentage(0), 100); // 0 utilization -> 100% remaining
    assert.equal(normalizeQuotaPercentage(0.855), 14.5);
    assert.equal(normalizeQuotaPercentage(100), 0);

    // Invalid / out of range
    assert.equal(normalizeQuotaPercentage(-0.5), null);
    assert.equal(normalizeQuotaPercentage(105), null);
    assert.equal(normalizeQuotaPercentage(NaN), null);
    assert.equal(normalizeQuotaPercentage(Infinity), null);
    assert.equal(normalizeQuotaPercentage(null), null);
    assert.equal(normalizeQuotaPercentage("50"), null);
  });

  it('normalizeResetTimestamp parses ISO string, epoch ms number, and epoch ms string correctly', () => {
    const iso = '2026-09-07T14:30:00.000Z';
    const epochNum = 1788791400000;
    const epochStr = '1788791400000';

    assert.equal(normalizeResetTimestamp(iso), '2026-09-07T14:30:00.000Z');
    assert.equal(normalizeResetTimestamp(epochNum), '2026-09-07T14:30:00.000Z');
    assert.equal(normalizeResetTimestamp(epochStr), '2026-09-07T14:30:00.000Z');

    assert.equal(normalizeResetTimestamp('invalid_date'), null);
    assert.equal(normalizeResetTimestamp(-100), null);
    assert.equal(normalizeResetTimestamp(null), null);
  });

  it('normalizeAccountName standardizes live account names', () => {
    assert.equal(normalizeAccountName('codex-1'), 'Codex 1');
    assert.equal(normalizeAccountName('codex-2'), 'Codex 2');
    assert.equal(normalizeAccountName('codex-3'), 'Codex 3');
    assert.equal(normalizeAccountName('Codex 1'), 'Codex 1');
    assert.equal(normalizeAccountName(' Custom Account '), 'Custom Account');
    assert.equal(normalizeAccountName(null), null);
  });

  it('normalizeStatus handles partial malformed fixture gracefully without cross-account/window interference', () => {
    const fixture = {
      currentAccount: 'codex-2',
      switchThreshold: 1, // live value 1 -> 100%
      accounts: [
        {
          name: 'codex-1',
          status: 'active',
          enabled: true,
          priority: 1,
          quota: { unified5h: -10, unified7d: 0.8 } // unified5h invalid, unified7d valid fraction 0.8 -> remaining 20%
        },
        {
          name: 'codex-2',
          status: 'idle',
          enabled: true,
          priority: 2,
          quota: null // malformed quota
        },
        null // malformed account object
      ]
    };

    const normalized = normalizeStatus(fixture);
    assert.equal(normalized.ok, true);
    assert.equal(normalized.currentAccount, 'Codex 2');
    assert.equal(normalized.switchThreshold, 100);
    assert.equal(normalized.accounts.length, 3);

    // Acc 1: unified5h is null, unified7d is 20, quotaAvailable is true
    assert.equal(normalized.accounts[0].quotaAvailable, true);
    assert.equal(normalized.accounts[0].quota.unified5h, null);
    assert.equal(normalized.accounts[0].quota.unified7d, 20);

    // Acc 2: malformed quota
    assert.equal(normalized.accounts[1].quotaAvailable, false);
    assert.equal(normalized.accounts[1].error, 'Quota data unavailable');

    // Acc 3: malformed object
    assert.equal(normalized.accounts[2].quotaAvailable, false);
    assert.equal(normalized.accounts[2].error, 'Malformed account object');
  });

  it('normalizeStatus handles completely invalid/null payload', () => {
    const normalizedNull = normalizeStatus(null);
    assert.equal(normalizedNull.ok, false);
    assert.match(normalizedNull.error, /invalid or empty/i);

    const normalizedString = normalizeStatus("invalid string payload");
    assert.equal(normalizedString.ok, false);
    assert.match(normalizedString.error, /invalid or empty/i);
  });

  it('createStatusPayload generates correct standard structure', () => {
    const payload = createStatusPayload({
      ok: true,
      currentAccount: 'Codex 1',
      switchThreshold: 80,
      accounts: []
    });
    assert.equal(payload.ok, true);
    assert.equal(payload.currentAccount, 'Codex 1');
    assert.equal(payload.switchThreshold, 80);
    assert.deepEqual(payload.accounts, []);
    assert.ok(payload.timestamp);
  });

  it('validateUpstreamUrl enforces strict loopback and path contract', () => {
    assert.equal(
      validateUpstreamUrl('http://127.0.0.1:3457/teamclaude/status'),
      'http://127.0.0.1:3457/teamclaude/status'
    );
    assert.equal(
      validateUpstreamUrl('http://127.0.0.1:3457/teamcodex/status'),
      'http://127.0.0.1:3457/teamcodex/status'
    );

    // External IP / hostname forbidden
    assert.throws(() => validateUpstreamUrl('http://example.com/teamclaude/status'), /hostname must be loopback/);
    assert.throws(() => validateUpstreamUrl('http://192.168.1.1/teamclaude/status'), /hostname must be loopback/);
    assert.throws(() => validateUpstreamUrl('http://localhost/teamclaude/status'), /hostname must be loopback/);

    // Non-http protocol forbidden
    assert.throws(() => validateUpstreamUrl('https://127.0.0.1:3457/teamclaude/status'), /must use http/);

    // Userinfo forbidden
    assert.throws(() => validateUpstreamUrl('http://user:pass@127.0.0.1:3457/teamclaude/status'), /must not contain userinfo/);

    // Query parameters forbidden
    assert.throws(() => validateUpstreamUrl('http://127.0.0.1:3457/teamclaude/status?foo=bar'), /must not contain query/);

    // Hash fragment forbidden
    assert.throws(() => validateUpstreamUrl('http://127.0.0.1:3457/teamclaude/status#hash'), /must not contain hash/);

    // Invalid path forbidden
    assert.throws(() => validateUpstreamUrl('http://127.0.0.1:3457/invalid/path'), /Invalid upstream URL path/);
  });
});

describe('quota-widget server integration tests', () => {
  it('GET / serves HTML index page', async () => {
    const app = await startServer({ host: '127.0.0.1', port: 0 });
    try {
      const res = await httpGet(`${app.url}/`);
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'], /text\/html/);
      assert.match(res.body, /TeamCodex 4-Account Quota/);
    } finally {
      await app.stop();
    }
  });

  it('Static path guard prevents path traversal and sibling directory attacks', async () => {
    const app = await startServer({ host: '127.0.0.1', port: 0 });
    try {
      const resTraversal = await rawHttpGet(app.port, '/../server.mjs');
      assert.equal(resTraversal.statusCode, 403);

      const resEscapedTraversal = await rawHttpGet(app.port, '/%2e%2e/server.mjs');
      assert.equal(resEscapedTraversal.statusCode, 403);
    } finally {
      await app.stop();
    }
  });

  it('GET /health returns server status ok when upstream is connected', async () => {
    const mockUpstream = await createMockUpstreamServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    const app = await startServer({ host: '127.0.0.1', port: 0, upstream: mockUpstream.url });
    try {
      const res = await httpGet(`${app.url}/health`);
      assert.equal(res.statusCode, 200);
      const json = JSON.parse(res.body);
      assert.equal(json.status, 'ok');
      assert.equal(json.server, 'quota-widget');
      assert.equal(json.upstream.ok, true);
      assert.equal(json.upstream.status, 'connected');
    } finally {
      await app.stop();
      await mockUpstream.stop();
    }
  });

  it('GET /api/status returns purified 3-account JSON with remaining percentages when upstream is normal', async () => {
    const mockUpstream = await createMockUpstreamServer((req, res) => {
      if (req.url === '/teamcodex/quota/status') {
        res.end(JSON.stringify({ checkedAt: Date.now(), accounts: [90, 100, 10].map((used, i) => ({ name: `codex-${i + 1}`, ordinary: {
          primary: { windowDurationMins: 300, usedPercent: used, resetsAt: Date.now() + 3600000 }, secondary: { windowDurationMins: 10080, usedPercent: [95, 100, 20][i], resetsAt: Date.now() + 86400000 }
        } })) }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        currentAccount: 'codex-1',
        switchThreshold: 0.8,
        accounts: [
          { name: 'codex-1', status: 'active', enabled: true, priority: 1, quota: { unified5h: 0.90, unified7d: 0.95 } },
          { name: 'codex-2', status: 'idle', enabled: true, priority: 2, quota: { unified5h: 1, unified7d: 1 } },
          { name: 'codex-3', status: 'cooling_down', enabled: true, priority: 3, quota: { unified5h: 0.10, unified7d: 0.20 } }
        ]
      }));
    });

    const app = await startServer({ host: '127.0.0.1', port: 0, upstream: mockUpstream.url });
    try {
      const res = await httpGet(`${app.url}/api/status`);
      assert.equal(res.statusCode, 200);
      const json = JSON.parse(res.body);
      assert.equal(json.ok, true);
      assert.equal(json.currentAccount, 'Codex 1');
      assert.equal(json.switchThreshold, 80);
      assert.equal(json.accounts.length, 3);
      assert.equal(json.accounts[0].name, 'Codex 1');
      assert.equal(json.accounts[0].quota.unified5h, 10);
      assert.equal(json.accounts[0].quota.unified7d, 5);
      assert.equal(json.accounts[1].name, 'Codex 2');
      assert.equal(json.accounts[1].quota.unified5h, 0);
      assert.equal(json.accounts[1].quota.unified7d, 0);
      assert.equal(json.accounts[2].name, 'Codex 3');
      assert.equal(json.accounts[2].quota.unified5h, 90);
      assert.equal(json.accounts[2].quota.unified7d, 80);
    } finally {
      await app.stop();
      await mockUpstream.stop();
    }
  });

  it('GET /api/status handles responses exceeding 64 KiB size limit gracefully', async () => {
    const mockUpstream = await createMockUpstreamServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // Write payload exceeding 64 KiB
      const largePayload = JSON.stringify({
        currentAccount: 'Codex 1',
        overflowData: 'A'.repeat(70 * 1024)
      });
      res.end(largePayload);
    });

    const app = await startServer({ host: '127.0.0.1', port: 0, upstream: mockUpstream.url });
    try {
      const res = await httpGet(`${app.url}/api/status`);
      assert.equal(res.statusCode, 200);
      const json = JSON.parse(res.body);
      assert.equal(json.ok, false);
      assert.match(json.error, /exceeded size limit/i);
    } finally {
      await app.stop();
      await mockUpstream.stop();
    }
  });

  it('GET /api/status and /health handle upstream failure boundedly without crashing', async () => {
    // Upstream port that does not exist to simulate connection refusal
    const app = await startServer({ host: '127.0.0.1', port: 0, upstream: 'http://127.0.0.1:59999/teamclaude/status' });
    try {
      const statusRes = await httpGet(`${app.url}/api/status`);
      assert.equal(statusRes.statusCode, 200);
      const statusJson = JSON.parse(statusRes.body);
      assert.equal(statusJson.ok, false);
      assert.match(statusJson.error, /connection error|refused/i);

      const healthRes = await httpGet(`${app.url}/health`);
      assert.equal(healthRes.statusCode, 200);
      const healthJson = JSON.parse(healthRes.body);
      assert.equal(healthJson.status, 'ok');
      assert.equal(healthJson.upstream.ok, false);
      assert.equal(healthJson.upstream.status, 'degraded');
    } finally {
      await app.stop();
    }
  });

  it('SSRF prevention: user cannot pass invalid or external upstream URLs', async () => {
    assert.throws(() => {
      startServer({ host: '127.0.0.1', port: 0, upstream: 'http://169.254.169.254/latest/meta-data' });
    }, /hostname must be loopback/);
  });

  it('validateUpstreamUrl rejects prefix variants like /teamcodex/secret', () => {
    assert.throws(() => validateUpstreamUrl('http://127.0.0.1:3457/teamcodex/secret'), /Invalid upstream URL path/);
    assert.throws(() => validateUpstreamUrl('http://127.0.0.1:3457/teamclaude/status/extra'), /Invalid upstream URL path/);
  });

  it('startServer rejects non-loopback host parameter', async () => {
    assert.throws(() => {
      startServer({ host: '0.0.0.0', port: 0 });
    }, /Server host must be loopback 127.0.0.1/);

    assert.throws(() => {
      startServer({ host: '192.168.1.100', port: 0 });
    }, /Server host must be loopback 127.0.0.1/);
  });

  it('normalizeStatus sorts accounts by priority ascending and handles non-finite priorities', () => {
    const fixture = {
      accounts: [
        { name: 'codex-3', priority: 3, status: 'cooling_down' },
        { name: 'codex-1', priority: 1, status: 'active' },
        { name: 'codex-2', priority: NaN, status: 'idle' } // NaN priority falls back to index + 1 (3)
      ]
    };

    const normalized = normalizeStatus(fixture);
    assert.equal(normalized.accounts.length, 3);
    assert.equal(normalized.accounts[0].name, 'Codex 1');
    assert.equal(normalized.accounts[0].priority, 1);
    assert.equal(normalized.accounts[1].name, 'Codex 3');
    assert.equal(normalized.accounts[1].priority, 3);
    assert.equal(normalized.accounts[2].name, 'Codex 2');
    assert.equal(normalized.accounts[2].priority, 3); // index (2) + 1 = 3
  });

  it('Static file handler responds with 400 Bad Request on malformed percent encoding', async () => {
    const app = await startServer({ host: '127.0.0.1', port: 0 });
    try {
      const resMalformed = await rawHttpGet(app.port, '/invalid%2');
      assert.equal(resMalformed.statusCode, 400);
      assert.match(resMalformed.raw, /Invalid URI encoding/);
    } finally {
      await app.stop();
    }
  });

  it('All static and API responses include required security headers', async () => {
    const mockUpstream = await createMockUpstreamServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    const app = await startServer({ host: '127.0.0.1', port: 0, upstream: mockUpstream.url });
    try {
      const resIndex = await httpGet(`${app.url}/`);
      assert.equal(resIndex.headers['cache-control'], 'no-store');
      assert.equal(resIndex.headers['x-content-type-options'], 'nosniff');
      assert.equal(resIndex.headers['x-frame-options'], 'DENY');

      const resApi = await httpGet(`${app.url}/api/status`);
      assert.equal(resApi.headers['cache-control'], 'no-store');
      assert.equal(resApi.headers['x-content-type-options'], 'nosniff');
      assert.equal(resApi.headers['x-frame-options'], 'DENY');

      const resHealth = await httpGet(`${app.url}/health`);
      assert.equal(resHealth.headers['cache-control'], 'no-store');
      assert.equal(resHealth.headers['x-content-type-options'], 'nosniff');
      assert.equal(resHealth.headers['x-frame-options'], 'DENY');
    } finally {
      await app.stop();
      await mockUpstream.stop();
    }
  });

  it('GET /api/status handles upstream response error event gracefully without crashing', async () => {
    const mockUpstream = await createMockUpstreamServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"ok": false');
      // Abort response socket abruptly to trigger res error
      res.destroy();
    });

    const app = await startServer({ host: '127.0.0.1', port: 0, upstream: mockUpstream.url });
    try {
      const res = await httpGet(`${app.url}/api/status`);
      assert.equal(res.statusCode, 200);
      const json = JSON.parse(res.body);
      assert.equal(json.ok, false);
      assert.ok(json.error);
    } finally {
      await app.stop();
      await mockUpstream.stop();
    }
  });
});

const quotaNow = 1789120000000;
const quotaFixture = () => ({ checkedAt: quotaNow, accounts: [1, 2, 3, 4].map(n => ({ name: `codex-${n}`, ordinary: {
  primary: { windowDurationMins: 300, usedPercent: n === 4 ? 21 : 0, resetsAt: 1789140838000 },
  secondary: { windowDurationMins: 10080, usedPercent: n === 4 ? 20 : 16, resetsAt: 1789700000000 }
}, reserve: n === 4 ? { primary: { windowDurationMins: 10080, usedPercent: 7, resetsAt: 1789700000000 }, secondary: null } : null })) });
const routingFixture = () => normalizeStatus({ accounts: [1, 2, 3, 4].map(n => ({ name: `codex-${n}`, quota: { unified5h: 0.07 } })) });
test('F1: whitespace routing identity cannot join a trimmed quota identity', () => {
  const routing = normalizeStatus({ accounts: [{ name: ' codex-1 ', quota: { unified5h: 0 } }] });
  const result = mergeQuotaStatus(routing, quotaFixture(), quotaNow).accounts[0];
  assert.equal(result.quota.unified5h, null);
  assert.equal(result.quota.unified7d, null);
  assert.equal(result.quotaAvailable, false);
  assert.equal(result.accountId, ' codex-1 ');
  assert.equal(result.name, 'Codex 1');
  assert.equal(mergeQuotaStatus(routingFixture(), quotaFixture(), quotaNow).accounts[0].quota.unified5h, 100);
});

test('F1: duplicate routing identities leave both accounts unknown without affecting a unique account', () => {
  const routing = normalizeStatus({ accounts: ['codex-1', 'codex-1', 'codex-2'].map(name => ({ name, quota: { unified5h: 0 } })) });
  const result = mergeQuotaStatus(routing, quotaFixture(), quotaNow);
  for (const account of result.accounts.slice(0, 2)) {
    assert.equal(account.quota.unified5h, null);
    assert.equal(account.quota.unified7d, null);
    assert.equal(account.quotaAvailable, false);
  }
  assert.equal(result.accounts[2].quota.unified5h, 100);
  assert.equal(result.accounts[2].quota.unified7d, 84);
});

for (const mode of ['invalid', 'missing', 'null', 'valid']) {
  test(`F2: ${mode} reset with zero used distinguishes unknown from full remaining`, () => {
    const data = quotaFixture();
    const raw = data.accounts[3];
    for (const window of [raw.ordinary.primary, raw.ordinary.secondary, raw.reserve.primary]) {
      window.usedPercent = 0;
      if (mode === 'invalid') window.resetsAt = 'bad-date';
      if (mode === 'missing') delete window.resetsAt;
      if (mode === 'null') window.resetsAt = null;
    }
    const account = mergeQuotaStatus(routingFixture(), data, quotaNow).accounts[3];
    const expected = mode === 'valid' ? 100 : null;
    assert.equal(account.quota.unified5h, expected);
    assert.equal(account.quota.unified7d, expected);
    assert.equal(account.quotaAvailable, mode === 'valid');
    for (const window of [account.pools.ordinary.primary, account.pools.ordinary.secondary, account.pools.reserve.primary]) {
      assert.equal(window.remainingPercent, expected);
      assert.equal(window.usedPercent, mode === 'valid' ? 0 : null);
      if (mode === 'valid') assert.ok(Date.parse(window.resetsAt) > quotaNow);
      else assert.equal(window.resetsAt, null);
    }
  });
}

test('four accounts: c2/c3 full ordinary and exact reset; c4 reserve is seven days', () => {
  const result = mergeQuotaStatus(routingFixture(), quotaFixture(), quotaNow);
  assert.equal(result.accounts.length, 4);
  for (const i of [1, 2]) {
    assert.equal(result.accounts[i].quota.unified5h, 100);
    assert.equal(result.accounts[i].quota.unified7d, 84);
    assert.equal(Date.parse(result.accounts[i].quota.unified5hReset), 1789140838000);
    assert.equal(result.accounts[i].pools.reserve.primary, null);
  }
  const c4 = result.accounts[3];
  assert.equal(c4.quota.unified5h, 79); assert.equal(c4.quota.unified7d, 80);
  assert.equal(c4.pools.reserve.primary.windowDurationMins, 10080);
  assert.equal(c4.pools.reserve.primary.remainingPercent, 93);
  assert.equal(c4.pools.reserve.secondary, null);
});
test('absent, expired, stale, duplicate and inexact quota identities never revive legacy values', () => {
  for (const mode of ['missing', 'expired', 'stale', 'duplicate', 'inexact', 'error']) {
    const data = quotaFixture();
    if (mode === 'expired') data.accounts[0].ordinary.primary.resetsAt = quotaNow;
    if (mode === 'stale') data.checkedAt = quotaNow - 300001;
    if (mode === 'duplicate') data.accounts.push(data.accounts[0]);
    if (mode === 'inexact') data.accounts[0].name = 'Codex 1';
    if (mode === 'error') data.accounts[0].ordinary.error = 'offline';
    const result = mergeQuotaStatus(routingFixture(), mode === 'missing' ? null : data, quotaNow);
    assert.equal(result.accounts[0].quota.unified5h, null, mode);
  }
});
test('null and strings are unknown; percentage one is one percent; duration must match', () => {
  for (const value of [null, undefined, '0', false, -1, 101]) {
    const data = quotaFixture(); data.accounts[0].ordinary.primary.usedPercent = value;
    assert.equal(mergeQuotaStatus(routingFixture(), data, quotaNow).accounts[0].quota.unified5h, null);
  }
  const data = quotaFixture(); data.accounts[0].ordinary.primary.usedPercent = 1;
  assert.equal(mergeQuotaStatus(routingFixture(), data, quotaNow).accounts[0].quota.unified5h, 99);
  data.accounts[0].ordinary.primary.windowDurationMins = 301;
  assert.equal(mergeQuotaStatus(routingFixture(), data, quotaNow).accounts[0].quota.unified5h, null);
});
test('quota fetch is cached and single-flight; unavailable new endpoint leaves ordinary unknown', async () => {
  let reads = 0;
  const upstream = await createMockUpstreamServer((req, res) => {
    if (req.url === '/teamcodex/quota/status') { reads++; res.writeHead(503); res.end('{}'); }
    else res.end(JSON.stringify({ accounts: [{ name: 'codex-1', quota: { unified5h: 0 } }] }));
  });
  const app = await startServer({ port: 0, upstream: upstream.url });
  try {
    const responses = await Promise.all([httpGet(`${app.url}/api/status`), httpGet(`${app.url}/api/status`)]);
    responses.push(await httpGet(`${app.url}/api/status`));
    assert.equal(reads, 1);
    for (const response of responses) assert.equal(JSON.parse(response.body).accounts[0].quota.unified5h, null);
  } finally { await app.stop(); await upstream.stop(); }
});
