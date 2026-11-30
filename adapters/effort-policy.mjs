export function isLunaModel(target) {
  if (!target) return false;
  const lunaRe = /(^|\/)gpt-(?:5\.6|6(?:\.\d+)?)-luna$/i;
  if (typeof target === 'string') {
    return lunaRe.test(target.trim());
  }
  if (typeof target === 'object') {
    const vendor = target.vendor ? String(target.vendor).toLowerCase() : null;
    if (vendor && vendor !== 'codex' && vendor !== 'chatgpt') return false;
    const model = target.model || target.id || '';
    return typeof model === 'string' && lunaRe.test(model.trim());
  }
  return false;
}

// User's operational ceiling: never silently escalate beyond medium, except for user-approved Luna worker max.
export function capEffort(value, fallback = 'medium', context = null) {
  let modelTarget = context;
  if (!modelTarget && typeof fallback === 'object' && fallback !== null) {
    modelTarget = fallback;
    fallback = 'medium';
  } else if (!modelTarget && typeof fallback === 'string' && !['low', 'minimal', 'none', 'medium', 'med', 'high', 'xhigh', 'max'].includes(fallback.toLowerCase())) {
    modelTarget = fallback;
    fallback = 'medium';
  }

  let targetValue = value;
  if (targetValue == null || targetValue === '') {
    targetValue = (typeof fallback === 'string' && ['low', 'minimal', 'none', 'medium', 'med', 'high', 'xhigh', 'max'].includes(fallback.toLowerCase()))
      ? fallback
      : 'medium';
  }

  const normalized = String(targetValue).toLowerCase();
  if (normalized === 'low' || normalized === 'minimal' || normalized === 'none') return normalized;

  const isLuna = isLunaModel(modelTarget);

  if (['med', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(normalized)) {
    if (isLuna && (normalized === 'max' || normalized === 'ultra')) {
      return 'max';
    }
    return 'medium';
  }
  throw new Error(`Unsupported effort '${value}'`);
}

export function capTier(tier) {
  if (!tier) return tier;
  const isLuna = isLunaModel(tier);
  const defaultCeiling = isLuna ? 'max' : 'medium';
  if (tier.min_effort) capEffort(tier.min_effort, 'low', tier); // reject unknown values before migration
  const capped = { ...tier, effort: capEffort(tier.effort, defaultCeiling, tier) };
  if (tier.min_effort) capped.min_effort = 'low';
  capped.max_effort = capEffort(tier.max_effort, defaultCeiling, tier);
  return capped;
}
