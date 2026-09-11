import http from 'node:http';

export const ACCOUNT_LABELS = Object.freeze({ 'codex-1': 'Codex 1', 'codex-2': 'Codex 2', 'codex-3': 'Codex 3', 'codex-4': 'Codex 4' });
export const normalizeCreditCount = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
export const isValidAccountId = id => typeof id === 'string' && Object.hasOwn(ACCOUNT_LABELS, id);
const safeExpiry = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const validConfirmation = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

// Constructor-only localhost target; no credential access, discovery or imports.
export function createResetHandlers({ upstream = 'http://127.0.0.1:3457', timeoutMs = 35000, maxResponseBytes = 65536 } = {}) {
  const target = new URL(upstream);
  if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || target.username || target.password) throw new Error('Reset target must be localhost');
  const busy = new Set();
  function call(action, input) {
    return new Promise((resolve, reject) => {
      const body = input ? JSON.stringify(input) : null;
      let timer;
      const req = http.request(new URL(`/teamcodex/reset/${action}`, target), {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'X-TeamCodex-Reset': '1', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
      }, res => {
        const chunks = []; let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size > maxResponseBytes) { res.destroy(); req.destroy(new Error('Reset response too large')); }
          else chunks.push(chunk);
        });
        res.once('error', reject);
        res.once('aborted', () => reject(new Error('Reset response incomplete')));
        res.once('end', () => {
          clearTimeout(timer);
          try {
            if (res.statusCode !== 200) throw new Error('Reset request failed');
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch { reject(new Error('Reset response unavailable')); }
        });
      });
      timer = setTimeout(() => req.destroy(new Error('Reset request timeout')), timeoutMs);
      req.once('error', reject);
      req.once('close', () => clearTimeout(timer));
      req.end(body);
    });
  }
  async function status() {
    let raw;
    try { raw = await call('status'); } catch { /* fixed safe errors below */ }
    return { ok: raw?.ok === true, accounts: Object.keys(ACCOUNT_LABELS).map(accountId => {
      const matches = Array.isArray(raw?.accounts) ? raw.accounts.filter(a => a?.accountId === accountId) : [];
      const a = matches.length === 1 ? matches[0] : null;
      const n = a && !a.error ? normalizeCreditCount(a.availableCount) : null;
      return { accountId, availableCount: n, supported: a?.supported === true, expiresAt: n === null ? null : safeExpiry(a.expiresAt), error: n === null ? 'Reset-credit status unavailable' : null };
    }) };
  }
  async function operation(action, input = {}) {
    const { accountId, confirmationId } = input;
    const base = { ok: false, accountId: isValidAccountId(accountId) ? accountId : null,
      accountLabel: isValidAccountId(accountId) ? ACCOUNT_LABELS[accountId] : null, confirmationId: null, title: null,
      availableCount: null, beforeCount: null, afterCount: null, error: 'Reset-credit operation unavailable' };
    if (!isValidAccountId(accountId) || (action === 'consume' && !validConfirmation(confirmationId)) || busy.has(accountId)) return base;
    busy.add(accountId);
    try {
      const raw = await call(action, { accountId, ...(action === 'consume' ? { confirmationId } : {}) });
      if (raw?.accountId !== accountId) throw new Error('Account binding mismatch');
      const ok = raw.ok === true && (action !== 'prepare' || (validConfirmation(raw.confirmationId) && normalizeCreditCount(raw.availableCount) > 0));
      return { ...base, ok, availableCount: normalizeCreditCount(raw.availableCount),
        beforeCount: normalizeCreditCount(raw.beforeCount), afterCount: normalizeCreditCount(raw.afterCount),
        confirmationId: action === 'prepare' && ok ? raw.confirmationId : null,
        title: action === 'prepare' && ok ? 'Rate-limit reset' : null,
        expiresAt: safeExpiry(raw.expiresAt),
        error: ok && !raw.error ? null : base.error,
        ...(action === 'consume' ? { uncertain: raw.uncertain === true } : {}) };
    } catch { return { ...base, ...(action === 'consume' ? { uncertain: true } : {}) }; }
    finally { busy.delete(accountId); }
  }
  return { status, prepare: input => operation('prepare', input), consume: input => operation('consume', input) };
}
