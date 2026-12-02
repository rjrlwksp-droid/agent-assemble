// Absent buckets retain their last observation; the last valid bucket wins per window.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPercent = value => Number.isFinite(value) && value >= 0 && value <= 100;
const roundPercent = value => Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;

export function toRemainingPercent(bucket) {
  for (const field of ['remaining_fraction', 'remaining_percent', 'remaining_amount', 'used_fraction', 'used_percent']) {
    const value = bucket?.[field];
    if (!isPercent(value)) continue;
    const percent = !field.endsWith('_percent') && value <= 1 ? value * 100 : value;
    return roundPercent(field.startsWith('used_') ? 100 - percent : percent);
  }
  return null;
}

export function classifyBucket(key) {
  const group = /(?:^|[^a-z0-9])3p(?:$|[^a-z0-9])|third[-_ ]?party|thirdparty|claude|anthropic|gpt|opus|sonnet/i.test(key) ? 'claude'
    : /gemini|gem|flash|pro|neon|carbon|argon|hydrogen/i.test(key) ? 'gemini' : null;
  return group ? { group, window: /5h|five|hour|short/i.test(key) ? 'fiveHour' : 'weekly' } : null;
}

function resetIso(value) {
  const time = typeof value === 'string' ? Date.parse(value) : value;
  return Number.isFinite(time) && time > 0 && time <= 8.64e15 ? new Date(time).toISOString() : null;
}

export function normalizeWindow(bucket, nowIso) {
  if (!isRecord(bucket)) return null;
  const remainingPercent = toRemainingPercent(bucket);
  if (remainingPercent === null) return null;
  const seconds = bucket.reset_in_seconds;
  const relative = Number.isFinite(seconds) && seconds > 0 ? Date.parse(nowIso) + seconds * 1000 : null;
  return {
    remainingPercent,
    usedPercent: roundPercent(100 - remainingPercent),
    resetsAt: resetIso(bucket.reset_time) ?? resetIso(bucket.resets_at) ?? resetIso(bucket.resetsAt) ?? resetIso(relative),
    observedAt: nowIso,
  };
}

export function mergeStatuslinePayload(payload, existing, nowIso) {
  const existingGroups = isRecord(existing?.groups) ? existing.groups : {};
  const groups = {};
  for (const group of ['gemini', 'claude']) {
    if (isRecord(existingGroups[group])) groups[group] = { ...existingGroups[group] };
  }
  if (isRecord(payload?.quota)) {
    for (const [key, bucket] of Object.entries(payload.quota)) {
      const slot = classifyBucket(key);
      if (!slot) continue;
      const state = normalizeWindow(bucket, nowIso);
      if (!state) continue;
      const group = groups[slot.group] ??= {};
      group[slot.window] = state;
      group.updatedAt = nowIso;
    }
  }
  return { schema: 1, source: 'antigravity-win-cli-statusline', updatedAt: nowIso, groups };
}

export function formatStatusLine(snapshot, payload) {
  const display = value => isPercent(value) ? `${value}%` : '?%';
  const windowPair = group => `${display(group?.fiveHour?.remainingPercent)}/${display(group?.weekly?.remainingPercent)}`;
  const context = payload?.context_window?.used_percentage;
  return `AG2 [Gem 5h/Wk: ${windowPair(snapshot?.groups?.gemini)} | Cla 5h/Wk: ${windowPair(snapshot?.groups?.claude)}]`
    + (isPercent(context) ? ` | Ctx: ${display(context)}` : '');
}

export function processStatuslineInput(input, existing, nowIso) {
  let payload;
  try { payload = JSON.parse(input.replace(/^\uFEFF/, '')); } catch { return null; }
  if (!isRecord(payload)) return null;
  const snapshot = mergeStatuslinePayload(payload, existing, nowIso);
  return { snapshot, statusLine: formatStatusLine(snapshot, payload) };
}

function writeSnapshot(path, snapshot) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(snapshot)}\n`, { flag: 'wx' });
  try {
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

function main() {
  let input;
  try { input = readFileSync(0, 'utf8'); } catch { return; }
  const path = process.env.AGY_QUOTA_SNAPSHOT_PATH || join(homedir(), '.config', 'agy-quota-snapshot.json');
  const snapshotAllowed = basename(path).toLowerCase() !== 'settings.json';
  let existing;
  if (snapshotAllowed) {
    try { existing = JSON.parse(readFileSync(path, 'utf8')); } catch {}
  }
  const result = processStatuslineInput(input, existing, new Date().toISOString());
  if (!result) return;
  if (snapshotAllowed) {
    try { writeSnapshot(path, result.snapshot); } catch {}
  }
  console.log(result.statusLine);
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

if (isMainModule(process.argv[1], import.meta.url)) main();
