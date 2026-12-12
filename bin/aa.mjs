#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveLogDir } from '../lib/config.mjs';
import {
  autoCommitWorktree,
  cleanWorktrees,
  collectGitReport,
  createWorktree,
  getRepoRoot,
  isGitRepo,
  mergeWorktree,
} from '../lib/git.mjs';
import { resolveAgyBin, resolveCodexBin, runVerify, runWorker } from '../lib/adapters.mjs';

const USAGE = `aa v3 — Ultra-lightweight Worker Runner CLI

Usage:
  aa workers
  aa run --worker <name> --cwd <dir> [--worktree] [--readonly] [--verify <cmd>]
         [--model <m>] [--effort <e>] [--timeout <sec>] (--task <text> | --task-file <path>)
  aa merge <runId-or-branch> [--cwd <dir>]
  aa clean [--cwd <dir>]
  aa help`;

/**
 * Parse CLI argv into { command, flags, positional }.
 */
export function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const flags = {};
  const positional = [];
  const valueFlags = new Set([
    'worker', 'cwd', 'task', 'task-file', 'model', 'effort', 'verify', 'timeout',
  ]);

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg === '--worktree') {
      flags.worktree = true;
    } else if (arg === '--readonly') {
      flags.readonly = true;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (valueFlags.has(key) && i + 1 < rest.length) {
        flags[key] = rest[++i];
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { command, flags, positional };
}

function capSummary(text, maxLines = 10, maxChars = 800) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map(l => l.trimEnd())
    .filter(Boolean)
    .slice(-maxLines);
  let out = lines.join('\n');
  if (out.length > maxChars) out = out.slice(-maxChars);
  return out || '(no output)';
}

/**
 * Format a compact, strictly bounded receipt for the orchestrator.
 */
export function formatReceipt(data) {
  const ok = data.workerOk && data.diffCheckOk && data.verifyOk;
  const lines = [
    `STATUS: ${ok ? 'OK' : 'FAIL'} | RUN: ${data.runId} | WORKER: ${data.worker} | EXIT: ${data.exitCode}${data.timedOut ? ' (TIMEOUT)' : ''} | ELAPSED: ${data.elapsedSec}s`,
  ];
  if (data.branch) {
    lines.push(`BRANCH: ${data.branch}${data.worktreeDir ? ` (${data.worktreeDir})` : ''}`);
  }

  const files = data.files || [];
  if (files.length === 0) {
    lines.push('FILES (0): (none)');
  } else {
    const shown = files.slice(0, 20).join(', ');
    const extra = files.length > 20 ? ` (+${files.length - 20} more)` : '';
    lines.push(`FILES (${files.length}): ${shown}${extra}`);
  }

  if (data.diffStat) {
    const statLines = data.diffStat.split(/\r?\n/).filter(Boolean).slice(-4);
    lines.push(`DIFF: ${statLines.join(' | ')}`);
  }

  lines.push(`DIFF_CHECK: ${data.diffCheckOk ? 'OK' : 'FAIL'}`);
  if (!data.diffCheckOk && data.diffCheckOut) {
    lines.push(`DIFF_CHECK_ERR: ${capSummary(data.diffCheckOut, 4, 250)}`);
  }

  if (data.verifyStatus) {
    lines.push(`VERIFY: ${data.verifyStatus}`);
    if (data.verifyStatus.startsWith('FAIL') && data.verifyTail) {
      lines.push(`VERIFY_ERR:\n${capSummary(data.verifyTail, 8, 500)}`);
    }
  }

  lines.push(`SUMMARY:\n${capSummary(data.summaryText, 10, 800)}`);
  lines.push(`LOG: ${data.logPath}`);
  return lines.join('\n');
}

function makeRunId(workerName) {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const hex = randomBytes(2).toString('hex');
  return `${stamp}-${workerName}-${hex}`;
}

async function fetchTeamCodexSummary(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return `proxy HTTP ${res.status}`;
    const data = await res.json();
    const active = data.currentAccount || '?';
    const parts = (data.accounts || []).map(a => {
      const p = a.quota?.codex?.ordinary?.primary?.remainingPercent;
      const pct = typeof p === 'number' ? `${p}%` : '?%';
      return `${a.name}=${pct}${a.name === active ? '*' : ''}`;
    });
    return `proxy OK (${parts.join(', ')})`;
  } catch {
    return 'proxy UNREACHABLE';
  }
}

async function cmdWorkers(config) {
  for (const [name, w] of Object.entries(config.workers || {})) {
    const state = w.enabled ? 'ENABLED' : 'DISABLED';
    let detail = '';
    if (w.type === 'codex') {
      const bin = resolveCodexBin(w);
      const binOk = existsSync(bin) ? 'bin OK' : `bin=${bin}`;
      const proxyInfo = w.teamcodexStatusUrl ? await fetchTeamCodexSummary(w.teamcodexStatusUrl) : '';
      detail = [binOk, proxyInfo].filter(Boolean).join(' | ');
    } else if (w.type === 'agy' && w.transport === 'wsl') {
      detail = w.enabled
        ? `wsl:${w.wslDistro || 'Ubuntu-24.04'} ${w.wslBin || '~/.local/bin/agy'}`
        : `WSL (${w.wslDistro || 'Ubuntu-24.04'}) — enable in workers.local.json after reboot & agy login`;
    } else if (w.type === 'agy') {
      const bin = resolveAgyBin(w);
      detail = existsSync(bin) ? 'bin OK' : `bin=${bin}`;
    }
    const modelTag = w.model ? `model=${w.model}` : 'model=default';
    console.log(`${name.padEnd(10)} ${state.padEnd(8)} [${w.type}] ${modelTag} | ${detail}`);
  }
}

async function readTaskPrompt(flags) {
  if (typeof flags.task === 'string' && flags.task.trim()) return flags.task;
  if (typeof flags['task-file'] === 'string') {
    return readFileSync(resolve(flags['task-file']), 'utf8');
  }
  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const s = Buffer.concat(chunks).toString('utf8');
    if (s.trim()) return s;
  }
  throw new Error('Provide --task "<text>", --task-file <path>, or pipe prompt via stdin.');
}

async function cmdRun(config, flags) {
  const workerName = flags.worker || config.defaultWorker || 'codex';
  const workerCfg = config.workers?.[workerName];
  if (!workerCfg) {
    throw new Error(`Unknown worker "${workerName}". Run "aa workers" to see configured slots.`);
  }
  if (!workerCfg.enabled) {
    throw new Error(`Worker "${workerName}" is disabled. Enable it in workers.local.json or ~/.config/aa-workers.json.`);
  }

  const prompt = await readTaskPrompt(flags);
  const cwd = resolve(flags.cwd || process.cwd());
  if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);

  const inGit = isGitRepo(cwd);
  const repoRoot = inGit ? getRepoRoot(cwd) : null;
  if (flags.worktree && !inGit) {
    throw new Error(`--worktree requires a Git repository (${cwd}).`);
  }

  const runId = makeRunId(workerName);
  const logDir = resolveLogDir(config);
  const logPath = join(logDir, `${runId}.log`);
  const lastMsgPath = join(logDir, `${runId}.last.txt`);

  let workDir = cwd;
  let branch = null;
  if (flags.worktree) {
    const wt = createWorktree(repoRoot, runId);
    workDir = wt.worktreeDir;
    branch = wt.branch;
  }

  const timeoutSec = flags.timeout ? Number(flags.timeout) : (config.timeoutSec || 600);
  const workerRes = await runWorker(workerName, workerCfg, {
    workDir,
    prompt,
    readonly: Boolean(flags.readonly),
    model: typeof flags.model === 'string' ? flags.model : undefined,
    effort: typeof flags.effort === 'string' ? flags.effort : undefined,
    timeoutSec,
    logPath,
    lastMsgPath,
  });

  const workerOk = workerRes.code === 0 && !workerRes.timedOut;
  let report = { files: [], diffStat: '', diffCheckOk: true, diffCheckOut: '' };

  if (inGit) {
    if (flags.worktree && !flags.readonly) {
      const committed = autoCommitWorktree(workDir, runId);
      report = collectGitReport(workDir, committed.committed ? 'HEAD~1' : 'HEAD');
    } else {
      report = collectGitReport(workDir, 'HEAD');
    }
  }

  let verifyOk = true;
  let verifyStatus = null;
  let verifyTail = '';
  if (typeof flags.verify === 'string' && flags.verify.trim()) {
    if (!workerOk) {
      verifyOk = false;
      verifyStatus = 'SKIPPED (worker failed)';
    } else {
      const vRes = await runVerify(flags.verify, workDir);
      verifyOk = vRes.ok;
      verifyStatus = vRes.ok ? 'PASS' : `FAIL (exit ${vRes.code})`;
      verifyTail = vRes.tail;
    }
  }

  const receipt = formatReceipt({
    runId,
    worker: workerName,
    workerOk,
    exitCode: workerRes.code,
    timedOut: workerRes.timedOut,
    elapsedSec: workerRes.elapsedSec,
    branch,
    worktreeDir: flags.worktree ? workDir : null,
    files: report.files,
    diffStat: report.diffStat,
    diffCheckOk: report.diffCheckOk,
    diffCheckOut: report.diffCheckOut,
    verifyOk,
    verifyStatus,
    verifyTail,
    summaryText: workerRes.summaryText,
    logPath,
  });

  console.log(receipt);
  process.exitCode = workerOk && report.diffCheckOk && verifyOk ? 0 : 1;
}

function cmdMerge(flags, positional) {
  const target = positional[0];
  if (!target) throw new Error('Usage: aa merge <runId-or-branch> [--cwd <dir>]');
  const cwd = resolve(flags.cwd || process.cwd());
  const repoRoot = getRepoRoot(cwd);
  const res = mergeWorktree(repoRoot, target);
  console.log(`MERGED: ${res.branch} -> ${repoRoot}\nWORKTREE_CLEANED: ${res.removedWorktree}`);
}

function cmdClean(flags) {
  const cwd = resolve(flags.cwd || process.cwd());
  const repoRoot = getRepoRoot(cwd);
  const res = cleanWorktrees(repoRoot);
  console.log(`REMOVED_WORKTREES: ${res.removedWorktrees.length}\nDELETED_BRANCHES: ${res.deletedBranches.length}`);
}

export async function main(argv = process.argv.slice(2)) {
  const { command, flags, positional } = parseArgs(argv);
  if (flags.help || command === 'help' || command === '--help' || command === '-h') {
    console.log(USAGE);
    return;
  }

  const config = loadConfig();
  if (command === 'workers') {
    await cmdWorkers(config);
  } else if (command === 'run') {
    await cmdRun(config, flags);
  } else if (command === 'merge') {
    cmdMerge(flags, positional);
  } else if (command === 'clean') {
    cmdClean(flags);
  } else {
    console.error(`Unknown command: ${command}\n`);
    console.log(USAGE);
    process.exitCode = 1;
  }
}

let isMain = false;
try {
  const selfPath = realpathSync(fileURLToPath(import.meta.url));
  const argPath = realpathSync(process.argv[1] || '');
  isMain = process.platform === 'win32'
    ? selfPath.toLowerCase() === argPath.toLowerCase()
    : selfPath === argPath;
} catch {
  isMain = false;
}

if (isMain) {
  main().catch(err => {
    console.error(`AA_ERROR: ${err.message}`);
    process.exitCode = 1;
  });
}
