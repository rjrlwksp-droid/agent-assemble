import { activate, DEFAULT_STATE_DIR, resolveSession } from './state.mjs';

export async function reserveRelay(args = {}) {
  const { session_id, action = 'status' } = args;
  if (!session_id) return { error: 'session_id is required. PM relay operates on the existing desktop conversation, never a coding-task dispatch.' };
  if (Object.hasOwn(args, 'task')) return { error: 'Task dispatch is disabled on Reserve. Send the original natural-language input through the activated desktop conversation.' };
  if (action === 'activate') return { status: 'RELAY_ACTIVE', relay: activate(args) };
  if (action === 'status') return { relay: resolveSession(DEFAULT_STATE_DIR, session_id) };
  return { error: `Unsupported relay action: ${action}` };
}

export const RELAY_TOOL = {
  name: 'reserve_relay',
  description: 'Activate or inspect the deterministic PM transport for an existing desktop conversation. Astra owns all tools, implementation, QA and judgments. No task dispatch or summarization. Only explicit quota exhaustion advances codex-1 -> codex-2 -> codex-3; effort never exceeds medium.',
  inputSchema: { type: 'object', properties: {
    session_id: { type: 'string' }, action: { type: 'string', enum: ['activate', 'status'] },
    cwd: { type: 'string' }, active_account: { type: 'string', enum: ['codex-1', 'codex-2', 'codex-3'] },
    adoption_reason: { type: 'string' }, aliases: { type: 'array', items: { type: 'string' } },
  }, required: ['session_id'], additionalProperties: false },
};
