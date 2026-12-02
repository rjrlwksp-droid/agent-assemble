import http from 'node:http';
import { readFileSync, existsSync, closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { join, dirname, extname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createResetHandlers } from './reset-credits.mjs';
import { createActivityReader, unknownActivity } from './activity.mjs';
import { createSlotManager, SlotError } from './slot-manager.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PUBLIC_DIR = join(__dirname, 'public');
const MAX_UPSTREAM_BODY_SIZE = 64 * 1024; // 64 KiB
const MAX_RESET_BODY_SIZE = 4 * 1024; // 4 KiB, generous for {accountId, confirmationId}
const RESET_HEADER = 'x-quota-reset';
const MAX_SLOT_BODY_SIZE = 2 * 1024; // 2 KiB, generous for {accountId, slotId, confirm}
const SLOT_HEADER = 'x-slot-manage';

export const DEFAULT_UPSTREAM = 'http://127.0.0.1:3457/teamclaude/status';

const COMMON_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY'
};

/**
 * Normalizes values into a 0..100 percentage float.
 * Converts 0..1 fractions (e.g. 0.61 -> 61, 1 -> 100).
 * Rejects negative, NaN, Infinity, or values > 100 (returns null).
 */
export function normalizePercentage(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return null;
  }
  if (val < 0 || val > 100) {
    return null;
  }
  let pct = val;
  if (val >= 0 && val <= 1) {
    pct = val * 100;
  }
  pct = Math.round(pct * 1000000) / 1000000;
  if (pct < 0 || pct > 100) {
    return null;
  }
  return pct;
}

/**
 * Normalizes utilization value into a 0..100 remaining percentage float.
 * Converts 0..1 or 0..100 utilization (e.g. 1 -> 0, 0.66 -> 34, 0.27 -> 73).
 * Rejects negative, NaN, Infinity, or values > 100 (returns null).
 */
export function normalizeQuotaPercentage(val) {
  const util = normalizePercentage(val);
  if (util === null) return null;
  const remaining = 100 - util;
  return Math.round(remaining * 1000000) / 1000000;
}

/**
 * Normalizes reset timestamp into valid ISO string.
 * Converts epoch milliseconds (number or string) or ISO strings.
 * Returns null if invalid or missing.
 */
export function normalizeResetTimestamp(val) {
  if (val === null || val === undefined) return null;

  let d = null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) return null;
    d = new Date(val);
  } else if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        d = new Date(num);
      }
    } else {
      d = new Date(trimmed);
    }
  }

  if (d && !isNaN(d.getTime())) {
    return d.toISOString();
  }
  return null;
}

/**
 * Normalizes account names to consistent display format (e.g. codex-1 -> Codex 1).
 */
export function normalizeAccountName(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  const m = trimmed.match(/^codex[- ](\d+)$/i);
  if (m) return `Codex ${m[1]}`;
  return trimmed;
}

/**
 * Validates upstream URL contract.
 * Must be loopback 127.0.0.1, exact endpoint path, without userinfo, query, or hash.
 */
export function validateUpstreamUrl(urlStr) {
  const target = urlStr || DEFAULT_UPSTREAM;
  if (typeof target !== 'string') {
    throw new Error('Upstream URL must be a non-empty string');
  }

  let parsed;
  try {
    parsed = new URL(target);
  } catch (err) {
    throw new Error(`Invalid upstream URL format: ${err.message}`);
  }

  if (parsed.protocol !== 'http:') {
    throw new Error('Upstream URL must use http protocol');
  }

  if (parsed.hostname !== '127.0.0.1') {
    throw new Error('Upstream URL hostname must be loopback 127.0.0.1');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Upstream URL must not contain userinfo');
  }

  if (parsed.search) {
    throw new Error('Upstream URL must not contain query parameters');
  }

  if (parsed.hash) {
    throw new Error('Upstream URL must not contain hash fragment');
  }

  const validPaths = ['/teamclaude/status', '/teamcodex/status'];
  if (!validPaths.includes(parsed.pathname)) {
    throw new Error(`Invalid upstream URL path: ${parsed.pathname}`);
  }

  return parsed.href;
}

/**
 * Formats standardized status JSON payload.
 */
export function createStatusPayload({
  ok = true,
  error = null,
  timestamp = new Date().toISOString(),
  currentAccount = null,
  switchThreshold = null,
  accounts = []
} = {}) {
  return {
    ok: Boolean(ok),
    error: error ? String(error) : null,
    timestamp: timestamp || new Date().toISOString(),
    currentAccount: currentAccount ? String(currentAccount) : null,
    switchThreshold: typeof switchThreshold === 'number' && Number.isFinite(switchThreshold) ? switchThreshold : null,
    accounts: Array.isArray(accounts) ? accounts : []
  };
}

/**
 * Sanitizes and normalizes raw upstream status payload.
 * Applies strict whitelist filtering to prevent sensitive token/credential exposure.
 * Sorts accounts by priority in ascending order.
 */
export function normalizeStatus(payload) {
  const timestamp = new Date().toISOString();

  if (!payload || typeof payload !== 'object') {
    return createStatusPayload({
      ok: false,
      error: 'Upstream returned invalid or empty payload',
      timestamp,
      currentAccount: null,
      switchThreshold: null,
      accounts: []
    });
  }

  const currentAccount = typeof payload.currentAccount === 'string'
    ? normalizeAccountName(payload.currentAccount)
    : null;
  const switchThreshold = normalizePercentage(payload.switchThreshold);

  const rawAccounts = Array.isArray(payload.accounts) ? payload.accounts : [];

  const accounts = rawAccounts.map((acc, index) => {
    const fallbackName = `Codex ${index + 1}`;
    if (!acc || typeof acc !== 'object') {
      return {
        name: fallbackName,
        status: 'error',
        enabled: false,
        priority: index + 1,
        quotaAvailable: false,
        error: 'Malformed account object',
        quota: {
          unified5h: null,
          unified7d: null,
          unified5hReset: null,
          unified7dReset: null
        }
      };
    }

    const rawName = typeof acc.name === 'string' && acc.name.trim() !== '' ? acc.name.trim() : fallbackName;
    const name = normalizeAccountName(rawName) || fallbackName;
    const status = typeof acc.status === 'string' ? acc.status : 'unknown';
    const enabled = typeof acc.enabled === 'boolean' ? acc.enabled : true;
    const priority = (typeof acc.priority === 'number' && Number.isFinite(acc.priority))
      ? acc.priority
      : index + 1;

    const rawQuota = acc.quota && typeof acc.quota === 'object' ? acc.quota : null;
    let quotaAvailable = false;
    let quota = {
      unified5h: null,
      unified7d: null,
      unified5hReset: null,
      unified7dReset: null
    };

    if (rawQuota) {
      const u5h = normalizeQuotaPercentage(rawQuota.unified5h);
      const u7d = normalizeQuotaPercentage(rawQuota.unified7d);
      const u5hReset = normalizeResetTimestamp(rawQuota.unified5hReset);
      const u7dReset = normalizeResetTimestamp(rawQuota.unified7dReset);

      if (u5h !== null || u7d !== null) {
        quotaAvailable = true;
      }

      quota = {
        unified5h: u5h,
        unified7d: u7d,
        unified5hReset: u5hReset,
        unified7dReset: u7dReset
      };
    }

    return {
      name,
      accountId: typeof acc.name === 'string' ? acc.name : null,
      status,
      enabled,
      priority,
      quotaAvailable,
      credentialLoaded: typeof acc.credentialLoaded === 'boolean' ? acc.credentialLoaded : undefined,
      quota,
      ...(quotaAvailable ? {} : { error: 'Quota data unavailable' })
    };
  });

  accounts.sort((a, b) => a.priority - b.priority);

  return createStatusPayload({
    ok: true,
    error: null,
    timestamp,
    currentAccount,
    switchThreshold,
    accounts
  });
}

function buildAgyPools(prefix, labelPrefix, badgeSuffix, subtitleGem, subtitleCla) {
  const emptyPool = (accountId, name, badge, subtitle) => ({
    accountId,
    name,
    badge,
    subtitle,
    status: 'unavailable',
    quotaAvailable: false,
    quota: {
      unified5h: null,
      unified7d: null,
      unified5hReset: null,
      unified7dReset: null,
    },
    error: 'agy CLI 실행 시 자동 갱신됨',
  });
  return [
    emptyPool(`${prefix}-gemini`, `${labelPrefix} Gem`, `G${badgeSuffix}`, subtitleGem),
    emptyPool(`${prefix}-claude`, `${labelPrefix} Cla`, `C${badgeSuffix}`, subtitleCla),
  ];
}

function readSingleAgyFile(snapshotPath, defaults, now) {
  let parsed = null;
  try {
    if (existsSync(snapshotPath)) {
      parsed = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    }
  } catch {
    return { checkedAt: null, source: null, pools: defaults };
  }

  if (!parsed || typeof parsed !== 'object' || !parsed.groups) {
    return { checkedAt: null, source: null, pools: defaults };
  }

  const normalizeWin = (win) => {
    if (!win || typeof win !== 'object') return { remaining: null, resetsAt: null };
    const value = win.remainingPercent;
    const rem = Number.isFinite(value) && value >= 0 && value <= 100
      ? Math.round(value * 1000000) / 1000000 : null;
    const resetsAt = normalizeResetTimestamp(win.resetsAt);
    const resetTime = Date.parse(resetsAt);
    if (resetTime <= 0) return { remaining: rem, resetsAt: null };
    if (resetTime <= now) {
      return { remaining: null, resetsAt };
    }
    return { remaining: rem, resetsAt };
  };

  const buildPool = (groupKey, base) => {
    const grp = parsed.groups?.[groupKey];
    if (!grp || typeof grp !== 'object') return base;
    const five = normalizeWin(grp.fiveHour);
    const week = normalizeWin(grp.weekly);
    const quotaAvailable = five.remaining !== null || week.remaining !== null;
    return {
      ...base,
      status: quotaAvailable ? 'active' : 'unavailable',
      quotaAvailable,
      updatedAt: normalizeResetTimestamp(grp.updatedAt),
      quota: {
        unified5h: five.remaining,
        unified7d: week.remaining,
        unified5hReset: five.resetsAt,
        unified7dReset: week.resetsAt,
      },
      ...(quotaAvailable ? { error: null } : { error: 'agy CLI 실행 시 자동 갱신됨' }),
    };
  };

  return {
    checkedAt: normalizeResetTimestamp(parsed.updatedAt),
    source: typeof parsed.source === 'string' ? parsed.source : 'antigravity-cli-statusline',
    pools: [
      buildPool('gemini', defaults[0]),
      buildPool('claude', defaults[1]),
    ],
  };
}

export function readAaState(aaStatePath = process.env.AA_STATE || join(__dirname, '..', '.aa-state.json')) {
  const limit = 1024 * 1024;
  let fd;
  try {
    if (!statSync(aaStatePath).isFile()) return null;
    fd = openSync(aaStatePath, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return null;
    const buffer = Buffer.allocUnsafe(limit + 1);
    let size = 0;
    while (size <= limit) {
      const read = readSync(fd, buffer, size, buffer.length - size, null);
      if (read === 0) return JSON.parse(buffer.toString('utf8', 0, size));
      size += read;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return null;
}

export function readTosQuarantineAlerts(aaStatePath, now = Date.now(), state = readAaState(aaStatePath)) {
  const health = state?.account_health;
  if (!health || typeof health !== 'object' || Array.isArray(health)) return [];

  const alerts = [];
  for (const entry of Object.values(health)) {
    if (entry?.verdict !== 'TOS_RECERT_REQUIRED' && entry?.kind !== 'tos_quarantine') continue;
    if (typeof entry.expires_at !== 'string') continue;
    const expiresAtMs = Date.parse(entry.expires_at);
    if (Number.isFinite(expiresAtMs) && expiresAtMs > now) {
      alerts.push({
        provider: typeof entry.provider === 'string' ? entry.provider : null,
        account: typeof entry.account === 'string' ? entry.account : null,
        reason: typeof entry.reason === 'string' ? entry.reason : null,
        observed_at: entry.observed_at ?? null,
        expires_at: entry.expires_at,
      });
    }
  }
  return alerts;
}

export function readAntigravitySnapshot(
  snapshotPath = process.env.AGY_QUOTA_SNAPSHOT_PATH || join(homedir(), '.config', 'agy-quota-snapshot.json'),
  now = Date.now(),
  wslSnapshotPath = process.env.AGY_WSL_QUOTA_SNAPSHOT_PATH || join(homedir(), '.config', 'agy-wsl-quota-snapshot.json'),
  alerts = readTosQuarantineAlerts(undefined, now)
) {
  const agy1 = readSingleAgyFile(
    wslSnapshotPath,
    buildAgyPools('agy1', 'AG1', '1', 'WSL·Hyd', 'WSL·Cla'),
    now
  );
  const agy2 = readSingleAgyFile(
    snapshotPath,
    buildAgyPools('agy2', 'AG2', '2', 'Win·Hyd', 'Win·Op5.5'),
    now
  );

  const latestChecked = [agy1.checkedAt, agy2.checkedAt]
    .filter(Boolean)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0] || null;

  const pools = [[agy1, 'agy-1'], [agy2, 'agy-2']].flatMap(([snapshot, account]) => {
    const alert = alerts.find(alert =>
      String(alert.provider || '').toLowerCase() === 'antigravity' && alert.account === account
    );
    return alert
      ? snapshot.pools.map(pool => ({ ...pool, quarantined: true, quarantineReason: alert.reason }))
      : snapshot.pools;
  });

  return {
    checkedAt: latestChecked,
    source: agy2.source || agy1.source || null,
    pools,
    tosQuarantine: alerts,
  };
}

// The quota endpoint uses percentages (1 means 1%), never legacy fractions.
export function mergeQuotaStatus(status, data, now = Date.now()) {
  const percent = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
  const pool = raw => {
    const checkedAt = normalizeResetTimestamp(raw?.checkedAt ?? data?.checkedAt);
    const fresh = checkedAt && now - Date.parse(checkedAt) <= 300000 && Date.parse(checkedAt) <= now + 60000 && !raw?.error;
    const window = value => {
      if (!value || !Number.isInteger(value.windowDurationMins) || value.windowDurationMins <= 0) return null;
      const resetsAt = normalizeResetTimestamp(value.resetsAt);
      const used = percent(value.usedPercent);
      const remaining = percent(value.remainingPercent) ?? (used === null ? null : 100 - used);
      const valid = fresh && resetsAt !== null && Date.parse(resetsAt) > now;
      return { windowDurationMins: value.windowDurationMins, remainingPercent: valid ? remaining : null,
        usedPercent: valid && remaining !== null ? 100 - remaining : null, resetsAt };
    };
    return { primary: window(raw?.primary), secondary: window(raw?.secondary), checkedAt,
      source: typeof raw?.source === 'string' ? raw.source : null, error: fresh ? null : '사용량 확인 불가' };
  };
  const rawAccounts = Array.isArray(data?.accounts) ? data.accounts : [];
  return { ...status, accounts: status.accounts.map(account => {
    const exactName = account.accountId;
    const matches = rawAccounts.filter(raw => raw?.name === exactName);
    const raw = matches.length === 1 && status.accounts.filter(a => a.accountId === exactName).length === 1 ? matches[0] : null;
    const pools = { ordinary: pool(raw?.ordinary), reserve: pool(raw?.reserve) };
    const windows = [pools.ordinary.primary, pools.ordinary.secondary];
    const find = mins => windows.find(w => w?.windowDurationMins === mins);
    const five = find(300), week = find(10080);
    const quota = { unified5h: five?.remainingPercent ?? null, unified7d: week?.remainingPercent ?? null,
      unified5hReset: five?.resetsAt ?? null, unified7dReset: week?.resetsAt ?? null };
    const quotaAvailable = windows.some(w => w?.remainingPercent != null);
    return { ...account, quota, pools, quotaAvailable, error: quotaAvailable ? null : '사용량 확인 불가' };
  }) };
}

/**
 * Fetches status from target upstream endpoint with bounded timeout and size limit.
 */
function fetchUpstreamStatus(upstreamUrl, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let req;
    let finished = false;

    const cleanupAndResolve = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      if (req) {
        try { req.destroy(); } catch (_) {}
      }
      cleanupAndResolve({
        ok: false,
        error: `Upstream request timed out after ${timeoutMs}ms`,
        data: null
      });
    }, timeoutMs);

    try {
      req = http.get(upstreamUrl, (res) => {
        res.on('error', (err) => {
          cleanupAndResolve({
            ok: false,
            error: `Upstream response error: ${err.message}`,
            data: null
          });
        });

        let body = '';
        let totalSize = 0;

        res.on('data', (chunk) => {
          if (finished) return;
          totalSize += chunk.length;
          if (totalSize > MAX_UPSTREAM_BODY_SIZE) {
            try { req.destroy(); } catch (_) {}
            cleanupAndResolve({
              ok: false,
              error: `Upstream response exceeded size limit of ${MAX_UPSTREAM_BODY_SIZE} bytes`,
              data: null
            });
            return;
          }
          body += chunk;
        });

        res.on('end', () => {
          if (finished) return;

          if (res.statusCode < 200 || res.statusCode >= 300) {
            cleanupAndResolve({
              ok: false,
              error: `Upstream returned HTTP status ${res.statusCode}`,
              data: null
            });
            return;
          }

          try {
            const parsed = JSON.parse(body);
            cleanupAndResolve({
              ok: true,
              error: null,
              data: parsed
            });
          } catch (err) {
            cleanupAndResolve({
              ok: false,
              error: `Malformed JSON from upstream: ${err.message}`,
              data: null
            });
          }
        });
      });

      req.on('error', (err) => {
        cleanupAndResolve({
          ok: false,
          error: `Upstream connection error: ${err.message}`,
          data: null
        });
      });
    } catch (err) {
      cleanupAndResolve({
        ok: false,
        error: `Upstream request failed: ${err.message}`,
        data: null
      });
    }
  });
}

/**
 * Reads a request body up to a bounded size. Rejects once the limit is
 * exceeded instead of buffering an unbounded amount of attacker-controlled
 * data.
 */
function readBoundedBody(req, maxSize) {
  return new Promise((resolvePromise, rejectPromise) => {
    let body = '';
    let total = 0;
    let done = false;

    let oversized = false;

    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxSize) {
        // Stop accumulating (bounded memory) but keep draining the socket so
        // the client's request completes normally and our error response
        // below can still be flushed instead of racing a destroyed socket.
        oversized = true;
        return;
      }
      body += chunk;
    });

    req.on('end', () => {
      if (done) return;
      done = true;
      if (oversized) {
        rejectPromise(new Error(`Request body exceeded size limit of ${maxSize} bytes`));
        return;
      }
      resolvePromise(body);
    });

    req.on('error', (err) => {
      if (done) return;
      done = true;
      rejectPromise(err);
    });
  });
}

/**
 * Strict same-origin + Host loopback guard for the reset-credit endpoints.
 * The Host header must exactly match this server's own loopback host:port;
 * an Origin header, if present, must exactly match the corresponding
 * http:// origin. Requests without an Origin header (e.g. same-process
 * tooling, curl) are allowed through the Host check alone -- browsers
 * sending the mandatory X-Quota-Reset header trigger a CORS preflight that
 * this server does not answer with any Access-Control-Allow-Origin, so
 * cross-site browser requests are rejected before they ever reach here.
 * A Sec-Fetch-Site header, if present, must be 'same-origin' or 'none'
 * (missing entirely for non-browser clients); 'cross-site'/'same-site' are
 * refused outright as an additional, independent cross-site guard.
 */
function isTrustedResetRequest(req, boundHost, actualPort) {
  const expectedHost = `${boundHost}:${actualPort}`;
  if (req.headers.host !== expectedHost) return false;
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${expectedHost}`) return false;
  const sfs = req.headers['sec-fetch-site'];
  if (sfs !== undefined && sfs !== 'same-origin' && sfs !== 'none') return false;
  return true;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

/**
 * Default teamcodex config path, mirroring the real teamcodex CLI's own
 * getConfigPath() resolution (TEAMCLAUDE_CONFIG env override, else
 * XDG_CONFIG_HOME or ~/.config, provider-specific filename).
 */
export function defaultTeamCodexConfigPath() {
  if (process.env.TEAMCLAUDE_CONFIG) return process.env.TEAMCLAUDE_CONFIG;
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(configDir, 'teamcodex.json');
}

/** Directory this widget uses for its own managed (isolated) CODEX_HOME dirs. */
export function defaultManagedHomesDir() {
  return join(dirname(defaultTeamCodexConfigPath()), 'teamcodex-managed-homes');
}

/**
 * Starts the quota widget standalone HTTP server.
 */
export function startServer({
  host = '127.0.0.1',
  port = 3470,
  upstream = DEFAULT_UPSTREAM,
  resetHandlers = null,
  activityReader = null,
  slotManager = null
} = {}) {
  const boundHost = host || '127.0.0.1';
  if (boundHost !== '127.0.0.1') {
    throw new Error('Server host must be loopback 127.0.0.1');
  }

  const targetUpstream = validateUpstreamUrl(upstream || DEFAULT_UPSTREAM);
  resetHandlers ??= createResetHandlers({ upstream: targetUpstream });
  activityReader ??= createActivityReader({ upstream: targetUpstream });
  slotManager ??= createSlotManager({
    configPath: defaultTeamCodexConfigPath(),
    homesDir: defaultManagedHomesDir(),
    reloadUrl: new URL('/teamcodex/config/reload', targetUpstream).href,
    statusUrl: targetUpstream,
    fetchRawStatus: () => fetchUpstreamStatus(targetUpstream, 3000),
  });

  const quotaUrl = new URL('/teamcodex/quota/status', targetUpstream).href;
  let quotaCache = null, quotaFetchedAt = 0, quotaPending = null;
  function readQuota() {
    if (quotaFetchedAt && Date.now() - quotaFetchedAt < 10000) return Promise.resolve(quotaCache);
    if (!quotaPending) quotaPending = fetchUpstreamStatus(quotaUrl, 2000).then(result => {
      quotaCache = result.ok ? result.data : null;
      quotaFetchedAt = Date.now();
      return quotaCache;
    }).finally(() => { quotaPending = null; });
    return quotaPending;
  }

  async function handleRequest(req, res) {
    let reqUrl;
    try {
      reqUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    } catch (_) {
      res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Bad Request' }));
      return;
    }
    const pathname = reqUrl.pathname;
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;

    if (pathname === '/api/reset/status') {
      if (req.method !== 'GET') { res.writeHead(405, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' })); return; }
      if (!isTrustedResetRequest(req, boundHost, actualPort)) { res.writeHead(403, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'Forbidden' })); return; }
      const result = await resetHandlers.status();
      res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(result)); return;
    }

    if (pathname === '/api/reset/prepare' || pathname === '/api/reset/consume') {
      if (req.method !== 'POST') {
        res.writeHead(405, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
        return;
      }

      if (!isTrustedResetRequest(req, boundHost, actualPort)) {
        res.writeHead(403, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: cross-site or invalid host' }));
        return;
      }

      if (req.headers[RESET_HEADER] !== '1') {
        res.writeHead(403, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: missing required X-Quota-Reset header' }));
        return;
      }

      const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'application/json') {
        res.writeHead(415, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Unsupported Media Type: application/json required' }));
        return;
      }

      let rawBody;
      try {
        rawBody = await readBoundedBody(req, MAX_RESET_BODY_SIZE);
      } catch (_) {
        res.writeHead(413, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Payload Too Large' }));
        return;
      }

      let parsedBody;
      try {
        parsedBody = rawBody ? JSON.parse(rawBody) : {};
      } catch (_) {
        res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        return;
      }

      if (!parsedBody || typeof parsedBody !== 'object') {
        res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        return;
      }

      const accountId = typeof parsedBody.accountId === 'string' ? parsedBody.accountId : null;

      if (pathname === '/api/reset/prepare') {
        const result = await resetHandlers.prepare({ accountId });
        res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
        return;
      }

      const confirmationId = typeof parsedBody.confirmationId === 'string' ? parsedBody.confirmationId : null;
      const result = await resetHandlers.consume({ accountId, confirmationId });
      res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
      return;
    }

    if (pathname === '/api/slots/status') {
      if (req.method !== 'GET') { res.writeHead(405, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' })); return; }
      if (!isTrustedResetRequest(req, boundHost, actualPort)) { res.writeHead(403, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: 'Forbidden' })); return; }
      const slotId = reqUrl.searchParams.get('slotId');
      let result;
      if (slotId) {
        result = slotManager.getLoginStatus(slotId);
      } else if (slotManager.getDurableStatus) {
        result = await slotManager.getDurableStatus();
      } else {
        result = slotManager.getLoginStatus(null);
      }
      res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(result)); return;
    }

    if (pathname === '/api/slots/identities') {
      if (req.method !== 'GET') {
        res.writeHead(405, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
        return;
      }
      if (!isTrustedResetRequest(req, boundHost, actualPort)) {
        res.writeHead(403, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
        return;
      }
      try {
        if (!slotManager.getSlotIdentities) {
          res.writeHead(501, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Not Implemented' }));
          return;
        }
        const identities = await slotManager.getSlotIdentities();
        res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, identities }));
      } catch (err) {
        res.writeHead(500, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (pathname === '/api/slots/login/start' || pathname === '/api/slots/login/cancel' || pathname === '/api/slots/remove' || pathname === '/api/slots/retry' || pathname === '/api/slots/relogin/start') {
      if (req.method !== 'POST') {
        res.writeHead(405, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
        return;
      }

      if (!isTrustedResetRequest(req, boundHost, actualPort)) {
        res.writeHead(403, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: cross-site or invalid host' }));
        return;
      }

      if (req.headers[SLOT_HEADER] !== '1') {
        res.writeHead(403, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: missing required X-Slot-Manage header' }));
        return;
      }

      const slotContentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (slotContentType !== 'application/json') {
        res.writeHead(415, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Unsupported Media Type: application/json required' }));
        return;
      }

      let rawSlotBody;
      try {
        rawSlotBody = await readBoundedBody(req, MAX_SLOT_BODY_SIZE);
      } catch (_) {
        res.writeHead(413, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Payload Too Large' }));
        return;
      }

      let slotBody;
      try {
        slotBody = rawSlotBody ? JSON.parse(rawSlotBody) : {};
      } catch (_) {
        res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        return;
      }

      if (!slotBody || typeof slotBody !== 'object' || Array.isArray(slotBody)) {
        res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        return;
      }

      if (pathname === '/api/slots/login/start') {
        if (Object.keys(slotBody).length > 0) {
          res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, code: 'INVALID_REQUEST', error: 'Unexpected body parameters for login start' }));
          return;
        }
        try {
          const result = slotManager.startLogin();
          res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, ...result }));
        } catch (err) {
          const statusCode = err instanceof SlotError ? 409 : 500;
          res.writeHead(statusCode, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message, code: err.code || null }));
        }
        return;
      }

      if (pathname === '/api/slots/login/cancel') {
        const slotId = typeof slotBody.slotId === 'string' && slotBody.slotId.trim() !== '' ? slotBody.slotId.trim() : null;
        if (!slotId) {
          res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, code: 'INVALID_REQUEST', error: 'slotId is required' }));
          return;
        }
        const result = slotManager.cancelLogin(slotId);
        res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, ...result }));
        return;
      }

      if (pathname === '/api/slots/retry') {
        const accountId = typeof slotBody.accountId === 'string' && slotBody.accountId.trim() !== '' ? slotBody.accountId.trim() : null;
        const slotId = typeof slotBody.slotId === 'string' && slotBody.slotId.trim() !== '' ? slotBody.slotId.trim() : null;
        if (!accountId && !slotId) {
          res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, code: 'INVALID_REQUEST', error: 'accountId or slotId is required' }));
          return;
        }
        if (!slotManager.retrySlot) {
          res.writeHead(501, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Retry not supported' }));
          return;
        }
        const result = await slotManager.retrySlot({ accountId, slotId });
        res.writeHead(result.ok ? 200 : 409, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
        return;
      }

      if (pathname === '/api/slots/relogin/start') {
        const reloginAccountId = typeof slotBody.accountId === 'string' && slotBody.accountId.trim() !== '' ? slotBody.accountId.trim() : null;
        if (!reloginAccountId) {
          res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, code: 'INVALID_REQUEST', error: 'accountId is required' }));
          return;
        }
        const allowedReloginKeys = new Set(['accountId']);
        for (const k of Object.keys(slotBody)) {
          if (!allowedReloginKeys.has(k)) {
            res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, code: 'INVALID_REQUEST', error: `Unexpected parameter: ${k}` }));
            return;
          }
        }
        if (!slotManager.startRelogin) {
          res.writeHead(501, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Relogin not supported' }));
          return;
        }
        try {
          const result = slotManager.startRelogin(reloginAccountId);
          res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, ...result }));
        } catch (err) {
          const statusCode = err instanceof SlotError ? 409 : 500;
          res.writeHead(statusCode, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: err.message, code: err.code || null }));
        }
        return;
      }

      // /api/slots/remove
      const accountId = typeof slotBody.accountId === 'string' && slotBody.accountId.trim() !== '' ? slotBody.accountId.trim() : null;
      if (!accountId || slotBody.confirm !== true) {
        res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, code: 'INVALID_REQUEST', error: 'accountId and confirm: true are required' }));
        return;
      }

      const allowedKeys = new Set(['accountId', 'confirm']);
      for (const k of Object.keys(slotBody)) {
        if (!allowedKeys.has(k)) {
          res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, code: 'INVALID_REQUEST', error: `Unexpected parameter: ${k}` }));
          return;
        }
      }

      const upstreamRes = await fetchUpstreamStatus(targetUpstream, 3000);
      if (!upstreamRes.ok) {
        res.writeHead(502, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, code: 'UPSTREAM_UNAVAILABLE', error: '프록시 상태를 확인할 수 없어 슬롯을 안전하게 제거할 수 없습니다' }));
        return;
      }

      const removeResult = await slotManager.removeSlot({ accountId, confirm: true });
      res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(removeResult));
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    if (pathname === '/health') {
      const upstreamRes = await fetchUpstreamStatus(targetUpstream, 2000);
      const payload = {
        status: 'ok',
        server: 'quota-widget',
        timestamp: new Date().toISOString(),
        upstream: {
          ok: upstreamRes.ok,
          status: upstreamRes.ok ? 'connected' : 'degraded',
          error: upstreamRes.error || null
        }
      };
      res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
      return;
    }

    if (pathname === '/api/status') {
      const [upstreamRes, quotaData] = await Promise.all([fetchUpstreamStatus(targetUpstream, 3000), readQuota()]);
      let payload;
      if (!upstreamRes.ok) {
        payload = createStatusPayload({
          ok: false,
          error: upstreamRes.error,
          timestamp: new Date().toISOString(),
          currentAccount: null,
          switchThreshold: null,
          accounts: []
        });
      } else {
        payload = mergeQuotaStatus(normalizeStatus(upstreamRes.data), quotaData);
      }
      payload.antigravity = readAntigravitySnapshot();
      res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
      return;
    }

    if (pathname === '/api/activity') {
      if (req.method !== 'GET') {
        res.writeHead(405, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ state: 'unknown', tasks: [], checkedAt: new Date().toISOString() }));
        return;
      }
      res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      let activity;
      try { activity = await activityReader(); } catch { activity = unknownActivity(); }
      res.end(JSON.stringify(activity));
      return;
    }

    // Static file handler
    let decodedUrl;
    try {
      decodedUrl = decodeURIComponent(req.url);
    } catch (_) {
      res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Bad Request: Invalid URI encoding' }));
      return;
    }

    if (req.url.includes('..') || decodedUrl.includes('..')) {
      res.writeHead(403, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Forbidden: Path traversal attempt' }));
      return;
    }

    const rawReqPath = pathname === '/' ? '/index.html' : pathname;
    let decodedReqPath;
    try {
      decodedReqPath = decodeURIComponent(rawReqPath);
    } catch (_) {
      res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Bad Request: Invalid URI encoding' }));
      return;
    }

    if (decodedReqPath.includes('\0')) {
      res.writeHead(400, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Bad Request: Null byte detected' }));
      return;
    }

    const resolvedPublicDir = resolve(PUBLIC_DIR);
    const safePath = resolve(resolvedPublicDir, '.' + decodedReqPath);

    const rel = relative(resolvedPublicDir, safePath);
    const isInside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));

    if (!isInside) {
      res.writeHead(403, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Forbidden' }));
      return;
    }

    const ext = extname(safePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    if (existsSync(safePath)) {
      try {
        const content = readFileSync(safePath);
        res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': contentType });
        res.end(content);
      } catch (err) {
        res.writeHead(500, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Failed to read file' }));
      }
    } else {
      res.writeHead(404, { ...COMMON_HEADERS, 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><body><h1>404 Not Found</h1></body></html>');
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => handleRequestError(res));
  });

  function handleRequestError(res) {
    try { if (!res.headersSent) res.writeHead(500, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }); if (!res.writableEnded) res.end(JSON.stringify({ ok: false, error: 'Internal Server Error' })); } catch (_writeErr) {}
  }
  const serverPromise = new Promise((resolve, reject) => {
    server.listen(port, boundHost, () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      const url = `http://${boundHost}:${actualPort}`;
      const controller = {
        server,
        port: actualPort,
        host: boundHost,
        url,
        stop: async () => {
          if (slotManager?.close) {
            try { await slotManager.close(); } catch (_) {}
          }
          return new Promise((resStop) => server.close(resStop));
        }
      };
      resolve(controller);
    });
    server.on('error', reject);
  });

  // Attach properties to returned promise for flexible access
  serverPromise.server = server;
  serverPromise.stop = async () => {
    if (slotManager?.close) {
      try { await slotManager.close(); } catch (_) {}
    }
    return new Promise((resStop) => server.close(resStop));
  };
  return serverPromise;
}

// CLI launcher
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  let port = 3470;
  let host = '127.0.0.1';
  let upstream = DEFAULT_UPSTREAM;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      port = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i].startsWith('--port=')) {
      port = parseInt(args[i].split('=')[1], 10);
    } else if (args[i] === '--host' && args[i + 1]) {
      host = args[i + 1];
      i++;
    } else if (args[i].startsWith('--host=')) {
      host = args[i].split('=')[1];
    } else if (args[i] === '--upstream' && args[i + 1]) {
      upstream = args[i + 1];
      i++;
    } else if (args[i].startsWith('--upstream=')) {
      upstream = args[i].split('=')[1];
    }
  }

  try {
    const validatedUpstream = validateUpstreamUrl(upstream);
    startServer({ host, port, upstream: validatedUpstream })
      .then(({ url }) => {
        console.log(`[quota-widget] Quota widget server running at ${url}`);
      })
      .catch((err) => {
        console.error(`[quota-widget] Failed to start server:`, err);
        process.exit(1);
      });
  } catch (err) {
    console.error(`[quota-widget] Invalid configuration: ${err.message}`);
    process.exit(1);
  }
}
