#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'aa-background-selftest-'));
const repo = join(root, 'repo');
const bin = join(root, 'bin');
const configPath = join(root, 'config.json');
const statePath = join(root, 'state.json');
let assertions = 0;

function check(name, fn) {
  fn();
  assertions += 1;
  process.stdout.write(`PASS ${name}\n`);
}

function git(args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(label, predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await wait(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

try {
  execFileSync('git', ['init', repo], { stdio: 'ignore' });
  git(['config', 'user.name', 'AA Selftest']);
  git(['config', 'user.email', 'aa-selftest@example.invalid']);
  writeFileSync(join(repo, 'base.txt'), 'base\n', 'utf8');
  git(['add', 'base.txt']);
  git(['commit', '-m', 'base']);

  mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node
let prompt = '';
process.stdin.on('data', chunk => { prompt += chunk; });
process.stdin.on('end', () => setTimeout(
  () => process.stdout.write('RESULT_OK::background-selftest\\n'),
  prompt.includes('quick interruption race') ? 1_000 : 12_000,
));
`, 'utf8');
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    entry: 'pm',
    timeouts: { idle_ms: 30_000, hard_ms: 30_000 },
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'codex' }], delegates_to: ['coder'] },
      coder: { role: 'worker', chain: [{ vendor: 'codex', model: 'fake-background-model', effort: 'low' }] },
    },
  }), 'utf8');

  process.env.AA_CONFIG = configPath;
  process.env.AA_STATE = statePath;
  process.env.AA_CODEX_DIR = bin;
  const { handleToolCall } = await import(`../aa-impl.mjs?background-selftest=${Date.now()}`);

  const dispatchStarted = Date.now();
  const dispatched = await handleToolCall('aa_dispatch', {
    agent: 'coder', task: 'Wait silently, then report success.', cwd: repo,
  });
  check('dispatch returns within two seconds', () => assert.ok(Date.now() - dispatchStarted < 2_000));
  const taskId = dispatched.task_id;
  check('dispatch returns a background task ID', () => assert.equal(typeof taskId, 'string'));

  const firstRunning = await waitFor('detached child to enter running state', async () => {
    const status = await handleToolCall('aa_status', { task_ids: [taskId] });
    return status[0]?.status === 'RUNNING' && status[0].active_vendor === 'codex' ? status[0] : null;
  });
  check('child outlives dispatch call', () => {
    assert.ok(firstRunning.pid);
    process.kill(firstRunning.pid, 0);
  });
  check('running status exposes lifecycle metadata', () => {
    assert.ok(['QUEUED', 'RUNNING_AGENT', 'RUNNING_PROVIDER'].includes(firstRunning.phase));
    assert.equal(typeof firstRunning.heartbeat_ts, 'string');
    assert.equal(firstRunning.active_vendor, 'codex');
    assert.equal(firstRunning.active_model, 'fake-background-model');
    assert.equal(firstRunning.active_effort, 'low');
    assert.equal(typeof firstRunning.created_ts, 'string');
  });

  const immediate = await handleToolCall('aa_collect', { task_ids: [taskId], timeout_ms: 0 });
  check('zero-time collect returns RUNNING without waiting for provider completion', () => {
    assert.equal(immediate.done.length, 0);
    assert.equal(immediate.running.length, 1);
    assert.equal(immediate.running[0].status, 'RUNNING');
  });

  const initialHeartbeat = immediate.running[0].heartbeat_ts;
  const afterHeartbeat = await waitFor('heartbeat advancement during silent provider execution', async () => {
    const status = await handleToolCall('aa_status', { task_ids: [taskId] });
    const current = status[0];
    return current?.status === 'RUNNING' && current.heartbeat_ts !== initialHeartbeat ? current : null;
  }, 14_000);
  check('heartbeat advances while fake provider is silent', () => {
    assert.equal(afterHeartbeat.phase, 'RUNNING_PROVIDER');
    assert.ok(afterHeartbeat.heartbeat_age_ms >= 0);
  });

  const shortPoll = await handleToolCall('aa_collect', { task_ids: [taskId], timeout_ms: 250 });
  check('short collect poll still returns RUNNING', () => assert.equal(shortPoll.running.length, 1));
  await assert.rejects(
    () => handleToolCall('aa_collect', { task_ids: [taskId], timeout_ms: 120001 }),
    /no greater than 120000/,
  );
  check('collect rejects a timeout above 120000ms', () => {});

  const collected = await waitFor('completed result persistence', async () => {
    const result = await handleToolCall('aa_collect', { task_ids: [taskId], timeout_ms: 0 });
    return result.done[0]?.result ? result : null;
  }, 5_000);
  check('collect retrieves completed result', () => {
    assert.equal(collected.running.length, 0);
    assert.equal(collected.done.length, 1);
    assert.equal(collected.done[0].status, 'SUCCESS');
    assert.equal(collected.done[0].result.status, 'SUCCESS');
  });

  let killed;
  let killTaskId;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const killDispatched = await handleToolCall('aa_dispatch', {
      agent: 'coder', task: 'Wait silently until killed.', cwd: repo,
    });
    killTaskId = killDispatched.task_id;
    await waitFor(`kill child ${attempt + 1} to enter running state`, async () => {
      const status = await handleToolCall('aa_status', { task_ids: [killTaskId] });
      return status[0]?.status === 'RUNNING' && status[0].pid ? status[0] : null;
    });
    killed = await handleToolCall('aa_kill', { task_id: killTaskId });
  }
  check('kill confirms the process exit before persisting terminal state', () => {
    assert.equal(killed.status, 'KILLED');
  });
  const killedStatus = await handleToolCall('aa_status', { task_ids: [killTaskId] });
  check('status keeps a killed background task terminal instead of rewriting it FAILED', () => {
    assert.equal(killedStatus[0].status, 'KILLED');
    assert.equal(killedStatus[0].phase, 'KILLED');
  });

  const interruptedDispatched = await handleToolCall('aa_dispatch', {
    agent: 'coder', task: 'quick interruption race', cwd: repo,
  });
  const interruptedTaskId = interruptedDispatched.task_id;
  await waitFor('third child to enter running state', async () => {
    const status = await handleToolCall('aa_status', { task_ids: [interruptedTaskId] });
    return status[0]?.status === 'RUNNING' ? status[0] : null;
  });
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  state.tasks[interruptedTaskId] = {
    ...state.tasks[interruptedTaskId],
    status: 'INTERRUPTED', phase: 'INTERRUPTED', ended_ts: new Date().toISOString(), updated_ts: new Date().toISOString(),
  };
  writeFileSync(statePath, JSON.stringify(state), 'utf8');
  await wait(1_200);
  const interruptedStatus = await handleToolCall('aa_status', { task_ids: [interruptedTaskId] });
  check('provider finalization keeps an interrupted task terminal', () => {
    assert.equal(interruptedStatus[0].status, 'INTERRUPTED');
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

process.stdout.write(`TOTAL assertions: ${assertions}\n`);
