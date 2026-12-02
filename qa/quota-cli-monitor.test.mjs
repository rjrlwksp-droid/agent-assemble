import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectMonitorState, displayWidth, formatDuration, parseCliArgs,
  renderBar, renderDashboard, validateLoopbackUrl,
} from '../quota-widget/cli-monitor.mjs';

const now = Date.parse('2026-12-02T10:00:00Z');
const time = offset => new Date(now + offset).toISOString();
const cli = fileURLToPath(new URL('../quota-widget/cli-monitor.mjs', import.meta.url));
const quota = { unified5h: 1, unified7d: 80, unified5hReset: time(60000), unified7dReset: time(86400000) };
const accounts = [
  { name: 'Codex 1', accountId: 'codex-1', priority: 1, quota },
  { name: 'Codex 2', accountId: 'codex-2', priority: 2, quota },
];
const primary = { ok: true, currentAccount: 'Codex 1', accounts };
const routeStatus = { accounts: [{ name: 'codex-2', quota: { unified5h: 0.2, unified7d: 40 } }], currentAccount: 'codex-2' };
const agSnapshot = { updatedAt: time(-12000), groups: {
  gemini: { updatedAt: time(-12000), fiveHour: { remainingPercent: 64, resetsAt: time(100000) } },
  claude: { updatedAt: time(-3700000), weekly: { remainingPercent: 44, resetsAt: time(86400000) } },
} };
const alert = { provider: 'antigravity', account: 'agy-2', verdict: 'TOS_RECERT_REQUIRED',
  expires_at: time(180000), reason: 'not-for-output' };

function fixture(t) {
  const directory = mkdtempSync(fileURLToPath(new URL('./.quota-cli-', import.meta.url)));
  t.after(() => {
    for (const name of readdirSync(directory)) unlinkSync(join(directory, name));
    rmdirSync(directory);
  });
  return { now, aaStatePath: join(directory, '.aa-state.json'), env: {
    AGY_QUOTA_SNAPSHOT_PATH: join(directory, 'agy-quota-snapshot.json'),
    AGY_WSL_QUOTA_SNAPSHOT_PATH: join(directory, 'agy-wsl-quota-snapshot.json'),
  } };
}

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  t.after(() => server.listening && close());
  return { origin, close };
}

test('only literal localhost IPv4 HTTP URLs and bounded intervals are accepted', () => {
  assert.equal(validateLoopbackUrl('http://127.0.0.1:1234/api/status'), 'http://127.0.0.1:1234/api/status');
  for (const url of ['https://127.0.0.1/api/status', 'http://localhost', 'http://127.0.0.2', 'http://[::1]',
    'http://127.1', 'http://2130706433', 'http://127.000.0.1', 'http://127.0.0.1.evil.invalid',
    'http://user:pass@127.0.0.1', 'http://@127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1/#']) {
    assert.throws(() => validateLoopbackUrl(url));
  }
  assert.equal(parseCliArgs([], {}).interval, 5);
  assert.equal(parseCliArgs(['--interval', '1'], {}).interval, 2);
  assert.equal(parseCliArgs(['--interval', '999', '--json'], {}).interval, 300);
  assert.equal(parseCliArgs(['--json'], {}).once, true);
  assert.equal(parseCliArgs([], { NO_COLOR: '' }).noColor, true);
  assert.throws(() => parseCliArgs(['--interval', 'Infinity'], {}));
  assert.throws(() => parseCliArgs(['--status-url'], {}));
  assert.throws(() => parseCliArgs(['--unknown'], {}));
});

test('terminal cells account for Hangul, CJK, fullwidth forms, emoji, combining marks and ANSI', () => {
  assert.equal(displayWidth('한글漢字Ａa'), 11);
  assert.equal(displayWidth('한 e\u0301'), 4);
  assert.equal(displayWidth('\x1b[32m계정🇰🇷👩‍💻\x1b[0m'), 8);
  assert.equal(formatDuration(90061000), '1d 1h');
  assert.equal(formatDuration(61000), '1m 1s');
  assert.equal(formatDuration(-100), '0s');
  assert.equal(renderBar(null), '[----------] --');
  assert.equal(renderBar(75), '[########--] 75%');
});

test('six pools, columns, missing AG2 hint, stale age and quarantine render without ANSI on request', () => {
  const dashboard = renderDashboard({ ...primary, source: '3470', timestamp: time(0),
    accounts: [{ ...accounts[0], name: '코덱스 첫번째 계정', active: true, resetCredits: 0 }, accounts[1]],
    activity: { state: 'running', active: 2 }, antigravity: { ag2Missing: true, pools: [
      { name: 'AG1 Gem', updatedAt: time(-12000) }, { name: 'AG2 Cla', quarantined: true, updatedAt: time(-3700000) },
    ] } }, { live: true, color: true, noColor: true });
  for (const name of ['코덱스 첫번째 계정', 'Codex 2', 'AG1 Gem', 'AG1 Cla', 'AG2 Gem', 'AG2 Cla']) assert.ok(dashboard.includes(name));
  const codexRows = dashboard.split('Codex Pools\n')[1].split('\n\n')[0].split('\n').filter(line => line.includes('|'));
  assert.equal(codexRows.length, 3);
  assert.equal(new Set(codexRows.map(line => displayWidth(line.split('|')[0]))).size, 1);
  assert.match(dashboard, /1% \/ 1m 0s/);
  assert.match(dashboard, /\[ACTIVE\].*\| 0/);
  assert.match(dashboard, /AG1 Gem.*12s ago/);
  assert.match(dashboard, /AG2 Cla.*stale >1h \[ToS QUARANTINE\]/);
  assert.ok(dashboard.includes(String.raw`AG2 미연결: agy에서 /statusline C:\Users\허동호\AA\quota-widget\agy-statusline.cmd 실행`));
  assert.match(dashboard, /\[r\] Refresh  \[q\] Quit/);
  assert.ok(!dashboard.includes('\x1b'));
  assert.ok(renderDashboard({ ...primary, timestamp: time(0) }, { color: true }).includes('\x1b['));
});

test('primary combines status, activity, reset credits and bounded local AA health', async t => {
  const options = fixture(t);
  writeFileSync(options.aaStatePath, JSON.stringify({ account_health: { alert }, agents: {
    worker: { agent: '워커', state: 'COOLDOWN', account_id: 'codex-1', cooldown_until: time(30000), raw: 'not-for-output' },
  } }));
  const bodies = {
    '/api/status': { ...primary, antigravity: { pools: [{ accountId: 'agy2-gemini', updatedAt: time(-12000), quota }], tosQuarantine: [alert] } },
    '/api/activity': { state: 'running', active: [{ route: 'not-for-output' }] },
    '/api/reset/status': { ok: true, accounts: [{ accountId: 'codex-1', availableCount: 0 }] },
  };
  const requested = [];
  const server = await serve(t, (req, res) => { requested.push(req.url); res.end(JSON.stringify(bodies[req.url])); });
  const state = await collectMonitorState({ ...options, statusUrl: `${server.origin}/api/status` });
  assert.deepEqual(requested.sort(), Object.keys(bodies).sort());
  assert.equal(state.source, '3470');
  assert.equal(state.accounts[0].quota.unified5h, 1);
  assert.equal(state.accounts[0].resetCredits, 0);
  assert.equal(state.accounts[0].active, true);
  assert.deepEqual(state.activity, { state: 'running', active: 1 });
  assert.equal(state.antigravity.ag2Missing, false);
  assert.equal(state.antigravity.tosQuarantine.length, 1);
  assert.equal(state.antigravity.pools[3].quarantined, true);
  assert.equal(state.aa.workers[0].state, 'COOLDOWN');
  assert.ok(!JSON.stringify(state).includes('not-for-output'));
});

test('connection failure falls back to normalized upstream and both local files', async t => {
  const options = fixture(t);
  const dead = await serve(t, (_req, res) => res.end());
  await dead.close();
  const upstream = await serve(t, (req, res) => {
    assert.equal(req.url, '/teamclaude/status');
    res.end(JSON.stringify(routeStatus));
  });
  for (const path of Object.values(options.env)) writeFileSync(path, JSON.stringify(agSnapshot));
  writeFileSync(options.aaStatePath, JSON.stringify({ account_health: { alert } }));
  const state = await collectMonitorState({ ...options, statusUrl: `${dead.origin}/api/status`, upstreamUrl: `${upstream.origin}/teamclaude/status` });
  assert.equal(state.source, '3457+local');
  assert.equal(state.currentAccount, 'Codex 2');
  assert.equal(state.accounts[0].quota.unified5h, 80);
  assert.equal(state.accounts[0].quota.unified7d, 60);
  assert.equal(state.antigravity.pools[0].quota.unified5h, 64);
  assert.equal(state.antigravity.pools[3].quota.unified7d, 44);
  assert.equal(state.antigravity.pools[3].quarantined, true);
});

test('malformed status, oversized chunked responses, redirects and oversized AA state degrade safely', async t => {
  const options = fixture(t);
  writeFileSync(options.aaStatePath, JSON.stringify({ account_health: { alert }, filler: 'x'.repeat(1024 * 1024) }));
  const bad = await serve(t, (_req, res) => res.end('{bad'));
  const large = await serve(t, (_req, res) => { res.write(' '.repeat(64 * 1024)); res.end(JSON.stringify(routeStatus)); });
  const state = await collectMonitorState({ ...options, statusUrl: `${bad.origin}/api/status`, upstreamUrl: `${large.origin}/teamclaude/status` });
  assert.equal(state.ok, false);
  assert.deepEqual(state.accounts, []);
  assert.deepEqual(state.antigravity.tosQuarantine, []);
  assert.equal(state.antigravity.ag2Missing, true);

  let hits = 0;
  const target = await serve(t, (_req, res) => { hits++; res.end(JSON.stringify(primary)); });
  const redirect = await serve(t, (_req, res) => { res.writeHead(302, { Location: `${target.origin}/api/status` }); res.end(); });
  await collectMonitorState({ ...options, statusUrl: `${redirect.origin}/api/status`, upstreamUrl: `${bad.origin}/teamclaude/status` });
  assert.equal(hits, 0);
});

test('CLI --help runs from a lowercase Windows drive letter', { skip: process.platform !== 'win32' }, () => {
  const lowercaseDriveCli = cli.replace(/^[A-Z]:/i, drive => drive.toLowerCase());
  assert.match(lowercaseDriveCli, /^[a-z]:/);
  const result = spawnSync(process.execPath, [lowercaseDriveCli, '--help'], {
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage: monitor\.cmd /);
});

test('CLI --once --no-color and --json run against an ephemeral server', { timeout: 12000 }, async t => {
  const options = fixture(t);
  const server = spawn(process.execPath, ['-e', `
    const http = require('node:http');
    const server = http.createServer((req, res) => res.end(req.url === '/api/status' ? ${JSON.stringify(JSON.stringify(primary))} : '{}'));
    server.listen(0, '127.0.0.1', () => process.send(server.address().port));
    process.on('disconnect', () => server.close());
  `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  t.after(() => { if (server.connected) server.disconnect(); });
  const [port] = await once(server, 'message');
  const run = (...flags) => execFileSync(process.execPath, [cli, '--status-url', `http://127.0.0.1:${port}/api/status`, ...flags], {
    encoding: 'utf8', timeout: 5000, windowsHide: true, env: { ...process.env, ...options.env, AA_STATE: options.aaStatePath },
  });
  const text = run('--once', '--no-color');
  assert.match(text, /AA Unified Quota Monitor/);
  assert.match(text, /AG2 미연결/);
  assert.ok(!text.includes('\x1b'));
  const json = JSON.parse(run('--json'));
  assert.equal(json.accounts.length, 2);
  assert.equal(json.antigravity.pools.length, 4);
  assert.equal(json.source, '3470');
});
