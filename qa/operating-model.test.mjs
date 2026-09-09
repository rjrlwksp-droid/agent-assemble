import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTRACT_FIELDS, validateContract, quotaState, selectPm, planWorkers, assessResult } from '../core/operating-model.mjs';
import { activate, checkpoint, resolveSession } from '../pm-relay/state.mjs';

const now = Date.now();
const sample = (remaining, status = 'healthy') => ({ source: 'test-provider', observed_at: new Date(now).toISOString(), status, remaining_5h: remaining, remaining_7d: remaining });
const contract = { ...Object.fromEntries(CONTRACT_FIELDS.map(key => [key, ['explicit requirement']])), confirmed: true, difficulty: 4 };
const agents = Object.fromEntries(['codex-1', 'codex-2', 'codex-3', 'codex-4'].map((account, i) => [`coder-cx-${i + 1}`, { role: 'worker', chain: [
  { vendor: 'codex', account_id: account, model: 'gpt-6-astra', effort: 'low', min_effort: 'low', max_effort: 'medium' },
  { vendor: 'codex', account_id: account, model: 'gpt-5.6-luna', effort: 'medium', min_effort: 'low', max_effort: 'max' },
] }]));
for (const id of ['coder-agy-cla', 'coder-gem', 'coder-cla']) agents[id] = { role: 'worker', chain: [{ vendor: id === 'coder-cla' ? 'claude' : 'antigravity', model: 'registered-model', effort: 'medium' }] };
const telemetry = { 'codex-1': sample(70), 'codex-2': sample(30), 'codex-3': sample(90), 'codex-4': sample(20) };

test('requirements need explicit confirmation and every contract dimension', () => {
  assert.equal(validateContract(contract).ok, true);
  for (const key of CONTRACT_FIELDS) assert.equal(validateContract({ ...contract, [key]: [] }).ok, false, key);
  assert.equal(validateContract({ ...contract, confirmed: false }).ok, false);
  assert.equal(validateContract({ ...contract, difficulty: 6 }).ok, false);
});
test('missing, stale, future, malformed quota never becomes exhausted or healthy', () => {
  for (const value of [null, {}, { ...sample(50), source: null }, { ...sample(50), remaining_7d: null },
    { ...sample(50), observed_at: new Date(now - 60_001).toISOString() },
    { ...sample(50), observed_at: new Date(now + 1).toISOString() }, { ...sample(50), remaining_5h: '50' }]) {
    assert.equal(quotaState(value, now).status, 'unavailable');
  }
  assert.equal(quotaState(sample(0), now).status, 'quota_exhausted');
  for (const status of ['account_locked', 'rate_limited', 'connection_failed']) assert.equal(quotaState(sample(null, status), now).status, status);
});
test('PM stays healthy and succeeds sequentially only after explicit exhaustion', () => {
  assert.equal(selectPm({ current: 'codex-1', telemetry, now }).account, 'codex-1');
  assert.equal(selectPm({ current: 'codex-3', telemetry, excluded: ['codex-3'], now }).account, null);
  assert.equal(selectPm({ current: 'codex-1', now }).status, 'unavailable');
  assert.equal(selectPm({ current: 'codex-1', telemetry: { ...telemetry, 'codex-3': sample(null, 'account_locked') }, now }).account, 'codex-1');
});
test('five candidates exclude whichever account is PM and resolve registered Claude alias', () => {
  for (const current of ['codex-1', 'codex-2', 'codex-3', 'codex-4']) {
    const plan = planWorkers({ agents, current, telemetry, contract, now });
    assert.equal(plan.workers.length, 6);
    assert.equal(plan.workers.some(worker => worker.account === current), false);
    assert.equal(plan.workers.filter(worker => worker.account).every(worker => worker.model === 'gpt-6-astra'), true);
    assert.ok(plan.workers.some(worker => worker.agent === 'coder-agy-cla'));
    assert.equal(plan.workers.find(worker => worker.agent === 'coder-gem').status, 'unavailable');
  }
});
test('only confirmed exhaustion selects Luna reserve with max effort preserved for Luna worker', () => {
  for (const status of ['quota_exhausted', 'rate_limited', 'account_locked', 'connection_failed']) {
    const plan = planWorkers({ agents, current: 'codex-3', telemetry: { ...telemetry, 'codex-1': sample(null, status) }, contract, now });
    const worker = plan.workers.find(worker => worker.account === 'codex-1');
    if (status === 'quota_exhausted') {
      assert.equal(worker.model, 'gpt-5.6-luna'); assert.equal(worker.effort, 'max');
      assert.equal(worker.requested_effort, 'max'); assert.equal(worker.max_supported, true);
      assert.equal(worker.model_max_support, 'unverified');
      assert.equal(worker.runtime_effort_ceiling, 'max');
      assert.equal(worker.limitation, null);
    } else assert.equal(worker.status, 'unavailable');
  }
  const plan = planWorkers({ agents: {}, current: 'codex-3', telemetry, contract, now });
  assert.equal(plan.workers.every(worker => worker.status === 'unavailable'), true);
});
test('QA rejects self-review, missing checks, mismatched diff, failures and partials', () => {
  const result = { status: 'SUCCESS', author: 'worker-a', diff_sha256: 'diff-a' };
  const qa = { reviewer: 'reviewer-b', backend: 'aa_review', verdict: 'PASS', diff_sha256: 'diff-a',
    checks: Object.fromEntries(['requirements', 'scope', 'tests', 'diff_check', 'actual_result'].map(key => [key, { passed: true, evidence: 'independent command output' }])) };
  assert.equal(assessResult(result, qa).accepted, false);
  assert.equal(assessResult(result, qa, { status: 'PASS', diff_sha256: 'diff-a' }).accepted, true);
  for (const bad of [undefined, { ...qa, reviewer: 'worker-a' }, { ...qa, checks: {} }, { ...qa, diff_sha256: 'diff-b' }]) assert.equal(assessResult(result, bad).accepted, false);
  for (const status of ['FAILED', 'PARTIAL', 'HELD']) assert.deepEqual(assessResult({ ...result, status, reason: 'preserved' }, qa), { status, reason: 'preserved', accepted: false });
});
test('checkpoint survives restart and preserves requirements, QA and partial results', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-operating-'));
  try {
    activate({ session_id: 'session', cwd: root, active_account: 'codex-3', operating_model: true }, root);
    checkpoint({ session_id: 'session', checkpoint: { requirements: contract, pm_state: 'implementation done; review pending', verification: { tests: 'pending' }, results: [{ status: 'PARTIAL', reason: 'quota exhausted' }], telemetry } }, root);
    const state = resolveSession(root, 'session');
    assert.equal(state.active_account, 'codex-3');
    assert.deepEqual(state.checkpoint.requirements, contract);
    assert.equal(state.checkpoint.results[0].aggregation.accepted, false);
    assert.equal(state.checkpoint.results[0].reason, 'quota exhausted');
    assert.equal(activate({ session_id: 'session', cwd: root }, root).active_account, 'codex-3');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('PM never skips unknown/rate-limited current account or wraps after account 4', () => {
  for (const status of ['rate_limited', 'connection_failed', 'account_locked']) {
    assert.equal(selectPm({ current: 'codex-1', telemetry: { ...telemetry, 'codex-1': sample(null, status) }, now }).account, null);
  }
  assert.equal(selectPm({ current: 'codex-1', telemetry: { ...telemetry, 'codex-1': sample(0) }, now }).account, 'codex-2');
  assert.equal(selectPm({ current: 'codex-4', telemetry: { ...telemetry, 'codex-4': sample(0) }, now }).account, null);
});
test('actual sparse registry never routes across accounts into PM or invents missing models', () => {
  const sparse = structuredClone(agents);
  sparse['coder-cx-1'].chain = [agents['coder-cx-1'].chain[0]];
  sparse['coder-cx-2'].chain = [agents['coder-cx-2'].chain[0], agents['coder-cx-3'].chain[1]];
  sparse['coder-cx-3'].chain = [agents['coder-cx-3'].chain[1]];
  const plan = planWorkers({ agents: sparse, current: 'codex-1', telemetry, contract, now });
  assert.equal(plan.workers.find(w => w.account === 'codex-3').status, 'unavailable');
  const depleted = planWorkers({ agents: sparse, current: 'codex-3', telemetry: { ...telemetry, 'codex-2': sample(0) }, contract, now });
  assert.equal(depleted.workers.find(w => w.account === 'codex-2').status, 'unavailable');
});
test('PM must not contend for an account a live worker task holds', () => {
  const locks = { 'codex-2': { taskId: 'task-9', pid: 1, alive: true } };
  const exhausted = { ...telemetry, 'codex-1': sample(0) };
  const selection = selectPm({ current: 'codex-1', telemetry: exhausted, locks, now });
  assert.equal(selection.account, null);
  assert.match(selection.reason, /codex-2: locked by running worker task task-9/);
  assert.equal(selectPm({ current: 'codex-1', telemetry: exhausted, locks: { 'codex-2': { taskId: 'task-9', pid: 1, alive: false } }, now }).account, 'codex-2');
});
test('planWorkers refuses to double-book an account a live task already holds', () => {
  const locks = { 'codex-2': { taskId: 'task-9', pid: 1, alive: true } };
  const plan = planWorkers({ agents, current: 'codex-1', telemetry, locks, contract, now });
  const worker = plan.workers.find(worker => worker.account === 'codex-2');
  assert.equal(worker.status, 'unavailable');
  assert.match(worker.reason, /locked by running worker task task-9/);
});
test('checkpoint holds claimed PASS without repository receipt', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-operating-'));
  try {
    activate({ session_id: 'claim', cwd: root, operating_model: true }, root);
    const result = { status: 'SUCCESS', author: 'worker', diff_sha256: 'claimed', worktree: root, task_id: 'task',
      qa: { reviewer: 'reviewer', backend: 'aa_review', verdict: 'PASS', diff_sha256: 'claimed', checks: Object.fromEntries(['requirements', 'scope', 'tests', 'diff_check', 'actual_result'].map(key => [key, { passed: true, evidence: 'claim' }])) } };
    const saved = checkpoint({ session_id: 'claim', checkpoint: { requirements: contract, pm_state: 'done', verification: {}, results: [result] } }, root);
    assert.equal(saved.checkpoint.results[0].aggregation.accepted, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
