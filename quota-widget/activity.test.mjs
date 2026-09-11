import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readActivity, createActivityReader, normalizeActivity } from './activity.mjs';
import { startServer } from './server.mjs';
import { createResetHandlers, normalizeCreditCount } from './reset-credits.mjs';
import { creditText, activityView } from './public/view.mjs';
const listen = s => new Promise(r => s.listen(0,'127.0.0.1',()=>r(`http://127.0.0.1:${s.address().port}/teamclaude/status`)));
const close = s => new Promise(r=>{s.close(r);s.closeAllConnections();});
const payload = now => ({ activity: {checkedAt:new Date(now).toISOString(),active:[{id:1,startedAt:new Date(now).toISOString(),account:'codex-1',model:'gpt-5.6',method:'POST',path:'/responses',status:'running',durationMs:10,body:'secret'}],recent:[]}, tasks:{old:{status:'RUNNING'}} });

test('only fresh TeamCodex activity is accepted; old AA and stale data are unknown',()=>{
  const now=Date.now();
  assert.equal(normalizeActivity({tasks:{old:{status:'RUNNING'}}},now).state,'unknown');
  assert.equal(normalizeActivity(payload(now-16000),now).state,'unknown');
  const result=normalizeActivity(payload(now),now);
  assert.equal(result.state,'running');assert.equal(JSON.stringify(result).includes('secret'),false);
  assert.equal('tasks' in result,false);
  assert.match(activityView(result).line,/codex-1 요청 모델 gpt-5.6 · 요청 ID 1 POST/);
  assert.equal(activityView({state:'unknown',active:result.active}).history,'');
});

test('async reader TTL, timeout/offline and widget API return the same metadata',async()=>{
  let now=Date.now(),calls=0,mode='ok';
  const upstream=http.createServer((req,res)=>{calls++;if(mode==='hang')return;res.end(JSON.stringify(payload(now)));});
  const url=await listen(upstream);
  const reader=createActivityReader({upstream:url,clock:()=>now,ttlMs:100,timeoutMs:25});
  let widget;
  try {
    const first=await reader();assert.equal(first.state,'running');
    assert.deepEqual(await reader(),first);assert.equal(calls,1);
    now+=101;await Promise.all([reader(),reader()]);assert.equal(calls,2);
    widget=await startServer({port:0,upstream:url,activityReader:reader,resetHandlers:{status:async()=>({ok:true,accounts:[]})}});
    assert.deepEqual(await (await fetch(widget.url+'/api/activity')).json(),await reader());
    mode='hang';now+=101;
    assert.equal((await reader()).state,'unknown');
    assert.equal((await readActivity({upstream:url,timeoutMs:10})).state,'unknown');
    await close(upstream);now+=101;assert.equal((await reader()).state,'unknown');
  } finally {if(widget)await widget.stop();if(upstream.listening)await close(upstream);}
});

test('credit zero is real, missing fourth account and failures are never zero',async()=>{
  for(const value of [null,undefined,-1,0.5,'0',true,NaN,Infinity,9007199254740992]) {
    assert.equal(normalizeCreditCount(value),null);assert.equal(creditText(value),'확인 불가');
  }
  assert.equal(normalizeCreditCount(0),0);assert.equal(creditText(0),'0개');assert.equal(creditText(1),'1개');
  const upstream=http.createServer((_req,res)=>res.end(JSON.stringify({ok:true,accounts:[1,2,3].map(n=>({accountId:`codex-${n}`,supported:true,availableCount:n===1?0:1}))})));
  const url=await listen(upstream);
  const handlers=createResetHandlers({upstream:url});
  const result=await handlers.status();assert.equal(result.accounts.length,4);
  assert.equal(result.accounts[0].availableCount,0);assert.equal(result.accounts[1].availableCount,1);
  assert.equal(result.accounts[3].availableCount,null);assert.equal(result.accounts[3].supported,false);assert.match(result.accounts[3].error,/unavailable/);
  await close(upstream);
  const failed=createResetHandlers({upstream:url});
  const unavailable=await failed.status();assert.equal(unavailable.ok,false);assert.equal(unavailable.accounts.length,4);assert.ok(unavailable.accounts.every(a=>a.availableCount===null));
  assert.equal(JSON.stringify(unavailable).includes('secret'),false);
});


test('long active uses snapshot freshness and incomplete never means idle', () => {
  const now = Date.now();
  const data = payload(now);
  data.activity.active[0].startedAt = new Date(now - 31 * 60_000).toISOString();
  assert.equal(normalizeActivity(data, now).state, 'running');
  data.activity.complete = false;
  data.activity.omittedActive = 2;
  assert.equal(normalizeActivity(data, now).state, 'unknown');
  data.activity.active = [];
  assert.equal(normalizeActivity(data, now).state, 'unknown');
  assert.equal(normalizeActivity(data, now).omittedActive, 2);
  data.activity.complete = true;
  data.activity.omittedActive = 0;
  assert.equal(normalizeActivity(data, now).state, 'idle');
  assert.equal(normalizeActivity(data, now + 16000).state, 'unknown');
});
