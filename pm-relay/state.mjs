import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recover, reviewGate } from '../bridge/tools/aa-recover.mjs';
import { validateContract, assessResult } from '../core/operating-model.mjs';

export const DEFAULT_STATE_DIR = fileURLToPath(new URL('../.pm-relay/', import.meta.url));
export const ACCOUNTS = ['codex-1', 'codex-2', 'codex-3', 'codex-4'];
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
export function activate({ session_id, aliases = [], active_account = 'codex-1', cwd, adoption_reason = null, operating_model = false }, root = DEFAULT_STATE_DIR) {
  if (typeof session_id !== 'string' || !session_id || !cwd) throw new Error('session_id and cwd are required; task text is never an activation command');
  if (!ACCOUNTS.includes(active_account)) throw new Error('Invalid PM account');
  if (!operating_model && active_account !== 'codex-1' && !adoption_reason) throw new Error('Adopting an existing PM requires an explicit adoption_reason');
  const existing = resolveSession(root, session_id);
  if (existing) return existing; // Repeated activation must never reset account/history.
  const state = { version: 1, session_id, cwd, enabled: true, operating_model, model: 'gpt-6-astra', effort_ceiling: 'medium', active_account, created_at: new Date().toISOString(), events: [{ type: 'activation', account: active_account, adoption_reason }] };
  writeJson(sessionPath(root, session_id), state);
  for (const alias of aliases) writeJson(join(root, 'aliases', `${keyOf(alias)}.json`), { session_id });
  return state;
}

export function checkpoint({ session_id, checkpoint: value }, root = DEFAULT_STATE_DIR) {
  const state = resolveSession(root, session_id);
  if (!state?.enabled) throw new Error('Active PM session required');
  if (state.unresolved_request || existsSync(join(root, 'locks', keyOf(state.session_id)))) throw new Error('PM request is busy or unresolved');
  const validation = validateContract(value?.requirements);
  if (!validation.ok) throw new Error(`Requirements pending: ${validation.missing.join(', ')}`);
  if (!value.pm_state || !value.verification || !Array.isArray(value.results)) throw new Error('pm_state, verification and results are required');
  state.checkpoint = structuredClone(value);
  state.checkpoint.results = value.results.map(result => ({ ...structuredClone(result), aggregation: assessCheckpointResult(state, result) }));
  state.checkpoint_at = new Date().toISOString();
  writeJson(sessionPath(root, state.session_id), state);
  return state;
}

function assessCheckpointResult(state, result) {
  let gate = null;
  if (result.status === 'SUCCESS' && result.worktree) {
    try {
      const inspected = recover({ dest: state.cwd, worktree: result.worktree, apply: false });
      if (inspected.ok && inspected.worktree_committed && inspected.files.length) {
        gate = reviewGate(state.cwd, result.worktree, inspected.files, inspected);
        const receipt = gate.receipt_path && readJson(gate.receipt_path);
        if (receipt?.schema !== 3 || receipt.diversity_ok !== true
          || receipt.execution_status !== 'OK' || receipt.review_verdict !== 'PASS'
          || !result.task_id || receipt.task_id !== result.task_id
          || !receipt.passes?.length || receipt.passes.some(pass => !pass.agent || pass.agent === result.author)
          || receipt.read_only_violation || !Array.isArray(receipt.findings) || receipt.findings.length) gate = null;
      }
    } catch { /* Missing or unreadable evidence holds aggregation. */ }
  }
  return assessResult(result, result.qa, gate);
}
