// Deterministic policy only. Telemetry must be observed by a provider, never
// inferred from a successful dispatch or an expired cooldown.
import { capEffort, isLunaModel } from '../adapters/effort-policy.mjs';

export const PM_ACCOUNTS = ['codex-1', 'codex-2', 'codex-3', 'codex-4'];
export const CONTRACT_FIELDS = ['purpose', 'quality', 'quantity', 'deadline', 'constraints',
  'allowed', 'forbidden', 'inputs', 'outputs', 'verification_commands', 'acceptance', 'stop_conditions'];
const present = value => typeof value === 'string' ? value.trim().length > 0
  : Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item.trim());
function boundedEffort(entry, requested) {
  const ranks = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const ceiling = capEffort(entry.max_effort, 'medium', entry);
  const floor = capEffort(entry.min_effort || 'low', 'low', entry);
  return ranks[Math.max(ranks.indexOf(floor), Math.min(ranks.indexOf(ceiling), ranks.indexOf(capEffort(requested, 'medium', entry))))];
}

export function validateContract(contract) {
  const missing = CONTRACT_FIELDS.filter(key => !present(contract?.[key]));
  if (contract?.confirmed !== true) missing.push('confirmed');
  if (!Number.isInteger(contract?.difficulty) || contract.difficulty < 1 || contract.difficulty > 5) missing.push('difficulty (1..5)');
  return { ok: missing.length === 0, missing };
}

export function quotaState(sample, now = Date.now(), maxAgeMs = 60_000) {
  const unavailable = reason => ({ status: 'unavailable', reason, remaining: null });
  if (!sample || !sample.source || !Number.isFinite(Date.parse(sample.observed_at))) return unavailable('missing observation provenance');
  const age = now - Date.parse(sample.observed_at);
  if (age < 0 || age > maxAgeMs) return unavailable('stale or future observation');
  if (['disabled', 'account_locked', 'rate_limited', 'connection_failed', 'quota_exhausted'].includes(sample.status)) {
    return { status: sample.status, remaining: sample.status === 'quota_exhausted' ? 0 : null };
  }
  if (sample.status !== 'healthy') return unavailable('health unavailable');
  const values = [sample.remaining_5h, sample.remaining_7d];
  if (!values.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100)) return unavailable('both quota windows required');
  const remaining = Math.min(...values);
  return { status: remaining === 0 ? 'quota_exhausted' : 'healthy', remaining };
}

export function selectPm({ current, telemetry = {}, excluded = [], locks = {}, now = Date.now() }) {
  const observations = Object.fromEntries(PM_ACCOUNTS.map(id => [id, quotaState(telemetry[id], now)]));
  const start = PM_ACCOUNTS.indexOf(current);
  if (start < 0) return { status: 'unavailable', account: null, observations, reason: 'active PM identity required' };
  for (const account of PM_ACCOUNTS.slice(start)) {
    const status = observations[account].status;
    if (status === 'quota_exhausted') continue;
    const lock = locks[account];
    if (lock?.alive) return { status: 'unavailable', account: null, observations, reason: account + ': locked by running worker task ' + lock.taskId + '; PM must not contend for an active worker account' };
    if (status === 'healthy' && !excluded.includes(account)) return { status: 'ready', account, observations, reason: null };
    return { status: 'unavailable', account: null, observations, reason: account + ': ' + status + '; succession requires explicit exhaustion' };
  }
  return { status: 'unavailable', account: null, observations, reason: 'all remaining PM accounts exhausted' };
}

export function planWorkers({ agents, current, telemetry = {}, availability = {}, locks = {}, contract, now = Date.now() }) {
  const validation = validateContract(contract);
  if (!validation.ok) return { status: 'requirements_pending', missing: validation.missing, workers: [] };
  if (!PM_ACCOUNTS.includes(current)) return { status: 'unavailable', reason: 'active PM identity required', workers: [] };
  const workers = [];
  for (const account of PM_ACCOUNTS.filter(id => id !== current)) {
    const found = Object.entries(agents).find(([, def]) => def.role === 'worker' && !def.review_only && def.enabled !== false && !def.disabled && def.chain?.[0]?.account_id === account);
    if (!found) { workers.push({ account, status: 'unavailable', reason: 'slot not registered' }); continue; }
    const [agent, def] = found;
    const lock = locks[account];
    if (lock?.alive) { workers.push({ agent, account, status: 'unavailable', reason: 'account locked by running worker task ' + lock.taskId + '; contention with active dispatch' }); continue; }
    const observation = quotaState(telemetry[account], now);
    const reserve = observation.status === 'quota_exhausted';
    const entries = def.chain.filter(entry => entry.vendor === 'codex' && entry.account_id === account
      && entry.enabled !== false && !entry.disabled && isLunaModel(entry) === reserve);
    const entry = entries[contract.difficulty >= 4 ? entries.length - 1 : 0];
    const routeAllowed = observation.status === 'healthy' || reserve;
    if (!routeAllowed || !entry) {
      workers.push({ agent, account, status: 'unavailable', reason: !routeAllowed ? observation.status : reserve ? 'Luna Reserve route not registered for this account' : 'high intelligence route not registered for this account' });
      continue;
    }
    const isLuna = isLunaModel(entry);
    const effort = boundedEffort(entry, reserve || contract.difficulty >= 4 ? entry.max_effort : contract.difficulty <= 2 ? entry.min_effort || 'low' : entry.effort);
    const runtimeCeiling = isLuna ? 'max' : 'medium';
    workers.push({ agent, account, status: 'ready', tier: def.chain.indexOf(entry), model: entry.model, effort,
      reserve, requested_effort: reserve ? 'max' : effort, max_supported: reserve ? effort === 'max' : undefined,
      model_max_support: 'unverified', registered_max_effort: entry.max_effort || null, runtime_effort_ceiling: runtimeCeiling,
      limitation: reserve && effort !== 'max' ? 'runtime/registered effort ceiling; max unavailable' : null });
  }
  const hasLegacyWorkers = Object.keys(agents).length === 0
    || ['coder-agy-claude', 'coder-agy-cla', 'coder-gem', 'coder-cla'].some(id => Object.hasOwn(agents, id));
  if (hasLegacyWorkers) {
    for (const names of [['coder-agy-claude', 'coder-agy-cla'], ['coder-gem'], ['coder-cla']]) {
      const agent = names.find(id => agents[id]?.role === 'worker' && !agents[id].review_only);
      const entry = agents[agent]?.chain?.[0];
      const ready = !!entry && availability[agent]?.state === 'AVAILABLE';
      workers.push({ agent: agent || names[0], status: ready ? 'ready' : 'unavailable',
        reason: ready ? null : !entry ? 'slot not registered' : 'provider availability unavailable',
        ...(ready ? { tier: 0, model: entry.model, effort: boundedEffort(entry, contract.difficulty <= 2 ? 'low' : entry.effort) } : {}) });
    }
  } else {
    for (const [agent, def] of Object.entries(agents)) {
      if (def?.role !== 'worker' || def.review_only || def.enabled === false || def.disabled) continue;
      const entry = def.chain?.[0];
      if (!entry || entry.vendor === 'codex' || entry.model === null) continue;
      const ready = availability[agent]?.state === 'AVAILABLE';
      workers.push({ agent, status: ready ? 'ready' : 'unavailable',
        reason: ready ? null : 'provider availability unavailable',
        ...(ready ? { tier: 0, model: entry.model, effort: boundedEffort(entry, contract.difficulty <= 2 ? 'low' : entry.effort) } : {}) });
    }
  }
  return { status: 'planned', current_pm: current, workers };
}

export function contractPrompt(contract) {
  return '\n[Confirmed delegation contract]\n' + JSON.stringify(contract, null, 2)
    + '\nDo not infer product specifications. Local implementation choices are allowed within scope. Stop and report specification conflicts or unmet stop conditions. Preserve failed, held and partial results; never self-approve.\n';
}

// This is an aggregation gate, not a replacement for aa-recover's exact-diff
// receipt validation. Evidence must be supplied by an independent PM/reviewer.
export function assessResult(result, evidence, receiptGate = null) {
  if (result.status !== 'SUCCESS') return { status: result.status || 'HELD', reason: result.reason || 'worker did not complete', accepted: false };
  const checks = ['requirements', 'scope', 'tests', 'diff_check', 'actual_result'];
  if (receiptGate?.status !== 'PASS' || receiptGate.diff_sha256 !== result.diff_sha256
    || !result.author || !evidence || !evidence.reviewer || evidence.reviewer === result.author
    || !['aa_review', 'codex_review'].includes(evidence.backend)
    || evidence.verdict !== 'PASS' || !result.diff_sha256 || evidence.diff_sha256 !== result.diff_sha256
    || !checks.every(key => evidence.checks?.[key]?.passed === true && present(evidence.checks[key].evidence))) {
    return { status: 'HELD', reason: 'independent QA for this exact diff is incomplete', accepted: false };
  }
  return { status: 'QA_PASSED', reason: null, accepted: true };
}
