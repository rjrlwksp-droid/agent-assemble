// adapters/codex.mjs — Direct codex exec dispatcher for Agent Assemble v0.4
// Replaces oma agent:spawn for codex/chatgpt vendors.
// Verified: `echo "<task>" | codex.exe exec --skip-git-repo-check -s read-only --color never -m <model> -` works headlessly.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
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

const HOME = process.env.USERPROFILE || process.env.HOME || homedir();
const CODEX_DIR_ENV = process.env.AA_CODEX_DIR;

function log(...a) { process.stderr.write(`[aa-codex] ${a.join(' ')}\n`); }

// ─── Codex bin resolution (canonical, moved here from aa-mcp.mjs) ─────────────
export function latestCodexBinDir() {
  const roots = [
    join(HOME, 'AppData', 'Local', 'OpenAI', 'Codex', 'bin'),
    join(HOME, 'AppData', 'Local', 'OpenAI', 'ChatGPT', 'bin'),
  ];
  const exeNames = process.platform === 'win32' ? ['codex.exe', 'chatgpt.exe'] : ['codex', 'chatgpt'];
  const hits = [];
  for (const root of roots) {
    try {
      readdirSync(root, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .forEach(e => {
          const dir = join(root, e.name);
          for (const exeName of exeNames) {
            const exe = join(dir, exeName);
            if (existsSync(exe)) { hits.push({ dir, mtime: statSync(exe).mtimeMs }); break; }
          }
        });
    } catch { /* root missing */ }
  }
  return hits.sort((a, b) => b.mtime - a.mtime)[0]?.dir || null;
}

export function resolveCodexDir() {
  if (process.env.AA_CODEX_DIR || CODEX_DIR_ENV) return process.env.AA_CODEX_DIR || CODEX_DIR_ENV;
  const exeNames = process.platform === 'win32' ? ['codex.exe', 'chatgpt.exe'] : ['codex', 'chatgpt'];
  const candidates = [
    join(HOME, '.codex', 'plugins', '.plugin-appserver'),
    join(HOME, '.chatgpt', 'plugins', '.plugin-appserver'),
    latestCodexBinDir(),
  ].filter(Boolean);
  return candidates.find(dir =>
    exeNames.some(exe => existsSync(join(dir, exe)))
  ) || '';
}

export function resolveCodexBin(codexDir) {
  const dir = codexDir || resolveCodexDir();
  const scriptCandidate = join(dir, 'codex');
  if (dir && existsSync(scriptCandidate)) return scriptCandidate;
  const exeNames = process.platform === 'win32' ? ['codex.exe', 'chatgpt.exe'] : ['codex', 'chatgpt'];
  for (const name of exeNames) {
    const candidate = join(dir, name);
    if (dir && existsSync(candidate)) return candidate;
  }
  // Fall back to PATH
  return process.platform === 'win32' ? 'codex.exe' : 'codex';
}

// CLI help is prose, so match an option token rather than a word boundary.
// A hyphen is not a word character: /\b--base\b/ never matches "--base".
export function supportsCodexReviewBase(helpText) {
  return String(helpText).split(/[^A-Za-z0-9_-]+/).includes('--base');
}

// Do not assume `codex review` accepts exec flags merely because a different
// installed version did.  Review capability is negotiated from this binary's
// help text, token by token, before argv is constructed.
export function supportsCodexReviewFlag(helpText, flag) {
  return String(helpText).split(/[^A-Za-z0-9_-]+/).includes(flag);
}

export function supportsCodexReviewPrompt(helpText) {
  return /\b(?:prompt|instructions?)\b/i.test(String(helpText))
    && /[\[<](?:prompt|instructions?)[\]>]/i.test(String(helpText));
}

function isNodeShebangScript(path) {
  try { return /^#!.*\bnode(?:\s|$)/.test(readFileSync(path, 'utf8').slice(0, 128)); }
  catch { return false; }
}

// ─── classifyCodexDirect — success-signal-first ──────────────────────────────
// IMPORTANT: exit 0 && (RESULT_OK:: || diff) is checked BEFORE error regexes,
// mirroring classifyAgy to avoid false failover from agent-written task content.
export function classifyCodexDirect(res, diffInfo, options = {}) {
  // 1. TIMEOUT wins unconditionally.
  if (res.timedOut || res.idleTimedOut) {
    return {
      verdict: 'TIMEOUT',
      reason: res.idleTimedOut ? 'codex idle-timeout(no output)' : 'codex wall-timeout',
      reset_hint: null,
    };
  }

  // 2. Positive success signal checked BEFORE broad substring scans.
  const exitOk = res.code === 0;
  const hasResultOk = /RESULT_OK::/.test(stripAnsi(res.stdout));
  const hasDiff = (diffInfo?.files?.length ?? 0) > 0;
  const requireChanges = Boolean(options.requireChanges || options.require_changes);

  if (exitOk) {
    if (options.reviewMode) {
      if (hasResultOk || res.stdout.trim().length > 0) {
        return {
          verdict: 'OK',
          reason: 'codex review exit 0',
          reset_hint: null,
        };
      }
    } else {
      if (requireChanges) {
        if (hasDiff && hasResultOk) {
          return {
            verdict: 'OK',
            reason: 'codex exit 0 with git diff and RESULT_OK (requireChanges satisfied)',
            reset_hint: null,
          };
        }
      } else {
        if (hasDiff || hasResultOk) {
          if (!hasDiff && hasResultOk) {
            const raw = stripAnsi(`${res.stdout}\n${res.stderr}`);
            if (/(?:\b(no changes (?:needed|made|required)|refus(?:e|ed|ing)|cannot modify|did not make any changes)\b|작업을 시작할 수 없|변경 파일\/커밋\/테스트 출력:\s*없음|현재 실행 환경이 읽기 전용)/i.test(stripAnsi(res.stdout).split('\n').slice(-16).join('\n'))) {
              return {
                verdict: 'SILENT_BAIL',
                reason: 'codex exit 0 with RESULT_OK but explicit refusal/no-change detected and zero git diff',
                reset_hint: null,
              };
            }
          }
          return {
            verdict: 'OK',
            reason: hasDiff ? 'codex exit 0 with git diff' : 'codex exit 0 with RESULT_OK sentinel',
            reset_hint: null,
          };
        }
      }
    }
  }

  // 3. Stderr-first bounded evidence region (see agy.mjs buildErrorRegion):
  //    task/prompt echo in stdout is not provider error evidence.
  const errorRegion = buildErrorRegion(res.stdout, res.stderr);

  // 4. Classify errors in bounded region only.
  if (QUOTA_RE.test(errorRegion)) {
    const m = errorRegion.match(RESET_RE);
    return {
      verdict: 'QUOTA_EXHAUSTED',
      reason: 'codex quota marker detected',
      reset_hint: m ? m[1].trim() : null,
      quota_scope: extractQuotaScope(errorRegion),
    };
  }
  if (RATE_LIMITED_RE.test(errorRegion)) {
    return { verdict: 'RATE_LIMITED', reason: 'codex rate limited (429), no quota-exhausted marker', reset_hint: null };
  }
  if (DEAD_RE.test(errorRegion) || /login|sign.?in|auth|oauth|permission_denied|forbidden|\b403\b/i.test(errorRegion)) {
    return { verdict: 'DEAD', reason: 'codex auth failed or login required', reset_hint: null };
  }
  if (TRANSIENT_RE.test(errorRegion) || /overloaded|temporarily unavailable|\b503\b|\b502\b/i.test(errorRegion)) {
    return { verdict: 'TRANSIENT', reason: 'codex transient service or network failure', reset_hint: null };
  }

  // 5. exit 0 but no success signal — silent bail.
  if (exitOk) {
    return {
      verdict: 'SILENT_BAIL',
      reason: 'codex exit 0 but no RESULT_OK sentinel and no diff (possible silent bail)',
      reset_hint: null,
    };
  }

  return { verdict: 'FAILED', reason: `codex exit ${res.code}`, reset_hint: null };
}

export function buildCodexEnv(codexDir, codexHome, baseEnv = process.env) {
  return {
    ...baseEnv,
    PATH: [codexDir, baseEnv.PATH || ''].filter(Boolean).join(delimiter),
    ...(codexHome ? { CODEX_HOME: codexHome } : {}),
  };
}

// ─── dispatchCodex ───────────────────────────────────────────────────────────
// Dispatches via `codex exec` with stdin prompt (headless, verified on Windows).
// tier = { id, vendor, model, effort }
// computeDiff = async fn(worktree) => { diff, files }
export async function dispatchCodex(tier, task, cwd, sessionId, computeDiff, options = {}) {
  tier = capTier(tier);
  if (tier.codex_home && !isAbsolute(tier.codex_home)) {
    return {
      result: { code: -1, stdout: '', stderr: '[config error] codex_home must be an absolute path', timedOut: false, idleTimedOut: false, ms: 0 },
      worktree: null, branch: null,
      verdict: { verdict: 'DEAD', reason: 'codex_home must be an absolute path', reset_hint: null },
      diffInfo: { diff: '', files: [] },
      rawTail: '', process_started: false,
    };
  }
  const codexDir = resolveCodexDir();
  const codexBin = resolveCodexBin(codexDir);
  // Run a Node shebang shim explicitly; this also makes the fake CLI portable
  // on Windows, where a no-extension script is not directly spawnable.
  const codexInvocation = existsSync(codexBin) && isNodeShebangScript(codexBin)
    ? { bin: process.execPath, prefix: [codexBin] }
    : { bin: codexBin, prefix: [] };

  // Verify binary exists (unless it's a bare name for PATH lookup)
  const isBareCmd = !codexBin.includes('/') && !codexBin.includes('\\');
  if (!isBareCmd && !existsSync(codexBin)) {
    return {
      result: { code: -1, stdout: '', stderr: `[spawn error] codex not found at ${codexBin}`, timedOut: false, idleTimedOut: false, ms: 0 },
      worktree: null, branch: null,
      verdict: { verdict: 'DEAD', reason: 'codex CLI not found', reset_hint: null },
      diffInfo: { diff: '', files: [] },
      rawTail: '', process_started: false,
    };
  }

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

  // Build stdin prompt.
  const prompt = [
    task,
    ...(options.reviewMode && options.reviewContract ? ['', options.reviewContract] : []),
    '',
    `Work only inside this workspace: ${worktree}`,
    ...(options.reviewMode ? [] : [`When finished, include RESULT_OK::${sessionId} in your final response.`]),
  ].join('\n');

  // Sandbox: workspace-write for delegate, read-only for prompt-review fallback.
  const sandbox = options.reviewMode ? 'read-only' : 'workspace-write';
  const targetDir = options.reviewMode ? cwd : worktree;

  // PATH: prepend codexDir so the binary is always found by child processes.
  let env = buildCodexEnv(codexDir, tier.codex_home || null);

  if (tier.account_pool === 'teamcodex') {
    if (!tier.teamcodex || tier.teamcodex.enabled === false) {
      return {
        result: { code: -1, stdout: '', stderr: '[config error] TeamCodex pool is disabled or not configured', timedOut: false, idleTimedOut: false, ms: 0 },
        worktree, branch,
        verdict: { verdict: 'FAILED', reason: 'TeamCodex pool is disabled or not configured', reset_hint: null },
        diffInfo: { diff: '', files: [] },
        rawTail: '', process_started: false,
      };
    }
  }

  let args;
  let reviewAdapter = null;
  let downgradeReason = null;
  let requestedCapabilities = null;
  let effectiveCapabilities = null;
  if (options.reviewMode) {
    const capability = await runProc(codexInvocation.bin, [...codexInvocation.prefix, 'review', '--help'], {
      cwd: targetDir, env, wallMs: 30_000, idleMs: 30_000,
    });
    const helpText = stripAnsi(`${capability.stdout}\n${capability.stderr}`);
    requestedCapabilities = {
      base: Boolean(options.baseSha),
      model: Boolean(tier.model),
      effort: Boolean(tier.effort),
      prompt: Boolean(options.reviewContract),
    };
    // `review --help` can advertise both --base and [PROMPT], but Codex rejects
    // that combination. Keep native review range-only; structured contracts use
    // the existing prompt adapter instead of silently dropping the contract.
    const nativeBaseAvailable = capability.code === 0 && supportsCodexReviewBase(helpText) && options.baseSha;
    if (nativeBaseAvailable && !options.reviewContract) {
      reviewAdapter = 'native';
      // `codex review` is inherently read-only and REJECTS -s/--color on the real
      // CLI (only --base/--commit/-c/-m/--title are valid); the fake CLI masked this.
      // Output ANSI is normalized downstream by parseReviewVerdict.
      args = ['review', '--base', options.baseSha];
      if (tier.model && (supportsCodexReviewFlag(helpText, '-m') || supportsCodexReviewFlag(helpText, '--model'))) {
        args.push(supportsCodexReviewFlag(helpText, '-m') ? '-m' : '--model', tier.model);
      }
      if (tier.effort && (supportsCodexReviewFlag(helpText, '-c') || supportsCodexReviewFlag(helpText, '--config'))) {
        args.push(supportsCodexReviewFlag(helpText, '-c') ? '-c' : '--config', `model_reasoning_effort="${tier.effort}"`);
      }
      effectiveCapabilities = {
        base: true,
        model: args.includes('-m') || args.includes('--model'),
        effort: args.includes('-c') || args.includes('--config'),
        prompt: false,
      };
    } else {
      reviewAdapter = 'prompt';
      downgradeReason = capability.code !== 0
        ? 'codex review --help failed'
        : (!options.baseSha
          ? 'base_sha is unavailable'
          : (nativeBaseAvailable
            ? 'custom review contract requires prompt adapter'
            : 'codex review --base is unavailable'));
      args = ['exec', '-C', targetDir, '-s', sandbox, '--color', 'never', '--skip-git-repo-check'];
      if (tier.model) args.push('-m', tier.model);
      if (tier.effort) args.push('-c', `model_reasoning_effort="${tier.effort}"`);
      args.push('-c', 'project_doc_max_bytes=0', '-');
      effectiveCapabilities = { base: false, model: Boolean(tier.model), effort: Boolean(tier.effort), prompt: true };
    }
  } else {
    args = ['exec', '-C', targetDir, '-s', sandbox, '--color', 'never', '--skip-git-repo-check', '-m', tier.model || 'gpt-5.5'];
    if (tier.effort) args.push('-c', `model_reasoning_effort="${tier.effort}"`);
    args.push('-c', 'project_doc_max_bytes=0', '-');
  }

  async function applyTeamCodex(currentArgs, currentEnv) {
    if (tier.account_pool === 'teamcodex') {
      const helper = await import('./teamcodex-helper.mjs');
      const proxyResult = await helper.getTeamCodexProxyArgs(tier.teamcodex, currentArgs, { accountName: tier.account_id });
      return { args: proxyResult.args, env: { ...currentEnv, ...(proxyResult.env || {}) } };
    }
    return { args: currentArgs, env: currentEnv };
  }

  let activeArgs = args;
  let activeEnv = env;
  if (tier.account_pool === 'teamcodex') {
    try {
      const tc = await applyTeamCodex(args, activeEnv);
      activeArgs = tc.args;
      activeEnv = tc.env;
    } catch (e) {
      return {
        result: { code: -1, stdout: '', stderr: `[teamcodex error] ${e.message}`, timedOut: false, idleTimedOut: false, ms: 0 },
        worktree, branch,
        verdict: { verdict: 'FAILED', reason: `TeamCodex proxy configuration failed: ${e.message}`, reset_hint: null },
        diffInfo: { diff: '', files: [] },
        rawTail: '', process_started: false,
      };
    }
  }

  log(`dispatch ${tier.id} (${tier.vendor}) via codex ${options.reviewMode ? `review (${reviewAdapter})` : 'exec'} -C ${targetDir} -s ${sandbox}${tier.model ? ` -m ${tier.model}` : ''}${tier.effort ? ` -c model_reasoning_effort="${tier.effort}"` : ''}`);

  let res = await runProc(codexInvocation.bin, [...codexInvocation.prefix, ...activeArgs], {
    cwd: targetDir,
    watchDir: targetDir,
    env: activeEnv,
    wallMs: options.wallMs ?? 1_800_000,
    idleMs: options.idleMs ?? 240_000,
    stdin: reviewAdapter === 'native' ? undefined : prompt,
    stdinDelayMs: reviewAdapter === 'prompt' ? 100 : 0,
  });

  let attemptEvidence = null;
  const initialVerdict = classifyCodexDirect(res, { diff: '', files: [] }, options);
  const isAbnormalExit = res.timedOut || res.idleTimedOut
    || initialVerdict.verdict === 'DEAD'
    || initialVerdict.verdict === 'QUOTA_EXHAUSTED'
    || initialVerdict.verdict === 'RATE_LIMITED'
    || initialVerdict.verdict === 'TRANSIENT';

  if (options.reviewMode && reviewAdapter === 'native' && res.code === 2 && !isAbnormalExit) {
    const nativeExitCode = res.code;
    downgradeReason = `NATIVE_REVIEW_EXIT_${nativeExitCode}`;
    attemptEvidence = [{
      adapter: 'native',
      exit_code: nativeExitCode,
      timed_out: false,
      idle_timed_out: false,
      reason_code: 'NATIVE_REVIEW_NONZERO',
    }];

    log(`native review failed (exit ${nativeExitCode}), retrying via codex exec prompt adapter`);

    reviewAdapter = 'prompt';
    effectiveCapabilities = { base: false, model: Boolean(tier.model), effort: Boolean(tier.effort), prompt: true };

    let promptArgs = ['exec', '-C', targetDir, '-s', sandbox, '--color', 'never', '--skip-git-repo-check'];
    if (tier.model) promptArgs.push('-m', tier.model);
    if (tier.effort) promptArgs.push('-c', `model_reasoning_effort="${tier.effort}"`);
    promptArgs.push('-c', 'project_doc_max_bytes=0', '-');

    let promptEnv = env;
    if (tier.account_pool === 'teamcodex') {
      try {
        const tc = await applyTeamCodex(promptArgs, promptEnv);
        promptArgs = tc.args;
        promptEnv = tc.env;
      } catch {
        res = {
          code: -1, stdout: '', stderr: '[teamcodex error] proxy retry unavailable',
          timedOut: false, idleTimedOut: false, ms: 0,
        };
        attemptEvidence.push({
          adapter: 'prompt', exit_code: -1, timed_out: false, idle_timed_out: false,
          reason_code: 'TEAMCODEX_PROXY_RETRY_FAILED',
        });
        promptArgs = null;
      }
    }

    if (promptArgs) {
      res = await runProc(codexInvocation.bin, [...codexInvocation.prefix, ...promptArgs], {
        cwd: targetDir,
        watchDir: targetDir,
        env: promptEnv,
        wallMs: options.wallMs ?? 1_800_000,
        idleMs: options.idleMs ?? 240_000,
        stdin: prompt,
        stdinDelayMs: 100,
      });

      attemptEvidence.push({
        adapter: 'prompt',
        exit_code: res.code,
        timed_out: Boolean(res.timedOut),
        idle_timed_out: Boolean(res.idleTimedOut),
        reason_code: res.code === 0 ? 'OK' : 'PROMPT_REVIEW_NONZERO',
      });
    }
  }

  let diffInfo = { diff: '', files: [] };
  if (!options.reviewMode) {
    try { diffInfo = await computeDiff(worktree); } catch (err) { log(`diff failed: ${err.message}`); }
  }

  const verdict = classifyCodexDirect(res, diffInfo, options);
  const clean = stripAnsi(`${res.stdout}\n${res.stderr}`);

  return {
    result: res,
    worktree,
    branch,
    verdict,
    diffInfo,
    review_adapter: reviewAdapter,
    downgrade_reason: downgradeReason,
    attempt_evidence: attemptEvidence,
    rawTail: clean.split('\n').slice(-8).join('\n'),
    process_started: res.process_started === true,
    requested_capabilities: requestedCapabilities,
    effective_capabilities: effectiveCapabilities,
  };
}
