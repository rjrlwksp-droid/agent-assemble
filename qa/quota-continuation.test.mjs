import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyAgy, RATE_LIMITED_RE } from '../adapters/agy.mjs';
import { classifyCodexDirect } from '../adapters/codex.mjs';
import { classifyClaude } from '../adapters/claude.mjs';

const implementationUrl = new URL('../aa-impl.mjs', import.meta.url);

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function createRepo(root, name) {
  const repo = join(root, name);
  mkdirSync(repo);
  git(repo, ['init']);
  git(repo, ['config', 'user.name', 'Quota Continuation Test']);
  git(repo, ['config', 'user.email', 'quota-continuation@test.local']);
  writeFileSync(join(repo, 'parent.txt'), 'parent baseline\n', 'utf8');
  git(repo, ['add', 'parent.txt']);
  git(repo, ['commit', '-m', 'initial']);
  return repo;
}

function createTeamCodexModule(root) {
  const modulePath = join(root, 'teamcodex-upstream.mjs');
  writeFileSync(modulePath, `
export function buildCodexProxyArgs(port, userArgs, options = {}) {
  const headers = JSON.stringify({ "X-TeamCodex-Account": options.accountName });
  return [
    "-c", "model_providers.teamcodex_proxy={\\"base_url\\":\\"http://127.0.0.1:" + port + "/codex\\"}",
    "-c", "model_provider=\\"teamcodex_proxy\\"",
    "-c", "model_providers.teamcodex_proxy.http_headers=" + headers,
    ...userArgs,
  ];
}
`, 'utf8');
  return modulePath;
}

function createFakeCodex(root) {
  const binDir = join(root, 'fake-codex');
  mkdirSync(binDir);
  const binPath = join(binDir, 'codex');
  writeFileSync(binPath, `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;

const args = process.argv.slice(2);
const cwdIndex = args.indexOf('-C');
const modelIndex = args.indexOf('-m');
const target = args[cwdIndex + 1];
const model = args[modelIndex + 1];
const account = (args.join('\\n').match(/X-TeamCodex-Account[^\\n]*(codex-[23])/) || [])[1];
appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ account, model, target, prompt }) + '\\n');

if (prompt.includes('MODE_TIMEOUT_RETRY_9173') && account === 'codex-2') {
  setTimeout(() => {}, 750);
} else if (prompt.includes('MODE_TIMEOUT_RETRY_9173')) {
  writeFileSync(join(target, 'timeout-successor.txt'), 'successor after timeout\\n');
  process.stdout.write('RESULT_OK::timeout-successor\\n');
} else if (account === 'codex-2') {
  if (existsSync(join(target, 'A.txt'))) throw new Error('source account was rerun');
  writeFileSync(join(target, 'A.txt'), 'source account work\\n');
  process.stderr.write("You've hit your usage limit; resets in 30m\\n");
  process.exitCode = 29;
} else {
  if (!existsSync(join(target, 'A.txt'))) throw new Error('successor did not receive A.txt');
  if (!prompt.includes('[AA QUOTA CONTINUATION]') || !prompt.includes('CHECKPOINT.md') || !prompt.includes('git status/diff')) {
    throw new Error('continuation prompt omitted checkpoint/change inspection');
  }
  if (prompt.includes('MODE_ALL_EXHAUSTED_9173')) {
    process.stderr.write("You've hit your usage limit; resets in 30m\\n");
    process.exitCode = 29;
  } else {
    writeFileSync(join(target, 'B.txt'), 'successor account work\\n');
    process.stdout.write('RESULT_OK::quota-successor\\n');
  }
}
`, 'utf8');
  chmodSync(binPath, 0o755);
  return binDir;
}

function configFor(modulePath, statePath, attemptMs = 10_000) {
  return {
    version: 2,
    entry: 'pm',
    teamcodex: {
      enabled: true,
      module_path: modulePath,
      base_url: 'http://127.0.0.1:3457',
    },
    timeouts: { attempt_ms: attemptMs, idle_ms: attemptMs },
    agents: {
      pm: { role: 'orchestrator', delegates_to: ['coder-cx-2'], chain: [{ vendor: 'claude' }] },
      'coder-cx-2': {
        role: 'worker',
        chain: [
          { vendor: 'codex', account_pool: 'teamcodex', account_id: 'codex-2', model: 'gpt-5.6-sol', effort: 'xhigh' },
          { vendor: 'codex', account_pool: 'teamcodex', account_id: 'codex-3', model: 'gpt-5.6-luna', effort: 'xhigh' },
        ],
      },
    },
    __statePath: statePath,
  };
}

async function importWithConfig(root, modulePath, statePath, attemptMs = 10_000, optInTimeout = false) {
  const config = configFor(modulePath, statePath, attemptMs);
  if (optInTimeout) {
    config.policy = { max_timeout_failovers: 1 };
    config.agents['coder-cx-2'].chain[1].model = 'gpt-5.6-sol';
  }
  delete config.__statePath;
  const configPath = join(root, `aa-${Date.now()}-${Math.random()}.jsonc`);
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  writeFileSync(statePath, JSON.stringify({ agents: {}, tasks: {}, quota_events: [] }, null, 2), 'utf8');
  process.env.AA_CONFIG = configPath;
  process.env.AA_STATE = statePath;
  return import(`${implementationUrl.href}?quota-continuation=${Date.now()}-${Math.random()}`);
}

function readLog(logPath) {
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function cleanupWorktree(repo, result) {
  if (result?.worktree) {
    try { git(repo, ['worktree', 'remove', result.worktree, '--force']); } catch {}
  }
  if (result?.branch) {
    try { git(repo, ['branch', '-D', result.branch]); } catch {}
  }
}

test('explicit TeamCodex quota continues in-place, preserves partial work, and keeps timeout retryable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-quota-continuation-'));
  const priorEnv = Object.fromEntries(['AA_CODEX_DIR', 'AA_CONFIG', 'AA_STATE', 'FAKE_CODEX_LOG'].map(key => [key, process.env[key]]));
  const modulePath = createTeamCodexModule(root);
  process.env.AA_CODEX_DIR = createFakeCodex(root);
  const results = [];

  try {
    const successRepo = createRepo(root, 'success-repo');
    const successLog = join(root, 'success.jsonl');
    process.env.FAKE_CODEX_LOG = successLog;
    const successState = join(root, 'success-state.json');
    const successImpl = await importWithConfig(root, modulePath, successState);
    const parentHead = git(successRepo, ['rev-parse', 'HEAD']);
    assert.equal(existsSync(join(successRepo, 'A.txt')), false, 'precondition: A missing from parent');

    const success = await successImpl.delegateTask({
      agent: 'coder-cx-2',
      cwd: successRepo,
      task: 'MODE_SUCCESS_9173: create A then B without touching parent',
    });
    results.push([successRepo, success]);
    const calls = readLog(successLog);

    assert.equal(success.status, 'SUCCESS');
    assert.equal(success.verdict, 'OK');
    assert.equal(calls.filter(call => call.account === 'codex-2').length, 1, 'source account runs exactly once');
    assert.deepEqual(calls.map(call => [call.account, call.model]), [
      ['codex-2', 'gpt-5.6-sol'],
      ['codex-3', 'gpt-5.6-luna'],
    ]);
    assert.equal(calls[0].target, calls[1].target, 'successor reuses the source worktree path');
    assert.equal(success.worktree, calls[0].target);
    assert.equal(existsSync(join(success.worktree, 'A.txt')), true, 'postcondition: A preserved');
    assert.equal(existsSync(join(success.worktree, 'B.txt')), true, 'postcondition: B added');
    assert.deepEqual([...success.files_changed].sort(), ['A.txt', 'B.txt']);
    assert.match(success.file_diff, /A\.txt/);
    assert.match(success.file_diff, /B\.txt/);
    assert.equal(success.chain_attempts[0].continuation_role, 'source');
    assert.equal(success.chain_attempts[0].continuation_owner_from, 'codex-2');
    assert.equal(success.chain_attempts[0].continuation_owner_to, 'codex-3');
    assert.equal(success.chain_attempts[0].source_process_terminated, true);
    assert.equal(success.chain_attempts[1].continuation_role, 'successor');
    assert.equal(success.chain_attempts[1].continuation_same_worktree, true);
    assert.equal(git(successRepo, ['rev-parse', 'HEAD']), parentHead, 'parent HEAD remains untouched');
    assert.equal(git(successRepo, ['status', '--porcelain']), '', 'parent worktree remains clean');
    assert.equal(existsSync(join(successRepo, 'A.txt')), false);
    assert.equal(existsSync(join(successRepo, 'B.txt')), false);
    const successLedger = JSON.parse(readFileSync(successState, 'utf8'));
    const exhaustedSource = successLedger.agents['coder-cx-2::teamcodex::codex-2'];
    assert.equal(exhaustedSource.state, 'COOLDOWN');
    assert.equal(exhaustedSource.last_verdict, 'QUOTA_EXHAUSTED');
    assert.equal(Date.parse(exhaustedSource.cooldown_until) > Date.now(), true, 'quota cooldown has a bounded absolute expiry');
    assert.equal(successLedger.quota_events.length, 1);

    const exhaustedRepo = createRepo(root, 'exhausted-repo');
    const exhaustedLog = join(root, 'exhausted.jsonl');
    process.env.FAKE_CODEX_LOG = exhaustedLog;
    const exhausted = await (await importWithConfig(root, modulePath, join(root, 'exhausted-state.json'))).delegateTask({
      agent: 'coder-cx-2', cwd: exhaustedRepo, task: 'MODE_ALL_EXHAUSTED_9173: preserve partial work',
    });
    results.push([exhaustedRepo, exhausted]);
    assert.equal(exhausted.status, 'WAITING_FOR_SUCCESSOR');
    assert.equal(typeof exhausted.next_retry_at, 'string');
    assert.equal(exhausted.verdict, 'QUOTA_EXHAUSTED');
    assert.notEqual(exhausted.status, 'SUCCESS');
    assert.equal(existsSync(join(exhausted.worktree, 'A.txt')), true);
    assert.equal(existsSync(join(exhausted.worktree, 'B.txt')), false);
    assert.deepEqual(exhausted.chain_attempts.map(attempt => attempt.verdict), ['QUOTA_EXHAUSTED', 'QUOTA_EXHAUSTED']);

    const timeoutRepo = createRepo(root, 'timeout-repo');
    const timeoutLog = join(root, 'timeout.jsonl');
    process.env.FAKE_CODEX_LOG = timeoutLog;
    const timeoutStatePath = join(root, 'timeout-state.json');
    const timeout = await (await importWithConfig(root, modulePath, timeoutStatePath, 250)).delegateTask({
      agent: 'coder-cx-2', cwd: timeoutRepo, task: 'MODE_TIMEOUT_RETRY_9173: timeout is not quota',
    });
    results.push([timeoutRepo, timeout]);
    assert.equal(timeout.status, 'TIMEOUT');
    assert.equal(readLog(timeoutLog).length, 1);
    assert.equal(timeout.chain_attempts.length, 1);
    assert.equal(timeout.chain_attempts[0].failover_blocked_reason, 'TIMEOUT_NO_LUNA_BURN');
    assert.equal(timeout.chain_attempts[0].verdict, 'TIMEOUT');
    assert.equal(timeout.chain_attempts[0].continuation_role, undefined);
    const timeoutState = JSON.parse(readFileSync(timeoutStatePath, 'utf8'));
    const timeoutAccount = timeoutState.agents['coder-cx-2::teamcodex::codex-2'];
    assert.equal(timeoutAccount.state, 'AVAILABLE');
    assert.equal(timeoutAccount.last_verdict, 'TIMEOUT');
    assert.equal(timeoutAccount.cooldown_until, null);
    assert.equal(timeoutState.quota_events.length, 0, 'TIMEOUT is not recorded as quota exhaustion');

    const optInRepo = createRepo(root, 'timeout-opt-in-repo');
    process.env.FAKE_CODEX_LOG = join(root, 'timeout-opt-in.jsonl');
    const optIn = await (await importWithConfig(root, modulePath, join(root, 'timeout-opt-in-state.json'), 250, true)).delegateTask({
      agent: 'coder-cx-2', cwd: optInRepo, task: 'MODE_TIMEOUT_RETRY_9173: ordinary successor',
    });
    results.push([optInRepo, optIn]);
    const timeoutCalls = readLog(process.env.FAKE_CODEX_LOG);
    assert.equal(optIn.status, 'SUCCESS');
    assert.equal(optIn.chain_attempts[0].verdict, 'TIMEOUT');
    assert.equal(timeoutCalls[1].account, 'codex-3');
    assert.notEqual(timeoutCalls[0].target, timeoutCalls[1].target, 'opt-in TIMEOUT uses a fresh worktree');

    assert.equal(successImpl.shouldSkipKnownState({ state: 'COOLDOWN', reset_eta: null }), false, 'legacy null reset is retryable');
    assert.equal(successImpl.shouldSkipKnownState({ state: 'COOLDOWN', cooldown_until: '2026-09-07T00:01:00.000Z' }, new Date('2026-09-07T00:00:00.000Z')), true);
    assert.equal(successImpl.shouldSkipKnownState({ state: 'COOLDOWN', cooldown_until: '2026-09-06T23:59:00.000Z' }, new Date('2026-09-07T00:00:00.000Z')), false);
    assert.equal(successImpl.appServerCompletionStatus({ completed: true, status: 'failed' }), 'FAILED');
    assert.equal(successImpl.appServerCompletionStatus({ completed: true, status: 'cancelled' }), 'CANCELLED');
    assert.equal(successImpl.appServerCompletionStatus({ completed: true, status: 'completed' }), 'SUCCESS');
  } finally {
    for (const [repo, result] of results.reverse()) cleanupWorktree(repo, result);
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('bare 429 classifies RATE_LIMITED and is failover-eligible; explicit quota text still wins QUOTA_EXHAUSTED', async () => {
  const bare429 = { code: 1, stdout: '', stderr: '429 Too Many Requests', timedOut: false, idleTimedOut: false };
  assert.equal(classifyCodexDirect(bare429, { files: [] }).verdict, 'RATE_LIMITED');
  assert.equal(classifyAgy(bare429, { files: [] }).verdict, 'RATE_LIMITED');
  assert.equal(RATE_LIMITED_RE.test('too many requests'), true);
  const { shouldFailover } = await import(`${implementationUrl.href}?p0rl=${Date.now()}-${Math.random()}`);
  assert.equal(shouldFailover('RATE_LIMITED'), true);
  const explicitQuota = { code: 1, stdout: '', stderr: "HTTP 429\nYou've hit your usage limit; resets in 30m", timedOut: false, idleTimedOut: false };
  assert.equal(classifyCodexDirect(explicitQuota, { files: [] }).verdict, 'QUOTA_EXHAUSTED');
  assert.equal(classifyAgy(explicitQuota, { files: [] }).verdict, 'QUOTA_EXHAUSTED');
});

test('phrase "rate limit exceeded" / "rate_limit_exceeded" alone classifies RATE_LIMITED, not QUOTA_EXHAUSTED', () => {
  const phrased = { code: 1, stdout: '', stderr: '429 rate limit exceeded', timedOut: false, idleTimedOut: false };
  const snake = { code: 1, stdout: '', stderr: 'rate_limit_exceeded', timedOut: false, idleTimedOut: false };
  for (const res of [phrased, snake]) {
    assert.equal(classifyCodexDirect(res, { files: [] }).verdict, 'RATE_LIMITED');
    assert.equal(classifyAgy(res, { files: [] }).verdict, 'RATE_LIMITED');
    assert.equal(classifyClaude(res, { files: [] }).verdict, 'RATE_LIMITED');
  }
});

test('an all-skipped known-state chain reports executed:false and never fabricates a model_used', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-quota-p0-skip-'));
  const priorEnv = Object.fromEntries(['AA_CONFIG', 'AA_STATE'].map(k => [k, process.env[k]]));
  try {
    const repo = createRepo(root, 'skip-repo');
    const config = {
      version: 2,
      entry: 'pm',
      agents: {
        pm: { role: 'orchestrator', delegates_to: ['coder-cx-skip'], chain: [{ vendor: 'claude' }] },
        'coder-cx-skip': {
          role: 'worker',
          chain: [
            { vendor: 'codex', account_id: 'codex-skip-a', codex_home: 'C:/CodexAccounts/skip-a', model: 'gpt-5.6-terra' },
            { vendor: 'codex', account_id: 'codex-skip-b', codex_home: 'C:/CodexAccounts/skip-b', model: 'gpt-5.6-luna' },
          ],
        },
      },
    };
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const state = {
      agents: {
        'coder-cx-skip::codex-skip-a': { agent: 'coder-cx-skip', account_id: 'codex-skip-a', vendor: 'codex', model: 'gpt-5.6-terra', state: 'COOLDOWN', cooldown_until: future, consecutive_fails: 1 },
        'coder-cx-skip::codex-skip-b': { agent: 'coder-cx-skip', account_id: 'codex-skip-b', vendor: 'codex', model: 'gpt-5.6-luna', state: 'DEAD', dead_until: future, consecutive_fails: 1 },
      },
      tasks: {},
      quota_events: [],
    };
    const configPath = join(root, 'aa.jsonc');
    const statePath = join(root, 'state.json');
    writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
    process.env.AA_CONFIG = configPath;
    process.env.AA_STATE = statePath;
    const impl = await import(`${implementationUrl.href}?p0skip=${Date.now()}-${Math.random()}`);
    const result = await impl.delegateTask({ agent: 'coder-cx-skip', cwd: repo, task: 'must never launch a process' });
    assert.equal(result.executed, false);
    assert.equal(result.executed_model, null);
    assert.equal(result.executed_account, null);
    assert.equal(result.model_used, null);
    assert.equal(result.skipped_all, true);
    assert.equal(result.final_attempt_status, 'SKIPPED_KNOWN_STATE');
    assert.equal(result.chain_attempts.length, 2);
    assert.equal(result.chain_attempts.every(a => a.skipped === true), true);
  } finally {
    for (const [k, v] of Object.entries(priorEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  }
});

test('a DEAD tier past its TTL runs once (bounded revalidation) and recovers to AVAILABLE on success', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-quota-p0-dead-'));
  const priorEnv = Object.fromEntries(['AA_CONFIG', 'AA_STATE', 'AA_CODEX_DIR'].map(k => [k, process.env[k]]));
  let repo, result;
  try {
    repo = createRepo(root, 'dead-repo');
    const binDir = join(root, 'fake-codex');
    mkdirSync(binDir);
    const binPath = join(binDir, 'codex');
    writeFileSync(binPath, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
let p = '';
process.stdin.setEncoding('utf8');
for await (const c of process.stdin) p += c;
const a = process.argv.slice(2);
const t = a[a.indexOf('-C') + 1];
writeFileSync(join(t, 'revalidated.txt'), 'ok');
process.stdout.write('RESULT_OK::p0-revalidate');
`, 'utf8');
    chmodSync(binPath, 0o755);
    process.env.AA_CODEX_DIR = binDir;
    const config = {
      version: 2,
      entry: 'pm',
      agents: {
        pm: { role: 'orchestrator', delegates_to: ['coder-cx-dead'], chain: [{ vendor: 'claude' }] },
        'coder-cx-dead': { role: 'worker', chain: [{ vendor: 'codex', account_id: 'codex-dead', codex_home: 'C:/CodexAccounts/dead', model: 'gpt-5.6-terra' }] },
      },
    };
    const past = new Date(Date.now() - 60_000).toISOString();
    const state = {
      agents: {
        'coder-cx-dead::codex-dead': { agent: 'coder-cx-dead', account_id: 'codex-dead', vendor: 'codex', model: 'gpt-5.6-terra', state: 'DEAD', dead_until: past, consecutive_fails: 3 },
      },
      tasks: {},
      quota_events: [],
    };
    const configPath = join(root, 'aa.jsonc');
    const statePath = join(root, 'state.json');
    writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
    process.env.AA_CONFIG = configPath;
    process.env.AA_STATE = statePath;
    const impl = await import(`${implementationUrl.href}?p0dead=${Date.now()}-${Math.random()}`);
    result = await impl.delegateTask({ agent: 'coder-cx-dead', cwd: repo, task: 'revalidate expired DEAD tier' });
    assert.equal(result.status, 'SUCCESS');
    assert.equal(result.executed, true);
    assert.equal(result.executed_account, 'codex-dead');
    assert.equal(result.chain_attempts.length, 1);
    assert.equal(result.chain_attempts[0].skipped, undefined);
    const ledger = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(ledger.agents['coder-cx-dead::codex-dead'].state, 'AVAILABLE');
    assert.equal(ledger.agents['coder-cx-dead::codex-dead'].dead_until, null);
  } finally {
    cleanupWorktree(repo, result);
    for (const [k, v] of Object.entries(priorEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  }
});
