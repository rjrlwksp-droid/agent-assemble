import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { createSlotManager, parseManagedAuthFile, SlotError } from './slot-manager.mjs';

const CONFIG_PATH = join('C:', 'fake', 'teamcodex.json');
const HOMES_DIR = join('C:', 'fake', 'homes');

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function fakeJwt(payload) {
  return `header.${b64url(payload)}.sig`;
}

function validAuthJson({ accountId = 'acct-1', userId = 'user-1', email = 'a@example.com', plan = 'plus' } = {}) {
  return {
    tokens: {
      access_token: fakeJwt({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_user_id: userId, chatgpt_plan_type: plan }, exp: 9999999999 }),
      refresh_token: 'refresh-xyz',
      id_token: fakeJwt({ email }),
    },
  };
}

function fakeCanonicalParser(raw) {
  const tokens = raw?.tokens;
  if (!tokens || typeof tokens !== 'object') throw new Error('tokens object missing');
  if (typeof tokens.access_token !== 'string') throw new Error('access_token missing');
  if (typeof tokens.refresh_token !== 'string') throw new Error('refresh_token missing');

  function decodePayload(jwt) {
    if (typeof jwt !== 'string') return {};
    const parts = jwt.split('.');
    if (parts.length < 2) return {};
    try {
      return JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    } catch {
      return {};
    }
  }

  const idClaims = decodePayload(tokens.id_token);
  const accessClaims = decodePayload(tokens.access_token);
  const authClaims = idClaims['https://api.openai.com/auth'] || accessClaims['https://api.openai.com/auth'] || {};
  const profileClaims = accessClaims['https://api.openai.com/profile'] || {};
  const accountId = tokens.account_id || authClaims.chatgpt_account_id || null;
  if (!accountId) throw new Error('chatgpt_account_id missing');

  const userId = authClaims.chatgpt_user_id || idClaims.sub || accessClaims.sub || profileClaims.user_id || profileClaims.sub || null;
  const accountUuid = userId ? `${accountId}:${userId}` : accountId;
  const exp = Number(accessClaims.exp);

  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    accountId,
    userId: userId || null,
    accountUuid,
    email: idClaims.email || profileClaims.email || null,
    planType: authClaims.chatgpt_plan_type || null,
    expiresAt: Number.isFinite(exp) ? exp * 1000 : null,
  };
}

class FakeProc extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
  }
  kill() {
    this.killed = true;
    queueMicrotask(() => this.emit('close', 1));
  }
}

function makeFs(initialEntries = []) {
  const files = new Map(initialEntries);
  return {
    files,
    readFile: async p => {
      if (!files.has(p)) { const err = new Error('ENOENT'); err.code = 'ENOENT'; throw err; }
      return files.get(p);
    },
    writeFile: async (p, data) => { files.set(p, data); },
    mkdir: async () => {},
    rm: async p => {
      files.delete(p);
      for (const k of [...files.keys()]) {
        if (k.startsWith(p) && k !== p && (k[p.length] === '\\' || k[p.length] === '/')) {
          files.delete(k);
        }
      }
    },
    rename: async (from, to) => {
      if (files.has(from)) {
        files.set(to, files.get(from));
        files.delete(from);
        return;
      }
      for (const k of [...files.keys()]) {
        if (k.startsWith(from) && (k[from.length] === '\\' || k[from.length] === '/')) {
          const suffix = k.slice(from.length);
          files.set(to + suffix, files.get(k));
          files.delete(k);
        }
      }
    },
  };
}

function baseConfig(accounts = []) {
  return JSON.stringify({ provider: 'codex', accounts });
}

function makeInMemoryAdapter(fs, configPath, parseCredsFn = fakeCanonicalParser) {
  let configChain = Promise.resolve();

  function enqueue(run) {
    const p = configChain.then(run, run);
    configChain = p.then(() => {}, () => {});
    return p;
  }

  return {
    loadConfig: async () => {
      const raw = await fs.readFile(configPath);
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed.accounts)) parsed.accounts = [];
      return parsed;
    },
    atomicConfigUpdate: async mutate => {
      return enqueue(async () => {
        const raw = await fs.readFile(configPath);
        const cfg = JSON.parse(raw);
        if (!Array.isArray(cfg.accounts)) cfg.accounts = [];
        await mutate(cfg);
        const tmp = `${configPath}.tmp-atomic`;
        await fs.writeFile(tmp, JSON.stringify(cfg, null, 2) + '\n');
        await fs.rename(tmp, configPath);
        return cfg;
      });
    },
    parseCodexCredentialsJson: parseCredsFn,
  };
}

function makeFakeFetch({
  reloadOk = true,
  reloadRevision = 1,
  reloadError = 'reload failed',
  statusOk = true,
  statusAccounts = null,
  currentAccount = null,
  onReload = null,
} = {}) {
  return async (url, opts = {}) => {
    const urlStr = String(url);
    if (urlStr.includes('/reload') || opts.headers?.['x-teamcodex-reload']) {
      if (onReload) onReload({ url, opts });
      if (!reloadOk) {
        return {
          ok: false,
          status: 503,
          json: async () => ({ ok: false, error: reloadError }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, runtime: { config: { revision: reloadRevision } } }),
      };
    }
    if (urlStr.includes('/status')) {
      if (!statusOk) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ ok: false, error: 'status service down' }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          accounts: statusAccounts || [
            { name: 'codex-1', enabled: true, status: 'healthy', inflight: 0 },
            { name: 'codex-2', enabled: true, status: 'healthy', inflight: 0 },
            { name: 'codex-3', enabled: true, status: 'healthy', inflight: 0 },
          ],
          currentAccount: currentAccount || null,
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

function makeManager({ fs, fetchImpl = null, spawnImpl = null, extra = {} } = {}) {
  const adapter = makeInMemoryAdapter(fs, CONFIG_PATH);
  return createSlotManager({
    configPath: CONFIG_PATH,
    homesDir: HOMES_DIR,
    readFile: fs.readFile,
    writeFile: fs.writeFile,
    mkdir: fs.mkdir,
    rm: fs.rm,
    rename: fs.rename,
    fetchFn: fetchImpl || makeFakeFetch(),
    spawnFn: spawnImpl || (() => new FakeProc()),
    adapter,
    ...extra,
  });
}

test('parseManagedAuthFile extracts identity, never tokens', () => {
  const parsed = parseManagedAuthFile(validAuthJson(), fakeCanonicalParser);
  assert.equal(parsed.accountId, 'acct-1');
  assert.equal(parsed.userId, 'user-1');
  assert.equal(parsed.accountUuid, 'acct-1:user-1');
  assert.equal(parsed.email, 'a@example.com');
  assert.equal(parsed.planType, 'plus');
  assert.doesNotMatch(JSON.stringify(parsed), /refresh-xyz/);
  assert.equal(parsed.accessToken, undefined);
  assert.equal(parsed.refreshToken, undefined);
});

test('parseManagedAuthFile rejects malformed auth.json or missing canonical parser', () => {
  assert.throws(() => parseManagedAuthFile({}, fakeCanonicalParser));
  assert.throws(() => parseManagedAuthFile(validAuthJson(), null));
  assert.throws(() => parseManagedAuthFile(validAuthJson(), 'not-a-func'));
});

test('successful login: registers account, calls reload with correct contract, cleans up pending dir', async () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  let reloadCall = null;
  const fetchImpl = makeFakeFetch({
    onReload: call => { reloadCall = call; },
    reloadRevision: 5,
  });
  let spawnedEnv = null;
  const spawnImpl = (bin, args, opts) => {
    spawnedEnv = opts.env.CODEX_HOME;
    const proc = new FakeProc();
    queueMicrotask(() => {
      proc.stdout.emit('data', Buffer.from('Open this URL to continue: https://auth.openai.com/authorize?x=1\n'));
      fs.files.set(join(spawnedEnv, 'auth.json'), JSON.stringify(validAuthJson()));
      proc.emit('close', 0);
    });
    return proc;
  };
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });

  const started = mgr.startLogin();
  assert.equal(started.state, 'starting');

  let status;
  for (let i = 0; i < 50; i++) {
    status = mgr.getLoginStatus(started.slotId);
    if (status.state === 'success' || status.state === 'failed') break;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(status.state, 'success');
  assert.equal(status.account.name, 'codex-1');
  assert.ok(spawnedEnv.includes('pending-'));

  assert.match(reloadCall.url, /^http:\/\/127\.0\.0\.1:3457\/teamcodex\/config\/reload$/);
  assert.equal(reloadCall.opts.headers['x-teamcodex-reload'], '1');
  assert.equal(reloadCall.opts.body, '{}');

  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.equal(saved.accounts.length, 1);
  assert.equal(saved.accounts[0].name, 'codex-1');
  assert.equal(saved.accounts[0].accountUuid, 'acct-1:user-1');
  assert.equal(saved.accounts[0].provider, 'codex');
  assert.ok(saved.accounts[0].authFile.startsWith(HOMES_DIR));
  assert.equal(saved.accounts[0].accessToken, undefined);
  assert.equal(saved.accounts[0].refreshToken, undefined);

  // pending dir cleared by rename
  assert.ok(![...fs.files.keys()].some(k => k.includes('pending-')));
});

test('duplicate accountUuid is rejected and pending home is cleaned up', async () => {
  const existing = { name: 'codex-1', accountUuid: 'acct-1:user-1', authFile: join(HOMES_DIR, 'acct-1_user-1', 'auth.json') };
  const fs = makeFs([[CONFIG_PATH, baseConfig([existing])]]);
  const spawnImpl = (bin, args, opts) => {
    const home = opts.env.CODEX_HOME;
    const proc = new FakeProc();
    queueMicrotask(() => {
      fs.files.set(join(home, 'auth.json'), JSON.stringify(validAuthJson()));
      proc.emit('close', 0);
    });
    return proc;
  };
  let reloadCalled = false;
  const fetchImpl = makeFakeFetch({
    onReload: () => { reloadCalled = true; },
  });
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });

  const started = mgr.startLogin();
  let status;
  for (let i = 0; i < 50; i++) {
    status = mgr.getLoginStatus(started.slotId);
    if (status.state === 'success' || status.state === 'failed') break;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(status.state, 'failed');
  assert.match(status.error, /이미 등록된 계정/);
  assert.equal(reloadCalled, false);
  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.equal(saved.accounts.length, 1);
});

test('cancel during awaiting_auth kills the process and never registers an account', async () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  let killedProc = null;
  const spawnImpl = () => { killedProc = new FakeProc(); return killedProc; };
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl });

  const started = mgr.startLogin();
  await new Promise(r => setTimeout(r, 5));
  const cancelled = mgr.cancelLogin(started.slotId);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(killedProc.killed, true);

  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.equal(saved.accounts.length, 0);
});

test('a second login cannot start while one is in progress', () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  const spawnImpl = () => new FakeProc();
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl });

  mgr.startLogin();
  assert.throws(() => mgr.startLogin(), err => err instanceof SlotError && err.code === 'LOGIN_IN_PROGRESS');
});

test('removeSlot refuses without explicit confirm, refuses the currently routed account, and refuses the last enabled slot', async () => {
  const accounts = [
    { name: 'codex-1', accountUuid: 'a:1', enabled: true, authFile: join(HOMES_DIR, 'a_1', 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)]]);
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch({
    statusAccounts: [{ name: 'codex-1', enabled: true, status: 'healthy', inflight: 0 }],
  }), spawnImpl: () => new FakeProc() });

  const noConfirm = await mgr.removeSlot({ accountId: 'codex-1' });
  assert.equal(noConfirm.ok, false);

  const current = await mgr.removeSlot({ accountId: 'codex-1', confirm: true, currentAccountName: 'codex-1' });
  assert.equal(current.ok, false);
  assert.match(current.error, /현재 라우팅/);

  const lastSlot = await mgr.removeSlot({ accountId: 'codex-1', confirm: true, enabledAccountNames: ['codex-1'] });
  assert.equal(lastSlot.ok, false);
  assert.match(lastSlot.error, /마지막 슬롯/);

  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.equal(saved.accounts.length, 1);
});

test('removeSlot success path: removes from config, confirms reload, logs out home, never deletes home', async () => {
  const home1 = join(HOMES_DIR, 'c_1');
  const home2 = join(HOMES_DIR, 'c_2');
  const accounts = [
    { name: 'codex-1', accountUuid: 'c:1', enabled: true, authFile: join(home1, 'auth.json') },
    { name: 'codex-2', accountUuid: 'c:2', enabled: true, authFile: join(home2, 'auth.json') },
  ];
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [join(home1, 'auth.json'), 'x'],
    [join(home2, 'auth.json'), 'x'],
  ]);
  const rmCalls = [];
  const origRm = fs.rm;
  fs.rm = async p => { rmCalls.push(p); return origRm(p); };

  let logoutEnv = null;
  const spawnImpl = (bin, args, opts) => {
    logoutEnv = opts.env.CODEX_HOME;
    const proc = new FakeProc();
    queueMicrotask(() => proc.emit('close', 0));
    return proc;
  };
  const fetchImpl = makeFakeFetch({
    statusAccounts: [
      { name: 'codex-1', enabled: false, status: 'healthy', inflight: 0 },
      { name: 'codex-2', enabled: true, status: 'healthy', inflight: 0 },
    ],
  });
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });

  const result = await mgr.removeSlot({ accountId: 'codex-1', confirm: true });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'removed');
  assert.equal(logoutEnv, home1);
  assert.equal(rmCalls.includes(home1), false, 'managed home directory must NOT be removed via rm');
  assert.equal(fs.files.has(join(home1, 'auth.json')), true, 'managed home files must NOT be deleted via rm');

  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.deepEqual(saved.accounts.map(a => a.name), ['codex-2']);
});

test('removeSlot rejects invalid authFile (missing, non-absolute, non-auth.json)', async () => {
  const accounts = [
    { name: 'codex-1', accountUuid: 'c:1', enabled: true, authFile: null },
    { name: 'codex-2', accountUuid: 'c:2', enabled: true, authFile: 'relative/path/auth.json' },
    { name: 'codex-3', accountUuid: 'c:3', enabled: true, authFile: join('C:', 'fake', 'auth.txt') },
    { name: 'codex-4', accountUuid: 'c:4', enabled: true, authFile: join(HOMES_DIR, 'c_4', 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)]]);
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl: () => new FakeProc() });

  const r1 = await mgr.removeSlot({ accountId: 'codex-1', confirm: true });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'INVALID_AUTH_FILE');

  const r2 = await mgr.removeSlot({ accountId: 'codex-2', confirm: true });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'INVALID_AUTH_FILE');

  const r3 = await mgr.removeSlot({ accountId: 'codex-3', confirm: true });
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'INVALID_AUTH_FILE');

  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.equal(saved.accounts.length, 4);
});

test('removeSlot reports removed_reload_pending when reload confirmation fails, config change stays applied', async () => {
  const accounts = [
    { name: 'codex-1', accountUuid: 'a:1', enabled: false, authFile: join(HOMES_DIR, 'a_1', 'auth.json') },
    { name: 'codex-2', accountUuid: 'a:2', enabled: true, authFile: join(HOMES_DIR, 'a_2', 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)], [join(HOMES_DIR, 'a_1', 'auth.json'), 'x']]);
  let reloadCount = 0;
  const fetchImpl = async (url, opts) => {
    const urlStr = String(url);
    if (urlStr.includes('/reload')) {
      reloadCount++;
      if (reloadCount === 1) {
        // Step 1 reload succeeds
        return { ok: true, status: 200, json: async () => ({ ok: true, runtime: { config: { revision: 1 } } }) };
      }
      // Step 4 reload fails
      return { ok: false, status: 500, json: async () => ({ ok: false, error: 'network down' }) };
    }
    return makeFakeFetch({
      statusAccounts: [
        { name: 'codex-1', enabled: false, status: 'healthy', inflight: 0 },
        { name: 'codex-2', enabled: true, status: 'healthy', inflight: 0 },
      ],
    })(url, opts);
  };
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => proc.emit('close', 0));
    return proc;
  };
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });

  const result = await mgr.removeSlot({ accountId: 'codex-1', confirm: true });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'removed_reload_pending');

  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.deepEqual(saved.accounts.map(a => a.name), ['codex-2']);
});

test('concurrent removeSlot calls for the same account do not double-process', async () => {
  const accounts = [
    { name: 'codex-1', accountUuid: 'a:1', enabled: true, authFile: join(HOMES_DIR, 'a_1', 'auth.json') },
    { name: 'codex-2', accountUuid: 'a:2', enabled: true, authFile: join(HOMES_DIR, 'a_2', 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)], [join(HOMES_DIR, 'a_1', 'auth.json'), 'x']]);
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => proc.emit('close', 0));
    return proc;
  };
  const fetchImpl = makeFakeFetch({
    statusAccounts: [
      { name: 'codex-1', enabled: false, status: 'healthy', inflight: 0 },
      { name: 'codex-2', enabled: true, status: 'healthy', inflight: 0 },
    ],
  });
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });

  const [a, b] = await Promise.all([
    mgr.removeSlot({ accountId: 'codex-1', confirm: true }),
    mgr.removeSlot({ accountId: 'codex-1', confirm: true }),
  ]);
  const results = [a, b];
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(results.filter(r => !r.ok).length, 1);
});

test('auth cancel before mkdir prevents spawn and leaves no pending home', async () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  let spawnCalled = false;
  const spawnImpl = () => { spawnCalled = true; return new FakeProc(); };
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl });

  const started = mgr.startLogin();
  const cancelled = mgr.cancelLogin(started.slotId);
  assert.equal(cancelled.state, 'cancelled');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(spawnCalled, false);
  assert.ok(![...fs.files.keys()].some(k => k.includes('pending-')));
  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.equal(saved.accounts.length, 0);
});

test('URL parser: only accepts https://auth.openai.com/authorize URL, ignores localhost/informational chunks', async () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  let spawnedProc = null;
  const spawnImpl = (bin, args, opts) => {
    spawnedProc = new FakeProc();
    queueMicrotask(() => {
      spawnedProc.stdout.emit('data', Buffer.from('Visit http://localhost:14551/info for details\n'));
      spawnedProc.stdout.emit('data', Buffer.from('Auth URL: https://auth.openai.com/authorize?code=abc'));
      spawnedProc.stdout.emit('data', Buffer.from('&state=xyz continues\n'));
      fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(validAuthJson()));
      spawnedProc.emit('close', 0);
    });
    return spawnedProc;
  };
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl });
  mgr.startLogin();
  await new Promise(r => setTimeout(r, 20));
  let status;
  for (let i = 0; i < 50; i++) {
    status = mgr.getLoginStatus(null);
    if (status.activeLogin?.state === 'success' || status.activeLogin?.state === 'failed') break;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(status.activeLogin.state, 'success');
  assert.equal(status.activeLogin.loginUrl, 'https://auth.openai.com/authorize?code=abc&state=xyz');
});

test('URL parser: URL at stream-end without trailing whitespace is resolved on close', async () => {
  // Regression for: codex CLI prints auth URL as last output with no trailing newline,
  // causing the lookahead-based streaming regex to never match, leaving loginUrl null.
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  let spawnedProc = null;
  const spawnImpl = (bin, args, opts) => {
    spawnedProc = new FakeProc();
    queueMicrotask(() => {
      // URL is emitted with NO trailing whitespace/newline — streaming regex cannot match.
      spawnedProc.stdout.emit('data', Buffer.from('https://auth.openai.com/authorize?code=notrail&state=end'));
      fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(validAuthJson()));
      spawnedProc.emit('close', 0);
    });
    return spawnedProc;
  };
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl });
  mgr.startLogin();
  await new Promise(r => setTimeout(r, 20));
  let status;
  for (let i = 0; i < 50; i++) {
    status = mgr.getLoginStatus(null);
    if (status.activeLogin?.state === 'success' || status.activeLogin?.state === 'failed') break;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(status.activeLogin.state, 'success');
  assert.equal(status.activeLogin.loginUrl, 'https://auth.openai.com/authorize?code=notrail&state=end');
});

test('old-slot (codex-2) logout invoked via removeSlot using account codexBin override without home rm', async () => {
  const oldHome = join('C:', 'custom', '.codex-2');
  const accounts = [
    { name: 'codex-2', accountUuid: 'c:2', enabled: true, codexBin: join('C:', 'bins', 'codex-v2.exe'), authFile: join(oldHome, 'auth.json') },
    { name: 'codex-1', accountUuid: 'c:1', enabled: true, authFile: join(HOMES_DIR, 'c_1', 'auth.json') },
  ];
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [join(oldHome, 'auth.json'), 'x'],
  ]);
  const rmCalls = [];
  const origRm = fs.rm;
  fs.rm = async p => { rmCalls.push(p); return origRm(p); };

  let usedBin = null;
  let logoutEnv = null;
  const spawnImpl = (bin, args, opts) => {
    usedBin = bin;
    logoutEnv = opts.env.CODEX_HOME;
    const proc = new FakeProc();
    queueMicrotask(() => proc.emit('close', 0));
    return proc;
  };
  const fetchImpl = makeFakeFetch({
    statusAccounts: [
      { name: 'codex-2', enabled: false, status: 'healthy', inflight: 0 },
      { name: 'codex-1', enabled: true, status: 'healthy', inflight: 0 },
    ],
  });
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });

  const result = await mgr.removeSlot({ accountId: 'codex-2', confirm: true });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'removed');
  assert.equal(usedBin, join('C:', 'bins', 'codex-v2.exe'));
  assert.equal(logoutEnv, oldHome);
  assert.equal(rmCalls.includes(oldHome), false, 'old home must not be deleted via rm');
  assert.equal(fs.files.has(join(oldHome, 'auth.json')), true);

  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.deepEqual(saved.accounts.map(a => a.name), ['codex-1']);
});

test('last-active protection: refuses to remove the last usable slot per status', async () => {
  const accounts = [
    { name: 'codex-1', accountUuid: 'a:1', enabled: true, authFile: join(HOMES_DIR, 'a_1', 'auth.json') },
    { name: 'codex-2', accountUuid: 'a:2', enabled: false, authFile: join(HOMES_DIR, 'a_2', 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)]]);
  const fetchImpl = makeFakeFetch({
    statusAccounts: [
      { name: 'codex-1', enabled: true, status: 'healthy', inflight: 0 },
      { name: 'codex-2', enabled: false, status: 'error', inflight: 0 },
    ],
  });
  const mgr = makeManager({ fs, fetchImpl, spawnImpl: () => new FakeProc() });

  const result = await mgr.removeSlot({ accountId: 'codex-1', confirm: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /마지막 슬롯/);
});

test('status unavailable → removeSlot refuses (fail-closed)', async () => {
  const accounts = [
    { name: 'codex-1', accountUuid: 'a:1', enabled: true, authFile: join(HOMES_DIR, 'a_1', 'auth.json') },
    { name: 'codex-2', accountUuid: 'a:2', enabled: true, authFile: join(HOMES_DIR, 'a_2', 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)]]);
  const fetchImpl = makeFakeFetch({ statusOk: false });
  const mgr = makeManager({ fs, fetchImpl, spawnImpl: () => new FakeProc() });

  const result = await mgr.removeSlot({ accountId: 'codex-1', confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STATUS_UNAVAILABLE');
});

test('reload failure after login → state is registered_reload_failed with retry', async () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  const fetchImpl = makeFakeFetch({ reloadOk: false });
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => {
      fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(validAuthJson()));
      proc.emit('close', 0);
    });
    return proc;
  };
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });
  mgr.startLogin();

  let status;
  for (let i = 0; i < 50; i++) {
    status = mgr.getLoginStatus(null);
    if (status.activeLogin?.state === 'registered_reload_failed' || status.activeLogin?.state === 'success') break;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(status.activeLogin.state, 'registered_reload_failed');
  assert.ok(status.activeLogin.account?.name);
});

test('retry after registered_reload_failed succeeds and clears state and lock', async () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  let callCount = 0;
  const fetchImpl = async (url, opts) => {
    const urlStr = String(url);
    if (urlStr.includes('/reload')) {
      callCount++;
      if (callCount === 1) {
        return { ok: false, status: 503, json: async () => ({ ok: false, error: 'reload failed' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, runtime: { config: { revision: 2 } } }) };
    }
    return makeFakeFetch()(url, opts);
  };
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => {
      fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(validAuthJson()));
      proc.emit('close', 0);
    });
    return proc;
  };
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });
  mgr.startLogin();

  let status;
  for (let i = 0; i < 50; i++) {
    status = mgr.getLoginStatus(null);
    if (status.activeLogin?.state === 'registered_reload_failed') break;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(status.activeLogin.state, 'registered_reload_failed');

  const retryResult = await mgr.retrySlot({});
  assert.equal(retryResult.ok, true);
  assert.equal(retryResult.state, 'success');

  const afterRetry = mgr.getLoginStatus(null);
  assert.equal(afterRetry.activeLogin?.state, 'success');

  // Lock should be released: another login or remove can start
  const dStatus = await mgr.getDurableStatus();
  assert.equal(dStatus.registeredReloadFailed.length, 0);
});

test('logout failure during removeSlot → retryable error, durable state persisted', async () => {
  const managedHome = join(HOMES_DIR, 'a_1');
  const accounts = [
    { name: 'codex-1', accountUuid: 'a:1', enabled: true, authFile: join(managedHome, 'auth.json') },
    { name: 'codex-2', accountUuid: 'a:2', enabled: true, authFile: join(HOMES_DIR, 'a_2', 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)], [join(managedHome, 'auth.json'), 'x']]);
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => proc.emit('close', 1));
    return proc;
  };
  const fetchImpl = makeFakeFetch({
    statusAccounts: [
      { name: 'codex-1', enabled: false, status: 'healthy', inflight: 0 },
      { name: 'codex-2', enabled: true, status: 'healthy', inflight: 0 },
    ],
  });
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });

  const result = await mgr.removeSlot({ accountId: 'codex-1', confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LOGOUT_FAILED');
  assert.equal(result.retryable, true);

  const durableStatus = await mgr.getDurableStatus();
  assert.ok(durableStatus.pendingRemovals.some(r => r.stage === 'logout_failed'));
});

test('reload failure during disable step → retryable disabled_reload_failed state', async () => {
  const managedHome = join(HOMES_DIR, 'a_1');
  const accounts = [
    { name: 'codex-1', accountUuid: 'a:1', enabled: true, authFile: join(managedHome, 'auth.json') },
    { name: 'codex-2', accountUuid: 'a:2', enabled: true, authFile: join(HOMES_DIR, 'a_2', 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)], [join(managedHome, 'auth.json'), 'x']]);
  const fetchImpl = makeFakeFetch({ reloadOk: false });
  const mgr = makeManager({ fs, fetchImpl, spawnImpl: () => new FakeProc() });

  const result = await mgr.removeSlot({ accountId: 'codex-1', confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'RELOAD_FAILED');
  assert.equal(result.state, 'disabled_reload_failed');
  assert.equal(result.retryable, true);

  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  const acct = saved.accounts.find(a => a.name === 'codex-1');
  assert.ok(acct);
  assert.equal(acct.enabled, false);
});

test('retry of disabled_reload_failed re-runs removeSlot from current state', async () => {
  const managedHome = join(HOMES_DIR, 'a_1');
  const fs = makeFs([
    [CONFIG_PATH, baseConfig([
      { name: 'codex-1', accountUuid: 'a:1', enabled: true, authFile: join(managedHome, 'auth.json') },
      { name: 'codex-2', accountUuid: 'a:2', enabled: true, authFile: join(HOMES_DIR, 'a_2', 'auth.json') },
    ])],
    [join(managedHome, 'auth.json'), 'x'],
  ]);
  let failReload = true;
  const fetchImpl = async (url, opts) => {
    const urlStr = String(url);
    if (urlStr.includes('/reload')) {
      if (failReload) return { ok: false, status: 503, json: async () => ({ ok: false, error: 'reload fail' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, runtime: { config: { revision: 2 } } }) };
    }
    return makeFakeFetch({
      statusAccounts: [
        { name: 'codex-1', enabled: false, status: 'healthy', inflight: 0 },
        { name: 'codex-2', enabled: true, status: 'healthy', inflight: 0 },
      ],
    })(url, opts);
  };
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => proc.emit('close', 0));
    return proc;
  };
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });

  const fail = await mgr.removeSlot({ accountId: 'codex-1', confirm: true });
  assert.equal(fail.code, 'RELOAD_FAILED');

  failReload = false;
  const retry = await mgr.retrySlot({ accountId: 'codex-1' });
  assert.equal(retry.ok, true);
  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.ok(!saved.accounts.find(a => a.name === 'codex-1'));
});

test('retry of removed_reload_pending succeeds without config entry', async () => {
  const accounts = [
    { name: 'codex-2', accountUuid: 'c:2', enabled: true, authFile: join(HOMES_DIR, 'c_2', 'auth.json') },
  ];
  const dState = {
    pendingRemovals: {
      'codex-1': { accountId: 'codex-1', stage: 'removed_reload_pending', error: 'previous reload error', updatedAt: Date.now() },
    },
  };
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [join(HOMES_DIR, '.slot-state.json'), JSON.stringify(dState)],
  ]);
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch({ reloadOk: true }), spawnImpl: () => new FakeProc() });

  const result = await mgr.retrySlot({ accountId: 'codex-1' });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'removed');
  assert.equal(result.accountId, 'codex-1');

  const status = await mgr.getDurableStatus();
  assert.equal(status.pendingRemovals.length, 0);
});

test('enabledfalse-but-liveenabled retry 거절: refuses removal when target is only live usable account', async () => {
  const home1 = join(HOMES_DIR, 'c_1');
  const home2 = join(HOMES_DIR, 'c_2');
  const accounts = [
    { name: 'codex-1', accountUuid: 'c:1', enabled: false, authFile: join(home1, 'auth.json') },
    { name: 'codex-2', accountUuid: 'c:2', enabled: true, authFile: join(home2, 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)], [join(home1, 'auth.json'), 'x']]);
  const fetchImpl = makeFakeFetch({
    statusAccounts: [
      { name: 'codex-1', enabled: true, status: 'healthy', inflight: 0 },
      { name: 'codex-2', enabled: true, status: 'exhausted', inflight: 0 },
    ],
  });
  const mgr = makeManager({ fs, fetchImpl, spawnImpl: () => new FakeProc() });

  const result = await mgr.removeSlot({ accountId: 'codex-1', confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LAST_SLOT');
  assert.match(result.error, /마지막 슬롯/);
});

test('drain requires both target enabled===false and finite inflight===0', async () => {
  const home1 = join(HOMES_DIR, 'c_1');
  const accounts = [
    { name: 'codex-1', accountUuid: 'c:1', enabled: true, authFile: join(home1, 'auth.json') },
    { name: 'codex-2', accountUuid: 'c:2', enabled: true, authFile: join(HOMES_DIR, 'c_2', 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)], [join(home1, 'auth.json'), 'x']]);
  const fetchImpl = makeFakeFetch({
    statusAccounts: [
      { name: 'codex-1', enabled: false, status: 'healthy', inflight: 2 },
      { name: 'codex-2', enabled: true, status: 'healthy', inflight: 0 },
    ],
  });
  const mgr = makeManager({
    fs,
    fetchImpl,
    spawnImpl: () => new FakeProc(),
    extra: { drainTimeoutMs: 30, drainPollIntervalMs: 5 },
  });

  const result = await mgr.removeSlot({ accountId: 'codex-1', confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DRAIN_TIMEOUT');
  assert.equal(result.state, 'drain_timeout');
});

test('5+ slots: login assigns sequential codex-N names with no gaps', async () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  const fetchImpl = makeFakeFetch();
  const names = [];

  for (let i = 1; i <= 5; i++) {
    const accountId = `acct-${i}`;
    const userId = `user-${i}`;
    const spawnImpl = (bin, args, opts) => {
      const proc = new FakeProc();
      queueMicrotask(() => {
        fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(validAuthJson({ accountId, userId })));
        proc.emit('close', 0);
      });
      return proc;
    };
    const adapter = makeInMemoryAdapter(fs, CONFIG_PATH);
    const mgr = createSlotManager({
      configPath: CONFIG_PATH,
      homesDir: HOMES_DIR,
      readFile: fs.readFile, writeFile: fs.writeFile,
      mkdir: fs.mkdir, rm: fs.rm, rename: fs.rename,
      fetchFn: fetchImpl, spawnFn: spawnImpl,
      adapter,
    });
    mgr.startLogin();
    let status;
    for (let j = 0; j < 50; j++) {
      status = mgr.getLoginStatus(null);
      if (status.activeLogin?.state === 'success' || status.activeLogin?.state === 'failed') break;
      await new Promise(r => setTimeout(r, 5));
    }
    assert.equal(status.activeLogin.state, 'success', `slot ${i} login failed`);
    names.push(status.activeLogin.account.name);
  }

  assert.deepEqual(names, ['codex-1', 'codex-2', 'codex-3', 'codex-4', 'codex-5']);
  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.equal(saved.accounts.length, 5);
  assert.ok(saved.accounts.every(a => a.provider === 'codex'));
  assert.ok(saved.accounts.every(a => typeof a.authFile === 'string' && a.authFile.startsWith(HOMES_DIR)));
});

test('protected .codex home is explicitly refused with PROTECTED_ACCOUNT, not silent skip', async () => {
  const pFile = join('C:', 'Users', 'testuser', '.codex', 'auth.json');
  const accounts = [
    { name: 'codex-shared', accountUuid: 's:1', enabled: true, authFile: pFile },
    { name: 'codex-1', accountUuid: 'a:1', enabled: true, authFile: join(HOMES_DIR, 'a_1', 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)]]);
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl: () => new FakeProc() });

  const result = await mgr.removeSlot({ accountId: 'codex-shared', confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'PROTECTED_ACCOUNT');
  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.equal(saved.accounts.length, 2);
});

test('login timeout transitions to failed, not to success on late close', async () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  let timedOutProc = null;
  const spawnImpl = () => {
    timedOutProc = new FakeProc();
    return timedOutProc;
  };
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl, extra: { loginTimeoutMs: 20 } });
  mgr.startLogin();
  await new Promise(r => setTimeout(r, 60));
  const status = mgr.getLoginStatus(null);
  assert.equal(status.activeLogin?.state, 'failed');
  assert.match(status.activeLogin.error, /시간/);

  if (timedOutProc) timedOutProc.emit('close', 0);
  await new Promise(r => setTimeout(r, 10));
  const afterClose = mgr.getLoginStatus(null);
  assert.equal(afterClose.activeLogin?.state, 'failed');
});

test('close() during active login kills process and waits before releasing', async () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  const proc = new FakeProc();
  proc.kill = function() {
    this.killed = true;
    setTimeout(() => { this.emit('close', 1); }, 10);
  };
  const spawnImpl = () => proc;
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl });
  mgr.startLogin();
  await new Promise(r => setTimeout(r, 5));
  await mgr.close();
  assert.equal(proc.killed, true);
});

test('cancelled child close race prevents concurrent spawn until child actually exits', async () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  let procCloseFired = false;
  const proc = new FakeProc();
  proc.kill = function() {
    this.killed = true;
    setTimeout(() => {
      procCloseFired = true;
      this.emit('close', 1);
    }, 25);
  };
  const spawnImpl = () => proc;
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl });

  const started = mgr.startLogin();
  await new Promise(r => setTimeout(r, 5));

  const cancelled = mgr.cancelLogin(started.slotId);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(procCloseFired, false, 'process close has not fired yet');

  assert.throws(() => mgr.startLogin(), err => err instanceof SlotError && (err.code === 'LOGIN_IN_PROGRESS' || err.code === 'OP_IN_PROGRESS'));

  await new Promise(r => setTimeout(r, 35));
  assert.equal(procCloseFired, true);

  const nextLogin = mgr.startLogin();
  assert.equal(nextLogin.state, 'starting');
});

test('multioperations locks: concurrent retry and removeSlot cannot overlap', async () => {
  const accounts = [
    { name: 'codex-1', accountUuid: 'c:1', enabled: true, authFile: join(HOMES_DIR, 'c_1', 'auth.json') },
    { name: 'codex-2', accountUuid: 'c:2', enabled: true, authFile: join(HOMES_DIR, 'c_2', 'auth.json') },
  ];
  const dState = {
    pendingRemovals: {
      'codex-1': { accountId: 'codex-1', stage: 'removed_reload_pending', error: 'err', updatedAt: Date.now() },
    },
  };
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [join(HOMES_DIR, '.slot-state.json'), JSON.stringify(dState)],
  ]);
  const fetchImpl = async (url, opts) => {
    await new Promise(r => setTimeout(r, 20));
    return makeFakeFetch()(url, opts);
  };
  const mgr = makeManager({ fs, fetchImpl, spawnImpl: () => new FakeProc() });

  const [res1, res2] = await Promise.all([
    mgr.retrySlot({ accountId: 'codex-1' }),
    mgr.removeSlot({ accountId: 'codex-2', confirm: true }),
  ]);
  const results = [res1, res2];
  assert.equal(results.some(r => r.ok), true);
  assert.equal(results.some(r => !r.ok && r.code === 'OP_IN_PROGRESS'), true);
});

// ────────────────────────────────────────────────────────
// startRelogin tests
// ────────────────────────────────────────────────────────

test('startRelogin success: pending auth.json replaces target, backup created, reload called', async () => {
  const targetHome = join(HOMES_DIR, 'acct_1');
  const targetAuthFile = join(targetHome, 'auth.json');
  const originalAuthContent = JSON.stringify(validAuthJson({ accountId: 'acct-1', userId: 'user-1' }));
  const accounts = [
    {
      name: 'codex-2', accountId: 'acct-1', accountUuid: 'acct-1:user-1', userId: 'user-1',
      enabled: true, authFile: targetAuthFile,
    },
  ];
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [targetAuthFile, originalAuthContent],
  ]);

  let reloadCalled = false;
  const fetchImpl = makeFakeFetch({ onReload: () => { reloadCalled = true; } });
  const newAuthJson = validAuthJson({ accountId: 'acct-1', userId: 'user-1' });
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => {
      proc.stdout.emit('data', Buffer.from('https://auth.openai.com/authorize?x=1\n'));
      fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(newAuthJson));
      proc.emit('close', 0);
    });
    return proc;
  };
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });

  const started = mgr.startRelogin('codex-2');
  assert.equal(started.state, 'starting');

  let status;
  for (let i = 0; i < 80; i++) {
    status = mgr.getLoginStatus(started.slotId);
    if (status.state === 'success' || status.state === 'failed') break;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(status.state, 'success', `expected success, got ${status.state}: ${status.error}`);
  assert.equal(reloadCalled, true, 'reload must be called');

  // Verify target auth.json was replaced (content is new auth)
  const replacedContent = fs.files.get(targetAuthFile);
  assert.ok(replacedContent, 'target auth.json must exist after relogin');
  const replacedParsed = JSON.parse(replacedContent);
  assert.deepEqual(replacedParsed, newAuthJson, 'target auth.json must contain new credentials');

  // Verify backup was created
  const bakFiles = [...fs.files.keys()].filter(k => k.startsWith(targetHome) && k.includes('auth.json.bak-'));
  assert.equal(bakFiles.length, 1, 'exactly one backup file must be created');
  const bakContent = fs.files.get(bakFiles[0]);
  assert.equal(bakContent, originalAuthContent, 'backup must contain original auth.json content');

  // Verify pending dir was cleaned up
  assert.ok(![...fs.files.keys()].some(k => k.includes('pending-')), 'pending dir must be cleaned up');
});

test('startRelogin IDENTITY_MISMATCH: wrong accountUuid → target auth.json unchanged', async () => {
  const targetHome = join(HOMES_DIR, 'acct_1');
  const targetAuthFile = join(targetHome, 'auth.json');
  const originalAuth = JSON.stringify(validAuthJson({ accountId: 'acct-1', userId: 'user-1' }));
  const accounts = [
    {
      name: 'codex-2', accountId: 'acct-1', accountUuid: 'acct-1:user-1',
      enabled: true, authFile: targetAuthFile,
    },
  ];
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [targetAuthFile, originalAuth],
  ]);
  // Spawn writes a DIFFERENT identity (acct-99/user-99)
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => {
      fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(validAuthJson({ accountId: 'acct-99', userId: 'user-99' })));
      proc.emit('close', 0);
    });
    return proc;
  };
  let reloadCalled = false;
  const fetchImpl = makeFakeFetch({ onReload: () => { reloadCalled = true; } });
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });

  const started = mgr.startRelogin('codex-2');
  let status;
  for (let i = 0; i < 80; i++) {
    status = mgr.getLoginStatus(started.slotId);
    if (status.state === 'success' || status.state === 'failed') break;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(status.state, 'failed');
  assert.match(status.error, /IDENTITY_MISMATCH/);
  assert.equal(reloadCalled, false, 'reload must NOT be called on mismatch');

  // Target auth.json must be unchanged
  assert.equal(fs.files.get(targetAuthFile), originalAuth, 'target auth.json must be unchanged on IDENTITY_MISMATCH');
  // No backup created
  const bakFiles = [...fs.files.keys()].filter(k => k.includes('auth.json.bak-'));
  assert.equal(bakFiles.length, 0, 'no backup on IDENTITY_MISMATCH');
});

test('startRelogin DUPLICATE_IDENTITY: new creds match other account → target auth.json unchanged', async () => {
  const targetHome = join(HOMES_DIR, 'acct_2');
  const targetAuthFile = join(targetHome, 'auth.json');
  // Target has NO stored identifiers — so identity mismatch check compares with current auth.json
  const currentTargetAuth = validAuthJson({ accountId: 'acct-2', userId: 'user-2' });
  const originalAuth = JSON.stringify(currentTargetAuth);
  const accounts = [
    {
      name: 'codex-1', accountId: 'acct-1', accountUuid: 'acct-1:user-1',
      enabled: true, authFile: join(HOMES_DIR, 'acct_1', 'auth.json'),
    },
    {
      // codex-2 has no stored accountId/accountUuid — so identity check falls to current auth.json comparison
      name: 'codex-2',
      enabled: true, authFile: targetAuthFile,
    },
  ];
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [targetAuthFile, originalAuth],
  ]);
  // Spawn returns acct-2:user-2 (same as current target auth.json → identity check passes)
  // BUT acct-2:user-2 also matches codex-1 (we override codex-1 to have same accountUuid)
  // Actually easier: spawn returns acct-1:user-1 which does NOT match current target (acct-2:user-2)
  // That still triggers identity mismatch.
  // Correct approach: spawn returns same identity as current target auth.json (acct-2/user-2)
  // but that identity's accountUuid matches codex-1 in config.
  // Override codex-1's accountUuid to match what spawn returns.
  const newAuthJson = validAuthJson({ accountId: 'acct-2', userId: 'user-2' }); // same as target current
  const accounts2 = [
    {
      // codex-1 has same accountUuid as what spawn will return
      name: 'codex-1', accountId: 'acct-2', accountUuid: 'acct-2:user-2',
      enabled: true, authFile: join(HOMES_DIR, 'acct_1', 'auth.json'),
    },
    {
      name: 'codex-2',
      enabled: true, authFile: targetAuthFile,
    },
  ];
  const fs2 = makeFs([
    [CONFIG_PATH, baseConfig(accounts2)],
    [targetAuthFile, originalAuth],
  ]);
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => {
      fs2.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(newAuthJson));
      proc.emit('close', 0);
    });
    return proc;
  };
  const mgr = makeManager({ fs: fs2, fetchImpl: makeFakeFetch(), spawnImpl });

  const started = mgr.startRelogin('codex-2');
  let status;
  for (let i = 0; i < 80; i++) {
    status = mgr.getLoginStatus(started.slotId);
    if (status.state === 'success' || status.state === 'failed') break;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(status.state, 'failed');
  assert.match(status.error, /DUPLICATE_IDENTITY/);

  // Target unchanged
  assert.equal(fs2.files.get(targetAuthFile), originalAuth, 'target auth.json must be unchanged on DUPLICATE_IDENTITY');
});


test('startRelogin cancel: target auth.json unchanged, pending dir cleaned', async () => {
  const targetHome = join(HOMES_DIR, 'acct_1');
  const targetAuthFile = join(targetHome, 'auth.json');
  const originalAuth = JSON.stringify(validAuthJson({ accountId: 'acct-1', userId: 'user-1' }));
  const accounts = [
    {
      name: 'codex-2', accountId: 'acct-1', accountUuid: 'acct-1:user-1',
      enabled: true, authFile: targetAuthFile,
    },
  ];
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [targetAuthFile, originalAuth],
  ]);
  let killedProc = null;
  const spawnImpl = () => {
    killedProc = new FakeProc();
    return killedProc;
  };
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl });

  const started = mgr.startRelogin('codex-2');
  // Wait for awaiting_auth state
  for (let i = 0; i < 30; i++) {
    const s = mgr.getLoginStatus(started.slotId);
    if (s.state === 'awaiting_auth') break;
    await new Promise(r => setTimeout(r, 5));
  }
  mgr.cancelLogin(started.slotId);
  await new Promise(r => setTimeout(r, 30));

  // Target auth.json must be unchanged
  assert.equal(fs.files.get(targetAuthFile), originalAuth, 'target auth.json must be unchanged after cancel');
  // Pending dir cleaned
  assert.ok(![...fs.files.keys()].some(k => k.includes('pending-')), 'pending dir must be cleaned after cancel');
});

test('startRelogin reload failure → relogin_reload_failed → retry succeeds', async () => {
  const targetHome = join(HOMES_DIR, 'acct_1');
  const targetAuthFile = join(targetHome, 'auth.json');
  const originalAuth = JSON.stringify(validAuthJson({ accountId: 'acct-1', userId: 'user-1' }));
  const accounts = [
    {
      name: 'codex-2', accountId: 'acct-1', accountUuid: 'acct-1:user-1',
      enabled: true, authFile: targetAuthFile,
    },
  ];
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [targetAuthFile, originalAuth],
  ]);
  let reloadCount = 0;
  const fetchImpl = async (url, opts) => {
    const urlStr = String(url);
    if (urlStr.includes('/reload')) {
      reloadCount++;
      if (reloadCount === 1) return { ok: false, status: 503, json: async () => ({ ok: false, error: 'reload fail' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, runtime: { config: { revision: 2 } } }) };
    }
    return makeFakeFetch()(url, opts);
  };
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => {
      fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(validAuthJson({ accountId: 'acct-1', userId: 'user-1' })));
      proc.emit('close', 0);
    });
    return proc;
  };
  const mgr = makeManager({ fs, fetchImpl, spawnImpl });
  mgr.startRelogin('codex-2');

  let status;
  for (let i = 0; i < 80; i++) {
    status = mgr.getLoginStatus(null);
    if (status.activeLogin?.state === 'relogin_reload_failed' || status.activeLogin?.state === 'success') break;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(status.activeLogin?.state, 'relogin_reload_failed', 'must reach relogin_reload_failed state');

  // Check durable state
  const durable = await mgr.getDurableStatus();
  assert.equal(durable.reloginReloadFailed.length, 1, 'reloginReloadFailed must be persisted');
  assert.equal(durable.reloginReloadFailed[0].accountId, 'codex-2');

  // Retry
  const retryResult = await mgr.retrySlot({ accountId: 'codex-2' });
  assert.equal(retryResult.ok, true);
  assert.equal(retryResult.state, 'success');

  // Lock released
  const afterRetry = await mgr.getDurableStatus();
  assert.equal(afterRetry.reloginReloadFailed.length, 0);
});

test('startRelogin PROTECTED_ACCOUNT: .codex home cannot be relogined', async () => {
  const protectedFile = join('C:', 'Users', 'testuser', '.codex', 'auth.json');
  const accounts = [
    { name: 'codex-shared', accountUuid: 's:1', enabled: true, authFile: protectedFile },
    { name: 'codex-1', accountUuid: 'a:1', enabled: true, authFile: join(HOMES_DIR, 'a_1', 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)]]);
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl: () => new FakeProc() });

  const started = mgr.startRelogin('codex-shared');
  let status;
  for (let i = 0; i < 50; i++) {
    status = mgr.getLoginStatus(started.slotId);
    if (status.state === 'failed') break;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(status.state, 'failed');
  assert.match(status.error, /공용|PROTECTED/i);

  // Config unchanged
  const saved = JSON.parse(fs.files.get(CONFIG_PATH));
  assert.equal(saved.accounts.length, 2);
});

test('startRelogin rejects when another operation is in progress', async () => {
  const targetHome = join(HOMES_DIR, 'acct_1');
  const accounts = [
    { name: 'codex-2', accountId: 'acct-1', accountUuid: 'acct-1:user-1', enabled: true, authFile: join(targetHome, 'auth.json') },
  ];
  const fs = makeFs([[CONFIG_PATH, baseConfig(accounts)]]);
  const spawnImpl = () => new FakeProc();
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl });

  mgr.startLogin(); // occupies currentOperation
  assert.throws(
    () => mgr.startRelogin('codex-2'),
    err => err instanceof SlotError && (err.code === 'OP_IN_PROGRESS' || err.code === 'LOGIN_IN_PROGRESS')
  );
});

test('startRelogin account not found → immediate failed state', async () => {
  const fs = makeFs([[CONFIG_PATH, baseConfig([])]]);
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl: () => new FakeProc() });

  const started = mgr.startRelogin('codex-nonexistent');
  let status;
  for (let i = 0; i < 50; i++) {
    status = mgr.getLoginStatus(started.slotId);
    if (status.state === 'failed') break;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(status.state, 'failed');
  assert.match(status.error, /찾을 수 없습니다/);
});

test('startRelogin REMOVAL_PENDING: pendingRemovals account refuses relogin, spawn 0, target auth.json unchanged', async () => {
  const targetHome = join(HOMES_DIR, 'acct_2');
  const targetAuthFile = join(targetHome, 'auth.json');
  const originalAuthContent = JSON.stringify(validAuthJson({ accountId: 'acct-2', userId: 'user-2' }));
  const accounts = [
    {
      name: 'codex-2', accountId: 'acct-2', accountUuid: 'acct-2:user-2', userId: 'user-2',
      enabled: true, authFile: targetAuthFile,
    },
  ];
  const dState = {
    pendingRemovals: {
      'codex-2': { accountId: 'codex-2', stage: 'logout_failed', updatedAt: Date.now() },
    },
  };
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [targetAuthFile, originalAuthContent],
    [join(HOMES_DIR, '.slot-state.json'), JSON.stringify(dState)],
  ]);

  let spawnCalls = 0;
  const spawnImpl = () => {
    spawnCalls++;
    return new FakeProc();
  };
  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl });

  const started = mgr.startRelogin('codex-2');
  let status;
  for (let i = 0; i < 50; i++) {
    status = mgr.getLoginStatus(started.slotId);
    if (status.state === 'failed') break;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(status.state, 'failed');
  assert.equal(status.errorCode, 'REMOVAL_PENDING');
  assert.match(status.error, /REMOVAL_PENDING/);
  assert.equal(spawnCalls, 0, 'spawn must not be called when removal is pending');
  assert.equal(fs.files.get(targetAuthFile), originalAuthContent, 'target auth.json must be unchanged');
});

test('startRelogin race: DUPLICATE_IDENTITY caught inside atomicConfigUpdate lock, target auth.json unchanged, no bak', async () => {
  const targetHome = join(HOMES_DIR, 'acct_2');
  const targetAuthFile = join(targetHome, 'auth.json');
  const originalAuthContent = JSON.stringify(validAuthJson({ accountId: 'acct-2', userId: 'user-2' }));
  const accounts = [
    {
      name: 'codex-2', accountId: 'acct-2', accountUuid: 'acct-2:user-2', userId: 'user-2',
      enabled: true, authFile: targetAuthFile,
    },
  ];
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [targetAuthFile, originalAuthContent],
  ]);

  const newAuthJson = validAuthJson({ accountId: 'acct-2', userId: 'user-2' });
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => {
      fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(newAuthJson));
      proc.emit('close', 0);
    });
    return proc;
  };

  const baseAdapter = makeInMemoryAdapter(fs, CONFIG_PATH);
  const customAdapter = {
    ...baseAdapter,
    atomicConfigUpdate: async (mutate) => {
      return baseAdapter.atomicConfigUpdate(async (cfg) => {
        // Another account with same identity entered config right before lock was acquired
        cfg.accounts.push({
          name: 'codex-1',
          accountId: 'acct-2',
          accountUuid: 'acct-2:user-2',
          userId: 'user-2',
          enabled: true,
          authFile: join(HOMES_DIR, 'acct_1', 'auth.json'),
        });
        return mutate(cfg);
      });
    },
  };

  const mgr = makeManager({ fs, fetchImpl: makeFakeFetch(), spawnImpl, extra: { adapter: customAdapter } });

  const started = mgr.startRelogin('codex-2');
  let status;
  for (let i = 0; i < 80; i++) {
    status = mgr.getLoginStatus(started.slotId);
    if (status.state === 'failed' || status.state === 'success') break;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(status.state, 'failed');
  assert.equal(status.errorCode, 'DUPLICATE_IDENTITY');
  assert.match(status.error, /DUPLICATE_IDENTITY/);

  // Target auth.json must be unchanged
  assert.equal(fs.files.get(targetAuthFile), originalAuthContent, 'target auth.json must be unchanged on DUPLICATE_IDENTITY');

  // No backup file created
  const bakFiles = [...fs.files.keys()].filter(k => k.includes('auth.json.bak-'));
  assert.equal(bakFiles.length, 0, 'no backup file must be created on DUPLICATE_IDENTITY');
});

test('deadlock reproduction: codex-2 reload 503 does not block codex-3 relogin, codex-3 reload 200 clears reload-failed', async () => {
  const targetHome2 = join(HOMES_DIR, 'acct_2');
  const targetAuthFile2 = join(targetHome2, 'auth.json');
  const originalAuth2 = JSON.stringify(validAuthJson({ accountId: 'acct-2', userId: 'user-2' }));

  const targetHome3 = join(HOMES_DIR, 'acct_3');
  const targetAuthFile3 = join(targetHome3, 'auth.json');
  const originalAuth3 = JSON.stringify(validAuthJson({ accountId: 'acct-3', userId: 'user-3' }));

  const accounts = [
    { name: 'codex-2', accountId: 'acct-2', accountUuid: 'acct-2:user-2', enabled: true, authFile: targetAuthFile2 },
    { name: 'codex-3', accountId: 'acct-3', accountUuid: 'acct-3:user-3', enabled: true, authFile: targetAuthFile3 },
  ];
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [targetAuthFile2, originalAuth2],
    [targetAuthFile3, originalAuth3],
  ]);

  let reloadCount = 0;
  const fetchImpl = async (url, opts) => {
    const urlStr = String(url);
    if (urlStr.includes('/reload')) {
      reloadCount++;
      if (reloadCount === 1) {
        return { ok: false, status: 503, json: async () => ({ ok: false, error: 'reload 503' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, runtime: { config: { revision: reloadCount } } }) };
    }
    return makeFakeFetch()(url, opts);
  };

  let currentTarget = null;
  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => {
      if (currentTarget === 'codex-2') {
        fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(validAuthJson({ accountId: 'acct-2', userId: 'user-2' })));
      } else if (currentTarget === 'codex-3') {
        fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(validAuthJson({ accountId: 'acct-3', userId: 'user-3' })));
      }
      proc.emit('close', 0);
    });
    return proc;
  };

  const mgr = makeManager({ fs, fetchImpl, spawnImpl });

  // 1. codex-2 startRelogin
  currentTarget = 'codex-2';
  const started2 = mgr.startRelogin('codex-2');
  assert.equal(started2.state, 'starting');

  let status2;
  for (let i = 0; i < 80; i++) {
    status2 = mgr.getLoginStatus(started2.slotId);
    if (status2.state === 'relogin_reload_failed' || status2.state === 'failed' || status2.state === 'success') break;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(status2.state, 'relogin_reload_failed', 'codex-2 must end in relogin_reload_failed');

  // 2. Immediately start codex-3 startRelogin
  currentTarget = 'codex-3';
  const started3 = mgr.startRelogin('codex-3');
  assert.equal(started3.state, 'starting', 'codex-3 relogin must start without OP_IN_PROGRESS or LOGIN_IN_PROGRESS');

  let status3;
  for (let i = 0; i < 80; i++) {
    status3 = mgr.getLoginStatus(started3.slotId);
    if (status3.state === 'success' || status3.state === 'failed') break;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(status3.state, 'success', 'codex-3 relogin must succeed');

  // 3. Check durable state: all reload-failed lists must be empty
  const durable = await mgr.getDurableStatus();
  assert.equal(durable.reloginReloadFailed.length, 0, 'reloginReloadFailed must be empty after reload 200');
  assert.equal(durable.registeredReloadFailed.length, 0, 'registeredReloadFailed must be empty after reload 200');
});

test('getSlotIdentities correctly determines ok, mismatch, unknown with no tokens/uuid/accountId in serialized JSON and isolated file errors', async () => {
  const file1 = join(HOMES_DIR, 'acct_1', 'auth.json');
  const file2 = join(HOMES_DIR, 'acct_2', 'auth.json');
  const file3 = join(HOMES_DIR, 'acct_3', 'auth.json');
  const file4 = join(HOMES_DIR, 'acct_4', 'auth.json');

  const auth1 = JSON.stringify({
    tokens: {
      access_token: fakeJwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'SECRET_ACCOUNT_ID_1', chatgpt_user_id: 'SECRET_USER_1', chatgpt_plan_type: 'plus' }, exp: 9999999999 }),
      refresh_token: 'MOCK_REF_1',
      id_token: fakeJwt({ email: 'user1@example.com' }),
    },
  });

  const auth2 = JSON.stringify({
    tokens: {
      access_token: fakeJwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'SECRET_ACCOUNT_ID_2', chatgpt_user_id: 'SECRET_USER_2', chatgpt_plan_type: 'plus' }, exp: 9999999999 }),
      refresh_token: 'MOCK_REF_2',
      id_token: fakeJwt({ email: 'different@example.com' }),
    },
  });

  const auth4 = JSON.stringify({
    tokens: {
      access_token: fakeJwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'SECRET_ACCOUNT_ID_4', chatgpt_user_id: 'SECRET_USER_4', chatgpt_plan_type: 'plus' }, exp: 9999999999 }),
      refresh_token: 'MOCK_REF_4',
      id_token: fakeJwt({ email: 'user4@example.com' }),
    },
  });

  const accounts = [
    { name: 'codex-1', email: 'user1@example.com', accountUuid: 'SECRET_ACCOUNT_ID_1:SECRET_USER_1', authFile: file1 },
    { name: 'codex-2', email: 'user2@example.com', accountUuid: 'EXPECTED_UUID_2', authFile: file2 },
    { name: 'codex-3', email: 'user3@example.com', accountUuid: 'EXPECTED_UUID_3', authFile: file3 }, // file3 will be broken JSON
    { name: 'codex-4', email: 'user4@example.com', authFile: file4 }, // no accountUuid in config, email match
  ];

  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [file1, auth1],
    [file2, auth2],
    [file3, 'NOT_VALID_JSON{{{'], // corrupted file
    [file4, auth4],
  ]);

  const mgr = makeManager({ fs });
  const identities = await mgr.getSlotIdentities();

  assert.equal(identities.length, 4);

  // 1. codex-1: ok
  assert.equal(identities[0].name, 'codex-1');
  assert.equal(identities[0].expectedEmail, 'user1@example.com');
  assert.equal(identities[0].loggedInEmail, 'user1@example.com');
  assert.equal(identities[0].match, 'ok');

  // 2. codex-2: mismatch (accountUuid in file does not match EXPECTED_UUID_2)
  assert.equal(identities[1].name, 'codex-2');
  assert.equal(identities[1].expectedEmail, 'user2@example.com');
  assert.equal(identities[1].loggedInEmail, 'different@example.com');
  assert.equal(identities[1].match, 'mismatch');

  // 3. codex-3: unknown (corrupted file is isolated, does not affect others)
  assert.equal(identities[2].name, 'codex-3');
  assert.equal(identities[2].expectedEmail, 'user3@example.com');
  assert.equal(identities[2].loggedInEmail, null);
  assert.equal(identities[2].match, 'unknown');

  // 4. codex-4: ok (email match when no accountUuid in config)
  assert.equal(identities[3].name, 'codex-4');
  assert.equal(identities[3].expectedEmail, 'user4@example.com');
  assert.equal(identities[3].loggedInEmail, 'user4@example.com');
  assert.equal(identities[3].match, 'ok');

  // String serialization check: MUST NOT contain any token, uuid, or accountId strings
  const serialized = JSON.stringify(identities);
  assert.equal(serialized.includes('MOCK_REF_1'), false, 'must not leak refresh token');
  assert.equal(serialized.includes('MOCK_REF_2'), false, 'must not leak refresh token');
  assert.equal(serialized.includes('SECRET_ACCOUNT_ID_1'), false, 'must not leak accountId');
  assert.equal(serialized.includes('SECRET_ACCOUNT_ID_2'), false, 'must not leak accountId');
  assert.equal(serialized.includes('SECRET_USER_1'), false, 'must not leak userId/uuid');
  assert.equal(serialized.includes('EXPECTED_UUID_2'), false, 'must not leak config accountUuid');
  assert.equal(serialized.includes('EXPECTED_UUID_3'), false, 'must not leak config accountUuid');
});

test('cancelLogin after file replacement commit does not overwrite state to cancelled', async () => {
  const targetHome = join(HOMES_DIR, 'acct_commit');
  const targetAuthFile = join(targetHome, 'auth.json');
  const originalAuth = JSON.stringify(validAuthJson({ accountId: 'acct-commit', userId: 'user-commit' }));
  const accounts = [
    { name: 'codex-2', accountId: 'acct-commit', accountUuid: 'acct-commit:user-commit', enabled: true, authFile: targetAuthFile },
  ];
  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [targetAuthFile, originalAuth],
  ]);

  let resolveReload = null;
  const reloadPromise = new Promise(r => { resolveReload = r; });
  const fetchImpl = async (url, opts) => {
    const urlStr = String(url);
    if (urlStr.includes('/reload')) {
      await reloadPromise;
      return { ok: true, status: 200, json: async () => ({ ok: true, runtime: { config: { revision: 10 } } }) };
    }
    return makeFakeFetch()(url, opts);
  };

  const spawnImpl = (bin, args, opts) => {
    const proc = new FakeProc();
    queueMicrotask(() => {
      fs.files.set(join(opts.env.CODEX_HOME, 'auth.json'), JSON.stringify(validAuthJson({ accountId: 'acct-commit', userId: 'user-commit' })));
      proc.emit('close', 0);
    });
    return proc;
  };

  const mgr = makeManager({ fs, fetchImpl, spawnImpl });
  const started = mgr.startRelogin('codex-2');

  // Wait until file replacement is committed (target auth file backup created or reload pending)
  for (let i = 0; i < 80; i++) {
    const bakFiles = [...fs.files.keys()].filter(k => k.includes('auth.json.bak-'));
    if (bakFiles.length > 0) break;
    await new Promise(r => setTimeout(r, 10));
  }

  // Attempt cancelLogin AFTER replacement is committed
  const cancelRes = mgr.cancelLogin(started.slotId);
  assert.notEqual(cancelRes.state, 'cancelled', 'cancel after commit must not return cancelled');

  // Let reload finish
  resolveReload();

  let finalStatus;
  for (let i = 0; i < 80; i++) {
    finalStatus = mgr.getLoginStatus(started.slotId);
    if (finalStatus.state === 'success' || finalStatus.state === 'failed') break;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(finalStatus.state, 'success', 'state must be success, not overwritten by cancelled');
});

test('manager restart does not restore durable reload-failed markers as exclusive locks', async () => {
  const targetHome = join(HOMES_DIR, 'acct_restart');
  const targetAuthFile = join(targetHome, 'auth.json');
  const originalAuth = JSON.stringify(validAuthJson({ accountId: 'acct-restart', userId: 'user-restart' }));
  const accounts = [
    { name: 'codex-2', accountId: 'acct-restart', accountUuid: 'acct-restart:user-restart', enabled: true, authFile: targetAuthFile },
    { name: 'codex-3', accountId: 'acct-3', accountUuid: 'acct-3:user-3', enabled: true, authFile: join(HOMES_DIR, 'acct_3', 'auth.json') },
  ];

  const stateFilePath = join(HOMES_DIR, '.slot-state.json');
  const existingDurableState = JSON.stringify({
    pendingRemovals: {},
    registeredReloadFailed: {
      'codex-2': { accountId: 'codex-2', error: 'previous reload fail' },
    },
    reloginReloadFailed: {
      'codex-3': { accountId: 'codex-3', error: 'previous reload fail' },
    },
  });

  const fs = makeFs([
    [CONFIG_PATH, baseConfig(accounts)],
    [targetAuthFile, originalAuth],
    [join(HOMES_DIR, 'acct_3', 'auth.json'), JSON.stringify(validAuthJson({ accountId: 'acct-3', userId: 'user-3' }))],
    [stateFilePath, existingDurableState],
  ]);

  // Create a brand new manager instance (simulating restart)
  const mgr = makeManager({ fs });

  // Durable state is present
  const durable = await mgr.getDurableStatus();
  assert.equal(durable.registeredReloadFailed.length, 1);
  assert.equal(durable.reloginReloadFailed.length, 1);

  // Calling startRelogin must NOT throw OP_IN_PROGRESS or LOGIN_IN_PROGRESS
  assert.doesNotThrow(() => {
    const res = mgr.startRelogin('codex-2');
    assert.equal(res.state, 'starting');
  });
});
