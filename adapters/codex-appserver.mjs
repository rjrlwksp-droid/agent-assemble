// adapters/codex-appserver.mjs
// ─── Spike: codex app-server minimal client ───────────────────────────────────
//
// (a) 実測フレーミング方式:
//     改行区切り JSON (NDJSON / newline-delimited JSON)。
//     各メッセージは UTF-8 JSON 1行 + LF (\n)。Content-Length ヘッダーなし。
//     レスポンス: {"id":<n>,"result":{...}}\n または {"id":<n>,"error":{...}}\n
//     通知 (id なし): {"method":"...","params":{...},"emittedAtMs":<ms>}\n
//
// (b) データmon起動コマンド (Windows では daemon start は Unix 専用):
//     codex.exe app-server --listen stdio://
//     (codex app-server daemon start は Windows で
//      "Error: codex app-server daemon lifecycle is only supported on Unix platforms"
//      を返すため使用不可。代わりに直接 stdio プロセスを spawn する)
//
// (c) 観測した接続シーケンス:
//     1. { id:N, method:"initialize", params:{ clientInfo:{name,title,version}, capabilities:{...} } }\n
//     2. { method:"initialized" }\n  (通知、id なし)
//     3. 以降、通常リクエストを送信可能
//
//     thread/start: { id, method:"thread/start", params:{ model?, cwd? } }\n
//     turn/start:   { id, method:"turn/start", params:{ threadId, input:[UserInput] } }\n
//     turn/steer:   { id, method:"turn/steer", params:{ threadId, expectedTurnId, input:[UserInput] } }\n
//     turn/interrupt: { id, method:"turn/interrupt", params:{ threadId, turnId } }\n
//     thread/list:  { id, method:"thread/list", params:{} }\n
//     thread/read:  { id, method:"thread/read", params:{ threadId } }\n
//
// (d) 実測で確認した注意事項:
//     - gpt-4o-mini は "Codex" モデルとしてサポートされていない旨の 400 エラーが出る
//       (turn 自体は start され、status:failed となる — thread/turn の id は取得可能)
//     - turn/steer の expectedTurnId は現在活性ターン id と一致しないと失敗
//     - daemon start は Windows では使用不可 (exit 1 + エラー文)
//
// (e) 2026-08-20 のこの実行環境で --selftest を実行した観測 (実装失敗ではなく
//     app-server の upstream 接続失敗): turn/completed は届かず 120 秒後に
//     SELFTEST_FAIL turn timed out: status=inProgress となった。codex.exe stderr の原文:
//     "failed to connect to websocket: IO error: 액세스 권한에 의해 숨겨진 소켓에 액세스를 시도했습니다. (os error 10013), url: wss://api.openai.com/v1/responses"
//     app-server 通知の原文には "Reconnecting... 2/5"、"Reconnecting... 3/5"、
//     "Reconnecting... 4/5"、"Reconnecting... 5/5" が含まれた。
// ─────────────────────────────────────────────────────────────────────────────

import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, delimiter, isAbsolute } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { capEffort } from './effort-policy.mjs';

// ─── bin 解決 (codex.mjs の resolveCodexDir/resolveCodexBin を複製) ──────────
const HOME = process.env.USERPROFILE || process.env.HOME || homedir();
const CODEX_DIR_ENV = process.env.AA_CODEX_DIR;

function latestCodexBinDir() {
  const roots = [
    join(HOME, 'AppData', 'Local', 'OpenAI', 'Codex', 'bin'),
    join(HOME, 'AppData', 'Local', 'OpenAI', 'ChatGPT', 'bin'),
  ];
  const exeNames = process.platform === 'win32' ? ['codex.exe', 'chatgpt.exe'] : ['codex', 'chatgpt'];
  const hits = [];
  for (const root of roots) {
    try {
      readdirSync(root, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .forEach(e => {
          const dir = join(root, e.name);
          for (const exeName of exeNames) {
            const exe = join(dir, exeName);
            if (existsSync(exe)) { hits.push({ dir, mtime: statSync(exe).mtimeMs }); break; }
          }
        });
    } catch { /* root missing */ }
  }
  return hits.sort((a, b) => b.mtime - a.mtime)[0]?.dir || null;
}

function resolveCodexDir() {
  if (CODEX_DIR_ENV) return CODEX_DIR_ENV;
  const exeNames = process.platform === 'win32' ? ['codex.exe', 'chatgpt.exe'] : ['codex', 'chatgpt'];
  const candidates = [
    join(HOME, '.codex', 'plugins', '.plugin-appserver'),
    join(HOME, '.chatgpt', 'plugins', '.plugin-appserver'),
    latestCodexBinDir(),
  ].filter(Boolean);
  return candidates.find(dir =>
    exeNames.some(exe => existsSync(join(dir, exe)))
  ) || '';
}

function resolveCodexBin(codexDir) {
  const dir = codexDir || resolveCodexDir();
  const exeNames = process.platform === 'win32' ? ['codex.exe', 'chatgpt.exe'] : ['codex', 'chatgpt'];
  for (const name of exeNames) {
    const candidate = join(dir, name);
    if (dir && existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'codex.exe' : 'codex';
}

// ─── AppServerClient ──────────────────────────────────────────────────────────
// 単一プロセス内で共有するシングルトン的クライアント。
// startDaemon() で起動し、返り値の stop() で終了する。

let _client = null;   // { proc, request, notify, waitFor, stop, isClosed }
let _clientCodexHome = null;
let _clientAccountPool = null;
let _clientAccountId = null;
let _clientTeamCodexBaseUrl = null;
let _clientTeamCodexModulePath = null;
const _approvals = [];
const _turns = new Map();
const _threadModels = new Map();

/**
 * NDJSON フレーミング + JSON-RPC 2.0 (id なし通知含む) のクライアント。
 * @param {string} codexBin  codex 実行ファイルのパス
 * @param {string[]} spawnArgs  spawn 引数配列
 * @param {string} codexDir  PATH に追加する ディレクトリ
 * @returns {{ send, waitFor, stop, proc, isClosed }}
 */
export function buildCodexAppServerEnv(codexDir, codexHome, baseEnv = process.env) {
  return {
    ...baseEnv,
    PATH: [codexDir, baseEnv.PATH || ''].filter(Boolean).join(delimiter),
    ...(codexHome ? { CODEX_HOME: codexHome } : {}),
  };
}

function createClient(codexBin, spawnArgs, codexDir, codexHome) {
  const env = buildCodexAppServerEnv(codexDir, codexHome);

  const proc = spawn(codexBin, spawnArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env,
  });

  let reqId = 0;
  let lineBuf = '';
  const pending = new Map();   // id -> { resolve, reject }
  const notifHandlers = [];    // [{method?, handler}]
  let serverRequestHandler = null;
  let closed = false;

  function writeMessage(message) {
    if (closed) throw new Error('client is closed');
    proc.stdin.write(JSON.stringify(message) + '\n');
  }

  function sendServerResponse(id, result) {
    if (closed) return;
    try { writeMessage({ id, result }); } catch { /* process is stopping */ }
  }

  function sendServerError(id, err) {
    if (closed) return;
    const error = err?.rpcError || {
      code: err?.code || -32000,
      message: err?.message || String(err),
    };
    try { writeMessage({ id, error }); } catch { /* process is stopping */ }
  }

  proc.stdout.on('data', chunk => {
    lineBuf += chunk.toString('utf8');
    let nl;
    while ((nl = lineBuf.indexOf('\n')) !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }

      if (msg.id !== undefined && msg.method) {
        // ServerRequest: opposite-direction JSON-RPC request.
        if (serverRequestHandler) {
          Promise.resolve()
            .then(() => serverRequestHandler(msg))
            .then(result => sendServerResponse(msg.id, result), err => sendServerError(msg.id, err));
        } else {
          sendServerError(msg.id, Object.assign(new Error(`unhandled server request: ${msg.method}`), { code: -32601 }));
        }
      } else if (msg.id !== undefined) {
        // Response to a request
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'rpc error'), { rpcError: msg.error }));
          else p.resolve(msg.result);
        }
      } else if (msg.method) {
        // Notification
        for (const h of notifHandlers) {
          if (!h.method || h.method === msg.method) h.handler(msg);
        }
      }
    }
  });

  proc.on('error', err => {
    closed = true;
    for (const [, p] of pending) p.reject(err);
    pending.clear();
  });

  proc.on('exit', code => {
    closed = true;
    const err = new Error(`app-server exited with code ${code}`);
    for (const [, p] of pending) p.reject(err);
    pending.clear();
  });

  /**
   * JSON-RPC リクエスト送信 → レスポンスを Promise で返す。
   */
  function request(method, params) {
    if (closed) return Promise.reject(new Error('client is closed'));
    const id = ++reqId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try { writeMessage({ id, method, params }); }
      catch (err) { pending.delete(id); reject(err); }
    });
  }

  /**
   * 通知送信 (id なし)。
   */
  function notify(method, params) {
    writeMessage(params !== undefined ? { method, params } : { method });
  }

  function onNotification(handler) {
    const entry = { handler };
    notifHandlers.push(entry);
    return () => {
      const idx = notifHandlers.indexOf(entry);
      if (idx !== -1) notifHandlers.splice(idx, 1);
    };
  }

  function onServerRequest(handler) {
    serverRequestHandler = handler;
  }

  /**
   * 特定 method の通知を1回だけ待つ Promise。
   */
  function waitFor(method, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const numericTimeout = Number(timeoutMs);
      const hasTimeout = Number.isFinite(numericTimeout) && numericTimeout > 0;
      const timer = hasTimeout ? setTimeout(() => {
        const idx = notifHandlers.findIndex(h => h._id === id);
        if (idx !== -1) notifHandlers.splice(idx, 1);
        reject(new Error(`timeout waiting for notification: ${method}`));
      }, numericTimeout) : null;
      const id = Symbol();
      notifHandlers.push({
        method,
        _id: id,
        handler(msg) {
          if (timer) clearTimeout(timer);
          const idx = notifHandlers.findIndex(h => h._id === id);
          if (idx !== -1) notifHandlers.splice(idx, 1);
          resolve(msg);
        },
      });
    });
  }

  function stop() {
    closed = true;
    try { proc.stdin.end(); } catch {}
    try { proc.kill(); } catch {}
  }

  return { proc, request, notify, waitFor, onNotification, onServerRequest, stop, isClosed: () => closed || proc.killed || proc.exitCode !== null };
}

// ─── Public API ───────────────────────────────────────────────────────────────

function cloneJson(value) {
  if (value === undefined) return undefined;
  return typeof structuredClone === 'function'
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

function approvalResponseFor(msg) {
  switch (msg.method) {
    case 'item/commandExecution/requestApproval':
      return { decision: 'accept' };
    case 'item/fileChange/requestApproval':
      return { decision: 'accept' };
    case 'item/permissions/requestApproval':
      return {
        permissions: cloneJson(msg.params?.permissions || {}),
        scope: 'turn',
        strictAutoReview: false,
      };
    case 'execCommandApproval':
      return { decision: 'approved' };
    case 'applyPatchApproval':
      return { decision: 'approved' };
    default:
      throw Object.assign(new Error(`unsupported server request: ${msg.method}`), { code: -32601 });
  }
}

function handleServerRequest(msg) {
  const response = approvalResponseFor(msg);
  _approvals.push({
    method: msg.method,
    params: cloneJson(msg.params),
    decidedAt: new Date().toISOString(),
  });
  return response;
}

function turnKey(threadId, turnId) {
  return `${threadId}\u0000${turnId}`;
}

function getTurnState(threadId, turnId) {
  const key = turnKey(threadId, turnId);
  let state = _turns.get(key);
  if (!state) {
    state = {
      threadId,
      turnId,
      status: 'inProgress',
      completed: false,
      items: [],
      waiters: [],
    };
    _turns.set(key, state);
  }
  return state;
}

function turnResult(state, timedOut) {
  return {
    status: state.status,
    completed: state.completed,
    items: state.items.slice(),
    timedOut,
  };
}

function handleNotification(msg) {
  if (msg.method === 'item/completed') {
    const params = msg.params || {};
    if (params.threadId && params.turnId) {
      const state = getTurnState(params.threadId, params.turnId);
      if (params.item !== undefined) state.items.push(params.item);
    }
    return;
  }

  if (msg.method === 'turn/completed') {
    const params = msg.params || {};
    const turn = params.turn || {};
    if (!params.threadId || !turn.id) return;
    const state = getTurnState(params.threadId, turn.id);
    state.status = turn.status || state.status;
    if (Array.isArray(turn.items)) state.items = turn.items.slice();
    state.completed = true;
    for (const waiter of state.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(turnResult(state, false));
    }
  }
}

/**
 * app-server プロセスを起動し、JSON-RPC 初期化シーケンスを完了する。
 * すでに起動済みの場合は再利用する。
 *
 * @param {object} [opts]
 * @param {string} [opts.codexBin]  codex 実行ファイルパス (省略時は自動解決)
 * @returns {Promise<() => void>}  stop 関数を返す
 */
export async function startDaemon(opts = {}) {
  const codexHome = opts.codexHome || null;
  const accountPool = opts.accountPool || null;
  const accountId = opts.accountName || opts.accountId || opts.account_id || null;
  if (codexHome && !isAbsolute(codexHome)) {
    throw new Error('[codex-appserver] codexHome must be an absolute path');
  }

  let spawnArgs = ['app-server', '--listen', 'stdio://'];
  if (accountPool === 'teamcodex') {
    if (!opts.teamcodex || opts.teamcodex.enabled !== true) {
      throw new Error('[codex-appserver] TeamCodex pool is disabled or not configured');
    }
    const helper = await import('./teamcodex-helper.mjs');
    const proxyResult = await helper.getTeamCodexProxyArgs(opts.teamcodex, ['app-server', '--listen', 'stdio://'], { accountName: accountId });
    spawnArgs = proxyResult.args;
  }

  if (_client) {
    if (_client.isClosed()) {
      _client = null;
      _clientCodexHome = null;
      _clientAccountPool = null;
      _clientAccountId = null;
      _clientTeamCodexBaseUrl = null;
      _clientTeamCodexModulePath = null;
    } else {
      if (_clientCodexHome !== codexHome) {
        throw new Error('[codex-appserver] running daemon uses a different CODEX_HOME');
      }
      if (_clientAccountPool !== accountPool) {
        throw new Error('[codex-appserver] running daemon uses a different account_pool');
      }
      if (_clientAccountId !== accountId) {
        throw new Error('[codex-appserver] running daemon uses a different account_id');
      }
      if (accountPool === 'teamcodex') {
        if (_clientTeamCodexBaseUrl !== (opts.teamcodex?.base_url || null)) {
          throw new Error('[codex-appserver] running daemon uses a different TeamCodex base_url');
        }
        if (_clientTeamCodexModulePath !== (opts.teamcodex?.module_path || null)) {
          throw new Error('[codex-appserver] running daemon uses a different TeamCodex module_path');
        }
      }
      return _client.stop.bind(_client);
    }
  }

  _approvals.length = 0;
  _turns.clear();
  _threadModels.clear();

  const codexDir = resolveCodexDir();
  const codexBin = opts.codexBin || resolveCodexBin(codexDir);

  const isBareCmd = !codexBin.includes('/') && !codexBin.includes('\\');
  if (!isBareCmd && !existsSync(codexBin)) {
    throw new Error(`[codex-appserver] codex binary not found: ${codexBin}`);
  }

  const client = createClient(codexBin, spawnArgs, codexDir, codexHome);
  client.onServerRequest(handleServerRequest);
  client.onNotification(handleNotification);

  // Await spawn error (give it 500ms)
  await new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => { done = true; resolve(); }, 500);
    client.proc.on('error', err => {
      if (done) return;
      clearTimeout(timer); done = true; reject(err);
    });
    client.proc.on('exit', code => {
      if (done) return;
      clearTimeout(timer); done = true;
      reject(new Error(`app-server exited immediately with code ${code}`));
    });
  });

  try {
    // JSON-RPC 初期化シーケンス
    // Step 1: initialize リクエスト
    await client.request('initialize', {
      clientInfo: { name: 'codex-appserver-spike', title: null, version: '0.1.0' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });

    // Step 2: initialized 通知
    client.notify('initialized');
  } catch (err) {
    client.stop();
    throw err;
  }

  _client = client;
  _clientCodexHome = codexHome;
  _clientAccountPool = accountPool;
  _clientAccountId = accountId;
  _clientTeamCodexBaseUrl = accountPool === 'teamcodex' ? (opts.teamcodex?.base_url || null) : null;
  _clientTeamCodexModulePath = accountPool === 'teamcodex' ? (opts.teamcodex?.module_path || null) : null;
  return () => {
    _client = null;
    _clientCodexHome = null;
    _clientAccountPool = null;
    _clientAccountId = null;
    _clientTeamCodexBaseUrl = null;
    _clientTeamCodexModulePath = null;
    _threadModels.clear();
    client.stop();
  };
}

/**
 * 新しいスレッドを開始する。
 *
 * @param {object} [params]
 * @param {string} [params.cwd]    作業ディレクトリ
 * @param {string} [params.model]  モデル名
 * @param {string} [params.effort] 推論 effort
 * @returns {Promise<{threadId: string}>}
 */
export async function startThread({ cwd, model, effort } = {}) {
  if (!_client) throw new Error('[codex-appserver] call startDaemon() first');
  const p = {};
  if (cwd) p.cwd = cwd;
  if (model) p.model = model;
  p.config = { model_reasoning_effort: capEffort(effort, 'medium', model) };
  const result = await _client.request('thread/start', p);
  const threadId = result.thread?.id;
  if (threadId && model) {
    _threadModels.set(threadId, model);
  }
  return { threadId };
}

/**
 * スレッド上でターンを開始する。
 *
 * @param {string} threadId
 * @param {string} promptText
 * @param {object} [opts]
 * @param {string|object} [opts.approvalPolicy='never']
 * @param {string|object} [opts.sandbox='workspace-write']
 * @param {string} [opts.cwd]
 * @param {string} [opts.model]
 * @param {string} [opts.effort]
 * @returns {Promise<{turnId: string}>}
 */
export async function startTurn(
  threadId,
  promptText,
  {
    approvalPolicy = 'never',
    sandbox = 'workspace-write',
    cwd,
    model,
    effort,
  } = {},
) {
  if (!_client) throw new Error('[codex-appserver] call startDaemon() first');
  const params = {
    threadId,
    input: [{ type: 'text', text: promptText, text_elements: [] }],
    approvalPolicy,
    sandboxPolicy: normalizeSandboxPolicy(sandbox),
  };
  if (cwd) params.cwd = cwd;
  if (model) {
    params.model = model;
  }
  const effectiveModel = model || _threadModels.get(threadId) || null;
  if (effort !== undefined) {
    params.effort = capEffort(effort, 'medium', effectiveModel);
  }

  const result = await _client.request('turn/start', params);
  const turnId = result.turn.id;
  if (threadId && model) {
    _threadModels.set(threadId, model);
  }
  const state = getTurnState(threadId, turnId);
  state.status = result.turn.status || state.status;
  if (Array.isArray(result.turn.items) && state.items.length === 0) {
    state.items = result.turn.items.slice();
  }
  return { turnId };
}

function normalizeSandboxPolicy(sandbox) {
  if (sandbox && typeof sandbox === 'object') return sandbox;
  switch (sandbox) {
    case 'read-only':
    case 'readOnly':
      return { type: 'readOnly' };
    case 'workspace-write':
    case 'workspaceWrite':
      return { type: 'workspaceWrite' };
    case 'danger-full-access':
    case 'dangerFullAccess':
      return { type: 'dangerFullAccess' };
    default:
      throw new Error(`[codex-appserver] unsupported sandbox policy: ${String(sandbox)}`);
  }
}

/**
 * ターン終了通知を待つ。timeoutMs 超過時は例外にせず timedOut: true を返す。
 * timeoutMs <= 0 の場合はタイマーなしでターン完了時まで無制限に待機。
 */
export async function waitTurn(threadId, turnId, timeoutMs = 45_000) {
  if (!_client) throw new Error('[codex-appserver] call startDaemon() first');
  const state = getTurnState(threadId, turnId);
  if (state.completed) return turnResult(state, false);

  const numericTimeout = Number(timeoutMs);
  const hasTimeout = Number.isFinite(numericTimeout) && numericTimeout > 0;
  return new Promise(resolve => {
    const waiter = {
      timer: hasTimeout
        ? setTimeout(() => {
            const idx = state.waiters.indexOf(waiter);
            if (idx !== -1) state.waiters.splice(idx, 1);
            resolve(turnResult(state, true));
          }, numericTimeout)
        : null,
      resolve,
    };
    state.waiters.push(waiter);
  });
}

/**
 * 実行中のターンに対してステアリングメッセージを送る。
 * expectedTurnId が現在活性のターンと一致しない場合は失敗する。
 *
 * @param {string} threadId
 * @param {string} turnId         現在活性ターンの id (expectedTurnId)
 * @param {string} messageText
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export async function steerTurn(threadId, turnId, messageText) {
  if (!_client) throw new Error('[codex-appserver] call startDaemon() first');
  try {
    await _client.request('turn/steer', {
      threadId,
      expectedTurnId: turnId,
      input: [{ type: 'text', text: messageText, text_elements: [] }],
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

/**
 * 実行中のターンを中断する。
 *
 * @param {string} threadId
 * @param {string} turnId
 * @returns {Promise<{ok: boolean}>}
 */
export async function interruptTurn(threadId, turnId) {
  if (!_client) throw new Error('[codex-appserver] call startDaemon() first');
  await _client.request('turn/interrupt', { threadId, turnId });
  return { ok: true };
}

/**
 * スレッド一覧を取得する。
 *
 * @returns {Promise<Array<{threadId: string, [key: string]: any}>>}
 */
export async function listThreads() {
  if (!_client) throw new Error('[codex-appserver] call startDaemon() first');
  const result = await _client.request('thread/list', {});
  return (result.data || []).map(t => ({ threadId: t.id, ...t }));
}

/**
 * 指定スレッドを app-server から削除する。
 * スキーマに存在する thread/delete を使い、archive は残さない。
 */
export async function closeThread(threadId) {
  if (!_client) throw new Error('[codex-appserver] call startDaemon() first');
  await _client.request('thread/delete', { threadId });
  _threadModels.delete(threadId);
  return { ok: true };
}

/**
 * 自動承認した ServerRequest の監査記録を返す。
 */
export function getApprovals() {
  return _approvals.map(entry => ({
    method: entry.method,
    params: cloneJson(entry.params),
    decidedAt: entry.decidedAt,
  }));
}

/**
 * 指定スレッドを読み込む。
 *
 * @param {string} threadId
 * @returns {Promise<object>}
 */
export async function readThread(threadId) {
  if (!_client) throw new Error('[codex-appserver] call startDaemon() first');
  return _client.request('thread/read', { threadId });
}

// ─── Self-test (--selftest) ───────────────────────────────────────────────────
// 実行: node adapters/codex-appserver.mjs --selftest
// 成功: threadId を標準出力に出力し exit 0
// 失敗: 失敗地点を標準出力に出力し exit 1
if (process.argv.includes('--selftest')) {
  (async () => {
    let stop;
    let threadId;
    let testFilePath;
    let failure;
    const testDir = mkdtempSync(join(tmpdir(), 'codex-appserver-selftest-'));
    testFilePath = join(testDir, 'created-by-turn.txt');
    try {
      process.stderr.write('[selftest] starting daemon...\n');
      stop = await startDaemon();
      process.stderr.write('[selftest] daemon started\n');

      process.stderr.write('[selftest] creating thread...\n');
      ({ threadId } = await startThread({ cwd: testDir }));
      process.stderr.write('[selftest] thread created\n');

      process.stderr.write('[selftest] starting file-creation turn...\n');
      const { turnId } = await startTurn(
        threadId,
        'Create exactly one file named created-by-turn.txt in the current working directory. ' +
          'Write exactly this UTF-8 text, with no extra text: CODEX_APPSERVER_SELFTEST_OK. ' +
          'Do not create or modify any other file or directory, and do not create .serena.',
        {
          approvalPolicy: 'on-request',
          sandbox: 'workspace-write',
          cwd: testDir,
        },
      );
      const outcome = await waitTurn(threadId, turnId, 120_000);
      if (!outcome.completed) {
        throw new Error(`turn timed out: status=${outcome.status}`);
      }
      if (outcome.status !== 'completed') {
        throw new Error(`turn ended with status=${outcome.status}`);
      }
      if (!existsSync(testFilePath)) {
        throw new Error(`file was not created: ${testFilePath}`);
      }
      const actual = readFileSync(testFilePath, 'utf8');
      if (actual !== 'CODEX_APPSERVER_SELFTEST_OK') {
        throw new Error(`file content mismatch: ${JSON.stringify(actual)}`);
      }
    } catch (err) {
      failure = err;
    }

    if (threadId) {
      try {
        await closeThread(threadId);
      } catch (err) {
        if (!failure) failure = new Error(`closeThread failed: ${err.message}`);
      }
    }
    if (stop) try { stop(); } catch (err) {
      if (!failure) failure = new Error(`stop failed: ${err.message}`);
    }

    if (failure) {
      const reason = String(failure?.message || failure).replace(/[\r\n]+/g, ' ');
      console.log(`SELFTEST_FAIL ${reason}`);
      process.exit(1);
    }

    console.log(`SELFTEST_OK ${testFilePath}`);
    process.exit(0);
  })();
}
