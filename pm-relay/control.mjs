import { activate, checkpoint, DEFAULT_STATE_DIR, resolveSession } from './state.mjs';

export async function reserveRelay(args = {}) {
  const { session_id, action = 'status' } = args;
  if (!session_id) return { error: 'session_id is required. PM relay operates on the existing desktop conversation, never a coding-task dispatch.' };
  if (Object.hasOwn(args, 'task')) return { error: 'Task dispatch is disabled on Reserve. Send the original natural-language input through the activated desktop conversation.' };
  if (action === 'activate') return { status: 'RELAY_ACTIVE', relay: activate(args) };
  if (action === 'checkpoint') return { status: 'CHECKPOINT_SAVED', relay: checkpoint(args) };
  if (action === 'status') return { relay: resolveSession(DEFAULT_STATE_DIR, session_id) };
  return { error: `Unsupported relay action: ${action}` };
}

export const RELAY_TOOL = {
  name: 'reserve_relay',
  description: 'Activate, checkpoint or inspect the deterministic PM transport. operating_model preserves the current healthy PM and succeeds sequentially only on explicit exhaustion and preserves requirements/QA state. Legacy sessions retain explicit-quota sequential succession. No coder dispatch here; runtime effort ceiling is medium.',
  inputSchema: { type: 'object', properties: {
    session_id: { type: 'string' }, action: { type: 'string', enum: ['activate', 'status', 'checkpoint'] },
    operating_model: { type: 'boolean', description: 'Keep current PM; sequential succession on exhaustion only. No live quota provider is configured by default; missing fresh manual telemetry blocks initial dispatch.' },
    checkpoint: { type: 'object', description: 'Confirmed requirements, pm_state, verification, results and optional observed telemetry.' },
    cwd: { type: 'string' }, active_account: { type: 'string', enum: ['codex-1', 'codex-2', 'codex-3', 'codex-4'] },
    adoption_reason: { type: 'string' }, aliases: { type: 'array', items: { type: 'string' } },
  }, required: ['session_id'], additionalProperties: false },
};
