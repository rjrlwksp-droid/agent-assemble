// User's operational ceiling: never silently escalate beyond medium.
export function capEffort(value, fallback = 'medium') {
  if (value == null || value === '') return fallback;
  const normalized = String(value).toLowerCase();
  if (normalized === 'low' || normalized === 'minimal' || normalized === 'none') return normalized;
  if (['med', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(normalized)) return 'medium';
  throw new Error(`Unsupported effort '${value}'`);
}

export function capTier(tier) {
  if (tier.min_effort) capEffort(tier.min_effort); // reject unknown values before migration
  const capped = { ...tier, effort: capEffort(tier.effort) };
  if (tier.min_effort) capped.min_effort = 'low';
  capped.max_effort = capEffort(tier.max_effort);
  return capped;
}
