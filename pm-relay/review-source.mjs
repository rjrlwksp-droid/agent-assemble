import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const sources = ['proxy.mjs', 'state.mjs', '../adapters/effort-policy.mjs'].map(name => `FILE ${name}\n${readFileSync(new URL(name, import.meta.url), 'utf8')}`).join('\n\n');
const body = {
  model: 'gpt-5.6-luna', reasoning: { effort: 'low' }, stream: true, store: false,
  instructions: 'You are an independent read-only code reviewer. Review supplied source only; no tools or agent calls. Return only concrete correctness/security bugs with function and scenario; no speculative checklist. Requirement: deterministic PM relay on same desktop history, explicit quota ONLY account succession, whole output preserved, no repeated work on crash/retry, low kept and medium ceiling.',
  input: [{ role: 'user', content: [{ type: 'input_text', text: sources }] }], tools: [],
};
const response = await fetch('http://127.0.0.1:3457/codex/responses', { method: 'POST', headers: { 'content-type': 'application/json', 'x-teamcodex-account': 'codex-3' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
const raw = await response.text();
writeFileSync(new URL('../.pm-relay/source-review.sse', import.meta.url), raw, { mode: 0o600 });
let text = '';
for (const line of raw.split('\n')) {
  if (!line.startsWith('data:')) continue;
  try { const event = JSON.parse(line.slice(5)); if (event.type === 'response.output_text.delta') text += event.delta; } catch {}
}
console.log(JSON.stringify({ status: response.status, review: text || raw.slice(0, 1500), source: fileURLToPath(new URL('../.pm-relay/source-review.sse', import.meta.url)) }));
