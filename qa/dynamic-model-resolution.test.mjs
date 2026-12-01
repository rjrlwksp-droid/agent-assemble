// qa/dynamic-model-resolution.test.mjs -- @-alias model resolution (bridge/tools/resolve-models.mjs
// + adapters/agy.mjs resolveAgyModel/dispatchAgy wiring).
// Verifies: version comparison, family/variant/level isolation, malformed/empty/ambiguous catalog
// handling, refresh before/after selection, stale/offline explicit failure (no silent old-model
// fallback), explicit pinned models preserved unchanged, native claude sonnet argv preserved,
// and (via a fake agy executable) the actual argv boundary dispatchAgy hands to the CLI.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
const suiteRoot = mkdtempSync(join(tmpdir(), 'aa-dynamic-models-suite-'));
const priorTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP };
process.env.TEMP = process.env.TMP = suiteRoot;
const { DEFAULT_CACHE_PATH } = await import('../bridge/tools/resolve-models.mjs');
test.after(() => { for (const [key, value] of Object.entries(priorTemp)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(suiteRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

const resolveModelsUrl = new URL('../bridge/tools/resolve-models.mjs', import.meta.url);
const agyUrl = new URL('../adapters/agy.mjs', import.meta.url);
const claudeUrl = new URL('../adapters/claude.mjs', import.meta.url);

function fakeModel(slug, displayName) { return { slug, displayName: displayName || slug }; }

function writeFakeAgy(binPath, opts) {
  const modelsOutput = opts.modelsOutput || '';
  const countFile = opts.countFile;
  const argvFile = opts.argvFile;
  const code = "#!/usr/bin/env node\n" +
    "import { writeFileSync, appendFileSync } from 'node:fs';\n" +
    "const argv = process.argv.slice(2);\n" +
    "if (argv[0] === 'models') {\n" +
    (countFile ? ("  appendFileSync(" + JSON.stringify(countFile) + ", 'x', 'utf8');\n") : "") +
    "  process.stdout.write(" + JSON.stringify(modelsOutput) + ");\n" +
    "  process.exit(0);\n" +
    "}\n" +
    (argvFile ? ("writeFileSync(" + JSON.stringify(argvFile) + ", JSON.stringify(argv), 'utf8');\n") : "") +
    "const pIdx = argv.indexOf('-p');\n" +
    "const prompt = pIdx !== -1 ? argv[pIdx + 1] : '';\n" +
    "const m = prompt.match(/RESULT_OK::(\S+)/);\n" +
    "process.stdout.write(m ? ('RESULT_OK::' + m[1] + '\n') : 'done\n');\n" +
    "process.exit(0);\n";
  writeFileSync(binPath, code, 'utf8');
  chmodSync(binPath, 0o755);
}

const GEMINI_FLASH_HIGH_ALIAS = {
  '@gemini-flash-latest-high': { vendor: 'antigravity', family: 'gemini', variant: 'flash', level: 'high' },
};
const CLAUDE_THINKING_ALIAS = {
  '@claude-latest-thinking': { vendor: 'antigravity', family: 'claude', variant: 'sonnet', level: 'thinking' },
};

test('extractVersion/compareVersions: dot versions, double-digit minor beats single-digit', async () => {
  const mod = await import(resolveModelsUrl.href + '?v=' + Date.now() + '-a');
  const extractVersion = mod.extractVersion;
  const compareVersions = mod.compareVersions;
  assert.equal(compareVersions(extractVersion('gemini-3.8-flash-high'), extractVersion('gemini-3.7-flash-high')), 1);
  assert.equal(compareVersions(extractVersion('gemini-3.10-flash-high'), extractVersion('gemini-3.8-flash-high')), 1);
  assert.deepEqual(extractVersion('gemini-3.10-flash-high'), [3, 10]);
  assert.deepEqual(extractVersion('claude-sonnet-4-6', 'Claude Sonnet 4.6 (Thinking)'), [4, 6]);
});

test('resolveModels picks 3.8 over 3.7, and 3.10 over 3.8 (numeric not lexicographic)', async () => {
  const mod = await import(resolveModelsUrl.href + '?v=' + Date.now() + '-b');
  const resolveModels = mod.resolveModels;
  const r1 = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, {
    models: [fakeModel('gemini-3.7-flash-high'), fakeModel('gemini-3.8-flash-high')],
  });
  assert.equal(r1.resolved['@gemini-flash-latest-high'], 'gemini-3.8-flash-high');

  const r2 = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, {
    models: [fakeModel('gemini-3.10-flash-high'), fakeModel('gemini-3.8-flash-high'), fakeModel('gemini-3.9-flash-high')],
  });
  assert.equal(r2.resolved['@gemini-flash-latest-high'], 'gemini-3.10-flash-high', 'lexicographic compare would wrongly pick 3.9');
});

test('resolveModels auto-selects a new major version without routing.json changes', async () => {
  const mod = await import(resolveModelsUrl.href + '?v=' + Date.now() + '-c');
  const resolveModels = mod.resolveModels;
  const r = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, {
    models: [fakeModel('gemini-3.8-flash-high'), fakeModel('gemini-5.1-flash-high')],
  });
  assert.equal(r.resolved['@gemini-flash-latest-high'], 'gemini-5.1-flash-high');
});

test('resolveAgyModel rejects inconsistent or versionless catalog rows but accepts consistent current and future versions', async () => {
  const { resolveAgyModel } = await import(agyUrl.href + '?v=' + Date.now() + '-strict');
  const rejects = [
    fakeModel('gemini-3.8-flash-high', 'Claude Sonnet 9 Flash (High)'),
    fakeModel('gemini-3.8-flash-high', 'Gemini 3.6 Flash (High)'),
    fakeModel('gemini-flash-high', 'Gemini Flash (High)'),
  ];
  for (const model of rejects) {
    await assert.rejects(() => resolveAgyModel('@gemini-flash-latest-high', {
      aliases: GEMINI_FLASH_HIGH_ALIAS, models: [model],
    }), /Failed to resolve model alias/);
  }
  await assert.rejects(() => resolveAgyModel('@gemini-flash-latest-high', {
    aliases: { '@gemini-flash-latest-high': { ...GEMINI_FLASH_HIGH_ALIAS['@gemini-flash-latest-high'], vendor: 'openai' } },
    models: [fakeModel('gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)')],
  }), /Failed to resolve model alias/, 'a non-antigravity provider spec must remain isolated');

  for (const model of [
    fakeModel('gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'),
    fakeModel('gemini-5.12-flash-high', 'Gemini 5.12 Flash (High)'),
  ]) {
    const result = await resolveAgyModel('@gemini-flash-latest-high', {
      aliases: GEMINI_FLASH_HIGH_ALIAS, models: [model],
    });
    assert.equal(result.resolved, model.displayName);
  }
});

test('strict catalog accepts an omitted level in one field and integer major versions', async () => {
  const { resolveAgyModel } = await import(agyUrl.href + '?v=' + Date.now() + '-strict-integer');
  const accepts = [
    ['@claude-latest-thinking', CLAUDE_THINKING_ALIAS, fakeModel('claude-sonnet-4-6', 'Claude Sonnet 4.6 (Thinking)')],
    ['@gemini-flash-latest-high', GEMINI_FLASH_HIGH_ALIAS, fakeModel('gemini-5-flash-high', 'Gemini 5 Flash (High)')],
    ['@gemini-flash-latest-high', GEMINI_FLASH_HIGH_ALIAS, fakeModel('gemini-5-flash-high', 'Gemini 5 Flash')],
    ['@claude-latest-thinking', CLAUDE_THINKING_ALIAS, fakeModel('claude-sonnet-5', 'Claude Sonnet 5 (Thinking)')],
  ];
  for (const [alias, aliases, model] of accepts) {
    const result = await resolveAgyModel(alias, { aliases, models: [model] });
    assert.equal(result.resolved, model.displayName);
  }

  const ordered = await resolveAgyModel('@gemini-flash-latest-high', {
    aliases: GEMINI_FLASH_HIGH_ALIAS,
    models: [
      fakeModel('gemini-5-flash-high', 'Gemini 5 Flash (High)'),
      fakeModel('gemini-12-flash-high', 'Gemini 12 Flash (High)'),
    ],
  });
  assert.equal(ordered.resolved, 'Gemini 12 Flash (High)');
});

test('strict catalog rejects explicit level contradictions across slug and display name', async () => {
  const { resolveAgyModel } = await import(agyUrl.href + '?v=' + Date.now() + '-strict-level');
  for (const model of [
    fakeModel('gemini-5-flash-high', 'Gemini 5 Flash (Medium)'),
    fakeModel('gemini-5-flash-medium', 'Gemini 5 Flash (High)'),
  ]) {
    await assert.rejects(() => resolveAgyModel('@gemini-flash-latest-high', {
      aliases: GEMINI_FLASH_HIGH_ALIAS, models: [model],
    }), /Failed to resolve model alias/);
  }
});

test('resolveAgyModel rejects a contradictory duplicate instead of hiding it behind a valid row', async () => {
  const { resolveAgyModel } = await import(agyUrl.href + '?v=' + Date.now() + '-duplicate');
  await assert.rejects(() => resolveAgyModel('@gemini-flash-latest-high', {
    aliases: GEMINI_FLASH_HIGH_ALIAS,
    models: [
      fakeModel('gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'),
      fakeModel('gemini-3.8-flash-high', 'Gemini 3.6 Flash (High)'),
    ],
  }), /Failed to resolve model alias/);
});

test('resolveModels isolates by family/variant/level: pro and medium do not leak into flash/high', async () => {
  const mod = await import(resolveModelsUrl.href + '?v=' + Date.now() + '-d');
  const resolveModels = mod.resolveModels;
  const r = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, {
    models: [
      fakeModel('gemini-3.9-pro-high'),
      fakeModel('gemini-3.9-flash-medium'),
      fakeModel('gemini-3.6-flash-high'),
    ],
  });
  assert.equal(r.resolved['@gemini-flash-latest-high'], 'gemini-3.6-flash-high');

  const r2 = await resolveModels({ aliases: CLAUDE_THINKING_ALIAS }, {
    models: [
      fakeModel('claude-opus-4-6-thinking', 'Claude Opus 4.6 (Thinking)'),
      fakeModel('claude-sonnet-4-6', 'Claude Sonnet 4.6 (Thinking)'),
    ],
  });
  assert.equal(r2.resolved['@claude-latest-thinking'], 'Claude Sonnet 4.6 (Thinking)');
});

test('resolveModels fails closed on empty catalog, malformed lines, and conflicting/ambiguous ties', async () => {
  const mod = await import(resolveModelsUrl.href + '?v=' + Date.now() + '-e');
  const resolveModels = mod.resolveModels;

  const empty = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, { models: [] });
  assert.deepEqual(empty.resolved, {});
  assert.ok(empty.unresolved.includes('@gemini-flash-latest-high'));

  const malformedInput = 'Fetching models...\n\n   \nnot a model line with spaces but no dash\n';
  const malformed = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, { models: malformedInput });
  assert.ok(malformed.unresolved.includes('@gemini-flash-latest-high'));

  const ambiguous = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, {
    models: [fakeModel('gemini-3.8-flash-high-a', 'Gemini 3.8 Flash High A'), fakeModel('gemini-3.8-flash-high-b', 'Gemini 3.8 Flash High B')],
  });
  assert.ok(ambiguous.unresolved.includes('@gemini-flash-latest-high'), 'two distinct entries tied at the top version must not be guessed');
  assert.equal(ambiguous.resolved['@gemini-flash-latest-high'], undefined);
});

test('unknown alias key not present in routing throws explicitly (resolveAgyModel)', async () => {
  const mod = await import(agyUrl.href + '?v=' + Date.now() + '-f');
  const resolveAgyModel = mod.resolveAgyModel;
  const isModelAlias = mod.isModelAlias;
  assert.equal(isModelAlias('@nope'), true);
  assert.equal(isModelAlias('gpt-5.6-luna'), false);
  await assert.rejects(
    () => resolveAgyModel('@totally-unknown-alias', { aliases: GEMINI_FLASH_HIGH_ALIAS, models: [] }),
    /Unknown model alias/
  );
});

test('explicit pinned (non-@) model is preserved byte-for-byte, no catalog lookup performed', async () => {
  const mod = await import(agyUrl.href + '?v=' + Date.now() + '-g');
  const resolveAgyModel = mod.resolveAgyModel;
  const r = await resolveAgyModel('Gemini 3.6 Flash (High)', {});
  assert.deepEqual(r, { requested: 'Gemini 3.6 Flash (High)', resolved: 'Gemini 3.6 Flash (High)', source: 'literal', stale: false, observed_at: null });
});

test('native claude adapter: sonnet alias argv unchanged (regression)', async () => {
  const mod = await import(claudeUrl.href + '?v=' + Date.now() + '-h');
  const buildClaudeArgv = mod.buildClaudeArgv;
  const argv = buildClaudeArgv({ model: 'sonnet', effort: 'medium' });
  assert.deepEqual(argv, ['-p', '--dangerously-skip-permissions', '--setting-sources', 'project,local', '--model', 'sonnet', '--effort', 'medium']);
});

test('buildAgyArgv receives the already-resolved literal model, never the raw alias text', async () => {
  const mod = await import(agyUrl.href + '?v=' + Date.now() + '-i');
  const buildAgyArgv = mod.buildAgyArgv;
  const argv = buildAgyArgv({ cliModel: 'Gemini 3.8 Flash (High)', effort: 'medium' }, 'prompt', 'C:\wt');
  assert.ok(argv.includes('Gemini 3.8 Flash (High)'));
  assert.ok(!argv.some(function (a) { return typeof a === 'string' && a.charAt(0) === '@'; }), 'no raw alias token may reach the CLI argv');
});

test('resolveModels: stale-offline explicit failure -- never silently reuses an old cache under bounded freshness', async () => {
  const mod = await import(resolveModelsUrl.href + '?v=' + Date.now() + '-j');
  const resolveModels = mod.resolveModels;
  const root = mkdtempSync(join(tmpdir(), 'aa-alias-stale-'));
  const cachePath = join(root, 'models-cache.json');
  try {
    const oldFetchedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    writeFileSync(cachePath, JSON.stringify({ fetched_at: oldFetchedAt, models: [fakeModel('gemini-3.6-flash-high')] }, null, 2), 'utf8');

    const badBin = join(root, 'no-such-agy-binary');
    const strict = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, {
      agyBin: badBin, cachePath: cachePath, ttlMs: 5 * 60 * 1000, timeoutMs: 2000, allowStaleCache: false,
    });
    assert.equal(strict.resolved, null);
    assert.match(strict.reason, /stale-cache fallback is disabled/);

    const legacy = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, {
      agyBin: badBin, cachePath: cachePath, ttlMs: 5 * 60 * 1000, timeoutMs: 2000,
    });
    assert.equal(legacy.resolved['@gemini-flash-latest-high'], 'gemini-3.6-flash-high');
    assert.equal(legacy.stale, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


// The next tests exercise a REAL subprocess (process.execPath itself, a genuine
// PE executable) rather than a shebang script, because Windows CreateProcess
// cannot launch extensionless "#!/usr/bin/env node" scripts directly (and
// production runProc/fetchLiveModels intentionally do not pass shell:true).
// fetchLiveModels() spawns `agyBin models` without setting cwd, so pointing
// agyBin at node and chdir-ing into a directory containing a file literally
// named "models" makes `node models` behave like a real "agy models" call.
function writeModelsScript(dir, printLines) {
  writeFileSync(join(dir, 'models'), printLines.map(function (l) { return 'console.log(' + JSON.stringify(l) + ');'; }).join('\n'), 'utf8');
}

test('resolveModels: live fetch reflects refresh -- selection changes before/after a catalog update via a real subprocess, honoring bounded TTL and refresh flag', async () => {
  const mod = await import(resolveModelsUrl.href + '?v=' + Date.now() + '-k');
  const resolveModels = mod.resolveModels;
  const root = mkdtempSync(join(tmpdir(), 'aa-alias-refresh-'));
  const cachePath = join(root, 'models-cache.json');
  const prevCwd = process.cwd();
  process.chdir(root);
  try {
    writeModelsScript(root, ['gemini-3.6-flash-high\tGemini 3.6 Flash (High)']);
    const before = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, { agyBin: process.execPath, cachePath: cachePath, ttlMs: 5 * 60 * 1000, timeoutMs: 5000 });
    assert.equal(before.resolved['@gemini-flash-latest-high'], 'Gemini 3.6 Flash (High)');
    assert.equal(before.source, 'live');

    // Catalog "upgrades" -- without refresh, the still-fresh cache must win (no surprise mid-window flips).
    writeModelsScript(root, ['gemini-3.7-flash-high\tGemini 3.7 Flash (High)']);
    const cachedStill = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, { agyBin: process.execPath, cachePath: cachePath, ttlMs: 5 * 60 * 1000, timeoutMs: 5000 });
    assert.equal(cachedStill.resolved['@gemini-flash-latest-high'], 'Gemini 3.6 Flash (High)');
    assert.equal(cachedStill.source, 'cache');

    // With refresh:true, the newer model is picked up immediately.
    const after = await resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, { agyBin: process.execPath, cachePath: cachePath, ttlMs: 5 * 60 * 1000, timeoutMs: 5000, refresh: true });
    assert.equal(after.resolved['@gemini-flash-latest-high'], 'Gemini 3.7 Flash (High)');
    assert.equal(after.source, 'live');
  } finally {
    process.chdir(prevCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveModels: concurrent alias resolutions against the same agy binary coalesce into one real subprocess', async () => {
  const mod = await import(resolveModelsUrl.href + '?v=' + Date.now() + '-l');
  const resolveModels = mod.resolveModels;
  const root = mkdtempSync(join(tmpdir(), 'aa-alias-coalesce-'));
  const cachePath = join(root, 'models-cache.json');
  const countFile = join(root, 'invocations.log');
  const prevCwd = process.cwd();
  process.chdir(root);
  try {
    writeFileSync(join(root, 'models'),
      "require('fs').appendFileSync(" + JSON.stringify(countFile) + ", 'x');\n" +
      "console.log('gemini-3.6-flash-high\tGemini 3.6 Flash (High)');\n", 'utf8');
    const results = await Promise.all([
      resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, { agyBin: process.execPath, cachePath: cachePath, timeoutMs: 5000, refresh: true }),
      resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, { agyBin: process.execPath, cachePath: cachePath, timeoutMs: 5000, refresh: true }),
      resolveModels({ aliases: GEMINI_FLASH_HIGH_ALIAS }, { agyBin: process.execPath, cachePath: cachePath, timeoutMs: 5000, refresh: true }),
    ]);
    for (const r of results) assert.equal(r.resolved['@gemini-flash-latest-high'], 'Gemini 3.6 Flash (High)');
    const invocations = existsSync(countFile) ? readFileSync(countFile, 'utf8').length : 0;
    assert.equal(invocations, 1, 'expected exactly 1 coalesced agy models subprocess, saw ' + invocations);
  } finally {
    process.chdir(prevCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test('dispatchAgy resolves an @alias via a real "agy models" subprocess before dispatch, and returns model_resolution metadata (not the raw alias, and not a DEAD/unresolved verdict)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-dispatch-agy-'));
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const cp = await import('node:child_process');
  cp.execSync('git init "' + repoDir + '"', { stdio: 'ignore' });
  cp.execSync('git -C "' + repoDir + '" config user.name "Test"', { stdio: 'ignore' });
  cp.execSync('git -C "' + repoDir + '" config user.email "test@test.local"', { stdio: 'ignore' });
  cp.execSync('git -C "' + repoDir + '" commit --allow-empty -m "init"', { stdio: 'ignore' });

  const prevCwd = process.cwd();
  process.chdir(root);
  writeModelsScript(root, ['gemini-3.6-flash-high\tGemini 3.6 Flash (High)', 'gemini-3.8-flash-high\tGemini 3.8 Flash (High)']);

  const prevAgyBin = process.env.AA_AGY_BIN;
  process.env.AA_AGY_BIN = process.execPath;
  // dispatchAgy resolves aliases against the shared DEFAULT_CACHE_PATH (no per-call
  // override exists in production). Clear it so this test is not flaky against a
  // still-fresh cache entry left by a previous run within the 5 min alias TTL.
  try { rmSync(DEFAULT_CACHE_PATH, { force: true }); } catch {}
  try {
    const mod = await import(agyUrl.href + '?v=' + Date.now() + '-m');
    const dispatchAgy = mod.dispatchAgy;
    const computeDiff = async function () { return { diff: '', files: [] }; };
    const tier = { id: 'coder-gem', cliModel: '@gemini-flash-latest-high', effort: 'medium' };
    const res = await dispatchAgy(tier, 'Test aliased dispatch', repoDir, 'fake-session-alias', computeDiff);

    assert.equal(res.model_resolution.requested, '@gemini-flash-latest-high');
    assert.equal(res.model_resolution.resolved, 'Gemini 3.8 Flash (High)');
    assert.equal(res.model_resolution.source, 'live');
    assert.equal(res.model_resolution.stale, false);
    assert.ok(res.model_resolution.observed_at, 'observed_at must be populated so aa-impl.mjs can report actual vs configured');
    assert.notEqual(res.verdict.verdict, 'DEAD', 'a resolvable alias plus an existing agyBin must never look like "agy not installed"');
    assert.doesNotMatch(res.verdict.reason || '', /model alias resolution failed/, 'resolution must have succeeded before the dispatch attempt');
  } finally {
    process.chdir(prevCwd);
    if (prevAgyBin === undefined) { delete process.env.AA_AGY_BIN; } else { process.env.AA_AGY_BIN = prevAgyBin; }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
