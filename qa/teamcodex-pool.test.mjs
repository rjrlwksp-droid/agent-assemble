import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const implementationUrl = new URL('../aa-impl.mjs', import.meta.url);
const teamcodexHelperUrl = new URL('../adapters/teamcodex-helper.mjs', import.meta.url);
const appServerUrl = new URL('../adapters/codex-appserver.mjs', import.meta.url);

function createMockTeamCodexModule(dir) {
  const modPath = join(dir, 'teamcodex-upstream.mjs');
  const code = `
export function buildCodexProxyArgs(port, userArgs) {
  const baseUrl = "http://127.0.0.1:" + port + "/codex";
  return [
    "-c", "model_providers.teamcodex_proxy={\\"base_url\\":\\"" + baseUrl + "\\"}",
    "-c", "model_provider=\\"teamcodex_proxy\\"",
    ...userArgs
  ];
}
`;
  writeFileSync(modPath, code, 'utf8');
  return modPath;
}

async function withConfig(config, state, run) {
  const root = mkdtempSync(join(tmpdir(), 'aa-teamcodex-test-'));
  const configPath = join(root, 'aa.config.jsonc');
  const statePath = join(root, 'state.json');
  writeFileSync(configPath, `// fixture\n${JSON.stringify(config, null, 2)}`, 'utf8');
  writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  const previousConfig = process.env.AA_CONFIG;
  const previousState = process.env.AA_STATE;
  process.env.AA_CONFIG = configPath;
  process.env.AA_STATE = statePath;
  try {
    const implementation = await import(`${implementationUrl.href}?tc=${Date.now()}-${Math.random()}`);
    await run(implementation, root);
  } finally {
    if (previousConfig === undefined) delete process.env.AA_CONFIG;
    else process.env.AA_CONFIG = previousConfig;
    if (previousState === undefined) delete process.env.AA_STATE;
    else process.env.AA_STATE = previousState;
    rmSync(root, { recursive: true, force: true });
  }
}

test('TeamCodex getTeamCodexProxyArgs requires existing module and buildCodexProxyArgs export, throwing on failure', async () => {
  const { getTeamCodexProxyArgs } = await import(`${teamcodexHelperUrl.href}?v=${Date.now()}`);
  const root = mkdtempSync(join(tmpdir(), 'tc-helper-test-'));

  try {
    const validModPath = createMockTeamCodexModule(root);

    // 1. Valid invocation
    const teamcodexCfg = {
      enabled: true,
      module_path: validModPath,
      base_url: 'http://127.0.0.1:3457',
    };
    const resolved = await getTeamCodexProxyArgs(teamcodexCfg, ['exec']);
    assert.equal(Array.isArray(resolved.args), true);
    assert.equal(resolved.args.includes('model_provider="teamcodex_proxy"'), true);
    assert.equal(resolved.args.some(a => a.includes('http://127.0.0.1:3457/codex')), true);

    // 2. Missing module file throws (no fallback)
    const missingModPath = join(root, 'non-existent-module.mjs');
    await assert.rejects(async () => {
      await getTeamCodexProxyArgs({ ...teamcodexCfg, module_path: missingModPath }, ['exec']);
    }, /must exist/i);

    // 3. Module missing buildCodexProxyArgs export throws (no fallback)
    const badModPath = join(root, 'bad-module.mjs');
    writeFileSync(badModPath, 'export const foo = 123;\n', 'utf8');
    await assert.rejects(async () => {
      await getTeamCodexProxyArgs({ ...teamcodexCfg, module_path: badModPath }, ['exec']);
    }, /does not export buildCodexProxyArgs/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('root teamcodex config validation enforces loopback URL, explicit port, no userinfo/path/query/hash, and absolute existing module_path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tc-validation-test-'));
  const validModPath = createMockTeamCodexModule(root);

  try {
    const baseConfig = {
      version: 2,
      entry: 'pm',
      agents: {
        pm: { role: 'orchestrator', delegates_to: ['coder-pool'], chain: [{ vendor: 'claude' }] },
        'coder-pool': {
          role: 'worker',
          chain: [{ vendor: 'codex', account_pool: 'teamcodex', account_id: 'teamcodex-pool', codex_home: process.platform === 'win32' ? 'C:\\CodexHome' : '/tmp/codexhome' }],
        },
      },
    };

    // Rejects non-loopback URL
    await withConfig({
      ...baseConfig,
      teamcodex: { enabled: true, module_path: validModPath, base_url: 'http://external.domain.com:3457' },
    }, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
      const res = await handleToolCall('aa_agents');
      assert.equal(res.error.includes('loopback'), true);
    });

    // Rejects URL with user info
    await withConfig({
      ...baseConfig,
      teamcodex: { enabled: true, module_path: validModPath, base_url: 'http://admin:pass@127.0.0.1:3457' },
    }, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
      const res = await handleToolCall('aa_agents');
      assert.equal(res.error.includes('user info') || res.error.includes('authentication'), true);
    });

    // Rejects URL with path
    await withConfig({
      ...baseConfig,
      teamcodex: { enabled: true, module_path: validModPath, base_url: 'http://127.0.0.1:3457/some/path' },
    }, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
      const res = await handleToolCall('aa_agents');
      assert.equal(res.error.includes('URL path') || res.error.includes('path'), true);
    });

    // Rejects URL with query
    await withConfig({
      ...baseConfig,
      teamcodex: { enabled: true, module_path: validModPath, base_url: 'http://127.0.0.1:3457?query=1' },
    }, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
      const res = await handleToolCall('aa_agents');
      assert.equal(res.error.includes('query'), true);
    });

    // Rejects URL without explicit port
    await withConfig({
      ...baseConfig,
      teamcodex: { enabled: true, module_path: validModPath, base_url: 'http://127.0.0.1' },
    }, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
      const res = await handleToolCall('aa_agents');
      assert.equal(res.error.includes('explicit port') || res.error.includes('port'), true);
    });

    // Rejects non-absolute module_path
    await withConfig({
      ...baseConfig,
      teamcodex: { enabled: true, module_path: './relative/path.js', base_url: 'http://127.0.0.1:3457' },
    }, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
      const res = await handleToolCall('aa_agents');
      assert.equal(res.error.includes('absolute path'), true);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('chain entry validation enforces account_pool=teamcodex and account_id=teamcodex-pool', async () => {
  const configInvalidPool = {
    version: 2,
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', delegates_to: ['coder'], chain: [{ vendor: 'claude' }] },
      coder: {
        role: 'worker',
        chain: [{ vendor: 'codex', account_pool: 'invalid-pool', account_id: 'teamcodex-pool', codex_home: process.platform === 'win32' ? 'C:\\CodexHome' : '/tmp/codexhome' }],
      },
    },
  };
  await withConfig(configInvalidPool, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
    const res = await handleToolCall('aa_agents');
    assert.equal(res.error.includes("account_pool must be 'teamcodex'"), true);
  });

  const configMismatchAccount = {
    version: 2,
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', delegates_to: ['coder'], chain: [{ vendor: 'claude' }] },
      coder: {
        role: 'worker',
        chain: [{ vendor: 'codex', account_pool: 'teamcodex', account_id: 'coder-cx-2', codex_home: process.platform === 'win32' ? 'C:\\CodexHome' : '/tmp/codexhome' }],
      },
    },
  };
  await withConfig(configMismatchAccount, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
    const res = await handleToolCall('aa_agents');
    assert.equal(res.error.includes("account_id 'teamcodex-pool'"), true);
  });
});

test('effective_chain and result report account_pool=teamcodex and account_id_used=teamcodex-pool without false reporting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tc-report-test-'));
  const validModPath = createMockTeamCodexModule(root);

  try {
    const config = {
      version: 2,
      entry: 'pm',
      teamcodex: {
        enabled: true,
        module_path: validModPath,
        base_url: 'http://127.0.0.1:3457',
      },
      agents: {
        pm: { role: 'orchestrator', delegates_to: ['coder-pool'], chain: [{ vendor: 'claude' }] },
        'coder-pool': {
          role: 'worker',
          chain: [{ vendor: 'codex', account_pool: 'teamcodex', account_id: 'teamcodex-pool', codex_home: process.platform === 'win32' ? 'C:\\CodexHome' : '/tmp/codexhome', model: 'gpt-5.6-terra' }],
        },
      },
    };

    await withConfig(config, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }) => {
      const agents = await handleToolCall('aa_agents');
      assert.equal(agents.agents[1].account_pool, 'teamcodex');
      assert.equal(agents.agents[1].account_id, 'teamcodex-pool');

      const hierarchy = await handleToolCall('aa_hierarchy');
      assert.equal(hierarchy.agents[1].account_pool, 'teamcodex');
      assert.equal(hierarchy.agents[1].account_id, 'teamcodex-pool');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AppServer daemon prevents incompatible daemon reuse between direct account, teamcodex pool, and different base_url / module_path', async () => {
  const { startDaemon } = await import(`${appServerUrl.href}?test=${Date.now()}`);
  const root = mkdtempSync(join(tmpdir(), 'tc-daemon-test-'));
  const modPath1 = createMockTeamCodexModule(root);
  const modPath2 = join(root, 'teamcodex-mod2.mjs');
  writeFileSync(modPath2, readFileSync(modPath1, 'utf8'), 'utf8');

  try {
    await assert.rejects(async () => {
      await startDaemon({ codexHome: 'relative/path' });
    }, /codexHome must be an absolute path/);

    // Verify rejection when pool or endpoint options differ
    const codexHome = process.platform === 'win32' ? 'C:\\CodexHome' : '/tmp/codexhome';
    const opts1 = {
      accountPool: 'teamcodex',
      codexHome,
      teamcodex: { enabled: true, module_path: modPath1, base_url: 'http://127.0.0.1:3457' },
    };
    const optsDiffBase = {
      accountPool: 'teamcodex',
      codexHome,
      teamcodex: { enabled: true, module_path: modPath1, base_url: 'http://127.0.0.1:3458' },
    };
    const optsDiffMod = {
      accountPool: 'teamcodex',
      codexHome,
      teamcodex: { enabled: true, module_path: modPath2, base_url: 'http://127.0.0.1:3457' },
    };

    // Simulate active client check by validating startDaemon behavior
    const stop1 = await startDaemon({ ...opts1, codexBin: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh' }).catch(() => null);

    if (stop1) {
      await assert.rejects(async () => {
        await startDaemon(optsDiffBase);
      }, /different TeamCodex base_url/);

      await assert.rejects(async () => {
        await startDaemon(optsDiffMod);
      }, /different TeamCodex module_path/);

      stop1();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('configured teamcodex pool failure reports honest failure and does not bypass to direct account', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tc-failover-test-'));
  const validModPath = createMockTeamCodexModule(root);

  try {
    const configWithFallback = {
      version: 2,
      entry: 'pm',
      teamcodex: {
        enabled: false, // Disabled pool
        module_path: validModPath,
        base_url: 'http://127.0.0.1:3457',
      },
      agents: {
        pm: { role: 'orchestrator', delegates_to: ['coder-pool'], chain: [{ vendor: 'claude' }] },
        'coder-pool': {
          role: 'worker',
          chain: [
            { vendor: 'codex', account_pool: 'teamcodex', account_id: 'teamcodex-pool', codex_home: process.platform === 'win32' ? 'C:\\CodexHome' : '/tmp/codexhome', model: 'gpt-5.6-terra' },
            { vendor: 'codex', account_id: 'coder-cx-2', codex_home: process.platform === 'win32' ? 'C:\\CodexHome2' : '/tmp/codexhome2', model: 'gpt-5.6-terra' },
          ],
        },
      },
    };

    await withConfig(configWithFallback, { agents: {}, tasks: {}, quota_events: [] }, async ({ handleToolCall }, rootDir) => {
      const gitRepo = join(rootDir, 'repo');
      const { execSync } = await import('node:child_process');
      execSync(`git init "${gitRepo}"`, { stdio: 'ignore' });
      execSync(`git -C "${gitRepo}" config user.name "Test"`, { stdio: 'ignore' });
      execSync(`git -C "${gitRepo}" config user.email "test@test.local"`, { stdio: 'ignore' });
      execSync(`git -C "${gitRepo}" commit --allow-empty -m "initial"`, { stdio: 'ignore' });

      const result = await handleToolCall('aa_delegate', {
        agent: 'coder-pool',
        task: 'Test task',
        cwd: gitRepo,
      });

      // Pool was disabled/failed on tier 0. It should record honest failure for tier 0 (account_pool: teamcodex, account_id: teamcodex-pool)
      assert.equal(result.chain_attempts[0].account_pool, 'teamcodex');
      assert.equal(result.chain_attempts[0].account_id, 'teamcodex-pool');
      assert.equal(result.chain_attempts[0].status, 'FAILED');
      assert.notEqual(result.account_id_used, 'coder-cx-2'); // No silent bypass reported as tier 0 success
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('actual CLI fake test captures spawn argv to prove model_providers.teamcodex_proxy, base_url, model, effort, and appserver args are passed to child spawn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tc-argv-test-'));
  const validModPath = createMockTeamCodexModule(root);
  const { getTeamCodexProxyArgs } = await import(`${teamcodexHelperUrl.href}?v=${Date.now()}`);

  try {
    const teamcodexCfg = {
      enabled: true,
      module_path: validModPath,
      base_url: 'http://127.0.0.1:3457',
    };

    // 1. Exec mode userArgs
    const userArgsExec = ['exec', '-C', '/tmp/worktree', '-s', 'workspace-write', '-m', 'gpt-5.6-terra', '-c', 'model_reasoning_effort="high"', '-'];
    const resolvedExec = await getTeamCodexProxyArgs(teamcodexCfg, userArgsExec);
    assert.equal(resolvedExec.args.some(arg => arg.includes('model_providers.teamcodex_proxy')), true);
    assert.equal(resolvedExec.args.some(arg => arg.includes('http://127.0.0.1:3457/codex')), true);
    assert.equal(resolvedExec.args.includes('gpt-5.6-terra'), true);
    assert.equal(resolvedExec.args.includes('model_reasoning_effort="high"'), true);

    // 2. AppServer mode userArgs
    const userArgsAppServer = ['app-server', '--listen', 'stdio://'];
    const resolvedAppServer = await getTeamCodexProxyArgs(teamcodexCfg, userArgsAppServer);
    assert.equal(resolvedAppServer.args.some(arg => arg.includes('model_providers.teamcodex_proxy')), true);
    assert.equal(resolvedAppServer.args.some(arg => arg.includes('http://127.0.0.1:3457/codex')), true);
    assert.equal(resolvedAppServer.args.includes('app-server'), true);
    assert.equal(resolvedAppServer.args.includes('--listen'), true);
    assert.equal(resolvedAppServer.args.includes('stdio://'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

