import { randomUUID } from 'node:crypto';
import { spawn as defaultSpawn } from 'node:child_process';
import { readFile as fsReadFile, mkdir as fsMkdir, rm as fsRm, rename as fsRename, writeFile as fsWriteFile, stat as fsStat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute, basename } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const TERMINAL_LOGIN_STATES = new Set(['success', 'failed', 'cancelled']);

export const DEFAULT_CODEX_BIN_PATH = join(homedir(), '.codex', 'plugins', '.plugin-appserver', 'codex.exe');

export function getDefaultCodexBin() {
  if (existsSync(DEFAULT_CODEX_BIN_PATH)) return DEFAULT_CODEX_BIN_PATH;
  const hardcoded = 'C:\\Users\\허동호\\.codex\\plugins\\.plugin-appserver\\codex.exe';
  if (existsSync(hardcoded)) return hardcoded;
  return DEFAULT_CODEX_BIN_PATH;
}

export function sanitizeErrorMessage(msg) {
  if (typeof msg !== 'string') return '작업 중 오류가 발생했습니다';
  return msg
    .replace(/(?:ey[A-Za-z0-9_-]{20,}|tc-[A-Za-z0-9_-]{20,})/g, '[REDACTED]')
    .replace(/[A-Za-z]:\\[^\s:;,"]+/g, '[PATH]')
    .replace(/\/(?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+/g, '[PATH]');
}

/**
 * Extracts only identity metadata (never accessToken/refreshToken -- managed
 * accounts never store credentials in config, just the authFile pointer).
 * Delegates token payload decoding to the injected canonical parser.
 */
export function parseManagedAuthFile(raw, canonicalParser) {
  if (typeof canonicalParser !== 'function') {
    throw new Error('canonical parser injection이 필요합니다');
  }
  const parsed = canonicalParser(raw);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('auth.json 파싱 결과가 올바르지 않습니다');
  }
  if (!parsed.accountId) {
    throw new Error('auth.json에서 계정 ID를 확인할 수 없습니다');
  }
  if (!parsed.accountUuid) {
    throw new Error('auth.json에서 accountUuid를 확인할 수 없습니다');
  }
  return {
    accountId: parsed.accountId,
    userId: parsed.userId || null,
    accountUuid: parsed.accountUuid,
    email: parsed.email || null,
    planType: parsed.planType || null,
    expiresAt: Number.isFinite(parsed.expiresAt) ? parsed.expiresAt : null,
  };
}

export class SlotError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function normalizeAccountName(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  const m = trimmed.match(/^codex[- ](\d+)$/i);
  if (m) return `Codex ${m[1]}`;
  return trimmed;
}

export function isSameAccountName(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.toLowerCase() === b.toLowerCase()) return true;
  const na = normalizeAccountName(a);
  const nb = normalizeAccountName(b);
  if (na && nb && na.toLowerCase() === nb.toLowerCase()) return true;
  return false;
}

export function isProtectedHome(authFile) {
  if (!authFile) return true;
  const resolved = resolve(authFile);
  const homeDir = dirname(resolved);
  const userHome = homedir();
  const defaultCodex = join(userHome, '.codex');
  if (resolve(homeDir).toLowerCase() === resolve(defaultCodex).toLowerCase()) return true;
  const base = homeDir.split(/[\\/]/).pop()?.toLowerCase();
  if (base === '.codex') return true;
  return false;
}

export function resolveTeamCodexSrc(explicitPath) {
  if (explicitPath && existsSync(join(explicitPath, 'config.js'))) return resolve(explicitPath);
  if (process.env.TEAMCODEX_SRC_DIR && existsSync(join(process.env.TEAMCODEX_SRC_DIR, 'config.js'))) {
    return resolve(process.env.TEAMCODEX_SRC_DIR);
  }
  const candidate = join(homedir(), '.local', 'share', 'teamcodex', 'releases', 'ba40c6e77135', 'src');
  if (existsSync(join(candidate, 'config.js'))) return candidate;
  return null;
}

export async function loadTeamCodexAdapter(srcDir) {
  const resolved = resolveTeamCodexSrc(srcDir);
  if (!resolved) return null;
  const configMod = await import(pathToFileURL(join(resolved, 'config.js')).href);
  const codexMod = await import(pathToFileURL(join(resolved, 'codex.js')).href);
  const runtimeMod = await import(pathToFileURL(join(resolved, 'runtime-control.js')).href);
  if (!process.env.TEAMCLAUDE_PROVIDER) {
    process.env.TEAMCLAUDE_PROVIDER = 'codex';
  }
  return {
    srcDir: resolved,
    atomicConfigUpdate: configMod.atomicConfigUpdate,
    loadConfig: configMod.loadConfig,
    getConfigPath: configMod.getConfigPath,
    parseCodexCredentialsJson: codexMod.parseCodexCredentialsJson,
    loadManagedAccountAuth: codexMod.loadManagedAccountAuth,
    requestRuntimeReload: runtimeMod.requestRuntimeReload,
  };
}

function safeDirName(accountUuid) {
  return String(accountUuid).replace(/[^a-zA-Z0-9_-]/g, '_') || randomUUID();
}

function isDuplicateIdentity(account, existingAccounts) {
  return existingAccounts.some(a => {
    if (a.accountUuid && account.accountUuid && a.accountUuid === account.accountUuid) return true;
    if (a.accountId && account.accountId && a.accountId === account.accountId) {
      if (!a.userId || !account.userId || a.userId === account.userId) return true;
    }
    return false;
  });
}

function nextSlotName(accounts, prefix = 'codex') {
  const usedNumbers = new Set();
  const pattern = new RegExp(`^${prefix}[- ](\\d+)$`, 'i');
  for (const a of accounts) {
    const m = (a.name || '').match(pattern);
    if (m) usedNumbers.add(parseInt(m[1], 10));
  }
  let n = 1;
  while (usedNumbers.has(n) || accounts.some(a => (a.name || '').toLowerCase() === `${prefix}-${n}`)) {
    n++;
  }
  return `${prefix}-${n}`;
}

export function createSlotManager({
  configPath,
  homesDir,
  codexBin,
  reloadUrl = 'http://127.0.0.1:3457/teamcodex/config/reload',
  statusUrl = 'http://127.0.0.1:3457/teamcodex/status',
  loginArgs = ['login', '-c', 'model_provider=openai', '-c', 'chatgpt_base_url=https://chatgpt.com', '-c', 'cli_auth_credentials_store=file'],
  logoutArgs = ['logout', '-c', 'cli_auth_credentials_store=file'],
  loginTimeoutMs = 5 * 60 * 1000,
  logoutTimeoutMs = 15000,
  reloadTimeoutMs = 10000,
  drainTimeoutMs = 10000,
  drainPollIntervalMs = 200,
  spawnFn = defaultSpawn,
  fetchFn = fetch,
  fetchRawStatus = null,
  readFile = fsReadFile,
  writeFile = fsWriteFile,
  mkdir = fsMkdir,
  rm = fsRm,
  rename = fsRename,
  stat = fsStat,
  teamCodexSrcDir = null,
  adapter = null,
  atomicConfigUpdate = null,
  loadConfig = null,
  parseCodexCredentialsJson = null,
} = {}) {
  if (!configPath) throw new Error('configPath is required');
  if (!homesDir) throw new Error('homesDir is required');

  const resolvedBinPath = codexBin || getDefaultCodexBin();
  const stateFilePath = join(homesDir, '.slot-state.json');

  let activeLogin = null;
  let currentOperation = null; // serialized lock: null | { type, id }
  let isClosed = false;

  let resolvedAdapter = adapter || (atomicConfigUpdate && loadConfig ? {
    atomicConfigUpdate,
    loadConfig,
    parseCodexCredentialsJson: parseCodexCredentialsJson || null,
  } : null);

  async function getAdapter() {
    if (resolvedAdapter) return resolvedAdapter;
    if (readFile !== fsReadFile || writeFile !== fsWriteFile || spawnFn !== defaultSpawn) {
      throw new SlotError('TEST_ADAPTER_REQUIRED', '테스트에는 격리된 adapter가 필요합니다');
    }
    try {
      const loaded = await loadTeamCodexAdapter(teamCodexSrcDir);
      if (loaded) {
        if (resolve(loaded.getConfigPath()).toLowerCase() !== resolve(configPath).toLowerCase()) {
          throw new SlotError('CONFIG_PATH_MISMATCH', 'TeamCodex 설정 경로가 일치하지 않습니다');
        }
        resolvedAdapter = loaded;
        return resolvedAdapter;
      }
    } catch (err) {
      if (err instanceof SlotError) throw err;
    }

    throw new SlotError('RUNTIME_UNAVAILABLE', 'TeamCodex 관리 모듈을 확인할 수 없습니다');
  }

  async function readConfig() {
    const adp = await getAdapter();
    const cfg = await adp.loadConfig();
    if (!cfg) throw new SlotError('CONFIG_MISSING', 'teamcodex 설정 파일을 찾을 수 없습니다. 먼저 teamcodex를 한 번 실행하세요.');
    if (!Array.isArray(cfg.accounts)) cfg.accounts = [];
    return cfg;
  }

  async function updateConfig(mutate) {
    const adp = await getAdapter();
    return adp.atomicConfigUpdate(async cfg => {
      if (!Array.isArray(cfg.accounts)) cfg.accounts = [];
      return mutate(cfg);
    });
  }

  async function readDurableState() {
    try {
      const data = await readFile(stateFilePath, 'utf-8');
      const parsed = JSON.parse(data);
      return {
        pendingRemovals: parsed?.pendingRemovals || {},
        registeredReloadFailed: parsed?.registeredReloadFailed || {},
        reloginReloadFailed: parsed?.reloginReloadFailed || {},
      };
    } catch (_) {
      return { pendingRemovals: {}, registeredReloadFailed: {}, reloginReloadFailed: {} };
    }
  }

  async function writeDurableState(state) {
    await mkdir(homesDir, { recursive: true });
    const sanitized = {
      pendingRemovals: {},
      registeredReloadFailed: {},
      reloginReloadFailed: {},
    };
    for (const [k, v] of Object.entries(state.pendingRemovals || {})) {
      sanitized.pendingRemovals[k] = {
        accountId: v.accountId,
        stage: v.stage,
        error: typeof v.error === 'string' ? sanitizeErrorMessage(v.error) : null,
        updatedAt: v.updatedAt || Date.now(),
      };
    }
    for (const [k, v] of Object.entries(state.registeredReloadFailed || {})) {
      sanitized.registeredReloadFailed[k] = {
        accountId: v.accountId,
        error: typeof v.error === 'string' ? sanitizeErrorMessage(v.error) : null,
        updatedAt: v.updatedAt || Date.now(),
      };
    }
    for (const [k, v] of Object.entries(state.reloginReloadFailed || {})) {
      sanitized.reloginReloadFailed[k] = {
        accountId: v.accountId,
        error: typeof v.error === 'string' ? sanitizeErrorMessage(v.error) : null,
        updatedAt: v.updatedAt || Date.now(),
      };
    }
    const tmp = `${stateFilePath}.tmp-${randomUUID()}`;
    await writeFile(tmp, JSON.stringify(sanitized, null, 2) + '\n');
    await rename(tmp, stateFilePath);
  }

  async function saveDurableRemovalState(accountId, patch) {
    try {
      const state = await readDurableState();
      state.pendingRemovals[accountId] = {
        accountId,
        stage: patch.stage,
        error: patch.error || null,
        updatedAt: Date.now(),
      };
      await writeDurableState(state);
    } catch (err) {
      throw new SlotError('STATE_PERSIST_FAILED', '슬롯 상태 저장에 실패했습니다');
    }
  }

  async function clearDurableRemovalState(accountId) {
    try {
      const state = await readDurableState();
      delete state.pendingRemovals[accountId];
      await writeDurableState(state);
    } catch (err) {
      throw new SlotError('STATE_PERSIST_FAILED', '슬롯 상태 저장에 실패했습니다');
    }
  }

  async function saveRegisteredReloadFailed(accountId, error = null) {
    try {
      const state = await readDurableState();
      state.registeredReloadFailed[accountId] = {
        accountId,
        error: typeof error === 'string' ? sanitizeErrorMessage(error) : null,
        updatedAt: Date.now(),
      };
      await writeDurableState(state);
    } catch (err) {
      throw new SlotError('STATE_PERSIST_FAILED', '슬롯 상태 저장에 실패했습니다');
    }
  }

  async function clearRegisteredReloadFailed(accountId) {
    try {
      const state = await readDurableState();
      delete state.registeredReloadFailed[accountId];
      await writeDurableState(state);
    } catch (err) {
      throw new SlotError('STATE_PERSIST_FAILED', '슬롯 상태 저장에 실패했습니다');
    }
  }

  async function saveReloginReloadFailed(accountId, error = null) {
    try {
      const state = await readDurableState();
      state.reloginReloadFailed[accountId] = {
        accountId,
        error: typeof error === 'string' ? sanitizeErrorMessage(error) : null,
        updatedAt: Date.now(),
      };
      await writeDurableState(state);
    } catch (err) {
      throw new SlotError('STATE_PERSIST_FAILED', '슬롯 상태 저장에 실패했습니다');
    }
  }

  async function clearReloginReloadFailed(accountId) {
    try {
      const state = await readDurableState();
      delete state.reloginReloadFailed[accountId];
      await writeDurableState(state);
    } catch (err) {
      throw new SlotError('STATE_PERSIST_FAILED', '슬롯 상태 저장에 실패했습니다');
    }
  }

  async function clearAllReloadFailed() {
    try {
      const state = await readDurableState();
      state.registeredReloadFailed = {};
      state.reloginReloadFailed = {};
      await writeDurableState(state);
    } catch (err) {
      throw new SlotError('STATE_PERSIST_FAILED', '슬롯 상태 저장에 실패했습니다');
    }
    if (activeLogin && (activeLogin.state === 'registered_reload_failed' || activeLogin.state === 'relogin_reload_failed')) {
      activeLogin.state = 'success';
      activeLogin.error = null;
    }
  }

  function isLoginInProgress() {
    return Boolean(
      activeLogin &&
      !TERMINAL_LOGIN_STATES.has(activeLogin.state) &&
      activeLogin.state !== 'registered_reload_failed' &&
      activeLogin.state !== 'relogin_reload_failed'
    );
  }

  const identityCache = new Map();


  /**
   * Shared CLI spawn logic used by both startLogin and startRelogin.
   * Creates a pending home directory, spawns codex CLI, parses auth URL from output,
   * handles timeout/cancellation/close-race. Resolves with `{ home, outputBuffer }`
   * when the process exits with code 0, or rejects with the session already marked failed.
   *
   * The caller is responsible for setting session.state and session.proc after calling.
   * On cancellation or timeout: session.state is updated and cleanup is done internally.
   * Returns Promise<{ home: string, exitCode: number }>.
   */
  async function spawnCliLogin(session, pendingHome, effectiveBin) {
    let timeoutTimer = null;
    try {
      if (session.cancelled || session.state === 'cancelled' || isClosed) {
        await cleanupHome(pendingHome);
        currentOperation = null;
        return null;
      }
      await mkdir(pendingHome, { recursive: true });
      if (session.cancelled || session.state === 'cancelled' || isClosed) {
        await cleanupHome(pendingHome);
        currentOperation = null;
        return null;
      }

      const proc = spawnFn(effectiveBin || resolvedBinPath, loginArgs, {
        env: { ...process.env, CODEX_HOME: pendingHome },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      session.proc = proc;

      if (session.cancelled || session.state === 'cancelled' || isClosed) {
        try { proc.kill(); } catch (_) {}
        await new Promise(resolveClose => {
          proc.once('close', resolveClose);
          setTimeout(resolveClose, 500);
        });
        await cleanupHome(pendingHome);
        currentOperation = null;
        return null;
      }

      session.state = 'awaiting_auth';

      let outputBuffer = '';
      const onOutput = chunk => {
        outputBuffer += chunk.toString();
        if (!session.loginUrl) {
          const match = outputBuffer.match(/https:\/\/auth\.openai\.com\/authorize\?[^\s'")\]]+(?=[\s'")\]])/);
          if (match) {
            try {
              const u = new URL(match[0]);
              if (u.origin === 'https://auth.openai.com' && u.pathname.startsWith('/authorize')) {
                session.loginUrl = match[0];
              }
            } catch (_) {}
          }
        }
      };
      proc.stdout?.on('data', onOutput);
      proc.stderr?.on('data', onOutput);

      timeoutTimer = setTimeout(() => {
        if (!TERMINAL_LOGIN_STATES.has(session.state)) {
          session.state = 'failed';
          session.error = '로그인 시간이 초과되었습니다';
          try { proc.kill(); } catch (_) {}
          cleanupHome(pendingHome);
        }
      }, loginTimeoutMs);
      timeoutTimer.unref?.();

      return await new Promise((resolveSpawn) => {
        proc.on('error', err => {
          clearTimeout(timeoutTimer);
          currentOperation = null;
          if (TERMINAL_LOGIN_STATES.has(session.state) || session.cancelled) return;
          session.state = 'failed';
          session.error = 'CLI 실행에 실패했습니다';
          cleanupHome(pendingHome);
          resolveSpawn(null);
        });

        proc.on('close', async code => {
          clearTimeout(timeoutTimer);
          if (session.cancelled || session.state === 'cancelled') {
            await cleanupHome(pendingHome);
            currentOperation = null;
            resolveSpawn(null);
            return;
          }
          if (session.state === 'failed') {
            await cleanupHome(pendingHome);
            currentOperation = null;
            resolveSpawn(null);
            return;
          }
          // Final attempt: if URL was not matched during streaming (no trailing
          // whitespace/quote after URL), try once more without the lookahead.
          if (!session.loginUrl) {
            const finalMatch = outputBuffer.match(/https:\/\/auth\.openai\.com\/authorize\?[^\s'")]+/);
            if (finalMatch) {
              try {
                const u = new URL(finalMatch[0]);
                if (u.origin === 'https://auth.openai.com' && u.pathname.startsWith('/authorize')) {
                  session.loginUrl = finalMatch[0];
                }
              } catch (_) {}
            }
          }
          resolveSpawn({ home: pendingHome, exitCode: code, outputBuffer });
        });
      });
    } catch (err) {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      currentOperation = null;
      session.state = 'failed';
      session.error = '초기화에 실패했습니다';
      await cleanupHome(pendingHome);
      return null;
    }
  }


  async function callReload() {
    try {
      const res = await fetchFn(reloadUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-teamcodex-reload': '1' },
        body: '{}',
        signal: AbortSignal.timeout(reloadTimeoutMs),
      });
      if (!res.ok) return { ok: false, status: res.status, error: `Reload HTTP ${res.status}` };
      const data = await res.json();
      if (data?.ok !== true || !Number.isInteger(data?.runtime?.config?.revision)) {
        return { ok: false, error: data?.error || 'reload 응답 형식이 올바르지 않습니다' };
      }
      return { ok: true, revision: data.runtime.config.revision };
    } catch (err) {
      return { ok: false, error: sanitizeErrorMessage(err.message) };
    }
  }

  async function getUpstreamStatus() {
    if (fetchRawStatus) {
      try {
        const res = await fetchRawStatus();
        if (res && res.ok !== false) {
          return { ok: true, data: res.data || res };
        }
        return { ok: false, error: res?.error || '상태 조회 실패' };
      } catch (err) {
        return { ok: false, error: sanitizeErrorMessage(err.message) };
      }
    }
    if (!statusUrl) {
      return { ok: false, error: '상태 조회 URL이 설정되지 않았습니다' };
    }
    try {
      const res = await fetchFn(statusUrl, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) return { ok: false, error: `Status HTTP ${res.status}` };
      const data = await res.json();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: sanitizeErrorMessage(err.message) };
    }
  }

  async function cleanupHome(home) {
    try { await rm(home, { recursive: true, force: true }); } catch (_) {}
  }

  function publicLoginState(session) {
    if (!session) return { state: 'idle' };
    return {
      slotId: session.slotId,
      state: session.state,
      loginUrl: session.loginUrl,
      error: session.error,
      errorCode: session.errorCode || null,
      account: session.account ? { name: session.account.name, planType: session.account.planType } : null,
    };
  }

  async function finishLogin(session, exitCode) {
    if (session.cancelled || session.state === 'cancelled' || isClosed) return;
    if (exitCode !== 0) {
      session.state = 'failed';
      session.error = '로그인 프로세스가 실패했습니다';
      await cleanupHome(session.home);
      return;
    }
    session.state = 'verifying';
    try {
      if (session.cancelled || session.state === 'cancelled' || isClosed) {
        await cleanupHome(session.home);
        return;
      }
      const raw = JSON.parse(await readFile(join(session.home, 'auth.json'), 'utf-8'));
      const adp = await getAdapter();
      if (!adp.parseCodexCredentialsJson) {
        throw new SlotError('PARSER_REQUIRED', 'canonical credential parser가 필요합니다');
      }
      const parsedCreds = parseManagedAuthFile(raw, adp.parseCodexCredentialsJson);
      const identity = {
        accountId: parsedCreds.accountId,
        userId: parsedCreds.userId || null,
        accountUuid: parsedCreds.accountUuid,
        email: parsedCreds.email || null,
        planType: parsedCreds.planType || null,
        expiresAt: parsedCreds.expiresAt || null,
      };

      if (session.cancelled || session.state === 'cancelled' || isClosed) {
        await cleanupHome(session.home);
        return;
      }

      const existing = await readConfig();
      const dup = isDuplicateIdentity(identity, existing.accounts)
        ? existing.accounts.find(a =>
            (a.accountUuid && identity.accountUuid && a.accountUuid === identity.accountUuid) ||
            (a.accountId && identity.accountId && a.accountId === identity.accountId &&
              (!a.userId || !identity.userId || a.userId === identity.userId)))
        : null;
      if (dup) {
        session.state = 'failed';
        session.error = `이미 등록된 계정입니다 (${dup.name})`;
        await cleanupHome(session.home);
        return;
      }

      if (session.cancelled || session.state === 'cancelled' || isClosed) {
        await cleanupHome(session.home);
        return;
      }

      const finalHome = join(homesDir, `account-${randomUUID()}`);
      await rename(session.home, finalHome);
      const authFile = join(finalHome, 'auth.json');

      const account = {
        name: nextSlotName(existing.accounts, 'codex'),
        provider: 'codex',
        type: 'oauth',
        source: 'widget-login',
        accountUuid: identity.accountUuid,
        accountId: identity.accountId,
        userId: identity.userId,
        authFile,
        codexBin: resolvedBinPath,
        email: identity.email,
        planType: identity.planType,
        expiresAt: identity.expiresAt,
        enabled: true,
      };

      if (session.cancelled || session.state === 'cancelled' || isClosed) {
        return;
      }

      await updateConfig(cfg => {
        if (isDuplicateIdentity(identity, cfg.accounts)) {
          throw new SlotError('DUPLICATE_ACCOUNT', '이미 등록된 계정입니다');
        }
        account.name = nextSlotName(cfg.accounts, 'codex');
        cfg.accounts.push(account);
      });
      session.committed = true;
      identityCache.clear();

      if (!session.committed && (session.cancelled || session.state === 'cancelled' || isClosed)) {
        return;
      }

      const reloadResult = await callReload();
      session.account = { name: account.name, planType: account.planType };
      if (reloadResult.ok) {
        session.state = 'success';
        await clearAllReloadFailed();
        currentOperation = null;
      } else {
        session.state = 'registered_reload_failed';
        session.error = sanitizeErrorMessage(reloadResult.error);
        await saveRegisteredReloadFailed(account.name, session.error);
        currentOperation = null;
      }
    } catch (err) {
      session.state = 'failed';
      session.error = err instanceof SlotError ? err.message : '계정 등록에 실패했습니다';
      await cleanupHome(session.home);
      currentOperation = null;
    }
  }

  function startLogin() {
    if (isClosed) throw new SlotError('CLOSED', '서버가 종료되었습니다');
    if (currentOperation) {
      if (currentOperation.type === 'login' || currentOperation.type === 'relogin') {
        throw new SlotError('LOGIN_IN_PROGRESS', '이미 진행 중인 로그인 요청이 있습니다');
      }
      throw new SlotError('OP_IN_PROGRESS', '다른 슬롯 작업이 진행 중입니다');
    }
    if (isLoginInProgress()) {
      throw new SlotError('LOGIN_IN_PROGRESS', '이미 진행 중인 로그인 요청이 있습니다');
    }
    const slotId = randomUUID();
    const home = join(homesDir, `pending-${slotId}`);
    const session = {
      slotId,
      home,
      state: 'starting',
      loginUrl: null,
      error: null,
      account: null,
      proc: null,
      cancelled: false,
    };
    activeLogin = session;
    currentOperation = { type: 'login', id: slotId };

    (async () => {
      const spawnResult = await spawnCliLogin(session, home, null);
      if (!spawnResult) return; // cancelled/failed/closed — spawnCliLogin already cleaned up
      try {
        await finishLogin(session, spawnResult.exitCode);
      } finally {
        currentOperation = null;
      }
    })();

    return publicLoginState(session);
  }


  function getLoginStatus(slotId) {
    if (slotId) {
      if (!activeLogin || activeLogin.slotId !== slotId) return { state: 'not_found' };
      return publicLoginState(activeLogin);
    }
    return {
      state: activeLogin ? activeLogin.state : 'idle',
      activeLogin: activeLogin ? publicLoginState(activeLogin) : null,
    };
  }

  function cancelLogin(slotId) {
    if (!activeLogin || activeLogin.slotId !== slotId) return { state: 'not_found' };
    const session = activeLogin;
    if (TERMINAL_LOGIN_STATES.has(session.state)) return publicLoginState(session);
    if (session.state === 'verifying') return publicLoginState(session);
    if (session.committed) return publicLoginState(session);
    if (session.state === 'registered_reload_failed' || session.state === 'relogin_reload_failed') {
      return publicLoginState(session);
    }

    session.cancelled = true;
    session.state = 'cancelled';
    session.error = '사용자가 취소했습니다';
    if (session.proc) {
      try { session.proc.kill(); } catch (_) {}
      // Lock is held until process actually closes
    } else {
      cleanupHome(session.home);
      if (currentOperation?.type === 'login' && currentOperation.id === slotId) {
        currentOperation = null;
      }
    }
    return publicLoginState(session);
  }

  /**
   * startRelogin(accountId): Re-authenticate an existing error/credential-failed account
   * without removing and re-adding it. CLI login runs in a pending home; on success,
   * the target auth.json is atomically replaced after identity verification.
   */
  function startRelogin(accountId) {
    if (isClosed) throw new SlotError('CLOSED', '서버가 종료되었습니다');
    if (!accountId || typeof accountId !== 'string') {
      throw new SlotError('INVALID_ACCOUNT_ID', '계정 ID가 필요합니다');
    }
    if (currentOperation) {
      if (currentOperation.type === 'login' || currentOperation.type === 'relogin') {
        throw new SlotError('LOGIN_IN_PROGRESS', '이미 진행 중인 로그인 요청이 있습니다');
      }
      throw new SlotError('OP_IN_PROGRESS', '다른 슬롯 작업이 진행 중입니다');
    }
    if (isLoginInProgress()) {
      throw new SlotError('LOGIN_IN_PROGRESS', '이미 진행 중인 로그인 요청이 있습니다');
    }

    const slotId = randomUUID();
    const pendingHome = join(homesDir, `pending-${slotId}`);
    const session = {
      slotId,
      home: pendingHome,
      state: 'starting',
      loginUrl: null,
      error: null,
      errorCode: null,
      account: null,
      proc: null,
      cancelled: false,
      reloginAccountId: accountId,
    };
    activeLogin = session;
    currentOperation = { type: 'relogin', id: slotId };

    (async () => {
      try {
        // Pre-flight: check durable pending removals
        const dState = await readDurableState();
        if (dState.pendingRemovals?.[accountId]) {
          session.state = 'failed';
          session.error = '제거가 진행 중인 계정입니다. 제거를 재시도하거나 완료한 뒤 다시 시도하세요 (REMOVAL_PENDING)';
          session.errorCode = 'REMOVAL_PENDING';
          await cleanupHome(pendingHome);
          currentOperation = null;
          return;
        }

        // Pre-flight: validate target account exists and is safe
        const cfg = await readConfig();
        const targetAccount = cfg.accounts.find(a => a.name === accountId);
        if (!targetAccount) {
          session.state = 'failed';
          session.error = '해당 계정을 찾을 수 없습니다';
          await cleanupHome(pendingHome);
          currentOperation = null;
          return;
        }
        if (!targetAccount.authFile || typeof targetAccount.authFile !== 'string' ||
            !isAbsolute(targetAccount.authFile) ||
            basename(targetAccount.authFile).toLowerCase() !== 'auth.json') {
          session.state = 'failed';
          session.error = '계정에 설정된 authFile 경로가 올바르지 않습니다';
          await cleanupHome(pendingHome);
          currentOperation = null;
          return;
        }
        if (isProtectedHome(targetAccount.authFile)) {
          session.state = 'failed';
          session.error = '공용 .codex 기본 계정은 재로그인할 수 없습니다';
          session.errorCode = 'PROTECTED_ACCOUNT';
          await cleanupHome(pendingHome);
          currentOperation = null;
          return;
        }

        const adp = await getAdapter();
        if (!adp.parseCodexCredentialsJson) {
          session.state = 'failed';
          session.error = 'canonical credential parser가 필요합니다';
          currentOperation = null;
          return;
        }

        // Run CLI in pending home (not the target account's home)
        const spawnResult = await spawnCliLogin(session, pendingHome, targetAccount.codexBin || null);
        if (!spawnResult) return; // cancelled/failed — spawnCliLogin already cleaned up

        if (spawnResult.exitCode !== 0) {
          session.state = 'failed';
          session.error = '로그인 프로세스가 실패했습니다';
          await cleanupHome(pendingHome);
          currentOperation = null;
          return;
        }

        session.state = 'verifying';
        if (session.cancelled || isClosed) {
          await cleanupHome(pendingHome);
          currentOperation = null;
          return;
        }

        // Parse new credentials from pending home
        let newIdentity;
        try {
          const rawNew = JSON.parse(await readFile(join(pendingHome, 'auth.json'), 'utf-8'));
          const parsedNew = parseManagedAuthFile(rawNew, adp.parseCodexCredentialsJson);
          newIdentity = {
            accountId: parsedNew.accountId,
            userId: parsedNew.userId || null,
            accountUuid: parsedNew.accountUuid,
            email: parsedNew.email || null,
            planType: parsedNew.planType || null,
            expiresAt: parsedNew.expiresAt || null,
          };
        } catch (err) {
          session.state = 'failed';
          session.error = '새 인증 정보를 파싱할 수 없습니다';
          await cleanupHome(pendingHome);
          currentOperation = null;
          return;
        }

        // Re-read config atomically for identity checks
        const latestCfg = await readConfig();
        const latestTarget = latestCfg.accounts.find(a => a.name === accountId);
        if (!latestTarget) {
          session.state = 'failed';
          session.error = '해당 계정을 찾을 수 없습니다';
          await cleanupHome(pendingHome);
          currentOperation = null;
          return;
        }

        // (a) Identity mismatch check: if stored identifiers exist, must match
        const storedUuid = latestTarget.accountUuid;
        const storedAccId = latestTarget.accountId;
        const hasStoredId = storedUuid || storedAccId;
        if (hasStoredId) {
          // Compare uuid first, then accountId
          const uuidMatch = storedUuid && newIdentity.accountUuid && storedUuid === newIdentity.accountUuid;
          const accIdMatch = storedAccId && newIdentity.accountId && storedAccId === newIdentity.accountId;
          if (!uuidMatch && !accIdMatch) {
            // Try reading current auth.json of target to compare
            let currentIdentity = null;
            try {
              const rawCurrent = JSON.parse(await readFile(latestTarget.authFile, 'utf-8'));
              const parsedCurrent = parseManagedAuthFile(rawCurrent, adp.parseCodexCredentialsJson);
              currentIdentity = { accountUuid: parsedCurrent.accountUuid, accountId: parsedCurrent.accountId };
            } catch (_) {}

            const mismatch = currentIdentity
              ? (newIdentity.accountUuid !== currentIdentity.accountUuid || newIdentity.accountId !== currentIdentity.accountId)
              : true;
            if (mismatch) {
              session.state = 'failed';
              session.error = '로그인한 계정이 대상 계정과 일치하지 않습니다 (IDENTITY_MISMATCH)';
              session.errorCode = 'IDENTITY_MISMATCH';
              await cleanupHome(pendingHome);
              currentOperation = null;
              return;
            }
          }
        } else {
          // No stored id: compare with current auth.json if parseable
          let currentIdentity = null;
          try {
            const rawCurrent = JSON.parse(await readFile(latestTarget.authFile, 'utf-8'));
            const parsedCurrent = parseManagedAuthFile(rawCurrent, adp.parseCodexCredentialsJson);
            currentIdentity = { accountUuid: parsedCurrent.accountUuid, accountId: parsedCurrent.accountId };
          } catch (_) {}
          if (currentIdentity &&
              (newIdentity.accountUuid !== currentIdentity.accountUuid || newIdentity.accountId !== currentIdentity.accountId)) {
            session.state = 'failed';
            session.error = '로그인한 계정이 대상 계정과 일치하지 않습니다 (IDENTITY_MISMATCH)';
            session.errorCode = 'IDENTITY_MISMATCH';
            await cleanupHome(pendingHome);
            currentOperation = null;
            return;
          }
        }

        // (b) Duplicate identity check: no other account must have same uuid/accountId
        const otherAccounts = latestCfg.accounts.filter(a => a.name !== accountId);
        if (isDuplicateIdentity(newIdentity, otherAccounts)) {
          session.state = 'failed';
          session.error = '다른 계정과 신원이 중복됩니다 (DUPLICATE_IDENTITY)';
          session.errorCode = 'DUPLICATE_IDENTITY';
          await cleanupHome(pendingHome);
          currentOperation = null;
          return;
        }

        // Perform atomic replacement within config lock
        let reloadResult;
        try {
          await adp.atomicConfigUpdate(async cfg => {
            if (!Array.isArray(cfg.accounts)) cfg.accounts = [];
            const acct = cfg.accounts.find(a => a.name === accountId);
            if (!acct) throw new SlotError('ACCOUNT_NOT_FOUND', '해당 계정을 찾을 수 없습니다');

            if (latestTarget.authFile && acct.authFile !== latestTarget.authFile) {
              throw new SlotError('ACCOUNT_CHANGED', '계정 authFile 경로가 변경되었습니다 (ACCOUNT_CHANGED)');
            }

            if (!acct.authFile || typeof acct.authFile !== 'string' ||
                !isAbsolute(acct.authFile) ||
                basename(acct.authFile).toLowerCase() !== 'auth.json') {
              throw new SlotError('INVALID_AUTH_FILE', '계정에 설정된 authFile 경로가 올바르지 않습니다');
            }

            if (isProtectedHome(acct.authFile)) {
              throw new SlotError('PROTECTED_ACCOUNT', '공용 .codex 기본 계정은 재로그인할 수 없습니다');
            }

            const lockedOtherAccounts = cfg.accounts.filter(a => a.name !== accountId);
            if (isDuplicateIdentity(newIdentity, lockedOtherAccounts)) {
              throw new SlotError('DUPLICATE_IDENTITY', '다른 계정과 신원이 중복됩니다 (DUPLICATE_IDENTITY)');
            }

            const targetAuthFile = acct.authFile;
            const targetDir = dirname(resolve(targetAuthFile));

            // Read new auth content from pending home
            const newAuthContent = await readFile(join(pendingHome, 'auth.json'), 'utf-8');

            // Backup existing auth.json
            const backupPath = join(targetDir, `auth.json.bak-${Date.now()}`);
            try {
              const existingContent = await readFile(targetAuthFile, 'utf-8');
              const tmpBak = `${backupPath}.tmp-${randomUUID()}`;
              await writeFile(tmpBak, existingContent);
              await rename(tmpBak, backupPath);
            } catch (_) {
              // If no existing auth.json, skip backup
            }

            // Atomic write: tmp → rename
            const tmpAuth = join(targetDir, `.auth.json.tmp-${randomUUID()}`);
            await writeFile(tmpAuth, newAuthContent);
            await rename(tmpAuth, targetAuthFile);

            // Update config identifiers if not already set
            if (!acct.accountUuid) acct.accountUuid = newIdentity.accountUuid;
            if (!acct.accountId) acct.accountId = newIdentity.accountId;
            if (!acct.userId && newIdentity.userId) acct.userId = newIdentity.userId;
            if (!acct.email && newIdentity.email) acct.email = newIdentity.email;
            if (newIdentity.planType) acct.planType = newIdentity.planType;
            if (newIdentity.expiresAt) acct.expiresAt = newIdentity.expiresAt;
            // name/priority/enabled/authFile/codexBin are unchanged
          });
          session.committed = true;
          identityCache.clear();
        } catch (err) {
          session.state = 'failed';
          session.error = err instanceof SlotError ? err.message : '계정 업데이트에 실패했습니다';
          if (err instanceof SlotError && err.code) {
            session.errorCode = err.code;
          }
          await cleanupHome(pendingHome);
          currentOperation = null;
          return;
        }

        // Cleanup pending home after successful replacement
        await cleanupHome(pendingHome);

        session.account = { name: accountId, planType: newIdentity.planType };

        reloadResult = await callReload();
        if (reloadResult.ok) {
          session.state = 'success';
          await clearAllReloadFailed();
          currentOperation = null;
        } else {
          session.state = 'relogin_reload_failed';
          session.error = sanitizeErrorMessage(reloadResult.error);
          await saveReloginReloadFailed(accountId, session.error);
          currentOperation = null;
        }
      } catch (err) {
        session.state = 'failed';
        session.error = err instanceof SlotError ? err.message : '재로그인 처리에 실패했습니다';
        if (err instanceof SlotError && err.code) {
          session.errorCode = err.code;
        }
        await cleanupHome(pendingHome);
        currentOperation = null;
      }
    })();

    return publicLoginState(session);
  }



  async function runLogout(home, bin) {
    return new Promise(resolvePromise => {
      let settled = false;
      const settle = result => {
        if (!settled) {
          settled = true;
          resolvePromise(result);
        }
      };
      let proc;
      const execBin = bin || resolvedBinPath;
      try {
        proc = spawnFn(execBin, logoutArgs, {
          env: { ...process.env, CODEX_HOME: home },
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch (err) {
        settle({ ok: false, error: `logout 실행 실패: ${sanitizeErrorMessage(err.message)}` });
        return;
      }
      const timer = setTimeout(() => {
        try { proc.kill(); } catch (_) {}
        settle({ ok: false, error: 'logout 시간 초과' });
      }, logoutTimeoutMs);
      timer.unref?.();

      proc.on('error', err => {
        clearTimeout(timer);
        settle({ ok: false, error: `logout 실행 실패: ${sanitizeErrorMessage(err.message)}` });
      });
      proc.on('close', code => {
        clearTimeout(timer);
        settle(code === 0 ? { ok: true } : { ok: false, error: `logout 실패 (exit ${code})` });
      });
    });
  }

  async function internalRemoveSlot({
    accountId,
    confirm = false,
    currentAccountName = null,
    enabledAccountNames = null,
  } = {}) {
    if (!accountId || typeof accountId !== 'string') {
      return { ok: false, code: 'INVALID_ACCOUNT_ID', error: '계정 ID가 필요합니다' };
    }
    if (!confirm) {
      return { ok: false, code: 'CONFIRM_REQUIRED', error: '제거를 확인해야 합니다' };
    }

    const before = await readConfig();
    const account = before.accounts.find(a => a.name === accountId);
    if (!account) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: '해당 계정을 찾을 수 없습니다' };
    }

    // 1. Validate authFile: must be non-empty, absolute, and basename auth.json
    if (!account.authFile || typeof account.authFile !== 'string' || !isAbsolute(account.authFile) || basename(account.authFile).toLowerCase() !== 'auth.json') {
      return {
        ok: false,
        code: 'INVALID_AUTH_FILE',
        error: '계정에 설정된 authFile 경로가 올바르지 않습니다',
      };
    }

    // 2. Explicit refusal for protected shared .codex home
    if (isProtectedHome(account.authFile)) {
      return {
        ok: false,
        code: 'PROTECTED_ACCOUNT',
        error: '공용 .codex 기본 계정은 제거할 수 없습니다',
      };
    }

    const managedHome = dirname(resolve(account.authFile));

    // 3. Upstream status check: unconditional statusRes.ok and Array.isArray(accounts)
    const statusRes = await getUpstreamStatus();
    if (!statusRes || !statusRes.ok || !Array.isArray(statusRes.data?.accounts)) {
      return {
        ok: false,
        code: 'STATUS_UNAVAILABLE',
        error: `프록시 상태를 확인할 수 없어 슬롯을 안전하게 제거할 수 없습니다: ${sanitizeErrorMessage(statusRes?.error || '계정 목록을 확인할 수 없습니다')}`,
      };
    }
    const rawStatus = statusRes.data;

    // 4. Currently routed account check
    const rawCurrent = rawStatus.currentAccount || null;
    const isCurrent = (rawCurrent && isSameAccountName(account.name, rawCurrent)) ||
                      (currentAccountName && isSameAccountName(account.name, currentAccountName));
    if (isCurrent) {
      return {
        ok: false,
        code: 'ACTIVE_ACCOUNT',
        error: '현재 라우팅 중인 계정은 제거할 수 없습니다',
      };
    }

    // 5. Usable accounts check: do NOT assume unknown/error/exhausted/unusable are usable
    function isUsableAccount(a) {
      if (!a || a.enabled === false) return false;
      const st = typeof a.status === 'string' ? a.status.toLowerCase() : '';
      if (!st || st === 'unknown' || st === 'error' || st === 'unusable' || st === 'exhausted') return false;
      return true;
    }

    const hasOtherUsable = rawStatus.accounts.some(a =>
      !isSameAccountName(a.name, account.name) && isUsableAccount(a)
    );

    const targetIsLiveUsable = rawStatus.accounts.some(a =>
      isSameAccountName(a.name, account.name) && isUsableAccount(a)
    );

    const enabledInConfig = Array.isArray(enabledAccountNames)
      ? enabledAccountNames
      : before.accounts.filter(a => a.enabled !== false).map(a => a.name);
    const otherEnabledInConfig = enabledInConfig.filter(name => !isSameAccountName(name, account.name));

    if (!hasOtherUsable && (targetIsLiveUsable || account.enabled !== false || otherEnabledInConfig.length === 0)) {
      return {
        ok: false,
        code: 'LAST_SLOT',
        error: '사용 가능한 마지막 슬롯은 제거할 수 없습니다',
      };
    }

    // Step 1: Disable account in config (if not already disabled) & ALWAYS ACK via reload
    if (account.enabled !== false) {
      await updateConfig(cfg => {
        const acct = cfg.accounts.find(a => a.name === accountId);
        if (!acct) throw new SlotError('ACCOUNT_NOT_FOUND', '해당 계정을 찾을 수 없습니다');
        acct.enabled = false;
      });
    }
    await saveDurableRemovalState(accountId, { stage: 'disabled' });

    const reload1 = await callReload();
    if (!reload1.ok) {
      const safeErr = sanitizeErrorMessage(reload1.error);
      await saveDurableRemovalState(accountId, { stage: 'disabled_reload_failed', error: safeErr });
      return {
        ok: false,
        code: 'RELOAD_FAILED',
        state: 'disabled_reload_failed',
        error: `계정 비활성화 후 reload 확인에 실패했습니다: ${safeErr}`,
        retryable: true,
        accountId,
      };
    }
    await clearAllReloadFailed();

    // Step 2: Drain zero (poll target account: enabled === false AND finite inflight === 0)
    const deadline = Date.now() + drainTimeoutMs;
    let drained = false;
    while (Date.now() < deadline) {
      const curStatus = await getUpstreamStatus();
      if (!curStatus || !curStatus.ok || !Array.isArray(curStatus.data?.accounts)) {
        const safeErr = sanitizeErrorMessage(curStatus?.error || '진행 중인 요청 상태 확인 실패');
        await saveDurableRemovalState(accountId, { stage: 'drain_status_failed', error: safeErr });
        return {
          ok: false,
          code: 'STATUS_UNAVAILABLE',
          state: 'drain_status_failed',
          error: `진행 중인 요청 상태 확인 실패: ${safeErr}`,
          retryable: true,
          accountId,
        };
      }
      const acctInStatus = curStatus.data.accounts.find(a => isSameAccountName(a.name, accountId));
      if (acctInStatus && acctInStatus.enabled === false && Number.isFinite(acctInStatus.inflight) && acctInStatus.inflight === 0) {
        drained = true;
        break;
      }
      await new Promise(r => setTimeout(r, drainPollIntervalMs));
    }
    if (!drained) {
      await saveDurableRemovalState(accountId, { stage: 'drain_timeout' });
      return {
        ok: false,
        code: 'DRAIN_TIMEOUT',
        state: 'drain_timeout',
        error: '진행 중인 요청이 아직 종료되지 않았습니다',
        retryable: true,
        accountId,
      };
    }

    // Step 3: CLI logout via managedHome (NO isManagedHome skip! NO cleanupHome!)
    const logoutRes = await runLogout(managedHome, account.codexBin || codexBin);
    if (!logoutRes.ok) {
      const safeErr = sanitizeErrorMessage(logoutRes.error);
      await saveDurableRemovalState(accountId, { stage: 'logout_failed', error: safeErr });
      return {
        ok: false,
        code: 'LOGOUT_FAILED',
        state: 'logout_failed',
        error: `로그아웃 실패: ${safeErr}`,
        retryable: true,
        accountId,
      };
    }

    // Step 4: Remove from config & confirm reload
    let removed = false;
    await updateConfig(cfg => {
      const idx = cfg.accounts.findIndex(a => a.name === accountId);
      if (idx >= 0) {
        cfg.accounts.splice(idx, 1);
        removed = true;
      }
    });
    if (!removed) {
      return { ok: false, code: 'ACCOUNT_NOT_FOUND', error: '해당 계정을 찾을 수 없습니다' };
    }

    const reload2 = await callReload();
    if (!reload2.ok) {
      const safeErr = sanitizeErrorMessage(reload2.error);
      await saveDurableRemovalState(accountId, { stage: 'removed_reload_pending', error: safeErr });
      return {
        ok: true,
        state: 'removed_reload_pending',
        error: `설정에서는 제거했지만 reload 확인에 실패했습니다: ${safeErr}`,
        retryable: true,
        accountId,
      };
    }

    await clearDurableRemovalState(accountId);
    await clearAllReloadFailed();
    identityCache.clear();
    return { ok: true, state: 'removed', accountId };
  }

  async function removeSlot(options = {}) {
    if (currentOperation) {
      return { ok: false, code: 'OP_IN_PROGRESS', error: '다른 슬롯 작업이 진행 중입니다' };
    }
    if (isLoginInProgress()) {
      return { ok: false, code: 'LOGIN_IN_PROGRESS', error: '로그인 진행 중에는 슬롯을 제거할 수 없습니다' };
    }

    currentOperation = { type: 'remove', id: options.accountId };
    try {
      return await internalRemoveSlot(options);
    } catch (err) {
      if (err instanceof SlotError) return { ok: false, error: err.message, code: err.code };
      return { ok: false, error: sanitizeErrorMessage(err.message) };
    } finally {
      currentOperation = null;
    }
  }

  async function retrySlot({ accountId, slotId } = {}) {
    if (currentOperation) {
      return { ok: false, code: 'OP_IN_PROGRESS', error: '다른 슬롯 작업이 진행 중입니다' };
    }
    if (isLoginInProgress()) {
      return { ok: false, code: 'LOGIN_IN_PROGRESS', error: '로그인 진행 중에는 재시도할 수 없습니다' };
    }

    currentOperation = { type: 'retry', id: accountId || slotId || 'retry' };
    try {
      const dState = await readDurableState();
      if (accountId && dState.pendingRemovals?.[accountId]) {
        const pending = dState.pendingRemovals[accountId];
        if (pending?.stage === 'removed_reload_pending') {
          const reloadRes = await callReload();
          if (reloadRes.ok) {
            await clearDurableRemovalState(accountId);
            await clearAllReloadFailed();
            identityCache.clear();
            return { ok: true, state: 'removed', accountId };
          }
          const safeErr = sanitizeErrorMessage(reloadRes.error);
          await saveDurableRemovalState(accountId, { stage: 'removed_reload_pending', error: safeErr });
          return {
            ok: false,
            code: 'RELOAD_FAILED',
            state: 'removed_reload_pending',
            error: `reload 확인 실패: ${safeErr}`,
            retryable: true,
            accountId,
          };
        }
        return await internalRemoveSlot({ accountId, confirm: true });
      }

      if (accountId && dState.registeredReloadFailed?.[accountId]) {
        const reloadRes = await callReload();
        if (reloadRes.ok) {
          await clearAllReloadFailed();
          return { ok: true, state: 'success', accountId };
        }
        const safeErr = sanitizeErrorMessage(reloadRes.error);
        return {
          ok: false,
          code: 'RELOAD_FAILED',
          state: 'registered_reload_failed',
          error: `reload 확인 실패: ${safeErr}`,
          retryable: true,
          accountId,
        };
      }

      if (activeLogin && activeLogin.state === 'registered_reload_failed') {
        const reloadRes = await callReload();
        if (reloadRes.ok) {
          await clearAllReloadFailed();
          return { ok: true, state: 'success' };
        }
        const safeErr = sanitizeErrorMessage(reloadRes.error);
        return {
          ok: false,
          code: 'RELOAD_FAILED',
          state: 'registered_reload_failed',
          error: safeErr,
          retryable: true,
        };
      }

      // Handle relogin_reload_failed: retry only calls reload, does not redo relogin
      if (accountId && dState.reloginReloadFailed?.[accountId]) {
        const reloadRes = await callReload();
        if (reloadRes.ok) {
          await clearAllReloadFailed();
          return { ok: true, state: 'success', accountId };
        }
        const safeErr = sanitizeErrorMessage(reloadRes.error);
        await saveReloginReloadFailed(accountId, safeErr);
        return {
          ok: false,
          code: 'RELOAD_FAILED',
          state: 'relogin_reload_failed',
          error: `reload 확인 실패: ${safeErr}`,
          retryable: true,
          accountId,
        };
      }

      if (activeLogin && activeLogin.state === 'relogin_reload_failed') {
        const reloadRes = await callReload();
        if (reloadRes.ok) {
          await clearAllReloadFailed();
          return { ok: true, state: 'success' };
        }
        const safeErr = sanitizeErrorMessage(reloadRes.error);
        return {
          ok: false,
          code: 'RELOAD_FAILED',
          state: 'relogin_reload_failed',
          error: safeErr,
          retryable: true,
        };
      }

      return { ok: false, code: 'NOT_FOUND', error: '재시도할 대상이 없습니다' };
    } catch (err) {
      if (err instanceof SlotError) return { ok: false, error: err.message, code: err.code };
      return { ok: false, error: sanitizeErrorMessage(err.message) };
    } finally {
      currentOperation = null;
    }
  }

  async function getDurableStatus() {
    const dState = await readDurableState();
    return {
      activeLogin: activeLogin ? publicLoginState(activeLogin) : null,
      pendingRemovals: Object.values(dState.pendingRemovals || {}),
      registeredReloadFailed: Object.values(dState.registeredReloadFailed || {}),
      reloginReloadFailed: Object.values(dState.reloginReloadFailed || {}),
    };
  }

  async function getSlotIdentities() {
    const cfg = await readConfig();
    const adp = await getAdapter();
    const identities = [];

    for (const acct of cfg.accounts) {
      const name = acct.name;
      const expectedEmail = acct.email || null;
      let loggedInEmail = null;
      let match = 'unknown';

      if (!acct.authFile || typeof acct.authFile !== 'string') {
        identities.push({ name, expectedEmail, loggedInEmail: null, match: 'unknown' });
        continue;
      }

      try {
        const cached = identityCache.get(acct.authFile);
        let parsed = null;
        let mtimeMs = null;

        try {
          if (typeof stat === 'function') {
            const st = await stat(acct.authFile);
            mtimeMs = st?.mtimeMs ?? null;
          }
        } catch (_) {}

        const now = Date.now();
        if (cached && (
          (mtimeMs !== null && cached.mtimeMs === mtimeMs && now - cached.timestamp < 5000) ||
          (mtimeMs === null && now - cached.timestamp < 5000)
        )) {
          parsed = cached.parsed;
        } else {
          const raw = JSON.parse(await readFile(acct.authFile, 'utf-8'));
          if (!adp.parseCodexCredentialsJson) {
            throw new Error('canonical credential parser가 필요합니다');
          }
          const fullParsed = parseManagedAuthFile(raw, adp.parseCodexCredentialsJson);
          parsed = {
            email: fullParsed.email || null,
            accountUuid: fullParsed.accountUuid || null,
          };
          identityCache.set(acct.authFile, { parsed, mtimeMs, timestamp: now });
        }

        if (parsed) {
          loggedInEmail = parsed.email || null;
          if (acct.accountUuid) {
            match = (parsed.accountUuid && acct.accountUuid === parsed.accountUuid) ? 'ok' : 'mismatch';
          } else if (expectedEmail && loggedInEmail) {
            match = (expectedEmail.trim().toLowerCase() === loggedInEmail.trim().toLowerCase()) ? 'ok' : 'mismatch';
          } else {
            match = 'unknown';
          }
        }
      } catch (_) {
        loggedInEmail = null;
        match = 'unknown';
      }

      identities.push({
        name,
        expectedEmail,
        loggedInEmail,
        match,
      });
    }

    return identities;
  }

  async function close() {
    isClosed = true;
    if (activeLogin && !TERMINAL_LOGIN_STATES.has(activeLogin.state)) {
      const session = activeLogin;
      session.cancelled = true;
      session.state = 'cancelled';
      session.error = '서버가 종료되었습니다';
      if (session.proc) {
        try { session.proc.kill(); } catch (_) {}
        await new Promise(r => {
          session.proc.once('close', r);
          setTimeout(r, 1500);
        });
      }
      await cleanupHome(session.home);
    }
    currentOperation = null;
  }

  return {
    startLogin,
    getLoginStatus,
    cancelLogin,
    startRelogin,
    removeSlot,
    retrySlot,
    getDurableStatus,
    getSlotIdentities,
    close,
  };
}
