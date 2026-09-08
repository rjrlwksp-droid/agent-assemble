import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { activate, resolveSession, DEFAULT_STATE_DIR, keyOf } from './state.mjs';
const results = [];
for (const account of ['codex-1', 'codex-2', 'codex-3']) {
  const session_id = `probe-${randomUUID()}`;
  activate({ session_id, active_account: account, cwd: process.cwd(), adoption_reason: 'Explicit isolated account verification; not a production failover' });
  const body = { model: 'gpt-5.6-luna', instructions: 'This is a transport smoke test. Do not use tools. Reply exactly 릴레이 점검 OK.', input: [{ role: 'user', content: [{ type: 'input_text', text: '  릴레이 점검 OK라고만 답해.\r\n ' }] }], tools: [], reasoning: { effort: 'low' }, stream: true, store: false };
  const response = await fetch('http://127.0.0.1:3457/codex/responses', { method: 'POST', headers: { 'content-type': 'application/json', session_id }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
  const raw = await response.text();
  let text = '', model = null, usage = null, terminal = null;
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const event = JSON.parse(line.slice(5));
      if (event.type === 'response.output_text.delta') text += event.delta;
      if (event.type === 'response.completed') { model = event.response.model; usage = event.response.usage; terminal = event.type; }
    } catch {}
  }
  const state = resolveSession(DEFAULT_STATE_DIR, session_id);
  const result = { session_id, requested_account: account, active_account: state.active_account, status: response.status, text, model, usage, terminal, response_sha256: keyOf(raw), events: state.events };
  results.push(result);
  console.log(JSON.stringify({ ...result, events: state.events.map(({ type, account, effort }) => ({ type, account, effort })) }));
  if (response.status >= 400) console.log(raw.slice(0, 800));
}
writeFileSync(new URL('../.pm-relay/live-probe.json', import.meta.url), JSON.stringify(results, null, 2));
