import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_STATE_DIR = fileURLToPath(new URL('../.pm-relay/', import.meta.url));
export const ACCOUNTS = ['codex-1', 'codex-2', 'codex-3'];
export const keyOf = value => createHash('sha256').update(value).digest('hex');
export function readJson(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}
export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(temporary, path);
}
export function sessionPath(root, id) { return join(root, 'sessions', `${keyOf(id)}.json`); }
export function resolveSession(root, id) {
  const alias = readJson(join(root, 'aliases', `${keyOf(id)}.json`));
  return readJson(sessionPath(root, alias?.session_id || id));
}
export function activate({ session_id, aliases = [], active_account = 'codex-1', cwd, adoption_reason = null }, root = DEFAULT_STATE_DIR) {
  if (typeof session_id !== 'string' || !session_id || !cwd) throw new Error('session_id and cwd are required; task text is never an activation command');
  if (!ACCOUNTS.includes(active_account)) throw new Error('Invalid PM account');
  if (active_account !== 'codex-1' && !adoption_reason) throw new Error('Adopting an existing PM requires an explicit adoption_reason');
  const existing = resolveSession(root, session_id);
  if (existing) return existing; // Repeated activation must never reset account/history.
  const state = { version: 1, session_id, cwd, enabled: true, model: 'gpt-6-astra', effort_ceiling: 'medium', active_account, created_at: new Date().toISOString(), events: [{ type: 'activation', account: active_account, adoption_reason }] };
  writeJson(sessionPath(root, session_id), state);
  for (const alias of aliases) writeJson(join(root, 'aliases', `${keyOf(alias)}.json`), { session_id });
  return state;
}
