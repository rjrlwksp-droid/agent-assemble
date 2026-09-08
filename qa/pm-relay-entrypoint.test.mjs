// Operational integration: the actual TeamCodex worker + actual AccountManager,
// a local upstream, and a desktop-shaped Responses request. No model quota spent.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { activate, resolveSession } from '../pm-relay/state.mjs';
const teamRoot = fileURLToPath(new URL('../../teamcodex-aa/', import.meta.url));
const available = existsSync(join(teamRoot, 'src/server.js'));
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); };
test('real desktop entry: account credentials/pins, Astra tool ownership, full bytes, low/medium, same history', { skip: !available }, async () => {
  const { createProxyServer } = await import(pathToFileURL(join(teamRoot, 'src/server.js')));
  const { AccountManager } = await import(pathToFileURL(join(teamRoot, 'src/account-manager.js')));
  const root = mkdtempSync(join(tmpdir(), 'aa-pm-entry-'));
  activate({ session_id: 'desktop-existing-session', cwd: root }, root);
  const seen = [];
  const output = Buffer.from('data: {"type":"response.output_text.delta","delta":"진행\\n질문\\n전체 최종 답변"}\n\ndata: {"type":"response.completed","response":{"id":"response-stable","status":"completed","output":[]}}\n\n');
  const upstream = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    seen.push({ body, headers: req.headers });
    const account = req.headers['chatgpt-account-id'];
    if (account !== 'identity-codex-3') { res.writeHead(429, { 'content-type': 'application/json' }); res.end('{"error":{"code":"usage_limit_reached","message":"usage limit reached"}}'); }
    else { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(output); }
  });
  await listen(upstream);
  const manager = new AccountManager(['codex-1', 'codex-2', 'codex-3'].map(name => ({ name, type: 'oauth', provider: 'codex', accountId: `identity-${name}`, accessToken: `test-token-${name}`, expiresAt: Date.now() + 3600_000 })));
  // Predictive exhaustion must NOT skip account 1: obtain a real quota rejection.
  manager.accounts[0].quota.unified5h = 1;
  manager.accounts[0].quota.unified5hReset = Date.now() + 3600_000;
  const proxy = createProxyServer(manager, { provider: 'codex', upstream: `http://127.0.0.1:${upstream.address().port}/codex`, activeWarmup: false, continuityMode: false, aaPmRelayModule: fileURLToPath(new URL('../pm-relay/proxy.mjs', import.meta.url)), aaPmRelayStateDir: root });
  await listen(proxy);
  const input = [{ role: 'user', content: [{ type: 'input_text', text: '  사용자 자연어\r\n원문 그대로\n ' }] }, { type: 'function_call_output', call_id: 'written-once', output: '파일 A 작성됨, QA 대기' }];
  const tools = [{ type: 'function', name: 'exec_command', description: 'PM implementation and QA', parameters: { type: 'object' } }];
  const request = { model: 'gpt-5.6-luna', input, tools, reasoning: { effort: 'xhigh' }, stream: true };
  const post = body => fetch(`http://127.0.0.1:${proxy.address().port}/codex/responses`, { method: 'POST', headers: { session_id: 'desktop-existing-session', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const response = await post(request); assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), output);
    assert.equal(seen.length, 3);
    for (const [index, call] of seen.entries()) {
      assert.equal(call.headers.authorization, `Bearer test-token-codex-${index + 1}`);
      assert.equal(call.headers['chatgpt-account-id'], `identity-codex-${index + 1}`);
      assert.equal(call.headers['x-aa-pm-internal'], undefined);
      assert.equal(call.body.model, 'gpt-6-astra'); assert.equal(call.body.reasoning.effort, 'medium');
      assert.deepEqual(call.body.input, input); assert.deepEqual(call.body.tools, tools);
    }
    const continued = await post({ ...request, input: [...input, { role: 'user', content: '이어가' }], reasoning: { effort: 'low' } });
    assert.equal(continued.status, 200); await continued.text();
    assert.equal(seen.length, 4); assert.equal(seen[3].body.reasoning.effort, 'low');
    assert.equal(seen[3].headers['chatgpt-account-id'], 'identity-codex-3');
    assert.equal(resolveSession(root, 'desktop-existing-session').active_account, 'codex-3');
    assert.ok(manager.accounts.every(account => account.inflight === 0));
  } finally { await close(proxy); await close(upstream); rmSync(root, { recursive: true, force: true }); }
});
