#!/usr/bin/env node
// aa-mcp.mjs - Agent Assemble MCP server

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const HOME = process.env.USERPROFILE || process.env.HOME || '';
const HERE = dirname(fileURLToPath(import.meta.url));

const CODEX_DIR = process.env.AA_CODEX_DIR || join(HOME, '.codex', 'plugins', '.plugin-appserver');
const OMA_BIN = process.env.AA_OMA_BIN || join(HOME, '.bun', 'bin', 'oma.exe');
const STATE_PATH = process.env.AA_STATE || join(HERE, '.aa-state.json');

const MAX_WALL_MS = Number(process.env.AA_MAX_WALL_MS || 900_000);
const IDLE_MS = Number(process.env.AA_IDLE_MS || 120_000);

const QUOTA_RE = /rate.?limit|usage limit reached|insufficient_quota|quota (?:depleted|exhausted|exceeded|reached)|credits? (?:depleted|exhausted|exceeded)|you'?ve hit your (?:usage|rate) limit|402|requires_payment_method/i;
const DEAD_RE  = /unauthorized|\b401\b|not logged in|please (?:re-?)?login|auth(?:entication)? (?:failed|required)/i;
const TRANSIENT_RE = /econnreset|etimedout|network|temporarily|\b503\b|\b502\b|overloaded|capacity/i;
const RESET_RE = /reset[s]?\s+(?:at|in)\s+([^\n.]+)/i;

function log(...a) { process.stderr.write('[aa-mcp] ' + a.join(' ') + '\n'); }
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

let TASK_SEQ = 0;
function newTaskId() {
  TASK_SEQ += 1;
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  return `t_${stamp}_${TASK_SEQ}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 상태 저장 (.aa-state.json)
// ─────────────────────────────────────────────────────────────────────────────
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

// ─────────────────────────────────────────────────────────────────────────────
// JSONC Parser
// ─────────────────────────────────────────────────────────────────────────────
function parseJsonc(text) {
  let result = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escape = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const nextChar = text[i + 1] || '';

    if (inLineComment) {
      if (char === '\n') {
        inLineComment = false;
        result += char; // Keep newline
      }
      continue;
    }

    if (inBlockComment) {
      if (char === '*' && nextChar === '/') {
        inBlockComment = false;
        i++; // skip '/'
      }
      continue;
    }

    if (inString) {
      result += char;
      if (char === '\\') {
        escape = !escape;
      } else if (char === '"' && !escape) {
        inString = false;
        escape = false;
      } else {
        escape = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      result += char;
      continue;
    }

    if (char === '/' && nextChar === '/') {
      inLineComment = true;
      i++;
      continue;
    }

    if (char === '/' && nextChar === '*') {
      inBlockComment = true;
      i++;
      continue;
    }

    result += char;
  }
  return JSON.parse(result);
}

// ─────────────────────────────────────────────────────────────────────────────
// Config Loading & Validation
// ─────────────────────────────────────────────────────────────────────────────
let CONFIG = null;
let CONFIG_ERROR = null;

function loadConfig() {
  const paths = [
    process.env.AA_CONFIG,
    join(HERE, 'aa.config.jsonc'),
    join(HERE, 'config', 'aa.config.example.jsonc')
  ].filter(Boolean);

  let configText = null;
  for (const p of paths) {
    if (existsSync(p)) {
      configText = readFileSync(p, 'utf8');
      log(`Loaded config from ${p}`);
      break;
    }
  }

  if (!configText) {
    CONFIG_ERROR = "No config found.";
    return;
  }

  try {
    CONFIG = parseJsonc(configText);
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

  const visiting = new Set();
  const visited = new Set();

  function dfs(agentId) {
    if (visiting.has(agentId)) throw new Error(`Cycle detected involving '${agentId}'`);
    if (visited.has(agentId)) return;
    
    visiting.add(agentId);
    const agent = cfg.agents[agentId];
    if (agent && agent.delegates_to) {
      for (const target of agent.delegates_to) {
        if (!cfg.agents[target]) throw new Error(`Target '${target}' not defined in agents`);
        dfs(target);
      }
    }
    visiting.delete(agentId);
    visited.add(agentId);
  }

  for (const agentId of Object.keys(cfg.agents)) {
    dfs(agentId);
  }
}

loadConfig();

if (CONFIG) {
  for (const agentId of Object.keys(CONFIG.agents)) {
    if (!STATE.agents[agentId]) {
      STATE.agents[agentId] = {
        agent: agentId,
        vendor: CONFIG.agents[agentId].vendor,
        model: CONFIG.agents[agentId].model || null,
        state: 'AVAILABLE',
        cooldown_until: null, reset_eta: null, last_ok_ts: null, consecutive_fails: 0
      };
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool implementations
// ─────────────────────────────────────────────────────────────────────────────
function getHierarchy() {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };
  
  const edges = [];
  const agents = [];
  for (const [id, def] of Object.entries(CONFIG.agents)) {
    agents.push({ id, vendor: def.vendor, model: def.model, role: def.role, delegates_to: def.delegates_to || [] });
    if (def.delegates_to) {
      for (const target of def.delegates_to) {
        edges.push([id, target]);
      }
    }
  }
  
  return {
    entry: CONFIG.entry,
    strict: Boolean(CONFIG.strict),
    agents,
    edges
  };
}

function getAgents() {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };
  
  const agents = Object.entries(CONFIG.agents).map(([id, def]) => ({
    id, vendor: def.vendor, model: def.model, role: def.role
  }));
  return { agents };
}

function getQuotaStatus(args) {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };
  const targetAgent = args.agent;
  
  if (targetAgent) {
    if (!STATE.agents[targetAgent]) return { error: `Agent ${targetAgent} not found in state` };
    return { agents: [STATE.agents[targetAgent]] };
  }
  
  return {
    agents: Object.values(STATE.agents)
  };
}

function runProc(bin, args, { cwd, env, wallMs, idleMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '', stderr = '';
    let timedOut = false, idleTimedOut = false, done = false;
    const child = spawn(bin, args, { cwd, env, windowsHide: true });

    const killTree = () => {
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        else child.kill('SIGKILL');
      } catch { /* noop */ }
    };
    const wall = setTimeout(() => { timedOut = true; killTree(); }, wallMs);
    let idle = setTimeout(() => { idleTimedOut = true; killTree(); }, idleMs);
    const bump = () => { clearTimeout(idle); idle = setTimeout(() => { idleTimedOut = true; killTree(); }, idleMs); };

    child.stdout.on('data', d => { stdout += d.toString(); bump(); });
    child.stderr.on('data', d => { stderr += d.toString(); bump(); });
    const finish = (code) => {
      if (done) return; done = true;
      clearTimeout(wall); clearTimeout(idle);
      resolve({ code, stdout, stderr, timedOut, idleTimedOut, ms: Date.now() - started });
    };
    child.on('error', (e) => { stderr += `\n[spawn error] ${e.message}`; finish(-1); });
    child.on('close', (code) => finish(code));
  });
}

async function computeDiff(worktree) {
  const gitEnv = { ...process.env };
  const run = (args) => runProc('git', ['-C', worktree, ...args], { cwd: worktree, env: gitEnv, wallMs: 30_000, idleMs: 30_000 });
  await run(['add', '-A', '-N', '--', '.', ':!.serena', ':!.agents']);
  const diff = await run(['--no-pager', 'diff', 'HEAD', '--', '.', ':!.serena', ':!.agents']);
  const names = await run(['--no-pager', 'diff', 'HEAD', '--name-only', '--', '.', ':!.serena', ':!.agents']);
  const files = names.stdout.split('\n').map(s => s.trim()).filter(Boolean);
  return { diff: diff.stdout, files };
}

function classifyCodex(res, worktreeParsed) {
  const text = stripAnsi(res.stdout + '\n' + res.stderr);
  if (res.timedOut || res.idleTimedOut) {
    return { verdict: 'TIMEOUT', reason: res.idleTimedOut ? 'idle-timeout(무출력)' : 'wall-timeout', reset_hint: null };
  }
  if (DEAD_RE.test(text)) return { verdict: 'DEAD', reason: 'auth 만료/미인증', reset_hint: null };
  if (QUOTA_RE.test(text)) {
    const m = text.match(RESET_RE);
    return { verdict: 'QUOTA_EXHAUSTED', reason: 'codex 한도 소진 마커 감지', reset_hint: m ? m[1].trim() : null };
  }
  if (res.code === 0 && worktreeParsed) return { verdict: 'OK', reason: 'exit 0 + worktree 확보', reset_hint: null };
  if (TRANSIENT_RE.test(text)) return { verdict: 'TRANSIENT', reason: '일시 오류(네트워크/용량)', reset_hint: null };
  return { verdict: 'FAILED', reason: `exit ${res.code}`, reset_hint: null };
}

async function dispatchAgent(agentId, task, cwd, sessionId) {
  const def = CONFIG.agents[agentId];
  const env = {
    ...process.env,
    PATH: CODEX_DIR + (process.platform === 'win32' ? ';' : ':') + (process.env.PATH || ''),
    OMA_YES: '1',
  };
  const omaBin = existsSync(OMA_BIN) ? OMA_BIN : 'oma';
  const args = ['agent:spawn', agentId, task, sessionId, '-m', def.vendor, '--isolation', 'worktree'];
  if (def.model) {
    args.push('--model', def.model);
  }
  log(`dispatch ${agentId} via oma ${args.join(' ')}`);
  const res = await runProc(omaBin, args, { cwd, env, wallMs: MAX_WALL_MS, idleMs: IDLE_MS });

  const clean = stripAnsi(res.stdout);
  const wt = clean.match(/Isolated worktree:\s*(.+?)\s*\(branch\s*(.+?)\)/);
  const worktree = wt ? wt[1].trim() : null;
  const branch = wt ? wt[2].trim() : null;
  const worktreeParsed = Boolean(worktree);

  const cls = classifyCodex(res, worktreeParsed);

  let diffInfo = { diff: '', files: [] };
  if (cls.verdict === 'OK' && worktree && existsSync(worktree)) {
    try { diffInfo = await computeDiff(worktree); } catch (e) { log('diff failed: ' + e.message); }
  }

  return { res, worktree, branch, cls, diffInfo, rawTail: clean.split('\n').slice(-6).join('\n') };
}

async function delegateTask(args) {
  if (CONFIG_ERROR) return { error: CONFIG_ERROR };
  
  const { agent, task, cwd } = args;
  if (!agent) return { error: "Missing required arg: agent" };
  if (!task) return { error: "Missing required arg: task" };
  if (!cwd) return { error: "Missing required arg: cwd" };
  
  if (!CONFIG.agents[agent]) return { error: `Agent '${agent}' is not defined in config` };

  const check = await runProc('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], { cwd, env: process.env, wallMs: 15_000, idleMs: 15_000 });
  if (check.code !== 0 || !/true/.test(check.stdout)) {
    return { error: `cwd is not a git repo: ${cwd}` };
  }

  const taskId = newTaskId();
  const sessionId = taskId.replace(/[^a-zA-Z0-9_-]/g, '');
  STATE.tasks[taskId] = { status: 'RUNNING', cwd, created_ts: new Date().toISOString(), attempts: 0 };
  saveState(STATE);

  const started = Date.now();
  const out = await dispatchAgent(agent, task, cwd, sessionId);
  STATE.tasks[taskId].attempts += 1;

  const v = out.cls.verdict;
  const status = v === 'OK' ? 'SUCCESS'
    : v === 'QUOTA_EXHAUSTED' ? 'QUOTA_EXHAUSTED'
    : v === 'TIMEOUT' ? 'TIMEOUT'
    : v === 'DEAD' ? 'BACKEND_AUTH_FAILED'
    : 'FAILED';

  const be = STATE.agents[agent];
  if (be) {
    if (v === 'OK') { be.state = 'AVAILABLE'; be.last_ok_ts = new Date().toISOString(); be.consecutive_fails = 0; }
    else if (v === 'QUOTA_EXHAUSTED' || v === 'TIMEOUT') {
      be.state = 'COOLDOWN'; be.consecutive_fails += 1; be.reset_eta = out.cls.reset_hint;
      STATE.quota_events.push({ ts: new Date().toISOString(), backend: agent, verdict: v, raw: out.cls.reason });
    } else if (v === 'DEAD') { be.state = 'DEAD'; }
    else { be.consecutive_fails += 1; }
  }

  Object.assign(STATE.tasks[taskId], {
    status, agent, worktree: out.worktree, branch: out.branch,
    ended_ts: new Date().toISOString(),
  });
  saveState(STATE);

  const diff = out.diffInfo.diff || '';
  const DIFF_CAP = 12_000;
  const merge_cmd = out.worktree ? `git -C "${cwd}" merge ${out.branch}` : null;
  const discard_cmd = out.worktree ? `git worktree remove "${out.worktree}" --force && git branch -D ${out.branch}` : null;

  return {
    status,
    agent,
    vendor: CONFIG.agents[agent].vendor,
    model: CONFIG.agents[agent].model || null,
    worktree: out.worktree,
    branch: out.branch,
    files_changed: out.diffInfo.files,
    file_diff: diff.length > DIFF_CAP ? diff.slice(0, DIFF_CAP) + `\n... (truncated, ${diff.length} chars total)` : diff,
    merge_cmd,
    discard_cmd,
    exit_code: out.res.code,
    exit_reason: out.cls.reason,
    duration_ms: Date.now() - started,
    raw_tail: out.rawTail,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP STDIO Server
// ─────────────────────────────────────────────────────────────────────────────
const TOOLS = [
  { name: 'aa_hierarchy', description: 'Returns the hierarchy graph of agents', inputSchema: { type: 'object', properties: {} } },
  { name: 'aa_agents', description: 'Returns flat list of defined agents', inputSchema: { type: 'object', properties: {} } },
  { 
    name: 'aa_delegate', 
    description: 'Dispatch a coding task to a specific agent',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string' },
        task: { type: 'string' },
        cwd: { type: 'string' }
      },
      required: ['agent', 'task', 'cwd']
    }
  },
  { 
    name: 'aa_quota', 
    description: 'Get quota and status of agents', 
    inputSchema: { 
      type: 'object', 
      properties: { 
        agent: { type: 'string' } 
      } 
    } 
  }
];

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function replyErr(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: (params && params.protocolVersion) || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-assemble', version: '0.1.0' },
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
      if (name === 'aa_hierarchy') result = getHierarchy();
      else if (name === 'aa_agents') result = getAgents();
      else if (name === 'aa_delegate') result = await delegateTask(args);
      else if (name === 'aa_quota') result = getQuotaStatus(args);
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
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { log('bad json line'); return; }
  handle(msg).catch(e => log('handler error: ' + e.message));
});

log(`Agent Assemble MCP up.`);
