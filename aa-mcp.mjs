#!/usr/bin/env node
// aa-mcp.mjs — Agent Assemble MCP server v0.2
// Protocol: newline-delimited JSON-RPC 2.0 over stdio. Zero external deps in core.
// Adapters (agy.mjs) may use node-pty (soft, dynamic import).

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import readline from 'node:readline';

import {
  AGY_BIN,
  AGY_IDLE_MS,
  QUOTA_RE,
  DEAD_RE,
  TRANSIENT_RE,
  RESET_RE,
  stripAnsi,
  agyEnv,
  runProc,
  runPty,
  classifyAgy,
  createWorktree,
  dispatchAgy,
  writePromptFile,
  removePromptFile,
} from './adapters/agy.mjs';

const HOME = process.env.USERPROFILE || process.env.HOME || homedir();
const HERE = dirname(fileURLToPath(import.meta.url));

const CODEX_DIR_ENV = process.env.AA_CODEX_DIR;
const OMA_BIN = process.env.AA_OMA_BIN || join(HOME, '.bun', 'bin', 'oma.exe');
const STATE_PATH = process.env.AA_STATE || join(HERE, '.aa-state.json');

// Default timeouts — idle 240000 (120s causes Codex skill warmup deaths).
const MAX_WALL_MS = Number(process.env.AA_MAX_WALL_MS || 1_800_000);
const IDLE_MS     = Number(process.env.AA_IDLE_MS     || 240_000);

function log(...a) { process.stderr.write(`[aa-mcp] ${a.join(' ')}\n`); }

// ─── Codex bin resolution ────────────────────────────────────────────────────
import { readdirSync, statSync } from 'node:fs';

function latestCodexBinDir() {
  const root = join(HOME, 'AppData', 'Local', 'OpenAI', 'Codex', 'bin');
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => {
        const dir = join(root, e.name);
        const exe = join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex');
        return existsSync(exe) ? { dir, mtime: statSync(exe).mtimeMs } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime)[0]?.dir || null;
  } catch { return null; }
}

function resolveCodexDir() {
  if (CODEX_DIR_ENV) return CODEX_DIR_ENV;
  const candidates = [
    join(HOME, '.codex', 'plugins', '.plugin-appserver'),
    latestCodexBinDir(),
  ].filter(Boolean);
  return candidates.find(dir => {
    const exe = join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex');
    return existsSync(exe);
  }) || '';
}
const CODEX_DIR = resolveCodexDir();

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

function normalizeAgentNode(def) {
  // Already v2 chain
  if (Array.isArray(def.chain) && def.chain.length > 0) return def;
  // v1 inline: promote to single-element chain
  if (def.vendor) {
    const entry = { vendor: def.vendor };
    if (def.model)  entry.model  = def.model;
    if (def.effort) entry.effort = def.effort;
    return { ...def, chain: [entry] };
  }
  return def;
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
function loadState() {
  try {
    if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  } catch (e) { log('state load failed: ' + e.message); }
  return { agents: {}, tasks: {}, quota_events: [] };
}
function saveState(s) {
  try {
    mkdirSync(dirname(STATE_PATH), { recursive: true });
    writeFileSync(STATE_PATH, JSON.stringify(s, null, 2), 'utf8');
  } catch (e) { log('state save failed: ' + e.message); }
}
let STATE = loadState();

// Initialize per-agent state entries
if (CONFIG) {
  for (const [agentId, def] of Object.entries(CONFIG.agents)) {
    if (!STATE.agents[agentId]) {
      // Primary vendor/model from first chain entry
      const first = def.chain?.[0] || {};
      STATE.agents[agentId] = {
        agent: agentId,
        vendor: first.vendor || def.vendor || null,
        model: first.model || def.model || null,
        chain_length: def.chain?.length || 1,
        state: 'AVAILABLE',
        cooldown_until: null, reset_eta: null, last_ok_ts: null, consecutive_fails: 0,
      };
    }
  }
}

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

// ─── computeDiff ─────────────────────────────────────────────────────────────
async function computeDiff(worktree) {
  const run = args => runProc('git', ['-C', worktree, ...args], {
    cwd: worktree, env: process.env, wallMs: 30_000, idleMs: 30_000,
  });
  await run(['add', '-A', '-N', '--', '.', ':!.serena', ':!.agents']);
  const diff  = await run(['--no-pager', 'diff', 'HEAD', '--', '.', ':!.serena', ':!.agents']);
  const names = await run(['--no-pager', 'diff', 'HEAD', '--name-only', '--', '.', ':!.serena', ':!.agents']);
  const files = names.stdout.split('\n').map(s => s.trim()).filter(Boolean);
  return { diff: diff.stdout, files };
}

// ─── classifyCodex ───────────────────────────────────────────────────────────
function classifyCodex(res, worktreeParsed) {
  const text = stripAnsi(res.stdout + '\n' + res.stderr);
  if (res.timedOut || res.idleTimedOut) {
    return { verdict: 'TIMEOUT', reason: res.idleTimedOut ? 'idle-timeout(no output)' : 'wall-timeout', reset_hint: null };
  }
  if (DEAD_RE.test(text)) return { verdict: 'DEAD', reason: 'auth failed or login required', reset_hint: null };
  if (QUOTA_RE.test(text)) {
    const m = text.match(RESET_RE);
    return { verdict: 'QUOTA_EXHAUSTED', reason: 'quota marker detected', reset_hint: m ? m[1].trim() : null };
  }
  if (res.code === 0 && worktreeParsed) return { verdict: 'OK', reason: 'exit 0 with isolated worktree', reset_hint: null };
  if (res.code === 0) return { verdict: 'SILENT_BAIL', reason: 'exit 0 without isolated worktree (possible silent bail)', reset_hint: null };
  if (TRANSIENT_RE.test(text)) return { verdict: 'TRANSIENT', reason: 'transient service or network failure', reset_hint: null };
  return { verdict: 'FAILED', reason: `exit ${res.code}`, reset_hint: null };
}

// ─── omaEnv ──────────────────────────────────────────────────────────────────
function omaEnv() {
  return {
    ...process.env,
    PATH: [CODEX_DIR, agyEnv().PATH].filter(Boolean).join(delimiter),
    OMA_YES: '1',
  };
}

// ─── dispatchChainEntry ──────────────────────────────────────────────────────
// Dispatches ONE chain entry (tier). Returns { result, worktree, branch, verdict, diffInfo, rawTail }.
async function dispatchChainEntry(entry, agentId, task, cwd, sessionId, timerOpts) {
  const { vendor, model, effort, cliModel } = entry;
  const tierId = `${agentId}-${vendor}-${(model || '').replace(/[^a-zA-Z0-9]/g, '_').slice(0, 20)}`;

  if (vendor === 'antigravity') {
    const tierObj = {
      id: tierId,
      vendor: 'antigravity',
      model: model || '',
      cliModel: cliModel || model || '',
      effort: effort || null,
    };
    return dispatchAgy(tierObj, task, cwd, sessionId, computeDiff, timerOpts);
  }

  // codex / oma path — task written to temp file (Windows long-arg fix)
  const omaBin = existsSync(OMA_BIN) ? OMA_BIN : 'oma';
  const taskFile = writePromptFile(`oma-${tierId}`, sessionId, task);
  const args = ['agent:spawn', agentId, taskFile, sessionId, '-m', vendor, '-w', cwd, '--isolation', 'worktree'];
  if (effort) args.push('--effort', effort);
  if (model)  args.push('--model', model);

  log(`dispatch ${tierId} (${vendor}) via oma ${args.join(' ')}`);

  let res;
  try {
    res = await runProc(omaBin, args, {
      cwd,
      env: omaEnv(),
      wallMs: timerOpts?.wallMs || MAX_WALL_MS,
      idleMs: timerOpts?.idleMs || IDLE_MS,
    });
  } finally {
    removePromptFile(taskFile);
  }

  const clean = stripAnsi(res.stdout);
  const wt = clean.match(/Isolated worktree:\s*(.+?)\s*\(branch\s*(.+?)\)/);
  const worktree = wt ? wt[1].trim() : null;
  const branch   = wt ? wt[2].trim() : null;
  const verdict  = classifyCodex(res, Boolean(worktree));

  let diffInfo = { diff: '', files: [] };
  if (verdict.verdict === 'OK' && worktree && existsSync(worktree)) {
    try { diffInfo = await computeDiff(worktree); } catch (e) { log(`diff failed: ${e.message}`); }
  }

  return {
    result: res,
    worktree,
    branch,
    verdict,
    diffInfo,
    rawTail: clean.split('\n').slice(-8).join('\n'),
  };
}

// ─── shouldFailover ───────────────────────────────────────────────────────────
function shouldFailover(verdict) {
  return ['QUOTA_EXHAUSTED', 'TIMEOUT', 'DEAD', 'SILENT_BAIL'].includes(verdict);
}

function verdictToStatus(verdict) {
  if (verdict === 'OK') return 'SUCCESS';
  if (verdict === 'QUOTA_EXHAUSTED') return 'QUOTA_EXHAUSTED';
  if (verdict === 'TIMEOUT') return 'TIMEOUT';
  if (verdict === 'DEAD') return 'BACKEND_AUTH_FAILED';
  return 'FAILED';
}

function updateAgentState(agentId, verdict, resetHint) {
  const be = STATE.agents[agentId];
  if (!be) return;
  if (verdict === 'OK') {
    be.state = 'AVAILABLE'; be.last_ok_ts = new Date().toISOString(); be.consecutive_fails = 0; be.reset_eta = null;
  } else if (verdict === 'QUOTA_EXHAUSTED' || verdict === 'TIMEOUT') {
    be.state = 'COOLDOWN'; be.consecutive_fails += 1; be.reset_eta = resetHint;
    STATE.quota_events.push({ ts: new Date().toISOString(), agent: agentId, verdict, raw: resetHint });
  } else if (verdict === 'DEAD') {
    be.state = 'DEAD'; be.consecutive_fails += 1;
  } else {
    be.consecutive_fails += 1;
  }
}

// ─── aa_hierarchy ─────────────────────────────────────────────────────────────
function getHierarchy() {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };
  const agents = [], edges = [];
  for (const [id, def] of Object.entries(CONFIG.agents)) {
    agents.push({
      id,
      vendor: def.vendor || def.chain?.[0]?.vendor,
      model: def.model || def.chain?.[0]?.model,
      role: def.role,
      review_only: def.review_only || false,
      chain: def.chain || [],
      delegates_to: def.delegates_to || [],
    });
    if (def.delegates_to) {
      for (const t of def.delegates_to) edges.push([id, t]);
    }
  }
  return { entry: CONFIG.entry, version: CONFIG.version || 1, strict: Boolean(CONFIG.strict), agents, edges };
}

// ─── aa_agents ───────────────────────────────────────────────────────────────
function getAgents() {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };
  const agents = Object.entries(CONFIG.agents).map(([id, def]) => ({
    id,
    vendor: def.vendor || def.chain?.[0]?.vendor,
    model: def.model || def.chain?.[0]?.model,
    role: def.role,
    review_only: def.review_only || false,
    chain: def.chain || [],
  }));
  return { agents };
}

// ─── aa_quota ────────────────────────────────────────────────────────────────
function getQuotaStatus(args) {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };
  const targetAgent = args?.agent;
  if (targetAgent) {
    if (!STATE.agents[targetAgent]) return { error: `Agent ${targetAgent} not found in state` };
    return { agents: [STATE.agents[targetAgent]] };
  }
  return { agents: Object.values(STATE.agents) };
}

// ─── aa_delegate (chain fallback loop) ───────────────────────────────────────
async function delegateTask(args) {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };

  const { agent, task, cwd } = args;
  if (!agent) return { error: 'Missing required arg: agent' };
  if (!task)  return { error: 'Missing required arg: task' };
  if (!cwd)   return { error: 'Missing required arg: cwd' };

  const def = CONFIG.agents[agent];
  if (!def) return { error: `Agent '${agent}' is not defined in config` };

  // review_only guard
  if (def.review_only) {
    log(`WARN: aa_delegate called on review_only agent '${agent}'. Proceeding with warning.`);
  }

  const gitCheck = await runProc('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'],
    { cwd, env: process.env, wallMs: 15_000, idleMs: 15_000 });
  if (gitCheck.code !== 0 || !/true/.test(gitCheck.stdout)) {
    return { error: `cwd is not a git repo: ${cwd}` };
  }

  // Resolve timeouts from config
  const cfgTimeouts = CONFIG.timeouts || {};
  const timerOpts = {
    idleMs: Number(cfgTimeouts.idle_ms || IDLE_MS),
    wallMs: Number(cfgTimeouts.hard_ms || MAX_WALL_MS),
  };

  const taskId = newTaskId();
  const sessionId = taskId.replace(/[^a-zA-Z0-9_-]/g, '');
  STATE.tasks[taskId] = {
    status: 'RUNNING', cwd, agent,
    created_ts: new Date().toISOString(),
    attempts: 0, chain_attempts: [],
  };
  saveState(STATE);

  const chain = def.chain || [];
  const started = Date.now();
  const chainAttempts = [];
  let last = null;

  for (let i = 0; i < chain.length; i++) {
    const entry = chain[i];
    log(`chain[${i}] ${agent} vendor=${entry.vendor} model=${entry.model || '(default)'}`);

    const out = await dispatchChainEntry(entry, agent, task, cwd, sessionId, timerOpts);
    const verdict = out.verdict.verdict;
    const status = verdictToStatus(verdict);

    STATE.tasks[taskId].attempts += 1;
    chainAttempts.push({
      tier_index: i,
      vendor: entry.vendor,
      model: entry.model || null,
      effort: entry.effort || null,
      status,
      verdict,
      exit_reason: out.verdict.reason,
      reset_hint: out.verdict.reset_hint,
      worktree: out.worktree,
      branch: out.branch,
    });

    updateAgentState(agent, verdict, out.verdict.reset_hint);

    Object.assign(STATE.tasks[taskId], {
      status, worktree: out.worktree, branch: out.branch,
      chain_attempts: chainAttempts,
      ended_ts: new Date().toISOString(),
    });
    saveState(STATE);

    last = { taskId, status, verdict, entry, out, agent };

    if (status === 'SUCCESS') break;
    if (!shouldFailover(verdict)) break;
    if (i < chain.length - 1) {
      log(`failover: ${verdict} on chain[${i}], trying chain[${i + 1}]`);
    }
  }

  if (!last) return { error: 'No chain entries available.' };

  const { out, status, entry } = last;
  const diff = out.diffInfo.diff || '';
  const DIFF_CAP = Number(process.env.AA_DIFF_CAP || 12_000);
  const merge_cmd    = out.worktree && out.branch ? `git -C "${cwd}" merge ${out.branch}` : null;
  const discard_cmd  = out.worktree && out.branch
    ? `git worktree remove "${out.worktree}" --force ; git -C "${cwd}" branch -D ${out.branch}`
    : null;

  return {
    status,
    task_id: taskId,
    agent,
    vendor_used: entry.vendor,
    model_used: entry.model || null,
    effort_used: entry.effort || null,
    review_only_warning: def.review_only
      ? `WARNING: agent '${agent}' is marked review_only. Source-modification tasks should not be delegated here.`
      : undefined,
    worktree: out.worktree,
    branch: out.branch,
    files_changed: out.diffInfo.files,
    file_diff: diff.length > DIFF_CAP
      ? `${diff.slice(0, DIFF_CAP)}\n...(truncated, ${diff.length} chars total)`
      : diff,
    merge_cmd,
    discard_cmd,
    chain_attempts: chainAttempts,
    exit_code: out.result.code,
    exit_reason: out.verdict.reason,
    duration_ms: Date.now() - started,
    raw_tail: out.rawTail,
    note: status === 'SUCCESS'
      ? 'Task completed. Review file_diff, then run merge_cmd to keep isolated changes.'
      : chainAttempts.length > 1
        ? `All ${chainAttempts.length} chain tiers failed. See chain_attempts for details.`
        : 'Task failed. Inspect raw_tail and exit_reason for details.',
  };
}

// ─── aa_review ────────────────────────────────────────────────────────────────
// { agent?, cwd, worktree?, focus? }
// agent defaults to first review_only:true node; error if none found.
function buildReviewPrompt({ target, focus, diffInfo }) {
  const cap = Number(process.env.AA_REVIEW_DIFF_CAP || 20_000);
  const changedFiles = diffInfo?.files?.length ? diffInfo.files.join('\n') : '(none)';
  const initialDiff = diffInfo?.diff
    ? (diffInfo.diff.length > cap
        ? `${diffInfo.diff.slice(0, cap)}\n\n[diff truncated at ${cap} chars]`
        : diffInfo.diff)
    : '(empty diff)';

  return [
    'You are the QA reviewer. Review code changes for correctness, robustness, and security bugs.',
    `Run git -C "${target}" status --short and git -C "${target}" diff HEAD before deciding.`,
    'Treat HEAD in the review workspace as the base and the working tree as the candidate change.',
    'Do not rewrite wholesale or refactor broadly.',
    'Apply only minimal, safe fixes when a defect is clear and the fix is localized.',
    'Write findings to REVIEW.md at the repository root.',
    'Use severity tags [CRITICAL], [HIGH], [MED], and [LOW] for each finding.',
    'End REVIEW.md with a single PASS / WARNING / FAIL verdict line.',
    'If no issues are found, write REVIEW.md with a concise no-findings summary.',
    focus ? `Focus area: ${focus}` : null,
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

async function reviewTask(args) {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };

  const { cwd, worktree, focus } = args;
  let agentId = args.agent;

  if (!cwd) return { error: 'cwd is required.' };

  // Resolve review agent
  if (!agentId) {
    agentId = Object.keys(CONFIG.agents).find(id => CONFIG.agents[id].review_only === true);
    if (!agentId) return { error: 'No agent specified and no review_only:true agent found in config.' };
  }

  const def = CONFIG.agents[agentId];
  if (!def) return { error: `Agent '${agentId}' not defined.` };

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

  const cfgTimeouts = CONFIG.timeouts || {};
  const timerOpts = {
    idleMs: Number(cfgTimeouts.idle_ms || IDLE_MS),
    wallMs: Number(cfgTimeouts.hard_ms || MAX_WALL_MS),
  };

  let initialDiffInfo = { diff: '', files: [] };
  try { initialDiffInfo = await computeDiff(target); } catch (e) { log(`initial review diff failed: ${e.message}`); }

  const task = buildReviewPrompt({ target, focus, diffInfo: initialDiffInfo });
  const taskId = newTaskId();
  const sessionId = taskId.replace(/[^a-zA-Z0-9_-]/g, '');

  STATE.tasks[taskId] = {
    status: 'RUNNING', cwd, review_target: target,
    agent: agentId, kind: 'review',
    created_ts: new Date().toISOString(), attempts: 0,
  };
  saveState(STATE);

  const started = Date.now();
  // Review runs in-place (no new worktree) — first chain entry of the review agent
  const entry = def.chain?.[0];
  if (!entry) return { error: `Agent '${agentId}' has no chain entries.` };

  let out;
  if (entry.vendor === 'antigravity') {
    const tierObj = {
      id: `${agentId}-review`,
      vendor: 'antigravity',
      model: entry.model || '',
      cliModel: entry.cliModel || entry.model || '',
      effort: entry.effort || null,
    };
    out = await dispatchAgy(tierObj, task, target, sessionId, computeDiff, { ...timerOpts, inPlace: true });
  } else {
    const omaBin = existsSync(OMA_BIN) ? OMA_BIN : 'oma';
    const taskFile = writePromptFile(`oma-review-${agentId}`, sessionId, task);
    let res;
    try {
      res = await runProc(omaBin,
        ['agent:spawn', agentId, taskFile, sessionId, '-m', entry.vendor, '-w', target, '--isolation', 'none'],
        { cwd: target, env: omaEnv(), wallMs: timerOpts.wallMs, idleMs: timerOpts.idleMs });
    } finally {
      removePromptFile(taskFile);
    }
    const clean = stripAnsi(res.stdout);
    const wt = clean.match(/Isolated worktree:\s*(.+?)\s*\(branch\s*(.+?)\)/);
    out = {
      result: res,
      worktree: wt ? wt[1].trim() : target,
      branch: null,
      verdict: classifyCodex(res, true),
      diffInfo: { diff: '', files: [] },
      rawTail: clean.split('\n').slice(-8).join('\n'),
    };
  }

  const verdict = out.verdict.verdict;
  const status = verdictToStatus(verdict);
  updateAgentState(agentId, verdict, out.verdict.reset_hint);

  Object.assign(STATE.tasks[taskId], {
    status, worktree: out.worktree, branch: out.branch,
    ended_ts: new Date().toISOString(), attempts: 1,
  });
  saveState(STATE);

  return {
    status,
    task_id: taskId,
    review_agent: agentId,
    vendor_used: entry.vendor,
    model_used: entry.model || null,
    review_target: target,
    files_reviewed: initialDiffInfo.files,
    exit_reason: out.verdict.reason,
    duration_ms: Date.now() - started,
    raw_tail: out.rawTail,
    note: status === 'SUCCESS'
      ? 'Review complete. Check REVIEW.md in the review workspace for findings and verdict.'
      : 'Review dispatch failed. Inspect raw_tail and exit_reason for details.',
  };
}

// ─── Tool definitions ─────────────────────────────────────────────────────────
const TOOLS = [
  {
    name: 'aa_hierarchy',
    description: 'Returns the hierarchy graph of configured agents, including chain tiers per agent.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'aa_agents',
    description: 'Returns flat list of defined agents with their chain and review_only flags.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'aa_delegate',
    description: 'Dispatch a coding task to a specific agent. Tries chain tiers in order, failing over on QUOTA_EXHAUSTED/TIMEOUT/BACKEND_AUTH_FAILED/silent-bail. Returns status, vendor/model used, chain attempt history, file diff, and merge/discard commands.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Agent ID from config.' },
        task:  { type: 'string', description: 'Precise task for the agent.' },
        cwd:   { type: 'string', description: 'Absolute path to the git repository.' },
      },
      required: ['agent', 'task', 'cwd'],
    },
  },
  {
    name: 'aa_review',
    description: 'Dispatch a code review to a review_only agent (or a specified agent). Returns severity findings and PASS/WARNING/FAIL verdict written to REVIEW.md.',
    inputSchema: {
      type: 'object',
      properties: {
        agent:    { type: 'string', description: 'Agent ID to use for review. Defaults to first review_only:true agent.' },
        cwd:      { type: 'string', description: 'Absolute path to the git repository.' },
        worktree: { type: 'string', description: 'Optional absolute path of a coder worktree to review in-place.' },
        focus:    { type: 'string', description: 'Optional review focus area.' },
      },
      required: ['cwd'],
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
];

// ─── MCP STDIO server ─────────────────────────────────────────────────────────
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function replyErr(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: (params && params.protocolVersion) || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-assemble', version: '0.2.0' },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') { reply(id, {}); return; }
  if (method === 'tools/list') { reply(id, { tools: TOOLS }); return; }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    try {
      let result;
      if      (name === 'aa_hierarchy') result = getHierarchy();
      else if (name === 'aa_agents')   result = getAgents();
      else if (name === 'aa_delegate') result = await delegateTask(args);
      else if (name === 'aa_review')   result = await reviewTask(args);
      else if (name === 'aa_quota')    result = getQuotaStatus(args);
      else { replyErr(id, -32601, `unknown tool: ${name}`); return; }
      reply(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
    } catch (e) {
      reply(id, { content: [{ type: 'text', text: JSON.stringify({ error: e.message }, null, 2) }], isError: true });
    }
    return;
  }
  if (id !== undefined) replyErr(id, -32601, `unknown method: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { log('bad json line'); return; }
  handle(msg).catch(e => log('handler error: ' + e.message));
});

log(`Agent Assemble v0.2 up. config_version=${CONFIG?.version || 'n/a'} entry=${CONFIG?.entry || '(none)'} codex_dir=${CODEX_DIR || '(PATH only)'} agy=${AGY_BIN}`);
