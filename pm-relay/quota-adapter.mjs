// Read-only TeamCodex status contract: server.js exposes /teamclaude/status
// even on the Codex port. Never infer quota from successful model requests.
import { validateUpstreamUrl, normalizeStatus, normalizeResetTimestamp, normalizeAccountName } from '../quota-widget/server.mjs';
import { ACCOUNTS } from './state.mjs';
const DEFAULT_TEAMCODEX_UPSTREAM = 'http://127.0.0.1:3457/teamclaude/status';
const DISPLAY_TO_ACCOUNT = { 'Codex 1': 'codex-1', 'Codex 2': 'codex-2', 'Codex 3': 'codex-3', 'Codex 4': 'codex-4' };
const STATUS = { active: 'healthy', healthy: 'healthy', throttled: 'rate_limited', exhausted: 'quota_exhausted', account_locked: 'account_locked', rate_limited: 'rate_limited', connection_failed: 'connection_failed', quota_exhausted: 'quota_exhausted' };

export function mapStatusToTelemetry(status, source, observedAt = null) {
  const observed_at = normalizeResetTimestamp(status?.timestamp ?? observedAt);
  const telemetry = {};
  for (const account of status?.accounts || []) {
    const id = DISPLAY_TO_ACCOUNT[account?.name];
    if (!id || !ACCOUNTS.includes(id) || !account.enabled) continue;
    const health = STATUS[account.status] || 'unavailable';
    const remaining_5h = account.quota?.unified5h;
    const remaining_7d = account.quota?.unified7d;
    if (health === 'healthy' && (!account.quotaAvailable || typeof remaining_5h !== 'number' || typeof remaining_7d !== 'number')) continue;
    telemetry[id] = { source, observed_at, status: health, remaining_5h, remaining_7d };
  }
  return telemetry;
}

export function createTeamcodexQuotaProvider({ upstream = DEFAULT_TEAMCODEX_UPSTREAM, fetchImpl = fetch, timeoutMs = 2000 } = {}) {
  const target = validateUpstreamUrl(upstream);
  const source = `teamcodex-status:${target}`;
  return async function quotaProvider() {
    try {
      const response = await fetchImpl(target, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store', redirect: 'error' });
      if (!response.ok) return {};
      const payload = await response.json();
      if (payload?.ok === false || !Array.isArray(payload?.accounts)) return {};
      // Filter identities before the widget can synthesize positional names.
      const accounts = payload.accounts.filter(raw => typeof raw?.name === 'string'
        && DISPLAY_TO_ACCOUNT[normalizeAccountName(raw.name)]);
      const ids = accounts.map(raw => normalizeAccountName(raw.name));
      if (new Set(ids).size !== ids.length) return {};
      const status = normalizeStatus({ ...payload, accounts });
      // Preserve source time, including invalid/stale values. For this endpoint
      // without timestamps, record HTTP observation time, not cache refresh time.
      const age = Number(response.headers?.get('age') || 0);
      status.timestamp = Object.hasOwn(payload, 'timestamp') ? payload.timestamp
        : new Date(Date.now() - (Number.isFinite(age) && age >= 0 ? age * 1000 : 61_000)).toISOString();
      return mapStatusToTelemetry(status, source);
    } catch { return {}; }
  };
}
