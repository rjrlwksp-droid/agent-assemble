// Read-only TeamCodex quota telemetry. Ordinary quota is the PM/general pool;
// Reserve is deliberately ignored because it is routed separately.
import { normalizeStatus, normalizeResetTimestamp, normalizeAccountName } from '../quota-widget/server.mjs';
import { ACCOUNTS } from './state.mjs';

const DEFAULT_STATUS_UPSTREAM = 'http://127.0.0.1:3457/teamcodex/status';
const QUOTA_PATH = '/teamcodex/quota/status';
const MAX_BODY_BYTES = 64 * 1024;
const DISPLAY_TO_ACCOUNT = { 'Codex 1': 'codex-1', 'Codex 2': 'codex-2', 'Codex 3': 'codex-3', 'Codex 4': 'codex-4' };
const STATUS = { active: 'healthy', healthy: 'healthy', throttled: 'rate_limited', exhausted: 'quota_exhausted', account_locked: 'account_locked', rate_limited: 'rate_limited', connection_failed: 'connection_failed', quota_exhausted: 'quota_exhausted' };

function validateEndpoint(url, paths) {
  let parsed;
  try { parsed = new URL(url); } catch (error) { throw new Error(`Invalid TeamCodex URL: ${error.message}`); }
  if (parsed.protocol !== 'http:') throw new Error('TeamCodex URL must use http');
  if (parsed.hostname !== '127.0.0.1') throw new Error('TeamCodex URL must use loopback 127.0.0.1');
  if (parsed.username || parsed.password) throw new Error('TeamCodex URL must not contain userinfo');
  if (parsed.search || parsed.hash || !paths.includes(parsed.pathname)) throw new Error(`Invalid TeamCodex URL path: ${parsed.pathname}`);
  return parsed;
}

function identities(accounts) {
  if (!Array.isArray(accounts)) return null;
  const mapped = accounts.map(account => DISPLAY_TO_ACCOUNT[normalizeAccountName(account?.name)] || null);
  if (mapped.includes(null) || new Set(mapped).size !== mapped.length) return null;
  return mapped;
}

async function readJson(response) {
  if (!response.ok) return null;
  const length = Number(response.headers?.get('content-length'));
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return null;
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function remainingPercent(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function checkedAt(window) {
  return normalizeResetTimestamp(window?.checkedAt);
}

function ordinaryObservation(quotaAccount) {
  const primary = quotaAccount?.ordinary?.primary;
  const secondary = quotaAccount?.ordinary?.secondary;
  if (primary?.windowDurationMins !== 300 || secondary?.windowDurationMins !== 10080) return null;
  const resets = [primary, secondary].map(value => Date.parse(normalizeResetTimestamp(value?.resetsAt) || ''));
  if (resets.some(time => !Number.isFinite(time) || time <= Date.now())) return null;
  const remaining_5h = remainingPercent(primary.remainingPercent);
  const remaining_7d = remainingPercent(secondary.remainingPercent);
  const used_5h = remainingPercent(primary.usedPercent);
  const used_7d = remainingPercent(secondary.usedPercent);
  const primaryAt = checkedAt(primary);
  const secondaryAt = checkedAt(secondary);
  if (remaining_5h === null || remaining_7d === null || used_5h === null || used_7d === null
    || Math.abs(used_5h + remaining_5h - 100) > 0.000001
    || Math.abs(used_7d + remaining_7d - 100) > 0.000001 || !primaryAt || !secondaryAt) return null;
  const times = [Date.parse(primaryAt), Date.parse(secondaryAt)];
  if (times.some(time => time > Date.now())) return null;
  return { remaining_5h, remaining_7d, observed_at: new Date(Math.min(...times)).toISOString() };
}

function sourceTimestamp(status, quotaPayload, quotaAccount) {
  return normalizeResetTimestamp(status?.timestamp)
    || normalizeResetTimestamp(quotaAccount?.ordinary?.checkedAt)
    || normalizeResetTimestamp(quotaAccount?.checkedAt)
    || normalizeResetTimestamp(quotaPayload?.checkedAt);
}

export function mapStatusToTelemetry(status, source, observedAt = null) {
  const observed_at = normalizeResetTimestamp(status?.timestamp ?? observedAt);
  const telemetry = {};
  for (const account of status?.accounts || []) {
    const id = DISPLAY_TO_ACCOUNT[account?.name];
    if (!id || !ACCOUNTS.includes(id)) continue;
    if (account.enabled === false) { telemetry[id] = { source, observed_at, status: 'disabled' }; continue; }
    const health = STATUS[account.status] || 'unavailable';
    const remaining_5h = account.quota?.unified5h;
    const remaining_7d = account.quota?.unified7d;
    if (health === 'healthy' && (!account.quotaAvailable || typeof remaining_5h !== 'number' || typeof remaining_7d !== 'number')) continue;
    telemetry[id] = { source, observed_at, status: health, remaining_5h, remaining_7d };
  }
  return telemetry;
}

function mapOrdinary(statusPayload, quotaPayload, source) {
  const statusIds = identities(statusPayload?.accounts);
  const quotaIds = identities(quotaPayload?.accounts);
  if (!statusIds || !quotaIds || statusPayload?.ok === false || quotaPayload?.ok === false) return {};
  const quotaById = new Map(quotaPayload.accounts.map((account, index) => [quotaIds[index], account]));
  const telemetry = {};
  for (let index = 0; index < statusPayload.accounts.length; index++) {
    const account = statusPayload.accounts[index];
    const id = statusIds[index];
    if (!ACCOUNTS.includes(id)) continue;
    if (account?.enabled === false) { telemetry[id] = { source, observed_at: sourceTimestamp(statusPayload, quotaPayload, quotaById.get(id)), status: 'disabled' }; continue; }
    if (account?.enabled !== true) continue;
    const health = STATUS[account.status] || 'unavailable';
    const quotaAccount = quotaById.get(id);
    const ordinary = ordinaryObservation(quotaAccount);
    if (health === 'healthy') {
      if (!ordinary || quotaAccount?.ordinary?.error) continue;
      telemetry[id] = { source, status: health, ...ordinary };
    } else if (health !== 'unavailable') {
      const observed_at = ordinary?.observed_at || sourceTimestamp(statusPayload, quotaPayload, quotaAccount);
      if (observed_at) telemetry[id] = { source, observed_at, status: health, remaining_5h: ordinary?.remaining_5h, remaining_7d: ordinary?.remaining_7d };
    }
  }
  return telemetry;
}

export function createTeamcodexQuotaProvider({ upstream = DEFAULT_STATUS_UPSTREAM, quotaUpstream = null, fetchImpl = fetch, timeoutMs = 2000 } = {}) {
  const statusUrl = validateEndpoint(upstream, ['/teamclaude/status', '/teamcodex/status']);
  const legacy = statusUrl.pathname === '/teamclaude/status';
  const quotaUrl = legacy ? null : validateEndpoint(quotaUpstream || new URL(QUOTA_PATH, statusUrl).href, [QUOTA_PATH]);
  const source = legacy ? `teamcodex-status:${statusUrl.href}` : `teamcodex-ordinary:${statusUrl.href}+${quotaUrl.href}`;
  const request = target => fetchImpl(target, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store', redirect: 'error' });
  return async function quotaProvider() {
    try {
      if (legacy) {
        const payload = await readJson(await request(statusUrl.href));
        if (!payload || payload.ok === false || !identities(payload.accounts)) return {};
        const observedAt = normalizeResetTimestamp(payload.timestamp);
        if (!observedAt) return {};
        const status = normalizeStatus(payload);
        status.timestamp = observedAt;
        return mapStatusToTelemetry(status, source);
      }
      const [statusResponse, quotaResponse] = await Promise.all([request(statusUrl.href), request(quotaUrl.href)]);
      const [statusPayload, quotaPayload] = await Promise.all([readJson(statusResponse), readJson(quotaResponse)]);
      if (!statusPayload || !quotaPayload) return {};
      return mapOrdinary(statusPayload, quotaPayload, source);
    } catch { return {}; }
  };
}
