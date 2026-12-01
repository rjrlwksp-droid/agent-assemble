import { applicableHealth, modelFamily } from './account-health.mjs';
import { capEffort, isLunaModel } from '../adapters/effort-policy.mjs';
import { quotaState } from './operating-model.mjs?p1=20260922';

const tuple = entry => [entry.vendor, entry.account_pool || '', entry.account_id || '', entry.model || ''].join('|');

// Resolve the PM primary account from config. The orchestrator/pm agent's
// first chain entry carries the actual account_id, not a separate property.
export function resolvePmPrimaryAccount(agents = {}, fallback = null) {
  for (const def of Object.values(agents)) {
    if (def.role === 'orchestrator' || def.role === 'pm') {
      const accountId = def.chain?.[0]?.account_id || null;
      if (accountId) return accountId;
    }
  }
  return fallback;
}

export function buildCandidateSchedule({ requestedAgent, requestedTier = 0, requestedChain, agents,
  state, telemetry = {}, now = Date.now(), activePmAccount = null, primaryPmAccount = null,
  explicitVendor = null, explicitModel = null, singleTierOnly = false, explicitEffort = null,
  allowCrossProviderFailover = false, pmAccountIds = [], skipExhaustedRequested = true }) {
  const candidates = [];
  const exclusions = [];
  const seen = new Set();
  const add = (agent, entry, tier, origin) => {
    if (agents?.[agent]?.disabled === true || agents?.[agent]?.enabled === false || entry.disabled === true || entry.enabled === false) { exclusions.push({ agent, tier, reason: 'disabled worker/entry' }); return; }
    if (quotaState(telemetry[entry.account_id], now).status === 'disabled') { exclusions.push({ agent, tier, reason: 'fresh telemetry disabled' }); return; }
    if (explicitEffort) {
      const ranks = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
      const requested = capEffort(explicitEffort, 'medium', entry);
      const ceiling = capEffort(entry.max_effort, 'medium', entry);
      if (ranks.indexOf(requested) > ranks.indexOf(ceiling) || ranks.indexOf(requested) < ranks.indexOf(entry.min_effort || 'none')) {
        exclusions.push({ agent, tier, reason: 'effort override outside registered bounds' }); return;
      }
      entry = { ...entry, effort: requested };
    }
    const id = tuple(entry);
    if (seen.has(id)) { exclusions.push({ agent, tier, reason: 'duplicate account+model+vendor' }); return; }
    seen.add(id);
    candidates.push({ ...entry, candidate_agent: agent, candidate_tier: tier, candidate_origin: origin,
      successor_order: candidates.length });
    return true;
  };
  requestedChain.forEach((entry, offset) => {
    const tier = requestedTier + offset;
    if (skipExhaustedRequested && entry.vendor === 'codex' && entry.account_pool === 'teamcodex' && !isLunaModel(entry)) {
      const observation = quotaState(telemetry[entry.account_id], now);
      if (observation.status === 'quota_exhausted') {
        exclusions.push({ agent: requestedAgent, tier, reason: 'fresh telemetry quota_exhausted' });
        return;
      }
    }
    add(requestedAgent, entry, tier, offset ? 'requested_chain' : 'requested');
  });
  if (singleTierOnly) return { candidates: candidates.slice(0, 1), exclusions };

  if (!requestedChain.some(entry => entry.vendor === 'codex' && entry.account_pool === 'teamcodex')) return { candidates, exclusions };

  for (const [agent, def] of Object.entries(agents || {})) {
    if (agent === requestedAgent) continue;
    const isDisabled = def.disabled === true || def.enabled === false;
    if (isDisabled || def.review_only || ['pm', 'orchestrator'].includes(def.role)) {
      for (const [tier, entry] of (def.chain || []).entries()) {
        if (entry.vendor === 'codex' && entry.account_pool === 'teamcodex') {
          exclusions.push({ agent, tier, reason: isDisabled ? 'disabled worker' : def.review_only ? 'review_only worker' : 'PM/orchestrator worker' });
        }
      }
      continue;
    }
    for (const [tier, entry] of (def.chain || []).entries()) {
      if (entry.vendor !== 'codex' || entry.account_pool !== 'teamcodex' || !entry.account_id) continue;
      if (entry.enabled === false || entry.disabled === true) {
        exclusions.push({ agent, tier, reason: 'disabled entry' }); continue;
      }
      if (explicitVendor && entry.vendor !== explicitVendor) { exclusions.push({ agent, tier, reason: 'vendor override mismatch' }); continue; }
      if (explicitModel && entry.model !== explicitModel) { exclusions.push({ agent, tier, reason: 'model override mismatch' }); continue; }
      if (entry.account_id === activePmAccount || (!activePmAccount && entry.account_id === primaryPmAccount)) {
        exclusions.push({ agent, tier, reason: 'PM active/primary account excluded' }); continue;
      }
      // Automatic cross-account succession uses ordinary routes. Reserve stays
      // available only through its owning worker's configured chain.
      if (/luna/i.test(entry.model || '')) { exclusions.push({ agent, tier, reason: 'reserve not inferred from unavailable telemetry' }); continue; }
      const observation = quotaState(telemetry[entry.account_id], now);
      if (observation.status === 'quota_exhausted') { exclusions.push({ agent, tier, reason: 'fresh telemetry quota_exhausted' }); continue; }
      if (observation.status === 'account_locked') { exclusions.push({ agent, tier, reason: 'fresh telemetry account_locked' }); continue; }
      // missing/stale/rate-limited/connection-failed telemetry is unknown, not
      // exhaustion. It neither invents health nor blocks a real provider try.
      add(agent, entry, tier, 'registered_successor');
    }
  }
  if (allowCrossProviderFailover === true && !explicitVendor && !explicitModel) {
    const fallbackAccounts = new Set();
    for (const [agent, def] of Object.entries(agents || {})) {
      if (def.disabled === true || def.enabled === false || def.review_only || ['pm', 'orchestrator'].includes(def.role)) continue;
      for (const [tier, entry] of (def.chain || []).entries()) {
        const account = entry.account_id;
        if (!entry.vendor || entry.vendor === 'codex' || !account || fallbackAccounts.has(account)) continue;
        if (pmAccountIds.includes(account) || account === activePmAccount || (!activePmAccount && account === primaryPmAccount)
          || entry.shares_pm_quota === true) continue;
        const sunsetAt = entry.sunset_after ? Date.parse(entry.sunset_after) : NaN;
        if (entry.sunset === true || (Number.isFinite(sunsetAt) && sunsetAt <= now) || entry.disabled === true || entry.enabled === false) continue;
        const health = applicableHealth(state || {}, entry, { routeId: `${agent}:${tier}`, now });
        if (health && (health.quarantined === true || health.kind === 'tos_quarantine' || health.kind === 'quota'
          || !['OK', 'AVAILABLE'].includes(health.verdict))) continue;
        if (add(agent, entry, tier, 'cross_provider_fallback')) fallbackAccounts.add(account);
      }
    }
  }
  return { candidates, exclusions };
}

export function nextRetryAt(rows = [], now = Date.now()) {
  const values = rows.map(row => Date.parse(row?.expires_at || row?.reset_at || '')).filter(value => Number.isFinite(value) && value > now);
  return values.length ? new Date(Math.min(...values)).toISOString() : null;
}

export function sameFamily(a, b) { return modelFamily(a) === modelFamily(b); }
