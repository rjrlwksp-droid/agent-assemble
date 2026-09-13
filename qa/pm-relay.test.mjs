import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountLeases } from '../core/account-leases.mjs';
import { createPmRelay, explicitQuota } from '../pm-relay/proxy.mjs';
import { activate, resolveSession } from '../pm-relay/state.mjs';
import { reserveRelay } from '../pm-relay/control.mjs';
import { capEffort, capTier } from '../adapters/effort-policy.mjs';
import { buildClaudeArgv } from '../adapters/claude.mjs';
import { buildAgyArgv } from '../adapters/agy.mjs';

const rawText = '  사용자 원문\r\n\n코드 `x`와 $() 그대로\n' + Array.from({ length: 30 }, (_, i) => `PM 진행·질문·답변 ${i}`).join('\n') + '\n  ';
const sse = text => Buffer.from(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_keep_id', status: 'completed', output: [{ type: 'message', id: 'msg_keep_id', role: 'assistant', content: [{ type: 'output_text', text }] }] } })}\n\n`);
const quota = () => new Response(JSON.stringify({ error: { code: 'usage_limit_reached', message: 'usage limit reached' } }), { status: 429, headers: { 'content-type': 'application/json' } });
const ok = () => new Response(sse(rawText), { headers: { 'content-type': 'text/event-stream' } });
test('completed JSON output is preserved and replayed without another dispatch', async () => {
  const bytes = JSON.stringify({ object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: rawText }] }] });
  const f = await fixture(() => new Response(bytes, { headers: { 'content-type': 'application/json' } }));
  try {
    const body = { ...f.body, stream: false };
    for (let i = 0; i < 2; i++) {
      const response = await f.post(body);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), bytes);
    }
    assert.equal(f.calls.length, 1);
  } finally { await f.close(); }
});
test('fourth quota response is persisted and replayed exactly', async () => {
  const f = await fixture(() => quota());
  try {
    const first = await f.post();
    assert.equal(first.status, 429);
    const bytes = await first.text();
    const second = await f.post();
    assert.equal(second.status, 429);
    assert.equal(await second.text(), bytes);
    assert.equal(f.calls.length, 4);
    assert.equal(resolveSession(f.root, 'conversation').exhausted, true);
  } finally { await f.close(); }
});
async function fixture(fn, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aa-pm-relay-'));
  const calls = [];
  const leases = createAccountLeases(join(root, 'account-leases'));
  activate({ session_id: 'conversation', cwd: root, operating_model: options.operating_model || false }, root);
  const relay = createPmRelay({ root, leases, quotaProvider: null, ...options, fetchImpl: async (url, init) => { calls.push({ url, ...init, body: JSON.parse(init.body) }); return fn(calls.at(-1), calls.length); } });
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      if (!await relay.handle({ req, res, body: Buffer.concat(chunks), port: server.address().port })) { res.writeHead(404); res.end(); }
    } catch (error) { res.writeHead(500); res.end(error.stack); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const body = { model: 'gpt-5.6-luna', instructions: 'existing instructions', reasoning: { effort: 'low' }, input: [{ role: 'user', content: [{ type: 'input_text', text: rawText }] }, { type: 'function_call_output', call_id: 'already_executed', output: 'Existing file written; QA pending' }], tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }] };
  return { root, leases, calls, relay, body, post: (data = body, accept = null) => fetch(`http://127.0.0.1:${server.address().port}/codex/responses`, { method: 'POST', headers: { session_id: 'conversation', 'content-type': 'application/json', ...(accept ? { accept } : {}) }, body: JSON.stringify(data) }), close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); } };
}
test('strict explicit quota only; assistant prose, generic 429/capacity/auth are not exhaustion', () => {
  for (const value of [
    { status: 429, body: { error: { type: 'rate_limit_error', message: 'Pinned account unavailable or at capacity' } } },
    { status: 500, body: { error: { message: '429 network quota documentation' } } },
    { status: 200, body: { type: 'response.completed', response: { output: [{ text: 'quota exhausted' }] } } },
    { status: 200, body: { error: { code: 'quota_exhausted' } } },
    { status: 200, body: { type: 'response.completed', error: { code: 'quota_exhausted' } } },
  ]) assert.equal(explicitQuota(value.status, {}, Buffer.from(JSON.stringify(value.body))), false);
  assert.equal(explicitQuota(429, {}, Buffer.from('{"error":{"code":"usage_limit_reached"}}')), true);
});
test('same Astra PM, exact input/tools/full output and persistent 1 -> quota -> 2 -> quota -> 3 succession', async () => {
  const f = await fixture(call => call.headers['x-teamcodex-account'] === 'codex-3' ? ok() : quota());
  try {
    const response = await f.post(); assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), sse(rawText));
    assert.deepEqual(f.calls.map(call => call.headers['x-teamcodex-account']), ['codex-1', 'codex-2', 'codex-3']);
    for (const call of f.calls) {
      assert.equal(call.body.model, 'gpt-6-astra'); assert.equal(call.body.reasoning.effort, 'low');
      assert.deepEqual(call.body.input, f.body.input); assert.deepEqual(call.body.tools, f.body.tools);
      assert.match(call.body.instructions, /own implementation, delegation, tools, QA/);
      assert.doesNotMatch(JSON.stringify(call.body.input), /coder-charter|RESULT_OK|Work only inside/);
    }
    assert.equal(resolveSession(f.root, 'conversation').active_account, 'codex-3');
    await (await f.post({ ...f.body, input: [...f.body.input, { role: 'user', content: '다음 오더' }] })).text();
    assert.equal(f.calls.length, 4); assert.equal(f.calls[3].headers['x-teamcodex-account'], 'codex-3');
    const dir = join(f.root, 'requests', readdirSync(join(f.root, 'requests'))[0]);
    const stored = JSON.parse(readFileSync(join(dir, 'request.json')));
    assert.deepEqual(stored.input.slice(0, 2), f.body.input);
  } finally { await f.close(); }
});
test('duplicate concurrent/repeated delivery is one inference and preserves response IDs and bytes', async () => {
  const f = await fixture(async () => { await new Promise(resolve => setTimeout(resolve, 25)); return ok(); });
  try {
    const responses = await Promise.all([f.post(), f.post()]);
    for (const response of responses) assert.deepEqual(Buffer.from(await response.arrayBuffer()), sse(rawText));
    assert.deepEqual(Buffer.from(await (await f.post()).arrayBuffer()), sse(rawText));
    assert.equal(f.calls.length, 1);
  } finally { await f.close(); }
});
test('live Codex compatibility: valid terminal SSE without Content-Type is preserved', async () => {
  const f = await fixture(() => new Response(sse(rawText)));
  try {
    const response = await f.post(); assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), sse(rawText));
  } finally { await f.close(); }
});
test('PM progress is cleared after the buffered terminal response completes', async () => {
  const f = await fixture(() => new Response(sse(rawText)));
  try {
    const response = await f.post();
    assert.equal(response.status, 200);
    const state = resolveSession(f.root, 'conversation');
    assert.equal(state.progress, undefined);
    assert.equal(state.unresolved_request, undefined);
  } finally { await f.close(); }
});
test('accepted SSE PM response is forwarded live while bytes remain recorded for QA', async () => {
  const f = await fixture(() => new Response(sse(rawText), { headers: { 'content-type': 'text/event-stream' } }));
  try {
    const response = await f.post(f.body, 'text/event-stream');
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), sse(rawText));
    assert.equal(resolveSession(f.root, 'conversation').progress, undefined);
  } finally { await f.close(); }
});
test('nonquota rejection and uncertain transport never switch accounts or replay', async () => {
  for (const mode of ['capacity', 'auth', 'network', 'truncated']) {
    const f = await fixture(() => {
      if (mode === 'network') throw new Error('network');
      if (mode === 'truncated') return new Response('data: {"type":"response.output_item.done","item":{"type":"function_call","name":"exec_command"}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
      return new Response(JSON.stringify({ error: { type: mode === 'auth' ? 'authentication_error' : 'rate_limit_error', message: mode } }), { status: mode === 'auth' ? 401 : 429 });
    });
    try {
      const first = await f.post(); assert.equal(first.status >= 400, true); const text = await first.text();
      assert.doesNotMatch(text, /function_call/); assert.equal(f.calls.length, 1);
      assert.equal(resolveSession(f.root, 'conversation').active_account, 'codex-1');
      await (await f.post()).text(); assert.equal(f.calls.length, 1);
      if (['network', 'truncated'].includes(mode)) {
        const next = await f.post({ ...f.body, instructions: 'retry changed metadata' });
        assert.equal(next.status, 409); await next.text(); assert.equal(f.calls.length, 1);
      }
    } finally { await f.close(); }
  }
});
test('medium ceiling covers defaults and all upward overrides while preserving low', () => {
  for (const effort of [undefined, 'medium', 'high', 'xhigh', 'max', 'ultra']) {
    assert.equal(capEffort(effort), 'medium');
    assert.equal(capTier({ effort, min_effort: 'xhigh' }).min_effort, 'low');
    assert.ok(buildClaudeArgv({ model: 'sonnet', effort }).join(' ').includes('--effort medium'));
    assert.ok(buildAgyArgv({ cliModel: 'test', effort }, 'prompt', '/tmp').join(' ').includes('--effort medium'));
  }
  assert.equal(capEffort('low'), 'low');
});
test('Reserve cannot dispatch a coder task or invent a conversation ID', async () => {
  assert.match((await reserveRelay({ task: rawText, cwd: '/tmp' })).error, /session_id/);
  assert.match((await reserveRelay({ session_id: 'x', task: rawText, cwd: '/tmp' })).error, /Task dispatch is disabled/);
});

test('managed relay keeps healthy PM despite higher quota elsewhere and carries exact context', async () => {
  const observation = remaining => ({ source: 'fixture', observed_at: new Date().toISOString(), status: 'healthy', remaining_5h: remaining, remaining_7d: remaining });
  const f = await fixture(call => call.headers['x-teamcodex-account'] === 'codex-3' ? quota() : ok(), {
    operating_model: true,
    quotaProvider: async () => ({ 'codex-1': observation(70), 'codex-2': observation(20), 'codex-3': observation(90) }),
  });
  try {
    const response = await f.post(); assert.equal(response.status, 200); await response.text();
    assert.deepEqual(f.calls.map(call => call.headers['x-teamcodex-account']), ['codex-1']);
    assert.equal(resolveSession(f.root, 'conversation').active_account, 'codex-1');
    for (const call of f.calls) {
      assert.deepEqual(call.body.input, f.body.input);
      assert.match(call.body.instructions, /PM handoff checkpoint/);
      assert.match(call.body.instructions, /requirements.*pending/);
    }
  } finally { await f.close(); }
});

test('managed relay does not dispatch or poison recovery when quota is unavailable', async () => {
  const f = await fixture(() => ok(), { operating_model: true, quotaProvider: async () => { throw new Error('offline'); } });
  try {
    for (let i = 0; i < 2; i++) {
      const response = await f.post(); assert.equal(response.status, 503); await response.text();
    }
    assert.equal(f.calls.length, 0);
    assert.equal(resolveSession(f.root, 'conversation').unresolved_request, undefined);
    assert.equal(resolveSession(f.root, 'conversation').pm_selection.status, 'unavailable');
  } finally { await f.close(); }
});

test('managed explicit quota follows 1 -> 2 -> 3 regardless of remaining quota ranking', async () => {
  const observation = remaining => ({ source: 'fixture', observed_at: new Date().toISOString(), status: 'healthy', remaining_5h: remaining, remaining_7d: remaining });
  const f = await fixture(call => call.headers['x-teamcodex-account'] === 'codex-3' ? ok() : quota(), {
    operating_model: true, quotaProvider: async () => ({ 'codex-1': observation(10), 'codex-2': observation(20), 'codex-3': observation(90) }),
  });
  try {
    const response = await f.post(); assert.equal(response.status, 200); await response.text();
    assert.deepEqual(f.calls.map(call => call.headers['x-teamcodex-account']), ['codex-1', 'codex-2', 'codex-3']);
  } finally { await f.close(); }
});
test('explicitly disabled managed quota source is unavailable', async () => {
  const f = await fixture(() => ok(), { operating_model: true });
  try {
    const response = await f.post(); assert.equal(response.status, 503); await response.text();
    assert.equal(resolveSession(f.root, 'conversation').telemetry_status.status, 'unavailable');
    assert.equal(f.calls.length, 0);
  } finally { await f.close(); }
});

test('default provider reaches status adapter without opt-in configuration', async () => {
  const original = globalThis.fetch;
  let observations = 0;
  let f;
  try {
    globalThis.fetch = async (url) => {
      observations++;
      if (url === 'http://127.0.0.1:3457/teamcodex/status') {
        return new Response(JSON.stringify({ accounts: [{ name: 'codex-1', enabled: true, status: 'active' }] }));
      }
      assert.equal(url, 'http://127.0.0.1:3457/teamcodex/quota/status');
      const checkedAt = Date.now();
      const resetsAt = checkedAt + 3_600_000;
      return new Response(JSON.stringify({ checkedAt, accounts: [{ name: 'codex-1', ordinary: {
        primary: { windowDurationMins: 300, remainingPercent: 80, usedPercent: 20, checkedAt, resetsAt },
        secondary: { windowDurationMins: 10080, remainingPercent: 70, usedPercent: 30, checkedAt, resetsAt },
        checkedAt, error: null,
      } }] }));
    };
    f = await fixture(() => ok(), { operating_model: true, quotaProvider: undefined });
  } finally { globalThis.fetch = original; }
  try {
    const response = await f.post(); assert.equal(response.status, 200); await response.text();
    assert.equal(observations, 2);
    assert.equal(resolveSession(f.root, 'conversation').telemetry_status.source, 'provider');
    assert.deepEqual(f.leases.snapshot(), {});
  } finally { await f.close(); }
});

test('PM selection sees worker lease, and acquisition closes post-snapshot race', async () => {
  for (const race of [false, true]) {
    const observation = { source: 'test', observed_at: new Date().toISOString(), status: 'healthy', remaining_5h: 50, remaining_7d: 50 };
    const f = await fixture(() => ok(), { operating_model: true, quotaProvider: async () => ({ 'codex-1': observation }) });
    const realSnapshot = f.leases.snapshot;
    if (race) f.leases.snapshot = () => {
      const before = realSnapshot();
      f.leases.acquire('codex-1', 'worker:race');
      return before;
    };
    else f.leases.acquire('codex-1', 'worker:race');
    try {
      const response = await f.post(); assert.equal(response.status, 503); await response.text();
      assert.equal(f.calls.length, 0);
      assert.equal(resolveSession(f.root, 'conversation').unresolved_request, undefined);
      f.leases.release('codex-1', 'worker:race');
      f.leases.snapshot = realSnapshot;
      const retry = await f.post(); assert.equal(retry.status, 200); await retry.text();
    } finally { await f.close(); }
  }
});

test('PM dispatch excludes workers and finally releases on transport failure', async () => {
  let f;
  f = await fixture(() => {
    assert.equal(f.leases.acquire('codex-1', 'worker:collision'), false);
    assert.equal(f.leases.snapshot()['codex-1'].alive, true);
    throw new Error('connection lost');
  });
  try {
    const response = await f.post(); assert.equal(response.status, 502); await response.text();
    assert.deepEqual(f.leases.snapshot(), {});
    assert.equal(f.leases.acquire('codex-1', 'worker:after'), true);
    f.leases.release('codex-1', 'worker:after');
  } finally { await f.close(); }
});

test('explicit quota cannot dispatch successor while its worker lease is live', async () => {
  const f = await fixture(() => quota());
  f.leases.acquire('codex-2', 'worker:busy');
  try {
    const response = await f.post(); assert.equal(response.status, 503); await response.text();
    assert.deepEqual(f.calls.map(call => call.headers['x-teamcodex-account']), ['codex-1']);
    assert.equal(f.leases.snapshot()['codex-1'], undefined);
    assert.equal(f.leases.snapshot()['codex-2'].taskId, 'worker:busy');
  } finally { f.leases.release('codex-2', 'worker:busy'); await f.close(); }
});
