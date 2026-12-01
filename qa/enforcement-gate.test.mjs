import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectGitCommand } from '../bridge/hooks/lib/review-merge-check.mjs';
import { runEnforcementCheck } from '../bridge/tools/check-enforcement.mjs';

for (const flag of ['MERGE_GATE_OFF', 'AA_REVIEW_GATE_OFF', 'AA_ENFORCE_ALL_BRANCHES', 'PROTECTED_PATHS_OFF']) delete process.env[flag];

function fixture(t) {
  const temp = resolve(tmpdir());
  const repo = mkdtempSync(join(temp, 'aa-enforcement-test-'));
  assert.equal(dirname(resolve(repo)), temp);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  git('init', '-q', '--template=');
  for (const [key, value] of Object.entries({
    'user.name': 'Fixture', 'user.email': 'fixture@example.invalid', 'commit.gpgSign': 'false',
    'core.hooksPath': join(repo, 'no-hooks'), 'core.autocrlf': 'false',
  })) git('config', key, value);
  return { repo, git };
}

test('non-AA refs check matching state records and any existing receipt', t => {
  const { repo, git } = fixture(t);
  git('commit', '-qm', 'base', '--allow-empty');
  const base = git('rev-parse', 'HEAD').trim();
  git('checkout', '-qb', 'topic');
  writeFileSync(join(repo, 'feature.mjs'), 'export const value = 1;\n');
  git('add', 'feature.mjs');
  git('commit', '-qm', 'candidate');
  const candidate = git('rev-parse', 'HEAD').trim();
  git('checkout', '-q', '--detach', base);
  const oldState = process.env.AA_STATE;
  const statePath = process.env.AA_STATE = join(repo, '.aa-state.json');
  t.after(() => {
    if (oldState === undefined) delete process.env.AA_STATE;
    else process.env.AA_STATE = oldState;
  });
  const command = 'git merge topic';
  const state = task => writeFileSync(statePath, JSON.stringify({ tasks: task ? { probe: task } : {} }));
  state(null);
  assert.equal(inspectGitCommand(command, repo), null);
  for (const task of [
    { branch: 'topic' }, { result: { branch: 'topic' } },
    { candidate_sha: candidate }, { result: { candidate_sha: candidate } },
  ]) {
    state(task);
    assert.match(inspectGitCommand(command, repo), /independent review receipt missing/);
  }

  const diff = git('-c', 'core.quotepath=false', '--no-pager', 'diff', `${base}..${candidate}`);
  const digest = createHash('sha256').update(diff).digest('hex');
  const records = join(repo, '.git', 'aa-reviews');
  mkdirSync(records);
  const receipt = overrides => writeFileSync(join(records, `${digest}.json`), JSON.stringify({
    candidate_sha: candidate, review_verdict: 'PASS', author_agent: 'author', reviewer_agent: 'reviewer', ...overrides,
  }));
  state(null);
  receipt({ review_verdict: 'FAIL' });
  assert.match(inspectGitCommand(command, repo), /verdict.*'FAIL'/);
  receipt({ reviewer_agent: 'author' });
  assert.match(inspectGitCommand(command, repo), /self-review blocked/);
  receipt({});
  state({ candidate_sha: candidate, author_agent: 'reviewer' });
  assert.match(inspectGitCommand(command, repo), /self-review blocked/);
  state(null);
  assert.equal(inspectGitCommand(command, repo), null);
  mkdirSync(join(records, 'deterministic'));
  writeFileSync(join(records, 'deterministic', `${digest}.json`), '{"verdict":"FAIL"}');
  assert.match(inspectGitCommand(command, repo), /deterministic pre-check failed/);
});

test('non-AA zero-ahead branches deny but invalid refs and merge controls allow', t => {
  const { repo, git } = fixture(t);
  git('commit', '-qm', 'base', '--allow-empty');
  git('branch', 'same-tip');
  assert.match(inspectGitCommand('git merge same-tip', repo), /0 commits ahead/);
  assert.equal(inspectGitCommand('git merge missing-tip', repo), null);
  for (const flag of ['--abort', '--continue', '--quit', '--skip']) {
    assert.equal(inspectGitCommand(`git merge ${flag}`, repo), null);
  }
});

test('merge options do not hide the ref from any of the three gates', t => {
  const { repo, git } = fixture(t);
  git('commit', '-qm', 'base', '--allow-empty');
  const base = git('rev-parse', 'HEAD').trim();
  git('branch', 'aa/task/0');
  const commands = [
    'git merge -m "bypass" aa/task/0',
    'git merge -nm "bypass" aa/task/0',
    'git merge -qm "bypass" aa/task/0',
    'git merge -Xours aa/task/0',
    'git merge -Xtheirs aa/task/0',
    'git merge -sours aa/task/0',
    'git merge -mpass aa/task/0',
    'git merge -S aa/task/0',
    'git merge -s ort refs/heads/aa/task/0',
    'git merge --message="two words" --log=3 -n -- refs/heads/aa/task/0',
    'git merge --log refs/heads/aa/task/0',
    'git merge --message "-C" aa/task/0',
  ];
  const expectDenial = reason => {
    for (const command of commands) assert.match(inspectGitCommand(command, repo), reason, command);
  };
  expectDenial(/0 commits ahead/);

  git('checkout', '-q', 'aa/task/0');
  writeFileSync(join(repo, 'feature.mjs'), 'export const value = 1;\n');
  git('add', 'feature.mjs');
  git('commit', '-qm', 'candidate');
  git('checkout', '-q', '--detach', base);
  expectDenial(/independent review receipt missing/);

  git('checkout', '-q', 'aa/task/0');
  mkdirSync(join(repo, 'bridge', 'hooks'), { recursive: true });
  writeFileSync(join(repo, 'bridge', 'hooks', 'fixture.mjs'), 'export {};\n');
  git('add', 'bridge/hooks/fixture.mjs');
  git('commit', '-qm', 'protected change');
  git('checkout', '-q', '--detach', base);
  expectDenial(/modifies protected path/);
});

test('verified ref with no merge base fails closed', t => {
  const { repo, git } = fixture(t);
  git('commit', '-qm', 'base', '--allow-empty');
  const base = git('rev-parse', 'HEAD').trim();
  git('checkout', '-q', '--orphan', 'unrelated');
  git('commit', '-qm', 'unrelated base', '--allow-empty');
  git('checkout', '-q', '--detach', base);
  assert.match(inspectGitCommand('git merge unrelated', repo), /failed to compute diff for unrelated/);
});

test('both hooks deny inspection errors on merge and worktree remove', () => {
  const hooks = [
    ['merge-gate.mjs', command => ({ tool_name: 'Bash', tool_input: { command } }),
      response => [response.hookSpecificOutput.permissionDecision, response.hookSpecificOutput.permissionDecisionReason]],
    ['agy-merge-review-gate.mjs', command => ({ toolCall: { name: 'run_command', args: { CommandLine: command } } }),
      response => [response.decision, response.reason]],
  ];
  for (const [hook, payload, verdict] of hooks) {
    const path = fileURLToPath(new URL(`../bridge/hooks/${hook}`, import.meta.url));
    const run = input => execFileSync(process.execPath, [path], { input, encoding: 'utf8', windowsHide: true });
    for (const command of ['git merge topic', 'git \\\n  merge aa/task/0', 'git worktree remove topic']) {
      const [decision, reason] = verdict(JSON.parse(run(JSON.stringify({ ...payload(command), cwd: {} }))));
      assert.equal(decision, 'deny');
      assert.match(reason, /\[merge-gate\] fail-closed on internal error/);
    }
    const allowed = hook.startsWith('agy-') ? '{"decision":"allow"}' : '';
    for (const input of ['', '{bad', JSON.stringify({ ...payload('echo merge'), cwd: {} })]) {
      assert.equal(run(input), allowed);
    }
  }
});

test('strict enforcement separates successful live probes from missing wiring', t => {
  const { repo, git } = fixture(t);
  const claudeSettings = join(repo, 'claude-settings.json');
  const agySettings = join(repo, 'agy-settings.json');
  const options = { repo, claudeSettings, agySettings, strict: true };
  const hook = script => ({ type: 'command', command: `node "test directory/${script}"` });
  const group = (script, matcher) => ({ matcher, hooks: [hook(script)] });
  const claude = { hooks: {
    PreToolUse: [group('merge-gate.mjs', 'Bash|PowerShell'), group('pm-write-guard.mjs', 'Write|Edit')],
    SessionStart: [group('incident-brief.mjs')], Stop: [group('session-digest.mjs')],
  } };
  writeFileSync(claudeSettings, JSON.stringify(claude));
  const agy = {
    'aa-merge-review-gate': { PreToolUse: [group('agy-merge-review-gate.mjs', 'run_command')] },
    'aa-pm-write-guard': { PreToolUse: [group('agy-pm-write-guard.mjs', '^(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$')] },
  };
  writeFileSync(agySettings, JSON.stringify(agy));
  git('config', 'core.hooksPath', 'bridge/githooks');
  const wired = runEnforcementCheck(options);
  assert.equal(wired.exitCode, 0, JSON.stringify(wired));
  assert.equal(Object.keys(wired.probes).length, 10);
  assert.deepEqual(wired.failedProbes, []);
  claude.hooks.PreToolUse[0].matcher = 'Write';
  delete claude.hooks.Stop;
  writeFileSync(claudeSettings, JSON.stringify(claude));
  agy.hooks = { Stop: agy['aa-merge-review-gate'].PreToolUse };
  delete agy['aa-merge-review-gate'];
  agy['aa-pm-write-guard'].PreToolUse[0].matcher = '^write_file$';
  writeFileSync(agySettings, JSON.stringify(agy));
  git('config', '--unset', 'core.hooksPath');
  const missing = runEnforcementCheck(options);
  assert.equal(missing.exitCode, 1);
  assert.deepEqual(missing.failedProbes, []);
  assert.deepEqual(missing.missingWiring, ['claude.mergeGate', 'claude.sessionDigest', 'antigravity.mergeGate', 'antigravity.pmWriteGuard', 'git.hooksPath']);
});
