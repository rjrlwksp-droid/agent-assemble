import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { handleToolCall, TOOLS } from '../aa-impl.mjs';

test('handoff tools advertise and require cwd', async () => {
  for (const name of ['aa_handoff_save', 'aa_handoff_resume']) {
    assert.deepEqual(TOOLS.find(tool => tool.name === name)?.inputSchema.required, ['cwd']);
    assert.deepEqual(await handleToolCall(name), { ok: false, error: 'Missing required arg: cwd' });
  }
});

test('handoff saves in git metadata and resumes with git state and active agents', async t => {
  const workspace = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
  const repo = mkdtempSync(join(workspace, '.handoff-mcp-'));
  t.after(() => {
    const target = realpathSync(repo);
    assert.equal(dirname(target), workspace);
    rmSync(target, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '--quiet', '--initial-branch=main');
  git('-c', 'user.name=Handoff Test', '-c', 'user.email=handoff@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'Initialize fixture');

  const patch = {
    goal: 'Resume the PM handoff',
    confirmed_requirements: ['Preserve confirmed scope'],
    decisions: ['Use the existing journal'],
    next_queue: ['Review the implementation'],
    note: 'Ready for review',
    last_pm_host: 'codex-pm',
  };
  const saved = await handleToolCall('aa_handoff_save', { cwd: repo, ...patch });
  assert.equal(saved.ok, true, saved.error);
  assert.ok(existsSync(join(repo, '.git', 'aa-handoff.jsonl')));
  assert.equal(git('status', '--short'), '');

  const resumed = await handleToolCall('aa_handoff_resume', { cwd: repo });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.git.branch, 'main');
  for (const [key, value] of Object.entries(patch)) assert.deepEqual(resumed.journal[key], value);
  assert.ok(resumed.agents_summary.count > 0);
  assert.ok(resumed.resume_prompt.includes(patch.goal));
  assert.match(resumed.resume_prompt, /활성 에이전트/);
  assert.ok(resumed.resume_prompt.includes(`- ${resumed.agents_summary.agents[0].name}`));
});
