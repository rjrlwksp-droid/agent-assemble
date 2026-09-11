import http from 'node:http';

const DEFAULT_URL = 'http://127.0.0.1:3457/teamclaude/status';
const paths = new Set(['/v1/messages', '/v1/messages/count_tokens', '/v1/responses', '/codex/responses', '/responses', '/v1/models', '/models', '/other']);
const label = value => typeof value === 'string' && /^[\w. :/-]{1,100}$/.test(value) ? value : null;
export const unknownActivity = (now = Date.now()) => ({ state: 'unknown', active: [], recent: [], checkedAt: new Date(now).toISOString() });

export function normalizeActivity(payload, now = Date.now(), maxAgeMs = 15_000) {
  const raw = payload?.activity;
  const checked = Date.parse(raw?.checkedAt);
  if (!raw || !Number.isFinite(checked) || now - checked > maxAgeMs || checked > now + 5000 || !Array.isArray(raw.active) || !Array.isArray(raw.recent)) return unknownActivity(now);
  function entry(item, active) {
    if (!item || !Number.isFinite(Date.parse(item.startedAt)) || !Number.isSafeInteger(item.id)) return null;
    if (active && !['pending', 'running'].includes(item.status)) return null;
    if (!active && !(Number.isInteger(item.status) || ['cancelled', 'failed', 'stale'].includes(item.status))) return null;
    return { id: item.id, startedAt: new Date(item.startedAt).toISOString(), account: label(item.account), model: label(item.model),
      method: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'].includes(item.method) ? item.method : 'OTHER',
      path: paths.has(item.path) ? item.path : '/other', status: item.status,
      durationMs: Number.isFinite(item.durationMs) && item.durationMs >= 0 ? item.durationMs : 0,
      ...(active ? {} : { endedAt: Number.isFinite(Date.parse(item.endedAt)) ? new Date(item.endedAt).toISOString() : null }) };
  }
  const active = raw.active.slice(0, 64).map(item => entry(item, true)).filter(Boolean);
  const recent = raw.recent.slice(0, 50).map(item => entry(item, false)).filter(Boolean);
  if (active.length !== Math.min(raw.active.length, 64)) return unknownActivity(now);
  const omittedActive = Number.isSafeInteger(raw.omittedActive) && raw.omittedActive >= 0 ? raw.omittedActive : null;
  const complete = raw.complete !== false && !(omittedActive > 0) && raw.active.length <= 64;
  return { state: complete ? (active.length ? 'running' : 'idle') : 'unknown', complete, omittedActive, active, recent, checkedAt: new Date(checked).toISOString() };
}

export async function readActivity({ upstream = DEFAULT_URL, timeoutMs = 1500, clock = Date.now } = {}) {
  return new Promise(resolve => {
    let req;
    let done = false;
    const finish = value => { if (done) return; done = true; clearTimeout(timer); resolve(value); };
    const fail = () => { finish(unknownActivity(clock())); req?.destroy(); };
    const timer = setTimeout(fail, timeoutMs);
    try {
      req = http.get(upstream, res => {
        if (res.statusCode !== 200) { res.resume(); fail(); return; }
        const chunks = []; let size = 0;
        res.on('data', chunk => { size += chunk.length; if (size > 256 * 1024) fail(); else chunks.push(chunk); });
        res.on('error', fail);
        res.on('aborted', fail);
        res.on('end', () => { try { finish(normalizeActivity(JSON.parse(Buffer.concat(chunks).toString()), clock())); } catch { fail(); } });
      });
      req.on('error', fail);
    } catch { fail(); }
  });
}

export function createActivityReader({ ttlMs = 1000, clock = Date.now, ...options } = {}) {
  let cached; let checked = 0; let pending;
  return async () => {
    if (cached && clock() - checked < ttlMs && clock() - Date.parse(cached.checkedAt) <= 15_000) return cached;
    if (!pending) pending = readActivity({ ...options, clock }).then(value => { cached = value; checked = clock(); return value; }).finally(() => { pending = null; });
    return pending;
  };
}
