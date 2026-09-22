// qa/quota-classification-reload.test.mjs — regression for the "stale cached
// agy.mjs" adapter-reload hazard (2026-09-21).
//
// A long-running AA process may reload adapters/codex.mjs and
// adapters/claude.mjs from disk after a fix lands, while an older
// adapters/agy.mjs module instance stays cached in the Node ES module
// registry under its original file URL (Node never re-reads a URL it has
// already resolved). If codex.mjs/claude.mjs import classifier symbols by
// name from './agy.mjs', that import either throws "does not provide export
// X" (when the symbol didn't exist yet in the stale cached version) or
// silently returns stale regex/helper behavior. adapters/error-classifier.mjs
// exists specifically to route around this: it is never part of the stale
// cache because it holds the current classifier implementation, so a fresh
// disk read always sees current behavior regardless of what is cached under
// adapters/agy.mjs's URL.
//
// This test reproduces the hazard against a real base git ref (a commit
// before adapters/error-classifier.mjs existed) rather than asserting
// against the current tree, so it fails loudly if a future change
// reintroduces a named import of classifier symbols from './agy.mjs' in
// codex.mjs/claude.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, copyFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// A commit predating adapters/error-classifier.mjs and its buildErrorRegion
// export — the "already cached, pre-fix" module instance a long-running
// process might be holding.
const BASE_REF = '2ccb1e4';

test('codex/claude classifier reload survives a stale cached pre-fix agy.mjs module instance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-classifier-reload-regress-'));
  for (const file of ['adapters/agy.mjs', 'adapters/codex.mjs', 'adapters/claude.mjs', 'adapters/effort-policy.mjs', 'bridge/tools/resolve-models.mjs']) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), execFileSync('git', ['-C', REPO_ROOT, 'show', `${BASE_REF}:${file}`], { windowsHide: true }));
  }
  // Warm the module cache with the stale pre-fix adapters/agy.mjs, simulating
  // a long-running process that imported it before the fix landed.
  await import(pathToFileURL(join(root, 'adapters/agy.mjs')).href);
  // Now simulate the reload: overwrite every current adapter file on disk,
  // including the new error-classifier.mjs, with today's tree.
  for (const name of readdirSync(join(REPO_ROOT, 'adapters')).filter(n => n.endsWith('.mjs'))) {
    copyFileSync(join(REPO_ROOT, 'adapters', name), join(root, 'adapters', name));
  }
  const results = [];
  for (const [name, symbol] of [['codex', 'classifyCodexDirect'], ['claude', 'classifyClaude']]) {
    const fn = (await import(pathToFileURL(join(root, 'adapters', `${name}.mjs`)).href + '?v=reload-regress'))[symbol];
    const observed = fn({ code: 1, stdout: 'user\nFix quota exhausted handling', stderr: 'ERROR: ECONNRESET', timedOut: false, idleTimedOut: false }, { files: [] });
    results.push({ name, verdict: observed.verdict });
  }
  for (const r of results) {
    assert.equal(r.verdict, 'TRANSIENT', `${r.name} classifier must reload with current behavior (got ${r.verdict}), not throw or fall back to stale cached agy.mjs exports`);
  }
});

test('runtime dependency imports bypass warmed pre-P1 disabled policy', async () => {
  const { readFileSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'aa-p1-runtime-regress-'));
  for (const file of ['core/operating-model.mjs','adapters/effort-policy.mjs','pm-relay/quota-adapter.mjs']) {
    mkdirSync(dirname(join(root,file)),{recursive:true});
    writeFileSync(join(root,file),execFileSync('git',['-C',REPO_ROOT,'show',`33b5986:${file}`],{windowsHide:true}));
  }
  mkdirSync(join(root,'quota-widget'));
  writeFileSync(join(root,'quota-widget/server.mjs'),'export const normalizeStatus=x=>x, normalizeResetTimestamp=x=>x, normalizeAccountName=x=>x;');
  writeFileSync(join(root,'pm-relay/state.mjs'),'export const ACCOUNTS=["codex-1","codex-2","codex-3","codex-4"];');
  await import(pathToFileURL(join(root,'core/operating-model.mjs')).href);
  await import(pathToFileURL(join(root,'pm-relay/quota-adapter.mjs')).href);
  for(const file of ['core/operating-model.mjs','core/account-health.mjs','core/candidate-scheduler.mjs','pm-relay/quota-adapter.mjs']) copyFileSync(join(REPO_ROOT,file),join(root,file));
  const source=readFileSync(join(REPO_ROOT,'aa-impl.mjs'),'utf8');
  const dependency=name=>{
    const spec=[...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(x=>x[1]).find(x=>x.includes(name));
    assert.ok(spec); return import(new URL(spec,pathToFileURL(join(root,'aa-impl.mjs'))).href);
  };
  const operating=await dependency('core/operating-model.mjs'), quota=await dependency('pm-relay/quota-adapter.mjs');
  const scheduler=await import(pathToFileURL(join(root,'core/candidate-scheduler.mjs')).href);
  const now=Date.now(),sample={source:'offline',observed_at:new Date(now).toISOString(),status:'disabled'};
  assert.equal(operating.quotaState(sample,now).status,'disabled');
  assert.equal(quota.mapStatusToTelemetry({accounts:[{name:'Codex 1',enabled:false}]},'offline',sample.observed_at)['codex-1'].status,'disabled');
  const entry={vendor:'codex',account_pool:'teamcodex',account_id:'codex-1',model:'gpt-5.6-sol'};
  const plan=scheduler.buildCandidateSchedule({requestedAgent:'a',requestedChain:[entry],agents:{a:{role:'worker',chain:[entry]}},state:{},telemetry:{'codex-1':sample},now});
  assert.equal(plan.candidates.length,0); assert.ok(plan.exclusions.some(x=>x.reason==='fresh telemetry disabled'));
});
