import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applicableHealth, migrateLegacyHealth, recordHealth } from '../core/account-health.mjs';
import { buildCandidateSchedule } from '../core/candidate-scheduler.mjs';

const implementationUrl = new URL('../aa-impl.mjs', import.meta.url);
const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

function repoAt(root, name) {
  const repo = join(root, name); mkdirSync(repo); git(repo, ['init']);
  git(repo, ['config', 'user.name', 'P1 Test']); git(repo, ['config', 'user.email', 'p1@test.local']);
  writeFileSync(join(repo, 'base.txt'), 'base\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'base']);
  return repo;
}

function proxyModule(root) {
  const path = join(root, 'proxy.mjs');
  writeFileSync(path, `export function buildCodexProxyArgs(port, args, options={}) { const headers=JSON.stringify({"X-TeamCodex-Account":options.accountName}); return ["-c", "model_providers.teamcodex_proxy={\\"base_url\\":\\"http://127.0.0.1:"+port+"/codex\\"}", "-c", "model_provider=\\"teamcodex_proxy\\"", "-c", "model_providers.teamcodex_proxy.http_headers="+headers, ...args]; }\n`);
  return path;
}

function fakeCodex(root) {
  const dir = join(root, 'bin'); mkdirSync(dir); const path = join(dir, 'codex');
  writeFileSync(path, `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
let prompt=''; process.stdin.setEncoding('utf8'); for await (const c of process.stdin) prompt+=c;
const a=process.argv.slice(2), target=a[a.indexOf('-C')+1], model=a[a.indexOf('-m')+1];
const account=(a.join(' ').match(/X-TeamCodex-Account[^ ]*(p1-codex-[1-9])/)||[])[1];
appendFileSync(process.env.P1_LOG, JSON.stringify({account,model,target,prompt})+'\\n');
if (account==='p1-codex-1') { if (!existsSync(join(target,'source.txt'))) writeFileSync(join(target,'source.txt'),'source\\n');
  if (process.env.P1_MODE==='model' && /sol/.test(model)) { console.error('ERROR: model quota exhausted; resets in 10m'); process.exitCode=29; }
  else if (process.env.P1_MODE==='account') { console.error('ERROR: account quota exhausted; resets in 10m'); process.exitCode=29; }
  else if (process.env.P1_MODE==='bare429') { console.error('429 Too Many Requests'); process.exitCode=29; }
  else { writeFileSync(join(target,'success.txt'),'same-account-family\\n'); console.log('RESULT_OK::same-account'); }
} else { if (!existsSync(join(target,'source.txt'))) throw new Error('partial source missing'); writeFileSync(join(target,'success.txt'),'successor\\n'); console.log('RESULT_OK::successor'); }
`, 'utf8'); chmodSync(path, 0o755); return dir;
}

function config(modulePath, statePath, withFamily = true) {
  return {
    version: 2, entry: 'pm', pm_primary_account: 'p1-codex-4',
    teamcodex: { enabled: true, module_path: modulePath, base_url: 'http://127.0.0.1:3457' },
    timeouts: { attempt_ms: 10_000, idle_ms: 10_000 },
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] },
      a: { role: 'worker', chain: [
        { vendor: 'codex', account_pool: 'teamcodex', account_id: 'p1-codex-1', model: 'gpt-5.6-sol' },
        ...(withFamily ? [{ vendor: 'codex', account_pool: 'teamcodex', account_id: 'p1-codex-1', model: 'gpt-5.6-luna' }] : []),
      ] },
      b: { role: 'worker', chain: [{ vendor: 'codex', account_pool: 'teamcodex', account_id: 'p1-codex-2', model: 'gpt-5.6-sol' }] },
      disabled: { role: 'worker', disabled: true, chain: [{ vendor: 'codex', account_pool: 'teamcodex', account_id: 'p1-codex-3', model: 'gpt-5.6-sol' }] },
      review: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', account_pool: 'teamcodex', account_id: 'p1-codex-5', model: 'gpt-5.6-sol' }] },
    }, statePath,
  };
}

async function load(root, cfg) {
  const configPath = join(root, `config-${Math.random()}.jsonc`);
  writeFileSync(configPath, JSON.stringify(cfg)); writeFileSync(cfg.statePath, JSON.stringify({ agents: {}, tasks: {}, quota_events: [] }));
  process.env.AA_CONFIG = configPath; process.env.AA_STATE = cfg.statePath;
  return import(`${implementationUrl.href}?p1=${Date.now()}-${Math.random()}`);
}
const rows = path => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
function cleanup(repo, result) { if (result?.worktree) try { git(repo, ['worktree', 'remove', result.worktree, '--force']); } catch {} if (result?.branch) try { git(repo, ['branch', '-D', result.branch]); } catch {} }

test('P1 model scope continues same account family; account scope crosses account and preserves the source tree', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-p1-successor-'));
  const old = Object.fromEntries(['AA_CONFIG','AA_STATE','AA_CODEX_DIR','P1_LOG','P1_MODE'].map(k => [k, process.env[k]]));
  const results = [];
  try {
    const modulePath = proxyModule(root); process.env.AA_CODEX_DIR = fakeCodex(root);
    for (const mode of ['model', 'account']) {
      process.env.P1_MODE = mode; process.env.P1_LOG = join(root, `${mode}.jsonl`);
      const repo = repoAt(root, mode); const statePath = join(root, `${mode}.json`);
      const impl = await load(root, config(modulePath, statePath, true));
      const result = await impl.delegateTask({ agent: 'a', cwd: repo, task: `P1 ${mode}` }); results.push([repo, result]);
      assert.equal(result.status, 'SUCCESS', JSON.stringify(result));
      const calls = rows(process.env.P1_LOG);
      assert.equal(calls[0].target, calls.at(-1).target);
      assert.equal(existsSync(join(result.worktree, 'source.txt')), true);
      assert.equal(existsSync(join(result.worktree, 'success.txt')), true);
      if (mode === 'model') assert.deepEqual(calls.map(x => [x.account, x.model]), [['p1-codex-1','gpt-5.6-sol'],['p1-codex-1','gpt-5.6-luna']]);
      else {
        assert.deepEqual(calls.map(x => x.account), ['p1-codex-1','p1-codex-2']);
        assert.equal(result.chain_attempts.some(x => x.skipped && x.account_id === 'p1-codex-1'), true);
        assert.equal(result.chain_attempts.at(-1).source_agent, 'b');
      }
    }
  } finally { for (const pair of results.reverse()) cleanup(...pair); for (const [k,v] of Object.entries(old)) v === undefined ? delete process.env[k] : process.env[k]=v; rmSync(root,{recursive:true,force:true}); }
});

test('P1 chatgpt alias executes Codex and bare 429 crosses accounts without quota health', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-p1-429-')); const old = Object.fromEntries(['AA_CONFIG','AA_STATE','AA_CODEX_DIR','P1_LOG','P1_MODE'].map(k => [k,process.env[k]])); let repo, result;
  try {
    const statePath=join(root,'state.json'); process.env.AA_CODEX_DIR=fakeCodex(root); process.env.P1_MODE='bare429'; process.env.P1_LOG=join(root,'calls.jsonl'); repo=repoAt(root,'repo');
    const impl=await load(root,config(proxyModule(root),statePath,false)); result=await impl.delegateTask({agent:'a',vendor:'chatgpt',cwd:repo,task:'bare 429'});
    assert.equal(result.status,'SUCCESS',JSON.stringify(result)); assert.deepEqual(rows(process.env.P1_LOG).map(x=>x.account),['p1-codex-1','p1-codex-2']);
    assert.deepEqual(JSON.parse(readFileSync(statePath,'utf8')).account_health,{});
  } finally { cleanup(repo,result); for(const [k,v] of Object.entries(old)) v===undefined?delete process.env[k]:process.env[k]=v; rmSync(root,{recursive:true,force:true}); }
});

test('shared health is scope-correct, TTL-bounded, route-local for unknown, and legacy rows are not promoted', () => {
  const sol={vendor:'codex',account_pool:'teamcodex',account_id:'codex-1',model:'gpt-5.6-sol'};
  const luna={...sol,model:'gpt-5.6-luna'}; const now=Date.parse('2026-09-22T00:00:00Z');
  const state={agents:{legacy:{state:'COOLDOWN'}},tasks:{},quota_events:[]}; migrateLegacyHealth(state);
  assert.deepEqual(state.account_health,{});
  recordHealth(state,{entry:sol,scope:'model_family',routeId:'a:0',verdict:'QUOTA_EXHAUSTED',now});
  assert.ok(applicableHealth(state,sol,{routeId:'other:0',now:now+1})); assert.equal(applicableHealth(state,luna,{routeId:'other:0',now:now+1}),null);
  recordHealth(state,{entry:luna,scope:'unknown',routeId:'a:1',verdict:'QUOTA_EXHAUSTED',now});
  assert.ok(applicableHealth(state,luna,{routeId:'b:1',now:now+1})); assert.ok(applicableHealth(state,luna,{routeId:'a:1',now:now+1}));
  assert.equal(applicableHealth(state,sol,{routeId:'a:0',now:now+10*60_000}),null);
});

test('scheduler excludes PM/disabled/review/duplicates, preserves unknown telemetry, and state updates read fresh disk', async () => {
  const entry={vendor:'codex',account_pool:'teamcodex',account_id:'codex-1',model:'gpt-5.6-sol'};
  const agents={a:{role:'worker',chain:[entry]},dup:{role:'worker',chain:[entry]},disabled:{role:'worker',disabled:true,chain:[{...entry,account_id:'codex-2'}]},review:{role:'worker',review_only:true,chain:[{...entry,account_id:'codex-3'}]},pmworker:{role:'worker',chain:[{...entry,account_id:'codex-4'}]}};
  const plan=buildCandidateSchedule({requestedAgent:'a',requestedChain:[entry],agents,state:{account_health:{}},telemetry:{'codex-4':{source:'x',observed_at:'bad',status:'quota_exhausted'}},activePmAccount:'codex-4'});
  assert.equal(plan.candidates.length,1); assert.ok(plan.exclusions.some(x=>/duplicate/.test(x.reason))); assert.ok(plan.exclusions.some(x=>/PM/.test(x.reason)));

  const root=mkdtempSync(join(tmpdir(),'aa-p1-fresh-')); const old={AA_CONFIG:process.env.AA_CONFIG,AA_STATE:process.env.AA_STATE};
  try {
    const statePath=join(root,'state.json'), cfg=config(proxyModule(root),statePath,false); const one=await load(root,cfg); const two=await import(`${implementationUrl.href}?fresh=${Math.random()}`);
    one.updateState(s=>{s.external_a=1;}); two.updateState(s=>{s.external_b=2;});
    const disk=JSON.parse(readFileSync(statePath,'utf8')); assert.equal(disk.external_a,1); assert.equal(disk.external_b,2);
  } finally { old.AA_CONFIG===undefined?delete process.env.AA_CONFIG:process.env.AA_CONFIG=old.AA_CONFIG; old.AA_STATE===undefined?delete process.env.AA_STATE:process.env.AA_STATE=old.AA_STATE; rmSync(root,{recursive:true,force:true}); }
});

test('all unavailable returns collectible WAITING with recoverable diff; base mismatch is rejected', async () => {
  const root=mkdtempSync(join(tmpdir(),'aa-p1-wait-')); const old=Object.fromEntries(['AA_CONFIG','AA_STATE','AA_CODEX_DIR','P1_LOG','P1_MODE'].map(k=>[k,process.env[k]])); let repo,result;
  try {
    const modulePath=proxyModule(root), statePath=join(root,'state.json'); process.env.AA_CODEX_DIR=fakeCodex(root); process.env.P1_MODE='account'; process.env.P1_LOG=join(root,'calls.jsonl'); repo=repoAt(root,'repo');
    const cfg=config(modulePath,statePath,false); delete cfg.agents.b; const impl=await load(root,cfg);
    result=await impl.delegateTask({agent:'a',cwd:repo,task:'wait'}); assert.equal(result.status,'WAITING_FOR_SUCCESSOR',JSON.stringify(result)); assert.ok(result.next_retry_at); assert.ok(result.recover_cmd); assert.equal(existsSync(join(result.worktree,'source.txt')),true);
    const persisted=JSON.parse(readFileSync(statePath,'utf8')).tasks[result.task_id]; assert.equal(persisted.result.status,'WAITING_FOR_SUCCESSOR');
    writeFileSync(join(result.worktree,'drift.txt'),'drift\n'); git(result.worktree,['add','.']); git(result.worktree,['commit','-m','drift']); assert.equal(await impl.continuationBaseMatches(result.worktree,persisted.base_sha),false);
  } finally { cleanup(repo,result); for(const [k,v] of Object.entries(old)) v===undefined?delete process.env[k]:process.env[k]=v; rmSync(root,{recursive:true,force:true}); }
});
import { extractQuotaScope } from '../adapters/quota-scope.mjs';
import { buildErrorRegion } from '../adapters/error-classifier.mjs';

test('terminal JSON scope ignores metadata and data, preserves explicit unknown and rejects conflicts', () => {
  assert.equal(extractQuotaScope('[ERROR] account quota exhausted'), 'account');
  assert.equal(extractQuotaScope('[2026-09-22T01:00:00Z] ERROR: account quota exhausted'), 'account');
  assert.equal(extractQuotaScope('[2026-09-22T01:00:00Z] [ERROR] model quota exhausted'), 'model_family');
  const cases = [
    [{type:'error', message:'quota exhausted', account:'account quota exhausted'}, 'unknown'],
    [{type:'error', message:'model quota exhausted', quota_scope:'account'}, 'account'],
    [{event:'error', message:'account quota exhausted', quota_scope:'unknown'}, 'unknown'],
    [{error:{message:'account quota exhausted',quota_scope:'model_family'}, quota_scope:'account'}, 'unknown'],
    [{type:'error', scope:'account', message:'quota exhausted'}, 'unknown'],
    [{data:{error:{message:'account quota exhausted',quota_scope:'account'}}}, 'unknown'],
    [[{type:'error',message:'account quota exhausted'}], 'unknown'],
    [{error:{message:'model quota exhausted'},account:'account quota exhausted'}, 'model_family'],
  ];
  for (const [value, expected] of cases) assert.equal(extractQuotaScope(JSON.stringify(value)), expected);
  for (const value of [{data:{error:{message:'quota exhausted'}}}, {data:{type:'error',message:'unauthorized'}}, [{error:{message:'429 Too Many Requests'}}]]) {
    assert.equal(buildErrorRegion('',JSON.stringify(value)), '');
  }
  assert.equal(buildErrorRegion('',JSON.stringify({type:'error',message:'ordinary failure',data:'quota exhausted',account:'unauthorized'})).includes('quota exhausted'), false);
  for(const text of ['ERROR: quota exhausted; account codex-1','ERROR: account codex-1; quota exhausted']) assert.equal(extractQuotaScope(text),'unknown');
});

test('empty schedule is persisted and collectible, preserves cancellation, with codex/chatgpt equivalent', async () => {
  const root=mkdtempSync(join(tmpdir(),'aa-p1-empty-regression-'));
  const old={AA_CONFIG:process.env.AA_CONFIG,AA_STATE:process.env.AA_STATE};
  const savedFetch=globalThis.fetch; globalThis.fetch=async()=>{throw new Error('offline test');};
  let repo;
  const results=[];
  try {
    repo=repoAt(root,'repo');
    const cfg=config(proxyModule(root),join(root,'state.json'),false);
    cfg.agents.a.enabled=false; delete cfg.agents.b;
    const impl=await load(root,cfg);
    for(const vendor of ['codex','chatgpt']) {
      const result=await impl.delegateTask({agent:'a',vendor,cwd:repo,task:'must not execute'}); results.push(result);
      assert.equal(result.status,'WAITING_FOR_SUCCESSOR'); assert.equal(result.executed,false);
      const disk=JSON.parse(readFileSync(cfg.statePath,'utf8')).tasks[result.task_id];
      assert.equal(disk.status,result.status); assert.equal(disk.result.status,result.status);
      const collected=await impl.handleToolCall('aa_collect',{task_ids:[result.task_id],timeout_ms:0});
      assert.equal(collected.done[0].status,result.status);
      const killed=await impl.handleToolCall('aa_kill',{task_id:result.task_id});
      assert.equal(killed.status,'WAITING_FOR_SUCCESSOR'); // Already terminal; kill is a no-op.
    }
    assert.deepEqual(results[0].candidate_exclusions,results[1].candidate_exclusions);
    impl.updateState(state=>{state.tasks.cancelled_empty={status:'KILLED',kill_requested:true};});
    const cancelled=await impl.delegateTask({agent:'a',cwd:repo,task:'cancelled before schedule',__task_id:'cancelled_empty'});
    assert.equal(cancelled.status,'KILLED');
    assert.equal(JSON.parse(readFileSync(cfg.statePath,'utf8')).tasks.cancelled_empty.status,'KILLED');
  } finally {
    for(const result of results) cleanup(repo,result);
    globalThis.fetch=savedFetch;
    for(const [k,v] of Object.entries(old)) v===undefined?delete process.env[k]:process.env[k]=v;
    rmSync(root,{recursive:true,force:true});
  }
});

test('auto review follows shared health expiry and success, legacy keys and disabled flags', async () => {
  const root=mkdtempSync(join(tmpdir(),'aa-p1-review-regression-'));
  const old={AA_CONFIG:process.env.AA_CONFIG,AA_STATE:process.env.AA_STATE};
  try {
    const cfg=config(proxyModule(root),join(root,'state.json'),false), impl=await load(root,cfg);
    const state={agents:{},account_health:{}}, entry=cfg.agents.a.chain[0];
    const route=()=>impl.selectReviewRoute({config:cfg,state,authorIdentity:{backend:'claude',family:'claude',model:'sonnet'},risk:'HIGH'});
    recordHealth(state,{entry,scope:'unknown',verdict:'QUOTA_EXHAUSTED',now:Date.now()});
    assert.equal(route().agent,'b');
    for(const row of Object.values(state.account_health)) row.expires_at=new Date(Date.now()-1000).toISOString();
    assert.equal(route().agent,'a');
    recordHealth(state,{entry,scope:'account',verdict:'QUOTA_EXHAUSTED',now:Date.now()});
    recordHealth(state,{entry,verdict:'OK',now:Date.now()+1}); assert.equal(route().agent,'a');
    state.agents.a={state:'COOLDOWN'}; assert.equal(route().agent,'b'); delete state.agents.a;
    cfg.agents.a.enabled=false; assert.equal(route().agent,'b'); delete cfg.agents.a.enabled;
    cfg.agents.a.chain[0].enabled=false; assert.equal(route().agent,'b'); delete cfg.agents.a.chain[0].enabled;
    cfg.agents.a.disabled=true; assert.equal(route().agent,'b');
  } finally {
    for(const [k,v] of Object.entries(old)) v===undefined?delete process.env[k]:process.env[k]=v;
    rmSync(root,{recursive:true,force:true});
  }
});
