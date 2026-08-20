#!/usr/bin/env node

/**
 * bridge/tools/commit-compliance.mjs — Coder Commit Compliance Meter
 *
 * [Assumptions & Design Specs]
 * 1. Data Source: Reads state from .aa-state.json (default: C:/Users/허동호/AA/.aa-state.json).
 * 2. Scope Filtering: Excludes QA Reviewer tasks (agent === 'qa'). Evaluates coder attempts (chain_attempts or task).
 * 3. Commit Judgment Method:
 *    - If worktree exists on disk: Checks via git whether worktree HEAD differs from base SHA (merge-base / diff).
 *    - Aligns with bridge/tools/aa-recover.mjs logic (using base_sha from task.cwd and merge-base diff).
 *    - If worktree directory is deleted or missing from disk: Classified strictly as 'undeterminable' (never guessed).
 * 4. Aggregation Dimensions: agent x vendor x model.
 * 5. Cell Metrics: total, committed, uncommitted, undeterminable, rate.
 *    - rate = committed / (committed + uncommitted). undeterminable is excluded from denominator.
 * 6. Exported Interface: computeCompliance(statePath) returning { cells, totals }.
 * 7. Dependencies: Uses Node.js built-in modules only (fs, child_process, path, url).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_STATE_PATH = 'C:/Users/허동호/AA/.aa-state.json';

/**
 * Executes git command safely with timeout and fail-closed error handling.
 */
function runGit(args, cwd) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 3000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  } catch (err) {
    return null;
  }
}

/**
 * Cache for cwd HEAD SHAs to avoid duplicate git queries.
 */
const cwdHeadCache = new Map();
function getCwdHead(cwdPath) {
  if (!cwdPath || !existsSync(cwdPath)) return null;
  if (cwdHeadCache.has(cwdPath)) return cwdHeadCache.get(cwdPath);
  const head = runGit(['-C', cwdPath, 'rev-parse', 'HEAD'], cwdPath);
  cwdHeadCache.set(cwdPath, head);
  return head;
}

/**
 * Determines whether the coder created a commit in the worktree.
 * Returns 'committed', 'uncommitted', or 'undeterminable'.
 */
function checkWorktreeCommit(worktreePath, cwdPath) {
  if (!worktreePath || !existsSync(worktreePath)) {
    return 'undeterminable';
  }

  const wtHead = runGit(['-C', worktreePath, 'rev-parse', 'HEAD'], worktreePath);
  if (!wtHead) {
    return 'undeterminable';
  }

  const baseHead = getCwdHead(cwdPath);

  if (baseHead && baseHead === wtHead) {
    return 'uncommitted';
  }

  if (baseHead) {
    const mergeBase = runGit(['-C', worktreePath, 'merge-base', baseHead, 'HEAD'], worktreePath);
    if (mergeBase) {
      const diff = runGit(['-C', worktreePath, 'diff', '--name-only', `${mergeBase}..HEAD`], worktreePath);
      if (diff) {
        const files = diff.split(/\r?\n/).map(f => f.trim()).filter(f => f && f !== '.aa-recovered');
        if (files.length > 0) return 'committed';
      }
    }
  }

  // Fallback: check HEAD~1 inside worktree if baseHead is unavailable
  const parentHead = runGit(['-C', worktreePath, 'rev-parse', 'HEAD~1'], worktreePath);
  if (parentHead) {
    const diff = runGit(['-C', worktreePath, 'diff', '--name-only', 'HEAD~1..HEAD'], worktreePath);
    if (diff) {
      const files = diff.split(/\r?\n/).map(f => f.trim()).filter(f => f && f !== '.aa-recovered');
      if (files.length > 0) return 'committed';
    }
  }

  return 'uncommitted';
}

/**
 * Computes commit compliance metrics across all tasks in state file.
 *
 * @param {string} [statePath] - Path to .aa-state.json
 * @returns {{ cells: Array<object>, totals: object }}
 */
export function computeCompliance(statePath = DEFAULT_STATE_PATH) {
  const targetPath = resolve(statePath || DEFAULT_STATE_PATH);

  if (!existsSync(targetPath)) {
    throw new Error(`State file not found: ${targetPath}`);
  }

  const raw = readFileSync(targetPath, 'utf8');
  const state = JSON.parse(raw);
  const tasks = state.tasks || {};

  const cellMap = new Map();

  for (const [taskId, task] of Object.entries(tasks)) {
    if (task.agent === 'qa') continue; // Exclude QA Reviewer tasks

    const attempts = (task.chain_attempts && task.chain_attempts.length > 0)
      ? task.chain_attempts
      : [task];

    for (const attempt of attempts) {
      const agent = attempt.agent || task.agent || 'unknown';
      const vendor = attempt.vendor || task.vendor || 'unknown';
      const model = attempt.model || task.model || 'unknown';
      const worktree = attempt.worktree || task.worktree;
      const cwd = task.cwd;

      const key = `${agent}::${vendor}::${model}`;
      if (!cellMap.has(key)) {
        cellMap.set(key, {
          agent,
          vendor,
          model,
          total: 0,
          committed: 0,
          uncommitted: 0,
          undeterminable: 0,
        });
      }

      const cell = cellMap.get(key);
      cell.total++;

      const verdict = checkWorktreeCommit(worktree, cwd);
      cell[verdict]++;
    }
  }

  const cells = [];
  const totals = {
    total: 0,
    committed: 0,
    uncommitted: 0,
    undeterminable: 0,
    rate: 0,
  };

  for (const cell of cellMap.values()) {
    const denom = cell.committed + cell.uncommitted;
    cell.rate = denom > 0 ? Number((cell.committed / denom).toFixed(4)) : 0;
    cells.push(cell);

    totals.total += cell.total;
    totals.committed += cell.committed;
    totals.uncommitted += cell.uncommitted;
    totals.undeterminable += cell.undeterminable;
  }

  const totalsDenom = totals.committed + totals.uncommitted;
  totals.rate = totalsDenom > 0 ? Number((totals.committed / totalsDenom).toFixed(4)) : 0;

  // Sort cells deterministically by agent, vendor, model
  cells.sort((a, b) => {
    if (a.agent !== b.agent) return a.agent.localeCompare(b.agent);
    if (a.vendor !== b.vendor) return a.vendor.localeCompare(b.vendor);
    return a.model.localeCompare(b.model);
  });

  return { cells, totals };
}

/**
 * Formats compliance result as a human-readable CLI table.
 */
export function formatTable(data) {
  const { cells, totals } = data;
  const lines = [];

  const headers = ['Agent', 'Vendor', 'Model', 'Total', 'Committed', 'Uncommitted', 'Undeterminable', 'Rate'];
  const colWidths = [12, 14, 32, 7, 11, 13, 16, 8];

  const pad = (str, width, alignRight = false) => {
    const s = String(str);
    if (s.length >= width) return s.slice(0, width);
    return alignRight ? s.padStart(width) : s.padEnd(width);
  };

  const border = '+' + colWidths.map(w => '-'.repeat(w + 2)).join('+') + '+';
  lines.push(border);

  const headerRow = '| ' + headers.map((h, i) => pad(h, colWidths[i])).join(' | ') + ' |';
  lines.push(headerRow);
  lines.push(border);

  for (const cell of cells) {
    const rateStr = `${(cell.rate * 100).toFixed(1)}%`;
    const row = '| ' + [
      pad(cell.agent, colWidths[0]),
      pad(cell.vendor, colWidths[1]),
      pad(cell.model, colWidths[2]),
      pad(cell.total, colWidths[3], true),
      pad(cell.committed, colWidths[4], true),
      pad(cell.uncommitted, colWidths[5], true),
      pad(cell.undeterminable, colWidths[6], true),
      pad(rateStr, colWidths[7], true),
    ].join(' | ') + ' |';
    lines.push(row);
  }

  lines.push(border);
  const totalRateStr = `${(totals.rate * 100).toFixed(1)}%`;
  const totalRow = '| ' + [
    pad('TOTAL', colWidths[0]),
    pad('-', colWidths[1]),
    pad('-', colWidths[2]),
    pad(totals.total, colWidths[3], true),
    pad(totals.committed, colWidths[4], true),
    pad(totals.uncommitted, colWidths[5], true),
    pad(totals.undeterminable, colWidths[6], true),
    pad(totalRateStr, colWidths[7], true),
  ].join(' | ') + ' |';
  lines.push(totalRow);
  lines.push(border);

  return lines.join('\n');
}

/**
 * Parses CLI arguments.
 */
export function parseArgs(argv) {
  const args = {
    state: DEFAULT_STATE_PATH,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--json') {
      args.json = true;
    } else if (arg.startsWith('--state=')) {
      args.state = arg.slice('--state='.length);
    } else if (arg === '--state' || arg === '-s') {
      args.state = argv[++i];
    }
  }

  return args;
}

/**
 * Main CLI execution entrypoint.
 */
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);

  if (args.help) {
    console.log(`Usage: node bridge/tools/commit-compliance.mjs [--state <path>] [--json]

Options:
  --state <path>  Path to .aa-state.json (default: ${DEFAULT_STATE_PATH})
  --json          Output structured JSON
  -h, --help      Show help`);
    return;
  }

  try {
    const result = computeCompliance(args.state);
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatTable(result));
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  }
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isDirectRun) {
  await main();
}
