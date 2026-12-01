// adapters/claude.mjs — Direct claude CLI dispatcher for Agent Assemble v0.4
// Dispatches via `claude -p --dangerously-skip-permissions` with stdin prompt.
// If claude is not on PATH, returns DEAD immediately.



import { capTier } from './effort-policy.mjs';
import {
  QUOTA_RE,
  RATE_LIMITED_RE,
  DEAD_RE,
  TRANSIENT_RE,
  RESET_RE,
  stripAnsi,
  buildErrorRegion,
} from './error-classifier.mjs?v=p1-scope-20260922';
import { extractQuotaScope } from './quota-scope.mjs';
import {
  runProc,
  createWorktree,
} from './agy.mjs';

function log(...a) { process.stderr.write(`[aa-claude] ${a.join(' ')}\n`); }

// ─── classifyClaude — success-signal-first, bounded errorRegion ───────────────
export function classifyClaude(res, diffInfo) {
  // 1. TIMEOUT wins unconditionally.
  if (res.timedOut || res.idleTimedOut) {
    return {
      verdict: 'TIMEOUT',
      reason: res.idleTimedOut ? 'claude idle-timeout(no output)' : 'claude wall-timeout',
      reset_hint: null,
    };
  }

  // 2. Positive success signal checked BEFORE broad substring scans.
  const exitOk = res.code === 0;
  const hasResultOk = /RESULT_OK::/.test(stripAnsi(res.stdout));
  const hasDiff = (diffInfo?.files?.length ?? 0) > 0;
  if (exitOk && (hasResultOk || hasDiff)) {
    return {
      verdict: 'OK',
      reason: hasDiff ? 'claude exit 0 with git diff' : 'claude exit 0 with RESULT_OK sentinel',
      reset_hint: null,
    };
  }

  // 3. Stderr-first bounded evidence region (see agy.mjs buildErrorRegion).
  const errorRegion = buildErrorRegion(res.stdout, res.stderr);

  // 4. Classify errors in bounded region only.
  if (QUOTA_RE.test(errorRegion) || /resource_exhausted|exhausted your capacity|(?:usage|quota) limit reached/i.test(errorRegion)) {
    const m = errorRegion.match(RESET_RE);
    return {
      verdict: 'QUOTA_EXHAUSTED',
      reason: 'claude quota marker detected',
      reset_hint: m ? m[1].trim() : null,
      quota_scope: extractQuotaScope(errorRegion),
    };
  }
  if (RATE_LIMITED_RE.test(errorRegion)) return { verdict: 'RATE_LIMITED', reason: 'claude rate limited (429)', reset_hint: null };
  if (DEAD_RE.test(errorRegion) || /login|sign.?in|auth|oauth|permission_denied|forbidden|\b403\b/i.test(errorRegion)) {
    return { verdict: 'DEAD', reason: 'claude auth failed or login required', reset_hint: null };
  }
  if (TRANSIENT_RE.test(errorRegion) || /overloaded|temporarily unavailable|\b503\b|\b502\b/i.test(errorRegion)) {
    return { verdict: 'TRANSIENT', reason: 'claude transient service or network failure', reset_hint: null };
  }

  // 5. exit 0 but no success signal — silent bail.
  if (exitOk) {
    return {
      verdict: 'SILENT_BAIL',
      reason: 'claude exit 0 but no RESULT_OK sentinel and no diff (possible silent bail)',
      reset_hint: null,
    };
  }

  return { verdict: 'FAILED', reason: `claude exit ${res.code}`, reset_hint: null };
}

// ─── Resolve claude binary ────────────────────────────────────────────────────
function resolveClaudeBin() {
  // Claude CLI is typically on PATH after `npm install -g @anthropic-ai/claude-code`
  return process.platform === 'win32' ? 'claude.exe' : 'claude';
}

export function buildClaudeArgv(tier) {
  tier = capTier(tier);
  const args = ['-p', '--dangerously-skip-permissions', '--setting-sources', 'project,local'];
  if (tier.model) args.push('--model', tier.model);
  if (tier.effort) args.push('--effort', String(tier.effort));
  return args;
}

// ─── dispatchClaude ───────────────────────────────────────────────────────────
// Dispatches via `claude -p --dangerously-skip-permissions` with stdin prompt.
// tier = { id, vendor, model, effort }
// computeDiff = async fn(worktree) => { diff, files }
export async function dispatchClaude(tier, task, cwd, sessionId, computeDiff, options = {}) {
  tier = capTier(tier);
  const claudeBin = resolveClaudeBin();

  // Build stdin prompt.
  const buildPrompt = (workspaceDir) => [
    task,
    '',
    `Work only inside this workspace: ${workspaceDir}`,
    `When finished, include RESULT_OK::${sessionId} in your final response.`,
  ].join('\n');

  // Create isolated worktree (or use cwd in-place for review).
  let worktree, branch;
  if (options.inPlace) {
    worktree = cwd; branch = null;
  } else {
    try {
      ({ worktree, branch } = await createWorktree(cwd, sessionId, tier.id));
    } catch (e) {
      return {
        result: { code: -1, stdout: '', stderr: e.message, timedOut: false, idleTimedOut: false, ms: 0 },
        worktree: null, branch: null,
        verdict: { verdict: 'FAILED', reason: `worktree creation failed: ${e.message}`, reset_hint: null },
        diffInfo: { diff: '', files: [] },
        rawTail: '', process_started: false,
      };
    }
  }

  const targetDir = options.reviewMode ? cwd : worktree;
  const prompt = buildPrompt(worktree);

  const args = buildClaudeArgv(tier);

  const env = { ...process.env };
  // This worker uses the user's Claude subscription, not inherited API routing.
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDECODE']) delete env[key];
  env.CLAUDE_CODE_EFFORT_LEVEL = capTier(tier).effort;

  log(`dispatch ${tier.id} (claude) via claude -p --dangerously-skip-permissions${tier.model ? ` --model ${tier.model}` : ''}${tier.effort ? ` --effort ${tier.effort}` : ''} cwd=${targetDir}`);

  const res = await runProc(claudeBin, args, {
    cwd: targetDir,
    env,
    wallMs: options.wallMs ?? 1_800_000,
    idleMs: options.idleMs ?? 240_000,
    stdin: prompt,
  });

  // ENOENT often surfaces as exit -1 with spawn error in stderr
  if (res.code === -1 && /ENOENT|not found|CommandNotFound/i.test(res.stderr)) {
    return {
      result: res,
      worktree, branch,
      verdict: { verdict: 'DEAD', reason: 'claude CLI not found — install @anthropic-ai/claude-code and ensure claude is on PATH', reset_hint: null },
      diffInfo: { diff: '', files: [] },
      rawTail: stripAnsi(res.stderr).split('\n').slice(-8).join('\n'), process_started: res.process_started === true,
    };
  }

  let diffInfo = { diff: '', files: [] };
  if (!options.reviewMode) {
    try { diffInfo = await computeDiff(worktree); } catch (err) { log(`diff failed: ${err.message}`); }
  }

  const verdict = classifyClaude(res, diffInfo);
  const clean = stripAnsi(`${res.stdout}\n${res.stderr}`);

  return {
    result: res,
    worktree,
    branch,
    verdict,
    diffInfo,
    rawTail: clean.split('\n').slice(-8).join('\n'),
    process_started: res.process_started === true,
  };
}
