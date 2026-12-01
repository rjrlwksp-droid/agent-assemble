#!/usr/bin/env node
// aa-mcp.mjs — hot-reloadable Agent Assemble MCP stdio shim.
// The implementation lives in aa-impl.mjs; this file owns only framing,
// request dispatch, and the detached background-process entry point.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const HERE = dirname(fileURLToPath(import.meta.url));
const IMPL_PATH = join(HERE, 'aa-impl.mjs');

let implementation = null;
let implementationMtime = null;
let lastConfigMtime = null;
let lastConfigHash = null;
let lastLoadError = null;
let lastFailedMtime = null;
let loadInFlight = null;

function resolveConfigPath() {
  const candidates = [
    process.env.AA_CONFIG,
    join(HERE, 'aa.config.jsonc'),
    join(HERE, 'config', 'aa.config.example.jsonc'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function getConfigState() {
  const configPath = resolveConfigPath();
  if (!configPath) return { mtime: 0, hash: '' };
  try {
    const st = statSync(configPath);
    const content = readFileSync(configPath, 'utf8');
    const hash = createHash('sha256').update(content).digest('hex');
    return { mtime: st.mtimeMs, hash };
  } catch {
    return { mtime: 0, hash: '' };
  }
}

function log(...parts) {
  process.stderr.write(`[aa-mcp] ${parts.join(' ')}\n`);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyErr(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function implementationError() {
  return lastLoadError
    ? `Failed to load aa-impl.mjs: ${lastLoadError}`
    : 'aa-impl.mjs is not loaded';
}

function hasRequiredExports(mod) {
  return Array.isArray(mod?.TOOLS) && typeof mod?.handleToolCall === 'function';
}

function toolsChanged(previous, next) {
  return JSON.stringify(previous || []) !== JSON.stringify(next || []);
}

async function loadImplementation() {
  let implMtime;
  try {
    implMtime = statSync(IMPL_PATH).mtimeMs;
  } catch (error) {
    lastLoadError = errorText(error);
    if (lastFailedMtime !== null) return implementation;
    lastFailedMtime = null;
    log(implementationError());
    return implementation;
  }

  const cfgState = getConfigState();
  const versionKey = `${implMtime}_${cfgState.mtime}_${cfgState.hash.slice(0, 8)}`;

  if (
    implementation &&
    implementationMtime === implMtime &&
    lastConfigMtime === cfgState.mtime &&
    lastConfigHash === cfgState.hash
  ) {
    return implementation;
  }

  if (loadInFlight) return loadInFlight;

  loadInFlight = (async () => {
    try {
      // The query string makes each mtime/hash a distinct ESM module instance.
      const next = await import('./aa-impl.mjs?v=' + versionKey);
      if (!hasRequiredExports(next)) {
        throw new Error('aa-impl.mjs must export TOOLS and handleToolCall');
      }

      const changed = implementation && toolsChanged(implementation.TOOLS, next.TOOLS);
      implementation = next;
      implementationMtime = implMtime;
      lastConfigMtime = cfgState.mtime;
      lastConfigHash = cfgState.hash;
      lastLoadError = null;
      lastFailedMtime = null;
      if (changed) {
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      }
      return implementation;
    } catch (error) {
      lastLoadError = errorText(error);
      if (lastFailedMtime !== versionKey) {
        lastFailedMtime = versionKey;
        log(implementationError());
      }
      // Keep serving the last known-good implementation. On the first load,
      // return null so the caller can send an explicit JSON-RPC error.
      return implementation;
    } finally {
      loadInFlight = null;
    }
  })();

  return loadInFlight;
}

// Load once before named compatibility exports are used by qa/parallel.test.mjs.
// Subsequent requests still go through loadImplementation(), which checks mtime.
await loadImplementation();

// Preserve the historical aa-mcp.mjs test/API surface while the implementation
// itself remains replaceable at runtime.
export function validateManyTasks(tasks) {
  if (!implementation?.validateManyTasks) throw new Error(implementationError());
  return implementation.validateManyTasks(tasks);
}

export function validateDispatchBatch(tasks) {
  if (!implementation?.validateDispatchBatch) throw new Error(implementationError());
  return implementation.validateDispatchBatch(tasks);
}

export async function reserve_delegate(args) {
  await loadImplementation();
  if (!implementation?.reserve_delegate && !implementation?.reserveDelegate) throw new Error(implementationError());
  const fn = implementation.reserve_delegate || implementation.reserveDelegate;
  return fn(args);
}
export const reserveDelegate = reserve_delegate;
export const reserve_relay = reserve_delegate;

async function handle(msg) {
  const { id, method, params } = msg;
  const impl = await loadImplementation();

  if (!impl) {
    if (id !== undefined) replyErr(id, -32603, implementationError());
    return;
  }

  if (method === 'initialize') {
    reply(id, {
      protocolVersion: (params && params.protocolVersion) || '2024-11-05',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'agent-assemble', version: '2.0.0' },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') { reply(id, {}); return; }
  if (method === 'tools/list') { reply(id, { tools: impl.TOOLS }); return; }
  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    try {
      const result = await impl.handleToolCall(name, args);
      reply(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
    } catch (error) {
      if (error?.code === -32601) {
        replyErr(id, -32601, errorText(error));
      } else {
        reply(id, {
          content: [{ type: 'text', text: JSON.stringify({ error: errorText(error) }, null, 2) }],
          isError: true,
        });
      }
    }
    return;
  }
  if (id !== undefined) replyErr(id, -32601, `unknown method: ${method}`);
}

function startServer() {
  const rl = readline.createInterface({ input: process.stdin });
  let requestQueue = Promise.resolve();
  rl.on('line', line => {
    const s = line.trim();
    if (!s) return;
    let msg;
    try {
      msg = JSON.parse(s);
    } catch {
      log('bad json line');
      return;
    }
    requestQueue = requestQueue
      .then(() => handle(msg))
      .catch(error => log('handler error: ' + errorText(error)));
  });

  log('Agent Assemble v0.4 up. hot_reload=aa-impl.mjs');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--aa-background') {
    const impl = await loadImplementation();
    if (!impl?.runBackgroundTask) {
      log(`background task failed: ${implementationError()}`);
      process.exitCode = 1;
    } else {
      await impl.runBackgroundTask(process.argv[3]).catch(error => {
        log(`background task failed: ${errorText(error)}`);
        process.exitCode = 1;
      });
    }
  } else {
    startServer();
  }
}
