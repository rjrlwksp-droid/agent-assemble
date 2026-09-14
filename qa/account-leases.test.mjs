import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate, checkpoint } from '../pm-relay/state.mjs';
import { CONTRACT_FIELDS } from '../core/operating-model.mjs';

// Set the default before either module captures it; never touch the live store.
const defaultLeaseRoot = mkdtempSync(join(tmpdir(), 'aa-lease-default-'));
const previousLeaseDir = process.env.AA_ACCOUNT_LEASE_DIR;
process.env.AA_ACCOUNT_LEASE_DIR = defaultLeaseRoot;
after(() => {
  if (previousLeaseDir === undefined) delete process.env.AA_ACCOUNT_LEASE_DIR;
  else process.env.AA_ACCOUNT_LEASE_DIR = previousLeaseDir;
  rmSync(defaultLeaseRoot, { recursive: true, force: true });
});
const { createAccountLeases } = await import('../core/account-leases.mjs');
const { operatingPlan, tryLockAccountId, unlockAccountId } = await import('../aa-impl.mjs');

test('process death releases stale lease; concurrent processes admit exactly one owner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-lease-race-'));
  const db = join(root, 'account-leases');
  const leases = createAccountLeases(db);
  const children = [];
  const moduleUrl = new URL('../core/account-leases.mjs', import.meta.url).href;
  try {
    const contend = () => Promise.all(Array.from({ length: 6 }, (_, i) => new Promise((resolve, reject) => {
      const script = `import { createAccountLeases } from ${JSON.stringify(moduleUrl)}; const l=createAccountLeases(${JSON.stringify(db)}); process.send(l.acquire('codex-1', 'child-${i}')); setInterval(()=>{},1000);`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
      children.push(child);
      child.once('message', result => resolve({ child, result }));
      child.once('error', reject);
      child.once('close', (code, signal) => reject(new Error(`child exited before result: ${code} (${signal || 'no signal'})\n${stderr}`)));
    })));
    let results = await contend();
    assert.equal(results.filter(r => r.result).length, 1);
    assert.equal(leases.acquire('codex-1', 'pm:parent'), false);
    const winner = results.find(r => r.result).child;
    const exited = once(winner, 'exit'); winner.kill(); await exited;
    results = await contend();
    assert.equal(results.filter(r => r.result).length, 1, 'stale generation admits one concurrent reclaimer');
    const replacement = results.find(r => r.result).child;
    const replacementExit = once(replacement, 'exit'); replacement.kill(); await replacementExit;
    assert.equal(leases.acquire('codex-1', 'pm:parent'), true);
    assert.equal(leases.snapshot()['codex-1'].taskId, 'pm:parent');
    leases.release('codex-1', 'wrong');
    assert.equal(leases.acquire('codex-1', 'worker:other'), false);
    leases.release('codex-1', 'pm:parent');
    assert.deepEqual(leases.snapshot(), {});
  } finally {
    await Promise.all(children.filter(c => c.exitCode === null && c.signalCode === null).map(async c => { const done = once(c, 'exit'); c.kill(); await done; }));
    rmSync(root, { recursive: true, force: true });
  }
});

test('worker API and PM use the same default account lease store', () => {
  const account = 'cross-api-' + process.pid;
  const pm = createAccountLeases();
  assert.equal(tryLockAccountId(account, 'worker-test'), true);
  try { assert.equal(pm.acquire(account, 'pm:test'), false); }
  finally { unlockAccountId(account, 'worker-test'); }
  assert.equal(pm.acquire(account, 'pm:test'), true);
  try { assert.equal(tryLockAccountId(account, 'worker-test'), false); }
  finally { pm.release(account, 'pm:test'); }
});

test('async operating plan awaits live provider and never uses healthy checkpoint fallback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-live-plan-'));
  const leases = createAccountLeases(join(root, 'account-leases'));
  const agents = { worker: { role: 'worker', chain: [{ vendor: 'codex', account_id: 'codex-2', model: 'gpt-6-astra', effort: 'low' }] } };
  const requirements = { ...Object.fromEntries(CONTRACT_FIELDS.map(key => [key, ['explicit requirement']])), confirmed: true, difficulty: 2 };
  const sample = { source: 'manual', observed_at: new Date().toISOString(), status: 'healthy', remaining_5h: 50, remaining_7d: 50 };
  try {
    activate({ session_id: 'plan', cwd: root, operating_model: true }, root);
    checkpoint({ session_id: 'plan', checkpoint: { requirements, pm_state: {}, verification: {}, results: [], telemetry: { 'codex-2': sample, 'codex-3': sample } } }, root);
    const ready = await operatingPlan({ pm_session_id: 'plan' }, { root, leases, agents, quotaProvider: async () => ({ 'codex-2': { ...sample, source: 'live-test' } }) });
    assert.equal(ready.workers.find(w => w.agent === 'worker').status, 'ready');
    leases.acquire('codex-2', 'pm:other-session');
    const held = await operatingPlan({ pm_session_id: 'plan' }, { root, leases, agents, quotaProvider: async () => ({ 'codex-2': sample }) });
    assert.match(held.workers.find(w => w.agent === 'worker').reason, /locked/);
    leases.release('codex-2', 'pm:other-session');
    let called = false;
    const plan = await operatingPlan({ pm_session_id: 'plan' }, { root, leases, agents, quotaProvider: async () => { await Promise.resolve(); called = true; return {}; } });
    assert.equal(called, true);
    assert.equal(plan.status, 'planned');
    assert.equal(plan.workers.filter(w => w.account).every(w => w.status === 'unavailable'), true);
    const thrown = await operatingPlan({ pm_session_id: 'plan' }, { root, leases, agents, quotaProvider: async () => { throw new Error('offline'); } });
    assert.deepEqual(thrown, plan);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Empty published directory can remain only if stale-owner cleanup was killed.
test('interrupted stale cleanup cannot wedge an account or remove a live replacement', async () => {
  const { mkdirSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'aa-empty-lease-'));
  const leases = createAccountLeases(root);
  try {
    mkdirSync(join(root, 'a-' + Buffer.from('codex-1').toString('hex')));
    assert.equal(leases.acquire('codex-1', 'pm:replacement'), true);
    assert.equal(leases.acquire('codex-1', 'worker:contender'), false);
    leases.release('codex-1', 'pm:replacement');
    assert.deepEqual(leases.snapshot(), {});
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Windows cleanup contention preserves a live replacement generation', async t => {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  assert.equal((await once(child, 'exit'))[0], 0);
  for (const code of ['EPERM', 'EACCES']) for (const phase of ['empty', 'stale-rmdir', 'stale-unlink']) {
    const root = mkdtempSync(join(tmpdir(), 'aa-lease-generation-'));
    const leases = createAccountLeases(root);
    const target = join(root, 'a-' + Buffer.from('codex-1').toString('hex'));
    fs.mkdirSync(target);
    const marker = join(target, 'owner-dead.json');
    if (phase !== 'empty') fs.writeFileSync(marker, JSON.stringify({ account: 'codex-1', owner: 'dead', pid: child.pid }));
    const operation = phase === 'stale-unlink' ? 'unlinkSync' : 'rmdirSync';
    const original = fs[operation];
    let injected = false;
    const mocked = t.mock.method(fs, operation, function (path, ...args) {
      if (path === (phase === 'stale-unlink' ? marker : target) && !injected) {
        injected = true;
        original(path, ...args);
        if (phase === 'stale-unlink') fs.rmdirSync(target);
        assert.equal(leases.acquire('codex-1', 'replacement'), true);
        throw Object.assign(new Error('simulated Windows cleanup contention'), { code });
      }
      return original(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(leases.acquire('codex-1', 'contender'), false);
      assert.equal(injected, true);
      assert.equal(leases.snapshot()['codex-1'].taskId, 'replacement');
      leases.release('codex-1', 'contender');
      assert.equal(leases.acquire('codex-1', 'replacement'), true);
      leases.release('codex-1', 'replacement');
      assert.deepEqual(leases.snapshot(), {});
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('persistent Windows read denial fails closed and preserves the owner', t => {
  const root = mkdtempSync(join(tmpdir(), 'aa-lease-denied-'));
  const leases = createAccountLeases(root);
  const target = join(root, 'a-' + Buffer.from('codex-1').toString('hex'));
  try {
    assert.equal(leases.acquire('codex-1', 'owner'), true);
    for (const code of ['EPERM', 'EACCES']) {
      const original = fs.readdirSync;
      const mocked = t.mock.method(fs, 'readdirSync', function (path, ...args) {
        if (path === target) throw Object.assign(new Error('simulated access denial'), { code });
        return original(path, ...args);
      });
      syncBuiltinESMExports();
      try { assert.equal(leases.acquire('codex-1', 'contender'), false); }
      finally { mocked.mock.restore(); syncBuiltinESMExports(); }
      assert.equal(leases.snapshot()['codex-1'].taskId, 'owner');
      assert.deepEqual(fs.readdirSync(root), ['a-' + Buffer.from('codex-1').toString('hex')]);
    }
    leases.release('codex-1', 'owner');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
