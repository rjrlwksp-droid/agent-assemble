// A transport-only Reserve: no model call, task planner, coder dispatch, or QA.
// The existing desktop tool runtime belongs to Astra. Its full Responses input
// (including tool results and ongoing work) crosses accounts without translation.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { capEffort } from '../adapters/effort-policy.mjs';
import { ACCOUNTS, DEFAULT_STATE_DIR, keyOf, readJson, writeJson, resolveSession, sessionPath } from './state.mjs';
import { createAccountLeases } from '../core/account-leases.mjs';
import { createTeamcodexQuotaProvider } from './quota-adapter.mjs';
import { selectPm } from '../core/operating-model.mjs';

const PM_INSTRUCTIONS = '\n[Active Astra PM relay contract]\nYou are the active Astra PM. You own implementation, delegation, tools, QA, integration, and completion judgments in this SAME desktop conversation and workspace. The Reserve is only a deterministic transport mirroring your output. Preserve the user input and all prior work; inspect current artifacts before continuing, do not repeat completed actions. Use the supplied conversation and tool results as continuation context. Report progress, questions, and final answers in Korean. Never ask the Reserve to plan, implement, validate, summarize, or decide completion. All PM and worker reasoning effort is capped at medium; preserve requested low. Never escalate to high/xhigh/max/ultra. Use tools and QA directly or delegate authorized work; do not call reserve_delegate recursively.\n';
const OMIT_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'content-encoding', 'accept-encoding', 'keep-alive']);
function filteredHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !OMIT_HEADERS.has(key.toLowerCase())));
}
export function explicitQuota(status, headers, bytes) {
  const text = bytes.toString('utf8');
  let objects = [];
  try { objects.push(JSON.parse(text)); } catch {}
  for (const line of text.split(/\r?\n/)) if (line.startsWith('data:')) {
    try { objects.push(JSON.parse(line.slice(5))); } catch {}
  }
  for (const object of objects) {
    // Never inspect assistant text, tool output, or a generic 429 message.
    const error = object.type === 'response.failed' ? object.response?.error
      : object.type === 'error' ? (object.error || object)
        : status >= 400 && !object.type ? object.error : null;
    if (!error) continue;
    if (['insufficient_quota', 'quota_exhausted', 'usage_limit_reached', 'usage_limit_exceeded'].includes(error.code || error.type)) return true;
    if (/\byou(?:'|’)ve hit your usage limit\b|\busage limit (?:has been )?reached\b|\bquota (?:exhausted|exceeded)\b/i.test(error.message || '')) return true;
  }
  return status === 429 && ['x-codex-primary-used-percent', 'x-codex-secondary-used-percent'].some(key => Number(headers[key]) >= 100);
}
export function sessionIdentity(headers, body) {
  return headers.session_id || headers['x-codex-session-id'] || headers['x-codex-thread-id'] || body.prompt_cache_key || null;
}
function errorResult(code, message) {
  return { status: code, headers: { 'content-type': 'application/json' }, bytes: Buffer.from(JSON.stringify({ error: { type: 'pm_relay_error', message } })) };
}
async function send(res, result) {
  if (result?.streamed) return;
  res.writeHead(result.status, filteredHeaders(result.headers));
  // Buffering until terminal status prevents exposing a tool call from an
  // exhausted attempt and then executing it again on its successor.
  if (!res.write(result.bytes) && !res.destroyed) await Promise.race([once(res, 'drain'), once(res, 'close')]);
  if (!res.destroyed) res.end();
}
function completeResponse(status, headers, bytes) {
  if (status < 200 || status >= 300) return true;
  try {
    const response = JSON.parse(bytes.toString('utf8'));
    if (response.object === 'response' && response.status === 'completed' && Array.isArray(response.output)) return true;
  } catch {}
  // The live Codex backend can omit Content-Type on a valid SSE response.
  // Require the protocol terminal event instead of guessing from that header.
  return bytes.toString('utf8').split(/\r?\n/).some(line => {
    if (!line.startsWith('data:')) return false;
    try { return JSON.parse(line.slice(5)).type === 'response.completed'; } catch { return false; }
  });
}
export function createPmRelay({ root = DEFAULT_STATE_DIR, fetchImpl = fetch, quotaProvider = createTeamcodexQuotaProvider(), leases = createAccountLeases(), maxBytes = 64 * 1024 * 1024, timeoutMs = 15 * 60_000 } = {}) {
  const internalKey = randomUUID();
  const inFlight = new Map();
  const isInternal = req => req.headers['x-aa-pm-internal'] === internalKey;
  function capRequest(body) {
    let value;
    try { value = JSON.parse(body); } catch { return body; }
    if (!value.model || !Object.hasOwn(value, 'input')) return body;
    value.reasoning = { ...value.reasoning, effort: capEffort(value.reasoning?.effort, 'low') };
    return Buffer.from(JSON.stringify(value));
  }
  async function handle({ req, res, body, port }) {
    if (req.method !== 'POST' || !/^\/codex\/responses(?:\?|$)/.test(req.url) || isInternal(req)) return false;
    let parsed;
    try { parsed = JSON.parse(body); } catch { return false; }
    const id = sessionIdentity(req.headers, parsed);
    const initialState = id && resolveSession(root, id);
    if (!initialState?.enabled) return false;
    if (!ACCOUNTS.includes(initialState.active_account) || initialState.model !== 'gpt-6-astra') {
      await send(res, errorResult(409, 'Invalid persisted PM identity; no request was dispatched.')); return true;
    }
    const canonical = initialState.session_id;
    const requestKey = keyOf(canonical + '\0' + body.toString('utf8'));
    const sessionKey = keyOf(canonical);
    const directory = join(root, 'requests', requestKey);
    const receiptPath = join(directory, 'receipt.json');
    const responsePath = join(directory, 'response.bin');
    const cached = readJson(receiptPath);
    if (cached?.state === 'completed') {
      await send(res, { ...cached, bytes: readFileSync(responsePath) }); return true;
    }
    if (inFlight.has(requestKey)) { await send(res, await inFlight.get(requestKey)); return true; }
    // Crash after dispatch is ambiguous. Do not silently run the task again.
    if (cached) { await send(res, errorResult(409, 'Previous PM request is unresolved. Inspect its receipt and workspace before explicit recovery; it was not replayed.')); return true; }
    if (initialState.unresolved_request) { await send(res, errorResult(409, 'This conversation has an unresolved PM request; inspect and explicitly recover it before continuing.')); return true; }
    if (initialState.exhausted) { await send(res, errorResult(429, 'All three Astra PM accounts explicitly exhausted quota. No restart occurred.')); return true; }
    mkdirSync(join(root, 'locks'), { recursive: true });
    const lock = join(root, 'locks', sessionKey);
    try { mkdirSync(lock); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await send(res, errorResult(409, 'PM conversation is busy or has an unresolved owner; no account switch or replay occurred.')); return true;
    }
    let leasedAccount = null;
    const leaseOwner = `pm:${canonical}:${requestKey}:${randomUUID()}`;
    const operation = (async () => {
      const state = resolveSession(root, canonical);
      let telemetry = {};
      if (state.operating_model) {
        try { telemetry = quotaProvider ? await quotaProvider() : {}; } catch { telemetry = {}; }
        state.telemetry_status = { source: quotaProvider ? 'provider' : 'disabled', status: Object.keys(telemetry || {}).length ? 'observed' : 'unavailable', reason: quotaProvider ? null : 'Live quota provider explicitly disabled' };
        const selection = selectPm({ current: state.active_account, telemetry, locks: leases.snapshot() });
        state.pm_selection = selection;
        writeJson(sessionPath(root, canonical), state);
        if (!selection.account) return errorResult(503, `PM selection unavailable: ${selection.reason}`);
        state.active_account = selection.account;
        delete state.exhausted;
      }
      if (!leases.acquire(state.active_account, leaseOwner)) return errorResult(503, 'PM account is leased; no dispatch occurred.');
      leasedAccount = state.active_account;
      mkdirSync(directory, { recursive: true });
      // Credentials and request headers are deliberately never persisted.
      writeFileSync(join(directory, 'request.json'), body, { mode: 0o600 });
      writeJson(receiptPath, { state: 'dispatching', session_id: canonical, request_key: requestKey, created_at: new Date().toISOString() });
      state.unresolved_request = requestKey;
      let result;
      const accounts = ACCOUNTS.slice(ACCOUNTS.indexOf(state.active_account));
      for (let index = 0; index < accounts.length; index++) {
        const account = accounts[index];
        if (leasedAccount !== account && !leases.acquire(account, leaseOwner)) return errorResult(503, 'PM account ' + account + ' is leased; no dispatch occurred on this account.');
        leasedAccount = account;
        state.active_account = account;
        const request = { ...parsed, model: state.model, reasoning: { ...parsed.reasoning, effort: capEffort(parsed.reasoning?.effort, 'low') }, instructions: (parsed.instructions || '') + PM_INSTRUCTIONS };
        if (state.operating_model) request.instructions += '\n[PM handoff checkpoint]\n' + JSON.stringify(state.checkpoint || { requirements: 'pending; structure and confirm before delegation' })
          + '\nStructure each user request into confirmed requirements before delegation. Use aa_operating_plan and pm_session_id for workers. Only independently reviewed results may be aggregated; use existing aa_review/aa-recover gates for integration.';
        const headers = { ...filteredHeaders(req.headers), 'content-type': 'application/json', 'x-teamcodex-account': account, 'x-aa-pm-internal': internalKey };
        const started = { type: 'dispatch', request_key: requestKey, account, model: request.model, effort: request.reasoning.effort, at: new Date().toISOString(), input_sha256: keyOf(JSON.stringify(parsed.input)), tools_sha256: keyOf(JSON.stringify(parsed.tools || [])) };
        state.events.push(started);
        writeJson(sessionPath(root, canonical), state);
        try {
          const upstream = await fetchImpl(`http://127.0.0.1:${port}${req.url}`, { method: 'POST', headers, body: JSON.stringify(request), signal: AbortSignal.timeout(timeoutMs) });
          const chunks = []; let total = 0; let lastProgressWrite = 0;
          const contentType = String(upstream.headers.get?.('content-type') || upstream.headers?.['content-type'] || '').toLowerCase();
          const liveStream = upstream.ok && contentType.includes('text/event-stream')
            && /text\/event-stream/i.test(String(req.headers.accept || ''));
          if (liveStream) {
            const safeHeaders = filteredHeaders(Object.fromEntries(upstream.headers));
            res.writeHead(upstream.status, safeHeaders);
          }
          for await (const chunk of upstream.body) {
            total += chunk.length;
            if (total > maxBytes) throw new Error('PM response exceeded configured storage limit');
            const buffer = Buffer.from(chunk);
            chunks.push(buffer);
            if (liveStream && !res.destroyed) res.write(buffer);
            const now = Date.now();
            if (!lastProgressWrite || now - lastProgressWrite >= 100) {
              state.progress = { type: 'progress', request_key: requestKey, account, bytes: total, at: new Date(now).toISOString() };
              writeJson(sessionPath(root, canonical), state);
              lastProgressWrite = now;
            }
          }
          state.progress = { type: 'progress', request_key: requestKey, account, bytes: total, at: new Date().toISOString() };
          writeJson(sessionPath(root, canonical), state);
          if (liveStream && !res.destroyed) res.end();
          result = { status: upstream.status, headers: Object.fromEntries(upstream.headers), bytes: Buffer.concat(chunks), streamed: liveStream };
        } catch {
          return errorResult(502, 'PM transport failed after dispatch; outcome is uncertain. Request was not replayed and account was not changed.');
        }
        writeFileSync(join(directory, `${account}.response.bin`), result.bytes, { mode: 0o600 });
        if (explicitQuota(result.status, result.headers, result.bytes)) {
          state.events.push({ type: 'quota_exhausted', account, request_key: requestKey, at: new Date().toISOString() });
          if (index < accounts.length - 1) state.active_account = accounts[index + 1];
          else state.exhausted = true;
          writeJson(sessionPath(root, canonical), state);
          if (index < accounts.length - 1) {
            delete state.progress;
            leases.release(account, leaseOwner);
            leasedAccount = null;
            continue;
          }
        } else if (!completeResponse(result.status, result.headers, result.bytes)) {
          if (result.streamed) return result;
          return errorResult(502, 'Incomplete PM response; no output or tool call was released, and no account switch or replay occurred.');
        }
        writeFileSync(responsePath, result.bytes, { mode: 0o600 });
        const safeHeaders = filteredHeaders(result.headers);
        // Only response headers (not authorization) are kept with the byte-exact response.
        delete safeHeaders['set-cookie'];
        writeJson(receiptPath, { state: 'completed', session_id: canonical, request_key: requestKey, account, status: result.status, headers: safeHeaders, response_sha256: keyOf(result.bytes), completed_at: new Date().toISOString() });
        delete state.unresolved_request;
        delete state.progress;
        writeJson(sessionPath(root, canonical), state);
        return result;
      }
      return result;
    })();
    inFlight.set(requestKey, operation);
    try { await send(res, await operation); }
    finally {
      try { if (leasedAccount) leases.release(leasedAccount, leaseOwner); }
      finally { inFlight.delete(requestKey); rmdirSync(lock); }
    }
    return true;
  }
  return { handle, isInternal, capRequest };
}
