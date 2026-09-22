import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const implementationUrl = new URL('../aa-impl.mjs', import.meta.url);

async function withConfig(config, state, run) {
  const root = mkdtempSync(join(tmpdir(), 'aa-multi-codex-'));
  const configPath = join(root, 'aa.config.jsonc');
  const statePath = join(root, 'state.json');
  writeFileSync(configPath, `// fixture\n${JSON.stringify(config, null, 2)}`, 'utf8');
  writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  const previousConfig = process.env.AA_CONFIG;
  const previousState = process.env.AA_STATE;
  process.env.AA_CONFIG = configPath;
  process.env.AA_STATE = statePath;
  try {
    const implementation = await import(`${implementationUrl.href}?multi=${Date.now()}-${Math.random()}`);
    await run(implementation);
  } finally {
    if (previousConfig === undefined) delete process.env.AA_CONFIG;
    else process.env.AA_CONFIG = previousConfig;
    if (previousState === undefined) delete process.env.AA_STATE;
    else process.env.AA_STATE = previousState;
    rmSync(root, { recursive: true, force: true });
  }
}

test('Codex 1/2/3 expose independent live quota without codex_home leakage', async () => {
  const agents = {
    pm: { role: 'orchestrator', delegates_to: ['coder-cx-1', 'coder-cx-2', 'coder-cx-3'], chain: [{ vendor: 'claude' }] },
  };
  for (let i = 1; i <= 3; i += 1) {
    agents[`coder-cx-${i}`] = {
      role: 'worker',
      chain: [{ vendor: 'codex', account_id: `codex-${i}`, codex_home: `C:\\CodexAccounts\\${i}`, model: 'gpt-5.6-terra' }],
    };
  }
  const state = {
    agents: {
      'coder-cx-1::codex-1': { agent: 'coder-cx-1', account_id: 'codex-1', vendor: 'codex', model: 'old-spark', chain_length: 99, state: 'COOLDOWN', cooldown_until: '2099-09-07T00:00:00.000Z', reset_eta: '30m', last_ok_ts: null, consecutive_fails: 1 },
      'coder-cx-2::codex-2': { agent: 'coder-cx-2', account_id: 'codex-2', vendor: 'codex', model: 'gpt-5.6-terra', state: 'AVAILABLE', reset_eta: null, last_ok_ts: '2026-08-27T00:00:00.000Z', consecutive_fails: 0 },
      'coder-cx-3::codex-3': { agent: 'coder-cx-3', account_id: 'codex-3', vendor: 'codex', model: 'gpt-5.6-terra', state: 'AVAILABLE', reset_eta: null, last_ok_ts: null, consecutive_fails: 0 },
      'coder-cx-1': { agent: 'coder-cx-1', vendor: 'codex', state: 'DEAD' },
      obsolete: { agent: 'obsolete', vendor: 'codex', state: 'DEAD' },
    },
    tasks: {},
    quota_events: [],
  };
  await withConfig({ version: 2, entry: 'pm', agents }, state, async ({ handleToolCall }) => {
    const listed = await handleToolCall('aa_agents');
    const hierarchy = await handleToolCall('aa_hierarchy');
    const quota = await handleToolCall('aa_quota');
    assert.deepEqual(quota.agents.map((item) => item.account_id), ['codex-1', 'codex-2', 'codex-3']);
    assert.deepEqual(quota.agents.map((item) => item.state), ['AVAILABLE', 'AVAILABLE', 'AVAILABLE'], 'legacy cooldown for another model is not promoted to current-family health');
    assert.equal(quota.agents[0].model, 'gpt-5.6-terra');
    assert.equal(quota.agents[0].chain_length, 1);
    assert.equal(quota.agents[0].reset_eta, null, 'relative reset hints are not exposed as a current ETA');
    assert.equal(quota.agents[0].reset_hint, undefined);
    assert.equal(quota.agents.some((item) => item.agent === 'obsolete'), false);
    const publicJson = JSON.stringify({ listed, hierarchy, quota });
    assert.equal(publicJson.includes('codex_home'), false);
    assert.equal(publicJson.includes('C:\\\\CodexAccounts'), false);
  });
});

test('legacy single-account state remains one live quota entry', async () => {
  const config = {
    version: 1,
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', delegates_to: ['worker'], chain: [{ vendor: 'claude' }] },
      worker: { role: 'worker', vendor: 'codex', model: 'gpt-5.6-terra' },
    },
  };
  const state = { agents: { worker: { agent: 'worker', vendor: 'codex', model: 'gpt-5.6-terra', state: 'AVAILABLE', consecutive_fails: 0 } }, tasks: {}, quota_events: [] };
  await withConfig(config, state, async ({ handleToolCall }) => {
    const quota = await handleToolCall('aa_quota');
    assert.equal(quota.agents.length, 1);
    assert.equal(quota.agents[0].agent, 'worker');
    assert.equal(quota.agents[0].account_id, null);
  });
});

test('known unavailable tiers and transient capacity failures are failover eligible', async () => {
  const { shouldFailover, shouldSkipKnownState, selectReviewRoute } = await import(`${implementationUrl.href}?policy=${Date.now()}`);
  assert.equal(shouldSkipKnownState('COOLDOWN'), true);
  assert.equal(shouldSkipKnownState('DEAD'), true);
  assert.equal(shouldSkipKnownState('AVAILABLE'), false);
  assert.equal(shouldSkipKnownState({ state: 'COOLDOWN', reset_eta: '30m' }), false, 'null expiry is retryable');
  assert.equal(shouldSkipKnownState({ state: 'COOLDOWN', cooldown_until: '2026-09-07T01:00:00.000Z' }, new Date('2026-09-07T00:00:00.000Z')), true, 'future absolute expiry is skipped');
  assert.equal(shouldSkipKnownState({ state: 'COOLDOWN', cooldown_until: '2026-09-06T23:00:00.000Z' }, new Date('2026-09-07T00:00:00.000Z')), false, 'expired absolute expiry is retryable');
  assert.equal(shouldFailover('TRANSIENT'), true);
  const route = selectReviewRoute({
    config: { entry: 'pm', agents: { pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] }, gem: { role: 'worker', chain: [{ vendor: 'antigravity', model: 'Gemini 3.6 Flash (High)' }] } } },
    state: { agents: {} },
    authorIdentity: { backend: 'codex', family: 'codex', model: null },
    agent: 'gem',
    risk: 'HIGH',
  });
  assert.equal(route.ok, true);
  assert.equal(route.effort, null);
});

test('Codex adapters inject the selected account home without changing the base environment', async () => {
  const [{ buildCodexEnv }, { buildCodexAppServerEnv }] = await Promise.all([
    import(`../adapters/codex.mjs?env=${Date.now()}`),
    import(`../adapters/codex-appserver.mjs?env=${Date.now()}`),
  ]);
  const base = { PATH: 'base-path', KEEP: 'yes' };
  const direct = buildCodexEnv('codex-bin', 'C:\\CodexAccounts\\2', base);
  const daemon = buildCodexAppServerEnv('codex-bin', 'C:\\CodexAccounts\\3', base);
  assert.equal(direct.CODEX_HOME, 'C:\\CodexAccounts\\2');
  assert.equal(daemon.CODEX_HOME, 'C:\\CodexAccounts\\3');
  assert.equal(direct.KEEP, 'yes');
  assert.equal(daemon.KEEP, 'yes');
});
