// Canonical scope parser, independent of the reloadable classifier.
const object = value => value && typeof value === 'object' && !Array.isArray(value);

export function terminalEnvelope(value) {
  if (!object(value)) return null;
  const error = object(value.error) ? value.error : null;
  if (value.type !== 'error' && value.event !== 'error' && !error) return null;
  const pick = row => Object.fromEntries(['message', 'quota_scope', 'type', 'event', 'code'].filter(key => typeof row?.[key] === 'string').map(key => [key, row[key]]));
  return { ...pick(value), ...(error ? { error: pick(error) } : {}) };
}

export function extractQuotaScope(errorRegion) {
  const text = String(errorRegion || '').trim();
  const explicit = [], messages = [];
  function read(value) {
    const envelope = terminalEnvelope(value);
    if (!envelope) return;
    for (const row of [envelope, envelope.error].filter(Boolean)) {
      if (Object.hasOwn(row, 'quota_scope')) explicit.push(row.quota_scope);
      if (typeof row.message === 'string') messages.push(row.message);
    }
  }
  try { read(JSON.parse(text)); }
  catch {
    for (const line of text.split('\n')) {
      try { read(JSON.parse(line)); }
      catch { if (!/^\s*[\[{]/.test(line) || /^\s*(?:\[\d{4}-\d\d-\d\d[^\]]*\]\s*)*(?:\[(?:ERROR|WARN(?:ING)?|FATAL)\]|(?:ERROR|WARN(?:ING)?|FATAL)\b)/i.test(line)) messages.push(line); }
    }
  }
  if (explicit.length) {
    const scopes = new Set(explicit);
    return scopes.size === 1 && ['account', 'model_family'].includes(explicit[0]) ? explicit[0] : 'unknown';
  }
  const prose = messages.join('\n');
  if (/\bmodel(?:_family)?\s+(?:quota|usage|credit|limit|capacity)s?\b/i.test(prose)) return 'model_family';
  if (/\b(?:account|organization|org|subscription)\s+(?:quota|usage|credit|limit)s?\b/i.test(prose)) return 'account';
  return 'unknown';
}
