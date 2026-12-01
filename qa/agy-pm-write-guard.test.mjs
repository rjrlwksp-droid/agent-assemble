import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const hook = new URL('../bridge/hooks/agy-pm-write-guard.mjs', import.meta.url);
const workspace = fileURLToPath(new URL('../', import.meta.url));
const allow = { decision: 'allow' };
const lines = count => Array.from({ length: count }, (_, index) => `new line ${index}`).join('\n');

function fixture(t) {
  const cwd = mkdtempSync(join(workspace, '.agy-write-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'existing.mjs'), 'original');

  function run(input, { script = fileURLToPath(hook), bypass = '0' } = {}) {
    return JSON.parse(execFileSync(process.execPath, [script], {
      cwd: workspace, encoding: 'utf8', timeout: 10_000, windowsHide: true,
      env: { ...process.env, PM_WRITE_GUARD_OFF: bypass }, input,
    }));
  }

  return { cwd, run, invoke: (name, args, options) => run(JSON.stringify({ cwd, toolCall: { name, args } }), options) };
}

for (const [tool, args] of [
  ['write_file', count => ({ Path: 'existing.mjs', Content: lines(count - 1) })],
  ['write_to_file', count => ({ TargetFile: 'existing.mjs', CodeContent: lines(count - 1) })],
  ['edit_file', count => ({ path: 'existing.mjs', Target: lines(count), Replacement: 'replacement' })],
  ['replace_file_content', count => ({ file_path: 'existing.mjs', TargetContent: 'original', ReplacementContent: lines(count) })],
  ['multi_replace_file_content', count => ({ TargetFile: 'existing.mjs', ReplacementChunks: [
    { TargetContent: lines(2), ReplacementContent: 'replacement' },
    { TargetContent: 'original', ReplacementContent: lines(count - 2) },
  ] })],
]) {
  test(`${tool} allows five changed lines and denies six`, t => {
    const { invoke } = fixture(t);
    assert.deepEqual(invoke(tool, args(5)), allow);
    const denied = invoke(tool, args(6));
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /existing source change exceeds max_source_lines=5/);
  });
}

test('write_file Append mode counts appended lines instead of full file diff', t => {
  const { cwd, invoke } = fixture(t);
  writeFileSync(join(cwd, 'existing.mjs'), lines(8));
  assert.deepEqual(invoke('write_file', { Path: 'existing.mjs', Content: lines(5), Append: true }), allow);
  const denied = invoke('write_file', { Path: 'existing.mjs', Content: lines(6), Append: true });
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /existing source change exceeds max_source_lines=5/);
});

test('applies path, extension, and new-file policy', t => {
  const { invoke } = fixture(t);
  const write = Path => invoke('write_file', { Path, Content: 'probe' });
  const newSource = write('new.mjs');
  assert.equal(newSource.decision, 'deny');
  assert.match(newSource.reason, /new source files are denied outside allowed_paths/);
  const unregistered = write('new.unknown');
  assert.equal(unregistered.decision, 'deny');
  assert.match(unregistered.reason, /deny-by-default: extension \.unknown is not in nonsource_extensions/);
  assert.deepEqual(write('notes.md'), allow);
  assert.deepEqual(write('scratch/new.mjs'), allow);
});

test('fails closed only for targeted tools when rules cannot be loaded', t => {
  const { cwd, run, invoke } = fixture(t);
  const script = join(cwd, 'agy-pm-write-guard.mjs');
  mkdirSync(join(cwd, 'lib'));
  copyFileSync(hook, script);
  copyFileSync(new URL('../bridge/hooks/lib/stdin.mjs', import.meta.url), join(cwd, 'lib', 'stdin.mjs'));
  const args = { Path: 'new.mjs', Content: 'probe' };
  const denied = invoke('write_file', args, { script });
  assert.equal(denied.decision, 'deny');
  assert.match(denied.reason, /^\[agy-pm-write-guard\] fail-closed: rule load failed \(/);
  assert.deepEqual(invoke('write_file', args, { script, bypass: '1' }), allow);
  assert.deepEqual(invoke('run_command', {}, { script }), allow);
  assert.deepEqual(run('', { script }), allow);
  assert.deepEqual(run('{bad', { script }), allow);
});
