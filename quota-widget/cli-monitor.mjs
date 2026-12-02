import { existsSync, realpathSync, watch } from 'node:fs';
import { get } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_UPSTREAM, normalizeStatus, readAaState, readAntigravitySnapshot,
  readTosQuarantineAlerts, validateUpstreamUrl,
} from './server.mjs';

const DEFAULT_STATUS = 'http://127.0.0.1:3470/api/status';
const BODY_LIMIT = 64 * 1024;
const CONFIG = join(homedir(), '.config');
const AG2_HINT = String.raw`AG2 미연결: agy에서 /statusline C:\Users\허동호\AA\quota-widget\agy-statusline.cmd 실행`;
const AG_POOLS = [
  ['agy1-gemini', 'AG1 Gem', 'agy-1'], ['agy1-claude', 'AG1 Cla', 'agy-1'],
  ['agy2-gemini', 'AG2 Gem', 'agy-2'], ['agy2-claude', 'AG2 Cla', 'agy-2'],
];
const SGR = /\x1b\[[0-9;]*m/g;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const wide = /[\u1100-\u115f\u231a-\u231b\u2329-\u232a\u2e80-\u303e\u3040-\ua4cf\ua960-\ua97c\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{1f200}-\u{1f251}\u{20000}-\u{3fffd}]/u;
const emoji = /\p{Emoji_Presentation}|\p{Regional_Indicator}|\ufe0f|\u20e3/u;
const zeroWidth = /[\p{M}\p{Cc}\p{Cf}\u1160-\u11ff\ud7b0-\ud7ff]/gu;

export function validateLoopbackUrl(value) {
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1(?::\d+)?(?:\/[^\s\\?#]*)?$/u.test(value)) {
    throw new Error('URL must use http://127.0.0.1 without userinfo, query, or fragment');
  }
  const url = new URL(value);
  if (url.port === '0') throw new Error('URL port must be nonzero');
  return url.href;
}

export function parseCliArgs(args, env = process.env) {
  const options = { once: false, json: false, noColor: Object.hasOwn(env, 'NO_COLOR'), interval: 5, statusUrl: DEFAULT_STATUS, help: false };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--once') options.once = true;
    else if (flag === '--json') options.json = options.once = true;
    else if (flag === '--no-color') options.noColor = true;
    else if (flag === '--help') options.help = true;
    else if (flag === '--status-url') options.statusUrl = validateLoopbackUrl(args[++index]);
    else if (flag === '--interval') {
      const input = args[++index];
      const seconds = Number(input);
      if (!input?.trim() || !Number.isFinite(seconds)) throw new Error('--interval requires a number');
      options.interval = Math.min(300, Math.max(2, seconds));
    } else throw new Error('Unknown argument; see --help');
  }
  return options;
}

export function displayWidth(text) {
  let width = 0;
  for (const { segment } of graphemes.segment(String(text).replace(SGR, ''))) {
    const visible = segment.replace(zeroWidth, '');
    if (visible) width += wide.test(visible) || emoji.test(segment) ? 2 : 1;
  }
  return width;
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '--';
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d ${Math.floor(seconds / 3600) % 24}h`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${seconds}s`;
}

const percent = value => Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const label = value => typeof value === 'string' && /^[\p{L}\p{M}\p{N} ._-]{1,64}$/u.test(value) ? value.trim() || null : null;
const list = value => Array.isArray(value) ? value : [];
const values = value => value && typeof value === 'object' ? Object.values(value) : [];
const codexKey = value => value?.toLowerCase().replace(/^codex +/u, 'codex-');
const quotaFields = quota => ({
  unified5h: percent(quota?.unified5h), unified7d: percent(quota?.unified7d),
  unified5hReset: timestamp(quota?.unified5hReset), unified7dReset: timestamp(quota?.unified7dReset),
});
const tint = (value, code, color) => color ? `\x1b[${code}m${value}\x1b[0m` : value;

export function renderBar(value, { color = false } = {}) {
  const remaining = percent(value);
  const filled = remaining === null ? 0 : Math.round(remaining / 10);
  const bar = `[${'#'.repeat(filled)}${'-'.repeat(10 - filled)}] ${remaining === null ? '--' : `${Math.round(remaining)}%`}`;
  return tint(bar, remaining === null ? 90 : remaining < 20 ? 31 : remaining < 50 ? 33 : 32, color);
}

function fetchJson(url, signal) {
  const timeout = AbortSignal.timeout(3000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  return new Promise((resolveJson, reject) => {
    const request = get(url, { signal: combined, agent: false }, response => {
      response.on('error', reject);
      if (response.statusCode < 200 || response.statusCode >= 300 || Number(response.headers['content-length']) > BODY_LIMIT) {
        reject(new Error('Response rejected'));
        request.destroy();
        return;
      }
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > BODY_LIMIT) {
          reject(new Error('Response too large'));
          request.destroy();
        } else chunks.push(chunk);
      });
      response.on('end', () => {
        try { resolveJson(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))); }
        catch { reject(new Error('Malformed JSON response')); }
      });
    });
    request.on('error', reject);
  }).catch(() => null);
}

function snapshotPaths(env) {
  return [env.AGY_QUOTA_SNAPSHOT_PATH || join(CONFIG, 'agy-quota-snapshot.json'),
    env.AGY_WSL_QUOTA_SNAPSHOT_PATH || join(CONFIG, 'agy-wsl-quota-snapshot.json')].map(path => resolve(path));
}

export async function collectMonitorState({ statusUrl = DEFAULT_STATUS, upstreamUrl = DEFAULT_UPSTREAM,
  aaStatePath, env = process.env, now, signal } = {}) {
  const url = validateLoopbackUrl(statusUrl);
  const upstream = validateUpstreamUrl(validateLoopbackUrl(upstreamUrl));
  const [primary, activity, reset] = await Promise.all([
    fetchJson(url, signal), fetchJson(new URL('/api/activity', url), signal), fetchJson(new URL('/api/reset/status', url), signal),
  ]);
  let status = primary;
  let source = '3470';
  if (status?.ok === false || !Array.isArray(status?.accounts)) {
    source = '3457+local';
    const raw = await fetchJson(upstream, signal);
    status = raw?.ok !== false && Array.isArray(raw?.accounts) ? normalizeStatus(raw) : null;
  }

  signal?.throwIfAborted();
  now ??= Date.now();
  const statePath = aaStatePath ?? env.AA_STATE ?? fileURLToPath(new URL('../.aa-state.json', import.meta.url));
  const local = readAaState(statePath);
  const alerts = readTosQuarantineAlerts(statePath, now, local);
  const [ag2Path, ag1Path] = snapshotPaths(env);
  const antigravity = (source === '3470' ? status.antigravity : null)
    ?? readAntigravitySnapshot(ag2Path, now, ag1Path, alerts);
  const tosQuarantine = [...alerts, ...list(antigravity.tosQuarantine)].flatMap(alert => {
    const expiresAt = timestamp(alert?.expires_at);
    const provider = label(alert?.provider);
    const account = label(alert?.account);
    return provider && account && expiresAt && Date.parse(expiresAt) > now ? [{ provider, account, expiresAt }] : [];
  }).filter((alert, index, all) => all.findIndex(other => other.provider === alert.provider && other.account === alert.account && other.expiresAt === alert.expiresAt) === index);

  const credits = new Map(list(reset?.accounts).filter(row => typeof row?.accountId === 'string' && Number.isSafeInteger(row.availableCount) && row.availableCount >= 0)
    .map(row => [codexKey(row.accountId), row.availableCount]));
  const currentAccount = label(status?.currentAccount);
  const accounts = list(status?.accounts).flatMap(account => {
    const name = label(account?.name);
    if (!name) return [];
    const accountId = codexKey(label(account.accountId) ?? name);
    return [{ name, accountId, active: accountId === codexKey(currentAccount) || codexKey(name) === codexKey(currentAccount),
      priority: Number.isSafeInteger(account.priority) ? account.priority : null,
      resetCredits: credits.get(accountId) ?? null, quota: quotaFields(account.quota) }];
  }).sort((left, right) => (left.priority ?? Infinity) - (right.priority ?? Infinity));

  const workers = values(local?.agents).flatMap(worker => {
    const agent = label(worker?.agent);
    if (!agent || !['AVAILABLE', 'COOLDOWN', 'DEAD', 'SUNSET'].includes(worker.state)) return [];
    return [{ agent, accountId: label(worker.account_id), state: worker.state, cooldownUntil: timestamp(worker.cooldown_until) }];
  });
  const accountHealth = values(local?.account_health).flatMap(row => {
    const expiresAt = timestamp(row?.expires_at);
    const account = label(row?.account);
    if (!account || !expiresAt || Date.parse(expiresAt) <= now || !['QUOTA_EXHAUSTED', 'DEAD'].includes(row.verdict)) return [];
    return [{ account, verdict: row.verdict, expiresAt }];
  });
  const displayPools = AG_POOLS.map(([accountId, name, account]) => {
    const pool = list(antigravity.pools).find(row => row?.accountId === accountId);
    const quarantined = pool?.quarantined === true || tosQuarantine.some(alert => alert.provider.toLowerCase() === 'antigravity' && alert.account === account);
    return { accountId, name, quota: quotaFields(pool?.quota), updatedAt: timestamp(pool?.updatedAt), quarantined };
  });

  return { ok: status !== null, source, timestamp: new Date(now).toISOString(), currentAccount, accounts,
    activity: { state: ['running', 'idle'].includes(activity?.state) ? activity.state : 'unknown', active: list(activity?.active).length },
    antigravity: { pools: displayPools, ag2Missing: !existsSync(ag2Path) && !displayPools.some(pool => pool.accountId.startsWith('agy2-') && pool.updatedAt), tosQuarantine },
    aa: { workers, accountHealth },
  };
}

function renderTable(columns, rows) {
  const widths = columns.map((heading, index) => Math.max(displayWidth(heading), ...rows.map(row => displayWidth(row[index]))));
  const line = row => row.map((cell, index) => cell + ' '.repeat(widths[index] - displayWidth(cell))).join(' | ').trimEnd();
  return [line(columns), widths.map(width => '-'.repeat(width)).join('-+-'), ...rows.map(line)];
}

export function renderDashboard(state, { noColor = false, color = false, live = false, interval = 5,
  now = Date.parse(state.timestamp) || Date.now() } = {}) {
  color &&= !noColor;
  const active = tint('[ACTIVE]', 32, color);
  const quarantine = tint('[ToS QUARANTINE]', 31, color);
  const windowCell = (quota, period) => `${renderBar(quota?.[`unified${period}`], { color })} / ${formatDuration(Date.parse(quota?.[`unified${period}Reset`]) - now)}`;
  const codex = [...list(state.accounts)];
  for (const accountId of ['codex-1', 'codex-2']) {
    if (!codex.some(row => codexKey(row.accountId ?? row.name) === accountId)) codex.push({ name: `Codex ${accountId.at(-1)}` });
  }
  const pools = AG_POOLS.map(([accountId, name]) => ({ ...list(state.antigravity?.pools).find(pool => pool.accountId === accountId || pool.name === name), name }));
  const headers = ['Pool', '5h remaining / reset', '7d remaining / reset'];
  const activity = state.activity ?? {};
  const lines = [tint('AA Unified Quota Monitor', 1, color),
    `${state.timestamp} | Source: ${state.source}${state.ok === false ? ' (Codex unavailable)' : ''} | Route: ${state.currentAccount ?? '--'}`,
    `Activity: ${activity.state ?? 'unknown'}${activity.state === 'running' ? ` (${activity.active ?? 0} active)` : ''}`,
    '', 'Codex Pools', ...renderTable([...headers, 'Priority / status', 'Credits'], codex.map(row => [row.name,
      windowCell(row.quota, '5h'), windowCell(row.quota, '7d'), `${row.priority == null ? '--' : `P${row.priority}`}${row.active ? ` ${active}` : ''}`, String(row.resetCredits ?? '--')])),
    '', 'Antigravity Pools', ...renderTable([...headers, 'Updated / status'], pools.map(pool => {
      const age = now - Date.parse(pool.updatedAt);
      return [pool.name, windowCell(pool.quota, '5h'), windowCell(pool.quota, '7d'),
        `${age > 3600000 ? 'stale >1h' : Number.isFinite(age) ? `${formatDuration(age)} ago` : '--'}${pool.quarantined ? ` ${quarantine}` : ''}`];
    }))];
  if (state.antigravity?.ag2Missing) lines.push(AG2_HINT);
  const cooldowns = list(state.aa?.workers).filter(worker => worker.state === 'COOLDOWN' && Date.parse(worker.cooldownUntil) > now);
  const blocked = list(state.aa?.workers).filter(worker => worker.state === 'DEAD' || worker.state === 'SUNSET');
  const health = list(state.aa?.accountHealth);
  const alerts = list(state.antigravity?.tosQuarantine);
  if (cooldowns.length || blocked.length || health.length || alerts.length) {
    lines.push('', `AA health: ${cooldowns.length} cooling, ${blocked.length} blocked, ${health.length} account limits`);
    for (const alert of alerts) lines.push(`${quarantine} ${alert.provider}/${alert.account} (${formatDuration(Date.parse(alert.expiresAt) - now)})`);
  }
  if (live) lines.push('', `[r] Refresh  [q] Quit  |  Next refresh in ${interval}s`);
  return (noColor ? lines.map(line => line.replace(SGR, '')) : lines).join('\n');
}

function runLive(options) {
  const { stdin, stdout } = process;
  const interactive = stdin.isTTY && stdout.isTTY;
  const screen = stdout.isTTY && !options.noColor;
  const controller = new AbortController();
  const watchers = new Map();
  const targets = new Map();
  for (const path of snapshotPaths(process.env)) {
    const dir = dirname(path);
    if (!targets.has(dir)) targets.set(dir, new Set());
    targets.get(dir).add(basename(path).toLowerCase());
  }
  let pollTimer, watchTimer;
  let running = false;
  let queued = false;
  const wasRaw = stdin.isRaw;

  function stop() {
    if (controller.signal.aborted) return;
    controller.abort();
    clearTimeout(pollTimer);
    clearTimeout(watchTimer);
    for (const watcher of watchers.values()) watcher.close();
    if (interactive) {
      stdin.off('data', keypress);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    }
    if (screen) stdout.write('\x1b[?25h');
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }

  function keypress(data) {
    for (const key of data.toString()) {
      if (key === 'q' || key === '\x03') return stop();
      if (key === 'r') void refresh();
    }
  }

  async function refresh() {
    if (controller.signal.aborted) return;
    if (running) { queued = true; return; }
    running = true;
    clearTimeout(pollTimer);
    for (const [dir, names] of targets) {
      if (watchers.has(dir)) continue;
      try {
        const watcher = watch(dir, (_event, filename) => {
          if (filename && !names.has(filename.toLowerCase())) return;
          clearTimeout(watchTimer);
          watchTimer = setTimeout(refresh, 150);
        });
        watchers.set(dir, watcher);
        watcher.on('error', () => { watcher.close(); watchers.delete(dir); });
        watcher.on('close', () => { if (watchers.get(dir) === watcher) watchers.delete(dir); });
      } catch { /* retry unavailable directories on the next poll */ }
    }
    try {
      const state = await collectMonitorState({ ...options, signal: controller.signal });
      if (!controller.signal.aborted) {
        stdout.write(`${screen ? '\x1b[H\x1b[2J' : ''}${renderDashboard(state, { ...options, color: screen, live: interactive })}\n`);
      }
    } catch {
      if (!controller.signal.aborted) process.stderr.write('Quota refresh failed\n');
    } finally {
      running = false;
      if (!controller.signal.aborted) {
        pollTimer = setTimeout(refresh, queued ? 0 : options.interval * 1000);
        queued = false;
      }
    }
  }

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (interactive) {
    stdin.setRawMode(true);
    stdin.on('data', keypress);
    stdin.resume();
  }
  if (screen) stdout.write('\x1b[?25l');
  void refresh();
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: monitor.cmd [--once | --json] [--no-color] [--interval <sec>] [--status-url <http://127.0.0.1:port/path>] [--help]');
  } else if (options.once) {
    const state = await collectMonitorState(options);
    console.log(options.json ? JSON.stringify(state, null, 2) : renderDashboard(state, { ...options, color: process.stdout.isTTY }));
  } else runLive(options);
}

function isMainModule(argv1, metaUrl) {
  if (!argv1) return false;
  const canonicalPath = path => {
    try { return realpathSync(path); } catch { return resolve(path); }
  };
  const entry = canonicalPath(argv1);
  const modulePath = canonicalPath(fileURLToPath(metaUrl));
  return process.platform === 'win32' ? entry.toLowerCase() === modulePath.toLowerCase() : entry === modulePath;
}

if (isMainModule(process.argv[1], import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
