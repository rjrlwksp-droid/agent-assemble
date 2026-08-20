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
// ─────────────────────────────────────────────────────────────────────────────

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';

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

let _client = null;   // { proc, send, waitFor, stop }

/**
 * NDJSON フレーミング + JSON-RPC 2.0 (id なし通知含む) のクライアント。
 * @param {string} codexBin  codex 実行ファイルのパス
 * @param {string} codexDir  PATH に追加するディレクトリ
 * @returns {{ send, waitFor, stop, proc }}
 */
function createClient(codexBin, codexDir) {
  const env = {
    ...process.env,
    PATH: [codexDir, process.env.PATH || ''].filter(Boolean).join(delimiter),
  };

  const proc = spawn(codexBin, ['app-server', '--listen', 'stdio://'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env,
  });

  let reqId = 0;
  let lineBuf = '';
  const pending = new Map();   // id -> { resolve, reject }
  const notifHandlers = [];    // [{method?, handler}]
  let closed = false;

  proc.stdout.on('data', chunk => {
    lineBuf += chunk.toString('utf8');
    let nl;
    while ((nl = lineBuf.indexOf('\n')) !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }

      if (msg.id !== undefined) {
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
      const line = JSON.stringify({ id, method, params }) + '\n';
      proc.stdin.write(line);
    });
  }

  /**
   * 通知送信 (id なし)。
   */
  function notify(method, params) {
    const line = JSON.stringify(params !== undefined ? { method, params } : { method }) + '\n';
    proc.stdin.write(line);
  }

  /**
   * 特定 method の通知を1回だけ待つ Promise。
   */
  function waitFor(method, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = notifHandlers.findIndex(h => h._id === id);
        if (idx !== -1) notifHandlers.splice(idx, 1);
        reject(new Error(`timeout waiting for notification: ${method}`));
      }, timeoutMs);
      const id = Symbol();
      notifHandlers.push({
        method,
        _id: id,
        handler(msg) {
          clearTimeout(timer);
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

  return { proc, request, notify, waitFor, stop };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * app-server プロセスを起動し、JSON-RPC 初期化シーケンスを完了する。
 * すでに起動済みの場合は再利用する。
 *
 * @param {object} [opts]
 * @param {string} [opts.codexBin]  codex 実行ファイルパス (省略時は自動解決)
 * @returns {Promise<() => void>}  stop 関数を返す
 */
export async function startDaemon(opts = {}) {
  if (_client) return _client.stop.bind(_client);

  const codexDir = resolveCodexDir();
  const codexBin = opts.codexBin || resolveCodexBin(codexDir);

  const isBareCmd = !codexBin.includes('/') && !codexBin.includes('\\');
  if (!isBareCmd && !existsSync(codexBin)) {
    throw new Error(`[codex-appserver] codex binary not found: ${codexBin}`);
  }

  const client = createClient(codexBin, codexDir);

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

  // JSON-RPC 初期化シーケンス
  // Step 1: initialize リクエスト
  await client.request('initialize', {
    clientInfo: { name: 'codex-appserver-spike', title: null, version: '0.1.0' },
    capabilities: { experimentalApi: false, requestAttestation: false },
  });

  // Step 2: initialized 通知
  client.notify('initialized');

  _client = client;
  return () => {
    _client = null;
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
  if (effort) p.effort = effort;
  const result = await _client.request('thread/start', p);
  return { threadId: result.thread.id };
}

/**
 * スレッド上でターンを開始する。
 *
 * @param {string} threadId
 * @param {string} promptText
 * @returns {Promise<{turnId: string}>}
 */
export async function startTurn(threadId, promptText) {
  if (!_client) throw new Error('[codex-appserver] call startDaemon() first');
  const result = await _client.request('turn/start', {
    threadId,
    input: [{ type: 'text', text: promptText, text_elements: [] }],
  });
  return { turnId: result.turn.id };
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
    try {
      process.stderr.write('[selftest] starting daemon...\n');
      stop = await startDaemon();
      process.stderr.write('[selftest] daemon started\n');

      process.stderr.write('[selftest] creating thread...\n');
      const { threadId } = await startThread({ cwd: process.cwd() });
      process.stderr.write('[selftest] thread created\n');

      // 成功出力
      console.log(threadId);

      stop();
      process.exit(0);
    } catch (err) {
      if (stop) try { stop(); } catch {}
      console.log(`FAIL: ${err.message}`);
      process.exit(1);
    }
  })();
}
