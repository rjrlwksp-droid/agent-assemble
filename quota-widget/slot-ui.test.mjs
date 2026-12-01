import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
const slice = source.slice(
  source.indexOf("  const btnAddSlot = document.getElementById('btn-add-slot');"),
  source.indexOf('  if (btnAddSlot) btnAddSlot.addEventListener'),
);

const HIDDEN_BY_DEFAULT = new Set([
  'slot-add-modal', 'slot-remove-modal', 'slot-pending-banner',
  'slot-add-url-wrap', 'slot-add-error', 'slot-add-success',
  'slot-remove-error', 'slot-remove-success',
]);

function makeClassList(initial) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach(c => set.add(c)),
    remove: (...cls) => cls.forEach(c => set.delete(c)),
    contains: c => set.has(c),
    toggle: (c, force) => {
      if (force === undefined) { if (set.has(c)) set.delete(c); else set.add(c); }
      else if (force) set.add(c); else set.delete(c);
    },
  };
}

function makeEl(id) {
  return {
    id, textContent: '', innerHTML: '', href: '', disabled: false,
    classList: makeClassList(HIDDEN_BY_DEFAULT.has(id) ? ['hidden'] : []),
    addEventListener() {}, focus() {}, getAttribute() { return null; },
  };
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function makeContext() {
  const els = {};
  const document = { getElementById(id) { if (!els[id]) els[id] = makeEl(id); return els[id]; } };
  const context = {
    document, AbortSignal, URL, escapeHtml, setInterval, clearInterval,
    fetchStatus: () => {},
    container: makeEl('account-cards-container'),
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  };
  vm.createContext(context);
  vm.runInContext(slice, context);
  return { context, els };
}

// ── Render-slice context ──────────────────────────────────────────────────────
// Extracts escapeHtml, getAccountId, formatCountdown, getFillClass, render
// from app.js and exposes them via context so we can call render() directly.
function makeRenderContext() {
  // Slice: from start of DOMContentLoaded body to end of render function
  const start = source.indexOf('  const container = document.getElementById');
  const end = source.indexOf('\n  // --- Modal', start);
  const renderSlice = source.slice(start, end);

  const containerEl = { innerHTML: '', textContent: '', classList: makeClassList([]), querySelector() { return null; } };
  const els = {};
  function makeSimpleEl(id) {
    return { id, textContent: '', className: '', innerHTML: '', classList: makeClassList([]) };
  }
  const ctx = {
    document: {
      getElementById(id) {
        if (id === 'account-cards-container') return containerEl;
        if (!els[id]) els[id] = makeSimpleEl(id);
        return els[id];
      },
      querySelector() { return null; },
    },
    setInterval: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    AbortSignal,
    // view.mjs stubs
    reserveView: () => [],
    validCreditCount: (n) => Number.isSafeInteger(n) && n >= 0,
    creditText: (n) => String(n),
    activityView: () => ({ line: '', history: '' }),
  };
  vm.createContext(ctx);
  vm.runInContext(renderSlice, ctx);
  // render is defined inside the slice but not assigned to ctx — expose it
  // by re-running a tiny snippet that captures it
  vm.runInContext('if (typeof render === "function") { _render = render; }', ctx);
  return { render: ctx._render, containerEl };
}

test('closing the add modal before login/start resolves cancels the late-arriving slot session', async t => {
  const { context, els } = makeContext();
  const calls = [];
  let resolveStart;
  context.fetch = (url, opts) => {
    calls.push({ url, opts });
    if (url === '/api/slots/login/start') return new Promise(r => { resolveStart = r; });
    return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
  };
  t.after(() => context.closeSlotAddModal());

  const openPromise = context.openSlotAddModal();
  assert.equal(els['slot-add-modal'].classList.contains('hidden'), false);
  context.closeSlotAddModal();
  assert.equal(els['slot-add-modal'].classList.contains('hidden'), true);

  resolveStart({ ok: true, json: async () => ({ ok: true, slotId: 's1', state: 'starting' }) });
  await openPromise;

  const cancelCalls = calls.filter(c => c.url === '/api/slots/login/cancel');
  assert.equal(cancelCalls.length, 1);
  assert.equal(JSON.parse(cancelCalls[0].opts.body).slotId, 's1');
});

test('a stale poll from a previous session cannot overwrite the newer session state', async t => {
  const { context, els } = makeContext();
  context.fetch = async url => {
    if (url === '/api/slots/login/start') return { ok: true, json: async () => ({ ok: true, slotId: 's1', state: 'starting' }) };
    return { ok: true, json: async () => ({ state: 'awaiting_auth' }) };
  };
  await context.openSlotAddModal();

  context.fetch = async url => {
    if (url === '/api/slots/login/start') return { ok: true, json: async () => ({ ok: true, slotId: 's2', state: 'starting' }) };
    return { ok: true, json: async () => ({ state: 'awaiting_auth' }) };
  };
  context.closeSlotAddModal();
  await context.openSlotAddModal();
  t.after(() => context.closeSlotAddModal());

  context.fetch = async () => ({ ok: true, json: async () => ({ state: 'success', account: { name: 'widget-slot-1' } }) });
  await context.pollSlotLogin(1);

  assert.equal(els['slot-add-success'].classList.contains('hidden'), true);
});

test('retrying a durable pending slot calls the retry endpoint with bounded signal and refreshes status', async () => {
  const { context } = makeContext();
  const calls = [];
  context.fetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url === '/api/slots/retry') return { ok: true, json: async () => ({ ok: true, state: 'success', accountId: 'widget-slot-2' }) };
    return { ok: true, json: async () => ({ activeLogin: null, pendingRemovals: [], registeredReloadFailed: [] }) };
  };
  const btn = makeEl('fake-btn');
  await context.retryPendingSlot('widget-slot-2', btn);

  const retryCall = calls.find(c => c.url === '/api/slots/retry');
  assert.ok(retryCall);
  assert.equal(JSON.parse(retryCall.opts.body).accountId, 'widget-slot-2');
  assert.equal(retryCall.opts.headers['X-Slot-Manage'], '1');
  assert.ok(retryCall.opts.signal);
});

test('a failed retry keeps the durable pending item visible for another attempt (success/failure are distinguished)', async () => {
  const { context, els } = makeContext();
  context.fetch = async url => {
    if (url === '/api/slots/retry') return { ok: true, json: async () => ({ ok: false, code: 'RELOAD_FAILED', error: 'reload 실패' }) };
    return { ok: true, json: async () => ({ activeLogin: null, pendingRemovals: [], registeredReloadFailed: [{ accountId: 'widget-slot-3', error: 'reload 실패' }] }) };
  };
  await context.retryPendingSlot('widget-slot-3', makeEl('fake-btn'));

  assert.equal(els['slot-pending-banner'].classList.contains('hidden'), false);
  assert.match(els['slot-pending-list'].innerHTML, /widget-slot-3/);
});

test('a successful retry clears the durable pending item', async () => {
  const { context, els } = makeContext();
  context.fetch = async url => {
    if (url === '/api/slots/retry') return { ok: true, json: async () => ({ ok: true, state: 'success' }) };
    return { ok: true, json: async () => ({ activeLogin: null, pendingRemovals: [], registeredReloadFailed: [] }) };
  };
  await context.retryPendingSlot('widget-slot-2', makeEl('fake-btn'));

  assert.equal(els['slot-pending-banner'].classList.contains('hidden'), true);
  assert.equal(els['slot-pending-list'].innerHTML, '');
});

test('loadDurablePendingState reopens an in-progress login and lists pending removals after a page refresh', async t => {
  const { context, els } = makeContext();
  context.fetch = async url => {
    if (url === '/api/slots/status') {
      return { ok: true, json: async () => ({
        activeLogin: { slotId: 's9', state: 'awaiting_auth', loginUrl: null, error: null, account: null },
        pendingRemovals: [{ accountId: 'widget-slot-4', stage: 'drain_timeout', error: '시간 초과' }],
        registeredReloadFailed: [],
      }) };
    }
    if (url.startsWith('/api/slots/status?slotId=s9')) {
      return { ok: true, json: async () => ({ state: 'awaiting_auth', loginUrl: 'https://auth.openai.com/authorize?x=1' }) };
    }
    return { ok: true, json: async () => ({}) };
  };
  t.after(() => context.closeSlotAddModal());

  await context.loadDurablePendingState();

  assert.equal(els['slot-pending-banner'].classList.contains('hidden'), false);
  assert.match(els['slot-pending-list'].innerHTML, /widget-slot-4/);
  assert.equal(els['slot-add-modal'].classList.contains('hidden'), false);
});

test('rejects a malicious loginUrl and never exposes it as the link href', async t => {
  const { context, els } = makeContext();
  context.fetch = async url => {
    if (url === '/api/slots/login/start') return { ok: true, json: async () => ({ ok: true, slotId: 's1', state: 'starting' }) };
    return { ok: true, json: async () => ({ state: 'awaiting_auth', loginUrl: 'javascript:alert(1)' }) };
  };
  await context.openSlotAddModal();
  t.after(() => context.closeSlotAddModal());
  await context.pollSlotLogin(1);

  assert.equal(els['slot-add-url-wrap'].classList.contains('hidden'), true);
  assert.equal(els['slot-add-url'].href, '');
});

test('accepts a genuine auth.openai.com/authorize URL as the link href', async t => {
  const { context, els } = makeContext();
  context.fetch = async url => {
    if (url === '/api/slots/login/start') return { ok: true, json: async () => ({ ok: true, slotId: 's1', state: 'starting' }) };
    return { ok: true, json: async () => ({ state: 'awaiting_auth', loginUrl: 'https://auth.openai.com/authorize?state=abc' }) };
  };
  await context.openSlotAddModal();
  t.after(() => context.closeSlotAddModal());
  await context.pollSlotLogin(1);

  assert.equal(els['slot-add-url-wrap'].classList.contains('hidden'), false);
  assert.equal(els['slot-add-url'].href, 'https://auth.openai.com/authorize?state=abc');
});

test('clicking add-slot while the modal is already open does not start a second login (duplicate-click guard)', async t => {
  const { context } = makeContext();
  let startCount = 0;
  context.fetch = async url => {
    if (url === '/api/slots/login/start') { startCount++; return { ok: true, json: async () => ({ ok: true, slotId: 's1', state: 'starting' }) }; }
    return { ok: true, json: async () => ({ state: 'awaiting_auth' }) };
  };
  const p1 = context.openSlotAddModal();
  const p2 = context.openSlotAddModal();
  await Promise.all([p1, p2]);
  t.after(() => context.closeSlotAddModal());

  assert.equal(startCount, 1);
});

test('login/start and login/cancel fetches are bounded with an AbortSignal', async () => {
  const { context } = makeContext();
  const calls = [];
  context.fetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url === '/api/slots/login/start') return { ok: true, json: async () => ({ ok: true, slotId: 's1', state: 'starting' }) };
    return { ok: true, json: async () => ({ state: 'awaiting_auth' }) };
  };
  await context.openSlotAddModal();
  context.closeSlotAddModal();

  const startCall = calls.find(c => c.url === '/api/slots/login/start');
  const cancelCall = calls.find(c => c.url === '/api/slots/login/cancel');
  assert.ok(startCall.opts.signal);
  assert.ok(cancelCall.opts.signal);
});

// ── 사전/사후 회귀 테스트 ─────────────────────────────────────────────────────
// {name:'Codex 5', accountId:'codex-5'} 형태 계정이 있을 때
// 카드 렌더 후 제거 버튼 클릭→확인 시 /api/slots/remove 요청 본문의
// accountId가 정확히 'codex-5' 여야 한다.
//
// HTML 검증은 render 슬라이스로, API 호출 검증은 slot-remove 슬라이스로 분리.
test('remove button for {name:Codex 5, accountId:codex-5} sends accountId=codex-5 to /api/slots/remove', async () => {
  // ── Part 1: HTML contains data-slot-accountid="codex-5" ──────────────────
  // Extract getAccountId + escapeHtml + the HTML template line from source.
  // We build the expected HTML fragment by running the same logic inline.
  function localEscape(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  const acc = { name: 'Codex 5', accountId: 'codex-5' };
  // getAccountId object branch: acc.accountId takes priority
  const resolvedId = acc.accountId ? String(acc.accountId) : acc.name;
  const expectedAttr = `data-slot-accountid="${localEscape(resolvedId)}"`;
  assert.equal(resolvedId, 'codex-5');

  // Verify the rendered HTML contains the correct attribute by running render
  // slice in a vm context and inspecting container.innerHTML
  const renderStart = source.indexOf('  const container = document.getElementById');
  const renderEnd = source.indexOf('\n  // --- Modal', renderStart);
  const renderSlice = source.slice(renderStart, renderEnd);

  const containerEl = { innerHTML: '', textContent: '', classList: makeClassList([]), querySelector() { return null; } };
  const simpleEls = {};
  function makeSimpleEl(id) { return { id, textContent: '', className: '', innerHTML: '', classList: makeClassList([]) }; }
  const renderCtx = {
    document: {
      getElementById(id) {
        if (id === 'account-cards-container') return containerEl;
        if (!simpleEls[id]) simpleEls[id] = makeSimpleEl(id);
        return simpleEls[id];
      },
      querySelector() { return null; },
    },
    setInterval: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    AbortSignal,
    reserveView: () => [],
    validCreditCount: (n) => Number.isSafeInteger(n) && n >= 0,
    creditText: (n) => String(n),
    activityView: () => ({ line: '', history: '' }),
  };
  vm.createContext(renderCtx);
  vm.runInContext(renderSlice, renderCtx);
  // render is in renderCtx's closure; invoke it by running a wrapper
  vm.runInContext(`
    render({
      ok: true,
      currentAccount: null,
      switchThreshold: null,
      timestamp: null,
      accounts: [{ name: 'Codex 5', accountId: 'codex-5', status: 'active', priority: 5, quotaAvailable: false, error: 'no data', pools: {} }],
    });
  `, renderCtx);

  const html = containerEl.innerHTML;
  assert.match(html, /data-slot-accountid="codex-5"/, 'rendered card must carry data-slot-accountid=codex-5');
  assert.doesNotMatch(html, /data-slot-accountid="Codex 5"/, 'rendered card must NOT use display name in data-slot-accountid');

  // ── Part 2: confirmSlotRemove sends accountId=codex-5 ────────────────────
  const { context } = makeContext();
  context.openSlotRemoveModal('codex-5');

  const calls = [];
  context.fetch = async (url, opts) => {
    calls.push({ url, body: opts && opts.body });
    return { ok: true, json: async () => ({ ok: true, state: 'removed' }) };
  };
  await context.confirmSlotRemove();

  const removeCall = calls.find(c => c.url === '/api/slots/remove');
  assert.ok(removeCall, '/api/slots/remove must be called');
  const body = JSON.parse(removeCall.body);
  assert.equal(body.accountId, 'codex-5', 'request body accountId must be codex-5 (raw config id), not display name');
});

// ────────────────────────────────────────────────────────
// Relogin button UI tests
// ────────────────────────────────────────────────────────

test('relogin button is shown on error-status account cards', () => {
  const { render, containerEl } = makeRenderContext();
  render({
    ok: true, timestamp: null, currentAccount: null, switchThreshold: null,
    accounts: [
      { name: 'codex-1', accountId: 'codex-1', status: 'error', enabled: true, priority: 1, quotaAvailable: false, error: 'cred err' },
    ],
  });
  assert.ok(containerEl.innerHTML.includes('btn-relogin-slot'), 'relogin button must appear on error status card');
});

test('relogin button is shown on credentialLoaded:false account cards', () => {
  const { render, containerEl } = makeRenderContext();
  render({
    ok: true, timestamp: null, currentAccount: null, switchThreshold: null,
    accounts: [
      { name: 'codex-2', accountId: 'codex-2', status: 'active', enabled: true, priority: 1, quotaAvailable: true, credentialLoaded: false, quota: { unified5h: null, unified7d: null } },
    ],
  });
  assert.ok(containerEl.innerHTML.includes('btn-relogin-slot'), 'relogin button must appear on credentialLoaded:false card');
});

test('relogin button is NOT shown on healthy active account cards', () => {
  const { render, containerEl } = makeRenderContext();
  render({
    ok: true, timestamp: null, currentAccount: null, switchThreshold: null,
    accounts: [
      { name: 'codex-1', accountId: 'codex-1', status: 'active', enabled: true, priority: 1, quotaAvailable: true, credentialLoaded: true, quota: { unified5h: null, unified7d: null } },
    ],
  });
  assert.ok(!containerEl.innerHTML.includes('btn-relogin-slot'), 'relogin button must NOT appear on healthy active account');
});

test('relogin button carries raw accountId (codex-N), not display name', () => {
  const { render, containerEl } = makeRenderContext();
  render({
    ok: true, timestamp: null, currentAccount: null, switchThreshold: null,
    accounts: [
      { name: 'Codex 5', accountId: 'codex-5', status: 'error', enabled: true, priority: 1, quotaAvailable: false, error: 'cred err' },
    ],
  });
  // The button must have data-relogin-accountid="codex-5", not "Codex 5"
  assert.ok(containerEl.innerHTML.includes('data-relogin-accountid="codex-5"'), 'relogin button data-relogin-accountid must be raw accountId (codex-5)');
  assert.ok(!containerEl.innerHTML.includes('data-relogin-accountid="Codex 5"'), 'relogin button must NOT use display name');
});

test('UI shows warning and relogin button on mismatch card, and no warning or relogin button on ok card', () => {
  const { render, containerEl } = makeRenderContext();
  const accounts = [
    { name: 'codex-1', accountId: 'codex-1', status: 'active', enabled: true, priority: 1, quotaAvailable: true, credentialLoaded: true, quota: { unified5h: null, unified7d: null } },
    { name: 'codex-2', accountId: 'codex-2', status: 'active', enabled: true, priority: 2, quotaAvailable: true, credentialLoaded: true, quota: { unified5h: null, unified7d: null } },
  ];
  const identities = [
    { name: 'codex-1', expectedEmail: 'ok@example.com', loggedInEmail: 'ok@example.com', match: 'ok' },
    { name: 'codex-2', expectedEmail: 'expected@example.com', loggedInEmail: 'different@example.com', match: 'mismatch' },
  ];

  render({
    ok: true, timestamp: null, currentAccount: null, switchThreshold: null,
    accounts,
  }, identities);

  const html = containerEl.innerHTML;

  // ok card check (codex-1)
  assert.ok(html.includes('로그인: ok@example.com'), 'codex-1 displays logged in email');
  assert.ok(!html.includes('⚠ 로그인된 계정이 설정과 다름 (설정: ok@example.com)'), 'codex-1 does not have mismatch warning');

  // mismatch card check (codex-2)
  assert.ok(html.includes('로그인: different@example.com'), 'codex-2 displays logged in email');
  assert.ok(html.includes('⚠ 로그인된 계정이 설정과 다름 (설정: expected@example.com) — 다시 로그인 필요'), 'codex-2 displays red mismatch warning');
  assert.ok(html.includes('data-relogin-accountid="codex-2"'), 'codex-2 displays relogin button due to mismatch');

  // Verify codex-1 does not have relogin button because it is healthy active
  const card1Match = html.match(/data-account-id="codex-1"[\s\S]*?<div class="account-card/);
  const card1Html = card1Match ? card1Match[0] : html;
  assert.ok(!card1Html.includes('data-relogin-accountid="codex-1"'), 'codex-1 does not have relogin button');
});

test('UI renders cards normally without error when identities fetch fails', () => {
  const { render, containerEl } = makeRenderContext();
  const accounts = [
    { name: 'codex-1', accountId: 'codex-1', status: 'active', enabled: true, priority: 1, quotaAvailable: true, credentialLoaded: true, quota: { unified5h: null, unified7d: null } },
    { name: 'codex-2', accountId: 'codex-2', status: 'active', enabled: true, priority: 2, quotaAvailable: true, credentialLoaded: true, quota: { unified5h: null, unified7d: null } },
  ];

  // Call render with null/empty identities (simulating identities fetch failure)
  assert.doesNotThrow(() => {
    render({
      ok: true, timestamp: null, currentAccount: null, switchThreshold: null,
      accounts,
    }, null);
  });

  const html = containerEl.innerHTML;
  assert.ok(html.includes('codex-1'), 'renders card for codex-1');
  assert.ok(html.includes('codex-2'), 'renders card for codex-2');
  assert.ok(!html.includes('⚠ 로그인된 계정이 설정과 다름'), 'no mismatch warning rendered when identities unavailable');
});

test('relogin modal displays expectedEmail hint when expectedEmail is present', async t => {
  const { context, els } = makeContext();
  context.fetch = async url => {
    if (url === '/api/slots/relogin/start') return { ok: true, json: async () => ({ ok: true, slotId: 'r1', state: 'starting' }) };
    return { ok: true, json: async () => ({ state: 'awaiting_auth' }) };
  };

  await context.openSlotReloginModal('codex-2', 'user@example.com');
  t.after(() => context.closeSlotAddModal());

  const hintEl = els['slot-relogin-hint'];
  assert.ok(hintEl, 'slot-relogin-hint element must exist');
  assert.equal(hintEl.classList.contains('hidden'), false, 'hint must be visible');
  assert.equal(hintEl.textContent, '이 계정으로 로그인하세요: user@example.com');

  // When closed and opened without expected email
  context.closeSlotAddModal();
  await context.openSlotReloginModal('codex-2', null);
  assert.equal(hintEl.classList.contains('hidden'), true, 'hint must be hidden when no expectedEmail');
});
