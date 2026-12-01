import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { composeExecutionHints, findDuplicateAccounts, findFocusPathOverlaps } from '../core/batch-preflight.mjs';

const root = mkdtempSync(fileURLToPath(new URL('../.aa-preflight-test-', import.meta.url)));
test.after(() => rmSync(root, { recursive: true, force: true }));
const configPath = join(root, 'config.json');
const statePath = join(root, 'state.json');
const workers = ['worker-2', 'worker-5', 'worker-6'];
writeFileSync(configPath, JSON.stringify({
  version: 2,
  entry: 'pm',
  agents: {
    pm: { role: 'orchestrator', chain: [{ vendor: 'codex' }], delegates_to: workers },
    'worker-2': { role: 'worker', chain: [{ vendor: 'codex', model: 'fixture', account_id: 'codex-2', codex_home: root }] },
    'worker-5': { role: 'worker', chain: [{ vendor: 'antigravity', model: 'fixture', account_id: 'agy-1' }] },
    'worker-6': { role: 'worker', chain: [{ vendor: 'antigravity', model: 'fixture', account_id: 'agy-1' }] },
  },
}));
process.env.AA_CONFIG = configPath;
process.env.AA_STATE = statePath;
const { composeCoderPrompt, validateDispatchBatch, TOOLS } = await import('../aa-impl.mjs');

const hints = { focus_paths: [' core/a.mjs ', '', 'qa/focus.test.mjs', null], verify_cmd: ' node --test qa/focus.test.mjs ' };

test('execution hints trim inputs and describe advisory scope and stopping on first pass', () => {
  assert.equal(composeExecutionHints(), '');
  assert.equal(composeExecutionHints({ focus_paths: [' ', 123], verify_cmd: ' ' }), '');
  const text = composeExecutionHints(hints);
  assert.ok(text.startsWith('[EXECUTION HINTS — SOFT SCOPE & EARLY STOP]'));
  assert.match(text, /focus_paths: core\/a\.mjs, qa\/focus\.test\.mjs/);
  assert.match(text, /soft hint, not a hard lock/);
  assert.match(text, /verify_cmd\): node --test qa\/focus\.test\.mjs\n/);
  assert.match(text, /Early-Stop.*first exit 0.*git add \+ git commit.*limit local fix-and-retry attempts to two/);
});

test('coder prompt inserts nonempty execution hints between the charter and task', () => {
  const charter = readFileSync(new URL('../bridge/charter/coder-charter.md', import.meta.url), 'utf8').trimEnd();
  assert.equal(composeCoderPrompt('task'), `${charter}\n\ntask`);
  assert.equal(composeCoderPrompt('task', {}), `${charter}\n\ntask`);
  assert.equal(composeCoderPrompt('task', hints), `${charter}\n\n${composeExecutionHints(hints)}\n\ntask`);
});

test('duplicate account detection rejects shared IDs and ignores blank or absent IDs', () => {
  const tasks = [{ agent: 'first' }, { agent: 'second' }];
  assert.throws(() => findDuplicateAccounts(tasks, () => ({ account_id: ' agy-1 ' })), {
    message: "Duplicate account_id 'agy-1' across agents 'first' and 'second' in aa_dispatch",
  });
  assert.doesNotThrow(() => findDuplicateAccounts(tasks, task => ({ account_id: task.agent === 'first' ? 'codex-1' : 'codex-2' })));
  assert.doesNotThrow(() => findDuplicateAccounts(tasks, () => ({})));
  assert.doesNotThrow(() => findDuplicateAccounts(tasks, () => ({ account_id: ' ' })));
});

test('focus path overlap normalizes separators and counts each path once per task', () => {
  const first = { agent: 'first', focus_paths: [' .\\core\\a.mjs ', 'core/a.mjs'] };
  assert.deepEqual(findFocusPathOverlaps([first, { agent: 'second', focus_paths: ['core/a.mjs'] }]), [
    { path: 'core/a.mjs', agents: ['first', 'second'] },
  ]);
  assert.deepEqual(findFocusPathOverlaps([first, { agent: 'second', focus_paths: ['core/b.mjs'] }]), []);
});

test('both Codex execution paths watch the target directory for heartbeat activity', () => {
  const source = readFileSync(new URL('../adapters/codex.mjs', import.meta.url), 'utf8');
  for (const args of ['activeArgs', 'promptArgs']) {
    const options = source.split(`runProc(codexInvocation.bin, [...codexInvocation.prefix, ...${args}], {`)[1]?.split('});')[0];
    assert.match(options ?? '', /\bwatchDir:\s*targetDir,/);
  }
});

test('dispatch preflight rejects a shared effective starting account', () => {
  const task = agent => ({ agent, task: 'fixture task', cwd: root });
  assert.throws(() => validateDispatchBatch([task('worker-5'), task('worker-6')]), {
    message: "Duplicate account_id 'agy-1' across agents 'worker-5' and 'worker-6' in aa_dispatch",
  });
  assert.doesNotThrow(() => validateDispatchBatch([task('worker-2'), task('worker-5')]));
});

test('delegate and dispatch schemas expose hints for single and batch tasks', () => {
  const properties = name => TOOLS.find(tool => tool.name === name).inputSchema.properties;
  for (const schema of [
    properties('aa_delegate'),
    properties('aa_delegate_many').tasks.items.properties,
    properties('aa_dispatch'),
    properties('aa_dispatch').tasks.items.properties,
  ]) {
    assert.equal(schema.focus_paths.type, 'array');
    assert.equal(schema.focus_paths.items.type, 'string');
    assert.equal(schema.verify_cmd.type, 'string');
  }
});

test('steerable dispatch path wires composeExecutionHints before startTurn', () => {
  const source = readFileSync(new URL('../aa-impl.mjs', import.meta.url), 'utf8');
  assert.match(source, /startSteerableTask[\s\S]*composeExecutionHints\(\{\s*focus_paths:\s*task\.focus_paths,\s*verify_cmd:\s*task\.verify_cmd\s*\}\)/);
});
