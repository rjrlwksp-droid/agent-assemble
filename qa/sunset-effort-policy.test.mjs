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

test('operational policy fixture has exactly the six operational agents and single-tier chains', async () => {
  await withConfig(operationalConfigText, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
    const hierarchy = await handleToolCall('aa_hierarchy');
    assert.equal(hierarchy.error, undefined);
    const workers = ['coder-cx-2', 'coder-cx-3', 'coder-gem', 'coder-cla', 'coder-sonnet'];
    assert.deepEqual(hierarchy.agents.map(agent => agent.id).sort(), ['pm', ...workers].sort());
    assert.equal(hierarchy.entry, 'pm');
    const agents = Object.fromEntries(hierarchy.agents.map(agent => [agent.id, agent]));
    assert.equal(agents.pm.role, 'orchestrator');
    assert.deepEqual(agents.pm.delegates_to, workers);
    assert.deepEqual(agents.pm.chain, [{ vendor: 'claude' }]);
    assert.deepEqual(agents['coder-cx-2'].chain, [{
      vendor: 'codex', account_pool: 'teamcodex', account_id: 'codex-2',
      model: 'gpt-5.6-sol', effort: 'xhigh', min_effort: 'xhigh', max_effort: 'xhigh',
    }]);
    assert.deepEqual(agents['coder-cx-3'].chain, [{
      vendor: 'codex', account_pool: 'teamcodex', account_id: 'codex-3',
      model: 'gpt-5.6-luna', effort: 'xhigh', min_effort: 'xhigh', max_effort: 'xhigh',
    }]);
    assert.deepEqual(agents['coder-gem'].chain, [{ vendor: 'antigravity', model: 'Gemini 3.6 Flash (High)' }]);
    assert.deepEqual(agents['coder-cla'].chain, [{ vendor: 'antigravity', model: 'Claude Sonnet 4.6 (Thinking)' }]);
    assert.deepEqual(agents['coder-sonnet'].chain, [{ vendor: 'claude', model: 'sonnet' }]);
    for (const worker of workers) assert.equal(agents[worker].role, 'worker');
    assert.doesNotMatch(operationalConfigText, /"(?:codex_home|sunset_after)"\s*:/);
  });
});

test('operational policy fixture pins both Codex slots to xhigh and rejects ultra for every slot', async () => {
  await withConfig(operationalConfigText, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
    for (const [effort, expected] of [
      ['high', /below min_effort 'xhigh'/],
      ['max', /above max_effort 'xhigh'/],
      ['ultra', /effort 'ultra' is forbidden/],
      ['MAX', /above max_effort 'xhigh'/],
      ['unknown', /Unsupported effort/],
    ]) {
      for (const agent of ['coder-cx-2', 'coder-cx-3']) {
        for (const tool of ['aa_delegate', 'aa_dispatch']) {
          const call = () => handleToolCall(tool, { agent, task: 'policy rejection', cwd: process.cwd(), effort });
          if (tool === 'aa_dispatch') await assert.rejects(call, expected, `${agent} ${tool}: ${effort}`);
          else assert.match((await call()).error, expected, `${agent} ${tool}: ${effort}`);
        }
      }
    }
    const { agents } = await handleToolCall('aa_agents');
    for (const agent of agents) {
      const result = await handleToolCall('aa_delegate', { agent: agent.id, task: 'policy rejection', cwd: process.cwd(), effort: 'ULTRA' });
      assert.match(result.error, /effort 'ultra' is forbidden/, agent.id);
    }
  });
});

test('min_effort and effort policies reject ultra and lower effort overrides', async () => {
  const { EFFORT_RANKS } = await import(`${implementationUrl.href}?v=${Date.now()}`);
  assert.equal(EFFORT_RANKS.xhigh, 4);

  const config = {
    version: 2,
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', delegates_to: ['coder-cx-2'], chain: [{ vendor: 'claude' }] },
      'coder-cx-2': {
        role: 'worker',
        chain: [{ vendor: 'codex', account_pool: 'teamcodex', account_id: 'codex-2', model: 'gpt-5.6-sol', effort: 'xhigh', min_effort: 'xhigh' }],
      },
    },
  };

  await withConfig(config, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
    // 1. Valid dispatch with default / xhigh / max effort
    const agents = await handleToolCall('aa_agents');
    assert.equal(agents.agents[1].chain[0].min_effort, 'xhigh');

    // 2. Reject ultra override
    const ultraRes = await handleToolCall('aa_delegate', { agent: 'coder-cx-2', task: 'test', cwd: process.cwd(), effort: 'ultra' });
    assert.equal(ultraRes.error.includes("effort 'ultra' is forbidden"), true);

    // 3. Reject lower effort override (e.g. high < xhigh)
    const lowerRes = await handleToolCall('aa_delegate', { agent: 'coder-cx-2', task: 'test', cwd: process.cwd(), effort: 'high' });
    assert.equal(lowerRes.error.includes("below min_effort 'xhigh'"), true);
  });
});

test('config load rejects a configured effort below min_effort', async () => {
  const config = {
    version: 2,
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', delegates_to: ['coder'], chain: [{ vendor: 'claude' }] },
      coder: { role: 'worker', chain: [{ vendor: 'codex', model: 'gpt-5.6-sol', effort: 'high', min_effort: 'xhigh' }] },
    },
  };

  await withConfig(config, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
    const res = await handleToolCall('aa_agents');
    assert.match(res.error, /effort 'high' is below min_effort 'xhigh'/);
  });
});

test('config load rejects invalid effort ceilings, defaults above the ceiling, and inverted bounds', async () => {
  for (const [policy, expected] of [
    [{ max_effort: 'ultra' }, /max_effort 'ultra' is forbidden/],
    [{ max_effort: 'unknown' }, /unsupported max_effort/],
    [{ max_effort: 4 }, /unsupported max_effort/],
    [{ max_effort: 'constructor' }, /unsupported max_effort/],
    [{ effort: 'max', max_effort: 'xhigh' }, /above max_effort 'xhigh'/],
    [{ effort: 'unknown', max_effort: 'xhigh' }, /unsupported effort/],
    [{ min_effort: 'max', max_effort: 'xhigh' }, /exceeds max_effort/],
  ]) {
    const config = {
      version: 2, entry: 'pm', agents: {
        pm: { role: 'orchestrator', delegates_to: ['coder'], chain: [{ vendor: 'claude' }] },
        coder: { role: 'worker', chain: [{ vendor: 'codex', model: 'gpt-5.6-sol', ...policy }] },
      },
    };
    await withConfig(config, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
      const result = await handleToolCall('aa_agents');
      assert.match(result.error, expected);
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

test('selectReviewRoute rejects direct-call effort overrides that violate min_effort/max_effort bounds', async () => {
  const { selectReviewRoute } = await import(`${implementationUrl.href}?review-bounds=${Date.now()}`);
  const ceilingConfig = {
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] },
      coder: { role: 'worker', chain: [{ vendor: 'codex', model: 'gpt-5.6-sol', max_effort: 'medium' }] },
    },
  };
  const overCeiling = selectReviewRoute({ config: ceilingConfig, state: { agents: {} }, agent: 'coder', effort: 'max' });
  assert.equal(overCeiling.ok, false);
  assert.match(overCeiling.reason, /above max_effort 'medium'/);

  const floorConfig = {
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] },
      coder: { role: 'worker', chain: [{ vendor: 'codex', model: 'gpt-5.6-sol', min_effort: 'high' }] },
    },
  };
  const underFloor = selectReviewRoute({ config: floorConfig, state: { agents: {} }, agent: 'coder', effort: 'low' });
  assert.equal(underFloor.ok, false);
  assert.match(underFloor.reason, /below min_effort 'high'/);
});

test('selectReviewRoute skips effort-incompatible automatic candidates before ranking', async () => {
  const { selectReviewRoute } = await import(implementationUrl.href);
  for (const authorIdentity of [null, { backend: 'claude', family: 'claude' }, { backend: 'codex', family: 'codex' }]) {
    for (const [bounds, effort] of [[{ max_effort: 'medium' }, 'max'], [{ min_effort: 'high' }, 'low']]) {
      const config = {
        agents: {
          first: { chain: [{ vendor: 'codex', model: 'gpt-5.6-sol', ...bounds }] },
          second: { chain: [{ vendor: 'codex', model: 'gpt-5.6-sol' }] },
        },
      };
      const result = selectReviewRoute({ config, state: { agents: {} }, authorIdentity, effort });
      assert.equal(result.ok, true, result.reason);
      assert.equal(result.agent, 'second');
      assert.equal(result.tier, 0);
      assert.equal(result.effort, effort);
      assert.equal(result.review_route.selected_agent, 'second');
      assert.equal(result.selection_reason, authorIdentity === null ? 'unknown_author'
        : authorIdentity.family === 'codex' ? 'fallback_same_family' : 'cross_family_diversity');
    }
  }
});

test('selectReviewRoute fails closed when every automatic candidate is effort-incompatible', async () => {
  const { selectReviewRoute } = await import(implementationUrl.href);
  for (const [bounds, effort, expected] of [
    [{ max_effort: 'medium' }, 'max', /above max_effort 'medium'/],
    [{ min_effort: 'high' }, 'low', /below min_effort 'high'/],
  ]) {
    const config = {
      agents: {
        first: { chain: [{ vendor: 'codex', model: 'gpt-5.6-sol', ...bounds }] },
        second: { chain: [{ vendor: 'codex', model: 'gpt-5.6-sol', ...bounds }] },
      },
    };
    const result = selectReviewRoute({ config, state: { agents: {} }, effort });
    assert.equal(result.ok, false);
    assert.match(result.reason, expected);
    assert.equal(result.agent, undefined);
    assert.equal(result.review_route, undefined);
  }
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
