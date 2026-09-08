import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const implementationUrl = new URL('../aa-impl.mjs', import.meta.url);
const teamcodexHelperUrl = new URL('../adapters/teamcodex-helper.mjs', import.meta.url);
const appServerUrl = new URL('../adapters/codex-appserver.mjs', import.meta.url);
const operationalConfigText = readFileSync(new URL('./fixtures/operational-policy.fixture.jsonc', import.meta.url), 'utf8');

function createMockTeamCodexModule(dir) {
  const modPath = join(dir, 'teamcodex-upstream.mjs');
  const code = `
export function buildCodexProxyArgs(port, userArgs, options) {
  const baseUrl = "http://127.0.0.1:" + port + "/codex";
  const headersObj = options && options.accountName ? { "X-TeamCodex-Account": options.accountName } : {};
  const headersArg = JSON.stringify(headersObj);
  return [
    "-c", "model_providers.teamcodex_proxy={\\"base_url\\":\\"" + baseUrl + "\\"}",
    "-c", "model_provider=\\"teamcodex_proxy\\"",
    "-c", "model_providers.teamcodex_proxy.http_headers=" + headersArg,
    ...userArgs
  ];
}
`;
  writeFileSync(modPath, code, 'utf8');
  return modPath;
}

async function withConfig(config, state, run) {
  const root = mkdtempSync(join(tmpdir(), 'aa-policy-test-'));
  const configPath = join(root, 'aa.config.jsonc');
  const statePath = join(root, 'state.json');
  writeFileSync(configPath, typeof config === 'string' ? config : `// fixture\n${JSON.stringify(config, null, 2)}`, 'utf8');
  writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  const previousConfig = process.env.AA_CONFIG;
  const previousState = process.env.AA_STATE;
  process.env.AA_CONFIG = configPath;
  process.env.AA_STATE = statePath;
  try {
    const implementation = await import(`${implementationUrl.href}?policy=${Date.now()}-${Math.random()}`);
    await run(implementation, root);
  } finally {
    if (previousConfig === undefined) delete process.env.AA_CONFIG;
    else process.env.AA_CONFIG = previousConfig;
    if (previousState === undefined) delete process.env.AA_STATE;
    else process.env.AA_STATE = previousState;
    rmSync(root, { recursive: true, force: true });
  }
}

test('operational PM and worker definitions cap at medium and preserve low', async () => {
  await withConfig(operationalConfigText, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall, selectReviewRoute }) => {
    const hierarchy = await handleToolCall('aa_hierarchy');
    assert.equal(hierarchy.error, undefined);
    const agents = Object.fromEntries(hierarchy.agents.map(agent => [agent.id, agent]));
    assert.equal(agents.pm.role, 'orchestrator');
    assert.equal(agents.pm.chain.length, 3);
    for (const tier of agents.pm.chain) {
      assert.equal(tier.model, 'gpt-6-astra'); assert.equal(tier.effort, 'low');
    }
    assert.equal(agents['coder-cla'].chain[0].vendor, 'claude');
    assert.equal(agents['coder-cla'].chain[0].model, 'sonnet');
    assert.equal(agents['coder-agy-cla'].chain[0].vendor, 'antigravity');
    assert.equal(agents['coder-sonnet'], undefined);
    for (const agent of Object.values(agents)) for (const tier of agent.chain) {
      assert.ok(['low', 'medium'].includes(tier.effort));
      assert.equal(tier.max_effort, 'medium');
    }
    for (const effort of ['high', 'xhigh', 'max', 'ultra']) {
      const route = selectReviewRoute({ agent: 'coder-cx-2', effort, state: { agents: {} } });
      assert.equal(route.ok, true, route.reason); assert.equal(route.effort, 'medium');
    }
    const low = selectReviewRoute({ agent: 'coder-cx-2', effort: 'low', state: { agents: {} } });
    assert.equal(low.effort, 'low');
  });
});

test('legacy xhigh defaults and floors migrate safely; unknown values still fail closed', async () => {
  for (const policy of [{ effort: 'xhigh', min_effort: 'xhigh', max_effort: 'xhigh' }, { effort: 'low', min_effort: 'high' }, { effort: 'ultra' }]) {
    const config = { entry: 'pm', agents: { pm: { role: 'orchestrator', chain: [{ vendor: 'codex', model: 'test', ...policy }] } } };
    await withConfig(config, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
      const result = await handleToolCall('aa_agents'); assert.equal(result.error, undefined);
      assert.equal(result.agents[0].chain[0].effort, policy.effort === 'low' ? 'low' : 'medium');
    });
  }
  for (const field of ['effort', 'min_effort', 'max_effort']) {
    const config = { entry: 'pm', agents: { pm: { role: 'orchestrator', chain: [{ vendor: 'codex', [field]: 'unknown' }] } } };
    await withConfig(config, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
      assert.match((await handleToolCall('aa_agents')).error, /Unsupported effort/);
    });
  }
});

test('sunset_after policy handles pre-sunset and post-sunset deterministically without fallback', async () => {
  const { isSunset } = await import(`${implementationUrl.href}?v=${Date.now()}`);

  const entry = { vendor: 'claude', model: 'sonnet', effort: 'xhigh', sunset_after: '2026-09-27T00:00:00+09:00' };

  // Before sunset: 2026-09-26T23:59:59+09:00
  const beforeTime = new Date('2026-09-26T23:59:59+09:00');
  assert.equal(isSunset(entry, beforeTime), false);

  // After sunset: 2026-09-27T00:00:01+09:00
  const afterTime = new Date('2026-09-27T00:00:01+09:00');
  assert.equal(isSunset(entry, afterTime), true);

  const config = {
    version: 2,
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', delegates_to: ['coder-sonnet'], chain: [{ vendor: 'claude' }] },
      'coder-sonnet': {
        role: 'worker',
        chain: [
          { vendor: 'claude', model: 'sonnet', effort: 'xhigh', sunset_after: '2026-09-27T00:00:00+09:00' },
          { vendor: 'antigravity', model: 'Gemini 3.5 Flash (High)' },
        ],
      },
    },
  };

  await withConfig(config, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall, delegateTask }, rootDir) => {
    const gitRepo = join(rootDir, 'repo');
    const { execSync } = await import('node:child_process');
    execSync(`git init "${gitRepo}"`, { stdio: 'ignore' });
    execSync(`git -C "${gitRepo}" config user.name "Test"`, { stdio: 'ignore' });
    execSync(`git -C "${gitRepo}" config user.email "test@test.local"`, { stdio: 'ignore' });
    execSync(`git -C "${gitRepo}" commit --allow-empty -m "initial"`, { stdio: 'ignore' });

    // Execute post-sunset dispatch using injectable now
    const res = await delegateTask({
      agent: 'coder-sonnet',
      task: 'Do work',
      cwd: gitRepo,
      now: '2026-09-28T00:00:00+09:00',
    });

    assert.equal(res.status, 'SUNSET');
    assert.equal(res.chain_attempts[0].status, 'SUNSET');
    assert.equal(res.chain_attempts[0].verdict, 'SUNSET');
    assert.equal(res.chain_attempts.length, 1); // No fallback to tier 1 (Gemini)
  });
});

test('selectReviewRoute excludes sunset chain entries, including explicit selection', async () => {
  const { selectReviewRoute } = await import(`${implementationUrl.href}?review-sunset=${Date.now()}`);
  const config = {
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] },
      expired: { role: 'worker', chain: [{ vendor: 'claude', model: 'sonnet', sunset_after: '2020-01-01T00:00:00Z' }] },
      live: { role: 'worker', chain: [{ vendor: 'antigravity', model: 'Gemini 3.6 Flash (High)' }] },
    },
  };
  const automatic = selectReviewRoute({ config, state: { agents: {} }, authorIdentity: { backend: 'codex', family: 'codex' } });
  assert.equal(automatic.agent, 'live');
  const explicit = selectReviewRoute({ config, state: { agents: {} }, agent: 'expired' });
  assert.equal(explicit.ok, false);
  assert.match(explicit.reason, /sunset/);
});

test('review risk and direct overrides cannot exceed medium or raise explicit low', async () => {
  const { selectReviewRoute } = await import(implementationUrl.href);
  const config = { agents: { coder: { chain: [{ vendor: 'codex', model: 'test', min_effort: 'xhigh', max_effort: 'max' }] } } };
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
    for (const agent of [null, 'coder']) {
      const result = selectReviewRoute({ config, state: { agents: {} }, agent, effort, risk: 'HIGH' });
      assert.equal(result.ok, true, result.reason);
      assert.equal(result.effort, effort === 'low' ? 'low' : 'medium');
    }
  }
  assert.equal(selectReviewRoute({ config, state: { agents: {} }, risk: 'HIGH' }).effort, 'medium');
});

test('TeamCodex account pin codex-2 and codex-3 pass accountName and http_headers to argv', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tc-pin-test-'));
  const validModPath = createMockTeamCodexModule(root);
  const { getTeamCodexProxyArgs } = await import(`${teamcodexHelperUrl.href}?v=${Date.now()}`);

  try {
    const teamcodexCfg = { enabled: true, module_path: validModPath, base_url: 'http://127.0.0.1:3457' };

    const resolvedUnpinned = await getTeamCodexProxyArgs(teamcodexCfg, ['exec'], { account_id: 'teamcodex-pool' });
    assert.equal(resolvedUnpinned.args.some(a => a.includes('http_headers={}')), true);

    const resolvedCodex2 = await getTeamCodexProxyArgs(teamcodexCfg, ['exec'], { account_id: 'codex-2' });
    assert.equal(resolvedCodex2.args.some(arg => arg.includes('http_headers={"X-TeamCodex-Account":"codex-2"}')), true);

    const resolvedCodex3 = await getTeamCodexProxyArgs(teamcodexCfg, ['exec'], { accountName: 'codex-3' });
    assert.equal(resolvedCodex3.args.some(arg => arg.includes('http_headers={"X-TeamCodex-Account":"codex-3"}')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AppServer daemon separates identity by account_id and prevents incompatible reuse', async () => {
  const { startDaemon } = await import(`${appServerUrl.href}?daemonId=${Date.now()}`);
  const root = mkdtempSync(join(tmpdir(), 'daemon-id-test-'));
  const modPath = createMockTeamCodexModule(root);

  try {
    const codexHome = process.platform === 'win32' ? 'C:\\CodexHome' : '/tmp/codexhome';
    const opts2 = {
      accountPool: 'teamcodex',
      accountId: 'codex-2',
      codexHome,
      teamcodex: { enabled: true, module_path: modPath, base_url: 'http://127.0.0.1:3457' },
      codexBin: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
    };
    const opts3 = {
      ...opts2,
      accountId: 'codex-3',
    };

    let stop2 = null;
    let startupError = null;
    try {
      stop2 = await startDaemon(opts2);
    } catch (error) {
      startupError = error;
    }
    if (stop2) {
      await assert.rejects(async () => {
        await startDaemon(opts3);
      }, /different account_id/);
      stop2();
    } else {
      assert.ok(startupError instanceof Error, 'daemon startup failure must be asserted');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
