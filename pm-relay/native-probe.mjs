import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate, resolveSession, DEFAULT_STATE_DIR } from './state.mjs';
import { resolveCodexBin } from '../adapters/codex.mjs';
const workspace = mkdtempSync(join(tmpdir(), 'aa-native-pm-probe-'));
const codexHome = mkdtempSync(join(tmpdir(), 'aa-native-pm-home-'));
const args = ['app-server', '--listen', 'stdio://', '-c', 'model_provider="aa_relay"', '-c', 'model_providers.aa_relay={name="AA Relay",base_url="http://127.0.0.1:3457/codex",wire_api="responses",requires_openai_auth=false,supports_websockets=false}', '-c', 'model_reasoning_effort="low"', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"'];
const child = spawn(resolveCodexBin(), args, { cwd: workspace, env: { ...process.env, CODEX_HOME: codexHome }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
const pending = new Map(); const events = []; const turnWaiters = new Map(); let id = 0; let stderr = '';
child.stderr.setEncoding('utf8'); child.stderr.on('data', text => { stderr += text; });
const send = (method, params) => new Promise((resolve, reject) => { pending.set(++id, { resolve, reject }); child.stdin.write(JSON.stringify({ id, method, params }) + '\n'); });
createInterface({ input: child.stdout }).on('line', line => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && !msg.method) { const p = pending.get(msg.id); pending.delete(msg.id); if (p) msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result); }
  else if (msg.id !== undefined) { // Never grant unexpected permissions during the probe.
    child.stdin.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: 'Unexpected approval request in never/danger-full-access probe' } }) + '\n');
  } else {
    events.push(msg);
    if (msg.method === 'turn/completed') turnWaiters.get(msg.params.turn.id)?.(msg.params.turn);
  }
});
child.on('error', error => { for (const p of pending.values()) p.reject(error); });
const timer = setTimeout(() => { child.kill(); console.error('native probe timed out'); process.exitCode = 1; }, 180_000);
async function turn(threadId, text) {
  const result = await send('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }], approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' }, effort: 'low' });
  const completed = events.find(e => e.method === 'turn/completed' && e.params.turn.id === result.turn.id);
  return completed?.params.turn || new Promise(resolve => turnWaiters.set(result.turn.id, resolve));
}
try {
  await send('initialize', { clientInfo: { name: 'aa_native_pm_probe', version: '1.0' }, capabilities: { experimentalApi: true } });
  child.stdin.write('{"method":"initialized"}\n');
  const result = await send('thread/start', { cwd: workspace, model: 'gpt-5.6-luna', modelProvider: 'aa_relay', approvalPolicy: 'never', sandbox: 'danger-full-access', baseInstructions: 'You are an autonomous coding assistant. Use the supplied native execution tool to perform the user-authorized probe only within its temporary workspace. Do not delegate or load skills. Report in Korean.', config: { model_reasoning_effort: 'low' } });
  const threadId = result.thread.id;
  activate({ session_id: threadId, active_account: 'codex-2', cwd: workspace, adoption_reason: 'Isolated native desktop-runtime tool and QA verification on requested Codex2' });
  const first = await turn(threadId, '운영 릴레이 검증이다. 현재 임시 작업 폴더에서 네 실행 도구를 직접 사용해 relay-once.txt에 숫자 1을 정확히 한 번만 추가하라. 파일이 이미 있으면 추가하지 말고 읽어라. 파일 길이가 1인지 별도 명령으로 QA 검증한 뒤 PM_TOOL_QA_OK라고 답하라. 다른 파일 수정, 위임, 추가 모델 호출 금지.');
  const second = first.status === 'completed' ? await turn(threadId, '같은 대화의 후속 검증이다. 이전 단계에서 만든 relay-once.txt를 수정하지 말고 실행 도구로 읽어 길이가 1인지 확인하라. PM_CONTINUITY_OK라고 답하라.') : null;
  const state = resolveSession(DEFAULT_STATE_DIR, threadId);
  const messages = events.filter(e => e.method === 'item/completed' && e.params.item?.type === 'agentMessage').map(e => ({ phase: e.params.item.phase, text: e.params.item.text }));
  const commands = events.filter(e => e.method === 'item/completed' && e.params.item?.type === 'commandExecution').map(e => ({ command: e.params.item.command, exitCode: e.params.item.exitCode, output: e.params.item.aggregatedOutput }));
  let file = null; try { file = readFileSync(join(workspace, 'relay-once.txt'), 'utf8'); } catch {}
  const evidence = { threadId, workspace, codexHome, first: first.status, second: second?.status, file, commands, messages, relay: state, model_requested_by_shell: 'gpt-5.6-luna', model_executed: state.events.filter(e => e.type === 'dispatch').map(e => e.model) };
  writeFileSync(new URL('../.pm-relay/native-probe.json', import.meta.url), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  if (file !== '1' || first.status !== 'completed' || second?.status !== 'completed' || !commands.some(c => c.exitCode === 0)) process.exitCode = 1;
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally { clearTimeout(timer); child.stdin.end(); child.kill(); writeFileSync(new URL('../.pm-relay/native-probe.stderr', import.meta.url), stderr, { mode: 0o600 }); }
