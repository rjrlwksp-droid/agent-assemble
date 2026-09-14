// bridge/tools/resolve-models.mjs — Resolve model aliases from routing.json using agy models
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = process.env.USERPROFILE || process.env.HOME || homedir();
const AGY_BIN_DIR = process.env.AA_AGY_DIR
  || join(HOME, 'AppData', 'Local', 'agy', 'bin');
export const AGY_BIN = process.env.AA_AGY_BIN
  || join(AGY_BIN_DIR, process.platform === 'win32' ? 'agy.exe' : 'agy');

export const DEFAULT_CACHE_PATH = join(
  process.env.TEMP || tmpdir(),
  'aa-harness',
  'models-cache.json'
);

export const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_TIMEOUT_MS = 20_000; // 20 seconds

/**
 * Parses raw models output (or array) into an array of { slug, displayName } objects.
 * Handles tab-delimited output from `agy models` as well as raw slugs or pre-parsed objects.
 */
export function parseModels(input) {
  if (!input) return [];

  if (Array.isArray(input)) {
    const list = [];
    for (const item of input) {
      if (!item) continue;
      if (typeof item === 'object' && item.slug) {
        list.push({
          slug: String(item.slug).trim(),
          displayName: String(item.displayName || item.slug).trim(),
        });
      } else if (typeof item === 'string') {
        const trimmed = item.trim();
        if (!trimmed || trimmed.startsWith('Fetching ')) continue;
        if (trimmed.includes('\t')) {
          const [slug, ...rest] = trimmed.split('\t');
          const disp = rest.join('\t').trim();
          list.push({ slug: slug.trim(), displayName: disp || slug.trim() });
        } else {
          list.push({ slug: trimmed, displayName: trimmed });
        }
      }
    }
    return list;
  }

  if (typeof input === 'string') {
    const list = [];
    const lines = input.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('Fetching ')) continue;
      if (trimmed.includes('\t')) {
        const [slug, ...rest] = trimmed.split('\t');
        const disp = rest.join('\t').trim();
        list.push({ slug: slug.trim(), displayName: disp || slug.trim() });
      } else if (!trimmed.includes(' ') || trimmed.includes('-')) {
        list.push({ slug: trimmed, displayName: trimmed });
      }
    }
    return list;
  }

  return [];
}

/**
 * Extracts numeric version segments from a model slug / display name.
 * e.g., 'gemini-3.7-flash-high' -> [3, 7]
 *       'gemini-3.10-flash-high' -> [3, 10]
 *       'claude-sonnet-4-6' -> [4, 6]
 */
export function extractVersion(slug = '', displayName = '') {
  const s = String(slug);
  const d = String(displayName);

  // 1. Dot-separated version in slug (e.g. 3.7, 3.10, 3.7.1)
  const dotMatch = s.match(/\b\d+(?:\.\d+)+\b/);
  if (dotMatch) {
    return dotMatch[0].split('.').map(Number);
  }

  // 2. Dash-separated numbers in slug (e.g. claude-sonnet-4-6 -> [4, 6])
  const tokens = s.split('-');
  const numericSegments = [];
  for (const token of tokens) {
    if (/^\d+(\.\d+)*$/.test(token)) {
      numericSegments.push(...token.split('.').map(Number));
    } else if (numericSegments.length > 0) {
      break;
    }
  }
  if (numericSegments.length > 0) {
    return numericSegments;
  }

  // 3. Dot-separated or standalone numbers in displayName (e.g. "Claude Sonnet 4.6 (Thinking)" -> [4, 6])
  if (d) {
    const dDotMatch = d.match(/\b\d+(?:\.\d+)+\b/);
    if (dDotMatch) {
      return dDotMatch[0].split('.').map(Number);
    }
    const dDigitMatch = d.match(/\b\d+\b/);
    if (dDigitMatch) {
      return [Number(dDigitMatch[0])];
    }
  }

  // 4. Any numbers in slug
  const anyDigits = s.match(/\d+/g);
  if (anyDigits) {
    return anyDigits.map(Number);
  }

  return [0];
}

/**
 * Compares two numeric version segment arrays (e.g. [3, 10] vs [3, 7]).
 * Returns 1 if v1 > v2, -1 if v1 < v2, 0 if equal.
 */
export function compareVersions(v1 = [], v2 = []) {
  const len = Math.max(v1.length, v2.length);
  for (let i = 0; i < len; i++) {
    const n1 = v1[i] ?? 0;
    const n2 = v2[i] ?? 0;
    if (n1 > n2) return 1;
    if (n1 < n2) return -1;
  }
  return 0;
}

/**
 * Checks if a candidate model matches the alias specification (family, variant, level, vendor).
 */
export function modelMatchesAlias(model, spec) {
  if (!model || !spec) return false;

  const slug = (model.slug || '').toLowerCase();
  const displayName = (model.displayName || '').toLowerCase();
  const fullText = `${slug} ${displayName}`;

  if (spec.vendor && spec.vendor.toLowerCase() !== 'antigravity') {
    // Current resolver specializes in antigravity models
    return false;
  }

  const matchesTerm = (term) => {
    if (!term) return true;
    const t = String(term).toLowerCase();
    if (slug.split(/[-_.]/).includes(t)) return true;
    if (displayName.split(/[\s()_/,.-]+/).includes(t)) return true;
    const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(fullText);
  };

  if (spec.family && !matchesTerm(spec.family)) return false;
  if (spec.variant && !matchesTerm(spec.variant)) return false;
  if (spec.level && !matchesTerm(spec.level)) return false;

  return true;
}

function strictVersion(text) {
  const value = String(text || '');
  const dotted = value.match(/\b\d+(?:\.\d+)+\b/);
  if (dotted) return dotted[0].split('.').map(Number);
  const dashed = value.match(/(?:^|-)(\d+(?:-\d+)+)(?:-|$)/);
  if (dashed) return dashed[1].split('-').map(Number);
  const integer = value.match(/\b\d+\b/);
  if (integer) return [Number(integer[0])];
  return null;
}

function fieldMatchesAlias(text, spec, keys = ['family', 'variant', 'level']) {
  const tokens = String(text || '').toLowerCase().split(/[\s()_/,.-]+/).filter(Boolean);
  return keys.every(key => !spec[key]
    || tokens.includes(String(spec[key]).toLowerCase()));
}

function catalogLevelMatches(model, expectedLevel) {
  if (!expectedLevel) return true;
  const levelTokens = new Set(['low', 'medium', 'high', 'thinking']);
  const explicitLevels = `${model?.slug || ''} ${model?.displayName || ''}`
    .toLowerCase().split(/[\s()_/,.-]+/).filter(token => levelTokens.has(token));
  const expected = String(expectedLevel).toLowerCase();
  return explicitLevels.includes(expected) && explicitLevels.every(level => level === expected);
}

function strictCatalogMatch(model, spec) {
  if (spec.vendor && String(spec.vendor).toLowerCase() !== 'antigravity') return false;
  const slugVersion = strictVersion(model?.slug);
  const displayVersion = strictVersion(model?.displayName);
  return fieldMatchesAlias(model?.slug, spec, ['family', 'variant'])
    && fieldMatchesAlias(model?.displayName, spec, ['family', 'variant'])
    && catalogLevelMatches(model, spec.level)
    && slugVersion !== null
    && displayVersion !== null
    && slugVersion.some(n => n > 0)
    && displayVersion.some(n => n > 0)
    && compareVersions(slugVersion, displayVersion) === 0;
}

// Coalesces concurrent `agy models` fetches for the same binary/timeout so a
// fan-out of parallel alias resolutions (e.g. aa_delegate_many) issues one
// subprocess instead of one per caller.
const inFlightFetches = new Map();
function fetchLiveModelsCoalesced(agyBin, timeoutMs) {
  const key = `${agyBin}::${timeoutMs}`;
  if (inFlightFetches.has(key)) return inFlightFetches.get(key);
  const pending = fetchLiveModels(agyBin, timeoutMs).finally(() => { inFlightFetches.delete(key); });
  inFlightFetches.set(key, pending);
  return pending;
}

/**
 * Fetches live models output from `agy models`.
 */
function fetchLiveModels(agyBin, timeoutMs) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    if (isAbsolute(agyBin) && !existsSync(agyBin)) {
      return reject(new Error(`agy binary not found at ${agyBin}`));
    }

    let child;
    try {
      child = spawn(agyBin, ['models'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: process.env,
      });
    } catch (err) {
      return reject(err);
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        } else {
          child.kill('SIGKILL');
        }
      } catch { /* best effort */ }
      reject(new Error(`agy models timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });

    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`agy models exited with code ${code}: ${stderr || stdout}`));
      } else {
        resolve(stdout);
      }
    });
  });
}

function readCache(cachePath) {
  try {
    if (existsSync(cachePath)) {
      const content = readFileSync(cachePath, 'utf8');
      const data = JSON.parse(content);
      if (data && Array.isArray(data.models) && data.fetched_at) {
        return data;
      }
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

function writeCache(cachePath, data) {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(data, null, 2), 'utf8');
  } catch {
    // Best-effort cache save
  }
}

/**
 * Resolves @-prefixed model aliases from routing configuration to latest actual model display names.
 *
 * @param {object|string} routing - routing configuration object or path
 * @param {object|Array} [optionsOrModels={}] - options object or injected models array
 * @param {boolean} [optionsOrModels.allowStaleCache=true] - when false, a failed live fetch
 *   does NOT fall back to a stale cache entry (any age) — it fails explicitly instead. This
 *   keeps the default 6h bridge semantics (allowStaleCache defaults true) while letting
 *   bounded-freshness callers (e.g. @-alias resolution before a dispatch) opt into a hard
 *   failure rather than silently running with a stale model list.
 * @returns {Promise<{ resolved: Record<string, string>|null, stale: boolean, fetched_at: string|null, source: "live"|"cache"|"injected"|null, unresolved: string[], reason?: string }>}
 */
export async function resolveModels(routing, optionsOrModels = {}) {
  try {
    let options = {};
    if (Array.isArray(optionsOrModels)) {
      options = { models: optionsOrModels };
    } else if (typeof optionsOrModels === 'object' && optionsOrModels !== null) {
      options = { ...optionsOrModels };
    }

    const agyBin = options.agyBin || AGY_BIN;
    const cachePath = options.cachePath || DEFAULT_CACHE_PATH;
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const refresh = Boolean(options.refresh);
    const allowStaleCache = options.allowStaleCache !== false;

    let routingObj = routing;
    if (typeof routing === 'string') {
      try {
        routingObj = JSON.parse(routing);
      } catch {
        if (existsSync(routing)) {
          routingObj = JSON.parse(readFileSync(routing, 'utf8'));
        } else {
          routingObj = {};
        }
      }
    }

    const aliases = (routingObj && typeof routingObj === 'object' && routingObj.aliases) || {};
    const aliasKeys = Object.keys(aliases).filter(k => !k.startsWith('$'));

    let modelsList = [];
    let source = 'live';
    let stale = false;
    let fetchedAt = null;
    let errorReason = null;

    if (options.models) {
      modelsList = parseModels(options.models);
      source = 'injected';
      stale = false;
      fetchedAt = new Date().toISOString();
    } else {
      const cached = readCache(cachePath);
      const now = Date.now();
      const cacheAge = cached ? (now - new Date(cached.fetched_at).getTime()) : Infinity;
      const isCacheFresh = cached && cacheAge >= 0 && cacheAge < ttlMs;

      if (!refresh && isCacheFresh) {
        modelsList = cached.models;
        source = 'cache';
        stale = false;
        fetchedAt = cached.fetched_at;
      } else {
        try {
          const stdout = await fetchLiveModelsCoalesced(agyBin, timeoutMs);
          const parsed = parseModels(stdout);
          if (parsed.length === 0) {
            throw new Error('agy models returned empty list');
          }
          modelsList = parsed;
          source = 'live';
          stale = false;
          fetchedAt = new Date().toISOString();
          writeCache(cachePath, { fetched_at: fetchedAt, models: modelsList });
        } catch (err) {
          errorReason = err.message;
          if (allowStaleCache && cached && Array.isArray(cached.models) && cached.models.length > 0) {
            modelsList = cached.models;
            source = 'cache';
            stale = true;
            fetchedAt = cached.fetched_at;
          } else {
            return {
              resolved: null,
              stale: false,
              fetched_at: null,
              source: null,
              unresolved: aliasKeys,
              reason: allowStaleCache
                ? `agy execution failed and no cache available: ${errorReason}`
                : `agy execution failed and stale-cache fallback is disabled (bounded freshness): ${errorReason}`,
            };
          }
        }
      }
    }

    const resolved = {};
    const unresolved = [];

    for (const key of aliasKeys) {
      const spec = aliases[key];
      if (!spec || typeof spec !== 'object') {
        unresolved.push(key);
        continue;
      }

      let matched;
      if (options.strictCatalog) {
        const related = modelsList.filter(m => fieldMatchesAlias(m?.slug, spec) || fieldMatchesAlias(m?.displayName, spec));
        if (related.some(m => !strictCatalogMatch(m, spec))) {
          unresolved.push(key);
          continue;
        }
        matched = [...new Map(related.map(m => [`${m.slug}\0${m.displayName}`, m])).values()];
      } else {
        matched = modelsList.filter(m => modelMatchesAlias(m, spec));
      }
      if (matched.length === 0) {
        unresolved.push(key);
        continue;
      }

      matched.sort((a, b) => {
        const vA = extractVersion(a.slug, a.displayName);
        const vB = extractVersion(b.slug, b.displayName);
        return compareVersions(vB, vA);
      });

      const best = matched[0];
      const second = matched[1];
      if (second) {
        const bestVersion = extractVersion(best.slug, best.displayName);
        const secondVersion = extractVersion(second.slug, second.displayName);
        const isDistinctEntry = best.slug !== second.slug || best.displayName !== second.displayName;
        if (isDistinctEntry && compareVersions(bestVersion, secondVersion) === 0) {
          // Two distinct catalog entries tie for the highest version at this
          // family/variant/level — never guess which one the caller meant.
          unresolved.push(key);
          continue;
        }
      }
      resolved[key] = best.displayName || best.slug;
    }

    const result = {
      resolved,
      stale,
      fetched_at: fetchedAt,
      source,
      unresolved,
    };

    if (errorReason && stale) {
      result.reason = `agy execution failed (${errorReason}), used stale cache`;
    }

    return result;
  } catch (fatalErr) {
    return {
      resolved: null,
      stale: false,
      fetched_at: null,
      source: null,
      unresolved: [],
      reason: `fatal error during resolution: ${fatalErr.message}`,
    };
  }
}

// ─── CLI Entrypoint ─────────────────────────────────────────────────────────
async function runCli() {
  const args = process.argv.slice(2);
  const refresh = args.includes('--refresh');

  const possibleRoutingPaths = [
    resolve(dirname(fileURLToPath(import.meta.url)), '..', 'routing.json'),
    resolve(process.cwd(), 'bridge', 'routing.json'),
    resolve(HOME, 'AA', 'bridge', 'routing.json'),
  ];

  let routingPath = possibleRoutingPaths.find(p => existsSync(p));
  let routing = {};

  if (routingPath) {
    try {
      routing = JSON.parse(readFileSync(routingPath, 'utf8'));
    } catch (err) {
      console.error(`[resolve-models] warning: failed to parse ${routingPath}: ${err.message}`);
    }
  } else {
    console.error('[resolve-models] warning: bridge/routing.json not found, resolving with empty aliases');
  }

  const result = await resolveModels(routing, { refresh });
  console.log(JSON.stringify(result, null, 2));
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isDirectRun) {
  runCli();
}
