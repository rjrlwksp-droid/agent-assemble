import { isLunaModel } from '../adapters/effort-policy.mjs';

export function normalizeVendor(vendor) {
  const normalized = vendor ? String(vendor).trim().toLowerCase() : '';
  switch (normalized) {
    case 'chatgpt': return 'codex';
    case 'claude-code': return 'claude';
    case 'agy': return 'antigravity';
    default: return normalized;
  }
}

export function isConsumerOAuth(entry) {
  return normalizeVendor(entry?.vendor) === 'antigravity' && !entry?.api_key_env;
}

export function isConsumerOAuthFailure(entry, verdict) {
  return isConsumerOAuth(entry) && ['QUOTA_EXHAUSTED', 'RATE_LIMITED', 'DEAD', 'TOS_RECERT_REQUIRED'].includes(verdict);
}

export function isConsumerRotationBlocked(prevEntry, nextEntry, verdict, config) {
  if (!isConsumerOAuth(nextEntry)) return false;
  if (verdict === 'TOS_RECERT_REQUIRED') return true;
  return config?.policy?.no_consumer_account_rotation !== false &&
    isConsumerOAuthFailure(prevEntry, verdict) &&
    (prevEntry?.account_id || 'default') !== (nextEntry?.account_id || 'default');
}

export function consumerFallbackBlock(entry, tosBrakeActive, lastConsumerOAuthFailure, config) {
  if (tosBrakeActive && isConsumerOAuth(entry)) return 'BLOCKED_TOS_BRAKE';
  if (lastConsumerOAuthFailure && isConsumerRotationBlocked(lastConsumerOAuthFailure.entry, entry, lastConsumerOAuthFailure.verdict, config)) {
    return 'BLOCKED_CONSUMER_ROTATION';
  }
  return null;
}

export function canFailoverAttempt({ verdict, nextEntry = null, timeoutRetriesUsed = 0, transientRetriesUsed = 0, policy = {}, managedRoute = false }) {
  if (managedRoute) {
    return ['QUOTA_EXHAUSTED', 'RATE_LIMITED'].includes(verdict)
      ? { allow: true, reason: verdict }
      : { allow: false, reason: 'MANAGED_ROUTE_NON_QUOTA' };
  }
  if (verdict === 'TIMEOUT') {
    if (nextEntry && isLunaModel(nextEntry)) return { allow: false, reason: 'TIMEOUT_NO_LUNA_BURN' };
    const maxTimeout = Number.isInteger(policy.max_timeout_failovers) ? policy.max_timeout_failovers : 0;
    if (timeoutRetriesUsed >= maxTimeout) return { allow: false, reason: 'TIMEOUT_FAILOVER_CAP_REACHED' };
    return { allow: true, reason: 'TIMEOUT_OPT_IN_RETRY' };
  }
  if (verdict === 'TRANSIENT') {
    if (nextEntry && isLunaModel(nextEntry)) return { allow: false, reason: 'TRANSIENT_NO_LUNA_BURN' };
    const maxTransient = Number.isInteger(policy.max_transient_failovers) ? policy.max_transient_failovers : 1;
    if (transientRetriesUsed >= maxTransient) return { allow: false, reason: 'TRANSIENT_FAILOVER_CAP_REACHED' };
    return { allow: true, reason: 'TRANSIENT_BOUNDED_RETRY' };
  }
  if (['QUOTA_EXHAUSTED', 'RATE_LIMITED', 'DEAD', 'SILENT_BAIL', 'ACCOUNT_LOCKED', 'TOS_RECERT_REQUIRED'].includes(verdict)) {
    return { allow: true, reason: verdict };
  }
  return { allow: false, reason: 'NON_FAILOVER_VERDICT' };
}

export function resolveAccountLockKey(entry, agentId = null) {
  if (entry?.account_id && String(entry.account_id).trim()) {
    return { key: String(entry.account_id).trim(), fallback: false };
  }
  return {
    key: `__unnamed:${normalizeVendor(entry?.vendor) || 'unknown'}:${entry?.account_pool || entry?.transport || agentId || 'default'}`,
    fallback: true,
  };
}
