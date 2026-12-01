// adapters/agy.mjs — Antigravity (agy) dispatch adapter for Agent Assemble
// Ported from conductor-mcp.mjs (verified production code).
// Zero-dep except node-pty (optional, soft-dep via dynamic import).

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { capEffort } from './effort-policy.mjs';
import { resolveModels } from '../bridge/tools/resolve-models.mjs';
import {
  QUOTA_RE,
  DEAD_RE,
  TOS_RECERT_RE,
  TRANSIENT_RE,
  RATE_LIMITED_RE,
  RESET_RE,
  stripAnsi,
  buildErrorRegion,
} from './error-classifier.mjs?v=p0-tos-20261201';
import { extractQuotaScope } from './quota-scope.mjs';

// Re-exported for backward compatibility: other modules (tests, agy.mjs
// consumers) import these regexes and helpers directly from this file. The
// canonical definitions live in error-classifier.mjs.
export { QUOTA_RE, DEAD_RE, TOS_RECERT_RE, TRANSIENT_RE, RATE_LIMITED_RE, RESET_RE, stripAnsi, buildErrorRegion };

const HOME = process.env.USERPROFILE || process.env.HOME || homedir();
const AGY_BIN_DIR = process.env.AA_AGY_DIR
  || join(HOME, 'AppData', 'Local', 'agy', 'bin');
export const AGY_BIN = process.env.AA_AGY_BIN
  || join(AGY_BIN_DIR, process.platform === 'win32' ? 'agy.exe' : 'agy');
// Empirical probe evidence: `agy --print-timeout 0` exits immediately with exit code 1 and stderr: "Error: timeout waiting for cascade to start running".
// agy CLI print mode requires a positive duration string. When timeout is 0/unset, we default to '24h' as a practical upper-bound fallback limit, not true unlimited.
const rawPrintTimeout = process.env.AA_AGY_PRINT_TIMEOUT;
export const AGY_PRINT_TIMEOUT = (!rawPrintTimeout || rawPrintTimeout === '0' || rawPrintTimeout === '0s') ? '24h' : rawPrintTimeout;
export const AGY_IDLE_MS = Number(process.env.AA_AGY_IDLE_MS ?? 0);
const ALIAS_TTL_MS = 5 * 60 * 1000;
const ROUTING_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'routing.json');

function log(...parts) {
  process.stderr.write(`[aa-agy] ${parts.join(' ')}\n`);
}

// git worktree add mutates the shared repository index and must not overlap.
let worktreeMutex = Promise.resolve();

function withWorktreeMutex(fn) {
  const previous = worktreeMutex;
  let release;
  worktreeMutex = new Promise(resolve => { release = resolve; });
  return previous.then(fn).finally(release);
}



export function agyEnv() {
  return {
    ...process.env,
    PATH: [AGY_BIN_DIR, process.env.PATH || ''].filter(Boolean).join(delimiter),
  };
}

function latestFileMtime(watchDir) {
  let latest = 0;
  let files = 0;

  const scan = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }

    for (const entry of entries) {
      if (files >= 5000) return;
      if (entry.name === '.git' || entry.name === 'node_modules') continue;

      const path = join(dir, entry.name);
      const entryDepth = depth + 1;
      if (entry.isDirectory()) {
        if (entryDepth <= 6) scan(path, entryDepth);
        continue;
      }
      if (entryDepth > 6 || !entry.isFile()) continue;

      files += 1;
      try { latest = Math.max(latest, statSync(path).mtimeMs); } catch { /* file changed during scan */ }
    }
  };

  try { scan(watchDir, 0); } catch { /* best-effort heartbeat */ }
  return latest;
}

function startWatchHeartbeat(watchDir, idleMs, bumpIdle) {
  if (!watchDir || !idleMs || idleMs <= 0) return null;

  let previous = latestFileMtime(watchDir);
  const interval = Math.min(15_000, idleMs / 4);
  return setInterval(() => {
    try {
      const latest = latestFileMtime(watchDir);
      if (latest > previous) bumpIdle();
      previous = latest;
    } catch { /* best-effort heartbeat */ }
  }, interval);
}

// ─── runProc (pipe-based, fallback) ─────────────────────────────────────────
// options.stdin: optional string written to child stdin then closed (for codex exec -).
export function runProc(bin, args, { cwd, env, wallMs, idleMs, stdin, watchDir, stdinDelayMs = 0 }) {
  return new Promise(resolve => {
    const started = Date.now();
    let stdout = '', stderr = '';
    let timedOut = false, idleTimedOut = false, done = false, stdinError = null;
    let stdinPending = stdin != null;
    let stdinTimer = null;
    let processStarted = false;

    const child = spawn(bin, args, { cwd, env, windowsHide: true });
    child.on('spawn', () => { processStarted = true; });

    // EPIPE is asynchronous on Windows when a CLI exits before consuming stdin.
    // Always consume it so a prompt fallback cannot terminate this process.
    child.stdin.on('error', error => {
      stdinError = error;
      stderr += `\n[stdin error] ${error.code || error.message}`;
    });

    // An optional review-only delay lets a quick-exit CLI close its pipe first,
    // making the input failure deterministic even on buffered platforms.
    const sendStdin = () => {
      stdinPending = false;
      try { child.stdin.write(stdin, 'utf8'); child.stdin.end(); } catch (error) {
        stdinError = error;
        stderr += `\n[stdin error] ${error.code || error.message}`;
      }
    };
    if (stdin != null) {
      if (stdinDelayMs > 0) stdinTimer = setTimeout(sendStdin, stdinDelayMs);
      else sendStdin();
    }

    const killTree = () => {
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        } else {
          child.kill('SIGKILL');
        }
      } catch { /* best-effort */ }
    };

    const wall = (wallMs && wallMs > 0) ? setTimeout(() => { timedOut = true; killTree(); }, wallMs) : null;
    let idle = (idleMs && idleMs > 0) ? setTimeout(() => { idleTimedOut = true; killTree(); }, idleMs) : null;
    const bumpIdle = () => {
      if (idleMs && idleMs > 0 && idle) {
        clearTimeout(idle);
        idle = setTimeout(() => { idleTimedOut = true; killTree(); }, idleMs);
      }
    };
    const heartbeat = (idleMs && idleMs > 0 && watchDir) ? startWatchHeartbeat(watchDir, idleMs, bumpIdle) : null;

    const finish = code => {
      if (done) return;
      done = true;
      if (wall) clearTimeout(wall);
      if (idle) clearTimeout(idle);
      if (heartbeat) clearInterval(heartbeat);
      if (stdinTimer) clearTimeout(stdinTimer);
      if (stdinPending) {
        stdinError = new Error('child exited before stdin was written');
        stderr += '\n[stdin error] child exited before stdin was written';
      }
      resolve({ code: stdinError ? -1 : code, stdout, stderr, timedOut, idleTimedOut, ms: Date.now() - started, process_started: processStarted });
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk.toString(); bumpIdle(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); bumpIdle(); });
    child.on('error', error => { stderr += `\n[spawn error] ${error.message}`; finish(-1); });
    child.on('close', code => finish(code));
  });
}

// ─── runPty (ConPTY — verified fix for Windows pipe-spawn silent failure) ────
export async function runPty(bin, args, { cwd, env, wallMs, idleMs, watchDir }) {
  let pty;
  try {
    const mod = await import('node-pty');
    pty = mod.default || mod;
  } catch (err) {
    log(`node-pty unavailable, falling back to pipe spawn: ${err.message}`);
    return runProc(bin, args, { cwd, env, wallMs, idleMs, watchDir });
  }

  return new Promise(resolve => {
    const started = Date.now();
    let stdout = '';
    let timedOut = false, idleTimedOut = false, done = false;

    let term;
    try { term = pty.spawn(bin, args, {
      name: 'xterm-256color',
      cols: 120,
      rows: 40,
      cwd,
      env,
    }); } catch (err) { resolve({ code: -1, stdout: '', stderr: `[spawn error] ${err.message}`, timedOut: false, idleTimedOut: false, ms: Date.now() - started, process_started: false }); return; }

    const finish = code => {
      if (done) return;
      done = true;
      if (wall) clearTimeout(wall);
      if (idle) clearTimeout(idle);
      if (heartbeat) clearInterval(heartbeat);
      resolve({ code, stdout, stderr: '', timedOut, idleTimedOut, ms: Date.now() - started, process_started: true });
    };

    const kill = () => { try { term.kill(); } catch { /* best effort */ } };

    const wall = (wallMs && wallMs > 0) ? setTimeout(() => { timedOut = true; kill(); }, wallMs) : null;
    let idle = (idleMs && idleMs > 0) ? setTimeout(() => { idleTimedOut = true; kill(); }, idleMs) : null;
    const bumpIdle = () => {
      if (idleMs && idleMs > 0 && idle) {
        clearTimeout(idle);
        idle = setTimeout(() => { idleTimedOut = true; kill(); }, idleMs);
      }
    };
    const heartbeat = (idleMs && idleMs > 0 && watchDir) ? startWatchHeartbeat(watchDir, idleMs, bumpIdle) : null;

    term.onData(data => { stdout += data; bumpIdle(); });
    term.onExit(event => finish(event.exitCode ?? 0));
  });
}

// ─── classifyAgy — success-signal-first, bounded errorRegion ─────────────────
// IMPORTANT: exitOk && (hasResultOk || hasDiff) is checked BEFORE any
// DEAD/QUOTA regex. This prevents the agent's own task content (which may
// legitimately discuss "auth", "403", "rate limit", etc.) from triggering
// spurious failover — an actual past production bug.
export function classifyAgy(result, diffInfo, options = {}) {
  // 1. TIMEOUT wins unconditionally.
  if (result.timedOut || result.idleTimedOut) {
    return {
      verdict: 'TIMEOUT',
      reason: result.idleTimedOut ? 'agy idle-timeout(no output)' : 'agy wall-timeout',
      reset_hint: null,
    };
  }

  // 2. Positive success signal — checked BEFORE broad substring scans.
  const exitOk = result.code === 0;
  if (options.reviewMode === true && exitOk && stripAnsi(result.stdout).trim().length > 0) {
    return { verdict: 'OK', reason: 'agy review exit 0 with output', reset_hint: null };
  }
  const hasResultOk = /RESULT_OK::/.test(stripAnsi(result.stdout));
  const hasDiff = (diffInfo?.files?.length ?? 0) > 0;
  if (exitOk && (hasResultOk || hasDiff)) {
    return {
      verdict: 'OK',
      reason: hasDiff ? 'agy exit 0 with git diff' : 'agy exit 0 with RESULT_OK sentinel',
      reset_hint: null,
    };
  }

  // 3. Stderr-first bounded evidence region (real provider errors land on
  //    stderr; stdout is agent/task echo). See buildErrorRegion doc comment.
  const errorRegion = buildErrorRegion(result.stdout, result.stderr);

  // 4. DEAD / TRANSIENT / QUOTA — applied only to bounded errorRegion.
  if (TOS_RECERT_RE.test(errorRegion)) return { verdict: 'TOS_RECERT_REQUIRED', reason: 'agy account protection brake: ToS recertification or 403 permission_denied', reset_hint: null, quota_scope: 'account' };
  if (DEAD_RE.test(errorRegion) || /login|sign.?in|auth|oauth|permission_denied|forbidden|\b403\b/i.test(errorRegion)) {
    return { verdict: 'DEAD', reason: 'agy auth failed or login required', reset_hint: null };
  }
  if (/MODEL_CAPACITY_EXHAUSTED|\b503\b|overloaded|temporarily unavailable/i.test(errorRegion)) {
    return { verdict: 'TRANSIENT', reason: 'agy transient service capacity failure', reset_hint: null };
  }
  if (QUOTA_RE.test(errorRegion) || /resource_exhausted|exhausted your capacity|(?:usage|quota) limit reached/i.test(errorRegion)) {
    const match = errorRegion.match(RESET_RE);
    return {
      verdict: 'QUOTA_EXHAUSTED',
      reason: 'agy quota/capacity marker detected',
      reset_hint: match ? match[1].trim() : null,
      quota_scope: extractQuotaScope(errorRegion),
    };
  }
  if (TRANSIENT_RE.test(errorRegion)) {
    return { verdict: 'TRANSIENT', reason: 'agy transient service or network failure', reset_hint: null };
  }
  if (RATE_LIMITED_RE.test(errorRegion)) {
    return { verdict: 'RATE_LIMITED', reason: 'agy rate limited (429), no quota-exhausted marker', reset_hint: null };
  }

  // 5. exit 0 but no success signal — silent bail.
  if (exitOk) {
    return {
      verdict: 'SILENT_BAIL',
      reason: 'agy exit 0 but no RESULT_OK sentinel and no diff (possible silent bail)',
      reset_hint: null,
    };
  }

  return { verdict: 'FAILED', reason: `agy exit ${result.code}`, reset_hint: null };
}

// ─── createWorktree ──────────────────────────────────────────────────────────
export async function createWorktree(cwd, sessionId, tierId) {
  return withWorktreeMutex(async () => {
    const safeTier = tierId.replace(/[^a-zA-Z0-9_-]/g, '-');
    const branch = `aa/${sessionId}/${safeTier}`;
    const worktree = join(tmpdir(), 'aa-worktrees', sessionId, safeTier);

    if (existsSync(worktree)) rmSync(worktree, { recursive: true, force: true });
    mkdirSync(dirname(worktree), { recursive: true });

    const result = await runProc('git', ['-C', cwd, 'worktree', 'add', '-b', branch, worktree, 'HEAD'], {
      cwd,
      env: process.env,
      wallMs: 30_000,
      idleMs: 30_000,
    });

    if (result.code !== 0) {
      throw new Error(`failed to create worktree: ${stripAnsi(result.stderr || result.stdout)}`);
    }

    return { worktree, branch };
  });
}

export function parseAgyStreamJson(rawStdout) {
  let recognized = false;
  let conversationId = null;
  let stepCount = 0;
  let result = null;
  const deltas = [];
  for (const line of stripAnsi(rawStdout).split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    switch (entry?.event) {
      case 'init':
        conversationId = entry.conversation_id ?? conversationId;
        break;
      case 'step_update': {
        stepCount++;
        const delta = entry.text_delta ?? entry.step?.text_delta ?? entry.step_update?.text_delta;
        if (typeof delta === 'string') deltas.push(delta);
        break;
      }
      case 'result':
        result = entry.result;
        break;
      default:
        continue;
    }
    recognized = true;
  }

  const terminalStatus = result?.status || null;
  const structuredOutput = result?.structured_output || null;
  const usage = result?.usage || null;
  let responseText;
  if (structuredOutput && typeof structuredOutput === 'object') {
    const { findings, summary, verdict } = structuredOutput;
    responseText = Array.isArray(findings)
      ? `${summary ? summary + '\n' : ''}REVIEW_FINDINGS_JSON: ${JSON.stringify({ findings })}\n${verdict || ''}`.trim()
      : JSON.stringify(structuredOutput);
  } else {
    responseText = typeof result?.response === 'string' && result.response.length > 0
      ? result.response : deltas.join('');
  }
  const rawErr = typeof result?.error === 'string' ? result.error : (result?.error?.message || (result?.error ? JSON.stringify(result.error) : terminalStatus));
  const hasFinalResponse = Boolean(structuredOutput && typeof structuredOutput === 'object')
    || (typeof result?.response === 'string' && result.response.trim().length > 0);
  let errorText = terminalStatus && terminalStatus !== 'SUCCESS' ? `ERROR: ${rawErr}` : null;
  if (!errorText && !hasFinalResponse && Array.isArray(result?.denied_actions) && result.denied_actions.length > 0) {
    errorText = `ERROR: agy headless permission denied (${result.denied_actions.map(denial => denial?.action || denial?.display_name || 'tool').join(', ')})`;
  }
  return { recognized, conversationId, stepCount, terminalStatus, structuredOutput, responseText, errorText, usage };
}

export function normalizeAgyEffort(effort, { allowUncapped = false } = {}) {
  if (allowUncapped === true) {
    const normalized = String(effort).toLowerCase();
    if (normalized === 'med') return 'medium';
    return ['low', 'medium', 'high', 'xhigh', 'max'].includes(normalized) ? normalized : undefined;
  }
  try {
    const capped = capEffort(effort, 'medium');
    return ['low', 'medium'].includes(capped) ? capped : undefined;
  } catch {
    return undefined;
  }
}

export function supportsAgyEffort(cliModel) {
  if (!cliModel || typeof cliModel !== 'string') return false;
  const m = cliModel.trim();
  if (/^(Gemini|Claude|unknown)/i.test(m)) return false;
  if (/-(low|medium|high|xhigh|max)$/i.test(m)) return false;
  return true;
}

export function isModelAlias(cliModel) {
  return typeof cliModel === 'string' && cliModel.trim().startsWith('@');
}

function loadRoutingAliases() {
  try { return JSON.parse(readFileSync(ROUTING_PATH, 'utf8')).aliases || {}; } catch { return {}; }
}

export async function resolveAgyModel(cliModel, options = {}) {
  if (!isModelAlias(cliModel)) {
    return { requested: cliModel, resolved: cliModel, source: 'literal', stale: false, observed_at: null };
  }
  const aliases = options.aliases || loadRoutingAliases();
  const spec = aliases[cliModel];
  if (!spec || typeof spec !== 'object') {
    throw new Error(`Unknown model alias '${cliModel}' — not in bridge/routing.json aliases`);
  }
  const result = await resolveModels(
    { aliases: { [cliModel]: spec } },
    {
      agyBin: options.agyBin || AGY_BIN,
      cachePath: options.cachePath,
      ttlMs: options.ttlMs ?? ALIAS_TTL_MS,
      timeoutMs: options.timeoutMs,
      refresh: options.refresh,
      models: options.models,
      allowStaleCache: false,
      strictCatalog: true,
    }
  );
  if (!result.resolved || result.unresolved.includes(cliModel) || !result.resolved[cliModel]) {
    throw new Error(`Failed to resolve model alias '${cliModel}': ${result.reason || 'no unambiguous match (empty/ambiguous/offline-stale)'}`);
  }
  return {
    requested: cliModel,
    resolved: result.resolved[cliModel],
    source: result.source,
    stale: result.stale,
    observed_at: result.fetched_at,
  };
}
export function toWslPath(winPath) {
  if (!winPath || typeof winPath !== 'string') return winPath;
  const trimmed = winPath.trim();
  const driveMatch = /^([A-Za-z]):[\\/](.*)$/.exec(trimmed);
  if (driveMatch) {
    const drive = driveMatch[1].toLowerCase();
    const rest = driveMatch[2].replace(/\\/g, '/').replace(/^\/+/, '');
    return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
  }
  return trimmed.replace(/\\/g, '/');
}

export function isWslTier(tier) {
  return String(tier?.transport || '').trim().toLowerCase() === 'wsl';
}

export function buildAgyArgv(tier, prompt, worktree, options = {}) {
  const allowUncapped = options.allowUncappedEffort === true;
  const hasEffort = tier.effort != null && tier.effort !== '';
  const normEffort = hasEffort ? normalizeAgyEffort(tier.effort, { allowUncapped }) : null;
  if (hasEffort && normEffort === undefined) {
    throw new Error(invalidAgyEffortMessage(tier.effort, allowUncapped));
  }
  const targetDir = isWslTier(tier) ? toWslPath(worktree) : worktree;
  const args = [];
  const isPlan = options.mode === 'plan';
  const headlessReview = options.reviewMode === true && !isPlan;
  if (isPlan) {
    args.push('--mode', 'plan', '--sandbox');
  } else {
    if (headlessReview) args.push('--dangerously-skip-permissions', '--sandbox');
    else args.push(options.sandbox === true ? '--sandbox' : '--dangerously-skip-permissions');
    if (options.mode) args.push('--mode', options.mode);
  }
  if ((options.disableSlashCommands ?? headlessReview) === true) args.push('--disable-slash-commands');
  if (options.outputFormat) args.push('--output-format', String(options.outputFormat));
  if (options.jsonSchema != null) {
    args.push('--json-schema', typeof options.jsonSchema === 'string' ? options.jsonSchema : JSON.stringify(options.jsonSchema));
  }
  let settings = options.settings;
  if (headlessReview) {
    let inlineSettings = settings ?? {};
    if (typeof settings === 'string') {
      try {
        inlineSettings = JSON.parse(settings);
      } catch {
        inlineSettings = null;
      }
    }
    if (inlineSettings && typeof inlineSettings === 'object' && !Array.isArray(inlineSettings)) {
      const permissions = inlineSettings.permissions;
      settings = {
        ...inlineSettings,
        permissions: {
          ...permissions,
          deny: [...new Set([
            ...(Array.isArray(permissions?.deny) ? permissions.deny : []),
            'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'notebook_edit',
          ])],
        },
      };
    }
  }
  if (settings != null) {
    args.push('--settings', typeof settings === 'string' ? settings : JSON.stringify(settings));
  }
  args.push(
    '--add-dir', targetDir,
    '--model', tier.cliModel,
    '--print-timeout', AGY_PRINT_TIMEOUT,
    '-p', prompt,
  );
  if (normEffort && supportsAgyEffort(tier.cliModel)) {
    args.push('--effort', normEffort);
  }
  return args;
}

function invalidAgyEffortMessage(effort, allowUncapped) {
  return `Invalid AGY effort '${effort}'. Must be ${allowUncapped ? 'low, medium, med, high, xhigh, or max' : 'low, medium, or high'}.`;
}

// ─── dispatchAgy ────────────────────────────────────────────────────────────
function resolveWslWallMs(wallMs) {
  if (wallMs == null) return 900_000;
  const n = Number(wallMs);
  return !Number.isFinite(n) || n <= 0 ? 0 : n;
}

export function buildWslSpawnArgs({ wslDistro, worktree, wslBin, agyArgs = [], wallMs, wslUser = 'ubuntu' }) {
  const effective = resolveWslWallMs(wallMs);
  const prefix = ['-d', wslDistro, '-u', wslUser, '--cd', worktree, '-e'];
  if (effective <= 0) return [...prefix, wslBin, ...agyArgs];
  const wallSec = Math.max(1, Math.ceil(effective / 1000));
  return [...prefix, 'timeout', '--kill-after=10s', '--signal=TERM', `${wallSec}s`, wslBin, ...agyArgs];
}

export function computeWslHostWallMs(wallMs) {
  const effective = resolveWslWallMs(wallMs);
  return effective <= 0 ? 0 : effective + 15_000;
}

export function normalizeWslResult(result, useWsl, wallMs) {
  if (useWsl !== true) return result;
  const effective = resolveWslWallMs(wallMs);
  if (effective > 0 && (result?.code === 124
    || (result?.code === 137 && typeof result?.ms === 'number' && result.ms >= Math.max(0, effective - 1000)))) {
    return { ...result, timedOut: true };
  }
  return result;
}

// tier = { id, cliModel, effort, ... }
// computeDiff = async fn(worktree) => { diff, files }
export async function dispatchAgy(tier, task, cwd, sessionId, computeDiff, options = {}) {
  const apiKey = tier.api_key_env ? process.env[tier.api_key_env]?.trim() : undefined;
  if (tier.api_key_env && !apiKey) {
    const reason = 'agy configured API key is not set; refusing OAuth fallback';
    return {
      result: { code: -1, stdout: '', stderr: reason, timedOut: false, idleTimedOut: false, ms: 0 },
      worktree: null, branch: null, verdict: { verdict: 'DEAD', reason, reset_hint: null },
      diffInfo: { diff: '', files: [] }, rawTail: reason, process_started: false,
    };
  }
  const useWsl = isWslTier(tier);
  const wslDistro = tier.wsl_distro || process.env.AA_WSL_DISTRO || 'Ubuntu-24.04';
  const wslBin = tier.wsl_agy_bin || process.env.AA_WSL_AGY_BIN || '/home/ubuntu/.local/bin/agy';
  const reviewMode = options.reviewMode === true;
  const mode = options.mode ?? null;
  const outputFormat = options.outputFormat ?? 'stream-json';
  const allowUncapped = (options.allowUncappedEffort ?? tier.allow_uncapped_effort) === true;
  const argvOptions = {
    ...options,
    mode,
    reviewMode,
    outputFormat,
    disableSlashCommands: options.disableSlashCommands ?? !(mode === 'plan'),
    sandbox: options.sandbox ?? (reviewMode || mode === 'plan'),
    settings: options.settings ?? ((tier.api_key_env || tier.model_provider === 'gemini') ? { modelProvider: 'gemini' } : null),
    allowUncappedEffort: allowUncapped,
  };

  if (useWsl) {
    const probe = await runProc('wsl.exe', ['-d', wslDistro, '-u', 'ubuntu', '-e', 'test', '-x', wslBin], {
      cwd,
      env: process.env,
      wallMs: 15_000,
      idleMs: 15_000,
    });
    if (probe.code !== 0) {
      return {
        result: {
          code: -1, stdout: probe.stdout || '', stderr: probe.stderr || `[spawn error] WSL agy CLI not installed at ${wslDistro}:${wslBin}`,
          timedOut: false, idleTimedOut: false, ms: probe.ms || 0,
        },
        worktree: null,
        branch: null,
        verdict: { verdict: 'DEAD', reason: `WSL agy CLI not installed at ${wslDistro}:${wslBin}`, reset_hint: null },
        diffInfo: { diff: '', files: [] },
        rawTail: '', process_started: false,
      };
    }
  } else if (!existsSync(AGY_BIN)) {
    return {
      result: {
        code: -1, stdout: '', stderr: `[spawn error] agy not found at ${AGY_BIN}`,
        timedOut: false, idleTimedOut: false, ms: 0,
      },
      worktree: null,
      branch: null,
      verdict: { verdict: 'DEAD', reason: 'agy CLI not installed', reset_hint: null },
      diffInfo: { diff: '', files: [] },
      rawTail: '', process_started: false,
    };
  }

  if (tier.effort != null && tier.effort !== '') {
    const normEffort = normalizeAgyEffort(tier.effort, { allowUncapped });
    if (normEffort === undefined) {
      const errMsg = invalidAgyEffortMessage(tier.effort, allowUncapped);
      return {
        result: { code: -1, stdout: '', stderr: errMsg, timedOut: false, idleTimedOut: false, ms: 0 },
        worktree: null,
        branch: null,
        verdict: { verdict: 'FAILED', reason: errMsg, reset_hint: null },
        diffInfo: { diff: '', files: [] },
        rawTail: errMsg, process_started: false,
      };
    }
  }

  let modelResolution = { requested: tier.cliModel, resolved: tier.cliModel, source: 'literal', stale: false, observed_at: null };
  if (isModelAlias(tier.cliModel)) {
    if (useWsl) {
      return {
        result: { code: -1, stdout: '', stderr: 'Model alias resolution not supported with WSL transport; specify concrete model slug.', timedOut: false, idleTimedOut: false, ms: 0 },
        worktree: null,
        branch: null,
        verdict: { verdict: 'FAILED', reason: 'WSL transport requires concrete model slug rather than @alias', reset_hint: null },
        diffInfo: { diff: '', files: [] },
        rawTail: '', process_started: false,
      };
    }
    try {
      modelResolution = await resolveAgyModel(tier.cliModel, { agyBin: AGY_BIN });
    } catch (err) {
      return {
        result: { code: -1, stdout: '', stderr: err.message, timedOut: false, idleTimedOut: false, ms: 0 },
        worktree: null,
        branch: null,
        verdict: { verdict: 'FAILED', reason: `model alias resolution failed: ${err.message}`, reset_hint: null },
        diffInfo: { diff: '', files: [] },
        rawTail: err.message, process_started: false,
        model_resolution: { requested: tier.cliModel, resolved: null, source: null, stale: null, observed_at: null, error: err.message },
      };
    }
  }
  const resolvedTier = modelResolution.source === 'literal' ? tier : { ...tier, cliModel: modelResolution.resolved };
  const { worktree, branch } = options.inPlace
    ? { worktree: cwd, branch: null }
    : await createWorktree(cwd, sessionId, tier.id);

  const workspaceForPrompt = useWsl ? toWslPath(worktree) : worktree;
  // Inline prompt — agy -p does NOT support file paths.
  const prompt = [
    task,
    '',
    `Work only inside this workspace: ${workspaceForPrompt}`,
    ...(reviewMode ? [] : [`When finished, include RESULT_OK::${sessionId} in your final response.`]),
  ].join('\n');

  const args = buildAgyArgv(resolvedTier, prompt, worktree, argvOptions);
  const effectiveEffort = args.at(-2) === '--effort' ? args.at(-1) : null;

  log(`dispatch ${tier.id} via ${useWsl ? `wsl(${wslDistro}:${wslBin})` : 'agy'} --model ${resolvedTier.cliModel}${modelResolution.source !== 'literal' ? ` (alias ${tier.cliModel} -> ${modelResolution.source}${modelResolution.stale ? '/stale' : ''})` : ''}${effectiveEffort ? ` --effort ${effectiveEffort}` : ''}`);

  const spawnBin = useWsl ? 'wsl.exe' : AGY_BIN;
  const spawnArgs = useWsl ? buildWslSpawnArgs({ wslDistro, worktree, wslBin, agyArgs: args, wallMs: options.wallMs }) : args;
  const spawnEnv = useWsl ? { ...process.env } : agyEnv();
  if (apiKey) {
    spawnEnv.GEMINI_API_KEY = apiKey;
    if (useWsl) {
      const entries = (spawnEnv.WSLENV || '').split(':')
        .filter(entry => entry && !/^GEMINI_API_KEY(?:\/|$)/i.test(entry));
      spawnEnv.WSLENV = [...entries, 'GEMINI_API_KEY/u'].join(':');
    }
  }

  const run = outputFormat === 'text' ? runPty : runProc;
  const result = await run(spawnBin, spawnArgs, {
    cwd: worktree,
    env: spawnEnv,
    wallMs: useWsl ? computeWslHostWallMs(options.wallMs) : (options.wallMs ?? 900_000),
    idleMs: options.idleMs ?? AGY_IDLE_MS,
    watchDir: worktree,
  });

  let diffInfo = { diff: '', files: [] };
  try { diffInfo = await computeDiff(worktree); } catch (err) { log(`diff failed: ${err.message}`); }

  let normResult = normalizeWslResult(result, useWsl, options.wallMs);
  const parsed = outputFormat === 'stream-json' ? parseAgyStreamJson(normResult.stdout) : null;
  if (parsed?.recognized) {
    normResult = {
      ...normResult,
      stdout: parsed.responseText,
      stderr: parsed.errorText ? [normResult.stderr, parsed.errorText].filter(Boolean).join('\n') : normResult.stderr,
      code: parsed.errorText && normResult.code === 0 ? 1 : normResult.code,
    };
  }
  const verdict = classifyAgy(normResult, diffInfo, { reviewMode });
  const clean = stripAnsi(`${result.stdout}\n${result.stderr}`);

  return {
    result: normResult,
    worktree,
    branch,
    verdict,
    diffInfo,
    rawTail: clean.split('\n').slice(-8).join('\n'),
    process_started: result.process_started === true,
    requested_effort: tier.effort ?? null,
    effective_effort: effectiveEffort,
    model_resolution: modelResolution,
    stream_meta: parsed?.recognized ? {
      conversation_id: parsed.conversationId,
      step_count: parsed.stepCount,
      terminal_status: parsed.terminalStatus,
      usage: parsed.usage,
    } : null,
    review_adapter: reviewMode ? 'agy-plan-sandbox' : undefined,
  };
}
