import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, extname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createResetHandlers } from './reset-credits.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PUBLIC_DIR = join(__dirname, 'public');
const MAX_UPSTREAM_BODY_SIZE = 64 * 1024; // 64 KiB
const MAX_RESET_BODY_SIZE = 4 * 1024; // 4 KiB, generous for {accountId, confirmationId}
const RESET_HEADER = 'x-quota-reset';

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
  const lower = trimmed.toLowerCase();
  if (lower === 'codex-1' || lower === 'codex 1') return 'Codex 1';
  if (lower === 'codex-2' || lower === 'codex 2') return 'Codex 2';
  if (lower === 'codex-3' || lower === 'codex 3') return 'Codex 3';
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
      status,
      enabled,
      priority,
      quotaAvailable,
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
 * Starts the quota widget standalone HTTP server.
 */
export function startServer({
  host = '127.0.0.1',
  port = 3470,
  upstream = DEFAULT_UPSTREAM,
  resetHandlers = createResetHandlers()
} = {}) {
  const boundHost = host || '127.0.0.1';
  if (boundHost !== '127.0.0.1') {
    throw new Error('Server host must be loopback 127.0.0.1');
  }

  const targetUpstream = validateUpstreamUrl(upstream || DEFAULT_UPSTREAM);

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
      const upstreamRes = await fetchUpstreamStatus(targetUpstream, 3000);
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
        payload = normalizeStatus(upstreamRes.data);
      }
      res.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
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
        stop: () => new Promise((resStop) => server.close(resStop))
      };
      resolve(controller);
    });
    server.on('error', reject);
  });

  // Attach properties to returned promise for flexible access
  serverPromise.server = server;
  serverPromise.stop = () => new Promise((resStop) => server.close(resStop));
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
