#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffSha256, writeDetReceipt } from '../bridge/tools/aa-detcheck.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const fakeDir = join(here, 'fake-codex');
const temp = mkdtempSync(join(tmpdir(), 'aa-review-e2e-'));
const repo = join(temp, 'candidate');
const config = join(temp, 'aa.config.jsonc');
const fakeLog = join(temp, 'fake.log');
const fakeTimingLog = join(temp, 'fake-timing.log');

function git(args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function gitAt(path, args) {
  return execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim();
}

function check(name, fn) {
  fn();
  process.stdout.write(`PASS ${name}\n`);
}

try {
  execFileSync('git', ['init', repo]);
  git(['config', 'user.name', 'AA E2E']);
  git(['config', 'user.email', 'aa-e2e@example.invalid']);
  writeFileSync(join(repo, 'sample.txt'), 'base\n');
  git(['add', 'sample.txt']);
  git(['commit', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'sample.txt'), `candidate\n${'x'.repeat(1024 * 1024)}\n`);
  git(['commit', '-am', 'candidate']);
  const candidate = git(['rev-parse', 'HEAD']);
  const teamcodexModule = join(temp, 'teamcodex-test.mjs');
  const teamcodexHome = join(temp, 'teamcodex-home');
  mkdirSync(teamcodexHome);
  writeFileSync(teamcodexModule, `let calls = 0; export function buildCodexProxyArgs(_port, args) { if (++calls > 1) throw new Error('retry proxy failure'); return args; }\n`);

  writeFileSync(config, JSON.stringify({
    version: 2, entry: 'pm',
    timeouts: { hard_ms: 500, idle_ms: 500 },
    teamcodex: { enabled: true, module_path: teamcodexModule, base_url: 'http://127.0.0.1:32123' },
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'codex' }] },
      qa: { role: 'worker', review_only: true, chain: [{ vendor: 'antigravity', family: 'gemini' }] },
      qa_codex: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', family: 'codex', model: 'fake-model' }] },
      qa_codex_2: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', family: 'codex', model: 'fake-model-2' }] },
      qa_codex_3: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', family: 'codex', model: 'fake-model-3' }] },
      qa_claude: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', family: 'claude', model: 'fake-model-4' }] },
      qa_bound: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', family: 'gemini', model: 'Gemini mock tier0' }, { vendor: 'codex', family: 'codex', model: 'fake-bound-tier1' }] },
      qa_same: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', family: 'codex', model: 'fake-same-family' }] },
      qa_chain: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', family: 'codex', model: 'fake-chain-tier0' }, { vendor: 'codex', family: 'claude', model: 'fake-chain-tier1' }] },
      qa_team: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', family: 'codex', model: 'fake-team', account_pool: 'teamcodex', account_id: 'teamcodex-pool', codex_home: teamcodexHome }] },
    },
  }));
  process.env.AA_CONFIG = config;
  process.env.AA_STATE = join(temp, 'state.json');
  process.env.AA_CODEX_DIR = fakeDir;
  process.env.PATH = `${fakeDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH || ''}`;
  process.env.FAKE_LOG = fakeLog;
  process.env.FAKE_TIMING_LOG = fakeTimingLog;
  const { handleToolCall } = await import('../aa-impl.mjs');
  const { recover } = await import('../bridge/tools/aa-recover.mjs');
  const { dispatchCodex, supportsCodexReviewBase } = await import('../adapters/codex.mjs');
  const review = () => handleToolCall('aa_review', {
    agent: 'qa_codex', cwd: repo, base_sha: base, candidate_sha: candidate, ts: '2026-08-24T00:00:00.000Z',
  });
  const chainReview = () => handleToolCall('aa_review', {
    agent: 'qa_chain', cwd: repo, base_sha: base, candidate_sha: candidate, ts: '2026-08-24T00:00:00.050Z',
  });
  const setTask = (taskId, task) => {
    const state = JSON.parse(readFileSync(process.env.AA_STATE, 'utf8'));
    state.tasks[taskId] = task;
    writeFileSync(process.env.AA_STATE, JSON.stringify(state, null, 2));
  };
  const setAvailableReviewers = (...available) => {
    let state = { agents: {}, tasks: {}, quota_events: [] };
    try { state = JSON.parse(readFileSync(process.env.AA_STATE, 'utf8')); } catch { /* initialize controller state */ }
    state.agents ||= {};
    const reviewers = ['qa', 'qa_codex', 'qa_codex_2', 'qa_codex_3', 'qa_claude', 'qa_bound', 'qa_same', 'qa_chain', 'qa_team'];
    // Dispatch persists per-tier availability keys. Reset them so this fixture
    // controls routing by the agent states it writes below.
    for (const key of Object.keys(state.agents)) {
      if (reviewers.some((agent) => key.startsWith(`${agent}::`))) delete state.agents[key];
    }
    for (const agent of reviewers) {
      state.agents[agent] = { ...(state.agents[agent] || {}), state: available.includes(agent) ? 'AVAILABLE' : 'COOLDOWN' };
    }
    writeFileSync(process.env.AA_STATE, JSON.stringify(state, null, 2));
  };
  const makeRecoveryPair = (name, file) => {
    const dest = join(temp, `${name}-dest`);
    const worktree = join(temp, `${name}-worktree`);
    execFileSync('git', ['init', dest]);
    gitAt(dest, ['config', 'user.name', 'AA E2E']);
    gitAt(dest, ['config', 'user.email', 'aa-e2e@example.invalid']);
    writeFileSync(join(dest, 'base.txt'), 'base\n');
    gitAt(dest, ['add', 'base.txt']);
    gitAt(dest, ['commit', '-m', 'base']);
    execFileSync('git', ['clone', dest, worktree]);
    gitAt(worktree, ['config', 'user.name', 'AA E2E']);
    gitAt(worktree, ['config', 'user.email', 'aa-e2e@example.invalid']);
    mkdirSync(dirname(join(worktree, file)), { recursive: true });
    writeFileSync(join(worktree, file), `${name}\n`);
    gitAt(worktree, ['add', file]);
    gitAt(worktree, ['commit', '-m', name]);
    return { dest, worktree, base: gitAt(dest, ['rev-parse', 'HEAD']), candidate: gitAt(worktree, ['rev-parse', 'HEAD']) };
  };
  const writePassDetReceipt = (pair) => {
    const ds = diffSha256(pair.worktree, pair.base, pair.candidate);
    writeDetReceipt(pair.dest, ds, { base: pair.base, candidate: pair.candidate, checks: [], verdict: 'PASS' });
  };

  const boundRouting = makeRecoveryPair('bound-routing', 'grader/x.mjs');
  setAvailableReviewers('qa_bound');
  setTask('bound-routing', {
    status: 'SUCCESS', cwd: boundRouting.dest, worktree: boundRouting.worktree,
    base_sha: boundRouting.base, candidate_sha: boundRouting.candidate,
    vendor_used: 'antigravity', author_vendor: 'antigravity', author_backend: 'antigravity',
    author_family: 'antigravity', author_model: 'Gemini 3.6 Flash',
  });
  let routingResult = await handleToolCall('aa_review', { task_id: 'bound-routing', ts: '2026-08-24T00:00:00.500Z' });
  check('bound generic Gemini author dispatches cross-family tier with matching risk effort route and receipt', () => {
    assert.equal(routingResult.review_agent, 'qa_bound');
    assert.equal(routingResult.review_tier, 1);
    assert.equal(routingResult.reviewer_identity.family, 'codex');
    assert.equal(routingResult.effort_used, 'high');
    assert.equal(routingResult.review_route.selected_vendor, 'codex');
    assert.equal(routingResult.review_route.selected_family, 'codex');
    assert.equal(routingResult.review_route.selected_model, 'fake-bound-tier1');
    assert.equal(routingResult.review_route.selected_effort, 'high');
    const argv = JSON.parse(readFileSync(fakeLog, 'utf8').trim().split(/\r?\n/).at(-1));
    assert.ok(argv.includes('fake-bound-tier1'));
    assert.ok(argv.includes('model_reasoning_effort="high"'));
    const receipt = JSON.parse(readFileSync(join(boundRouting.dest, '.git', 'aa-reviews', `${routingResult.diff_sha256}.json`), 'utf8'));
    assert.equal(receipt.review_route.selected_tier, 1);
    assert.equal(receipt.review_route.selected_model, routingResult.model_used);
    assert.equal(receipt.review_route.selected_effort, routingResult.effort_used);
  });
  const sameFamily = makeRecoveryPair('same-family', 'grader/x.mjs');
  setAvailableReviewers('qa_same');
  process.env.FAKE_STRUCTURED_PASS = '1';
  routingResult = await handleToolCall('aa_review', {
    cwd: sameFamily.dest, worktree: sameFamily.worktree, base_sha: sameFamily.base, candidate_sha: sameFamily.candidate,
    author_vendor: 'codex', author_model: 'gpt-5.6', ts: '2026-08-24T00:00:00.750Z',
  });
  check('high-risk same-family fallback preserves a structured PASS as WARNING', () => {
    assert.equal(routingResult.execution_status, 'OK');
    assert.equal(routingResult.diversity_ok, false);
    assert.equal(routingResult.review_verdict, 'WARNING');
    assert.equal(routingResult.review_warning_reason, 'REDUCED_REVIEW_INDEPENDENCE');
  });
  delete process.env.FAKE_STRUCTURED_PASS;
  setAvailableReviewers('qa', 'qa_codex', 'qa_codex_2', 'qa_codex_3', 'qa_claude', 'qa_bound', 'qa_same');

  check('capability token matcher', () => {
    assert.equal(supportsCodexReviewBase('--base'), true);
    assert.equal(supportsCodexReviewBase('  --base, --commit'), true);
    assert.equal(supportsCodexReviewBase('--baseurl'), false);
  });
  let result = await review();
  check('custom review contract selects the prompt adapter', () => {
    assert.equal(result.review_adapter, 'prompt');
    assert.equal(result.downgrade_reason, 'custom review contract requires prompt adapter');
  });
  const promptArgs = JSON.parse(readFileSync(fakeLog, 'utf8').trim().split(/\r?\n/).at(-1));
  check('custom review argv omits --base and uses stdin', () => {
    assert.equal(promptArgs[0], 'exec');
    assert.equal(promptArgs.includes('--base'), false);
    assert.equal(promptArgs.includes('-'), true);
  });

  process.env.FAKE_ADVERTISE_PROMPT = '1';
  const nativeWithoutContract = await dispatchCodex(
    { id: 'native-without-contract', vendor: 'codex', model: 'fake-model' },
    'Review this range.', repo, 'native-without-contract', async () => ({ diff: '', files: [] }),
    { inPlace: true, reviewMode: true, baseSha: base, candidateSha: candidate },
  );
  check('native base ignores independently advertised positional prompt', () => {
    assert.equal(nativeWithoutContract.review_adapter, 'native');
    assert.equal(nativeWithoutContract.effective_capabilities.prompt, false);
    const argv = JSON.parse(readFileSync(fakeLog, 'utf8').trim().split(/\r?\n/).at(-1));
    assert.deepEqual(argv.slice(0, 3), ['review', '--base', base]);
    assert.equal(argv.some((arg) => arg.includes('Return structured findings')), false);
  });

  result = await review();
  check('custom contract explicitly downgrades when base and prompt are both advertised', () => {
    assert.equal(result.review_adapter, 'prompt');
    assert.equal(result.downgrade_reason, 'custom review contract requires prompt adapter');
    assert.equal(result.effective_capabilities.prompt, true);
    const argv = JSON.parse(readFileSync(fakeLog, 'utf8').trim().split(/\r?\n/).at(-1));
    assert.equal(argv[0], 'exec');
    assert.equal(argv.includes('--base'), false);
  });
  delete process.env.FAKE_ADVERTISE_PROMPT;

  process.env.FAKE_NO_BASE = '1';
  result = await review();
  check('missing capability downgrades to prompt', () => {
    assert.equal(result.review_adapter, 'prompt');
    assert.equal(result.downgrade_reason, 'codex review --base is unavailable');
  });

  process.env.FAKE_QUICK_EXIT = '1';
  result = await review();
  check('prompt EPIPE is structured failure', () => assert.equal(result.execution_status, 'FAILED'));
  delete process.env.FAKE_QUICK_EXIT;
  delete process.env.FAKE_NO_BASE;

  process.env.FAKE_FAIL_NATIVE_BASE = '1';
  const retryResult = await dispatchCodex(
    { id: 'native-retry-fallback', vendor: 'codex', model: 'fake-model' },
    'Review this range.', repo, 'native-retry-fallback', async () => ({ diff: '', files: [] }),
    { inPlace: true, reviewMode: true, baseSha: base, candidateSha: candidate },
  );
  check('help advertises base->native command exit2->prompt retry success', () => {
    assert.equal(retryResult.review_adapter, 'prompt');
    assert.equal(retryResult.downgrade_reason, 'NATIVE_REVIEW_EXIT_2');
    assert.equal(retryResult.effective_capabilities.prompt, true);
    assert.equal(retryResult.result.code, 0);
    assert.ok(Array.isArray(retryResult.attempt_evidence));
    assert.equal(retryResult.attempt_evidence.length, 2);
    assert.equal(retryResult.attempt_evidence[0].adapter, 'native');
    assert.equal(retryResult.attempt_evidence[0].exit_code, 2);
    assert.equal(retryResult.attempt_evidence[1].adapter, 'prompt');
    assert.equal(retryResult.attempt_evidence[1].exit_code, 0);
    assert.equal(Object.hasOwn(retryResult.attempt_evidence[0], 'args'), false);
    assert.equal(Object.hasOwn(retryResult.attempt_evidence[0], 'stderr_tail'), false);
    const logLines = readFileSync(fakeLog, 'utf8').trim().split(/\r?\n/);
    const lastTwo = logLines.slice(-2).map(l => JSON.parse(l));
    assert.equal(lastTwo[0][0], 'review');
    assert.ok(lastTwo[0].includes('--base'));
    assert.equal(lastTwo[1][0], 'exec');
    assert.ok(lastTwo[1].includes('-'));
    const combinedArgv = logLines.filter(line => {
      const arr = JSON.parse(line);
      return arr[0] === 'review' && arr.includes('--base') && arr.some(a => String(a).includes('Return structured findings'));
    });
    assert.equal(combinedArgv.length, 0);
  });
  delete process.env.FAKE_FAIL_NATIVE_BASE;

  const loggedReviewArgs = () => readFileSync(fakeLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  writeFileSync(fakeLog, '');
  process.env.FAKE_TIMEOUT_NATIVE_MODEL = 'fake-chain-tier0';
  process.env.FAKE_TIMEOUT_DELAY_MS = '800';
  const nativeTimeoutResult = await dispatchCodex(
    { id: 'native-timeout', vendor: 'codex', model: 'fake-chain-tier0' },
    'Review this range.', repo, 'native-timeout', async () => ({ diff: '', files: [] }),
    { inPlace: true, reviewMode: true, baseSha: base, candidateSha: candidate, wallMs: 500, idleMs: 500 },
  );
  check('native timeout skips the internal prompt retry for external tier failover', () => {
    assert.equal(nativeTimeoutResult.review_adapter, 'native');
    assert.equal(nativeTimeoutResult.result.timedOut, true);
    assert.equal(nativeTimeoutResult.attempt_evidence, null);
    const calls = loggedReviewArgs();
    assert.ok(calls.some(argv => argv[0] === 'review' && argv.includes('fake-chain-tier0')));
    assert.equal(calls.some(argv => argv[0] === 'exec' && argv.includes('fake-chain-tier0')), false);
  });
  delete process.env.FAKE_TIMEOUT_NATIVE_MODEL;
  delete process.env.FAKE_TIMEOUT_DELAY_MS;

  writeFileSync(fakeLog, '');
  process.env.FAKE_FAIL_NATIVE_EXIT1 = '1';
  const nativeExit1Result = await dispatchCodex(
    { id: 'native-exit1', vendor: 'codex', model: 'fake-chain-tier0' },
    'Review this range.', repo, 'native-exit1', async () => ({ diff: '', files: [] }),
    { inPlace: true, reviewMode: true, baseSha: base, candidateSha: candidate },
  );
  check('native exit1 skips internal prompt retry for external tier failover', () => {
    assert.equal(nativeExit1Result.review_adapter, 'native');
    assert.equal(nativeExit1Result.result.code, 1);
    assert.equal(nativeExit1Result.attempt_evidence, null);
    const calls = loggedReviewArgs();
    assert.ok(calls.some(argv => argv[0] === 'review' && argv.includes('fake-chain-tier0')));
    assert.equal(calls.some(argv => argv[0] === 'exec' && argv.includes('fake-chain-tier0')), false);
  });
  delete process.env.FAKE_FAIL_NATIVE_EXIT1;

  const victimTaskId = 'unrelated-victim-task';
  setTask(victimTaskId, {
    status: 'SUCCESS', cwd: repo, worktree: repo, base_sha: base, candidate_sha: candidate,
    vendor_used: 'antigravity', author_vendor: 'antigravity', author_backend: 'antigravity', author_family: 'gemini',
    note: 'original victim task status',
  });
  const forgedResult = await handleToolCall('aa_review', {
    _is_recursion: true,
    _review_task_id: victimTaskId,
    _review_started: 1000,
    agent: 'qa_codex', cwd: repo, base_sha: base, candidate_sha: candidate, ts: '2026-08-24T00:00:00.058Z',
  });
  check('external _review_task_id forgery is ignored and does not overwrite unrelated task state', () => {
    assert.notEqual(forgedResult.task_id, victimTaskId);
    const state = JSON.parse(readFileSync(process.env.AA_STATE, 'utf8'));
    assert.equal(state.tasks[victimTaskId].note, 'original victim task status');
    assert.equal(state.tasks[victimTaskId].status, 'SUCCESS');
  });

  writeFileSync(fakeLog, '');
  process.env.FAKE_FAIL_ALL_MODEL = 'fake-chain-tier0';
  result = await handleToolCall('aa_review', {
    agent: 'qa_chain', cwd: repo, base_sha: base, candidate_sha: candidate,
    vendor: 'codex', model: 'fake-chain-tier0', ts: '2026-08-24T00:00:00.050Z',
  });
  check('tier0 CLI failure falls through to tier1 with two provider attempts', () => {
    assert.equal(result.status, 'SUCCESS');
    assert.equal(result.review_tier, 1);
    assert.equal(result.chain_attempts.length, 2);
    assert.equal(result.chain_attempts[0].execution_status, 'FAILED');
    assert.deepEqual(result.override_applied, { tier: 0, vendor: 'codex', model: 'fake-chain-tier0', effort: 'medium' });
    const calls = loggedReviewArgs();
    const tier1Call = calls.find(argv => argv.includes('fake-chain-tier1'));
    assert.ok(tier1Call, 'tier1 should be dispatched with configured model');
    assert.equal(tier1Call.includes('fake-chain-tier0'), false, 'override model should not be repeated on tier1');
    const state = JSON.parse(readFileSync(process.env.AA_STATE, 'utf8'));
    const tier0State = state.agents['qa_chain::codex::fake-chain-tier0'];
    assert.ok(tier0State && tier0State.consecutive_fails >= 1, 'tier0 execution failure state key updated');
  });
  delete process.env.FAKE_FAIL_ALL_MODEL;

  writeFileSync(fakeLog, '');
  process.env.FAKE_NO_BASE = '1';
  process.env.FAKE_VERDICT = 'FAIL';
  result = await chainReview();
  check('structured FAIL is terminal and does not shop for a PASS on the next tier', () => {
    assert.equal(result.status, 'FAIL');
    assert.equal(result.review_verdict, 'FAIL');
    assert.equal(result.chain_attempts.length, 1);
    assert.equal(loggedReviewArgs().some(argv => argv.includes('fake-chain-tier1')), false);
  });
  delete process.env.FAKE_NO_BASE;
  delete process.env.FAKE_VERDICT;

  process.env.FAKE_FAIL_ALL_MODEL = 'fake-chain-tier0,fake-chain-tier1';
  result = await chainReview();
  check('all review tiers failing returns INDETERMINATE for PM escalation', () => {
    assert.equal(result.status, 'FAIL');
    assert.equal(result.review_verdict, 'INDETERMINATE');
    assert.equal(result.chain_attempts.length, 2);
  });
  delete process.env.FAKE_FAIL_ALL_MODEL;

  writeFileSync(fakeLog, '');
  process.env.FAKE_MUTATE = '1';
  result = await chainReview();
  check('READ_ONLY_VIOLATION is terminal and does not invoke a later tier', () => {
    assert.equal(result.execution_status, 'READ_ONLY_VIOLATION');
    assert.equal(result.review_verdict, 'INDETERMINATE');
    assert.equal(result.chain_attempts.length, 1);
    assert.equal(loggedReviewArgs().some(argv => argv.includes('fake-chain-tier1')), false);
  });
  delete process.env.FAKE_MUTATE;

  writeFileSync(fakeLog, '');
  process.env.FAKE_NO_BASE = '1';
  process.env.FAKE_PLAIN_PASS_MODEL = 'fake-chain-tier0';
  result = await chainReview();
  check('missing JSON on tier0 falls through to structured tier1 success', () => {
    assert.equal(result.status, 'SUCCESS');
    assert.equal(result.review_tier, 1);
    assert.equal(result.review_verdict, 'PASS');
    assert.equal(result.chain_attempts.length, 2);
    const state = JSON.parse(readFileSync(process.env.AA_STATE, 'utf8'));
    const tier0State = state.agents['qa_chain::codex::fake-chain-tier0'];
    assert.ok(tier0State && tier0State.state === 'AVAILABLE', 'missing JSON tier0 maintains provider state AVAILABLE');
  });
  delete process.env.FAKE_NO_BASE;
  delete process.env.FAKE_PLAIN_PASS_MODEL;

  writeFileSync(fakeLog, '');
  process.env.FAKE_FAIL_ALL_MODEL = 'fake-team';
  const teamRetryResult = await dispatchCodex(
    {
      id: 'team-retry', vendor: 'codex', model: 'fake-team', account_pool: 'teamcodex',
      codex_home: teamcodexHome,
      teamcodex: { enabled: true, module_path: teamcodexModule, base_url: 'http://127.0.0.1:32123' },
    },
    'Review this range.', repo, 'team-retry', async () => ({ diff: '', files: [] }),
    { inPlace: true, reviewMode: true, baseSha: base, candidateSha: candidate },
  );
  check('TeamCodex proxy retry failure never executes unproxied prompt arguments', () => {
    assert.equal(teamRetryResult.result.code, -1);
    assert.deepEqual(teamRetryResult.attempt_evidence.map(item => item.reason_code), ['NATIVE_REVIEW_NONZERO', 'TEAMCODEX_PROXY_RETRY_FAILED']);
    assert.equal(loggedReviewArgs().filter(argv => argv[0] === 'exec').length, 0);
  });
  delete process.env.FAKE_FAIL_ALL_MODEL;

  process.env.FAKE_PLAIN_PASS = '1';
  const plainPassResult = await handleToolCall('aa_review', {
    agent: 'qa_codex', cwd: repo, base_sha: base, candidate_sha: candidate, ts: '2026-08-24T00:00:00.100Z',
  });
  check('prompt contract+plain PASS/no JSON->INDETERMINATE이며 PASS receipt 없음', () => {
    assert.equal(plainPassResult.execution_status, 'OK');
    assert.equal(plainPassResult.review_verdict, 'INDETERMINATE');
    assert.equal(plainPassResult.status, 'FAIL');
    const receiptPath = join(repo, '.git', 'aa-reviews', `${plainPassResult.diff_sha256}.json`);
    if (existsSync(receiptPath)) {
      const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
      assert.notEqual(receipt.review_verdict, 'PASS');
    }
  });
  delete process.env.FAKE_PLAIN_PASS;

  setTask('bound-review', {
    status: 'SUCCESS', cwd: repo, worktree: repo, base_sha: base, candidate_sha: candidate,
    vendor_used: 'antigravity', author_vendor: 'antigravity', author_backend: 'antigravity', author_family: 'gemini',
  });
  result = await handleToolCall('aa_review', {
    task_id: 'bound-review', base_sha: candidate, candidate_sha: base, ts: '2026-08-24T00:00:01.000Z',
  });
  check('task binding overrides manual range and selects codex', () => {
    assert.equal(result.base_sha, base);
    assert.equal(result.candidate_sha, candidate);
    assert.equal(result.review_agent, 'qa_codex');
    assert.equal(result.diversity_ok, true);
  });
  check('content-addressed schema3 receipt is atomically written to destination git dir', () => {
    const receipt = JSON.parse(readFileSync(join(repo, '.git', 'aa-reviews', `${result.diff_sha256}.json`), 'utf8'));
    assert.equal(receipt.task_id, 'bound-review');
    assert.equal(receipt.review_verdict, 'PASS');
    assert.equal(receipt.reviewer_backend, 'codex');
    assert.equal(receipt.schema, 3);
    assert.ok(Object.hasOwn(receipt, 'reviewer_model'));
    assert.ok(Object.hasOwn(receipt, 'rubric_sha256'));
    assert.ok(Object.hasOwn(receipt, 'deterministic_checks_receipt_sha256'));
    assert.ok(Object.hasOwn(receipt, 'deterministic_receipt_sha256'));
  });
  writeFileSync(join(repo, 'head-mismatch.txt'), 'changed\n');
  git(['add', 'head-mismatch.txt']);
  git(['commit', '-m', 'head mismatch']);
  result = await handleToolCall('aa_review', { task_id: 'bound-review', ts: '2026-08-24T00:00:02.000Z' });
  check('task binding HEAD mismatch is indeterminate', () => {
    assert.equal(result.execution_status, 'TASK_BINDING_HEAD_MISMATCH');
    assert.equal(result.review_verdict, 'INDETERMINATE');
  });

  process.env.FAKE_MUTATE = '1';
  const sourceBefore = readFileSync(join(repo, 'sample.txt'), 'utf8');
  result = await review();
  check('reviewer mutation is isolated and indeterminate', () => {
    assert.equal(readFileSync(join(repo, 'sample.txt'), 'utf8'), sourceBefore);
    assert.equal(result.execution_status, 'READ_ONLY_VIOLATION');
    assert.equal(result.review_verdict, 'INDETERMINATE');
    assert.equal(git(['status', '--porcelain']), '');
  });
  delete process.env.FAKE_MUTATE;

  result = await handleToolCall('aa_review', {
    cwd: repo, base_sha: base, candidate_sha: candidate, mode: 'deep', agents: ['qa_codex', 'qa_codex_2'],
  });
  check('deep review refuses an insufficient separate reviewer pool', () => {
    assert.equal(result.review_verdict, 'INDETERMINATE');
    assert.match(result.reason, /INSUFFICIENT_POOL/);
  });

  result = await handleToolCall('aa_review', {
    cwd: repo, base_sha: base, candidate_sha: candidate, mode: 'deep',
    agents: ['qa_codex', 'qa_codex_2', 'qa_codex_3'],
  });
  check('deep review refuses a single family reviewer pool', () => {
    assert.equal(result.review_verdict, 'INDETERMINATE');
    assert.match(result.reason, /INSUFFICIENT_POOL/);
  });

  process.env.FAKE_STRUCTURED = '1';
  process.env.FAKE_REVIEW_DELAY_MS = '150';
  writeFileSync(fakeTimingLog, '');
  result = await handleToolCall('aa_review', {
    cwd: repo, base_sha: base, candidate_sha: candidate, mode: 'deep',
    agents: ['qa_codex', 'qa_codex_2', 'qa_claude'], lenses: ['correctness', 'security'],
  });
  check('deep discovery runs in parallel and separate verifier confirms findings', () => {
    assert.equal(result.execution_status, 'OK');
    assert.equal(result.review_verdict, 'FAIL');
    assert.equal(result.passes.length, 3);
    const starts = readFileSync(fakeTimingLog, 'utf8').trim().split(/\r?\n/).map(Number);
    assert.equal(starts.length, 3);
    assert.ok(Math.abs(starts[0] - starts[1]) < 500, `expected overlapping discovery starts: ${starts}`);
  });

  result = await handleToolCall('aa_review', {
    cwd: repo, base_sha: base, candidate_sha: candidate, mode: 'deep',
    agents: ['qa_codex', 'qa_codex_2', 'qa_claude'], lenses: ['correctness', 'security'],
    author_vendor: 'codex',
  });
  check('author present forces same-family verifier to fail-close', () => {
    assert.equal(result.review_verdict, 'INDETERMINATE');
    assert.equal(result.execution_status, 'INDETERMINATE');
    assert.equal(result.diversity_ok, false);
  });

  result = await handleToolCall('aa_review', {
    cwd: repo, base_sha: base, candidate_sha: candidate, min_severity: 'INVALID_SEV',
  });
  check('fast review rejects invalid min_severity before execution', () => {
    assert.equal(result.status, 'FAIL');
    assert.equal(result.execution_status, 'INDETERMINATE');
    assert.equal(result.review_verdict, 'INDETERMINATE');
    assert.equal(result.mode, 'fast');
    assert.match(result.reason, /min_severity/);
  });

  const receiptDir = join(repo, '.git', 'aa-reviews');
  rmSync(receiptDir, { recursive: true, force: true });
  writeFileSync(receiptDir, 'blocking file');

  result = await handleToolCall('aa_review', {
    agent: 'qa_codex', cwd: repo, base_sha: base, candidate_sha: candidate,
  });
  check('fast receipt write failure returns INDETERMINATE/FAIL', () => {
    assert.equal(result.status, 'FAIL');
    assert.equal(result.execution_status, 'INDETERMINATE');
    assert.equal(result.review_verdict, 'INDETERMINATE');
    assert.ok(result.receipt_error);
  });

  result = await handleToolCall('aa_review', {
    cwd: repo, base_sha: base, candidate_sha: candidate, mode: 'deep',
    agents: ['qa_codex', 'qa_codex_2', 'qa_claude'], lenses: ['correctness', 'security'],
  });
  check('deep receipt write failure returns INDETERMINATE/FAIL', () => {
    assert.equal(result.status, 'FAIL');
    assert.equal(result.execution_status, 'INDETERMINATE');
    assert.equal(result.review_verdict, 'INDETERMINATE');
    assert.ok(result.receipt_error);
  });

  rmSync(receiptDir, { force: true });

  delete process.env.FAKE_STRUCTURED;
  delete process.env.FAKE_REVIEW_DELAY_MS;

  const high = makeRecoveryPair('high', 'grader/x.mjs');
  result = recover({ worktree: high.worktree, dest: high.dest, apply: true });
  check('high-risk apply is blocked without receipt', () => {
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'DETERMINISTIC_RECEIPT_MISSING');
  });
  writePassDetReceipt(high);
  setTask('high-review', {
    status: 'SUCCESS', cwd: high.dest, worktree: high.worktree, base_sha: high.base, candidate_sha: high.candidate,
    vendor_used: 'antigravity', author_vendor: 'antigravity', author_backend: 'antigravity', author_family: 'gemini',
  });
  process.env.FAKE_VERDICT = 'FAIL';
  await handleToolCall('aa_review', { task_id: 'high-review', ts: '2026-08-24T00:00:03.000Z' });
  result = recover({ worktree: high.worktree, dest: high.dest, apply: true });
  check('FAIL receipt blocks high-risk apply', () => assert.equal(result.ok, false));
  delete process.env.FAKE_VERDICT;
  writeFileSync(join(high.worktree, 'grader', 'stale.mjs'), 'stale\n');
  gitAt(high.worktree, ['add', 'grader/stale.mjs']);
  gitAt(high.worktree, ['commit', '-m', 'stale']);
  result = recover({ worktree: high.worktree, dest: high.dest, apply: true });
  check('changed diff makes receipt stale and blocks apply', () => assert.equal(result.ok, false));
  setTask('high-review', {
    status: 'SUCCESS', cwd: high.dest, worktree: high.worktree, base_sha: high.base,
    candidate_sha: gitAt(high.worktree, ['rev-parse', 'HEAD']), vendor_used: 'antigravity',
    author_vendor: 'antigravity', author_backend: 'antigravity', author_family: 'gemini',
  });
  high.candidate = gitAt(high.worktree, ['rev-parse', 'HEAD']);
  writePassDetReceipt(high);
  await handleToolCall('aa_review', { task_id: 'high-review', ts: '2026-08-24T00:00:04.000Z' });
  const highDiff = diffSha256(high.worktree, high.base, high.candidate);
  const highReceiptPath = join(high.dest, '.git', 'aa-reviews', `${highDiff}.json`);
  const tampered = JSON.parse(readFileSync(highReceiptPath, 'utf8'));
  tampered.deterministic_receipt_sha256 = '0'.repeat(64);
  writeFileSync(highReceiptPath, JSON.stringify(tampered));
  result = recover({ worktree: high.worktree, dest: high.dest, apply: true });
  check('schema3 receipt hash tampering blocks recovery', () => {
    assert.equal(result.ok, false); assert.equal(result.reason, 'REVIEW_RECEIPT_SCHEMA3_REJECTED');
  });
  await handleToolCall('aa_review', { task_id: 'high-review', ts: '2026-08-24T00:00:05.000Z' });
  result = recover({ worktree: high.worktree, dest: high.dest, apply: true });
  check('matching PASS receipt permits high-risk apply', () => assert.equal(result.ok, true));

  const low = makeRecoveryPair('low', 'docs/only.md');
  writePassDetReceipt(low);
  result = recover({ worktree: low.worktree, dest: low.dest, apply: true });
  check('low-risk docs apply with deterministic receipt and no model receipt', () => assert.equal(result.ok, true));
  const lowWithoutDet = makeRecoveryPair('low-without-det', 'docs/only.md');
  result = recover({ worktree: lowWithoutDet.worktree, dest: lowWithoutDet.dest, apply: true });
  check('deterministic receipt missing blocks LOW risk apply', () => {
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'DETERMINISTIC_RECEIPT_MISSING');
  });
  const detFail = makeRecoveryPair('det-fail', 'grader/x.mjs');
  const detFailSha = diffSha256(detFail.worktree, detFail.base, detFail.candidate);
  writeDetReceipt(detFail.dest, detFailSha, {
    base: detFail.base,
    candidate: detFail.candidate,
    checks: [],
    verdict: 'FAIL',
  });
  result = recover({ worktree: detFail.worktree, dest: detFail.dest, apply: true });
  check('deterministic FAIL blocks apply', () => {
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'DETERMINISTIC_RECEIPT_FAILED');
  });
  const bypass = makeRecoveryPair('bypass', 'grader/x.mjs');
  process.env.AA_REVIEW_GATE_OFF = '1';
  result = recover({ worktree: bypass.worktree, dest: bypass.dest, apply: true });
  check('AA_REVIEW_GATE_OFF bypasses receipt block', () => assert.equal(result.ok, true));
  delete process.env.AA_REVIEW_GATE_OFF;
  process.stdout.write('RESULT_OK::aa-review-e2e\n');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
