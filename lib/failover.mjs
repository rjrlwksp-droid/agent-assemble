const FAILOVER_RE = /\b(429|502|503|504)\b|rate.?limit|quota|usage.?limit|capacity|overloaded|ECONNREFUSED|ETIMEDOUT|temporarily unavailable/i;

/**
 * CLI-only failover is active only when AA_CLI_FAILOVER=1 or --failover is passed,
 * and never when --no-failover is set.
 */
export function isCliFailoverEnabled(flags = {}, env = process.env) {
  if (flags['no-failover'] === true) return false;
  if (flags.failover === true || env.AA_CLI_FAILOVER === '1') return true;
  return false;
}

/**
 * Ensure every worker in chain exists, is enabled, and no two agy slots are chained together.
 */
export function validateCrossVendorChain(chain, config) {
  const workers = config?.workers || {};
  for (const name of chain) {
    const w = workers[name];
    if (!w) {
      throw new Error(`Unknown worker "${name}". Run "aa workers" to see configured slots.`);
    }
    if (!w.enabled) {
      throw new Error(`Worker "${name}" is disabled. Enable it in workers.local.json or ~/.config/aa-workers.json.`);
    }
  }
  if (chain.length > 1) {
    const agyCount = chain.filter(name => workers[name]?.type === 'agy').length;
    if (agyCount > 1) {
      throw new Error('Same-vendor agy failover is blocked; only cross-vendor failover (codex <-> agy) is allowed.');
    }
  }
}

/**
 * Resolve execution worker chain according to CLI-only failover rules.
 */
export function resolveWorkerChain(workerArg, config, { failoverEnabled = false, explicitNoFailover = false } = {}) {
  const workers = config?.workers || {};
  const raw = typeof workerArg === 'string' && workerArg.trim()
    ? workerArg.trim()
    : (config?.defaultWorker || 'codex');

  const parsed = raw.split(',').map(s => s.trim()).filter(Boolean);
  if (parsed.length === 0) {
    throw new Error('No worker specified.');
  }

  if (parsed.length > 1 && !failoverEnabled) {
    throw new Error('Worker failover chain is only enabled in CLI mode (set AA_CLI_FAILOVER=1, pass --failover, or launch via "aa cli").');
  }

  let chain = [...parsed];
  if (parsed.length === 1 && failoverEnabled && !explicitNoFailover) {
    const primaryName = parsed[0];
    const primary = workers[primaryName];
    if (!primary) {
      throw new Error(`Unknown worker "${primaryName}". Run "aa workers" to see configured slots.`);
    }
    if (!primary.enabled) {
      throw new Error(`Worker "${primaryName}" is disabled. Enable it in workers.local.json or ~/.config/aa-workers.json.`);
    }
    const configured = Array.isArray(config?.cliFailoverChain) ? config.cliFailoverChain : [];
    for (const candidateName of configured) {
      if (candidateName === primaryName) continue;
      const candidate = workers[candidateName];
      if (!candidate || !candidate.enabled) continue;
      if (candidate.type === primary.type) continue;
      if (!chain.includes(candidateName)) chain.push(candidateName);
    }
  }

  validateCrossVendorChain(chain, config);
  return chain;
}

/**
 * True only when worker failed due to timeout, quota/rate-limit, or transient upstream outage.
 */
export function isFailoverEligible(workerRes) {
  if (!workerRes) return false;
  if (workerRes.timedOut) return true;
  if (workerRes.code === 0) return false;
  const text = `${workerRes.tail || ''}\n${workerRes.summaryText || ''}`;
  return FAILOVER_RE.test(text);
}

/**
 * Short label describing why failover happened.
 */
export function getFailoverReason(workerRes) {
  if (workerRes?.timedOut) return 'timeout';
  const text = `${workerRes?.tail || ''}\n${workerRes?.summaryText || ''}`;
  if (/429|rate.?limit/i.test(text)) return 'rate-limit';
  if (/quota|usage.?limit/i.test(text)) return 'quota';
  if (/\b(502|503|504)\b|capacity|overloaded|temporarily unavailable/i.test(text)) return 'upstream';
  if (/ECONNREFUSED|ETIMEDOUT/i.test(text)) return 'network';
  return `exit-${workerRes?.code ?? 1}`;
}
