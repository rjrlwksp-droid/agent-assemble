// qa/quota-exec-metadata.test.mjs — P0 regression: executed/model_used must reflect
// whether a child process actually spawned, not merely "last attempt isn't a known skip".
// Reproduces: TeamCodex module exists but is missing the buildCodexProxyArgs export ->
// dispatchCodex fails BEFORE runProc is ever called, yet the old executedFinal logic
// (last attempt not skipped/SUNSET/ACCOUNT_LOCKED) reported executed:true with a fabricated
// model_used. See docs/2026-09-21-quota-p0-validation.md for before/after evidence.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const implementationUrl = new URL('../aa-impl.mjs', import.meta.url);

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function createRepo(root, name) {
  const repo = join(root, name);
  mkdirSync(repo);
  git(repo, ['init']);
  git(repo, ['config', 'user.name', 'Quota Exec Metadata Test']);
  git(repo, ['config', 'user.email', 'quota-exec-metadata@test.local']);
  writeFileSync(join(repo, 'parent.txt'), 'parent baseline\n', 'utf8');
  git(repo, ['add', 'parent.txt']);
  git(repo, ['commit', '-m', 'initial']);
  return repo;
}

// A real file that exists on disk but does NOT export buildCodexProxyArgs —
// reproduces the exact preflight failure mode from the bug report.
function createBrokenTeamCodexModule(root) {
  const modulePath = join(root, 'teamcodex-broken.mjs');
  writeFileSync(modulePath, `export function notTheRightExport() { return []; }\n`, 'utf8');
  return modulePath;
}

function createValidTeamCodexModule(root) {
  const modulePath = join(root, 'teamcodex-valid.mjs');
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

// codex-exm2 always hits quota; codex-exm3 would succeed but is expected to be
// SKIPPED via pre-seeded ledger state in the quota-then-skip scenario.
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
const account = (args.join('\\n').match(/X-TeamCodex-Account[^\\n]*(codex-exm[23])/) || [])[1];
appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ account, model, target, prompt }) + '\\n');

if (account === 'codex-exm2') {
  writeFileSync(join(target, 'A.txt'), 'source account work\\n');
  process.stderr.write("You've hit your usage limit; resets in 30m\\n");
  process.exitCode = 29;
} else {
  writeFileSync(join(target, 'B.txt'), 'successor account work\\n');
  process.stdout.write('RESULT_OK::quota-successor\\n');
}
`, 'utf8');
  chmodSync(binPath, 0o755);
  return binDir;
}

function configFor(modulePath, attemptMs = 10_000) {
  return {
    version: 2,
    entry: 'pm',
    teamcodex: { enabled: true, module_path: modulePath, base_url: 'http://127.0.0.1:3458' },
    timeouts: { attempt_ms: attemptMs, idle_ms: attemptMs },
    agents: {
      pm: { role: 'orchestrator', delegates_to: ['coder-cx-2'], chain: [{ vendor: 'claude' }] },
      'coder-cx-2': {
        role: 'worker',
        chain: [
          { vendor: 'codex', account_pool: 'teamcodex', account_id: 'codex-exm2', model: 'gpt-5.6-sol', effort: 'xhigh' },
          { vendor: 'codex', account_pool: 'teamcodex', account_id: 'codex-exm3', model: 'gpt-5.6-luna', effort: 'xhigh' },
        ],
      },
    },
  };
}

async function importWithConfig(root, config, state = { agents: {}, tasks: {}, quota_events: [] }) {
  const configPath = join(root, `aa-${Date.now()}-${Math.random()}.jsonc`);
  const statePath = join(root, `state-${Date.now()}-${Math.random()}.json`);
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  process.env.AA_CONFIG = configPath;
  process.env.AA_STATE = statePath;
  return { impl: await import(`${implementationUrl.href}?quota-exec-metadata=${Date.now()}-${Math.random()}`), statePath };
}

function readLog(logPath) {
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function cleanupWorktree(repo, result) {
  if (result?.worktree) { try { git(repo, ['worktree', 'remove', result.worktree, '--force']); } catch {} }
  if (result?.branch) { try { git(repo, ['branch', '-D', result.branch]); } catch {} }
}

test('preflight failure before spawn (missing buildCodexProxyArgs export) reports executed:false, model_used:null', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-quota-exec-preflight-'));
  const priorEnv = Object.fromEntries(['AA_CODEX_DIR', 'AA_CONFIG', 'AA_STATE', 'FAKE_CODEX_LOG'].map(k => [k, process.env[k]]));
  let repo, result;
  try {
    repo = createRepo(root, 'preflight-repo');
    process.env.AA_CODEX_DIR = createFakeCodex(root);
    process.env.FAKE_CODEX_LOG = join(root, 'preflight.jsonl');
    const brokenModule = createBrokenTeamCodexModule(root);
    const { impl } = await importWithConfig(root, configFor(brokenModule));
    result = await impl.delegateTask({ agent: 'coder-cx-2', cwd: repo, task: 'must never spawn codex' });

    assert.equal(existsSync(process.env.FAKE_CODEX_LOG), false, 'fake codex binary was never invoked');
    assert.equal(result.executed, false);
    assert.equal(result.executed_model, null);
    assert.equal(result.executed_account, null);
    assert.equal(result.model_used, null);
    assert.equal(result.vendor_used, null);
    assert.equal(result.effort_used, null);
    assert.equal(result.chain_attempts.length, 1, 'FAILED verdict is not in shouldFailover, so no failover to tier 2');
    assert.equal(result.chain_attempts[0].process_started, false);
    assert.match(result.chain_attempts[0].exit_reason, /does not export buildCodexProxyArgs/);
  } finally {
    cleanupWorktree(repo, result);
    for (const [k, v] of Object.entries(priorEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  }
});

test('real quota failure on tier 1 followed by known-state skip on tier 2 preserves tier-1 identity, worktree, and diff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-quota-exec-skip-after-real-'));
  const priorEnv = Object.fromEntries(['AA_CODEX_DIR', 'AA_CONFIG', 'AA_STATE', 'FAKE_CODEX_LOG'].map(k => [k, process.env[k]]));
  let repo, result;
  try {
    repo = createRepo(root, 'skip-after-real-repo');
    process.env.AA_CODEX_DIR = createFakeCodex(root);
    const log = join(root, 'skip-after-real.jsonl');
    process.env.FAKE_CODEX_LOG = log;
    const validModule = createValidTeamCodexModule(root);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const preseededState = {
      agents: {
        'coder-cx-2::teamcodex::codex-exm3': {
          agent: 'coder-cx-2', account_id: 'codex-exm3', vendor: 'codex', model: 'gpt-5.6-luna',
          state: 'COOLDOWN', cooldown_until: future, consecutive_fails: 1,
        },
      },
      tasks: {}, quota_events: [],
    };
    const { impl, statePath } = await importWithConfig(root, configFor(validModule), preseededState);
    result = await impl.delegateTask({ agent: 'coder-cx-2', cwd: repo, task: 'tier 1 executes and exhausts; tier 2 is a known skip' });

    const calls = readLog(log);
    assert.equal(calls.length, 1, 'only tier 1 (codex-exm2) actually spawned a process');
    assert.equal(calls[0].account, 'codex-exm2');

    assert.equal(result.status, 'WAITING_FOR_SUCCESSOR');
    assert.equal(result.verdict, 'QUOTA_EXHAUSTED');
    assert.equal(result.executed, true, 'tier 1 was an actual attempt, so executed must be true even though the chain ends on a skip');
    assert.equal(result.executed_model, 'gpt-5.6-sol');
    assert.equal(result.model_used, 'gpt-5.6-sol');
    assert.equal(result.executed_account, 'codex-exm2');
    assert.equal(result.vendor_used, 'codex');
    assert.equal(result.effort_used, 'medium', 'capTier policy caps codex effort; xhigh in config is capped before dispatch');
    assert.equal(result.final_attempt_status, 'SKIPPED_KNOWN_STATE', 'the terminal candidate is still a skip');
    assert.equal(result.chain_attempts[0].process_started, true);
    assert.equal(result.chain_attempts[1].process_started, false);
    assert.equal(result.chain_attempts[1].skipped, true);
    assert.equal(existsSync(join(result.worktree, 'A.txt')), true, 'tier 1 diff/worktree is not lost when tier 2 is a mere skip');
    assert.deepEqual(result.files_changed, ['A.txt']);

    const ledger = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(ledger.agents['coder-cx-2::teamcodex::codex-exm2'].last_verdict, 'QUOTA_EXHAUSTED');
  } finally {
    cleanupWorktree(repo, result);
    for (const [k, v] of Object.entries(priorEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  }
});

test('a fully skipped known-state chain reports executed:false and process_started:false on every attempt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-quota-exec-all-skip-'));
  const priorEnv = Object.fromEntries(['AA_CONFIG', 'AA_STATE'].map(k => [k, process.env[k]]));
  let repo, result;
  try {
    repo = createRepo(root, 'all-skip-repo');
    const config = {
      version: 2,
      entry: 'pm',
      agents: {
        pm: { role: 'orchestrator', delegates_to: ['coder-cx-allskip'], chain: [{ vendor: 'claude' }] },
        'coder-cx-allskip': {
          role: 'worker',
          chain: [
            { vendor: 'codex', account_id: 'codex-allskip-a', codex_home: 'C:/CodexAccounts/allskip-a', model: 'gpt-5.6-terra' },
            { vendor: 'codex', account_id: 'codex-allskip-b', codex_home: 'C:/CodexAccounts/allskip-b', model: 'gpt-5.6-luna' },
          ],
        },
      },
    };
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const state = {
      agents: {
        'coder-cx-allskip::codex-allskip-a': { agent: 'coder-cx-allskip', account_id: 'codex-allskip-a', vendor: 'codex', model: 'gpt-5.6-terra', state: 'COOLDOWN', cooldown_until: future, consecutive_fails: 1 },
        'coder-cx-allskip::codex-allskip-b': { agent: 'coder-cx-allskip', account_id: 'codex-allskip-b', vendor: 'codex', model: 'gpt-5.6-luna', state: 'DEAD', dead_until: future, consecutive_fails: 1 },
      },
      tasks: {}, quota_events: [],
    };
    const { impl } = await importWithConfig(root, config, state);
    result = await impl.delegateTask({ agent: 'coder-cx-allskip', cwd: repo, task: 'must never launch a process' });

    assert.equal(result.executed, false);
    assert.equal(result.executed_model, null);
    assert.equal(result.executed_account, null);
    assert.equal(result.model_used, null);
    assert.equal(result.vendor_used, null);
    assert.equal(result.effort_used, null);
    assert.equal(result.skipped_all, true);
    assert.equal(result.chain_attempts.length, 2);
    assert.equal(result.chain_attempts.every(a => a.process_started === false), true);
  } finally {
    cleanupWorktree(repo, result);
    for (const [k, v] of Object.entries(priorEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  }
});

test('a real success run reports executed:true, process_started:true, and the real model identity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-quota-exec-success-'));
  const priorEnv = Object.fromEntries(['AA_CODEX_DIR', 'AA_CONFIG', 'AA_STATE'].map(k => [k, process.env[k]]));
  let repo, result;
  try {
    repo = createRepo(root, 'success-repo');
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
writeFileSync(join(t, 'ok.txt'), 'ok');
process.stdout.write('RESULT_OK::p0-success');
`, 'utf8');
    chmodSync(binPath, 0o755);
    process.env.AA_CODEX_DIR = binDir;
    const config = {
      version: 2,
      entry: 'pm',
      agents: {
        pm: { role: 'orchestrator', delegates_to: ['coder-cx-real'], chain: [{ vendor: 'claude' }] },
        'coder-cx-real': { role: 'worker', chain: [{ vendor: 'codex', account_id: 'codex-real', codex_home: 'C:/CodexAccounts/real', model: 'gpt-5.6-terra' }] },
      },
    };
    const { impl } = await importWithConfig(root, config);
    result = await impl.delegateTask({ agent: 'coder-cx-real', cwd: repo, task: 'real success' });

    assert.equal(result.status, 'SUCCESS');
    assert.equal(result.executed, true);
    assert.equal(result.executed_model, 'gpt-5.6-terra');
    assert.equal(result.model_used, 'gpt-5.6-terra');
    assert.equal(result.executed_account, 'codex-real');
    assert.equal(result.vendor_used, 'codex');
    assert.equal(result.chain_attempts.length, 1);
    assert.equal(result.chain_attempts[0].process_started, true);
  } finally {
    cleanupWorktree(repo, result);
    for (const [k, v] of Object.entries(priorEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  }
});
