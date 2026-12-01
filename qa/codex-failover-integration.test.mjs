import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const implementation = new URL('../aa-impl.mjs', import.meta.url);
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const codex = (account_id, model = 'gpt-5.6-sol') => ({ vendor: 'codex', account_id, account_pool: 'teamcodex', model });
const worker = (...chain) => ({ role: 'worker', chain });
const agy = account_id => ({ vendor: 'antigravity', account_id, model: 'gemini-2.5-pro', transport: 'wsl', wsl_distro: 'fixture' });

const fakeCodex = String.raw`#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--help')) process.exit(0);
const value = key => args[args.indexOf(key) + 1];
const account = (args.join('\n').match(/X-TeamCodex-Account[^\n]*(codex-[12])/) || [])[1];
const target = args.includes('-C') ? value('-C') : process.cwd();
(async () => {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  fs.appendFileSync(process.env.AA_FIXTURE_LOG, JSON.stringify({ account, target }) + '\n');
  if (process.env.AA_FIXTURE_MODE === 'timeout') {
    setTimeout(() => {}, 5000);
  } else if (process.env.AA_FIXTURE_MODE === 'lock') {
    const release = setInterval(() => {
      if (!fs.existsSync(process.env.AA_FIXTURE_LOG + '.release')) return;
      clearInterval(release);
      fs.writeFileSync(path.join(target, 'result.txt'), 'unnamed worker\n');
      console.log('RESULT_OK::lock');
    }, 20);
  } else if (process.env.AA_FIXTURE_MODE === 'cross' || (process.env.AA_FIXTURE_MODE === 'review' && account === 'codex-1')) {
    if (process.env.AA_FIXTURE_MODE === 'cross') {
      if (account === 'codex-2' && !fs.existsSync(path.join(target, 'partial.txt'))) throw Error('partial work missing');
      fs.appendFileSync(path.join(target, 'partial.txt'), account + '\n');
    }
    console.error("You've hit your usage limit; resets in 30m");
    process.exitCode = 29;
  } else if (process.env.AA_FIXTURE_MODE === 'review') {
    console.log('REVIEW_FINDINGS_JSON: {"findings":[]}\nPASS');
  } else {
    fs.writeFileSync(path.join(target, 'result.txt'), account + '\n');
    console.log('RESULT_OK::telemetry');
  }
})();
`;

const fakeWsl = String.raw`
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const args = process.argv.slice(2);
assert.equal(args[args.indexOf('-d') + 1], 'fixture');
const commandIndex = args.indexOf('-e') + 1;
if (args[commandIndex] === 'test') {
  assert.equal(args[commandIndex + 1], '-x');
  assert.ok(args[commandIndex + 2]);
  process.exit(0);
}
const cdIndex = args.indexOf('--cd');
assert.ok(cdIndex >= 0 && args[cdIndex + 1]);
assert.equal(path.resolve(args[cdIndex + 1]), path.resolve(process.cwd()));
assert.ok(args.some(arg => arg.includes('[AA QUOTA CONTINUATION]')));
const target = process.cwd();
assert.equal(fs.readFileSync(path.join(target,'partial.txt'),'utf8').replace(/\r\n/g,'\n'), 'codex-1\ncodex-2\n');
fs.writeFileSync(path.join(target,'result.txt'), 'continued by agy\n');
fs.appendFileSync(process.env.AA_FIXTURE_LOG, JSON.stringify({ account: 'agy-3', target }) + '\n');
console.log('RESULT_OK::agy');
`;

test('Codex failover integration with offline provider fixtures', async t => {
  const root = mkdtempSync(join(resolve('.'), '.aa-failover-test-'));
  const restoreEnv = new Map();
  function env(key, value) {
    if (!restoreEnv.has(key)) restoreEnv.set(key, process.env[key]);
    process.env[key] = value;
  }
  const upstream = join(root, 'proxy.mjs');
  const bin = join(root, 'bin');
  const wsl = join(root, 'fake-wsl.cjs');
  mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), fakeCodex);
  writeFileSync(wsl, fakeWsl);
  writeFileSync(upstream, String.raw`
export function buildCodexProxyArgs(port, userArgs, options = {}) {
  const headers = JSON.stringify({ "X-TeamCodex-Account": options.accountName });
  return [
    "-c", "model_providers.teamcodex_proxy={\"base_url\":\"http://127.0.0.1:" + port + "/codex\"}",
    "-c", "model_provider=\"teamcodex_proxy\"",
    "-c", "model_providers.teamcodex_proxy.http_headers=" + headers,
    ...userArgs,
  ];
}
`);
  env('AA_CODEX_DIR', bin);
  env('AA_ACCOUNT_LEASE_DIR', join(root, 'leases'));

  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (command, args, options) => command === 'wsl.exe'
    ? spawn(process.execPath, [wsl, ...args], options) : spawn(command, args, options));
  syncBuiltinESMExports();

  let remaining = 100;
  const names = ['Codex 1', 'Codex 2'];
  const server = createServer((req, res) => {
    if (req.url === '/codex' || req.url.startsWith('/codex/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    if (req.url !== '/teamcodex/status' && req.url !== '/teamcodex/quota/status') {
      res.writeHead(404).end();
      return;
    }
    const timestamp = new Date().toISOString();
    const window = (windowDurationMins, remainingPercent) => ({ windowDurationMins, remainingPercent,
      usedPercent: 100 - remainingPercent, checkedAt: timestamp, resetsAt: new Date(Date.now() + 3600_000).toISOString() });
    const accounts = names.map((name, index) => {
      if (req.url === '/teamcodex/status') return { name, enabled: true, status: 'active' };
      return { name, ordinary: { primary: window(300, index === 0 ? remaining : 100), secondary: window(10080, 100) } };
    });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ accounts, timestamp }));
  });
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (server.listening) await new Promise(resolveClose => server.close(resolveClose));
    for (const [key, value] of restoreEnv) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    const verified = resolve(root);
    assert.equal(verified, root);
    assert.ok(verified.startsWith(join(resolve('.'), '.aa-failover-test-')));
    rmSync(verified, { recursive: true, force: true });
  });
  await new Promise((onListen, reject) => server.once('error', reject).listen(0, '127.0.0.1', onListen));

  async function fixture(mode, agents, policy = {}, timeouts = {}) {
    const cwd = join(root, mode);
    mkdirSync(cwd);
    git(cwd, 'init');
    git(cwd, 'config', 'user.name', 'AA Fixture');
    git(cwd, 'config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(cwd, 'feature.js'), 'export const value = 1;\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', 'initial');
    const base = git(cwd, 'rev-parse', 'HEAD');
    const config = join(root, `${mode}.json`);
    const log = join(root, `${mode}.jsonl`);
    writeFileSync(config, JSON.stringify({ version: 2, entry: 'pm', policy, timeouts,
      teamcodex: { enabled: true, module_path: upstream, base_url: `http://127.0.0.1:${server.address().port}/` },
      agents: { pm: { role: 'orchestrator', delegates_to: Object.keys(agents), chain: [{ vendor: 'antigravity', account_id: 'agy-2', model: null }] }, ...agents },
    }));
    env('AA_CONFIG', config);
    env('AA_STATE', join(root, `${mode}-state.json`));
    env('AA_FIXTURE_LOG', log);
    env('AA_FIXTURE_MODE', mode);
    const impl = await import(`${implementation.href}?failover-integration=${mode}`);
    return { impl, cwd, base, log, calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] };
  }

  await t.test('fresh Ordinary telemetry proactively skips the exhausted account', async () => {
    remaining = 0;
    try {
      const { impl, cwd, calls } = await fixture('telemetry', { 'worker-1': worker(codex('codex-1')), 'worker-2': worker(codex('codex-2')) });
      const result = await impl.delegateTask({ agent: 'worker-1', cwd, task: 'Make a fixture change.' });
      assert.equal(result.status, 'SUCCESS');
      assert.deepEqual(calls().map(call => call.account), ['codex-2']);
    } finally { remaining = 100; }
  });

  await t.test('default TIMEOUT does not launch Reserve or another account', async () => {
    const { impl, cwd, calls } = await fixture('timeout', { 'worker-1': worker(codex('codex-1'), codex('codex-2', 'gpt-5.6-luna')) }, {}, { attempt_ms: 800 });
    const result = await impl.delegateTask({ agent: 'worker-1', cwd, task: 'Wait for the fixture timeout.' });
    assert.equal(result.status, 'TIMEOUT');
    assert.equal(result.chain_attempts.length, 1);
    assert.equal(result.chain_attempts[0].failover_blocked_reason, 'TIMEOUT_NO_LUNA_BURN');
    assert.deepEqual(calls().map(call => call.account), ['codex-1']);
  });

  await t.test('concurrent dispatches cannot share an unnamed route', async () => {
    const { impl, cwd, calls, log } = await fixture('lock', { 'worker-1': worker({ vendor: 'codex', model: 'gpt-5.6-sol' }) }, {}, { attempt_ms: 15_000 });
    const args = { agent: 'worker-1', cwd, task: 'Make an unnamed-route fixture change.' };
    const first = impl.delegateTask(args);
    try {
      for (let attempt = 0; calls().length === 0 && attempt < 150; attempt++) await delay(20);
      assert.equal(calls().length, 1);
      const second = await impl.delegateTask(args);
      assert.equal(second.status, 'WAITING_FOR_SUCCESSOR');
      assert.equal(second.chain_attempts[0].verdict, 'ACCOUNT_LOCKED');
      assert.equal(second.chain_attempts[0].process_started, false);
    } finally {
      writeFileSync(`${log}.release`, '');
      assert.equal((await first).status, 'SUCCESS');
    }
    assert.equal(calls().length, 1);
  });

  await t.test('WSL-shaped Antigravity successor inherits the Codex worktree and excludes PM quota', async () => {
    const { impl, cwd, calls } = await fixture('cross', { 'worker-1': worker(codex('codex-1')), 'worker-2': worker(codex('codex-2')),
      'worker-3': worker(agy('agy-2')), 'worker-4': worker(agy('agy-3')) }, { codex_cross_provider_failover: true });
    const result = await impl.delegateTask({ agent: 'worker-1', cwd, task: 'Complete the partial fixture change.' });
    assert.equal(result.status, 'SUCCESS', JSON.stringify(result.chain_attempts));
    assert.deepEqual(calls().map(call => call.account), ['codex-1', 'codex-2', 'agy-3']);
    assert.equal(new Set(calls().map(call => resolve(call.target))).size, 1);
    assert.ok(result.chain_attempts[2].continuation_same_worktree);
    assert.match(git(result.worktree, 'show', 'HEAD:result.txt'), /continued by agy/);
  });

  await t.test('automatic fast review crosses slots without falling back to its author', async () => {
    const { impl, cwd, base, calls } = await fixture('review', { 'worker-1': worker(codex('codex-1')), 'worker-2': worker(codex('codex-2')) });
    writeFileSync(join(cwd, 'feature.js'), 'export const value = 2;\n');
    git(cwd, 'commit', '-am', 'change value');
    const result = await impl.handleToolCall('aa_review', { cwd, base_sha: base, candidate_sha: git(cwd, 'rev-parse', 'HEAD'),
      author_agent: 'author', author_account: 'author-account', author_vendor: 'claude' });
    assert.equal(result.review_verdict, 'PASS', JSON.stringify(result.chain_attempts));
    assert.equal(result.review_agent, 'worker-2');
    assert.equal(result.diversity_ok, true);
    assert.deepEqual(calls().map(call => call.account), ['codex-1', 'codex-2']);
  });
});
