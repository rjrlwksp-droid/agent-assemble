import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'aa-dispatch-policy-'));
const configPath = join(root, 'config.json');
const statePath = join(root, 'state.json');
const workers = Array.from({ length: 4 }, (_, index) => `worker-${index + 1}`);

writeFileSync(configPath, JSON.stringify({
  version: 2,
  entry: 'pm',
  agents: {
    pm: { role: 'orchestrator', chain: [{ vendor: 'codex' }], delegates_to: workers },
    ...Object.fromEntries(workers.map(id => [id, { role: 'worker', chain: [{ vendor: 'codex', model: id }] }])),
  },
}), 'utf8');

process.env.AA_CONFIG = configPath;
process.env.AA_STATE = statePath;
const impl = await import(`../aa-impl.mjs?dispatch-policy=${Date.now()}`);

function args(agent, overrides = {}) {
  return { agent, task: 'fixture task', cwd: root, ...overrides };
}

function taskCount() {
  if (!existsSync(statePath)) return 0;
  return Object.keys(JSON.parse(readFileSync(statePath, 'utf8')).tasks || {}).length;
}

test.after(() => rmSync(root, { recursive: true, force: true }));

test('PM is never dispatched by direct, blocking batch, or async paths', async () => {
  const direct = await impl.handleToolCall('aa_delegate', args('pm'));
  const batch = await impl.handleToolCall('aa_delegate_many', { tasks: [args('worker-1'), args('pm')] });
  const asyncSingle = await impl.handleToolCall('aa_dispatch', args('pm'));
  const asyncBatch = await impl.handleToolCall('aa_dispatch', { tasks: [args('worker-1'), args('pm')] });

  for (const result of [direct, batch, asyncSingle, asyncBatch]) {
    assert.equal(result.status, 'PM_ROUTE_REQUIRED');
    assert.equal(result.verdict, 'BLOCKED');
    assert.match(result.error, /desktop conversation owner/);
  }
  assert.equal(taskCount(), 0, 'preflight rejection must not persist RUNNING tasks or spawn children');
});

test('batch required and registration validation is atomic', async () => {
  await assert.rejects(
    () => impl.handleToolCall('aa_delegate_many', { tasks: [args('worker-1'), args('missing')] }),
    /not defined/,
  );
  await assert.rejects(
    () => impl.handleToolCall('aa_dispatch', { tasks: [args('worker-1'), { agent: 'worker-2', cwd: root }] }),
    /Missing required arg: task/,
  );
  assert.equal(taskCount(), 0, 'a valid prefix must not launch before a later invalid item fails');
});

test('both batch tools reject duplicates and more than four, while four unique tasks validate', () => {
  const unique = workers.map(agent => args(agent));
  assert.doesNotThrow(() => impl.validateManyTasks(unique));
  assert.doesNotThrow(() => impl.validateDispatchBatch(unique));
  for (const validate of [impl.validateManyTasks, impl.validateDispatchBatch]) {
    assert.throws(() => validate([args('worker-1'), args('worker-1')]), /Duplicate agent 'worker-1'/);
    assert.throws(() => validate([...unique, args('extra')]), /at most 4/);
  }
});

test('agent roster marks the desktop PM non-dispatchable', async () => {
  const roster = await impl.handleToolCall('aa_agents', {});
  const pm = roster.agents.find(agent => agent.id === 'pm');
  const worker = roster.agents.find(agent => agent.id === 'worker-1');
  assert.deepEqual({ dispatchable: pm.dispatchable, route_kind: pm.route_kind }, { dispatchable: false, route_kind: 'desktop_pm' });
  assert.deepEqual({ dispatchable: worker.dispatchable, route_kind: worker.route_kind }, { dispatchable: true, route_kind: 'worker' });
});
