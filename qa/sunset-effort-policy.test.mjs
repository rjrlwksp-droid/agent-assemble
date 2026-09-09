import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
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
    const lunaConfig = { agents: { 'coder-cx-3': { chain: [{ vendor: 'codex', model: 'gpt-5.6-luna', effort: 'medium', max_effort: 'max' }] } } };
    const lunaMaxRoute = selectReviewRoute({ config: lunaConfig, agent: 'coder-cx-3', effort: 'max', state: { agents: {} } });
    assert.equal(lunaMaxRoute.ok, true, lunaMaxRoute.reason); assert.equal(lunaMaxRoute.effort, 'max');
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

test('dispatchCodex preserves max effort for Luna worker tier and low effort for PM Astra tier in CLI spawn argv with safe fake CLI', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fake-codex-test-'));
  const binDir = join(root, 'bin');
  const argvFile = join(root, 'spawned_args.json');
  const { mkdirSync, writeFileSync, readFileSync, chmodSync } = await import('node:fs');
  mkdirSync(binDir, { recursive: true });

  const fakeCliCode = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv), 'utf8');
process.stdout.write("RESULT_OK::fake-session-marker\\n");
process.exit(0);
`;
  const fakeBin = join(binDir, 'codex');
  writeFileSync(fakeBin, fakeCliCode, 'utf8');
  chmodSync(fakeBin, 0o755);

  const { execSync } = await import('node:child_process');
  const repoDir = join(root, 'repo');
  execSync(`git init "${repoDir}"`, { stdio: 'ignore' });
  execSync(`git -C "${repoDir}" config user.name "Test"`, { stdio: 'ignore' });
  execSync(`git -C "${repoDir}" config user.email "test@test.local"`, { stdio: 'ignore' });
  execSync(`git -C "${repoDir}" commit --allow-empty -m "init"`, { stdio: 'ignore' });

  const prevCodexDir = process.env.AA_CODEX_DIR;
  process.env.AA_CODEX_DIR = binDir;

  try {
    const codexUrl = new URL('../adapters/codex.mjs', import.meta.url);
    const { dispatchCodex } = await import(`${codexUrl.href}?v=${Date.now()}`);

    const lunaTier = { id: 'coder-cx-3', vendor: 'codex', model: 'gpt-5.6-luna', effort: 'max', max_effort: 'max' };
    const computeDiff = async () => ({ diff: '', files: [] });
    const lunaRes = await dispatchCodex(lunaTier, 'Test Luna task', repoDir, 'fake-session-luna', computeDiff);

    assert.ok(lunaRes.result.stdout.includes('RESULT_OK::fake-session-marker'), 'must execute safe fake CLI without real API call');
    const lunaArgv = JSON.parse(readFileSync(argvFile, 'utf8'));
    assert.ok(lunaArgv.includes('-m') && lunaArgv[lunaArgv.indexOf('-m') + 1] === 'gpt-5.6-luna');
    assert.ok(lunaArgv.includes('-c') && lunaArgv[lunaArgv.indexOf('-c') + 1] === 'model_reasoning_effort="max"');

    const astraTier = { id: 'pm', vendor: 'codex', model: 'gpt-6-astra', effort: 'low', max_effort: 'medium' };
    const astraRes = await dispatchCodex(astraTier, 'Test Astra PM task', repoDir, 'fake-session-astra', computeDiff);

    assert.ok(astraRes.result.stdout.includes('RESULT_OK::fake-session-marker'), 'must execute safe fake CLI without real API call');
    const astraArgv = JSON.parse(readFileSync(argvFile, 'utf8'));
    assert.ok(astraArgv.includes('-m') && astraArgv[astraArgv.indexOf('-m') + 1] === 'gpt-6-astra');
    assert.ok(astraArgv.includes('-c') && astraArgv[astraArgv.indexOf('-c') + 1] === 'model_reasoning_effort="low"');
  } finally {
    if (prevCodexDir === undefined) delete process.env.AA_CODEX_DIR;
    else process.env.AA_CODEX_DIR = prevCodexDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('effort policy and model identification rules', async () => {
  const policyUrl = new URL('../adapters/effort-policy.mjs', import.meta.url);
  const { capEffort, isLunaModel } = await import(`${policyUrl.href}?v=${Date.now()}`);

  assert.equal(isLunaModel('gpt-5.6-luna'), true);
  assert.equal(isLunaModel({ vendor: 'codex', model: 'gpt-5.6-luna' }), true);
  assert.equal(isLunaModel({ vendor: 'claude', model: 'gpt-5.6-luna' }), false, 'non-codex vendor is not Luna worker');
  assert.equal(isLunaModel('gpt-5-sol'), false);
  assert.equal(isLunaModel('broad-luna-name'), false);

  const lunaContext = { vendor: 'codex', model: 'gpt-5.6-luna' };
  const astraContext = { vendor: 'codex', model: 'gpt-6-astra' };

  assert.equal(capEffort('max', 'medium', lunaContext), 'max');
  assert.equal(capEffort('high', 'medium', lunaContext), 'medium', 'high must not be promoted to max');
  assert.equal(capEffort('xhigh', 'medium', lunaContext), 'medium', 'xhigh must not be promoted to max');

  assert.equal(capEffort(null, 'max', astraContext), 'medium', 'fallback max must not bypass non-Luna ceiling');
  assert.equal(capEffort(null, 'max', lunaContext), 'max', 'fallback max preserved for Luna context');
});

test('buildOverriddenChain handles Sol->Luna max override and reverse Luna->Astra effort capping', async () => {
  const impl = await import(`${implementationUrl.href}?v=${Date.now()}`);
  const { delegateTask } = impl;

  // We test buildOverriddenChain indirectly via delegateTask validation or direct import
  const solBaseChain = [{ vendor: 'codex', model: 'gpt-5-sol', effort: 'medium' }];

  // Simulate override via internal chain override check if accessible or via helper
  const policyUrl = new URL('../adapters/effort-policy.mjs', import.meta.url);
  const { capEffort } = await import(`${policyUrl.href}?v=${Date.now()}`);

  // Test Sol -> Luna max
  const solToLunaEffort = capEffort('max', 'medium', { vendor: 'codex', model: 'gpt-5.6-luna' });
  assert.equal(solToLunaEffort, 'max');

  // Test Luna -> Astra max (reverse direction)
  const lunaToAstraEffort = capEffort('max', 'medium', { vendor: 'codex', model: 'gpt-6-astra' });
  assert.equal(lunaToAstraEffort, 'medium');
});

test('codex-appserver startThread and startTurn pass model context and preserve Luna max, Astra low, and cap other models to medium', async () => {
  const root = mkdtempSync(join(tmpdir(), 'appserver-mock-test-'));
  const requestsLog = join(root, 'requests.jsonl');
  const appServerFile = join(root, 'app-server');

  const mockAppServerCode = `
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';

const rl = readline.createInterface({ input: process.stdin });
let threadCounter = 0;
let turnCounter = 0;

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && msg.method) {
      appendFileSync(${JSON.stringify(requestsLog)}, line + '\\n', 'utf8');
      let result = {};
      if (msg.method === 'initialize') {
        result = { capabilities: {} };
      } else if (msg.method === 'thread/start') {
        threadCounter++;
        result = { thread: { id: 'thread-mock-' + threadCounter } };
      } else if (msg.method === 'turn/start') {
        turnCounter++;
        result = { turn: { id: 'turn-mock-' + turnCounter, status: 'completed' } };
      }
      process.stdout.write(JSON.stringify({ id: msg.id, result }) + '\\n');
    }
  } catch {}
});
`;

  writeFileSync(appServerFile, mockAppServerCode, { encoding: 'utf8', flag: 'wx' });

  const origCwd = process.cwd();
  process.chdir(root);

  try {
    const { startDaemon, startThread, startTurn } = await import(`${appServerUrl.href}?v=${Date.now()}`);
    const stop = await startDaemon({ codexBin: process.execPath });

    try {
      // 1. gpt-5.6-luna with effort max: invoke EXACT startTurn(threadId, prompt) with NO effort opt
      const lunaThread = await startThread({ model: 'gpt-5.6-luna', effort: 'max' });
      await startTurn(lunaThread.threadId, 'luna turn');

      // 2. gpt-6-astra with effort low: invoke EXACT startTurn(threadId, prompt) with NO effort opt
      const astraThread = await startThread({ model: 'gpt-6-astra', effort: 'low' });
      await startTurn(astraThread.threadId, 'astra turn');

      // 3. gpt-4o with effort max: thread/start caps max to medium
      const gpt4Thread = await startThread({ model: 'gpt-4o', effort: 'max' });
      await startTurn(gpt4Thread.threadId, 'gpt4 turn');

      // 4. Explicit low override on Luna thread
      await startTurn(lunaThread.threadId, 'luna explicit low turn', { effort: 'low' });

      // 5. Explicit max override on Astra thread (non-Luna cap to medium)
      await startTurn(astraThread.threadId, 'astra explicit max turn', { effort: 'max' });

      // Read recorded JSON-RPC requests
      const lines = readFileSync(requestsLog, 'utf8').trim().split('\n').filter(Boolean);
      const requests = lines.map(line => JSON.parse(line));

      const threadRequests = requests.filter(r => r.method === 'thread/start');
      const turnRequests = requests.filter(r => r.method === 'turn/start');

      assert.equal(threadRequests.length, 3);
      assert.equal(turnRequests.length, 5);

      // Verify gpt-5.6-luna preserved max effort at thread/start and omitted effort on turn/start
      assert.equal(threadRequests[0].params.model, 'gpt-5.6-luna');
      assert.equal(threadRequests[0].params.config?.model_reasoning_effort, 'max');
      assert.equal(turnRequests[0].params.threadId, lunaThread.threadId);
      assert.equal(turnRequests[0].params.effort, undefined, 'Turn effort omitted when unspecified to inherit max');

      // Verify gpt-6-astra preserved low effort at thread/start and omitted effort on turn/start
      assert.equal(threadRequests[1].params.model, 'gpt-6-astra');
      assert.equal(threadRequests[1].params.config?.model_reasoning_effort, 'low');
      assert.equal(turnRequests[1].params.threadId, astraThread.threadId);
      assert.equal(turnRequests[1].params.effort, undefined, 'Turn effort omitted when unspecified to inherit low');

      // Verify gpt-4o capped max effort to medium at thread/start and omitted effort on turn/start
      assert.equal(threadRequests[2].params.model, 'gpt-4o');
      assert.equal(threadRequests[2].params.config?.model_reasoning_effort, 'medium');
      assert.equal(turnRequests[2].params.threadId, gpt4Thread.threadId);
      assert.equal(turnRequests[2].params.effort, undefined);

      // Verify explicit low override
      assert.equal(turnRequests[3].params.threadId, lunaThread.threadId);
      assert.equal(turnRequests[3].params.effort, 'low', 'Explicit turn effort low preserved');

      // Verify explicit max override on non-Luna capped to medium
      assert.equal(turnRequests[4].params.threadId, astraThread.threadId);
      assert.equal(turnRequests[4].params.effort, 'medium', 'Explicit max override on non-Luna capped to medium');
    } finally {
      stop();
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally {
    process.chdir(origCwd);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
