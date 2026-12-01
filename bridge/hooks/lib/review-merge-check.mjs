import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyRisk } from '../../policy/risk.mjs';
import { scanConflictMarkersInDiff } from './deterministic-diff-check.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const AA_ROOT = resolve(HERE, '../../..');
const MERGE_OPTIONS_WITH_VALUE = new Set([
  '--strategy', '--strategy-option', '--file', '--message', '--into-name', '--cleanup', '--log',
]);

function git(args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 8000,
    windowsHide: true,
  }).trim();
}

function gitRaw(args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 8000,
    windowsHide: true,
  });
}

export function tokenize(cmd) {
  const quoted = /"([^"]*)"|'([^']*)'/g;
  return Array.from(cmd.matchAll(/(?:"[^"]*"|'[^']*'|\S)+/g),
    ([token]) => token.replace(quoted, (_, double, single) => double ?? single));
}

export function splitCommands(cmd) {
  cmd = cmd.replace(/\\\r?\n/g, '');
  const parts = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      parts.push(cmd.slice(start, i).trim());
      start = i + 2;
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n') {
      parts.push(cmd.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(cmd.slice(start).trim());
  return parts.filter(Boolean);
}

function globToRegex(globPattern, { caseInsensitive = process.platform === 'win32' } = {}) {
  let pat = globPattern;
  let regexStr = '^';
  let i = 0;
  while (i < pat.length) {
    if (pat.slice(i, i + 3) === '/**') {
      regexStr += '(?:/.*)?';
      i += 3;
    } else if (pat.slice(i, i + 2) === '**') {
      regexStr += '.*';
      i += 2;
    } else if (pat[i] === '*') {
      regexStr += '[^/]*';
      i++;
    } else if (pat[i] === '?') {
      regexStr += '[^/]';
      i++;
    } else if (/[.+^${}()|[\]\\]/.test(pat[i])) {
      regexStr += '\\' + pat[i];
      i++;
    } else {
      regexStr += pat[i];
      i++;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, caseInsensitive ? 'i' : '');
}

function resolveRepoFromTokens(tokens, fallbackCwd = '.') {
  const ci = tokens.lastIndexOf('-C');
  if (ci >= 0 && tokens[ci + 1]) return resolve(fallbackCwd || '.', tokens[ci + 1]);
  return resolve(fallbackCwd || '.');
}

function extractMergeTarget(tokens, mergeIndex) {
  for (let index = mergeIndex + 1; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '--') return tokens[index + 1];
    if (!token.startsWith('-')) return token;
    if (MERGE_OPTIONS_WITH_VALUE.has(token) && token !== '--log') index++;
    if (/^-[A-Za-z]+$/.test(token)) {
      for (let k = 1; k < token.length; k++) {
        if ('msXF'.includes(token[k])) {
          if (k === token.length - 1) index++;
          break;
        }
      }
    }
  }
  return undefined;
}

function checkWorktree(command, tokens, fallbackCwd) {
  const i = tokens.findIndex((x, k) => x === 'remove' && tokens[k - 1] === 'worktree');
  if (i < 0) return null;
  if (/(?:^|\s)#\s*DISCARD-OK\b/.test(command)) return null;

  const wt = tokens.slice(i + 1).find(x => !x.startsWith('-'));
  if (!wt) return null;
  const wtAbs = resolve(fallbackCwd || '.', wt);

  let dirty;
  try {
    dirty = git(['-C', wtAbs, 'status', '--porcelain']);
  } catch {
    return null;
  }
  if (!dirty) return null;

  const files = dirty.split('\n').slice(0, 8).join('\n  ');
  return (
    `[merge-gate] worktree has uncommitted changes; removing it would discard work.\n` +
    `  worktree: ${wt}\n  ${files}\n` +
    `Commit or merge the work first. To intentionally discard this work, append: # DISCARD-OK`
  );
}

function checkMergeZeroAhead(command, tokens, fallbackCwd) {
  const mi = tokens.indexOf('merge');
  if (mi < 0) return null;
  if (/(?:^|\s)#\s*DISCARD-OK\b/.test(command)) return null;

  const branch = extractMergeTarget(tokens, mi);
  if (!branch) return null;
  const repo = resolveRepoFromTokens(tokens.slice(0, mi), fallbackCwd);

  let candSha;
  try {
    candSha = git(['-C', repo, 'rev-parse', '--verify', '--end-of-options', `${branch}^{commit}`]);
  } catch {
    return null;
  }
  let ahead;
  try {
    ahead = Number(git(['-C', repo, 'rev-list', '--count', `HEAD..${candSha}`, '--']));
  } catch {
    return `[merge-gate] failed to count commits ahead for ${branch}.`;
  }
  if (ahead !== 0) return null;

  return (
    `[merge-gate] branch ${branch} has 0 commits ahead of HEAD; this merge is a no-op.\n` +
    `Commit the worktree first, then merge. To intentionally bypass, append: # DISCARD-OK`
  );
}

function checkProtectedPaths(tokens, fallbackCwd) {
  if (process.env.PROTECTED_PATHS_OFF === '1') return null;

  const mi = tokens.indexOf('merge');
  if (mi < 0) return null;

  const branch = extractMergeTarget(tokens, mi);
  if (!branch) return null;

  const repo = resolveRepoFromTokens(tokens.slice(0, mi), fallbackCwd);

  let diffOutput;
  try {
    diffOutput = gitRaw(['-C', repo, 'diff', '--name-status', '-M', '-z', `HEAD..${branch}`]);
  } catch {
    return null;
  }
  if (!diffOutput) return null;

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(resolve(repo, 'bridge/manifests/protected-paths.json'), 'utf8'));
  } catch {
    try {
      manifest = JSON.parse(readFileSync(resolve(HERE, '../../manifests/protected-paths.json'), 'utf8'));
    } catch {
      return null;
    }
  }
  if (!manifest || !Array.isArray(manifest.protected)) return null;

  const fields = diffOutput.split('\0');
  const files = new Set();
  for (let index = 0; index < fields.length - 1;) {
    const status = fields[index++];
    const paths = /^[RC]/.test(status) ? fields.slice(index, index + 2) : fields.slice(index, index + 1);
    index += paths.length;
    for (const file of paths) {
      const normalized = file.replace(/\\/g, '/').replace(/^\.\//, '').trim();
      if (normalized) files.add(normalized);
    }
  }
  const violations = [];

  for (const file of files) {
    for (const pat of manifest.protected) {
      if (globToRegex(pat).test(file)) {
        const reason = (manifest.reason && manifest.reason[pat]) || '보호 경로 변경';
        violations.push({ file, pattern: pat, reason });
        break;
      }
    }
  }

  if (violations.length > 0) {
    const details = violations
      .map(v => `  ${v.file} (pattern: ${v.pattern}, reason: ${v.reason})`)
      .join('\n');
    return (
      `[merge-gate] branch ${branch} modifies protected path(s) (hard gate #1: protected path modification):\n` +
      `${details}\n` +
      `Merging this branch is blocked.`
    );
  }
  return null;
}

function findTaskAuthorFromState(branch, candSha, statePath = process.env.AA_STATE || resolve(AA_ROOT, '.aa-state.json')) {
  const normalizedBranch = branch.replace(/^refs\/heads\//, '');
  const match = normalizedBranch.match(/^aa\/([^/]+)\/([^/]+)$/);
  let state = null;
  try {
    if (existsSync(statePath)) state = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch { /* best-effort */ }
  const entries = Object.entries(state?.tasks || {});
  const branchNames = [branch, normalizedBranch];
  const linked = entries.find(([, task]) =>
    branchNames.includes(task?.branch) || branchNames.includes(task?.result?.branch)) ||
    (!match && candSha && entries.find(([, task]) => task?.candidate_sha === candSha || task?.result?.candidate_sha === candSha));
  const taskId = match?.[1] || linked?.[0] || null;
  const task = (match && state?.tasks?.[taskId]) || linked?.[1];
  return {
    taskId,
    tierSegment: match?.[2] || null,
    authorAgent: task?.author_agent || task?.agent || null,
    authorAccount: task?.author_account || task?.result?.account_id_used || null,
    worktree: task?.worktree || task?.result?.worktree || null,
  };
}

function checkReviewReceiptAndAuthor(command, tokens, fallbackCwd) {
  if (process.env.AA_REVIEW_GATE_OFF === '1') return null;
  const mi = tokens.indexOf('merge');
  if (mi < 0) return null;
  if (/(?:^|\s)#\s*(?:REVIEW-BYPASS-OK|DISCARD-OK)\b/.test(command)) return null;

  const branch = extractMergeTarget(tokens, mi);
  if (!branch) return null;

  const normalizedBranch = branch.replace(/^refs\/heads\//, '');
  const repo = resolveRepoFromTokens(tokens.slice(0, mi), fallbackCwd);
  let candSha;
  try {
    candSha = git(['-C', repo, 'rev-parse', '--verify', '--end-of-options', `${branch}^{commit}`]);
  } catch {
    return null;
  }
  const stateAuthor = findTaskAuthorFromState(branch, candSha);

  if (stateAuthor.worktree && existsSync(stateAuthor.worktree)) {
    try {
      const wtDirty = git(['-C', stateAuthor.worktree, 'status', '--porcelain', '--', '.', ':!.serena', ':!.agents']);
      if (wtDirty) {
        return (
          `[merge-gate] worktree for ${branch} still has uncommitted changes; ` +
          `git merge only sees committed commits and would drop partial work.\n` +
          `  worktree: ${stateAuthor.worktree}\n` +
          `Commit the worktree changes first before merging.`
        );
      }
    } catch { /* best-effort */ }
  }

  let gitDir;
  let changedRaw;
  let diffText;
  try {
    const mergeBase = git(['-C', repo, 'merge-base', 'HEAD', candSha]);
    gitDir = git(['-C', repo, 'rev-parse', '--git-common-dir']);
    changedRaw = git(['-C', repo, 'diff', '--name-only', `${mergeBase}..${candSha}`]);
    diffText = gitRaw(['-C', repo, '--no-pager', 'diff', `${mergeBase}..${candSha}`]);
  } catch {
    return `[review-gate] failed to compute diff for ${branch}; run aa_review before merging.`;
  }

  const conflictHits = scanConflictMarkersInDiff(diffText);
  if (conflictHits.length > 0) {
    const sample = conflictHits.slice(0, 4).map(h => `${h.file}:${h.line}`).join(', ');
    return `[merge-gate] branch ${branch} contains unresolved Git conflict markers (${sample}). Resolve before merging.`;
  }

  const diffSha = createHash('sha256').update(diffText).digest('hex');
  const detPath = resolve(repo, gitDir, 'aa-reviews', 'deterministic', `${diffSha}.json`);
  if (existsSync(detPath)) {
    try {
      const detReceipt = JSON.parse(readFileSync(detPath, 'utf8'));
      const detStatus = String(detReceipt?.verdict || detReceipt?.status || '').toUpperCase();
      if (detStatus === 'FAIL') {
        return `[review-gate] deterministic pre-check failed for ${branch} (diff_sha256=${diffSha.slice(0, 12)}). Fix syntax/conflict findings before merging.`;
      }
    } catch { /* ignore malformed optional det receipt */ }
  }

  const files = changedRaw.split(/\r?\n/).map(s => s.trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
  const mustEnforceReview = normalizedBranch.startsWith('aa/') || Boolean(stateAuthor.taskId) || process.env.AA_ENFORCE_ALL_BRANCHES === '1';
  const receiptPath = resolve(repo, gitDir, 'aa-reviews', `${diffSha}.json`);
  if (!existsSync(receiptPath)) {
    if (!mustEnforceReview || classifyRisk(files) === 'LOW') return null;
    return (
      `[review-gate] independent review receipt missing for ${branch} (diff_sha256=${diffSha.slice(0, 12)}).\n` +
      `Run aa_review with an author-independent worker slot before merging (or append # REVIEW-BYPASS-OK only when explicitly approved).`
    );
  }

  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  } catch {
    return `[review-gate] review receipt is malformed JSON: ${receiptPath}`;
  }

  if (receipt?.candidate_sha !== candSha) {
    return `[review-gate] review receipt candidate_sha mismatch for ${branch} (expected=${candSha.slice(0, 12)}, got=${String(receipt?.candidate_sha).slice(0, 12)}).`;
  }

  const verdict = String(receipt?.review_verdict || '').toUpperCase();
  if (verdict === 'WARNING') {
    const approvalPath = resolve(repo, gitDir, 'aa-reviews', 'approvals', `${diffSha}.json`);
    let approved = false;
    try {
      if (existsSync(approvalPath)) {
        approved = JSON.parse(readFileSync(approvalPath, 'utf8'))?.approved === true;
      }
    } catch { /* invalid approval */ }
    if (!approved) {
      return `[review-gate] review verdict is WARNING without explicit approval ledger (${approvalPath}).`;
    }
  } else if (verdict !== 'PASS') {
    return `[review-gate] review verdict for ${branch} is '${verdict || 'UNKNOWN'}' (PASS required before merge).`;
  }

  const authorAgent = receipt?.author_agent || stateAuthor.authorAgent || null;
  const authorAccount = receipt?.author_account || stateAuthor.authorAccount || null;
  const reviewerAgent = receipt?.reviewer_agent || receipt?.passes?.[0]?.agent || null;
  const reviewerAccount = receipt?.reviewer_account || null;

  const sameAgent = Boolean(reviewerAgent && [authorAgent, stateAuthor.authorAgent].includes(reviewerAgent));
  const sameAccount = Boolean(reviewerAccount && [authorAccount, stateAuthor.authorAccount].includes(reviewerAccount));
  if (sameAgent || sameAccount || receipt?.diversity_ok === false) {
    return (
      `[review-gate] self-review blocked: author (${authorAgent || authorAccount || 'unknown'}) ` +
      `cannot evaluate/approve its own work (reviewer=${reviewerAgent || reviewerAccount || 'unknown'}, diversity_ok=${receipt?.diversity_ok}).\n` +
      `Re-run aa_review using a different worker slot.`
    );
  }

  return null;
}

export function inspectGitCommand(cmd, fallbackCwd = '.') {
  if (process.env.MERGE_GATE_OFF === '1') return null;
  if (!cmd || !/\bgit\b/.test(cmd)) return null;

  for (const command of splitCommands(cmd)) {
    if (!/\bgit\b/.test(command)) continue;
    const tokens = tokenize(command);
    const reason = checkWorktree(command, tokens, fallbackCwd)
      || checkMergeZeroAhead(command, tokens, fallbackCwd)
      || checkProtectedPaths(tokens, fallbackCwd)
      || checkReviewReceiptAndAuthor(command, tokens, fallbackCwd);
    if (reason) return reason;
  }
  return null;
}
