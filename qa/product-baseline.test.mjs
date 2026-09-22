import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, 'fixtures', 'product-baseline');
const implementationUrl = pathToFileURL(path.join(here, '..', 'aa-impl.mjs')).href;

// The ESM module reads process environment at import time, so these tests rely on sequential execution.
async function withFixture(run) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'product-baseline-'));
  const configPath = path.join(tempDir, 'config.jsonc');
  const statePath = path.join(tempDir, 'state.json');
  const previousConfig = process.env.AA_CONFIG;
  const previousState = process.env.AA_STATE;

  fs.copyFileSync(path.join(fixtureDir, 'config.jsonc'), configPath);
  fs.copyFileSync(path.join(fixtureDir, 'state.json'), statePath);
  process.env.AA_CONFIG = configPath;
  process.env.AA_STATE = statePath;

  let runError;
  try {
    const implementation = await import(`${implementationUrl}?baseline=${Date.now()}-${Math.random()}`);
    await run(implementation, statePath);
  } catch (error) {
    runError = error;
    throw error;
  } finally {
    if (previousConfig === undefined) delete process.env.AA_CONFIG;
    else process.env.AA_CONFIG = previousConfig;
    if (previousState === undefined) delete process.env.AA_STATE;
    else process.env.AA_STATE = previousState;
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (!runError) assert.equal(fs.existsSync(tempDir), false);
  }
}

function byName(tools, name) {
  const tool = tools.find(item => item.name === name);
  assert.ok(tool, `missing public tool ${name}`);
  return tool;
}

test('exposes the neutral role graph and fixed public input schemas', { concurrency: false }, async () => {
  await withFixture(async ({ TOOLS, handleToolCall }) => {
    const hierarchy = await handleToolCall('aa_hierarchy', {});
    assert.equal(hierarchy.entry, 'pm');
    assert.equal(hierarchy.strict, true);
    assert.deepEqual(hierarchy.edges, [
      ['pm', 'worker-a'],
      ['pm', 'worker-b'],
      ['pm', 'reviewer'],
    ]);
    assert.deepEqual(hierarchy.agents.map(({ id, role, review_only, model }) => ({ id, role, review_only, model })), [
      { id: 'pm', role: 'orchestrator', review_only: false, model: 'model-alpha' },
      { id: 'worker-a', role: 'worker', review_only: false, model: 'model-alpha' },
      { id: 'worker-b', role: 'worker', review_only: false, model: 'model-beta' },
      { id: 'reviewer', role: 'worker', review_only: true, model: 'model-beta' },
    ]);

    assert.deepEqual(byName(TOOLS, 'aa_agents').inputSchema, { type: 'object', properties: {} });
    assert.deepEqual(byName(TOOLS, 'aa_hierarchy').inputSchema, { type: 'object', properties: {} });
    assert.deepEqual(byName(TOOLS, 'aa_quota').inputSchema.required, undefined);
    assert.deepEqual(byName(TOOLS, 'aa_status').inputSchema.properties.task_ids.items, { type: 'string' });
    assert.deepEqual(byName(TOOLS, 'aa_delegate').inputSchema.required, ['agent', 'task', 'cwd']);
  });
});

test('reads isolated availability states and has no persisted running work', { concurrency: false }, async () => {
  await withFixture(async ({ handleToolCall }, statePath) => {
    const quota = await handleToolCall('aa_quota', {});
    assert.equal(quota.agents.length, 3);
    assert.equal(quota.agents.some(({ agent }) => agent === 'pm'), false);
    assert.deepEqual(quota.agents.map(({ agent, state }) => [agent, state]), [
      ['worker-a', 'AVAILABLE'],
      ['worker-b', 'COOLDOWN'],
      ['reviewer', 'AVAILABLE'],
    ]);
    assert.deepEqual(await handleToolCall('aa_quota', { agent: 'worker-b' }), {
      agents: [quota.agents[1]],
      shared_health: [],
      health_schema: 1,
    });
    assert.deepEqual(await handleToolCall('aa_status', {}), []);
    const persistedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(persistedState.agents['worker-b'].state, 'COOLDOWN');
    assert.equal(persistedState.tasks['failed-task'].status, 'FAILED');
  });
});

test('rejects incomplete delegation requests before any worker process starts', { concurrency: false }, async () => {
  await withFixture(async ({ handleToolCall }) => {
    assert.deepEqual(await handleToolCall('aa_delegate', {}), {
      error: 'Missing required arg: agent',
    });
    assert.deepEqual(await handleToolCall('aa_delegate', { agent: 'worker-a' }), {
      error: 'Missing required arg: task',
    });
    assert.deepEqual(await handleToolCall('aa_delegate', { agent: 'worker-a', task: 'inspect' }), {
      error: 'Missing required arg: cwd',
    });
  });
});
