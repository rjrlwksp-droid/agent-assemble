import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { validCreditCount, creditText, activityView, reserveView } from './public/view.mjs';
const source=readFileSync(new URL('./public/app.js',import.meta.url),'utf8');
const helpers=source.slice(source.indexOf('  function showModalLoading()'),source.indexOf('  function closeModal()'));
const prepare=source.slice(source.indexOf('  async function openResetPrepare('),source.indexOf('  async function confirmReset('));

test('modal actual handlers disable zero/unknown and do not retain a previous count after failure',async()=>{
  const element=()=>({textContent:'',disabled:false,classList:{add(){},remove(){}},focus(){}});
  const context={validCreditCount,creditText,isSubmitting:false,prepareGeneration:0,currentPrepareState:null,document:{querySelectorAll:()=>[]}};
  for(const name of ['modalLoading','modalContent','modalErrorMessage','modalBtnConfirm','modalBtnCancel','modalAvailableCount','modalAccountLabel','modalAccountId','resetModal']) context[name]=element();
  vm.createContext(context);vm.runInContext(helpers+prepare,context);
  for(const [value,expected] of [[0,'0개'],[null,'확인 불가'],[0.5,'확인 불가'],[-1,'확인 불가'],['0','확인 불가']]) {
    context.fetch=async()=>({ok:true,json:async()=>({ok:true,accountId:'codex-1',confirmationId:'fake',availableCount:value})});
    await context.openResetPrepare('codex-1');
    assert.equal(context.modalAvailableCount.textContent,expected);assert.equal(context.modalBtnConfirm.disabled,true);
  }
  context.fetch=async()=>({ok:true,json:async()=>({ok:true,confirmationId:'fake',availableCount:1})});
  await context.openResetPrepare('codex-1');assert.equal(context.modalBtnConfirm.disabled,false);assert.equal(context.modalAvailableCount.textContent,'1개');
  context.fetch=async()=>{throw Error('offline');};
  await context.openResetPrepare('codex-1');assert.equal(context.modalAvailableCount.textContent,'확인 불가');assert.equal(context.modalBtnConfirm.disabled,true);
  context.fetch=async()=>({ok:true,json:async()=>({ok:false,availableCount:0})});
  await context.openResetPrepare('codex-1');assert.equal(context.modalAvailableCount.textContent,'0개');assert.match(context.modalErrorMessage.textContent,/보유 없음/);
});

test('interleaved requests retain distinct IDs, accounts and requested models', () => {
  const entries = [1, 2, 3].map(id => ({ id, account: `codex-${id}`, model: `model-${id}`, startedAt: 'now', method: 'POST', path: '/responses', status: 'running', durationMs: 0 }));
  const view = activityView({ state: 'running', active: entries.slice(0, 2), recent: entries.slice(2) });
  for (const entry of entries) assert.ok(view.history.includes(`${entry.account} 요청 모델 ${entry.model} · 요청 ID ${entry.id}`));
  assert.equal(view.history.split('\n').length, 3);
});
test('Reserve displays actual duration and absent bucket stays unknown', () => {
  assert.deepEqual(reserveView({ primary: { windowDurationMins: 10080, remainingPercent: 93, resetsAt: 'reset' } }), [{ label: 'Reserve 7일', remaining: '93%', resetsAt: 'reset' }]);
  assert.equal(reserveView(null)[0].remaining, '확인 불가');
});

test('actual card renderer shows four accounts, ordinary/reset and separate Reserve with zero credits', () => {
  const element = () => ({ textContent: '', innerHTML: '' });
  const context = { reserveView, creditText, resetStatus: { 'codex-2': { availableCount: 0 } }, showError() {}, hideError() {} };
  for (const name of ['currentRoutingEl', 'switchThresholdEl', 'lastUpdatedEl', 'container']) context[name] = element();
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('  function escapeHtml('), source.indexOf('  async function fetchActivity(')) + source.slice(source.indexOf('  function formatTime('), source.indexOf('  // --- Modal')), context);
  context.data = { ok: true, accounts: [1, 2, 3, 4].map(n => ({ name: `Codex ${n}`, quotaAvailable: true, quota: { unified5h: n === 4 ? 79 : 100, unified7d: n === 4 ? 80 : 84, unified5hReset: '2026-09-11T17:33:58.000Z' }, pools: { reserve: n === 4 ? { primary: { windowDurationMins: 10080, remainingPercent: 93 } } : null } })) };
  vm.runInContext('render(data)', context);
  const html = context.container.innerHTML;
  assert.equal((html.match(/class="account-card /g) || []).length, 4);
  assert.match(html, /일반 5시간 잔여/); assert.match(html, /100.0%/);
  assert.match(html, /Reserve 7일/); assert.match(html, /93%/);
  assert.doesNotMatch(html, /Reserve 5/);
  assert.match(html, /disabled data-account-id="codex-2"/);
  assert.match(html, /리셋 \(0개\)/);
  assert.match(html, /보유 없음 · 리셋 불가/);
});
