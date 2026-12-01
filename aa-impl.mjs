#!/usr/bin/env node
// aa-impl.mjs — Agent Assemble implementation v0.4
// Protocol: newline-delimited JSON-RPC 2.0 over stdio. Zero external deps in core.
// Adapters (agy.mjs, codex.mjs, claude.mjs) may use node-pty (soft, dynamic import).
//
// Assumptions: adapters/codex-appserver.mjs interface:
//   startDaemon(opts) -> stopFn
//   startThread({cwd, model, effort}) -> {threadId}
//   startTurn(threadId, promptText, opts?) -> {turnId}
//   waitTurn(threadId, turnId, timeoutMs) -> {status, completed, items, timedOut}
//   steerTurn(threadId, turnId, messageText) -> {ok, reason?}
//   interruptTurn(threadId, turnId) -> {ok}
//   listThreads() -> [{threadId, ...}]
//   closeThread(threadId) -> {ok}

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

import {
  AGY_BIN,
  stripAnsi,
  runProc,
} from './adapters/agy.mjs';

import { reserveRelay, RELAY_TOOL } from './pm-relay/control.mjs';
import { capEffort, capTier, isLunaModel } from './adapters/effort-policy.mjs';
import { classifyRisk } from './bridge/policy/risk.mjs?v=risk-20261201';
import { runDeterministicDiffCheck } from './bridge/hooks/lib/deterministic-diff-check.mjs';
import { readJsonFile, writeJsonFileAtomic } from './core/state-store.mjs';
import { buildResumeBundle, recordReviewHandoff, recordTaskHandoff, saveHandoffJournal } from './core/handoff-journal.mjs';
import { composeExecutionHints, findDuplicateAccounts, findFocusPathOverlaps } from './core/batch-preflight.mjs';
import { createTeamcodexQuotaProvider } from './pm-relay/quota-adapter.mjs?p1=20260922';
import { planWorkers, contractPrompt } from './core/operating-model.mjs?p1=20260922';
import { migrateLegacyHealth, applicableHealth, recordHealth, modelFamily, sharedSuccessAt } from './core/account-health.mjs?v=p0-tos-20261201';
import { buildCandidateSchedule, nextRetryAt, resolvePmPrimaryAccount } from './core/candidate-scheduler.mjs?v=failover-20261201';
import { createReviewClone, reviewSnapshotsMatch, snapshotReviewTree } from './core/review-isolation.mjs?v=iso-20261201';
import { canFailoverAttempt, consumerFallbackBlock, isConsumerOAuthFailure, isConsumerRotationBlocked as isConsumerRotationBlockedPolicy, resolveAccountLockKey } from './core/failover-policy.mjs?v=policy-20261201';
import { DEFAULT_STATE_DIR as PM_STATE_DIR, resolveSession as resolvePmSession } from './pm-relay/state.mjs';

export { createReviewClone, reviewSnapshotsMatch, snapshotReviewTree };

const HOME = process.env.USERPROFILE || process.env.HOME || homedir();
const HERE = dirname(fileURLToPath(import.meta.url));
const SHIM_PATH = join(HERE, 'aa-mcp.mjs');

export const STATE_PATH = process.env.AA_STATE || join(HERE, '.aa-state.json');
const STATE_LOCK_PATH = `${STATE_PATH}.lock`;
const CODER_CHARTER_PATH = join(HERE, 'bridge', 'charter', 'coder-charter.md');

// Default inference timeouts — 0 means unlimited (disabled).
const MAX_WALL_MS = Number(process.env.AA_MAX_WALL_MS ?? 0);
const IDLE_MS     = Number(process.env.AA_IDLE_MS     ?? 0);
const HEARTBEAT_MS = 10_000;
const COLLECT_TIMEOUT_MAX_MS = 120_000;
const QUOTA_COOLDOWN_DEFAULT_MS = 5 * 60_000;
const QUOTA_COOLDOWN_MAX_MS = 7 * 24 * 60 * 60_000;
// No TTL is specified by docs/2026-09-21-quota-continuation-diagnosis.md P0-3
// (it only requires *a* TTL exists). Default: 6x QUOTA_COOLDOWN_DEFAULT_MS,
// treating an auth failure as more conservative to re-probe than quota.
const DEAD_TTL_MS = Math.max(1_000, Math.min(QUOTA_COOLDOWN_MAX_MS, Number.isFinite(Number(process.env.AA_DEAD_TTL_MS)) && Number(process.env.AA_DEAD_TTL_MS) > 0 ? Number(process.env.AA_DEAD_TTL_MS) : 30 * 60_000));
export const AUTO_COMMIT_MAX_FILES = Number(process.env.AA_AUTOCOMMIT_MAX_FILES || 100);
export const AUTO_COMMIT_MAX_BYTES = Number(process.env.AA_AUTOCOMMIT_MAX_BYTES || 10 * 1024 * 1024);

function log(...a) { process.stderr.write(`[aa-mcp] ${a.join(' ')}\n`); }

// ─── Cache-busting Adapter Loader ────────────────────────────────────────────
async function importAdapter(relativePath) {
  const fullPath = join(HERE, relativePath);
  let mtime = 0;
  try { mtime = statSync(fullPath).mtimeMs; } catch {}
  return import(`${relativePath}?v=${mtime}`);
}

export async function resolveCodexDir() {
  const { resolveCodexDir: fn } = await importAdapter('./adapters/codex.mjs');
  return fn();
}

async function dispatchCodex(...args) {
  const { dispatchCodex: fn } = await importAdapter('./adapters/codex.mjs');
  return fn(...args);
}

async function dispatchAgy(...args) {
  const { dispatchAgy: fn } = await importAdapter('./adapters/agy.mjs');
  return fn(...args);
}

async function dispatchGeminiApi(...args) {
  const { dispatchGeminiApi: fn } = await importAdapter('./adapters/gemini-api.mjs');
  return fn(...args);
}

async function dispatchClaude(...args) {
  const { dispatchClaude: fn } = await importAdapter('./adapters/claude.mjs');
  return fn(...args);
}

// ─── Codex dir (for banner log) ──────────────────────────────────────────────
const CODEX_DIR = await resolveCodexDir();

// ─── JSONC Parser ────────────────────────────────────────────────────────────
function parseJsonc(text) {
  let result = '', inString = false, inLineComment = false, inBlockComment = false, escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], nx = text[i + 1] || '';
    if (inLineComment) { if (ch === '\n') { inLineComment = false; result += ch; } continue; }
    if (inBlockComment) { if (ch === '*' && nx === '/') { inBlockComment = false; i++; } continue; }
    if (inString) {
      result += ch;
      if (ch === '\\') { escape = !escape; }
      else if (ch === '"' && !escape) { inString = false; escape = false; }
      else { escape = false; }
      continue;
    }
    if (ch === '"') { inString = true; result += ch; continue; }
    if (ch === '/' && nx === '/') { inLineComment = true; i++; continue; }
    if (ch === '/' && nx === '*') { inBlockComment = true; i++; continue; }
    result += ch;
  }
  return JSON.parse(result);
}

// ─── Config v2: chain normalization & validation ─────────────────────────────
// v1 format (vendor/model/effort on node directly) is normalized to chain:[{...}].
// version:1 configs continue to work unchanged.
let CONFIG = null;
let CONFIG_ERROR = null;

// ─── Vendor normalization ─────────────────────────────────────────────────────
// 'chatgpt' (any case) is an alias for 'codex'.
const SUPPORTED_VENDORS = new Set(['claude', 'codex', 'chatgpt', 'antigravity', 'gemini-api']);

function normalizeVendor(v) {
  if (!v) return v;
  const lv = String(v).toLowerCase();
  if (lv === 'chatgpt') return 'codex';
  return lv;
}

function isAgentDisabled(def) {
  return Boolean(def?.enabled === false || def?.disabled === true);
}

function isEntryDisabled(entry) {
  return Boolean(entry?.enabled === false || entry?.disabled === true || entry?.model === null);
}

function normalizeAgentNode(def) {
  // Normalize vendors in chain entries
  if (Array.isArray(def.chain) && def.chain.length > 0) {
    return {
      ...def,
      chain: def.chain.map(e => {
        const normalized = { ...e, vendor: normalizeVendor(e.vendor) };
        return normalized.vendor ? capTier(normalized) : normalized;
      }),
    };
  }
  // v1 inline: promote to single-element chain
  if (def.vendor) {
    const entry = { vendor: normalizeVendor(def.vendor) };
    if (def.model !== undefined) entry.model = def.model;
    if (def.effort) entry.effort = def.effort;
    return { ...def, chain: [entry.vendor ? capTier(entry) : entry] };
  }
  return def;
}

export const EFFORT_RANKS = {
  low: 1,
  medium: 2,
  med: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

function checkEffortAgainstBounds(entry, effort) {
  entry = capTier(entry || {});
  effort = capEffort(effort, 'medium', entry);
  if (!effort) return null;
  const normalized = String(effort).toLowerCase();
  if (normalized === 'ultra') return "effort 'ultra' is forbidden";
  if (!Object.hasOwn(EFFORT_RANKS, normalized)) {
    return `Unsupported effort '${effort}'`;
  }
  for (const bound of ['min_effort', 'max_effort']) {
    if (entry?.[bound] === undefined) continue;
    const boundRank = EFFORT_RANKS[String(entry[bound]).toLowerCase()];
    const reqRank = EFFORT_RANKS[normalized];
    if (bound === 'min_effort' ? reqRank < boundRank : reqRank > boundRank) {
      return `Requested effort '${effort}' is ${bound === 'min_effort' ? 'below' : 'above'} ${bound} '${entry[bound]}'`;
    }
  }
  return null;
}
export function isSunset(entry, now = new Date()) {
  if (!entry?.sunset_after) return false;
  const sunsetTime = Date.parse(entry.sunset_after);
  if (isNaN(sunsetTime)) return false;
  const currentTime = typeof now === 'number'
    ? now
    : (now instanceof Date ? now.getTime() : Date.parse(now));
  return currentTime >= sunsetTime;
}

function validateChainEntry(agentId, entry, tierIndex, agentDef = null) {
  const templateDisabled = isAgentDisabled(agentDef) || isEntryDisabled(entry);
  const isOrchestratorNode = agentDef?.role === 'orchestrator' || agentDef?.role === 'pm';
  const vendor = normalizeVendor(entry?.vendor);
  if ((templateDisabled || isOrchestratorNode) && !vendor) {
    return;
  }
  if (!SUPPORTED_VENDORS.has(vendor)) {
    throw new Error(`Agent '${agentId}' tier ${tierIndex} has unsupported vendor '${entry?.vendor}'`);
  }
  if (entry.api_key_env !== undefined && (typeof entry.api_key_env !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(entry.api_key_env))) {
    throw new Error(`Agent '${agentId}' tier ${tierIndex} api_key_env must be an environment variable name`);
  }
  if (entry.api_base_url !== undefined) {
    let url;
    try { if (typeof entry.api_base_url === 'string') url = new URL(entry.api_base_url); } catch {}
    if (!url || url.username || url.password || (url.protocol !== 'https:'
      && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
      throw new Error(`Agent '${agentId}' tier ${tierIndex} api_base_url must use HTTPS or loopback HTTP without credentials`);
    }
  }
  if ((templateDisabled || isOrchestratorNode) && (entry?.model === null || entry?.model === undefined)) {
    if (entry.effort === undefined && entry.min_effort === undefined && entry.max_effort === undefined) {
      return;
    }
  }
  const hasAccountId = entry.account_id !== undefined;
  const hasCodexHome = entry.codex_home !== undefined;
  const hasAccountPool = entry.account_pool !== undefined;

  if (hasAccountPool) {
    if (entry.account_pool !== 'teamcodex') {
      throw new Error(`Agent '${agentId}' tier ${tierIndex} account_pool must be 'teamcodex'`);
    }
    if (vendor !== 'codex') {
      throw new Error(`Agent '${agentId}' tier ${tierIndex} account_pool is only valid for vendor 'codex'`);
    }
    if (typeof entry.account_id !== 'string' || !entry.account_id.trim()) {
      throw new Error(`Agent '${agentId}' tier ${tierIndex} account_pool 'teamcodex' requires account_id`);
    }
  }

  if (hasAccountId && (typeof entry.account_id !== 'string' || !entry.account_id.trim())) {
    throw new Error(`Agent '${agentId}' tier ${tierIndex} account_id must be a non-empty string`);
  }
  if (hasCodexHome && (typeof entry.codex_home !== 'string' || !isAbsolute(entry.codex_home))) {
    throw new Error(`Agent '${agentId}' tier ${tierIndex} codex_home must be an absolute path`);
  }
  if (!hasAccountPool && vendor === 'codex' && (hasAccountId !== hasCodexHome)) {
    throw new Error(`Agent '${agentId}' tier ${tierIndex} must set account_id and codex_home together`);
  }
  if (hasCodexHome && vendor !== 'codex') {
    throw new Error(`Agent '${agentId}' tier ${tierIndex} codex_home is only valid for vendor 'codex'`);
  }
  if (hasAccountId && !['codex', 'antigravity', 'gemini-api'].includes(vendor)) {
    throw new Error(`Agent '${agentId}' tier ${tierIndex} account_id is only valid for vendor 'codex', 'antigravity', or 'gemini-api'`);
  }
  if (entry.transport !== undefined) {
    const t = String(entry.transport).toLowerCase();
    if (t !== 'local' && t !== 'wsl') {
      throw new Error(`Agent '${agentId}' tier ${tierIndex} transport must be 'local' or 'wsl'`);
    }
    if (t === 'wsl' && vendor !== 'antigravity') {
      throw new Error(`Agent '${agentId}' tier ${tierIndex} transport 'wsl' is only supported for vendor 'antigravity'`);
    }
  }
  if (entry.wsl_distro !== undefined && (typeof entry.wsl_distro !== 'string' || !entry.wsl_distro.trim())) {
    throw new Error(`Agent '${agentId}' tier ${tierIndex} wsl_distro must be a non-empty string`);
  }
  if (entry.wsl_agy_bin !== undefined && (typeof entry.wsl_agy_bin !== 'string' || !entry.wsl_agy_bin.startsWith('/'))) {
    throw new Error(`Agent '${agentId}' tier ${tierIndex} wsl_agy_bin must be a POSIX absolute path`);
  }

  if (entry.effort && String(entry.effort).toLowerCase() === 'ultra') {
    throw new Error(`Agent '${agentId}' tier ${tierIndex} effort 'ultra' is forbidden`);
  }
  for (const bound of ['min_effort', 'max_effort']) {
    if (entry[bound] === undefined) continue;
    if (String(entry[bound]).toLowerCase() === 'ultra') {
      throw new Error(`Agent '${agentId}' tier ${tierIndex} ${bound} 'ultra' is forbidden`);
    }
    if (typeof entry[bound] !== 'string' || !Object.hasOwn(EFFORT_RANKS, entry[bound].toLowerCase())) {
      throw new Error(`Agent '${agentId}' tier ${tierIndex} has unsupported ${bound} '${entry[bound]}'`);
    }
    if (entry.effort !== undefined) {
      const effortRank = EFFORT_RANKS[String(entry.effort).toLowerCase()];
      const boundRank = EFFORT_RANKS[entry[bound].toLowerCase()];
      if (!Object.hasOwn(EFFORT_RANKS, String(entry.effort).toLowerCase())) {
        throw new Error(`Agent '${agentId}' tier ${tierIndex} has unsupported effort '${entry.effort}'`);
      }
      if (bound === 'min_effort' ? effortRank < boundRank : effortRank > boundRank) {
        throw new Error(`Agent '${agentId}' tier ${tierIndex} effort '${entry.effort}' is ${bound === 'min_effort' ? 'below' : 'above'} ${bound} '${entry[bound]}'`);
      }
    }
  }
  if (entry.min_effort !== undefined && entry.max_effort !== undefined
      && EFFORT_RANKS[entry.min_effort.toLowerCase()] > EFFORT_RANKS[entry.max_effort.toLowerCase()]) {
    throw new Error(`Agent '${agentId}' tier ${tierIndex} min_effort '${entry.min_effort}' exceeds max_effort '${entry.max_effort}'`);
  }
  if (entry.sunset_after !== undefined) {
    if (typeof entry.sunset_after !== 'string' || isNaN(Date.parse(entry.sunset_after))) {
      throw new Error(`Agent '${agentId}' tier ${tierIndex} sunset_after must be a valid ISO date string`);
    }
  }
}

function loadConfig() {
  const paths = [
    process.env.AA_CONFIG,
    join(HERE, 'aa.config.jsonc'),
    join(HERE, 'config', 'aa.config.example.jsonc'),
  ].filter(Boolean);

  let configText = null;
  for (const p of paths) {
    if (existsSync(p)) { configText = readFileSync(p, 'utf8'); log(`Loaded config from ${p}`); break; }
  }
  if (!configText) { CONFIG_ERROR = 'No config found.'; return; }

  try {
    const raw = parseJsonc(configText);
    // Normalize all agent nodes (v1 → v2 chain)
    if (raw.agents && typeof raw.agents === 'object') {
      for (const id of Object.keys(raw.agents)) {
        raw.agents[id] = normalizeAgentNode(raw.agents[id]);
      }
    }
    CONFIG = raw;
    validateConfig(CONFIG);
  } catch (e) {
    CONFIG_ERROR = `Config error: ${e.message}`;
    log(CONFIG_ERROR);
  }
}

function validateConfig(cfg) {
  if (!cfg.agents || typeof cfg.agents !== 'object') throw new Error("Missing 'agents' object");
  if (!cfg.entry || !cfg.agents[cfg.entry]) throw new Error(`Entry agent '${cfg.entry}' not defined`);
  const entryRole = cfg.agents[cfg.entry].role;
  if (entryRole !== 'orchestrator' && entryRole !== 'both') {
    throw new Error(`Entry agent '${cfg.entry}' must have role 'orchestrator' or 'both'`);
  }

  if (cfg.teamcodex !== undefined) {
    if (typeof cfg.teamcodex !== 'object' || cfg.teamcodex === null) {
      throw new Error("'teamcodex' config must be an object");
    }
    if (cfg.teamcodex.enabled !== false) {
      if (!cfg.teamcodex.module_path || typeof cfg.teamcodex.module_path !== 'string' || !isAbsolute(cfg.teamcodex.module_path)) {
        throw new Error("'teamcodex.module_path' must be an absolute path");
      }
      if (!existsSync(cfg.teamcodex.module_path)) {
        throw new Error(`'teamcodex.module_path' file does not exist: '${cfg.teamcodex.module_path}'`);
      }
      if (!cfg.teamcodex.base_url || typeof cfg.teamcodex.base_url !== 'string') {
        throw new Error("'teamcodex.base_url' must be a valid URL string");
      }
      let url;
      try {
        url = new URL(cfg.teamcodex.base_url);
      } catch {
        throw new Error("'teamcodex.base_url' is an invalid URL");
      }
      if (url.protocol !== 'http:') {
        throw new Error("'teamcodex.base_url' must use http protocol");
      }
      if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
        throw new Error("'teamcodex.base_url' host must be loopback (127.0.0.1 or localhost)");
      }
      if (url.username || url.password) {
        throw new Error("'teamcodex.base_url' must not contain user info");
      }
      if (url.pathname && url.pathname !== '/') {
        throw new Error("'teamcodex.base_url' must not contain URL path");
      }
      if (url.search) {
        throw new Error("'teamcodex.base_url' must not contain query parameters");
      }
      if (url.hash) {
        throw new Error("'teamcodex.base_url' must not contain hash fragment");
      }
      const hasExplicitPort = /:\d+$/.test(cfg.teamcodex.base_url.replace(/\/$/, ''));
      if (!hasExplicitPort || !url.port) {
        throw new Error("'teamcodex.base_url' must specify an explicit port");
      }
      const port = Number(url.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("'teamcodex.base_url' must specify a valid port (1-65535)");
      }
    }
  }

  for (const [agentId, def] of Object.entries(cfg.agents)) {
    for (const [tierIndex, chainEntry] of (def.chain || []).entries()) {
      validateChainEntry(agentId, chainEntry, tierIndex, def);
    }
  }
  const visiting = new Set(), visited = new Set();
  function dfs(id) {
    if (visiting.has(id)) throw new Error(`Cycle detected involving '${id}'`);
    if (visited.has(id)) return;
    visiting.add(id);
    const agent = cfg.agents[id];
    if (agent?.delegates_to) {
      for (const t of agent.delegates_to) {
        if (!cfg.agents[t]) throw new Error(`Target '${t}' not defined in agents`);
        dfs(t);
      }
    }
    visiting.delete(id); visited.add(id);
  }
  for (const id of Object.keys(cfg.agents)) dfs(id);
}

loadConfig();

// ─── State ───────────────────────────────────────────────────────────────────
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withStateLock(fn) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const deadline = Date.now() + 10_000;
  while (true) {
    try {
      mkdirSync(STATE_LOCK_PATH);
      writeFileSync(join(STATE_LOCK_PATH, 'pid'), String(process.pid), 'utf8');
      break;
    } catch (e) {
      if (e.code !== 'EEXIST' || Date.now() >= deadline) throw e;
      try {
        const ownerPid = Number(readFileSync(join(STATE_LOCK_PATH, 'pid'), 'utf8'));
        if (ownerPid && !isProcessAlive(ownerPid)) {
          rmSync(STATE_LOCK_PATH, { recursive: true, force: true });
          continue;
        }
      } catch { /* Lock owner may still be writing its marker. */ }
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(STATE_LOCK_PATH, { recursive: true, force: true });
  }
}

// Missing state file is a legitimate first run and yields the default.
// An existing-but-corrupt/unreadable file throws (StateReadError) rather than
// silently returning the default -- a caller that swallowed this into an
// empty default would then write that empty default straight back over the
// real file, silently erasing every persisted task.
export function loadStateUnlocked() {
  return readJsonFile(STATE_PATH, () => ({ agents: {}, tasks: {}, quota_events: [] }));
}
export function loadState() {
  try {
    return withStateLock(loadStateUnlocked);
  } catch (e) {
    log('state lock/load failed: ' + e.message);
    return loadStateUnlocked();
  }
}
export function saveState(s) {
  try {
    withStateLock(() => {
      mkdirSync(dirname(STATE_PATH), { recursive: true });
      writeJsonFileAtomic(STATE_PATH, s);
    });
  } catch (e) { log('state save failed: ' + e.message); }
}
// Hot reload re-evaluates this module and resets top-level state. STATE is
// loaded again from .aa-state.json, so persisted agent/task state is retained.
// TASK_SEQ also resets, but background task IDs include a timestamp and the
// current process PID; in-progress background work runs in separate processes
// and is therefore unaffected by this module being re-imported.
let STATE = loadState();

function accountStateKey(agentId, entry = {}) {
  if (entry.account_pool) return `${agentId}::${entry.account_pool}::${entry.account_id || 'pool'}::${modelFamily(entry)}`;
  if (entry.account_id) return `${agentId}::${entry.account_id}::${modelFamily(entry)}`;
  const vendor = normalizeVendor(entry.vendor) || 'unknown';
  const model = entry.model || 'default';
  return `${agentId}::${vendor}::${model}`;
}

function newAvailabilityState(agentId, entry = {}, chainLength = 1) {
  return {
    agent: agentId,
    account_id: entry.account_id || null,
    account_pool: entry.account_pool || null,
    vendor: entry.vendor || null,
    model: entry.model || null,
    chain_length: chainLength,
    state: 'AVAILABLE',
    cooldown_until: null,
    reset_eta: null,
    last_verdict: null,
    last_ok_ts: null,
    consecutive_fails: 0,
  };
}

function ensureConfiguredAgentStates(state) {
  state.agents ||= {};
  migrateLegacyHealth(state);
  if (!CONFIG) return state;
  for (const [agentId, def] of Object.entries(CONFIG.agents)) {
    if (def.role === 'orchestrator' || def.role === 'pm') continue;
    const first = def.chain?.[0] || {};
    const key = accountStateKey(agentId, first);
    if (!state.agents[key]) {
      const oldAccountKey = first.account_pool ? `${agentId}::${first.account_pool}::${first.account_id || 'pool'}`
        : first.account_id ? `${agentId}::${first.account_id}` : null;
      const legacy = (oldAccountKey && state.agents[oldAccountKey]) || state.agents[agentId];
      const legacyMatches = legacy
        && (!legacy.vendor || normalizeVendor(legacy.vendor) === normalizeVendor(first.vendor))
        && (!legacy.model || !first.model || legacy.model === first.model);
      state.agents[key] = legacyMatches
        ? { ...legacy, agent: agentId, account_id: first.account_id || null, vendor: first.vendor || legacy.vendor || null, model: first.model || legacy.model || null, chain_length: def.chain?.length || 1 }
        : newAvailabilityState(agentId, first, def.chain?.length || 1);
    }
  }
  return state;
}

export const MAX_PERSISTED_TASKS = Number(process.env.AA_MAX_PERSISTED_TASKS || 200);
export const MAX_STATE_TEXT_CHARS = 65_536;

export function compactPersistedState(state) {
  const finished = Object.entries(state.tasks || {}).filter(([, task]) => task.status !== 'RUNNING' && task.phase !== 'KILLING');
  finished.sort(([, left], [, right]) => String(left.created_ts || '').localeCompare(String(right.created_ts || '')));
  const excess = Math.max(0, finished.length - MAX_PERSISTED_TASKS);
  for (const [id] of finished.slice(0, excess)) delete state.tasks[id];
  for (const [, task] of finished.slice(excess)) {
    for (const field of ['file_diff', 'raw_tail']) {
      const text = task.result?.[field];
      if (typeof text === 'string' && text.length > MAX_STATE_TEXT_CHARS) {
        task.result[field] = text.slice(0, MAX_STATE_TEXT_CHARS) + '\n...[truncated in state store]';
      }
    }
  }
}

export function updateState(mutator) {
  return withStateLock(() => {
    // If the on-disk file is corrupt/unreadable, loadStateUnlocked throws here
    // and this whole call bails out before the mutator runs or anything is
    // written -- the existing (possibly still-corrupt) file is left exactly
    // as it was rather than being replaced with an emptied-out default.
    const fresh = loadStateUnlocked();
    fresh.agents = fresh.agents || {};
    fresh.tasks = fresh.tasks || {};
    fresh.account_locks = fresh.account_locks || {};
    fresh.quota_events = fresh.quota_events || [];
    ensureConfiguredAgentStates(fresh);
    const result = mutator(fresh);
    mkdirSync(dirname(STATE_PATH), { recursive: true });
    compactPersistedState(fresh);
    writeJsonFileAtomic(STATE_PATH, fresh);
    STATE = fresh;
    return result;
  });
}

export function updateTaskState(taskId, patch) {
  return updateState(state => {
    const current = state.tasks[taskId] || {};
    const next = typeof patch === 'function' ? patch(current) : { ...current, ...patch };
    state.tasks[taskId] = next;
    return next;
  });
}

// Initialize current primary agent/account state entries. Historical keys remain
// persisted for audit, but aa_quota filters them out of the live view.
ensureConfiguredAgentStates(STATE);

// ─── Task ID ─────────────────────────────────────────────────────────────────
let TASK_SEQ = 0;
function newTaskId() {
  TASK_SEQ += 1;
  const d = new Date();
  const stamp = [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
    '_',
    String(d.getHours()).padStart(2, '0'),
    String(d.getMinutes()).padStart(2, '0'),
    String(d.getSeconds()).padStart(2, '0'),
  ].join('');
  return `t_${stamp}_${TASK_SEQ}`;
}

// ─── Coder prompt ────────────────────────────────────────────────────────────
export function composeCoderPrompt(task, hints = {}) {
  const executionHints = composeExecutionHints(hints);
  try {
    const charter = readFileSync(CODER_CHARTER_PATH, 'utf8').trimEnd();
    return `${charter}${executionHints ? `\n\n${executionHints}` : ''}\n\n${task}`;
  } catch {
    return executionHints ? `${executionHints}\n\n${task}` : task;
  }
}

// ─── computeDiff ─────────────────────────────────────────────────────────────
async function computeDiff(worktree, base = 'HEAD') {
  const run = args => runProc('git', ['-C', worktree, ...args], {
    cwd: worktree, env: process.env, wallMs: 30_000, idleMs: 30_000,
  });
  await run(['add', '-A', '-N', '--', '.', ':!.serena', ':!.agents']);
  const diff  = await run(['--no-pager', 'diff', base, '--', '.', ':!.serena', ':!.agents']);
  const names = await run(['--no-pager', 'diff', base, '--name-only', '--', '.', ':!.serena', ':!.agents']);
  const files = names.stdout.split('\n').map(s => s.trim()).filter(Boolean);
  return { diff: diff.stdout, files };
}

// ─── review diff ─────────────────────────────────────────────────────────────
// Reviews compare immutable commits so a coder auto-commit cannot erase the patch.
export async function computeReviewDiff(worktree, baseSha, candidateSha) {
  const ref = `${baseSha}..${candidateSha}`;
  const [diff, names] = await Promise.all([
    runGit(worktree, ['--no-pager', 'diff', ref, '--', '.', ':!.serena', ':!.agents']),
    runGit(worktree, ['--no-pager', 'diff', '--name-only', ref, '--', '.', ':!.serena', ':!.agents']),
  ]);
  if (diff.code !== 0 || names.code !== 0) {
    throw new Error(`Unable to calculate review diff ${ref}.`);
  }
  const files = names.stdout.split('\n').map(s => s.trim()).filter(Boolean);
  return {
    diff: diff.stdout,
    files,
    diff_sha256: createHash('sha256').update(diff.stdout).digest('hex'),
  };
}

async function runGit(worktree, args) {
  return runProc('git', ['-C', worktree, ...args], {
    cwd: worktree, env: process.env, wallMs: 30_000, idleMs: 30_000,
  });
}

async function resolveBaseCommit(worktree, baseCommit) {
  if (baseCommit) return { baseCommit, warning: null };

  const reflog = await runGit(worktree, ['reflog', '--format=%H', '--reverse', 'HEAD']);
  const candidate = reflog.code === 0
    ? reflog.stdout.split('\n').map(line => line.trim()).find(Boolean)
    : null;
  if (candidate) {
    const ancestor = await runGit(worktree, ['merge-base', '--is-ancestor', candidate, 'HEAD']);
    if (ancestor.code === 0) {
      return { baseCommit: candidate, warning: 'Base commit was recovered from the worktree HEAD reflog.' };
    }
  }

  const fallback = await runGit(worktree, ['rev-parse', 'HEAD~1']);
  if (fallback.code === 0) {
    return {
      baseCommit: fallback.stdout.trim(),
      warning: 'Base commit was unavailable; file_diff uses the HEAD~1 fallback and may omit earlier commits.',
    };
  }
  return {
    baseCommit: null,
    warning: 'Base commit was unavailable and no fallback exists; file_diff may be incomplete.',
  };
}

function changedFileSummary(worktree, porcelain) {
  const files = new Set();
  const records = porcelain.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record.length < 4) continue;
    const path = record.slice(3);
    if (path && path !== '.serena' && path !== '.agents' && !path.startsWith('.serena/') && !path.startsWith('.agents/')) {
      files.add(path);
    }
    if (record[0] === 'R' || record[0] === 'C' || record[1] === 'R' || record[1] === 'C') i += 1;
  }
  let bytes = 0;
  for (const path of files) {
    try { bytes += statSync(join(worktree, path)).size; } catch { /* Deleted files have no bytes to count. */ }
  }
  return { files: files.size, bytes };
}

async function unstageProtectedPaths(worktree, baseCommit = null) {
  try {
    const head = await runGit(worktree, ['rev-parse', '--verify', '-q', 'HEAD']);
    const paths = ['.serena', '.agents'];
    if (process.env.PROTECTED_PATHS_OFF !== '1') {
      const manifestPath = 'bridge/manifests/protected-paths.json';
      const ref = baseCommit || (head.code === 0 ? 'HEAD' : null);
      let manifestText;
      if (ref) {
        const shown = await runGit(worktree, ['show', `${ref}:${manifestPath}`]);
        if (shown.code === 0) {
          manifestText = shown.stdout;
        } else {
          const tree = await runGit(worktree, ['ls-tree', ref, '--', manifestPath]);
          if (tree.code !== 0 || tree.stdout.trim()) return { ok: false, detail: shown.stderr || shown.stdout };
        }
      }
      if (manifestText === undefined) {
        try { manifestText = readFileSync(resolve(worktree, manifestPath), 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (manifestText !== undefined) {
        const manifest = JSON.parse(manifestText);
        if (!Array.isArray(manifest?.protected) || manifest.protected.some(pattern => typeof pattern !== 'string' || !pattern.trim())) {
          return { ok: false, detail: 'Invalid protected-paths manifest: expected an array of nonempty glob strings.' };
        }
        const magic = process.platform === 'win32' ? ':(glob,icase)' : ':(glob)';
        paths.push(...[...manifest.protected, manifestPath].map(pattern => `${magic}${pattern}`));
      }
    }
    const staged = await runGit(worktree, ['diff', '--cached', '--name-only', '--no-renames', '-z', '--', ...paths]);
    if (staged.code !== 0) return { ok: false, detail: staged.stderr || staged.stdout };
    const excludedProtected = staged.stdout.split('\0').filter(Boolean);
    if (!excludedProtected.length) return { ok: true, excludedProtected };
    const res = head.code === 0
      ? await runGit(worktree, ['reset', 'HEAD', '--', ...paths])
      : await runGit(worktree, ['rm', '--cached', '-rf', '--quiet', '--ignore-unmatch', '--', ...paths]);
    return res.code === 0
      ? { ok: true, excludedProtected }
      : { ok: false, detail: res.stderr || res.stdout };
  } catch (e) {
    return { ok: false, detail: e?.message || String(e) };
  }
}

export async function autoCommitIfNeeded(worktree, baseCommit, taskStatus) {
  if (!worktree) return { committedBy: 'none', warning: null };
  try {
    const status = await runGit(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (status.code !== 0) {
      log(`autocommit status failed: ${status.stderr || status.stdout}`);
      return { committedBy: 'none', warning: 'Auto-commit could not inspect worktree changes.' };
    }
    const resolvedBase = await resolveBaseCommit(worktree, baseCommit);
    const noAutoCommit = async warning => {
      const head = await runGit(worktree, ['rev-parse', 'HEAD']);
      return {
        committedBy: head.code === 0 && resolvedBase.baseCommit && head.stdout.trim() !== resolvedBase.baseCommit ? 'coder' : 'none',
        warning,
      };
    };
    if (!status.stdout) return noAutoCommit(resolvedBase.warning);

    const summary = changedFileSummary(worktree, status.stdout);
    const summaryWarning = summary.files > AUTO_COMMIT_MAX_FILES || summary.bytes > AUTO_COMMIT_MAX_BYTES
      ? `Auto-commit includes ${summary.files} files / ${summary.bytes} bytes, exceeding AUTO_COMMIT_MAX_FILES=${AUTO_COMMIT_MAX_FILES} or AUTO_COMMIT_MAX_BYTES=${AUTO_COMMIT_MAX_BYTES}.`
      : resolvedBase.warning;
    let commit;
    const excludedProtected = new Set();
    const warning = () => excludedProtected.size
      ? [summaryWarning, `Auto-commit excluded protected paths: ${[...excludedProtected].join(', ')}.`].filter(Boolean).join(' ')
      : summaryWarning;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const add = await runGit(worktree, ['add', '-A', '--', '.', ':!.serena', ':!.agents']);
      if (add.code !== 0) {
        commit = add;
        continue;
      }
      const unstage = await unstageProtectedPaths(worktree, resolvedBase.baseCommit);
      if (!unstage.ok) {
        log(`autocommit protected-path unstage failed: ${unstage.detail}`);
        return { committedBy: 'none', warning: 'Auto-commit could not unstage protected-path changes.' };
      }
      for (const path of unstage.excludedProtected) excludedProtected.add(path);
      const staged = await runGit(worktree, ['diff', '--cached', '--name-only', '-z']);
      if (staged.code !== 0) {
        log(`autocommit staged diff failed: ${staged.stderr || staged.stdout}`);
        return { committedBy: 'none', warning: 'Auto-commit could not inspect staged changes.' };
      }
      if (!staged.stdout) return noAutoCommit(warning());
      commit = await runGit(worktree, ['-c', 'user.name=AA AutoCommit', '-c', 'user.email=aa@local', 'commit', '--no-verify', '-m', `chore(aa): auto-commit coder changes [${taskStatus}]`]);
      if (commit.code === 0) return { committedBy: 'aa-autocommit', warning: warning() };
    }

    log(`autocommit failed: ${commit.stderr || commit.stdout}`);
    const ref = resolvedBase.baseCommit || 'HEAD';
    const diff = await runGit(worktree, ['--no-pager', 'diff', ref]);
    return {
      committedBy: 'none',
      fileDiff: diff.code === 0 ? diff.stdout : '',
      warning: warning() || 'Auto-commit failed; changes remain in the worktree.',
    };
  } catch (e) {
    log(`autocommit uncaught exception: ${e?.message || String(e)}`);
    return {
      committedBy: 'none',
      warning: `Auto-commit error: ${e?.message || String(e)}`,
    };
  }
}

async function summarizeDiff(worktree, baseCommit) {
  if (!worktree) return { stat: '', warning: null };
  const head = await runGit(worktree, ['rev-parse', 'HEAD']);
  if (head.code !== 0) return { stat: '', warning: 'Unable to resolve worktree HEAD for file_diff.' };

  const resolvedBase = await resolveBaseCommit(worktree, baseCommit);
  const ref = resolvedBase.baseCommit ? `${resolvedBase.baseCommit}..HEAD` : 'HEAD';
  const stat = await runGit(worktree, ['--no-pager', 'diff', '--stat', ref, '--', '.', ':!.serena', ':!.agents']);
  return {
    stat: stat.code === 0 ? stat.stdout : '',
    warning: stat.code === 0 ? resolvedBase.warning : 'Unable to calculate file_diff.',
  };
}


// ─── dispatchChainEntry ──────────────────────────────────────────────────────
// Dispatches ONE chain entry (tier). Returns { result, worktree, branch, verdict, diffInfo, rawTail }.
async function inspectDestRepo(cwd) {
  const [head, status] = await Promise.all([
    runGit(cwd, ['rev-parse', 'HEAD']),
    runGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
  ]);
  return {
    head: head.code === 0 ? head.stdout.trim() : null,
    dirty: status.code === 0 ? Boolean(status.stdout) : null,
  };
}

export async function continuationBaseMatches(worktree, baseCommit) {
  if (!worktree || !baseCommit) return false;
  const currentHead = await runGit(worktree, ['rev-parse', 'HEAD']);
  return currentHead.code === 0 && currentHead.stdout.trim() === baseCommit;
}

// Checks that the worktree HEAD is reachable from (a descendant of) baseCommit
// through a straight-line ancestry, allowing for source commits added during the
// source process's run. Used internally for succession validation so that
// committed partial work is not rejected as drift.
export async function continuationAncestryOk(worktree, baseCommit) {
  if (!worktree || !baseCommit) return false;
  const currentHead = await runGit(worktree, ['rev-parse', 'HEAD']);
  if (currentHead.code !== 0) return false;
  const head = currentHead.stdout.trim();
  if (head === baseCommit) return true;
  const ancestor = await runGit(worktree, ['merge-base', '--is-ancestor', baseCommit, head]);
  return ancestor.code === 0;
}

async function captureContinuationSource(worktree, baseCommit) {
  const [head, branch, diff, status, tree] = await Promise.all([
    runGit(worktree, ['rev-parse', 'HEAD']),
    runGit(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    computeDiff(worktree, baseCommit),
    runGit(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    snapshotReviewTree(worktree, { scope: 'source' }),
  ]);
  if (head.code || branch.code || status.code) throw new Error('Unable to capture continuation source');
  return { head: head.stdout.trim(), branch: branch.stdout.trim(), base: baseCommit,
    diff_hash: createHash('sha256').update(diff.diff || '').digest('hex'), working_state: status.stdout, tree };
}

async function continuationSourceMatches(source) {
  if (!source.snapshot || !await continuationAncestryOk(source.worktree, source.baseCommit)) return false;
  const current = await captureContinuationSource(source.worktree, source.baseCommit);
  return JSON.stringify(current) === JSON.stringify(source.snapshot);
}

function quarantineAvailability(shared) {
  return { state: 'QUARANTINED', quarantined_until: shared.expires_at, quarantine_reason: shared.reason,
    last_verdict: shared.verdict, cooldown_until: null, dead_until: null, reset_eta: null, shared_health: shared };
}

function routeAvailability(state, agent, entry, now = Date.now()) {
  let personal = state.agents?.[accountStateKey(agent, entry)];
  const legacyKey = entry.account_pool ? `${agent}::${entry.account_pool}::${entry.account_id || 'pool'}` : `${agent}::${entry.account_id}`;
  const legacy = state.agents?.[legacyKey];
  if (!personal && legacy && (legacy.model === entry.model || legacy.legacy_route_model === entry.model)) personal = legacy;
  const shared = applicableHealth(state, entry, { now });
  if (shared?.verdict === 'TOS_RECERT_REQUIRED') return { ...personal, ...quarantineAvailability(shared) };
  if (personal?.state === 'QUARANTINED' && shouldSkipKnownState(personal, new Date(now))) return personal;
  if (shared) return { ...personal, state: shared.verdict === 'DEAD' ? 'DEAD' : 'COOLDOWN',
    last_verdict: shared.verdict, cooldown_until: shared.expires_at, dead_until: shared.expires_at,
    reset_eta: shared.reset_at, shared_health: shared };
  const recovered = sharedSuccessAt(state, entry) >= (Date.parse(personal?.last_fail_ts || '') || 1);
  if (personal && (personal.health_managed || recovered || !shouldSkipKnownState(personal, new Date(now)))) {
    return { ...personal, state: personal.state === 'SUNSET' ? 'SUNSET' : 'AVAILABLE', cooldown_until: null, dead_until: null, reset_eta: null };
  }
  return personal;
}

function freshRouteAvailability(agent, entry, now) {
  return withStateLock(() => routeAvailability(ensureConfiguredAgentStates(loadStateUnlocked()), agent, entry, now));
}

function composeQuotaContinuationTask(task, continuation, entry) {
  const changedFiles = continuation.files?.length ? continuation.files.join(', ') : '(inspect git status/diff)';
  return [
    '[AA QUOTA CONTINUATION]',
    `The previous TeamCodex account '${continuation.accountId}' (${continuation.model || 'default model'}) ended with ${continuation.verdict || 'QUOTA_EXHAUSTED'} and its process has exited.`,
    `You now own continuation on account '${entry.account_id}' (${entry.model || 'default model'}) in the SAME isolated worktree.`,
    'Before editing, inspect the existing git status/diff and CHECKPOINT.md if present.',
    `Existing changed files reported by the source attempt: ${changedFiles}`,
    'Preserve all existing changes. Do not restart completed work. Continue only the remaining work, then run the original termination command.',
    '',
    '[ORIGINAL TASK]',
    task,
  ].join('\n');
}

async function dispatchChainEntry(entry, agentId, task, cwd, sessionId, timerOpts, continuation = null, hints = {}) {
  entry = capTier(entry);
  const { vendor, model, effort, cliModel } = entry;
  const accountSuffix = entry.account_id ? `-${entry.account_id}` : '';
  const tierId = `${agentId}${accountSuffix}-${vendor}-${(model || '').replace(/[^a-zA-Z0-9]/g, '_').slice(0, 20)}`;
  const destBefore = await inspectDestRepo(cwd);
  const baseCommit = continuation?.baseCommit || destBefore.head;
  const diffFromTaskBase = worktree => computeDiff(worktree, baseCommit);
  const coderTask = composeCoderPrompt(continuation ? composeQuotaContinuationTask(task, continuation, entry) : task, hints);
  const finalize = async dispatched => {
    const destAfter = await inspectDestRepo(cwd);
    const headChanged = Boolean(destBefore.head && destAfter.head && destBefore.head !== destAfter.head);
    const newlyDirty = destBefore.dirty === false && destAfter.dirty === true;
    const escaped = headChanged || newlyDirty;
    const escapeDetail = escaped
      ? `Isolation escape detected: dest main changed during coder execution (${headChanged ? 'HEAD changed' : 'worktree became dirty'}).`
      : null;
    return {
      ...dispatched,
      worktree: continuation?.worktree || dispatched.worktree,
      branch: continuation?.branch || dispatched.branch,
      baseCommit,
      escaped,
      escapeDetail,
    };
  };

  if (vendor === 'antigravity') {
    const tierObj = {
      id: tierId,
      vendor: 'antigravity',
      model: model || '',
      cliModel: cliModel || model || '',
      effort: effort || null,
      account_id: entry.account_id || null,
      api_key_env: entry.api_key_env || null,
      transport: entry.transport || null,
      wsl_distro: entry.wsl_distro || null,
      wsl_agy_bin: entry.wsl_agy_bin || null,
    };
    const dispatchCwd = continuation?.worktree || cwd;
    return finalize(await dispatchAgy(tierObj, coderTask, dispatchCwd, sessionId, diffFromTaskBase, { ...timerOpts, inPlace: Boolean(continuation) }));
  }

  if (vendor === 'gemini-api') {
    const tierObj = { id: tierId, vendor, model, api_key_env: entry.api_key_env,
      api_base_url: entry.api_base_url, account_id: entry.account_id };
    return finalize(await dispatchGeminiApi(tierObj, coderTask, cwd, sessionId, diffFromTaskBase, timerOpts));
  }

  if (vendor === 'codex') {
    const tierObj = {
      id: tierId,
      vendor,
      model: model || 'gpt-5.5',
      effort: effort || null,
      account_id: entry.account_id || null,
      codex_home: entry.codex_home || null,
      account_pool: entry.account_pool || null,
      teamcodex: CONFIG?.teamcodex || null,
    };
    const dispatchCwd = continuation?.worktree || cwd;
    return finalize(await dispatchCodex(tierObj, coderTask, dispatchCwd, sessionId, diffFromTaskBase, {
      ...timerOpts,
      inPlace: Boolean(continuation),
    }));
  }

  if (vendor === 'claude') {
    const tierObj = { id: tierId, vendor, model: model || null, effort: effort || null };
    return finalize(await dispatchClaude(tierObj, coderTask, cwd, sessionId, diffFromTaskBase, timerOpts));
  }

  return finalize({
    result: { code: -1, stdout: '', stderr: `Unknown vendor: ${vendor}`, timedOut: false, idleTimedOut: false, ms: 0 },
    worktree: null, branch: null,
    verdict: { verdict: 'DEAD', reason: `Unknown vendor '${vendor}'`, reset_hint: null },
    diffInfo: { diff: '', files: [] },
    rawTail: '', process_started: false,
  });
}

// ─── shouldFailover ───────────────────────────────────────────────────────────
export function shouldFailover(verdict) {
  return ['QUOTA_EXHAUSTED', 'TIMEOUT', 'DEAD', 'SILENT_BAIL', 'TRANSIENT', 'ACCOUNT_LOCKED', 'RATE_LIMITED'].includes(verdict);
}

const { createAccountLeases } = await importAdapter('./core/account-leases.mjs');
const accountLeases = createAccountLeases();
const liveQuotaProvider = () => createTeamcodexQuotaProvider({ upstream: CONFIG?.teamcodex?.base_url ? `${CONFIG.teamcodex.base_url.replace(/\/$/, '')}/teamcodex/status` : undefined })();
export function tryLockAccountId(accountId, taskId) {
  const key = (accountId && String(accountId).trim()) || '__unnamed_default__';
  return accountLeases.acquire(key, 'worker:' + taskId);
}
export function unlockAccountId(accountId, taskId) {
  const key = (accountId && String(accountId).trim()) || '__unnamed_default__';
  accountLeases.release(key, 'worker:' + taskId);
}
export function accountLockSnapshot() {
  return accountLeases.snapshot();
}

function isDeadStillSkipped(s, now) { const d = Date.parse(s.dead_until || ''); const n = now instanceof Date ? now.getTime() : Date.parse(now); return Number.isFinite(d) && Number.isFinite(n) && d > n; }
export function shouldSkipKnownState(state, now = new Date()) {
  if (typeof state === 'string') return ['COOLDOWN', 'DEAD', 'SUNSET', 'QUARANTINED'].includes(state);
  if (!state) return false;
  if (state.state === 'SUNSET') return true;
  if (state.state === 'DEAD') return isDeadStillSkipped(state, now);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (state.state === 'QUARANTINED') return Date.parse(state.quarantined_until) > nowMs;
  if (state.state !== 'COOLDOWN' || !state.cooldown_until) return false;
  const cooldownUntil = Date.parse(state.cooldown_until);
  return Number.isFinite(cooldownUntil) && Number.isFinite(nowMs) && cooldownUntil > nowMs;
}

export function isConsumerRotationBlocked(prevEntry, nextEntry, verdict, config = CONFIG) {
  return isConsumerRotationBlockedPolicy(prevEntry, nextEntry, verdict, config);
}

function verdictToStatus(verdict) {
  if (verdict === 'OK') return 'SUCCESS';
  if (verdict === 'TOS_RECERT_REQUIRED') return 'ACCOUNT_QUARANTINED';
  if (verdict === 'QUOTA_EXHAUSTED') return 'QUOTA_EXHAUSTED';
  if (verdict === 'TIMEOUT') return 'TIMEOUT';
  if (verdict === 'DEAD') return 'BACKEND_AUTH_FAILED';
  if (verdict === 'SUNSET') return 'SUNSET';
  if (verdict === 'ACCOUNT_LOCKED') return 'ACCOUNT_LOCKED';
  if (verdict === 'RATE_LIMITED') return 'RATE_LIMITED';
  return 'FAILED';
}

export function quotaCooldownUntil(resetHint, now = new Date()) {
  const nowMs = now.getTime();
  let durationMs = QUOTA_COOLDOWN_DEFAULT_MS;
  const relativeText = String(resetHint || '').trim().replace(/^(?:in|about|approximately)\s+/i, '');
  const relativePattern = /^(?:(\d+(?:\.\d+)?)\s*(s(?:ec(?:ond)?s?)?|m(?:in(?:ute)?s?)?|h(?:our)?s?|d(?:ay)?s?)\s*)+$/i;
  if (relativePattern.test(relativeText)) {
    const components = /(?:(\d+(?:\.\d+)?)\s*(s(?:ec(?:ond)?s?)?|m(?:in(?:ute)?s?)?|h(?:our)?s?|d(?:ay)?s?))/gi;
    durationMs = 0;
    for (const match of relativeText.matchAll(components)) {
      const unit = match[2][0].toLowerCase();
      const multiplier = unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
      durationMs += Number(match[1]) * multiplier;
    }
  } else if (resetHint) {
    const absolute = Date.parse(resetHint);
    if (Number.isFinite(absolute) && absolute > nowMs) durationMs = absolute - nowMs;
  }
  durationMs = Math.max(1_000, Math.min(durationMs, QUOTA_COOLDOWN_MAX_MS));
  return new Date(nowMs + durationMs).toISOString();
}

function updateAgentState(agentId, entry, verdict, resetHint, state = STATE, reason = null) {
  const key = accountStateKey(agentId, entry);
  const be = state.agents[key] || (state.agents[key] = newAvailabilityState(agentId, entry));
  const quarantineActive = be.state === 'QUARANTINED' && shouldSkipKnownState(be) && verdict !== 'TOS_RECERT_REQUIRED';
  if (!quarantineActive) be.last_verdict = verdict;
  if (quarantineActive) {
    if (verdict !== 'OK') be.consecutive_fails += 1;
  } else if (verdict === 'OK') {
    be.state = 'AVAILABLE'; be.last_ok_ts = new Date().toISOString(); be.consecutive_fails = 0; be.reset_eta = null; be.cooldown_until = null; be.dead_until = null;
  } else if (verdict === 'SUNSET') {
    be.state = 'SUNSET';
  } else if (verdict === 'QUOTA_EXHAUSTED') {
    be.state = 'COOLDOWN'; be.consecutive_fails += 1; be.reset_eta = resetHint; be.cooldown_until = quotaCooldownUntil(resetHint);
    state.quota_events.push({ ts: new Date().toISOString(), agent: agentId, account_id: entry.account_id || null, verdict, raw: resetHint, cooldown_until: be.cooldown_until });
  } else if (verdict === 'TIMEOUT') {
    be.state = 'AVAILABLE'; be.consecutive_fails += 1; be.reset_eta = null; be.cooldown_until = null;
  } else if (verdict === 'DEAD') {
    be.state = 'DEAD'; be.consecutive_fails += 1;
    be.dead_until = new Date(Date.now() + DEAD_TTL_MS).toISOString(); be.last_checked_at = new Date().toISOString(); be.dead_reason = reason || null;
  } else if (verdict === 'TOS_RECERT_REQUIRED') {
    be.state = 'QUARANTINED';
    be.quarantined_until = new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString();
    be.quarantine_reason = reason || 'ToS recertification required';
    be.consecutive_fails += 1;
  } else {
    be.consecutive_fails += 1;
  }
  if (entry.account_id) {
    const legacyKey = entry.account_pool
      ? `${agentId}::${entry.account_pool}::${entry.account_id || 'pool'}`
      : `${agentId}::${entry.account_id}`;
    state.agents[legacyKey] = { ...be, legacy_route_model: entry.model || null };
  }
}

function publicChain(chain = []) {
  return chain.map(({ codex_home: _codexHome, ...entry }) => entry);
}

function modelResultFields(entry, out, { chain = false } = {}) {
  const resolution = out?.model_resolution;
  const configured = entry?.model || null;
  if (!resolution || typeof resolution !== 'object') {
    return chain ? { model: configured } : { model_used: configured };
  }
  const requested = resolution.requested ?? configured;
  const resolved = typeof resolution.resolved === 'string' && resolution.resolved.trim() ? resolution.resolved : null;
  return chain
    ? { model: resolved, requested_model: requested, resolved_model: resolved, model_resolution: resolution }
    : { model_used: resolved, requested_model: requested, resolved_model: resolved, model_resolution: resolution };
}

function isPmAgent(agent, def = CONFIG?.agents?.[agent]) {
  return agent === 'pm' || def?.role === 'pm' || def?.role === 'orchestrator';
}

function pmRouteRequired() {
  return {
    status: 'PM_ROUTE_REQUIRED',
    verdict: 'BLOCKED',
    error: 'PM is the current desktop conversation owner and cannot be launched through AA worker dispatch.',
  };
}

export function resolvePmQuotaIdentity(config = CONFIG, opts = {}) {
  const pmDef = config?.agents?.[config?.entry] || config?.agents?.pm || null;
  const pmEntry = pmDef?.chain?.[0] || pmDef || {};
  const vendor = normalizeVendor(opts.pmVendor || process.env.AA_PM_VENDOR || pmEntry.vendor || null) || null;
  const accountId = opts.pmAccount || process.env.AA_PM_ACCOUNT || pmEntry.account_id || null;
  const transport = String(opts.pmTransport || process.env.AA_PM_TRANSPORT || pmEntry.transport || 'local').trim().toLowerCase();
  const explicitFamily = opts.pmFamily || process.env.AA_PM_FAMILY || pmEntry.family || null;
  const family = explicitFamily
    ? String(explicitFamily).trim().toLowerCase()
    : (pmEntry.model ? reviewIdentity({ vendor, model: pmEntry.model }).family : null);
  return { vendor, account_id: accountId, transport, family };
}

export function inferPmQuotaRelation(config = CONFIG, entry = {}, opts = {}) {
  const pm = resolvePmQuotaIdentity(config, opts);
  const entryVendor = normalizeVendor(entry?.vendor || null) || null;
  const entryAccount = entry?.account_id || null;
  const entryTransport = String(entry?.transport || 'local').trim().toLowerCase();

  let sharesPmQuota = false;
  if (pm.account_id && entryAccount) {
    sharesPmQuota = entryAccount === pm.account_id;
  } else if (pm.vendor && entryVendor === pm.vendor && entryTransport === pm.transport) {
    sharesPmQuota = true;
  }

  let samePmFamily = false;
  if (sharesPmQuota) {
    const entryFamily = reviewIdentity(entry).family;
    if (pm.family) samePmFamily = entryFamily === pm.family;
    else if (pm.vendor === 'antigravity') samePmFamily = entryFamily === 'gemini';
  }

  return {
    shares_pm_quota: sharesPmQuota,
    same_pm_family: samePmFamily,
    pm_identity: pm,
  };
}

function agentListSortRank(item) {
  if (item.route_kind === 'desktop_pm') return 0;
  if (!item.enabled) return 4;
  if (!item.shares_pm_quota) return 1;
  return item._same_pm_family ? 3 : 2;
}

// ─── aa_hierarchy ─────────────────────────────────────────────────────────────
function getHierarchy() {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };
  const agents = [], edges = [];
  for (const [id, def] of Object.entries(CONFIG.agents)) {
    const enabled = !isAgentDisabled(def);
    const isPm = isPmAgent(id, def);
    const first = def.chain?.[0] || def || {};
    const rel = isPm ? { shares_pm_quota: false, same_pm_family: false } : inferPmQuotaRelation(CONFIG, first);
    const quotaPriority = isPm
      ? 'orchestrator'
      : (!enabled ? 'disabled' : (rel.shares_pm_quota ? 'pm_shared_lowest' : 'primary'));
    agents.push({
      id,
      enabled,
      vendor: def.vendor ?? def.chain?.[0]?.vendor ?? null,
      model: def.model ?? def.chain?.[0]?.model ?? null,
      account_id: def.chain?.[0]?.account_id || null,
      account_pool: def.chain?.[0]?.account_pool || null,
      role: def.role,
      review_only: def.review_only || false,
      dispatchable: enabled && !isPm,
      route_kind: isPm ? 'desktop_pm' : (enabled ? 'worker' : 'disabled_template'),
      shares_pm_quota: rel.shares_pm_quota,
      quota_priority: quotaPriority,
      _same_pm_family: rel.same_pm_family,
      chain: publicChain(def.chain),
      delegates_to: def.delegates_to || [],
    });
    if (def.delegates_to) {
      for (const t of def.delegates_to) edges.push([id, t]);
    }
  }
  for (const item of agents) delete item._same_pm_family;
  return { entry: CONFIG.entry, version: CONFIG.version || 1, strict: Boolean(CONFIG.strict), agents, edges };
}

// ─── aa_agents ───────────────────────────────────────────────────────────────
function getAgents() {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };
  const agents = Object.entries(CONFIG.agents).map(([id, def]) => {
    const enabled = !isAgentDisabled(def);
    const isPm = isPmAgent(id, def);
    const first = def.chain?.[0] || def || {};
    const rel = isPm ? { shares_pm_quota: false, same_pm_family: false } : inferPmQuotaRelation(CONFIG, first);
    const quotaPriority = isPm
      ? 'orchestrator'
      : (!enabled ? 'disabled' : (rel.shares_pm_quota ? 'pm_shared_lowest' : 'primary'));
    return {
      id,
      enabled,
      vendor: def.vendor ?? def.chain?.[0]?.vendor ?? null,
      model: def.model ?? def.chain?.[0]?.model ?? null,
      account_id: def.chain?.[0]?.account_id || null,
      account_pool: def.chain?.[0]?.account_pool || null,
      role: def.role,
      review_only: def.review_only || false,
      dispatchable: enabled && !isPm,
      route_kind: isPm ? 'desktop_pm' : (enabled ? 'worker' : 'disabled_template'),
      shares_pm_quota: rel.shares_pm_quota,
      quota_priority: quotaPriority,
      _same_pm_family: rel.same_pm_family,
      chain: publicChain(def.chain),
    };
  });
  agents.sort((a, b) => agentListSortRank(a) - agentListSortRank(b));
  for (const item of agents) delete item._same_pm_family;
  return { agents };
}

// ─── aa_quota ────────────────────────────────────────────────────────────────
function getQuotaStatus(args) {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };
  STATE = ensureConfiguredAgentStates(loadState());
  const targetAgent = args?.agent;
  const now = Date.now();
  const live = [];
  for (const [agentId, def] of Object.entries(CONFIG.agents)) {
    if (def.role === 'orchestrator' || def.role === 'pm') continue;
    if (isAgentDisabled(def) && targetAgent !== agentId) continue;
    if (targetAgent && agentId !== targetAgent) continue;
    if (isAgentDisabled(def)) {
      const first = def.chain?.[0] || {};
      live.push({
        agent: agentId,
        enabled: false,
        state: 'DISABLED',
        account_id: first.account_id || null,
        account_pool: first.account_pool || null,
        vendor: first.vendor || null,
        model: first.model ?? null,
        chain_length: def.chain?.length || 0,
      });
      continue;
    }
    const first = def.chain?.[0] || {};
    const key = accountStateKey(agentId, first);
    const chainLength = def.chain?.length || 1;
    const known = routeAvailability(STATE, agentId, first, now) || {};
    let current = {
      ...newAvailabilityState(agentId, first, chainLength),
      ...known,
      agent: agentId,
      account_id: first.account_id || null,
      account_pool: first.account_pool || null,
      vendor: first.vendor || null,
      model: first.model || null,
      chain_length: chainLength,
    };
    // Merge shared account_health: an alias on the same physical route inherits
    // the route's health even when the alias itself has no personal history.
    const sharedHealth = applicableHealth(STATE, first, { routeId: `${agentId}:0`, now });
    if (sharedHealth?.verdict === 'TOS_RECERT_REQUIRED') {
      current = { ...current, ...quarantineAvailability(sharedHealth) };
    } else if (sharedHealth && current.state !== 'QUARANTINED') {
      current = {
        ...current,
        state: sharedHealth.verdict === 'DEAD' ? 'DEAD' : 'COOLDOWN',
        last_verdict: sharedHealth.verdict,
        cooldown_until: sharedHealth.expires_at,
        dead_until: sharedHealth.verdict === 'DEAD' ? sharedHealth.expires_at : current.dead_until,
        reset_eta: sharedHealth.reset_at || null,
        shared_health: sharedHealth,
      };
    }
    if (current.state === 'COOLDOWN' && !shouldSkipKnownState(current)) {
      live.push({
        ...current,
        state: 'AVAILABLE',
        cooldown_until: null,
        reset_eta: null,
        reset_hint: current.reset_eta || null,
        reset_reason: current.cooldown_until
          ? 'expired cooldown_until; retry allowed'
          : 'unknown: no absolute cooldown_until; retry allowed',
      });
    } else if (current.state === 'COOLDOWN') {
      live.push({
        ...current,
        reset_eta: null,
        reset_hint: current.reset_eta || null,
        reset_reason: 'cooldown_until is the authoritative absolute expiry',
      });
    } else {
      live.push(current);
    }
  }
  if (targetAgent && live.length === 0) return { error: `Agent ${targetAgent} not found in config` };
  const shared_health = Object.values(STATE.account_health || {}).filter(row => {
    const expiry = Date.parse(row.expires_at || '');
    return Number.isFinite(expiry) && expiry > now;
  });
  return { agents: live, shared_health, health_schema: STATE.health_schema || 1 };
}

const VALID_DIFFICULTIES = new Set(['low', 'medium', 'high']);

export function applyDifficultyRouting(baseChain, args = {}) {
  const rawDiff = args?.difficulty;
  if (rawDiff == null || rawDiff === '') return { chain: baseChain, applied: null };
  const diff = String(rawDiff).trim().toLowerCase();
  if (!VALID_DIFFICULTIES.has(diff)) {
    return { error: `Unsupported difficulty '${rawDiff}'. Expected low|medium|high.` };
  }
  if (args?.model || (args?.tier !== undefined && args?.tier !== null)) {
    return { chain: baseChain, applied: null };
  }
  const active = baseChain.filter(entry => !isEntryDisabled(entry) && !isSunset(entry));
  if (active.length <= 1) {
    if (active.length === 1 && active[0].vendor === 'codex' && !args?.effort) {
      const targetEffort = diff === 'low' ? 'low' : 'medium';
      return {
        chain: [capTier({ ...active[0], effort: targetEffort })],
        applied: { difficulty: diff, model: active[0].model || null, effort: targetEffort },
      };
    }
    return { chain: baseChain, applied: null };
  }

  const firstVendor = normalizeVendor(active[0]?.vendor);
  if (firstVendor === 'codex') {
    const lunaEntries = active.filter(entry => isLunaModel(entry));
    const solEntries = active.filter(entry => !isLunaModel(entry) && /sol/i.test(entry.model || ''));
    const otherEntries = active.filter(entry => !lunaEntries.includes(entry) && !solEntries.includes(entry));
    if (diff === 'low') {
      const primaryLuna = lunaEntries[0];
      if (primaryLuna) {
        const lunaEff = args?.effort || 'low';
        const reordered = [
          capTier({ ...primaryLuna, effort: lunaEff }),
          ...solEntries.map(e => capTier({ ...e, effort: e.effort || 'medium' })),
          ...otherEntries,
          ...lunaEntries.slice(1),
        ];
        return {
          chain: reordered,
          applied: { difficulty: diff, model: primaryLuna.model || null, effort: lunaEff },
        };
      }
    } else if (diff === 'medium' || diff === 'high') {
      const primarySol = solEntries[0];
      if (primarySol) {
        const solEff = args?.effort || primarySol.effort || 'medium';
        const reordered = [
          capTier({ ...primarySol, effort: solEff }),
          ...solEntries.slice(1),
          ...otherEntries,
          ...lunaEntries,
        ];
        return {
          chain: reordered,
          applied: { difficulty: diff, model: primarySol.model || null, effort: solEff },
        };
      }
    }
    return { chain: baseChain, applied: null };
  }

  if (firstVendor === 'antigravity') {
    const isHydrogen = active.some(e => /hydrogen/i.test(e.model || ''));
    const isClaudeAgy = active.some(e => /claude|opus|sonnet/i.test(e.model || ''));
    if (isHydrogen) {
      const pick = diff === 'high'
        ? active.find(e => /-xhigh$/i.test(e.model || '')) || active[0]
        : active.find(e => /-high$/i.test(e.model || '')) || active.find(e => /-medium$/i.test(e.model || '')) || active[0];
      const reordered = [pick, ...active.filter(e => e !== pick)];
      return { chain: reordered, applied: { difficulty: diff, model: pick.model || null } };
    }
    if (isClaudeAgy) {
      const pick = diff === 'low'
        ? active.find(e => /-medium$/i.test(e.model || '')) || active[0]
        : active.find(e => /-high$/i.test(e.model || '')) || active[0];
      const reordered = [pick, ...active.filter(e => e !== pick)];
      return { chain: reordered, applied: { difficulty: diff, model: pick.model || null } };
    }
  }
  return { chain: baseChain, applied: null };
}

// ─── buildOverriddenChain ─────────────────────────────────────────────────────
// Applies optional per-dispatch overrides to a chain copy.
// Returns { effectiveChain, overrideApplied }.
function buildOverriddenChain(baseChain, { tier = 0, vendor, model, effort } = {}) {
  baseChain = baseChain.map(capTier);
  // Validate tier (Number.isInteger also rejects NaN, which slips past range checks)
  if (!Number.isInteger(tier) || tier < 0 || tier >= baseChain.length) {
    return { error: `tier ${tier} is invalid or out of range; chain has ${baseChain.length} tier(s) (0–${baseChain.length - 1}).` };
  }
  const startEntry = baseChain[tier];

  // Normalize incoming vendor
  const normVendor = vendor ? normalizeVendor(vendor) : null;

  // Validate vendor if supplied
  if (normVendor && !SUPPORTED_VENDORS.has(normVendor)) {
    return { error: `Unsupported vendor '${vendor}'. Supported: claude|codex|chatgpt|antigravity.` };
  }

  const effectiveVendor = normVendor || startEntry.vendor;
  const effectiveModel = model || (normVendor && normVendor !== startEntry.vendor ? undefined : startEntry.model);
  const effectiveContext = { ...startEntry, vendor: effectiveVendor, model: effectiveModel };
  if (effort) effort = capEffort(effort, 'medium', effectiveContext);

  const chain = baseChain.map(e => ({ ...e })); // shallow copy
  let overrideApplied = null;

  if (effort && String(effort).toLowerCase() === 'ultra') {
    return { error: "effort 'ultra' is forbidden" };
  }

  const startEntryEffort = startEntry.effort || null;
  const effectiveCheckEffort = effort || startEntryEffort || null;
  if (effectiveCheckEffort && String(effectiveCheckEffort).toLowerCase() === 'ultra') {
    return { error: "effort 'ultra' is forbidden" };
  }

  for (const bound of ['min_effort', 'max_effort']) {
    if (!startEntry[bound]) continue;
    const reqEffort = effort || startEntryEffort || startEntry.min_effort;
    if (!reqEffort) continue;
    const normalizedEffort = String(reqEffort).toLowerCase();
    if (!Object.hasOwn(EFFORT_RANKS, normalizedEffort)) {
      return { error: `Unsupported effort '${reqEffort}'` };
    }
    const boundRank = EFFORT_RANKS[startEntry[bound].toLowerCase()];
    const reqRank = EFFORT_RANKS[normalizedEffort];
    if (bound === 'min_effort' ? reqRank < boundRank : reqRank > boundRank) {
      return { error: `Requested effort '${reqEffort}' is ${bound === 'min_effort' ? 'below' : 'above'} ${bound} '${startEntry[bound]}'` };
    }
  }

  if (normVendor || model || effort) {
    const merged = { ...startEntry };
    if (normVendor && normVendor !== startEntry.vendor) {
      // Different vendor — replace entirely (don't inherit mismatched model)
      merged.vendor = normVendor;
      if (model)  merged.model  = model;  else delete merged.model;
      if (effort) merged.effort = effort; else delete merged.effort;
      delete merged.account_id;
      delete merged.codex_home;
    } else {
      // Same vendor (or no vendor override) — merge fields
      if (model)  merged.model  = model;
      if (effort) merged.effort = effort;
    }
    chain[tier] = merged;
    overrideApplied = { tier, vendor: normVendor, model: model || null, effort: effort || null };
  }

  // Effective chain starts at tier
  const effectiveChain = chain.slice(tier);
  return { effectiveChain, overrideApplied };
}

// ─── aa_delegate (chain fallback loop) ───────────────────────────────────────
export async function operatingPlan(args, { quotaProvider = liveQuotaProvider, root = PM_STATE_DIR, leases = accountLeases, agents = CONFIG.agents } = {}) {
  const session = resolvePmSession(root, args.pm_session_id);
  if (!session?.enabled || !session.operating_model) return { status: 'unavailable', reason: 'active operating-model session required' };
  const availability = Object.fromEntries((getQuotaStatus({}).agents || []).map(item => [item.agent, item]));
  let telemetry;
  try { telemetry = quotaProvider ? await quotaProvider() : {}; } catch { telemetry = {}; }
  return planWorkers({ agents, current: session.active_account,
    telemetry, availability, contract: session.checkpoint?.requirements,
    locks: leases.snapshot() });
}

function persistEmptySchedule(taskId, cwd, agent, managedRoute, overrideApplied, schedule) {
  const result = {
    status: 'WAITING_FOR_SUCCESSOR', operating_route: managedRoute, verdict: null, task_id: taskId,
    agent, vendor_used: null, account_id_used: null, account_pool: null,
    model_used: null, requested_model: null, resolved_model: null, model_resolution: null,
    executed: false, executed_model: null, executed_account: null,
    final_attempt_status: 'WAITING_FOR_SUCCESSOR', skipped_all: true, effort_used: null,
    override_applied: overrideApplied, effective_chain: [], candidate_exclusions: schedule.exclusions,
    chain_attempts: [], next_retry_at: null,
  };
  const persisted = updateTaskState(taskId, current => isKillProtected(current)
    ? current
    : { ...current, status: result.status, cwd, agent, phase: 'COMPLETED',
        created_ts: current.created_ts || new Date().toISOString(),
        updated_ts: new Date().toISOString(), ended_ts: new Date().toISOString(),
        result, chain_attempts: [] });
  return isKillProtected(persisted) ? (persisted.result || { status: persisted.status, task_id: taskId }) : result;
}

export async function delegateTask(args) {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };
  if (isPmAgent(args?.agent)) return pmRouteRequired();

  let { agent, task, cwd } = args;
  const hints = { focus_paths: args.focus_paths, verify_cmd: args.verify_cmd };
  if (!agent) return { error: 'Missing required arg: agent' };
  if (!task)  return { error: 'Missing required arg: task' };
  if (!cwd)   return { error: 'Missing required arg: cwd' };

  const def = CONFIG.agents[agent];
  if (!def) return { error: `Agent '${agent}' is not defined in config` };
  if (isAgentDisabled(def)) return { error: `Agent '${agent}' is disabled (template slot). Enable it and set a model in aa.config.jsonc before delegating.` };
  let managedRoute = null;
  let pmSession = null;
  if (args.pm_session_id) {
    const session = resolvePmSession(PM_STATE_DIR, args.pm_session_id);
    pmSession = session;
    if (!session || resolve(session.cwd) !== resolve(cwd)) return { error: 'PM session workspace mismatch' };
    const plan = await operatingPlan(args);
    managedRoute = plan.workers?.find(worker => worker.agent === agent && worker.status === 'ready');
    if (!managedRoute) return { status: 'HELD', error: 'Worker route unavailable or requirements unconfirmed', plan };
    args = { ...args, tier: managedRoute.tier, model: managedRoute.model, effort: managedRoute.effort, vendor: null };
    task += contractPrompt(session.checkpoint.requirements);
  }

  // review_only guard
  if (def.review_only) {
    log(`WARN: aa_delegate called on review_only agent '${agent}'. Proceeding with warning.`);
  }

  const gitCheck = await runProc('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'],
    { cwd, env: process.env, wallMs: 15_000, idleMs: 15_000 });
  if (gitCheck.code !== 0 || !/true/.test(gitCheck.stdout)) {
    return { error: `cwd is not a git repo: ${cwd}` };
  }

  // Build effective chain (with optional difficulty routing & overrides)
  const rawChain = (def.chain || []).filter(entry => !isEntryDisabled(entry));
  if (rawChain.length === 0) return { error: `Agent '${agent}' has no enabled chain entries.` };

  const difficultyRouting = applyDifficultyRouting(rawChain, args);
  if (difficultyRouting.error) return { error: difficultyRouting.error };
  const baseChain = difficultyRouting.chain;

  const overrideResult = buildOverriddenChain(baseChain, {
    tier:   Number(args.tier   ?? 0),
    vendor: args.vendor  || null,
    model:  args.model   || null,
    effort: args.effort  || null,
  });
  if (overrideResult.error) return { error: overrideResult.error };
  let { effectiveChain, overrideApplied } = overrideResult;
  if (!overrideApplied && difficultyRouting.applied) overrideApplied = difficultyRouting.applied;
  if (args.model) effectiveChain = effectiveChain.filter(entry => entry.model === args.model);
  if (args.vendor) effectiveChain = effectiveChain.filter(entry => entry.vendor === normalizeVendor(args.vendor));
  if (managedRoute) {
    effectiveChain = [effectiveChain[0]];
    if (managedRoute.account && !managedRoute.reserve) {
      const reserve = baseChain.find(entry => entry.account_id === managedRoute.account && isLunaModel(entry));
      if (reserve) effectiveChain.push(capTier({ ...reserve, effort: capEffort(reserve.max_effort || 'max', 'medium', reserve) }));
    }
  }
  if (args.__single_tier_only && effectiveChain.length > 0) {
    effectiveChain = [effectiveChain[0]];
  }

  STATE = ensureConfiguredAgentStates(loadState());
  let telemetry = {};
  const hasTeamcodexCandidate = Object.values(CONFIG.agents).some(candidate => candidate.chain?.some(entry => entry.vendor === 'codex' && entry.account_pool === 'teamcodex'));
  if (hasTeamcodexCandidate) {
    try { telemetry = await liveQuotaProvider(); } catch { telemetry = {}; }
  }
  const schedule = buildCandidateSchedule({
    requestedAgent: agent,
    requestedTier: Number(args.tier ?? 0),
    requestedChain: effectiveChain,
    agents: CONFIG.agents,
    state: STATE,
    telemetry,
    now: args.now ? Date.parse(args.now) : Date.now(),
    activePmAccount: pmSession?.active_account || null,
    primaryPmAccount: pmSession?.active_account || CONFIG.pm_primary_account || resolvePmPrimaryAccount(CONFIG.agents, CONFIG.teamcodex?.pm_primary_account || null),
    explicitVendor: args.vendor ? normalizeVendor(args.vendor) : null,
    explicitModel: args.model || null,
    explicitEffort: args.effort || null,
    singleTierOnly: Boolean(args.__single_tier_only),
    allowCrossProviderFailover: CONFIG?.policy?.codex_cross_provider_failover === true,
    pmAccountIds: Object.values(CONFIG.agents).filter(d => d.role === 'orchestrator' || d.role === 'pm' || d.chain?.some(e => inferPmQuotaRelation(CONFIG, e).shares_pm_quota)).flatMap(d => (d.chain || []).map(e => e.account_id)).filter(Boolean),
  });
  effectiveChain = schedule.candidates;

  // Resolve timeouts from config (0 means unlimited)
  const cfgTimeouts = CONFIG.timeouts || {};
  const timerOpts = {
    idleMs: Number(cfgTimeouts.idle_ms ?? IDLE_MS),
    wallMs: Number(cfgTimeouts.attempt_ms ?? cfgTimeouts.hard_ms ?? MAX_WALL_MS),
  };

  const taskId = args.__task_id || newTaskId();
  const sessionId = taskId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (effectiveChain.length === 0) return persistEmptySchedule(taskId, cwd, agent, managedRoute, overrideApplied, schedule);
  const initialState = updateTaskState(taskId, current => isKillProtected(current)
    ? current
    : {
      ...current,
      status: 'RUNNING', cwd, agent,
      controller_pid: current.controller_pid || process.pid,
      created_ts: current.created_ts || new Date().toISOString(),
      phase: current.phase || 'RUNNING_AGENT',
      heartbeat_ts: current.heartbeat_ts || new Date().toISOString(),
      updated_ts: new Date().toISOString(),
      attempts: 0, chain_attempts: [],
    });
  if (isKillProtected(initialState)) return initialState.result || { status: initialState.status, task_id: taskId };

  const started = Date.now();
  const chainAttempts = [];
  let last = null;
  let lastActualEntryOut = null;
  let tosBrakeActive = false;
  let lastConsumerOAuthFailure = null;
  let continuation = null;
  let timeoutRetriesUsed = 0;
  let transientRetriesUsed = 0;
  const canReceiveContinuation = (entry, sourceAccount, sourceFamily) => entry?.vendor === 'antigravity'
    || (entry?.vendor === 'codex' && entry.account_pool === 'teamcodex' && entry.account_id
      && (entry.account_id !== sourceAccount || modelFamily(entry) !== sourceFamily));

  for (let i = 0; i < effectiveChain.length; i++) {
    const entry = effectiveChain[i];
    const candidateAgent = entry.candidate_agent || agent;
    const globalTierIdx = entry.candidate_tier ?? (Number(args.tier ?? 0) + i);
    const routeId = `${candidateAgent}:${globalTierIdx}`;
    log(`chain[${globalTierIdx}] ${candidateAgent} vendor=${entry.vendor} model=${entry.model || '(default)'}`);
    const policyBlock = consumerFallbackBlock(entry, tosBrakeActive, lastConsumerOAuthFailure, CONFIG);
    if (policyBlock) {
      chainAttempts.push({
        tier_index: globalTierIdx, source_agent: candidateAgent, source_tier: globalTierIdx,
        successor_order: entry.successor_order ?? i, candidate_origin: entry.candidate_origin || 'requested_chain',
        vendor: entry.vendor, account_id: entry.account_id || null, account_pool: entry.account_pool || null,
        model: entry.model || null, effort: entry.effort || null,
        skipped: true, process_started: false, status: 'BLOCKED_POLICY',
        verdict: policyBlock,
        exit_reason: policyBlock === 'BLOCKED_TOS_BRAKE' ? 'ToS brake blocks Antigravity OAuth retries' : 'Policy blocks rotation between Antigravity OAuth accounts',
      });
      continue;
    }
    const now = args.now ? new Date(args.now) : (process.env.AA_NOW ? new Date(process.env.AA_NOW) : new Date());
    if (isSunset(entry, now)) {
      const verdict = 'SUNSET';
      const status = 'SUNSET';
      const exitReason = `Tier sunset_after '${entry.sunset_after}' reached at ${now.toISOString()}`;
      const out = {
        result: { code: -1, stdout: '', stderr: exitReason, timedOut: false, idleTimedOut: false, ms: 0 },
        worktree: null,
        branch: null,
        verdict: { verdict, reason: exitReason, reset_hint: null },
        diffInfo: { diff: '', files: [] },
        rawTail: exitReason,
        baseCommit: null,
        escaped: false,
        escapeDetail: null,
      };
      chainAttempts.push({
        tier_index: globalTierIdx,
        vendor: entry.vendor,
        account_id: entry.account_id || null,
        account_pool: entry.account_pool || null,
        model: entry.model || null,
        effort: entry.effort || null,
        status,
        verdict,
        exit_reason: exitReason,
        reset_hint: null,
        worktree: null,
        branch: null,
        escaped: false,
        escape_detail: null,
      });
      last = { taskId, status, verdict, entry, out, agent: candidateAgent };
      updateState(state => {
        updateAgentState(candidateAgent, entry, verdict, null, state, exitReason);
      });
      chainAttempts.at(-1).process_started = false;
      log(`chain[${globalTierIdx}] ${agent} sunset_after reached, stopping chain without fallback`);
      break;
    }

    const knownState = freshRouteAvailability(candidateAgent, entry, now.getTime());
    if (shouldSkipKnownState(knownState, now)) {
      const verdict = knownState.state === 'QUARANTINED' ? 'TOS_RECERT_REQUIRED'
        : knownState.state === 'DEAD' ? 'DEAD' : knownState.state === 'SUNSET' ? 'SUNSET' : 'QUOTA_EXHAUSTED';
      if (verdict === 'TOS_RECERT_REQUIRED') tosBrakeActive = true;
      if (isConsumerOAuthFailure(entry, verdict)) lastConsumerOAuthFailure = { entry, verdict };
      const status = verdictToStatus(verdict);
      const skippedContinuation = continuation
        && canReceiveContinuation(entry, continuation.accountId, continuation.family)
        && resolve(continuation.worktree) !== resolve(cwd)
        ? continuation
        : null;
      continuation = skippedContinuation;
      const preservedDiff = skippedContinuation
        ? await computeDiff(skippedContinuation.worktree, skippedContinuation.baseCommit)
        : { diff: '', files: [] };
      const out = {
        result: { code: -1, stdout: '', stderr: `Skipped known ${knownState.state} tier`, timedOut: false, idleTimedOut: false, ms: 0 },
        worktree: skippedContinuation?.worktree || null,
        branch: skippedContinuation?.branch || null,
        verdict: { verdict, reason: `known ${knownState.state} state; tier not launched`, reset_hint: knownState.reset_eta || null },
        diffInfo: preservedDiff,
        rawTail: '',
        baseCommit: skippedContinuation?.baseCommit || null,
        escaped: false,
        escapeDetail: null,
      };
      chainAttempts.push({
        tier_index: globalTierIdx,
        source_agent: candidateAgent,
        source_tier: globalTierIdx,
        successor_order: entry.successor_order ?? i,
        candidate_origin: entry.candidate_origin || 'requested_chain',
        vendor: entry.vendor,
        account_id: entry.account_id || null,
        account_pool: entry.account_pool || null,
        model: entry.model || null,
        effort: entry.effort || null,
        status,
        verdict,
        exit_reason: out.verdict.reason,
        reset_hint: out.verdict.reset_hint,
        worktree: skippedContinuation?.worktree || null,
        branch: skippedContinuation?.branch || null,
        escaped: false,
        escape_detail: null,
        skipped: true,
        ...(skippedContinuation ? {
          continuation_role: 'successor',
          continuation_from_tier: skippedContinuation.tierIndex,
          continuation_owner_from: skippedContinuation.accountId,
          continuation_owner_to: entry.account_id,
          continuation_same_worktree: true,
          source_process_terminated: skippedContinuation.sourceProcessTerminated,
          continuation_generation: skippedContinuation.generation,
        } : {}),
      });
      chainAttempts.at(-1).process_started = false;
      last = { taskId, status, verdict, entry, out, agent: candidateAgent };
      log(`skip unavailable chain[${globalTierIdx}], trying next tier`);
      continue;
    }
    const providerState = updateTaskState(taskId, current => isKillProtected(current)
      ? current
      : {
        ...current,
        phase: 'RUNNING_PROVIDER',
        active_vendor: entry.vendor,
        active_account_id: entry.account_id || null,
        active_model: entry.model || null,
        active_effort: entry.effort || null,
        heartbeat_ts: new Date().toISOString(),
        updated_ts: new Date().toISOString(),
      });
    if (isKillProtected(providerState)) return providerState.result || { status: providerState.status, task_id: taskId };

    const lockInfo = resolveAccountLockKey(entry, candidateAgent);
    if (lockInfo.fallback) log(`warning: ${candidateAgent} has no account_id; using lock '${lockInfo.key}'`);
    {
      const lockOk = tryLockAccountId(lockInfo.key, taskId);
      if (!lockOk) {
        const verdict = 'ACCOUNT_LOCKED';
        const status = 'ACCOUNT_LOCKED';
        const exitReason = `Account '${lockInfo.key}' is locked by another running task`;
        const out = {
          result: { code: -1, stdout: '', stderr: exitReason, timedOut: false, idleTimedOut: false, ms: 0 },
          worktree: null,
          branch: null,
          verdict: { verdict, reason: exitReason, reset_hint: null },
          diffInfo: { diff: '', files: [] },
          rawTail: exitReason,
          baseCommit: null,
          escaped: false,
          escapeDetail: null,
        };
        const chainAttempt = {
          tier_index: globalTierIdx,
          source_agent: candidateAgent,
          source_tier: globalTierIdx,
          successor_order: entry.successor_order ?? i,
          candidate_origin: entry.candidate_origin || 'requested_chain',
          vendor: entry.vendor,
          account_id: entry.account_id || null,
          account_pool: entry.account_pool || null,
          model: entry.model || null,
          effort: entry.effort || null,
          status,
          verdict,
          exit_reason: exitReason,
          reset_hint: null,
          worktree: null,
          branch: null,
          escaped: false,
          escape_detail: null,
        };
        chainAttempts.push(chainAttempt);
        chainAttempt.process_started = false;
        last = { taskId, status, verdict, entry, out, agent: candidateAgent };
        log(`chain[${globalTierIdx}] ${candidateAgent} account '${lockInfo.key}' is locked`);
        const willFailover = i < effectiveChain.length - 1;
        updateState(state => {
          const current = state.tasks[taskId] || {};
          const terminal = isKillProtected(current);
          if (terminal) return;
          state.tasks[taskId] = {
            ...current,
            status: terminal ? current.status : (willFailover ? 'RUNNING' : status),
            attempts: chainAttempts.length,
            chain_attempts: chainAttempts,
            ended_ts: terminal ? current.ended_ts : (willFailover ? undefined : new Date().toISOString()),
          };
        });
        if (willFailover) continue;
        break;
      }
    }

    if (shouldSkipKnownState(freshRouteAvailability(candidateAgent, entry, now.getTime()), now)) {
      unlockAccountId(lockInfo.key, taskId);
      i--;
      continue;
    }

    const continuingHere = continuation
      && canReceiveContinuation(entry, continuation.accountId, continuation.family)
      && resolve(continuation.worktree) !== resolve(cwd)
      ? continuation
      : null;
    continuation = null;
    let out;
    try {
      if (continuingHere) {
        if (!(await continuationSourceMatches(continuingHere))) {
          out = {
            result: { code: -1, stdout: '', stderr: 'CONTINUATION_BASE_MISMATCH', timedOut: false, idleTimedOut: false, ms: 0 },
            worktree: continuingHere.worktree, branch: continuingHere.branch,
            verdict: { verdict: 'FAILED', reason: 'CONTINUATION_BASE_MISMATCH', reset_hint: null },
            diffInfo: await computeDiff(continuingHere.worktree, continuingHere.baseCommit), rawTail: 'CONTINUATION_BASE_MISMATCH',
            baseCommit: continuingHere.baseCommit, escaped: false, escapeDetail: null, process_started: false,
          };
        } else {
          out = await dispatchChainEntry(entry, candidateAgent, task, cwd, sessionId, timerOpts, continuingHere, hints);
        }
      } else {
        out = await dispatchChainEntry(entry, candidateAgent, task, cwd, sessionId, timerOpts, null, hints);
      }
      if (out?.process_started && ['QUOTA_EXHAUSTED', 'RATE_LIMITED'].includes(out.verdict.verdict)
        && Number.isInteger(out.result.code) && !out.result.timedOut && !out.result.idleTimedOut && out.worktree && out.baseCommit && !out.escaped) {
        out.sourceSnapshot = await captureContinuationSource(out.worktree, out.baseCommit);
      }
    } finally {
      try {
        if (out) updateState(state => {
          updateAgentState(candidateAgent, entry, out.verdict.verdict, out.verdict.reset_hint, state, out.verdict.reason);
          const personal = state.agents[accountStateKey(candidateAgent, entry)];
          if (personal) personal.health_managed = out.process_started === true;
          recordHealth(state, { entry, scope: out.verdict.quota_scope, routeId, verdict: out.verdict.verdict,
            resetHint: out.verdict.reset_hint, reason: out.verdict.reason, processStarted: out.process_started === true });
        });
      } finally {
        unlockAccountId(lockInfo.key, taskId);
      }
    }
    const verdict = out.verdict.verdict;
    if (verdict === 'TOS_RECERT_REQUIRED') tosBrakeActive = true;
    if (isConsumerOAuthFailure(entry, verdict)) lastConsumerOAuthFailure = { entry, verdict };
    const status = verdictToStatus(verdict);

    const chainAttempt = {
      tier_index: globalTierIdx,
      source_agent: candidateAgent,
      source_tier: globalTierIdx,
      successor_order: entry.successor_order ?? i,
      candidate_origin: entry.candidate_origin || 'requested_chain',
      vendor: entry.vendor,
      account_id: entry.account_id || null,
      account_pool: entry.account_pool || null,
      ...modelResultFields(entry, out, { chain: true }),
      effort: entry.effort || null,
      status,
      verdict,
      exit_reason: out.verdict.reason,
      reset_hint: out.verdict.reset_hint,
      worktree: out.worktree,
      branch: out.branch,
      escaped: out.escaped,
      escape_detail: out.escapeDetail,
      ...(continuingHere ? {
        continuation_role: 'successor',
        continuation_from_tier: continuingHere.tierIndex,
        continuation_owner_from: continuingHere.accountId,
        continuation_owner_to: entry.account_id,
        continuation_same_worktree: Boolean(out.worktree) && resolve(out.worktree) === resolve(continuingHere.worktree),
        source_process_terminated: continuingHere.sourceProcessTerminated,
        continuation_generation: continuingHere.generation,
      } : {}),
    };
    chainAttempt.process_started = out.process_started === true;
    chainAttempts.push(chainAttempt);

    const nextEntry = effectiveChain[i + 1];
    const failoverDecision = canFailoverAttempt({ verdict, nextEntry: nextEntry || null, timeoutRetriesUsed, transientRetriesUsed, policy: CONFIG?.policy || {}, managedRoute: Boolean(managedRoute) });
    const canFailover = failoverDecision.allow;
    if (!canFailover && shouldFailover(verdict)) chainAttempt.failover_blocked_reason = failoverDecision.reason;
    const willFailover = canFailover && i < effectiveChain.length - 1;
    if (willFailover && verdict === 'TIMEOUT') timeoutRetriesUsed++;
    if (willFailover && verdict === 'TRANSIENT') transientRetriesUsed++;
    updateState(state => {
      const current = state.tasks[taskId] || {};
      const terminal = isKillProtected(current);
      if (terminal) return;
      state.tasks[taskId] = {
        ...current,
        status: terminal ? current.status : (willFailover ? 'RUNNING' : status),
        worktree: out.worktree,
        branch: out.branch,
        attempts: chainAttempts.length,
        chain_attempts: chainAttempts,
        ended_ts: terminal ? current.ended_ts : (willFailover ? undefined : new Date().toISOString()),
      };
    });

    last = { taskId, status, verdict, entry, out, agent: candidateAgent };
    if (chainAttempt.process_started) lastActualEntryOut = { entry, out };

    const sourceProcessTerminated = Number.isInteger(out.result.code)
      && !out.result.timedOut
      && !out.result.idleTimedOut;
    const canContinueQuota = willFailover && ['QUOTA_EXHAUSTED', 'RATE_LIMITED'].includes(verdict)
      && sourceProcessTerminated
      && !out.escaped
      && out.worktree
      && out.branch
      && out.baseCommit
      && resolve(out.worktree) !== resolve(cwd)
      && entry.vendor === 'codex'
      && entry.account_pool === 'teamcodex'
      && canReceiveContinuation(nextEntry, entry.account_id, modelFamily(entry))
      && !isSunset(nextEntry, now)
      && !consumerFallbackBlock(nextEntry, tosBrakeActive, lastConsumerOAuthFailure, CONFIG);
    if (canContinueQuota) {
      Object.assign(chainAttempt, {
        continuation_role: 'source',
        continuation_to_tier: globalTierIdx + 1,
        continuation_owner_from: entry.account_id,
        continuation_owner_to: nextEntry.account_id,
        source_process_terminated: true,
        continuation_generation: (continuingHere?.generation || 0) + 1,
      });
      const sourceSnapshot = out.sourceSnapshot;
      chainAttempt.source_snapshot = sourceSnapshot;
      continuation = {
        snapshot: sourceSnapshot,
        verdict,
        worktree: out.worktree,
        branch: out.branch,
        baseCommit: out.baseCommit,
        files: out.diffInfo.files,
        tierIndex: globalTierIdx,
        accountId: entry.account_id,
        model: entry.model || null,
        family: modelFamily(entry),
        generation: (continuingHere?.generation || 0) + 1,
        sourceProcessTerminated: true,
      };
    }

    if (!canFailover) break;
    if (i < effectiveChain.length - 1) {
      log(`failover: ${verdict} on chain[${globalTierIdx}], trying chain[${globalTierIdx + 1}]`);
    }
  }

  if (!last) return { error: 'No chain entries available.' };

  const { out: terminalOut, status: terminalStatus, verdict: terminalVerdict, entry } = last;
  const out = !terminalOut.worktree && lastActualEntryOut ? lastActualEntryOut.out : terminalOut;
  const waitable = ['QUOTA_EXHAUSTED', 'RATE_LIMITED', 'ACCOUNT_LOCKED', 'DEAD'].includes(terminalVerdict)
    && chainAttempts.every(attempt => attempt.skipped || ['QUOTA_EXHAUSTED', 'RATE_LIMITED', 'ACCOUNT_LOCKED', 'DEAD'].includes(attempt.verdict));
  const status = waitable ? 'WAITING_FOR_SUCCESSOR' : terminalStatus;
  const preFinalState = updateTaskState(taskId, current => isKillProtected(current)
    ? current
    : { ...current, phase: 'FINALIZING', heartbeat_ts: new Date().toISOString(), updated_ts: new Date().toISOString() });
  if (isKillProtected(preFinalState)) return preFinalState.result || { status: preFinalState.status, task_id: taskId };
  const escapedAttempts = chainAttempts.filter(attempt => attempt.escaped);
  const escaped = escapedAttempts.length > 0;
  const escapeDetail = escapedAttempts.map(attempt => attempt.escape_detail).filter(Boolean).join(' ');
  const autoCommit = await autoCommitIfNeeded(out.worktree, out.baseCommit, status);
  const fileDiff = await summarizeDiff(out.worktree, out.baseCommit);
  const candidateCommit = out.worktree
    ? await runGit(out.worktree, ['rev-parse', 'HEAD'])
    : null;
  const lastAttempt = chainAttempts.at(-1);
  const executedFinal = chainAttempts.some(a => a.process_started === true);
  const identityEntry = lastActualEntryOut?.entry || null;
  const finalModelFields = lastActualEntryOut ? modelResultFields(lastActualEntryOut.entry, lastActualEntryOut.out) : { model_used: null, requested_model: null, resolved_model: null, model_resolution: null };
  const authorIdentity = reviewIdentity(identityEntry ? { ...identityEntry, model: finalModelFields.model_used } : {});
  const recover_cmd  = out.worktree
    ? `node "${join(HERE, 'bridge', 'tools', 'aa-recover.mjs')}" --worktree "${out.worktree}" --dest "${cwd}" --apply`
    : null;
  const merge_cmd    = recover_cmd;
  const discard_cmd  = out.worktree && out.branch
    ? `git worktree remove "${out.worktree}" --force ; git -C "${cwd}" branch -D ${out.branch}`
    : null;

  const result = {
    status,
    operating_route: managedRoute,
    aggregation_status: 'QA_PENDING',
    verdict: terminalVerdict,
    task_id: taskId,
    agent,
    vendor_used: identityEntry?.vendor || null,
    account_id_used: identityEntry?.account_id || null,
    account_pool: identityEntry?.account_pool || null,
    ...finalModelFields,
    executed: executedFinal,
    executed_model: finalModelFields.model_used,
    executed_account: identityEntry?.account_id || null,
    final_attempt_status: lastAttempt?.status === 'BLOCKED_POLICY' ? status : lastAttempt?.skipped ? 'SKIPPED_KNOWN_STATE' : status,
    skipped_all: chainAttempts.length > 0 && chainAttempts.every(a => a.skipped === true || a.verdict === 'SUNSET' || a.verdict === 'ACCOUNT_LOCKED'),
    effort_used: identityEntry?.effort || null,
    override_applied: overrideApplied,
    effective_chain: publicChain(effectiveChain).map((e, i) => ({ tier_index: e.candidate_tier ?? (Number(args.tier ?? 0) + i), ...e })),
    candidate_exclusions: schedule.exclusions,
    next_retry_at: status === 'WAITING_FOR_SUCCESSOR'
      ? nextRetryAt(effectiveChain.map(candidate => applicableHealth(loadState(), candidate)))
      : null,
    review_only_warning: def.review_only
      ? `WARNING: agent '${agent}' is marked review_only. Source-modification tasks should not be delegated here.`
      : undefined,
    worktree: out.worktree,
    branch: out.branch,
    files_changed: out.diffInfo.files,
    file_diff: autoCommit.fileDiff ?? fileDiff.stat,
    file_diff_warning: fileDiff.warning || undefined,
    auto_commit_warning: autoCommit.warning || undefined,
    committed_by: autoCommit.committedBy,
    escaped,
    escape_detail: escapeDetail || null,
    merge_cmd,
    recover_cmd,
    discard_cmd,
    chain_attempts: chainAttempts,
    exit_code: out.result.code,
    exit_reason: out.verdict.reason,
    duration_ms: Date.now() - started,
    raw_tail: out.rawTail,
    note: `${escaped ? 'WARNING: 격리 이탈 감지: 코더 실행 중 dest main 이 변경됨. ' : ''}${status === 'SUCCESS'
      ? 'Task completed. Review file_diff, then run merge_cmd (aa-recover) to keep isolated changes.'
      : status === 'WAITING_FOR_SUCCESSOR'
        ? 'No eligible successor remained after one bounded pass. Partial work and retry evidence are preserved.'
        : chainAttempts.length > 1
        ? `All ${chainAttempts.length} chain tiers failed. See chain_attempts for details.`
        : 'Task failed. Inspect raw_tail and exit_reason for details.'}`,
  };
  const finalizedTask = updateTaskState(taskId, current => isKillProtected(current)
    ? current
    : {
      ...current,
      status: result.status,
      phase: 'COMPLETED',
      ended_ts: new Date().toISOString(),
      updated_ts: new Date().toISOString(),
      result,
      base_sha: out.baseCommit || null,
      candidate_sha: candidateCommit?.code === 0 ? candidateCommit.stdout.trim() : null,
      author_agent: last?.agent || agent || null,
      author_account: identityEntry?.account_id || null,
      author_vendor: identityEntry?.vendor || null,
      author_backend: authorIdentity.backend,
      author_family: authorIdentity.family,
      author_model: authorIdentity.model || finalModelFields.model_used,
      author_requested_model: finalModelFields.requested_model,
      author_model_resolution: finalModelFields.model_resolution,
    });
  if (isKillProtected(finalizedTask)) {
    return finalizedTask.result || { status: finalizedTask.status, task_id: taskId };
  }
  try {
    recordTaskHandoff(cwd, {
      task_id: taskId, status: result.status, agent: last?.agent || agent,
      vendor: result.vendor_used, model: result.model_used, worktree: result.worktree, branch: result.branch,
      candidate_sha: candidateCommit?.code === 0 ? candidateCommit.stdout.trim() : null,
      summary: result.note,
    });
  } catch {}
  return result;
}

function validateBatchShape(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('tasks must be a non-empty array');
  }
  if (tasks.length > 4) {
    throw new Error('tasks may contain at most 4 items');
  }
}

function validateDistinctAgents(tasks, toolName) {
  const agents = new Set();
  for (const task of tasks) {
    const agent = task?.agent;
    if (agents.has(agent)) {
      throw new Error(`Duplicate agent '${agent}' is not allowed in ${toolName}`);
    }
    agents.add(agent);
  }
}

function validateWorkerTaskArgs(args) {
  if (CONFIG_ERROR) throw new Error(CONFIG_ERROR);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Each task must be an object');
  if (!args.agent) throw new Error('Missing required arg: agent');
  if (!args.task) throw new Error('Missing required arg: task');
  if (!args.cwd) throw new Error('Missing required arg: cwd');
  const def = CONFIG.agents[args.agent];
  if (!def) throw new Error(`Agent '${args.agent}' is not defined in config`);
  if (isPmAgent(args.agent, def)) return pmRouteRequired();
  if (isAgentDisabled(def)) throw new Error(`Agent '${args.agent}' is disabled (template slot).`);
  const activeChain = (def.chain || []).filter(entry => !isEntryDisabled(entry));
  const diffRes = applyDifficultyRouting(activeChain, args);
  if (diffRes.error) throw new Error(diffRes.error);
  const override = buildOverriddenChain(diffRes.chain, {
    tier: Number(args.tier ?? 0),
    vendor: args.vendor || null,
    model: args.model || null,
    effort: args.effort || null,
  });
  if (override.error) throw new Error(override.error);
  return null;
}

function preflightBatch(tasks, toolName) {
  validateBatchShape(tasks);
  validateDistinctAgents(tasks, toolName);
  let routeError = null;
  for (const task of tasks) {
    const taskRouteError = validateWorkerTaskArgs(task);
    if (!routeError && taskRouteError) routeError = taskRouteError;
  }
  if (!routeError) {
    findDuplicateAccounts(tasks, task => {
      const def = CONFIG.agents[task.agent];
      const activeChain = (def.chain || []).filter(entry => !isEntryDisabled(entry));
      const diffRes = applyDifficultyRouting(activeChain, task);
      const override = buildOverriddenChain(diffRes.chain, {
        tier: Number(task.tier ?? 0),
        vendor: task.vendor || null,
        model: task.model || null,
        effort: task.effort || null,
      });
      return override.effectiveChain?.[0] || null;
    }, toolName);
  }
  return routeError;
}

export function validateDispatchBatch(tasks) {
  const routeError = preflightBatch(tasks, 'aa_dispatch');
  if (routeError) throw Object.assign(new Error(routeError.error), routeError);
}

export function validateManyTasks(tasks) {
  const routeError = preflightBatch(tasks, 'aa_delegate_many');
  if (routeError) throw Object.assign(new Error(routeError.error), routeError);
}

async function delegateManyTasks(args) {
  const tasks = args?.tasks;
  const routeError = preflightBatch(tasks, 'aa_delegate_many');
  if (routeError) return routeError;
  const settled = await Promise.allSettled(tasks.map(task => delegateTask(task)));
  return settled.map((outcome, index) => outcome.status === 'fulfilled'
    ? { index, ok: true, result: outcome.value }
    : { index, ok: false, error: String(outcome.reason?.message || outcome.reason) });
}

// Reserve is a transport/control surface, never the coder pipeline.
export { reserveRelay as reserve_delegate, reserveRelay as reserveDelegate, reserveRelay as reserve_relay } from './pm-relay/control.mjs';

// ─── Non-blocking dispatch lifecycle ─────────────────────────────────────────
function validateDispatchTaskArgs(args, steerableDefault = false) {
  const routeError = validateWorkerTaskArgs(args);
  if (routeError) throw Object.assign(new Error(routeError.error), routeError);
  if (args.pm_session_id && Boolean(args.steerable ?? steerableDefault)) {
    throw new Error('Managed PM dispatch requires the isolated worker/QA path; steerable dispatch is unavailable');
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function isKillProtected(task) {
  return task.status === 'KILLED' || task.status === 'INTERRUPTED' || task.phase === 'KILLING';
}

function startBackgroundTask(args) {
  const taskId = `${newTaskId()}_${process.pid}`;
  const createdTs = new Date().toISOString();
  updateTaskState(taskId, {
    status: 'RUNNING',
    phase: 'QUEUED',
    controller_pid: process.pid,
    heartbeat_ts: createdTs,
    active_vendor: null,
    active_model: null,
    active_effort: null,
    cwd: args.cwd,
    agent: args.agent,
    created_ts: createdTs,
    updated_ts: createdTs,
    attempts: 0,
    chain_attempts: [],
    dispatch_args: args,
  });

  let child;
  try {
    child = spawn(process.execPath, [SHIM_PATH, '--aa-background', taskId], {
      cwd: HERE,
      env: process.env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch (e) {
    const result = { error: `Failed to start background process: ${e.message}` };
    updateTaskState(taskId, { status: 'FAILED', phase: 'COMPLETED', ended_ts: new Date().toISOString(), updated_ts: new Date().toISOString(), result });
    throw e;
  }

  if (!child.pid) {
    const result = { error: 'Failed to start background process: no pid returned' };
    updateTaskState(taskId, { status: 'FAILED', phase: 'COMPLETED', ended_ts: new Date().toISOString(), updated_ts: new Date().toISOString(), result });
    throw new Error(result.error);
  }
  updateTaskState(taskId, { pid: child.pid });
  return { task_id: taskId, agent: args.agent, status: 'RUNNING' };
}

// ─── Codex App-Server Adapter Dynamic Loader ──────────────────────────────────
async function loadCodexAppServerAdapter() {
  try {
    const mod = await importAdapter('./adapters/codex-appserver.mjs');
    return { ok: true, adapter: mod };
  } catch (e) {
    return { ok: false, error: `Failed to load codex-appserver adapter: ${e.message}` };
  }
}

function getStartTierVendor(task) {
  if (task.vendor) return normalizeVendor(task.vendor);
  const def = CONFIG?.agents?.[task.agent];
  if (!def) return null;
  const tierIdx = Number(task.tier ?? 0);
  const startEntry = (def.chain || [])[tierIdx];
  return startEntry ? normalizeVendor(startEntry.vendor) : null;
}

async function startSteerableTask(task) {
  const { ok, adapter, error } = await loadCodexAppServerAdapter();
  if (!ok) throw new Error(error);
  if (typeof adapter.startThread !== 'function' || typeof adapter.startTurn !== 'function') {
    throw new Error('Adapter missing startThread or startTurn export');
  }

  const def = CONFIG.agents[task.agent];
  const tierIdx = Number(task.tier ?? 0);
  const startEntry = (def.chain || [])[tierIdx] || {};

  if (typeof adapter.startDaemon !== 'function') {
    throw new Error('Adapter missing startDaemon export');
  }
  await adapter.startDaemon({
    codexHome: startEntry.codex_home || null,
    accountPool: startEntry.account_pool || null,
    accountId: startEntry.account_id || null,
    teamcodex: CONFIG?.teamcodex || null,
  });

  const threadRes = await adapter.startThread({
    cwd: task.cwd,
    model: task.model || startEntry.model,
    effort: task.effort || startEntry.effort,
  });
  const threadId = threadRes?.threadId || threadRes?.thread_id;
  if (!threadId) throw new Error('startThread failed to return threadId');

  const executionHints = composeExecutionHints({ focus_paths: task.focus_paths, verify_cmd: task.verify_cmd });
  const turnPrompt = executionHints ? `${executionHints}\n\n${task.task}` : task.task;
  const turnRes = await adapter.startTurn(threadId, turnPrompt);
  const turnId = turnRes?.turnId || turnRes?.turn_id;
  if (!turnId) throw new Error('startTurn failed to return turnId');

  const taskId = `${newTaskId()}_${process.pid}`;
  const createdTs = new Date().toISOString();
  updateTaskState(taskId, {
    status: 'RUNNING',
    phase: 'QUEUED',
    controller_pid: process.pid,
    heartbeat_ts: createdTs,
    active_vendor: startEntry.vendor || 'codex',
    active_account_id: startEntry.account_id || null,
    active_model: task.model || startEntry.model || null,
    active_effort: task.effort || startEntry.effort || null,
    cwd: task.cwd,
    agent: task.agent,
    created_ts: createdTs,
    updated_ts: createdTs,
    attempts: 0,
    chain_attempts: [],
    dispatch_args: task,
    steerable: true,
    thread_id: threadId,
    turn_id: turnId,
  });

  let child;
  try {
    child = spawn(process.execPath, [SHIM_PATH, '--aa-background', taskId], {
      cwd: HERE,
      env: process.env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch (e) {
    const result = { error: `Failed to start background process: ${e.message}` };
    updateTaskState(taskId, { status: 'FAILED', phase: 'COMPLETED', ended_ts: new Date().toISOString(), updated_ts: new Date().toISOString(), result });
    throw e;
  }

  if (!child.pid) {
    const result = { error: 'Failed to start background process: no pid returned' };
    updateTaskState(taskId, { status: 'FAILED', phase: 'COMPLETED', ended_ts: new Date().toISOString(), updated_ts: new Date().toISOString(), result });
    throw new Error(result.error);
  }
  updateTaskState(taskId, { pid: child.pid });

  return {
    task_id: taskId,
    agent: task.agent,
    status: 'RUNNING',
    steerable: true,
    thread_id: threadId,
    turn_id: turnId,
  };
}

async function steerTask(args) {
  const { task_id: taskId, message } = args || {};
  if (!taskId || !message) {
    return { ok: false, reason: 'Missing required task_id or message' };
  }
  const state = loadState();
  const task = state.tasks?.[taskId];
  if (!task) {
    return { ok: false, reason: `Unknown task_id: ${taskId}` };
  }
  if (!task.steerable || !task.thread_id || !task.turn_id) {
    return { ok: false, reason: 'not steerable' };
  }

  const { ok, adapter, error } = await loadCodexAppServerAdapter();
  if (!ok) {
    return { ok: false, reason: error };
  }
  if (typeof adapter.steerTurn !== 'function') {
    return { ok: false, reason: 'Adapter does not export steerTurn' };
  }

  try {
    const res = await adapter.steerTurn(task.thread_id, task.turn_id, message);
    if (res && res.ok) {
      return { ok: true };
    }
    return { ok: false, reason: res?.reason || 'steerTurn failed' };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

async function interruptTask(args) {
  const { task_id: taskId } = args || {};
  if (!taskId) {
    return { ok: false, reason: 'Missing required task_id' };
  }
  const state = loadState();
  const task = state.tasks?.[taskId];
  if (!task) {
    return { ok: false, reason: `Unknown task_id: ${taskId}` };
  }
  if (!task.steerable || !task.thread_id || !task.turn_id) {
    return { ok: false, reason: 'not steerable' };
  }

  const { ok, adapter, error } = await loadCodexAppServerAdapter();
  if (!ok) {
    return { ok: false, reason: error };
  }
  if (typeof adapter.interruptTurn !== 'function') {
    return { ok: false, reason: 'Adapter does not export interruptTurn' };
  }

  try {
    const res = await adapter.interruptTurn(task.thread_id, task.turn_id);
    updateTaskState(taskId, {
      status: 'INTERRUPTED',
      phase: 'INTERRUPTED',
      ended_ts: new Date().toISOString(),
      updated_ts: new Date().toISOString(),
    });
    return { ok: res?.ok !== false };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

async function listThreadsTask() {
  const { ok, adapter, error } = await loadCodexAppServerAdapter();
  if (!ok) {
    return { error };
  }
  if (typeof adapter.listThreads !== 'function') {
    return { error: 'Adapter does not export listThreads' };
  }

  try {
    const threads = await adapter.listThreads();
    return threads;
  } catch (e) {
    return { error: e.message };
  }
}

async function dispatchTasks(args) {
  const many = Array.isArray(args) ? args : args?.tasks;
  const tasks = Array.isArray(many) ? many : [args];
  if (Array.isArray(many)) {
    const routeError = preflightBatch(tasks, 'aa_dispatch');
    if (routeError) return routeError;
    for (const task of tasks) validateDispatchTaskArgs(task, args?.steerable);
  } else {
    const routeError = validateWorkerTaskArgs(args);
    if (routeError) return routeError;
    validateDispatchTaskArgs(args);
  }

  const dispatched = [];
  for (const task of tasks) {
    const effectiveTask = task;
    const wantSteerable = Boolean(effectiveTask.steerable ?? args?.steerable);
    if (wantSteerable && effectiveTask.pm_session_id) throw new Error('Managed PM dispatch requires the isolated worker/QA path');
    const startVendor = getStartTierVendor(effectiveTask);

    if (wantSteerable) {
      if (startVendor !== 'codex') {
        const bg = startBackgroundTask(effectiveTask);
        dispatched.push({
          ...bg,
          steerable: false,
          reason: `Vendor '${startVendor}' does not support steerable dispatch (codex app-server required).`,
        });
      } else {
        const steerableItem = await startSteerableTask(effectiveTask);
        dispatched.push(steerableItem);
      }
    } else {
      const bg = startBackgroundTask(effectiveTask);
      dispatched.push(bg);
    }
  }

  const response = { task_ids: dispatched.map(item => item.task_id) };
  if (dispatched.length === 1) Object.assign(response, dispatched[0]);
  else response.tasks = dispatched;
  if (Array.isArray(many)) {
    const overlaps = findFocusPathOverlaps(tasks);
    if (overlaps.length > 0) {
      response.scope_overlap_warning = { message: 'Advisory: overlapping focus_paths across concurrent tasks', overlaps };
    }
  }
  return response;
}

function selectLivePmTier() {
  const status = getQuotaStatus({});
  if (!status || !Array.isArray(status.agents)) return 0;
  const byAccount = new Map(status.agents.map(item => [item.account_id, item]));
  const ordered = ['codex-1', 'codex-2', 'codex-3'];
  const selected = ordered.findIndex(accountId => {
    const item = byAccount.get(accountId);
    return item && item.state === 'AVAILABLE' && item.last_verdict !== 'QUOTA_EXHAUSTED';
  });
  return selected >= 0 ? selected : 0;
}

function elapsedMs(task) {
  const started = Date.parse(task.created_ts || '');
  if (!Number.isFinite(started)) return 0;
  const ended = Date.parse(task.ended_ts || '');
  return Math.max(0, (Number.isFinite(ended) ? ended : Date.now()) - started);
}

function taskSummary(taskId, task) {
  const heartbeatAt = Date.parse(task.heartbeat_ts || '');
  const workerPid = Number.isInteger(Number(task.pid)) && Number(task.pid) > 0 ? Number(task.pid) : null;
  const controllerPid = Number.isInteger(Number(task.controller_pid)) && Number(task.controller_pid) > 0 ? Number(task.controller_pid) : null;
  const liveness = workerPid ? (isProcessAlive(workerPid) ? 'alive' : 'dead') : 'unknown';
  return {
    task_id: taskId,
    status: task.status,
    agent: task.agent,
    elapsed_ms: elapsedMs(task),
    pid: task.pid || null,
    controller_pid: task.controller_pid || null,
    liveness,
    liveness_reason: workerPid
      ? (liveness === 'alive' ? 'worker pid is alive' : 'worker pid is not alive')
      : 'RUNNING task has no worker pid; age is not evidence of death and status is preserved',
    controller_liveness: controllerPid ? (isProcessAlive(controllerPid) ? 'alive' : 'dead') : 'unknown',
    phase: task.phase || null,
    heartbeat_ts: task.heartbeat_ts || null,
    heartbeat_age_ms: Number.isFinite(heartbeatAt) ? Math.max(0, Date.now() - heartbeatAt) : null,
    active_vendor: task.active_vendor || null,
    active_model: task.active_model || null,
    active_effort: task.active_effort || null,
    created_ts: task.created_ts || null,
  };
}

function refreshBackgroundTask(taskId) {
  let task = loadState().tasks?.[taskId];
  if (!task) return null;
  if (task.status === 'RUNNING' && task.phase !== 'KILLING' && task.pid && !isProcessAlive(task.pid)) {
    task = updateTaskState(taskId, current => {
      if (current.status !== 'RUNNING' || isKillProtected(current)) return current;
      const result = current.result || {
        status: 'FAILED',
        task_id: taskId,
        agent: current.agent,
        exit_reason: 'Background process exited before persisting a result.',
      };
      return { ...current, status: 'FAILED', phase: 'COMPLETED', ended_ts: new Date().toISOString(), updated_ts: new Date().toISOString(), result };
    });
  }
  return task;
}

function statusTasks(args = {}) {
  const requested = args.task_ids;
  if (requested !== undefined && (!Array.isArray(requested) || requested.some(id => typeof id !== 'string'))) {
    throw new Error('task_ids must be an array of strings');
  }
  const snapshot = loadState();
  const taskIds = requested || Object.entries(snapshot.tasks || {})
    .filter(([, task]) => task.status === 'RUNNING')
    .map(([taskId]) => taskId);
  return taskIds.map(taskId => {
    const task = refreshBackgroundTask(taskId);
    if (!task) throw new Error(`Unknown task_id: ${taskId}`);
    return taskSummary(taskId, task);
  });
}

function waitMs(ms) {
  return new Promise(resolveWait => setTimeout(resolveWait, ms));
}

async function collectTasks(args = {}) {
  const { task_ids: taskIds, timeout_ms: timeoutMs } = args;
  if (!Array.isArray(taskIds) || taskIds.length === 0 || taskIds.some(id => typeof id !== 'string')) {
    throw new Error('task_ids must be a non-empty array of strings');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > COLLECT_TIMEOUT_MAX_MS) {
    throw new Error(`timeout_ms must be a non-negative number no greater than ${COLLECT_TIMEOUT_MAX_MS}`);
  }
  for (const taskId of taskIds) {
    if (!loadState().tasks?.[taskId]) throw new Error(`Unknown task_id: ${taskId}`);
  }

  const deadline = Date.now() + timeoutMs;
  let tasks;
  while (true) {
    tasks = taskIds.map(taskId => [taskId, refreshBackgroundTask(taskId)]);
    if (tasks.every(([, task]) => task.status !== 'RUNNING') || Date.now() >= deadline) break;
    await waitMs(Math.min(1000, Math.max(0, deadline - Date.now())));
  }

  const done = [];
  const running = [];
  for (const [taskId, task] of tasks) {
    const item = taskSummary(taskId, task);
    if (task.status === 'RUNNING') running.push(item);
    else done.push({ ...item, result: task.result || null });
  }
  return { done, running };
}

function killTask(args = {}) {
  const taskId = args.task_id;
  if (!taskId) throw new Error('Missing required arg: task_id');
  const task = loadState().tasks?.[taskId];
  if (!task) throw new Error(`Unknown task_id: ${taskId}`);
  if (task.status !== 'RUNNING') return { task_id: taskId, status: task.status };

  const killing = updateTaskState(taskId, current => current.status === 'RUNNING'
    ? { ...current, phase: 'KILLING', kill_previous_phase: current.phase || null, updated_ts: new Date().toISOString() }
    : current);
  if (killing.status !== 'RUNNING' || killing.phase !== 'KILLING') return { task_id: taskId, status: killing.status };
  const pid = killing.pid;
  let killError = pid ? null : new Error(`Cannot terminate task process ${taskId}: missing pid`);
  try {
    if (pid && isProcessAlive(pid)) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else process.kill(-pid, 'SIGTERM');
    }
  } catch (e) {
    killError = e;
  }
  const deadline = Date.now() + 5_000;
  while (pid && isProcessAlive(pid) && Date.now() < deadline) sleepSync(50);
  if (!pid || isProcessAlive(pid)) {
    killError ||= new Error(`Failed to terminate task process ${pid}`);
    updateTaskState(taskId, current => {
      if (current.status !== 'RUNNING' || current.phase !== 'KILLING') return current;
      const { kill_previous_phase: previousPhase, ...rest } = current;
      return { ...rest, phase: previousPhase, kill_error: killError.message, updated_ts: new Date().toISOString() };
    });
    throw killError;
  }
  const killed = updateTaskState(taskId, current => {
    if (current.status !== 'RUNNING' || current.phase !== 'KILLING') return current;
    const { kill_previous_phase, ...rest } = current;
    return { ...rest, status: 'KILLED', phase: 'KILLED', ended_ts: new Date().toISOString(), updated_ts: new Date().toISOString() };
  });
  return { task_id: taskId, status: killed.status };
}

function startTaskHeartbeat(taskId) {
  const beat = () => {
    updateTaskState(taskId, current => current.status === 'RUNNING'
      ? { ...current, heartbeat_ts: new Date().toISOString(), updated_ts: new Date().toISOString() }
      : current);
  };
  beat();
  const timer = setInterval(beat, HEARTBEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export function appServerCompletionStatus(waitRes = {}) {
  if (waitRes.error) return 'FAILED';
  if (waitRes.timedOut) return 'TIMEOUT';
  if (!waitRes.completed) return 'FAILED';
  const providerStatus = String(waitRes.status || '').toLowerCase();
  if (!providerStatus || providerStatus === 'completed' || providerStatus === 'success' || providerStatus === 'succeeded') return 'SUCCESS';
  if (providerStatus === 'cancelled' || providerStatus === 'canceled') return 'CANCELLED';
  return 'FAILED';
}

async function runBackgroundTask(taskId) {
  const task = loadState().tasks?.[taskId];
  if (!task) throw new Error(`Unknown background task_id: ${taskId}`);
  const runningAgent = updateTaskState(taskId, current => isKillProtected(current)
    ? current
    : {
      ...current,
      phase: 'RUNNING_AGENT',
      heartbeat_ts: new Date().toISOString(),
      updated_ts: new Date().toISOString(),
    });
  if (isKillProtected(runningAgent)) return;
  const stopHeartbeat = startTaskHeartbeat(taskId);
  try {
    if (task.steerable && task.thread_id && task.turn_id) {
      const runningProvider = updateTaskState(taskId, current => isKillProtected(current)
        ? current
        : {
          ...current,
          phase: 'RUNNING_PROVIDER',
          heartbeat_ts: new Date().toISOString(),
          updated_ts: new Date().toISOString(),
        });
      if (isKillProtected(runningProvider)) return;
      const { ok, adapter, error } = await loadCodexAppServerAdapter();
      if (!ok) {
        updateTaskState(taskId, current => isKillProtected(current)
          ? current
          : { ...current, status: 'FAILED', phase: 'COMPLETED', ended_ts: new Date().toISOString(), updated_ts: new Date().toISOString(), result: { error } });
        return;
      }
      if (typeof adapter.waitTurn !== 'function') {
        updateTaskState(taskId, current => isKillProtected(current)
          ? current
          : { ...current, status: 'FAILED', phase: 'COMPLETED', ended_ts: new Date().toISOString(), updated_ts: new Date().toISOString(), result: { error: 'Adapter missing waitTurn export' } });
        return;
      }
      const cfgTimeouts = CONFIG?.timeouts || {};
      const wallMs = Number(cfgTimeouts.hard_ms ?? MAX_WALL_MS);
      let waitRes;
      try {
        waitRes = await adapter.waitTurn(task.thread_id, task.turn_id, wallMs);
      } catch (e) {
        waitRes = { error: e.message };
      }

      updateTaskState(taskId, current => {
        if (isKillProtected(current)) return current;
        const status = appServerCompletionStatus(waitRes);
        return {
          ...current,
          status,
          phase: 'COMPLETED',
          ended_ts: new Date().toISOString(),
          updated_ts: new Date().toISOString(),
          result: waitRes,
        };
      });
      return;
    }

    const beforeDelegate = loadState().tasks?.[taskId];
    if (beforeDelegate && isKillProtected(beforeDelegate)) return;
    let result;
    try {
      result = await delegateTask({ ...task.dispatch_args, __task_id: taskId });
    } catch (e) {
      result = { error: e.message };
    }
    if (result?.error) {
      updateTaskState(taskId, current => isKillProtected(current)
        ? current
        : { ...current, status: 'FAILED', phase: 'COMPLETED', ended_ts: new Date().toISOString(), updated_ts: new Date().toISOString(), result });
    }
  } finally {
    stopHeartbeat();
  }
}

// ─── aa_review ────────────────────────────────────────────────────────────────
// { task_id?, agent?, cwd?, worktree?, focus?, base_sha?, candidate_sha?, author_vendor?, ts? }
// agent defaults to first review_only:true node; error if none found.
function buildReviewPrompt({ target, focus, diffInfo, baseSha, candidateSha, phase = 'fast', candidates = [], testAlert = null }) {
  const cap = Number(process.env.AA_REVIEW_DIFF_CAP || 20_000);
  const changedFiles = diffInfo?.files?.length ? diffInfo.files.join('\n') : '(none)';
  const initialDiff = diffInfo?.diff
    ? (diffInfo.diff.length > cap
        ? `${diffInfo.diff.slice(0, cap)}\n\n[diff truncated at ${cap} chars]`
        : diffInfo.diff)
    : '(empty diff)';

  return [
    'You are the QA reviewer. Review code changes for correctness, robustness, and security bugs.',
    `Review only the fixed commit range ${baseSha}..${candidateSha}.`,
    'Do not modify files, git refs, the index, or the candidate worktree.',
    'Write findings only to stdout; do not create or update any files.',
    'Return a single JSON fenced block or REVIEW_FINDINGS_JSON marker containing {"findings":[...]}.',
    'Each finding needs severity, category, file, line, title, failure_scenario, and evidence; file and line are required for confirmable findings.',
    'Use severity values CRITICAL, HIGH, MEDIUM, or LOW.',
    testAlert || null,
    phase === 'verify' ? 'Validate the supplied candidates. Set every finding status to confirmed, rejected, or needs_manual_review.' : null,
    'End stdout with a single standalone PASS, WARNING, or FAIL verdict line.',
    'If no issues are found, print a concise no-findings summary followed by PASS.',
    focus ? `Focus area: ${focus}` : null,
    candidates.length ? `Candidates to verify:\n${JSON.stringify(candidates)}` : null,
    '',
    `Review workspace: ${target}`,
    '',
    'Changed files before review:',
    changedFiles,
    '',
    'Initial diff snapshot before review:',
    '```diff',
    initialDiff,
    '```',
  ].filter(v => v !== null).join('\n');
}

export function parseReviewVerdict(stdout, executionStatus = 'OK') {
  const status = typeof executionStatus === 'object'
    ? executionStatus.execution_status
    : executionStatus;
  if (status !== 'OK') return 'INDETERMINATE';
  const lines = stripAnsi(String(stdout || '')
    .replace(/\[[0-9;]*[Hf]/g, '\n')
    .replace(/\[[0-9;]*[ABEFGd]/g, '\n'))
    .split(/[\r\n]+/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = lines[i].match(/^\s*(PASS|WARNING|FAIL)(?:\s*(?::|-)?\s*.*)?\s*$/i);
    if (match) return match[1].toUpperCase();
  }
  return 'INDETERMINATE';
}

function reviewProvider(vendor) {
  const normalized = normalizeVendor(vendor);
  return normalized === 'gemini' ? 'antigravity' : normalized;
}

export function reviewIdentity(value) {
  if (typeof value === 'object' && value) {
    const backend = reviewProvider(value.backend || value.vendor);
    const model = String(value.model || '');
    const inferred = backend === 'gemini-api' || /gemini/i.test(model) ? 'gemini'
      : /claude|sonnet|opus|haiku/i.test(model) ? 'claude'
        : /codex|gpt|o1|o3/i.test(model) ? 'codex' : null;
    const explicitFamily = value.family || null;
    // Stored backend-as-family is a legacy/generic value. Prefer an unambiguous
    // model family, but leave explicitly chosen custom families untouched.
    const family = inferred && (!explicitFamily || String(explicitFamily).toLowerCase() === backend)
      ? inferred
      : (explicitFamily || inferred || backend);
    return { backend, family, model: value.model || null };
  }
  const backend = reviewProvider(value);
  return { backend, family: backend === 'gemini-api' ? 'gemini' : backend, model: null };
}

export function selectReviewRoute({
  config = CONFIG,
  state = loadState(),
  authorIdentity = null,
  authorAgent = null,
  authorAccount = null,
  agent = null,
  tier = null,
  risk = 'LOW',
  effort = null,
  excludeAgents = [],
} = {}) {
  if (!config || !config.agents) {
    return { ok: false, reason: 'Invalid configuration' };
  }

  // Explicit agent specified
  if (agent) {
    const def = config.agents[agent];
    if (!def) {
      return { ok: false, reason: `Agent '${agent}' not defined in config.` };
    }
    if (isAgentDisabled(def)) {
      return { ok: false, reason: `Agent '${agent}' is disabled (template slot).` };
    }
    const chain = def.chain || [];
    if (chain.length === 0) {
      return { ok: false, reason: `Agent '${agent}' has no chain entries.` };
    }
    const targetTier = Number(tier ?? 0);
    if (!Number.isInteger(targetTier) || targetTier < 0 || targetTier >= chain.length) {
      return { ok: false, reason: `tier ${targetTier} is invalid or out of range for agent '${agent}' (${chain.length} tier(s)).` };
    }
    const tierEntry = chain[targetTier];
    if (isEntryDisabled(tierEntry)) {
      return { ok: false, reason: `Agent '${agent}' tier ${targetTier} is disabled.` };
    }
    if (isSunset(tierEntry)) {
      return { ok: false, reason: `Agent '${agent}' tier ${targetTier} is sunset.` };
    }
    const tierId = reviewIdentity(tierEntry);
    const candidateVendor = normalizeVendor(tierEntry.vendor);
    const candidateModel = tierEntry.model || null;
    const tierEffort = tierEntry.effort || null;

    const autoRiskEffort = risk === 'HIGH' ? 'medium' : risk === 'MEDIUM' ? 'medium' : 'low';
    const effectiveEffort = candidateVendor === 'codex' ? capEffort(effort || tierEffort || autoRiskEffort, 'medium', tierEntry) : null;
    const effortBoundError = checkEffortAgainstBounds(tierEntry, effectiveEffort);
    if (effortBoundError) {
      return { ok: false, reason: effortBoundError };
    }

    const fallbackSameFamily = authorIdentity ? (tierId.family === authorIdentity.family) : false;
    const unknownAuthor = authorIdentity === null;

    const routeInfo = {
      author_backend: authorIdentity?.backend || null,
      author_family: authorIdentity?.family || null,
      author_model: authorIdentity?.model || null,
      selected_agent: agent,
      selected_tier: targetTier,
      selected_backend: tierId.backend,
      selected_family: tierId.family,
      selected_model: candidateModel,
      risk,
      selection_reason: 'explicit_agent_requested',
      fallback_same_family: fallbackSameFamily,
      unknown_author: unknownAuthor,
      author: authorIdentity ? {
        backend: authorIdentity.backend,
        family: authorIdentity.family,
        model: authorIdentity.model || null,
      } : null,
      selected: {
        agent,
        tier: targetTier,
        backend: tierId.backend,
        family: tierId.family,
        model: candidateModel,
      },
    };

    return {
      ok: true,
      agent,
      tier: targetTier,
      vendor: candidateVendor,
      model: candidateModel,
      effort: effectiveEffort,
      backend: tierId.backend,
      family: tierId.family,
      risk,
      selection_reason: 'explicit_agent_requested',
      fallback_same_family: fallbackSameFamily,
      unknown_author: unknownAuthor,
      review_route: routeInfo,
    };
  }

  // Auto route selection
  const candidates = [];
  for (const [agentId, def] of Object.entries(config.agents)) {
    if (agentId === config.entry || excludeAgents.includes(agentId)) continue;
    if (def.disabled === true || def.enabled === false) continue;
    if (def.role === 'orchestrator' || def.role === 'pm') continue;
    const chain = def.chain || [];
    for (let tIdx = 0; tIdx < chain.length; tIdx++) {
      const tierEntry = chain[tIdx];
      if (isSunset(tierEntry) || isEntryDisabled(tierEntry)) continue;
      const tierId = reviewIdentity(tierEntry);
      const rel = inferPmQuotaRelation(config, tierEntry);
      candidates.push({
        agent: agentId,
        tier: tIdx,
        vendor: normalizeVendor(tierEntry.vendor),
        account_id: tierEntry.account_id || null,
        model: tierEntry.model || null,
        effort: tierEntry.effort || null,
        backend: tierId.backend,
        family: tierId.family,
        pm_shared_quota: rel.shares_pm_quota,
        is_pm_gemini: rel.same_pm_family,
        rawEntry: tierEntry,
      });
    }
  }

  const availableCandidates = candidates.filter(c => {
    const availability = routeAvailability(state || {}, c.agent, c.rawEntry);
    const agentState = availability?.state || state?.agents?.[c.agent]?.state || 'AVAILABLE';
    return agentState === 'AVAILABLE';
  });

  if (availableCandidates.length === 0) {
    return {
      ok: false,
      reason: 'ALL_REVIEW_CANDIDATES_UNAVAILABLE',
      review_verdict: 'INDETERMINATE',
      execution_status: 'INDETERMINATE',
    };
  }

  const autoRiskEffort = risk === 'HIGH' ? 'medium' : risk === 'MEDIUM' ? 'medium' : 'low';
  let firstEffortBoundError = null;
  const compatibleCandidates = availableCandidates.filter(candidate => {
    const effectiveEffort = candidate.vendor === 'codex' ? capEffort(effort || candidate.effort || autoRiskEffort, 'medium', candidate.rawEntry || candidate) : null;
    const effortBoundError = checkEffortAgainstBounds(candidate.rawEntry, effectiveEffort);
    if (effortBoundError) {
      firstEffortBoundError ??= effortBoundError;
      return false;
    }
    return true;
  });
  if (compatibleCandidates.length === 0) {
    return { ok: false, reason: firstEffortBoundError };
  }

  const unknownAuthor = authorIdentity === null && !authorAgent && !authorAccount;
  const isSameAuthor = c => Boolean(
    (authorAgent && c.agent === authorAgent)
    || (authorAccount && c.account_id && c.account_id === authorAccount)
  );
  const rankCandidates = list => [...list].sort((a, b) => {
    const selfA = isSameAuthor(a) ? 1 : 0;
    const selfB = isSameAuthor(b) ? 1 : 0;
    if (selfA !== selfB) return selfA - selfB;
    const pmGemA = a.is_pm_gemini ? 1 : 0;
    const pmGemB = b.is_pm_gemini ? 1 : 0;
    if (pmGemA !== pmGemB) return pmGemA - pmGemB;
    const pmA = a.pm_shared_quota ? 1 : 0;
    const pmB = b.pm_shared_quota ? 1 : 0;
    if (risk !== 'HIGH' && pmA !== pmB) return pmA - pmB;
    if (authorIdentity) {
      const diffBackendA = a.backend !== authorIdentity.backend ? 1 : 0;
      const diffBackendB = b.backend !== authorIdentity.backend ? 1 : 0;
      if (diffBackendA !== diffBackendB) return diffBackendB - diffBackendA;
    }
    if (pmA !== pmB) return pmA - pmB;
    return a.tier - b.tier;
  });

  let selected = null;
  let fallbackSameFamily = false;
  let selectionReason = '';

  if (unknownAuthor) {
    selected = rankCandidates(compatibleCandidates)[0];
    fallbackSameFamily = false;
    selectionReason = 'unknown_author';
  } else {
    const nonSelfPool = compatibleCandidates.filter(c => !isSameAuthor(c));
    const searchPool = nonSelfPool.length > 0 ? nonSelfPool : compatibleCandidates;
    const diffFamilyCandidates = authorIdentity
      ? searchPool.filter(c => c.family !== authorIdentity.family)
      : searchPool;
    if (diffFamilyCandidates.length > 0) {
      selected = rankCandidates(diffFamilyCandidates)[0];
      fallbackSameFamily = false;
      selectionReason = authorIdentity ? 'cross_family_diversity' : 'distinct_author_slot';
    } else {
      selected = rankCandidates(searchPool)[0];
      fallbackSameFamily = true;
      selectionReason = 'fallback_same_family';
    }
  }

  const effectiveEffort = selected.vendor === 'codex' ? capEffort(effort || selected.effort || autoRiskEffort, 'medium', selected.rawEntry || selected) : null;

  const routeInfo = {
    author_backend: authorIdentity?.backend || null,
    author_family: authorIdentity?.family || null,
    author_model: authorIdentity?.model || null,
    selected_agent: selected.agent,
    selected_tier: selected.tier,
    selected_backend: selected.backend,
    selected_family: selected.family,
    selected_model: selected.model,
    risk,
    selection_reason: selectionReason,
    fallback_same_family: fallbackSameFamily,
    unknown_author: unknownAuthor,
    author: authorIdentity ? {
      backend: authorIdentity.backend,
      family: authorIdentity.family,
      model: authorIdentity.model || null,
    } : null,
    selected: {
      agent: selected.agent,
      tier: selected.tier,
      backend: selected.backend,
      family: selected.family,
      model: selected.model,
    },
  };

  return {
    ok: true,
    agent: selected.agent,
    tier: selected.tier,
    vendor: selected.vendor,
    model: selected.model,
    effort: effectiveEffort,
    backend: selected.backend,
    family: selected.family,
    risk,
    selection_reason: selectionReason,
    fallback_same_family: fallbackSameFamily,
    unknown_author: unknownAuthor,
    review_route: routeInfo,
  };
}

const FINDING_SEVERITIES = new Set(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
const FINDING_STATUSES = new Set(['confirmed', 'rejected', 'needs_manual_review']);

function buildReviewJsonSchema({ requireStatuses = false } = {}) {
  const requiredText = ['category', 'file', 'title', 'failure_scenario', 'evidence'];
  return {
    type: 'object', required: ['findings', 'verdict'],
    properties: {
      findings: {
        type: 'array', items: {
          type: 'object', required: ['severity', 'line', ...requiredText, ...(requireStatuses ? ['status'] : [])],
          properties: {
            ...Object.fromEntries(requiredText.map(field => [field, { type: 'string' }])),
            severity: { type: 'string', enum: [...FINDING_SEVERITIES] },
            id: { type: 'string' },
            line: { type: 'integer', minimum: 1 },
            line_end: { type: 'integer', minimum: 1 },
            status: { type: 'string', enum: [...FINDING_STATUSES] },
          },
        },
      },
      verdict: { type: 'string', enum: ['PASS', 'WARNING', 'FAIL'] },
    },
  };
}
const SEVERITY_RANK = { LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };

export function computeStructuredVerdict(findings, minSeverity = 'LOW') {
  const minSev = String(minSeverity || 'LOW').toUpperCase();
  const accepted = (findings || []).filter(f => f.status !== 'rejected'
    && (SEVERITY_RANK[f.severity] || 0) >= (SEVERITY_RANK[minSev] || 1));
  if (accepted.some(f => f.status !== 'needs_manual_review' && (f.severity === 'CRITICAL' || f.severity === 'HIGH'))) return 'FAIL';
  if (accepted.some(f => f.status === 'needs_manual_review')) return 'WARNING';
  if (accepted.some(f => f.severity === 'MEDIUM' || f.severity === 'LOW')) return 'WARNING';
  return 'PASS';
}

function normalizedText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9가-힣]+/g, ' ').trim();
}

export function parseReviewFindings(stdout, { requireStatuses = false, allowBareJson = false } = {}) {
  const text = stripAnsi(String(stdout || ''));
  const marker = /REVIEW_FINDINGS_JSON\s*[:=]\s*([\s\S]*?)(?:\n(?:PASS|WARNING|FAIL)\b|$)/i.exec(text);
  const fenced = /```json\s*([\s\S]*?)```/i.exec(text);
  const bare = allowBareJson && text.trimStart().startsWith('{') ? text.trim() : null;
  const payload = marker?.[1]?.trim() || fenced?.[1]?.trim() || bare;
  if (!payload) return { present: false, findings: [], error: null };
  let parsed;
  try { parsed = JSON.parse(payload); } catch { return { present: true, findings: [], error: 'MALFORMED_FINDINGS_JSON' }; }
  if (!parsed || !Array.isArray(parsed.findings) || (payload === bare && !['PASS', 'WARNING', 'FAIL'].includes(parsed.verdict))) {
    return { present: true, findings: [], error: 'MALFORMED_FINDINGS_SCHEMA' };
  }
  const findings = [];
  for (let index = 0; index < parsed.findings.length; index += 1) {
    const raw = parsed.findings[index];
    if (!raw || typeof raw !== 'object') return { present: true, findings: [], error: 'MALFORMED_FINDING' };
    const severity = String(raw.severity || '').toUpperCase();
    const status = raw.status == null ? null : String(raw.status).toLowerCase();
    if (!FINDING_SEVERITIES.has(severity) || !raw.file || !Number.isInteger(Number(raw.line)) || Number(raw.line) < 1
      || !raw.title || !raw.failure_scenario || !raw.evidence || (status !== null && !FINDING_STATUSES.has(status)) || (requireStatuses && status === null)) {
      return { present: true, findings: [], error: 'MALFORMED_FINDING' };
    }
    findings.push({
      id: String(raw.id || `f${index + 1}`), severity, category: String(raw.category || 'correctness'),
      file: String(raw.file).replace(/\\/g, '/'), line: Number(raw.line), line_end: Number(raw.line_end || raw.line),
      title: String(raw.title), failure_scenario: String(raw.failure_scenario), evidence: String(raw.evidence),
      status, origins: Array.isArray(raw.origins) ? raw.origins.map(String) : [],
    });
  }
  return { present: true, findings, error: null };
}

export function dedupeReviewFindings(findings) {
  const rank = { LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
  const merged = [];
  for (const finding of findings) {
    const fp = normalizedText(`${finding.category} ${finding.title} ${finding.failure_scenario}`);
    const hit = merged.find(existing => existing.file === finding.file
      && Math.max(existing.line, finding.line) <= Math.min(existing.line_end, finding.line_end) + 3
      && (existing.fingerprint === fp || normalizedText(existing.title) === normalizedText(finding.title)));
    if (!hit) merged.push({ ...finding, fingerprint: fp, origins: [...new Set(finding.origins || [])] });
    else {
      if (rank[finding.severity] > rank[hit.severity]) hit.severity = finding.severity;
      hit.origins = [...new Set([...hit.origins, ...(finding.origins || [])])];
      hit.evidence = [...new Set([hit.evidence, finding.evidence])].join('\n');
    }
  }
  return merged.map(({ fingerprint, ...finding }) => finding);
}

export function reviewDiversityOk(author, reviewer) {
  if (!author) return null;
  const authorIdentity = reviewIdentity(author);
  const reviewerIdentity = reviewIdentity(reviewer);
  return authorIdentity.backend !== reviewerIdentity.backend
    && authorIdentity.family !== reviewerIdentity.family;
}

export function selectReviewVendor(authorVendor, reviewerVendors) {
  const candidates = reviewerVendors.map(reviewProvider).filter(Boolean);
  if (!authorVendor) return candidates[0] || null;
  const author = reviewProvider(authorVendor);
  const preferred = author === 'codex'
    ? ['antigravity', 'claude']
    : (author === 'antigravity' || author === 'claude' ? ['codex'] : []);
  return preferred.find(vendor => candidates.includes(vendor))
    || candidates.find(vendor => vendor !== author)
    || candidates[0]
    || null;
}

function selectReviewAgentId(authorVendor, authorFamily = null) {
  const candidates = Object.entries(CONFIG.agents)
    .filter(([, def]) => def.review_only === true && def.chain?.[0]?.vendor)
    .map(([id, def]) => ({ id, ...reviewIdentity(def.chain[0]) }));
  if (!authorVendor) return candidates[0]?.id || null;
  const author = reviewIdentity({ vendor: authorVendor, family: authorFamily });
  return candidates.find(candidate => reviewDiversityOk(author, candidate))?.id
    || candidates.find(candidate => candidate.backend !== author.backend)?.id
    || candidates.find(candidate => candidate.family !== author.family)?.id
    || candidates[0]?.id
    || null;
}

function reviewExecutionStatus(out) {
  if (out?.verdict?.verdict === 'TOS_RECERT_REQUIRED') return 'ACCOUNT_QUARANTINED';
  if (out?.known_state_skipped && out?.verdict?.verdict !== 'TOS_RECERT_REQUIRED') return 'SKIPPED_KNOWN_STATE';
  const result = out?.result || {};
  if (result.timedOut || result.idleTimedOut) return 'TIMEOUT';
  if (result.code === 0) return 'OK';
  if (out?.verdict?.verdict === 'DEAD') return 'AUTH_ERROR';
  return 'FAILED';
}

function recordReviewHealth(state, agentId, entry, verdict, resetHint, out) {
  if (out.known_state_skipped || (verdict === 'TOS_RECERT_REQUIRED' && out.process_started === false)) return;
  updateAgentState(agentId, entry, verdict, resetHint, state, out?.verdict?.reason || null);
  if (verdict === 'TOS_RECERT_REQUIRED') {
    recordHealth(state, { entry, verdict, reason: out.verdict.reason, processStarted: out.process_started === true });
  }
}

function reviewStatus(reviewVerdict) {
  return reviewVerdict === 'PASS' || reviewVerdict === 'WARNING' ? 'SUCCESS' : 'FAIL';
}

function reviewRisk(files) {
  return classifyRisk(files);
}

async function writeReviewReceipt(cwd, receipt) {
  const gitDir = await runGit(cwd, ['rev-parse', '--git-common-dir']);
  if (gitDir.code !== 0) throw new Error('Unable to locate destination .git directory for review receipt.');
  const receiptDir = resolve(cwd, gitDir.stdout.trim(), 'aa-reviews');
  mkdirSync(receiptDir, { recursive: true });
  const receiptPath = join(receiptDir, `${receipt.diff_sha256}.json`);
  const tempPath = join(receiptDir, `.${receipt.diff_sha256}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tempPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  renameSync(tempPath, receiptPath);
  return receiptPath;
}

async function fastReviewTask(args, internalCtx = null) {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };

  const isRecursion = Boolean(internalCtx?.isRecursion);
  const internalTaskId = isRecursion && typeof internalCtx?.taskId === 'string' ? internalCtx.taskId : null;
  const internalStarted = isRecursion && typeof internalCtx?.started === 'number' ? internalCtx.started : Date.now();
  const internalChainAttempts = isRecursion && Array.isArray(internalCtx?.chainAttempts) ? internalCtx.chainAttempts : [];
  const initialOverrideApplied = isRecursion ? (internalCtx?.initialOverrideApplied || null) : undefined;

  const minSeverity = String(args.min_severity || 'LOW').toUpperCase();
  if (!Object.hasOwn(SEVERITY_RANK, minSeverity)) {
    return {
      status: 'FAIL',
      execution_status: 'INDETERMINATE',
      review_verdict: 'INDETERMINATE',
      mode: 'fast',
      reason: 'min_severity must be LOW, MEDIUM, HIGH, or CRITICAL.',
    };
  }

  const boundTask = args.task_id ? loadState().tasks?.[args.task_id] : null;
  if (args.task_id && !boundTask) return { error: `Task '${args.task_id}' was not found in controller state.` };
  if (args.task_id && (!boundTask.worktree || !boundTask.base_sha || !boundTask.candidate_sha)) {
    return { error: `Task '${args.task_id}' is missing worktree/base_sha/candidate_sha controller state.` };
  }

  const cwd = boundTask?.cwd || args.cwd;
  const worktree = boundTask?.worktree || args.worktree;
  const focus = args.focus;
  const requestedBaseSha = boundTask ? boundTask.base_sha : args.base_sha;
  const requestedCandidateSha = boundTask ? boundTask.candidate_sha : args.candidate_sha;

  if (!cwd) return { error: 'cwd is required.' };
  const target = worktree || cwd;
  if (worktree && !isAbsolute(worktree)) return { error: `worktree must be an absolute path: ${worktree}` };

  const gitCheck = async (p, label) => {
    const r = await runProc('git', ['-C', p, 'rev-parse', '--is-inside-work-tree'],
      { cwd: p, env: process.env, wallMs: 15_000, idleMs: 15_000 });
    if (r.code !== 0 || !/true/.test(r.stdout)) throw new Error(`${label} is not a git repository: ${p}`);
  };
  try {
    await gitCheck(cwd, 'cwd');
    if (worktree) await gitCheck(target, 'worktree');
  } catch (e) {
    return { error: e.message };
  }

  const resolveCommit = async (ref, label) => {
    const resolved = await runGit(target, ['rev-parse', `${ref}^{commit}`]);
    if (resolved.code !== 0) throw new Error(`Unable to resolve review ${label}: ${ref}`);
    return resolved.stdout.trim();
  };
  let baseSha, candidateSha;
  try {
    candidateSha = await resolveCommit(requestedCandidateSha || 'HEAD', 'candidate_sha');
    baseSha = await resolveCommit(requestedBaseSha || 'HEAD~1', 'base_sha');
  } catch (e) {
    return { error: e.message };
  }

  let taskBindingMismatch = false;
  if (boundTask) {
    const head = await runGit(target, ['rev-parse', 'HEAD']);
    taskBindingMismatch = head.code !== 0 || head.stdout.trim() !== candidateSha;
  }

  const cfgTimeouts = CONFIG.timeouts || {};
  const timerOpts = {
    idleMs: Number(cfgTimeouts.idle_ms ?? IDLE_MS),
    wallMs: Number(cfgTimeouts.hard_ms ?? MAX_WALL_MS),
  };

  let initialDiffInfo;
  try {
    initialDiffInfo = await computeReviewDiff(target, baseSha, candidateSha);
  } catch (e) {
    return { error: e.message };
  }

  let risk = reviewRisk(initialDiffInfo.files);
  let detCheck = null;
  let testAlert = null;
  if (!isRecursion && process.env.AA_DET_PRECHECK_OFF !== '1') {
    detCheck = runDeterministicDiffCheck({
      repo: cwd,
      baseSha,
      candidateSha,
      files: initialDiffInfo.files,
      diffText: initialDiffInfo.diff,
      diffSha256: initialDiffInfo.diff_sha256,
      writeReceipt: !args.internal_pass,
    });
    if (detCheck.test_tampering_suspected) {
      risk = 'HIGH';
      testAlert = `[TEST-INTEGRITY ALERT] Both source and test files (${detCheck.modified_test_files.join(', ')}) were modified; verify assertions were not weakened or deleted to hide bugs.`;
    }
    if (!detCheck.ok && !args.internal_pass && (args.phase || 'fast') === 'fast') {
      const detTaskId = internalTaskId || newTaskId();
      const detReceipt = {
        schema: 3,
        task_id: args.task_id || detTaskId,
        base_sha: baseSha,
        candidate_sha: candidateSha,
        diff_sha256: initialDiffInfo.diff_sha256,
        reviewer_vendor: 'deterministic',
        reviewer_backend: 'deterministic',
        reviewer_family: 'deterministic',
        reviewer_model: 'aa-det-precheck',
        rubric_sha256: createHash('sha256').update(String(focus || '')).digest('hex'),
        deterministic_checks_receipt_sha256: detCheck.receipt_sha256,
        author_agent: boundTask?.author_agent || boundTask?.agent || args.author_agent || null,
        author_account: boundTask?.author_account || boundTask?.result?.account_id_used || args.author_account || null,
        author_vendor: boundTask?.author_vendor || boundTask?.vendor_used || args.author_vendor || null,
        reviewer_agent: 'deterministic-precheck',
        reviewer_account: null,
        diversity_ok: true,
        execution_status: 'OK',
        review_verdict: 'FAIL',
        mode: 'fast',
        policy: { min_severity: args.min_severity || 'LOW', lenses: args.lenses || null },
        required_pass_success: false,
        passes: [{ role: 'deterministic', agent: 'deterministic-precheck', provider: 'deterministic', backend: 'deterministic', family: 'deterministic', model: 'aa-det-precheck', execution_status: 'OK', raw_sha256: detCheck.receipt_sha256 }],
        raw_finding_count: detCheck.findings.length,
        deduped_finding_count: detCheck.findings.length,
        confirmed_finding_count: detCheck.findings.length,
        findings: detCheck.findings,
        raw_review: detCheck.findings.map(f => `[${f.severity}] ${f.file}:${f.line} ${f.title}: ${f.evidence}`).join('\n'),
        created_at: args.ts || null,
      };
      detReceipt.deterministic_receipt_sha256 = createHash('sha256').update(JSON.stringify(detReceipt)).digest('hex');
      let detReceiptPath = null;
      try { detReceiptPath = await writeReviewReceipt(cwd, detReceipt); } catch { /* ignore */ }
      return {
        status: 'FAIL',
        task_id: detTaskId,
        bound_task_id: args.task_id || null,
        review_agent: 'deterministic-precheck',
        vendor_used: 'deterministic',
        review_target: target,
        base_sha: baseSha,
        candidate_sha: candidateSha,
        diff_sha256: initialDiffInfo.diff_sha256,
        files_reviewed: initialDiffInfo.files,
        execution_status: 'OK',
        review_verdict: 'FAIL',
        review_risk: risk,
        deterministic_precheck: detCheck,
        findings: detCheck.findings,
        receipt_path: detReceiptPath,
        exit_reason: 'DETERMINISTIC_PRECHECK_FAILED',
        duration_ms: Date.now() - internalStarted,
        note: 'Deterministic pre-check detected syntax errors or conflict markers before LLM review (0 LLM tokens spent).',
      };
    }
  }

  const authorAgent  = boundTask?.author_agent || boundTask?.agent || args.author_agent || null;
  const authorAccount = boundTask?.author_account || boundTask?.result?.account_id_used || args.author_account || null;
  const authorVendor = boundTask?.author_vendor || boundTask?.vendor_used || args.author_vendor;
  const authorModel  = boundTask?.author_model  || boundTask?.model_used  || args.author_model;
  const authorIdentity = authorVendor
    ? reviewIdentity({
      vendor: authorVendor,
      backend: boundTask?.author_backend,
      family: boundTask?.author_family,
      model: authorModel,
    })
    : null;

  const route = selectReviewRoute({
    config: CONFIG,
    state: loadState(),
    authorIdentity,
    authorAgent,
    authorAccount,
    agent: args.agent || null,
    tier: args.tier !== undefined ? Number(args.tier) : null,
    risk,
    effort: args.effort || null,
  });

  if (!route.ok) {
    return {
      status: 'FAIL',
      execution_status: 'INDETERMINATE',
      review_verdict: 'INDETERMINATE',
      mode: 'fast',
      reason: route.reason,
      error: route.reason,
    };
  }

  const agentId = route.agent;
  const def = CONFIG.agents[agentId];
  if (!def) return { error: `Agent '${agentId}' not defined.` };

  const baseChain = def.chain || [];
  if (baseChain.length === 0) return { error: `Agent '${agentId}' has no chain entries.` };

  const overrideResult = buildOverriddenChain(baseChain, {
    tier:   route.tier,
    vendor: !isRecursion ? (args.vendor  || null) : null,
    model:  !isRecursion ? (args.model   || null) : null,
    effort: !isRecursion ? (args.effort  || route.effort || null) : null,
  });
  if (overrideResult.error) return { error: overrideResult.error };
  const { effectiveChain } = overrideResult;
  const effectiveOverrideApplied = !isRecursion ? overrideResult.overrideApplied : initialOverrideApplied;

  const entry = overrideResult.effectiveChain[0];
  if (!entry) return { error: `Agent '${agentId}' has no chain entries.` };
  const dispatchedIdentity = reviewIdentity(entry);
  const dispatchedRoute = {
    ...route.review_route,
    selected_vendor: entry.vendor,
    selected_backend: dispatchedIdentity.backend,
    selected_family: dispatchedIdentity.family,
    selected_model: entry.model || null,
    selected_effort: entry.effort || null,
    selected: {
      ...(route.review_route.selected || {}),
      agent: agentId,
      tier: route.tier,
      vendor: entry.vendor,
      backend: dispatchedIdentity.backend,
      family: dispatchedIdentity.family,
      model: entry.model || null,
      effort: entry.effort || null,
    },
  };

  const taskId = internalTaskId || newTaskId();
  const receiptTaskId = args.task_id || taskId;
  const sessionId = taskId.replace(/[^a-zA-Z0-9_-]/g, '');

  updateTaskState(taskId, {
    status: 'RUNNING', cwd, review_target: target,
    agent: agentId, kind: 'review', controller_pid: process.pid,
    created_ts: new Date().toISOString(), attempts: 0,
  });

  const started = internalStarted;
  let out;
  let readOnlyViolation = null;
  let reviewRoot = null;
  try {
    const known = freshRouteAvailability(agentId, entry, Date.now());
    if (taskBindingMismatch) {
      out = {
        result: { code: -1, stdout: '', stderr: 'TASK_BINDING_HEAD_MISMATCH', timedOut: false, idleTimedOut: false, ms: 0 },
        worktree: null, branch: null,
        verdict: { verdict: 'FAILED', reason: 'TASK_BINDING_HEAD_MISMATCH', reset_hint: null },
        diffInfo: { diff: '', files: [] }, rawTail: 'TASK_BINDING_HEAD_MISMATCH',
      };
    } else if (known && shouldSkipKnownState(known)) {
      const skipVerdict = known.state === 'QUARANTINED' ? 'TOS_RECERT_REQUIRED'
        : known.state === 'DEAD' ? 'DEAD' : known.state === 'SUNSET' ? 'SUNSET' : 'QUOTA_EXHAUSTED';
      const reason = (known.state === 'QUARANTINED' && known.quarantine_reason) ? known.quarantine_reason : `known ${known.state} state; tier not launched`;
      out = {
        result: { code: -1, stdout: '', stderr: reason, timedOut: false, idleTimedOut: false, ms: 0 },
        worktree: null, branch: null, verdict: { verdict: skipVerdict, reason, reset_hint: known.reset_eta || null },
        diffInfo: { diff: '', files: [] }, rawTail: reason, process_started: false, known_state_skipped: true,
      };
    } else {
    // All providers receive a disposable candidate clone.  Snapshot both trees:
    // clone changes (strict scope) prove a reviewer attempted a write; source
    // changes (source scope) prove a containment failure while ignoring
    // unrelated branch refs written by linked worktrees.
    const sourceBefore = internalCtx?.skipSourceSnapshot === true ? null : await snapshotReviewTree(target, { scope: 'source' });
    const isolated = await createReviewClone(target, candidateSha);
    reviewRoot = isolated.root;
    const reviewClone = isolated.clone;
    const cloneBefore = await snapshotReviewTree(reviewClone);
    const task = buildReviewPrompt({ target: reviewClone, focus, diffInfo: initialDiffInfo, baseSha, candidateSha, phase: args.phase || 'fast', candidates: args.candidates || [], testAlert });

    if (entry.vendor === 'antigravity') {
      const tierObj = {
        id: `${agentId}-review`, vendor: 'antigravity', model: entry.model || '',
        cliModel: entry.cliModel || entry.model || '', effort: entry.effort || null,
        account_id: entry.account_id || null, transport: entry.transport || null, api_key_env: entry.api_key_env || null,
        wsl_distro: entry.wsl_distro || null, wsl_agy_bin: entry.wsl_agy_bin || null,
      };
      const jsonSchema = buildReviewJsonSchema({ requireStatuses: args.phase === 'verify' });
      out = await dispatchAgy(tierObj, task, reviewClone, sessionId, computeDiff, { ...timerOpts, inPlace: true, reviewMode: true, jsonSchema });
    } else if (entry.vendor === 'gemini-api') {
      const tierObj = { id: `${agentId}-review`, vendor: entry.vendor, model: entry.model,
        api_key_env: entry.api_key_env, api_base_url: entry.api_base_url, account_id: entry.account_id };
      out = await dispatchGeminiApi(tierObj, task, reviewClone, sessionId, computeDiff, { ...timerOpts, inPlace: true, reviewMode: true });
    } else if (entry.vendor === 'codex') {
      const tierObj = {
        id: `${agentId}-review`,
        vendor: entry.vendor,
        model: entry.model || null,
        effort: entry.effort || null,
        account_id: entry.account_id || null,
        codex_home: entry.codex_home || null,
        account_pool: entry.account_pool || null,
        teamcodex: CONFIG?.teamcodex || null,
      };
      out = await dispatchCodex(tierObj, task, reviewClone, sessionId, computeDiff, {
        ...timerOpts, inPlace: true, reviewMode: true, baseSha, candidateSha,
        reviewContract: 'Return structured findings in JSON block {"findings":[{"severity":"CRITICAL|HIGH|MEDIUM|LOW","category":"...","file":"...","line":1,"title":"...","failure_scenario":"...","evidence":"..."}]} or REVIEW_FINDINGS_JSON marker. End output with a single standalone PASS, WARNING, or FAIL verdict line.',
      });
    } else if (entry.vendor === 'claude') {
      const tierObj = { id: `${agentId}-review`, vendor: entry.vendor, model: entry.model || null, effort: entry.effort || null };
      out = await dispatchClaude(tierObj, task, reviewClone, sessionId, computeDiff, { ...timerOpts, inPlace: true, reviewMode: true });
    } else {
      out = {
        result: { code: -1, stdout: '', stderr: `Unknown vendor: ${entry.vendor}`, timedOut: false, idleTimedOut: false, ms: 0 },
        worktree: reviewClone, branch: null,
        verdict: { verdict: 'DEAD', reason: `Unknown vendor '${entry.vendor}' for review`, reset_hint: null },
        diffInfo: { diff: '', files: [] }, rawTail: '',
      };
    }

    const [cloneAfter, sourceAfter] = await Promise.all([
      snapshotReviewTree(reviewClone), sourceBefore ? snapshotReviewTree(target, { scope: 'source' }) : null,
    ]);
    if (!reviewSnapshotsMatch(cloneBefore, cloneAfter) || (sourceBefore && !reviewSnapshotsMatch(sourceBefore, sourceAfter))) {
      readOnlyViolation = 'READ_ONLY_VIOLATION';
    }
    }
  } catch (e) {
    out = {
      result: { code: -1, stdout: '', stderr: e.message, timedOut: false, idleTimedOut: false, ms: 0 },
      worktree: null, branch: null,
      verdict: { verdict: 'FAILED', reason: e.message, reset_hint: null },
      diffInfo: { diff: '', files: [] }, rawTail: e.message,
    };
  } finally {
    if (reviewRoot) rmSync(reviewRoot, { recursive: true, force: true });
  }

  let executionStatus = taskBindingMismatch
    ? 'TASK_BINDING_HEAD_MISMATCH'
    : (readOnlyViolation || reviewExecutionStatus(out));
  const parsedFindings = parseReviewFindings(out.result?.stdout, {
    requireStatuses: args.phase === 'verify', allowBareJson: out.review_adapter === 'agy-plan-sandbox',
  });
  const parseFailure = parsedFindings.error;
  const isContractReview = out.review_adapter !== 'native';
  let reviewVerdict;
  if (executionStatus !== 'OK' || parseFailure) {
    reviewVerdict = 'INDETERMINATE';
  } else if (parsedFindings.present) {
    reviewVerdict = computeStructuredVerdict(parsedFindings.findings, minSeverity);
  } else if (isContractReview) {
    reviewVerdict = 'INDETERMINATE';
  } else {
    reviewVerdict = parseReviewVerdict(out.result?.stdout, executionStatus);
  }
  const reviewModelFields = modelResultFields(entry, out);
  const reviewerIdentity = reviewIdentity({ ...entry, model: reviewModelFields.model_used });
  const diversityOk = authorIdentity ? reviewDiversityOk(authorIdentity, reviewerIdentity) : null;
  if (diversityOk === false && risk !== 'LOW' && !route.fallback_same_family) reviewVerdict = 'INDETERMINATE';

  const reviewWarningReason = route.fallback_same_family ? 'REDUCED_REVIEW_INDEPENDENCE' : null;
  if (route.fallback_same_family && reviewVerdict === 'PASS') {
    reviewVerdict = 'WARNING';
  }

  let status = reviewStatus(reviewVerdict);
  const rawReview = out.result?.stdout || '';
  const safeExitReason = taskBindingMismatch
    ? 'TASK_BINDING_HEAD_MISMATCH'
    : readOnlyViolation
      ? 'READ_ONLY_VIOLATION'
      : executionStatus !== 'OK'
        ? executionStatus
        : parseFailure
          ? 'REVIEW_CONTRACT_MALFORMED'
          : reviewVerdict === 'INDETERMINATE'
            ? 'REVIEW_CONTRACT_MISSING'
            : 'REVIEW_VERDICT';
  const chainAttempts = [
    ...internalChainAttempts,
    {
      tier: route.tier,
      vendor: entry.vendor,
      family: reviewerIdentity.family,
      ...modelResultFields(entry, out, { chain: true }),
      execution_status: executionStatus,
      review_verdict: reviewVerdict,
      exit_reason: safeExitReason,
      skipped: Boolean(out?.known_state_skipped || (executionStatus === 'ACCOUNT_QUARANTINED' && out.process_started === false)),
    },
  ];
  const safetyViolation = taskBindingMismatch || readOnlyViolation === 'READ_ONLY_VIOLATION';
  const verdict = out?.verdict?.verdict;
  const tosBrakeActive = Boolean(internalCtx?.tosBrakeActive) || verdict === 'TOS_RECERT_REQUIRED';
  const lastConsumerOAuthFailure = isConsumerOAuthFailure(entry, verdict)
    ? { entry, verdict } : internalCtx?.lastConsumerOAuthFailure || null;
  const nextIndex = effectiveChain.slice(1).findIndex(candidate =>
    !isEntryDisabled(candidate) && !isSunset(candidate) && !consumerFallbackBlock(candidate, tosBrakeActive, lastConsumerOAuthFailure, CONFIG));
  const eligibleOffset = nextIndex === -1 ? -1 : nextIndex + 1;
  const shouldTryNextTier = !safetyViolation
    && (executionStatus !== 'OK' || reviewVerdict === 'INDETERMINATE')
    && eligibleOffset !== -1;
  const autoSelected = internalCtx?.autoSelected ?? !args.agent;
  const triedReviewAgents = [...new Set([...(internalCtx?.triedReviewAgents || []), agentId])];
  let nextReviewRoute = shouldTryNextTier ? { agent: agentId, tier: route.tier + eligibleOffset } : null;
  if (!shouldTryNextTier && !safetyViolation && autoSelected
    && ['QUOTA_EXHAUSTED', 'RATE_LIMITED', 'ACCOUNT_LOCKED', 'DEAD', 'ACCOUNT_QUARANTINED'].includes(executionStatus === 'ACCOUNT_QUARANTINED' ? executionStatus : verdict || executionStatus)) {
    updateState(state => recordReviewHealth(state, agentId, entry, verdict || executionStatus, out.verdict?.reset_hint || null, out));
    const nextRoute = selectReviewRoute({ config: CONFIG, state: loadState(), authorIdentity, authorAgent, authorAccount,
      risk, effort: args.effort || null, excludeAgents: triedReviewAgents });
    const nextEntry = CONFIG.agents[nextRoute.agent]?.chain?.[nextRoute.tier];
    if (nextRoute.ok && nextEntry && nextRoute.agent !== authorAgent
      && (!authorAccount || nextEntry.account_id !== authorAccount)
      && !consumerFallbackBlock(nextEntry, tosBrakeActive, lastConsumerOAuthFailure, CONFIG)) nextReviewRoute = nextRoute;
  }
  if (nextReviewRoute) {
    updateState(state => {
      const providerStateVerdict = executionStatus === 'OK' ? 'OK' : (out?.verdict?.verdict || 'FAILED');
      const providerResetHint = executionStatus === 'OK' ? null : (out?.verdict?.reset_hint || null);
      if (shouldTryNextTier) recordReviewHealth(state, agentId, entry, providerStateVerdict, providerResetHint, out);
      state.tasks[taskId] = {
        ...(state.tasks[taskId] || {}), status: 'RUNNING', attempts: chainAttempts.length,
        chain_attempts: chainAttempts, updated_ts: new Date().toISOString(),
      };
    });
    return fastReviewTask(
      {
        ...args,
        agent: nextReviewRoute.agent,
        tier: nextReviewRoute.tier,
      },
      {
        isRecursion: true,
        taskId,
        started,
        chainAttempts,
        initialOverrideApplied: effectiveOverrideApplied,
        tosBrakeActive,
        lastConsumerOAuthFailure,
        skipSourceSnapshot: internalCtx?.skipSourceSnapshot,
        autoSelected,
        triedReviewAgents,
      }
    );
  }
  let detHash = null;
  try {
    const gd = await runGit(cwd, ['rev-parse', '--git-common-dir']);
    if (gd.code === 0) {
      const detPath = resolve(cwd, gd.stdout.trim(), 'aa-reviews', 'deterministic', `${initialDiffInfo.diff_sha256}.json`);
      if (existsSync(detPath)) detHash = createHash('sha256').update(readFileSync(detPath)).digest('hex');
    }
  } catch { /* det receipt optional at write time */ }
  const receipt = {
    schema: 3,
    task_id: receiptTaskId,
    base_sha: baseSha,
    candidate_sha: candidateSha,
    diff_sha256: initialDiffInfo.diff_sha256,
    reviewer_vendor: entry.vendor,
    reviewer_backend: reviewerIdentity.backend,
    reviewer_family: reviewerIdentity.family,
    reviewer_model: reviewModelFields.model_used,
    requested_model: reviewModelFields.requested_model,
    resolved_model: reviewModelFields.resolved_model,
    model_resolution: reviewModelFields.model_resolution,
    rubric_sha256: createHash('sha256').update(String(focus || '')).digest('hex'),
    deterministic_checks_receipt_sha256: detHash,
    author_agent: authorAgent || null,
    author_account: authorAccount || null,
    author_vendor: authorVendor || null,
    reviewer_agent: agentId,
    reviewer_account: entry.account_id || null,
    diversity_ok: diversityOk,
    execution_status: executionStatus,
    review_verdict: reviewVerdict,
    mode: 'fast',
    policy: { min_severity: args.min_severity || 'LOW', lenses: args.lenses || null },
    required_pass_success: (reviewVerdict === 'PASS' || reviewVerdict === 'WARNING') && executionStatus === 'OK',
    passes: [{ role: args.phase || 'fast', agent: agentId, provider: entry.vendor, backend: reviewerIdentity.backend, family: reviewerIdentity.family, model: reviewModelFields.model_used, requested_model: reviewModelFields.requested_model, model_resolution: reviewModelFields.model_resolution, execution_status: executionStatus, adapter: out.review_adapter || null, requested_capabilities: out.requested_capabilities || null, effective_capabilities: out.effective_capabilities || null, attempt_evidence: out.attempt_evidence || null, raw_sha256: createHash('sha256').update(rawReview).digest('hex') }],
    raw_finding_count: parsedFindings.findings.length,
    deduped_finding_count: parsedFindings.findings.length,
    confirmed_finding_count: 0,
    findings: parsedFindings.findings,
    raw_review: rawReview,
    raw_review_sha256: createHash('sha256').update(rawReview).digest('hex'),
    created_at: args.ts || null,
    review_route: dispatchedRoute,
    review_warning_reason: reviewWarningReason,
    chain_attempts: chainAttempts,
  };
  receipt.deterministic_receipt_sha256 = createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
  let receiptPath = null;
  let receiptError = null;
  try {
    if (!args.internal_pass) receiptPath = await writeReviewReceipt(cwd, receipt);
  } catch (e) {
    receiptError = e.message;
  }
  if (receiptError && !args.internal_pass) {
    executionStatus = 'INDETERMINATE';
    reviewVerdict = 'INDETERMINATE';
    status = 'FAIL';
  }
  updateState(state => {
    const providerStateVerdict = executionStatus === 'OK' ? 'OK' : (out?.verdict?.verdict || 'FAILED');
    const providerResetHint = executionStatus === 'OK' ? null : (out?.verdict?.reset_hint || null);
    recordReviewHealth(state, agentId, entry, providerStateVerdict, providerResetHint, out);
    state.tasks[taskId] = {
      ...(state.tasks[taskId] || {}),
      status, worktree: target, branch: out.branch,
      ended_ts: new Date().toISOString(), attempts: chainAttempts.length,
      chain_attempts: chainAttempts,
    };
  });

  try {
    if (!args.internal_pass && receipt?.diff_sha256) recordReviewHandoff(cwd, {
      diff_sha256: receipt.diff_sha256, verdict: reviewVerdict, task_id: receipt.task_id,
      reviewer_agent: agentId, reviewer_vendor: entry.vendor, candidate_sha: candidateSha,
      base_sha: baseSha, summary: `fast review ${reviewVerdict}`,
    });
  } catch {}

  return {
    status,
    task_id: taskId,
    bound_task_id: args.task_id || null,
    review_agent: agentId,
    review_tier: route.tier,
    vendor_used: entry.vendor,
    ...reviewModelFields,
    effort_used: entry.effort || route.effort || null,
    override_applied: effectiveOverrideApplied,
    review_target: target,
    base_sha: baseSha,
    candidate_sha: candidateSha,
    diff_sha256: initialDiffInfo.diff_sha256,
    files_reviewed: initialDiffInfo.files,
    execution_status: executionStatus,
    review_verdict: reviewVerdict,
    review_warning: reviewVerdict === 'WARNING',
    review_adapter: out.review_adapter || null,
    downgrade_reason: out.downgrade_reason || null,
    requested_capabilities: out.requested_capabilities || null,
    effective_capabilities: out.effective_capabilities || null,
    attempt_evidence: out.attempt_evidence || null,
    chain_attempts: chainAttempts,
    read_only_violation: readOnlyViolation,
    diversity_ok: diversityOk,
    review_risk: risk,
    review_route: dispatchedRoute,
    review_warning_reason: reviewWarningReason,
    review_stdout: rawReview,
    findings: parsedFindings.findings,
    finding_parse_error: parseFailure,
    reviewer_identity: reviewerIdentity,
    pass: receipt.passes[0],
    receipt_path: receiptPath,
    receipt_error: receiptError,
    exit_reason: safeExitReason,
    duration_ms: Date.now() - started,
    raw_tail: out.rawTail,
    note: status === 'SUCCESS'
      ? 'Review complete. Findings and verdict are captured from reviewer stdout.'
      : 'Review did not produce a PASS/WARNING verdict. Inspect raw_tail and exit_reason for details.',
  };
}

const REVIEW_LENSES = new Set(['correctness', 'security', 'robustness', 'tests']);

function deepAgents(args) {
  const requested = args.agents === undefined
    ? Object.entries(CONFIG.agents)
        .filter(([id, def]) => id !== CONFIG.entry && !isAgentDisabled(def) && def.role !== 'orchestrator' && def.role !== 'pm')
        .map(([id]) => id)
    : args.agents;
  if (!Array.isArray(requested) || requested.some(id => typeof id !== 'string') || new Set(requested).size !== requested.length) {
    return { error: 'agents must be an array of distinct configured agent IDs.' };
  }
  if (requested.some(id => !CONFIG.agents[id])) return { error: 'agents contains an unknown configured agent ID.' };
  if (requested.length < 3) return { error: 'DEEP_REVIEW_INSUFFICIENT_POOL: need two discovery agents and one separate verifier.' };
  return { agents: requested };
}

function selectDeepAgents(pool, lensesCount, authorIdentity) {
  const poolIdentities = pool.map(id => {
    const def = CONFIG.agents[id];
    const identity = reviewIdentity(def.chain?.[0] || def);
    return { id, identity };
  });
  const families = new Set(poolIdentities.map(i => i.identity.family));
  if (families.size < 2) {
    return { error: 'DEEP_REVIEW_INSUFFICIENT_POOL: reviewer pool must contain at least two distinct model families.' };
  }

  let bestScore = -1;
  let bestSelection = null;

  for (const vItem of poolIdentities) {
    const vId = vItem.id;
    const disPool = pool.filter(id => id !== vId);
    const disAgents = disPool.slice(0, lensesCount);
    if (disAgents.length < lensesCount) continue;

    const authorOk = authorIdentity ? reviewDiversityOk(authorIdentity, vItem.identity) : true;
    const vFamily = vItem.identity.family;
    const diffFamilyCount = disAgents.filter(dId => {
      const dDef = CONFIG.agents[dId];
      return reviewIdentity(dDef.chain?.[0] || dDef).family !== vFamily;
    }).length;

    let score = (authorOk ? 10 : 0) + diffFamilyCount;
    if (score > bestScore) {
      bestScore = score;
      bestSelection = { discoveryAgents: disAgents, verifierAgent: vId };
    }
  }

  if (!bestSelection) {
    return { error: 'DEEP_REVIEW_INSUFFICIENT_POOL: separate verifier unavailable.' };
  }

  return bestSelection;
}

function policyVerdict(findings, minSeverity) {
  const accepted = findings.filter(f => SEVERITY_RANK[f.severity] >= SEVERITY_RANK[minSeverity]);
  if (accepted.some(f => f.status === 'confirmed' && (f.severity === 'CRITICAL' || f.severity === 'HIGH'))) return 'FAIL';
  if (accepted.some(f => f.status === 'confirmed' || f.status === 'needs_manual_review')) return 'WARNING';
  return 'PASS';
}

async function deepReviewTask(args) {
  const receiptCwd = args.cwd || (args.task_id ? loadState().tasks?.[args.task_id]?.cwd : null);
  const boundTask = args.task_id ? loadState().tasks?.[args.task_id] : null;
  const authorAgent = boundTask?.author_agent || boundTask?.agent || args.author_agent || null;
  const authorAccount = boundTask?.author_account || boundTask?.result?.account_id_used || args.author_account || null;
  const authorVendor = boundTask?.author_vendor || boundTask?.vendor_used || args.author_vendor;
  const authorModel  = boundTask?.author_model  || boundTask?.model_used  || args.author_model;
  const authorIdentity = authorVendor
    ? reviewIdentity({
      vendor: authorVendor,
      backend: boundTask?.author_backend,
      family: boundTask?.author_family,
      model: authorModel,
    })
    : null;

  const agentResult = deepAgents(args);
  const lenses = args.lenses === undefined ? ['correctness', 'security'] : args.lenses;
  const minSeverity = String(args.min_severity || 'LOW').toUpperCase();
  if (agentResult.error) return { status: 'FAIL', execution_status: 'INDETERMINATE', review_verdict: 'INDETERMINATE', mode: 'deep', reason: agentResult.error };
  if (!Array.isArray(lenses) || lenses.length < 2 || lenses.some(lens => !REVIEW_LENSES.has(lens))) {
    return { status: 'FAIL', execution_status: 'INDETERMINATE', review_verdict: 'INDETERMINATE', mode: 'deep', reason: 'lenses must be an allowlist of at least two supported review lenses.' };
  }
  if (!Object.hasOwn(SEVERITY_RANK, minSeverity)) {
    return { status: 'FAIL', execution_status: 'INDETERMINATE', review_verdict: 'INDETERMINATE', mode: 'deep', reason: 'min_severity must be LOW, MEDIUM, HIGH, or CRITICAL.' };
  }

  const selection = selectDeepAgents(agentResult.agents, lenses.length, authorIdentity);
  if (selection.error) return { status: 'FAIL', execution_status: 'INDETERMINATE', review_verdict: 'INDETERMINATE', mode: 'deep', reason: selection.error };

  const { discoveryAgents, verifierAgent } = selection;

  const discoveryStarted = Date.now();
  const sourceTarget = boundTask?.worktree || args.worktree || receiptCwd;
  const sourceBefore = sourceTarget ? await snapshotReviewTree(sourceTarget, { scope: 'source', excludePaths: [STATE_PATH] }).catch(() => null) : null;
  if (!sourceBefore) return { status: 'FAIL', execution_status: 'INDETERMINATE', review_verdict: 'INDETERMINATE', mode: 'deep', reason: 'SOURCE_SNAPSHOT_UNAVAILABLE' };
  const passContext = { skipSourceSnapshot: true };
  const settled = await Promise.allSettled(discoveryAgents.map((agent, index) => fastReviewTask({
    ...args, mode: 'fast', phase: `discovery:${lenses[index]}`, focus: [args.focus, `Lens: ${lenses[index]}`].filter(Boolean).join('\n'),
    agent, internal_pass: true, lenses, min_severity: minSeverity,
  }, passContext)));
  const discovery = settled.map((entry, index) => entry.status === 'fulfilled'
    ? { lens: lenses[index], ...entry.value }
    : { lens: lenses[index], execution_status: 'FAILED', review_verdict: 'INDETERMINATE', finding_parse_error: 'PASS_EXCEPTION', review_stdout: String(entry.reason || '') });
  const discoveryFailed = discovery.some(pass => pass.execution_status !== 'OK' || pass.finding_parse_error
    || !parseReviewFindings(pass.review_stdout, { allowBareJson: pass.review_adapter === 'agy-plan-sandbox' }).present);
  const candidates = dedupeReviewFindings(discovery.flatMap(pass => (pass.findings || []).map(finding => ({ ...finding, origins: [...new Set([...(finding.origins || []), pass.review_agent])]}))));
  let verifier = null;
  if (!discoveryFailed) verifier = await fastReviewTask({
    ...args, mode: 'fast', phase: 'verify', focus: [args.focus, 'Verify deduplicated findings only.'].filter(Boolean).join('\n'),
    agent: verifierAgent, candidates, internal_pass: true, lenses, min_severity: minSeverity,
  }, passContext);
  const sourceAfter = await snapshotReviewTree(sourceTarget, { scope: 'source', excludePaths: [STATE_PATH] }).catch(() => null);
  const sourceFailure = !sourceAfter ? 'SOURCE_SNAPSHOT_UNAVAILABLE'
    : !reviewSnapshotsMatch(sourceBefore, sourceAfter) ? 'READ_ONLY_VIOLATION' : null;
  const verifierFailed = !verifier || verifier.execution_status !== 'OK' || verifier.review_verdict === 'INDETERMINATE'
    || verifier.finding_parse_error || !parseReviewFindings(verifier?.review_stdout, {
      requireStatuses: true, allowBareJson: verifier?.review_adapter === 'agy-plan-sandbox',
    }).present;
  const verifierIdentity = verifier ? verifier.reviewer_identity : (verifierAgent ? reviewIdentity(CONFIG.agents[verifierAgent].chain?.[0] || CONFIG.agents[verifierAgent]) : null);
  const verifierDiversityOk = authorIdentity ? reviewDiversityOk(authorIdentity, verifierIdentity) : null;

  const normalized = (verifierFailed || verifierDiversityOk === false) ? [] : dedupeReviewFindings(verifier.findings || []);
  const requiredPassSuccess = !sourceFailure && !discoveryFailed && !verifierFailed && verifierDiversityOk !== false;
  let reviewVerdict = requiredPassSuccess ? policyVerdict(normalized, minSeverity) : 'INDETERMINATE';
  let executionStatus = sourceFailure || (requiredPassSuccess ? 'OK' : 'INDETERMINATE');
  const diffSha = discovery[0]?.diff_sha256 || verifier?.diff_sha256 || null;
  const baseSha = discovery[0]?.base_sha || verifier?.base_sha || null;
  const candidateSha = discovery[0]?.candidate_sha || verifier?.candidate_sha || null;
  const allPasses = [...discovery, ...(verifier ? [verifier] : [])].map(pass => ({
    role: pass.phase || pass.lens || 'verify', agent: pass.review_agent || verifierAgent,
    provider: pass.vendor_used || null, backend: pass.reviewer_identity?.backend || null, family: pass.reviewer_identity?.family || null,
    model: pass.model_used || null, execution_status: pass.execution_status, adapter: pass.review_adapter || null,
    requested_capabilities: pass.requested_capabilities || null, effective_capabilities: pass.effective_capabilities || null,
    raw_sha256: createHash('sha256').update(pass.review_stdout || '').digest('hex'),
  }));
  let detHash = null;
  try {
    const gd = receiptCwd ? await runGit(receiptCwd, ['rev-parse', '--git-common-dir']) : { code: -1 };
    const detPath = gd.code === 0 && diffSha ? resolve(receiptCwd, gd.stdout.trim(), 'aa-reviews', 'deterministic', `${diffSha}.json`) : null;
    if (detPath && existsSync(detPath)) detHash = createHash('sha256').update(readFileSync(detPath)).digest('hex');
  } catch { /* gate validates the deterministic receipt independently */ }
  const receipt = {
    schema: 3, task_id: args.task_id || null, base_sha: baseSha, candidate_sha: candidateSha, diff_sha256: diffSha,
    mode: 'deep', policy: { lenses, min_severity: minSeverity }, execution_status: executionStatus, review_verdict: reviewVerdict,
    author_agent: authorAgent || null,
    author_account: authorAccount || null,
    author_vendor: authorVendor || null,
    reviewer_agent: verifierAgent,
    reviewer_account: CONFIG.agents?.[verifierAgent]?.chain?.[0]?.account_id || null,
    diversity_ok: verifierDiversityOk,
    reviewer_vendor: verifierIdentity?.backend || null,
    reviewer_backend: verifierIdentity?.backend || null,
    reviewer_family: verifierIdentity?.family || null,
    reviewer_model: verifierIdentity?.model || null,
    required_pass_success: requiredPassSuccess, passes: allPasses,
    raw_finding_count: discovery.reduce((count, pass) => count + (pass.findings || []).length, 0),
    deduped_finding_count: candidates.length, confirmed_finding_count: normalized.filter(f => f.status === 'confirmed').length,
    findings: normalized, deterministic_checks_receipt_sha256: detHash,
    raw_review_sha256: createHash('sha256').update([...discovery, ...(verifier ? [verifier] : [])].map(p => p.review_stdout || '').join('\0')).digest('hex'),
    created_at: args.ts || null,
  };
  receipt.deterministic_receipt_sha256 = createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
  let receiptPath = null; let receiptError = null;
  try {
    if (!receiptCwd) throw new Error('cwd is required to write a deep review receipt.');
    receiptPath = await writeReviewReceipt(receiptCwd, receipt);
  } catch (error) { receiptError = error.message; }
  if (receiptError) {
    executionStatus = 'INDETERMINATE';
    reviewVerdict = 'INDETERMINATE';
  }
  try {
    if (receiptCwd && receipt?.diff_sha256) recordReviewHandoff(receiptCwd, {
      diff_sha256: receipt.diff_sha256, verdict: reviewVerdict, task_id: receipt.task_id,
      reviewer_agent: verifierAgent, reviewer_vendor: receipt.reviewer_vendor, candidate_sha: candidateSha,
      base_sha: baseSha, summary: `deep review ${reviewVerdict}`,
    });
  } catch {}
  return {
    status: reviewStatus(reviewVerdict), mode: 'deep', review_agent: verifierAgent, discovery_agents: discoveryAgents,
    base_sha: baseSha, candidate_sha: candidateSha, diff_sha256: diffSha, execution_status: executionStatus,
    review_verdict: reviewVerdict, findings: normalized, raw_finding_count: receipt.raw_finding_count,
    deduped_finding_count: candidates.length, confirmed_finding_count: receipt.confirmed_finding_count,
    diversity_ok: verifierDiversityOk, reviewer_identity: verifierIdentity,
    passes: allPasses, receipt_path: receiptPath, receipt_error: receiptError, duration_ms: Date.now() - discoveryStarted,
    reason: sourceFailure || (executionStatus === 'OK' ? null : 'DEEP_REVIEW_PASS_FAILED_OR_MALFORMED'),
  };
}

function sanitizePublicReviewArgs(args) {
  if (!args || typeof args !== 'object') return {};
  const clean = { ...args };
  delete clean._is_recursion;
  delete clean._review_task_id;
  delete clean._review_started;
  delete clean._chain_attempts;
  delete clean._initial_override_applied;
  delete clean._internal_pass;
  delete clean.internal_pass;
  for (const key of Object.keys(clean)) {
    if (key.startsWith('_')) {
      delete clean[key];
    }
  }
  return clean;
}

async function reviewTask(args = {}) {
  const cleanArgs = sanitizePublicReviewArgs(args);
  const mode = cleanArgs.mode === undefined ? 'fast' : cleanArgs.mode;
  if (mode !== 'fast' && mode !== 'deep') return { error: 'mode must be fast or deep.' };
  if (mode === 'deep') return deepReviewTask(cleanArgs);
  return fastReviewTask(cleanArgs, null);
}

// ─── Tool definitions ─────────────────────────────────────────────────────────
export const TOOLS = [
  {
    name: 'aa_operating_plan',
    description: 'Validate confirmed PM requirements and plan configured dispatchable worker candidates using fresh observed quota. Does not dispatch; missing routes/telemetry remain unavailable.',
    inputSchema: { type: 'object', properties: { pm_session_id: { type: 'string' } }, required: ['pm_session_id'] },
  },
  {
    name: 'aa_hierarchy',
    description: 'Returns the hierarchy graph of configured agents, including chain tiers per agent.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'aa_agents',
    description: 'Returns flat list of defined agents with chain, role, review_only, dispatchable, and route_kind metadata. The desktop PM is not dispatchable as a worker.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'aa_delegate',
    description: 'Dispatch a coding task to a specific agent. Tries chain tiers in order, failing over on QUOTA_EXHAUSTED/TIMEOUT/BACKEND_AUTH_FAILED/silent-bail. Returns status, vendor/model used, override_applied, effective_chain, chain attempt history, file diff, and merge/discard commands.',
    inputSchema: {
      type: 'object',
      properties: {
        agent:  { type: 'string', description: 'Agent ID from config.' },
        pm_session_id: { type: 'string', description: 'Apply confirmed requirements and dynamic worker policy from this PM relay session.' },
        task:   { type: 'string', description: 'Precise task for the agent.' },
        focus_paths: { type: 'array', items: { type: 'string' }, description: 'Advisory soft-scope file paths to start from (not a hard lock).' },
        verify_cmd: { type: 'string', description: 'Single verification command; worker commits and exits on first pass.' },
        cwd:    { type: 'string', description: 'Absolute path to the git repository.' },
        tier:   { type: 'integer', description: 'Chain start index (0-based). Skip preceding tiers and begin at this tier. Default: 0.' },
        vendor: { type: 'string', description: 'Override vendor for the start tier. Supported: claude|codex|chatgpt|antigravity. "chatgpt" is an alias for "codex".' },
        model:  { type: 'string', description: 'Override model for the start tier. Examples: "gpt-6.2-sol", "gpt-6-luna", "gemini-4-hydrogen-high". If vendor differs from the tier\'s vendor, only this model is used (no model inheritance).' },
        effort: { type: 'string', description: 'Override effort for the start tier. Examples: "high", "low". If vendor differs from the tier\'s vendor, only this effort is used.' },
        difficulty: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Optional task difficulty routing hint ("low"|"medium" prefers fast/economical tiers like gpt-6-luna; "high" prefers flagship coding tiers like gpt-6.2-sol or hydrogen-xhigh).' },
      },
      required: ['agent', 'task', 'cwd'],
    },
  },
  {
    name: 'aa_delegate_many',
    description: 'Dispatch up to four coding tasks concurrently, with one distinct agent per task. Returns an input-ordered result for every task after all complete.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: 'One to four aa_delegate argument objects, each using a distinct agent.',
          items: {
            type: 'object',
            properties: {
              agent:  { type: 'string', description: 'Agent ID from config.' },
              pm_session_id: { type: 'string' },
              task:   { type: 'string', description: 'Precise task for the agent.' },
              focus_paths: { type: 'array', items: { type: 'string' }, description: 'Advisory soft-scope file paths to start from (not a hard lock).' },
              verify_cmd: { type: 'string', description: 'Single verification command; worker commits and exits on first pass.' },
              cwd:    { type: 'string', description: 'Absolute path to the git repository.' },
              tier:   { type: 'integer', description: 'Optional chain start index (0-based).' },
              vendor: { type: 'string', description: 'Optional start-tier vendor override.' },
              model:  { type: 'string', description: 'Optional start-tier model override.' },
              effort: { type: 'string', description: 'Optional start-tier effort override.' },
              difficulty: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Optional task difficulty routing hint.' },
            },
            required: ['agent', 'task', 'cwd'],
          },
        },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'aa_dispatch',
    description: 'Start one coding task, or up to four tasks using distinct agents, in detached background processes. Returns task IDs immediately without waiting for completion. Supports optional steerable:true for codex app-server tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        agent:     { type: 'string', description: 'Agent ID from config (single-task form).' },
        pm_session_id: { type: 'string' },
        task:      { type: 'string', description: 'Precise task for the agent (single-task form).' },
        focus_paths: { type: 'array', items: { type: 'string' }, description: 'Advisory soft-scope file paths to start from (not a hard lock).' },
        verify_cmd: { type: 'string', description: 'Single verification command; worker commits and exits on first pass.' },
        cwd:       { type: 'string', description: 'Absolute path to the git repository (single-task form).' },
        tier:      { type: 'integer', description: 'Optional chain start index (single-task form).' },
        vendor:    { type: 'string', description: 'Optional start-tier vendor override (single-task form).' },
        model:     { type: 'string', description: 'Optional start-tier model override (single-task form).' },
        effort:    { type: 'string', description: 'Optional start-tier effort override (single-task form).' },
        difficulty:{ type: 'string', enum: ['low', 'medium', 'high'], description: 'Optional task difficulty routing hint.' },
        steerable: { type: 'boolean', description: 'Optional flag to launch via codex app-server steerable path (single-task form).' },
        tasks: {
          type: 'array', minItems: 1, maxItems: 4,
          description: 'Array form: one to four task objects, each using a distinct agent.',
          items: {
            type: 'object',
            properties: {
              agent:     { type: 'string' },
              pm_session_id: { type: 'string' },
              task:      { type: 'string' },
              focus_paths: { type: 'array', items: { type: 'string' }, description: 'Advisory soft-scope file paths to start from (not a hard lock).' },
              verify_cmd: { type: 'string', description: 'Single verification command; worker commits and exits on first pass.' },
              cwd:       { type: 'string' },
              tier:      { type: 'integer' },
              vendor:    { type: 'string' },
              model:     { type: 'string' },
              effort:    { type: 'string' },
              difficulty:{ type: 'string', enum: ['low', 'medium', 'high'] },
              steerable: { type: 'boolean' },
            },
            required: ['agent', 'task', 'cwd'],
          },
        },
      },
      oneOf: [
        { required: ['agent', 'task', 'cwd'] },
        { required: ['tasks'] },
      ],
    },
  },
  {
    name: 'aa_status',
    description: 'Read persisted background-task status. With no task_ids, returns all RUNNING tasks. Includes lifecycle phase, heartbeat, active route, elapsed_ms, and pid.',
    inputSchema: {
      type: 'object',
      properties: {
        task_ids: { type: 'array', items: { type: 'string' }, description: 'Optional task IDs to inspect.' },
      },
    },
  },
  {
    name: 'aa_collect',
    description: 'Poll background tasks every 1000ms for at most 120000ms, returning completed tasks with persisted results separately from tasks still running.',
    inputSchema: {
      type: 'object',
      properties: {
        task_ids: { type: 'array', minItems: 1, items: { type: 'string' } },
        timeout_ms: { type: 'number', minimum: 0, maximum: 120000 },
      },
      required: ['task_ids', 'timeout_ms'],
    },
  },
  {
    name: 'aa_kill',
    description: 'Terminate a running background task process (including its process tree on Windows) and persist KILLED status.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'aa_review',
    description: 'Dispatch a read-only review. fast (default) preserves one-reviewer compatibility; deep runs parallel discovery lenses and a separate verifier, then writes a schema-3 receipt.',
    inputSchema: {
      type: 'object',
      properties: {
        agent:    { type: 'string', description: 'Agent ID to use for review. Defaults to auto-selected route.' },
        tier:     { type: 'integer', description: 'Optional chain start index (0-based) for review agent.' },
        task_id:  { type: 'string', description: 'Optional controller task ID. Its persisted worktree/base_sha/candidate_sha/author vendor override manual review inputs.' },
        cwd:      { type: 'string', description: 'Absolute path to the destination git repository; required unless task_id supplies controller cwd.' },
        worktree: { type: 'string', description: 'Optional absolute path of a coder worktree to review in-place.' },
        focus:    { type: 'string', description: 'Optional review focus area.' },
        base_sha: { type: 'string', description: 'Optional immutable base commit. Defaults to target HEAD~1.' },
        candidate_sha: { type: 'string', description: 'Optional immutable candidate commit. Defaults to target HEAD.' },
        author_vendor: { type: 'string', description: 'Optional coding-author provider; auto-selection prefers a different review provider.' },
        vendor:   { type: 'string', description: 'Override vendor for the review tier. Supported: claude|codex|chatgpt|antigravity.' },
        model:    { type: 'string', description: 'Override model for the review tier. Example: "Gemini 3.5 Flash (High)".' },
        effort:   { type: 'string', description: 'Override effort for the review tier. Example: "high".' },
        mode:     { type: 'string', enum: ['fast', 'deep'], description: 'Review policy. fast is one compatible reviewer; deep requires two discovery agents plus a separate verifier.' },
        lenses:   { type: 'array', items: { type: 'string', enum: ['correctness', 'security', 'robustness', 'tests'] }, description: 'Optional deep-mode discovery lens allowlist; at least two.' },
        agents:   { type: 'array', items: { type: 'string' }, description: 'Optional distinct configured IDs for deep mode; two discoveries and a separate verifier are required.' },
        min_severity: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'], description: 'Lowest severity included in deep policy verdict.' },
        ts:       { type: 'string', description: 'Caller-supplied receipt timestamp. Stored verbatim; aa_review does not synthesize it.' },
      },
    },
  },
  {
    name: 'aa_quota',
    description: 'Get quota and availability status of agents.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Optional agent ID to filter.' },
      },
    },
  },
  {
    name: 'aa_steer',
    description: 'Steer an active steerable codex app-server task by sending a message.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID of the steerable task.' },
        message: { type: 'string', description: 'Steering instruction or message text.' },
      },
      required: ['task_id', 'message'],
    },
  },
  {
    name: 'aa_interrupt',
    description: 'Interrupt an active steerable codex app-server task and mark status as INTERRUPTED.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID of the steerable task.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'aa_threads',
    description: 'List active codex app-server threads.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'aa_handoff_save',
    description: 'Persist structured PM handoff state under .git/aa-handoff.jsonl without changing git status.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        goal: { type: 'string' },
        confirmed_requirements: { type: 'array', items: { type: 'string' } },
        decisions: { type: 'array', items: { type: 'string' } },
        next_queue: { type: 'array', items: { type: 'string' } },
        note: { type: 'string' },
        last_pm_host: { type: 'string' },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'aa_handoff_resume',
    description: 'Read .git/aa-handoff.jsonl, git state, and the active aa_agents summary to return a resume bundle and prompt.',
    inputSchema: {
      type: 'object',
      properties: { cwd: { type: 'string' } },
      required: ['cwd'],
    },
  },
  RELAY_TOOL,
  { ...RELAY_TOOL, name: 'reserve_delegate' },
];

export async function handleToolCall(name, args = {}) {
  if (name === 'aa_operating_plan') return CONFIG_ERROR ? { error: CONFIG_ERROR } : operatingPlan(args);
  if (name === 'aa_hierarchy') return getHierarchy();
  if (name === 'aa_agents') return getAgents();
  if (name === 'aa_handoff_save' || name === 'aa_handoff_resume') {
    const { cwd, ...patch } = args || {};
    if (!cwd) return { ok: false, error: 'Missing required arg: cwd' };
    if (typeof cwd !== 'string' || !cwd.trim()) return { ok: false, error: 'Invalid arg: cwd' };
    try {
      return name === 'aa_handoff_save'
        ? saveHandoffJournal(cwd, patch)
        : buildResumeBundle(cwd, { agentsRoster: getAgents() });
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }
  if (name === 'aa_delegate') return delegateTask(args);
  if (name === 'reserve_delegate' || name === 'reserve_relay') return reserveRelay(args);
  if (name === 'aa_delegate_many') return delegateManyTasks(args);
  if (name === 'aa_dispatch') return dispatchTasks(args);
  if (name === 'aa_status') return statusTasks(args);
  if (name === 'aa_collect') return collectTasks(args);
  if (name === 'aa_kill') return killTask(args);
  if (name === 'aa_review') return reviewTask(args);
  if (name === 'aa_quota') return getQuotaStatus(args);
  if (name === 'aa_steer') return steerTask(args);
  if (name === 'aa_interrupt') return interruptTask(args);
  if (name === 'aa_threads') return listThreadsTask(args);

  const error = new Error(`unknown tool: ${name}`);
  error.code = -32601;
  throw error;
}

// The shim owns stdio and invokes this only for the detached background path.
export { runBackgroundTask };
