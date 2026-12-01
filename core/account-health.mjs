// Shared provider/account health. Agent availability remains a presentation
// concern; this store is keyed by the identity the provider actually observed.

const MAX_TTL_MS = 7 * 24 * 60 * 60_000;
export const QUARANTINE_TTL_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_TTL_MS = 5 * 60_000;

export function modelFamily(entry = {}) {
  if (entry.family) return String(entry.family).toLowerCase();
  const model = String(entry.model || 'default').toLowerCase();
  for (const family of ['astra', 'luna', 'terra', 'sol']) {
    if (model.includes(family)) return family;
  }
  return model;
}

export function healthIdentity(entry = {}) {
  return {
    provider: String(entry.vendor || 'unknown').toLowerCase(),
    pool: entry.account_pool || 'direct',
    account: entry.account_id || 'default',
    family: modelFamily(entry),
  };
}

export function healthKey(entry, scope = 'model_family', routeId = null) {
  const id = healthIdentity(entry);
  const family = scope === 'account' ? '*' : id.family;
  const route = scope === 'unknown' ? String(entry.model || 'default').toLowerCase() : '*';
  return [id.provider, id.pool, id.account, scope, family, route].map(encodeURIComponent).join('::');
}

export function normalizeHealthStore(state) {
  state.account_health ||= {};
  return state.account_health;
}

export function boundedExpiry(resetHint, now = Date.now()) {
  const absolute = Date.parse(String(resetHint || ''));
  let until = Number.isFinite(absolute) && absolute > now ? absolute : now + DEFAULT_TTL_MS;
  const relative = String(resetHint || '').trim().replace(/^(?:in|about|approximately)\s+/i, '');
  if (/^(?:(\d+(?:\.\d+)?)\s*(?:s(?:ec(?:ond)?s?)?|m(?:in(?:ute)?s?)?|h(?:our)?s?|d(?:ay)?s?)\s*)+$/i.test(relative)) {
    let duration = 0;
    for (const match of relative.matchAll(/(\d+(?:\.\d+)?)\s*(s(?:ec(?:ond)?s?)?|m(?:in(?:ute)?s?)?|h(?:our)?s?|d(?:ay)?s?)/gi)) {
      const unit = match[2][0].toLowerCase();
      duration += Number(match[1]) * (unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000);
    }
    if (duration > 0) until = now + duration;
  }
  until = Math.min(until, now + MAX_TTL_MS);
  return new Date(until).toISOString();
}

export function recordHealth(state, { entry, scope, routeId, verdict, resetHint = null, reason = null, now = Date.now(), processStarted = true, clearQuarantine = false }) {
  const store = normalizeHealthStore(state);
  if (verdict === 'OK') {
    const id = healthIdentity(entry);
    state.health_success ||= {};
    state.health_success[healthKey(entry, 'unknown')] = new Date(now).toISOString();
    for (const [key, row] of Object.entries(store)) {
      if (row.provider !== id.provider || row.pool !== id.pool || row.account !== id.account) continue;
      if (row.scope === 'account' && clearQuarantine !== true
        && (row.quarantined === true || row.kind === 'tos_quarantine')) continue;
      if (row.scope === 'account' || (row.scope === 'model_family' && row.family === id.family)
        || (row.scope === 'unknown' && row.model === String(entry.model || 'default').toLowerCase())) delete store[key];
    }
    return;
  }
  // A bare 429, connection failure, or timeout must never become quota health.
  // A terminal authentication failure is distinct account-scoped health with
  // the same bounded revalidation semantics as legacy DEAD.
  const quarantined = verdict === 'TOS_RECERT_REQUIRED';
  if (!processStarted || (!quarantined && !['QUOTA_EXHAUSTED', 'DEAD'].includes(verdict))) return;
  const normalizedScope = quarantined || verdict === 'DEAD' ? 'account'
    : (['account', 'model_family'].includes(scope) ? scope : 'unknown');
  const key = healthKey(entry, normalizedScope, routeId);
  const existing = store[key];
  if (!quarantined && existing && (existing.quarantined === true || existing.kind === 'tos_quarantine')) {
    const expiry = Date.parse(existing.expires_at || '');
    if (Number.isFinite(expiry) && expiry > now) return;
  }
  const id = healthIdentity(entry);
  store[key] = {
    ...id,
    model: String(entry.model || 'default').toLowerCase(),
    scope: normalizedScope,
    family: normalizedScope === 'account' ? null : id.family,
    route_id: normalizedScope === 'unknown' ? healthKey(entry, 'unknown') : null,
    verdict,
    kind: quarantined ? 'tos_quarantine' : verdict === 'DEAD' ? 'auth' : 'quota',
    ...(quarantined ? { quarantined: true } : {}),
    reason,
    observed_at: new Date(now).toISOString(),
    expires_at: quarantined ? new Date(now + QUARANTINE_TTL_MS).toISOString() : boundedExpiry(resetHint, now),
    reset_at: !quarantined && resetHint ? boundedExpiry(resetHint, now) : null,
  };
}

export function applicableHealth(state, entry, { routeId = null, now = Date.now() } = {}) {
  const store = normalizeHealthStore(state);
  const keys = [
    healthKey(entry, 'account'),
    healthKey(entry, 'model_family'),
    healthKey(entry, 'unknown', routeId),
  ];
  for (const key of keys) {
    const row = store[key];
    if (!row) continue;
    const expiry = Date.parse(row.expires_at || '');
    if (!Number.isFinite(expiry) || expiry <= now) continue;
    return row;
  }
  return null;
}

export function migrateLegacyHealth(state) {
  normalizeHealthStore(state);
  // Legacy rows did not contain provider-confirmed scope. Retain them for
  // compatibility in state.agents; never promote them to account-wide health.
  state.health_schema = 1;
  return state;
}

export function sharedSuccessAt(state, entry) {
  return Date.parse(state.health_success?.[healthKey(entry, 'unknown')] || '') || 0;
}
