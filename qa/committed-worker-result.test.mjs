import assert from 'node:assert/strict';
import test from 'node:test';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sourceRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
}

function fakeClaudeSource() {
  const original = pathToFileURL(join(sourceRoot, 'adapters', 'claude.mjs')).href;
  return `import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { classifyClaude } from ${JSON.stringify(original)};
export async function dispatchClaude(tier, task, cwd, sessionId, computeDiff, options = {}) {
  const worktree = join(dirname(cwd), 'worker-' + sessionId);
  const branch = 'worker-' + sessionId;
  execFileSync('git', ['-C', cwd, 'worktree', 'add', '-b', branch, worktree, 'HEAD']);
  if (task.includes('[MAKE_COMMIT]')) {
    writeFileSync(join(worktree, 'committed.txt'), 'worker output\\n', 'utf8');
    execFileSync('git', ['-C', worktree, 'add', 'committed.txt']);
    execFileSync('git', ['-C', worktree, 'commit', '-m', 'worker result']);
  }
  const diffInfo = options.reviewMode ? { diff: '', files: [] } : await computeDiff(worktree);
  const result = { code: 0, stdout: '', stderr: '', timedOut: false, idleTimedOut: false, ms: 1 };
  return {
    result,
    worktree, branch, diffInfo,
    verdict: classifyClaude(result, diffInfo),
    rawTail: ''
  };
}
`;
}

test('committed worker diff is classified from task base while a real empty worker still fails', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aa-committed-worker-'));
  const copy = join(root, 'aa');
  const repo = join(root, 'repo');
  const configPath = join(root, 'config.json');
  const statePath = join(root, 'state.json');
  const worktrees = [];
  t.after(() => {
    for (const worktree of worktrees) {
      try { git(repo, ['worktree', 'remove', '--force', worktree]); } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  });

  cpSync(sourceRoot, copy, { recursive: true, filter: source => !/[\\/](?:\.git|node_modules)(?:[\\/]|$)/.test(source) });
  execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
  git(repo, ['config', 'user.name', 'AA Commit Test']);
  git(repo, ['config', 'user.email', 'commit-test@example.invalid']);
  writeFileSync(join(repo, 'baseline.txt'), 'base\n', 'utf8');
  git(repo, ['add', 'baseline.txt']);
  git(repo, ['commit', '-m', 'base']);
  writeFileSync(join(copy, 'adapters', 'claude.mjs'), fakeClaudeSource(), 'utf8');
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'codex' }] },
      worker: { role: 'worker', chain: [{ vendor: 'claude', model: 'sonnet' }] },
    },
  }), 'utf8');

  process.env.AA_CONFIG = configPath;
  process.env.AA_STATE = statePath;
  const impl = await import(`${pathToFileURL(join(copy, 'aa-impl.mjs')).href}?committed-worker=${Date.now()}`);

  const committed = await impl.handleToolCall('aa_delegate', { agent: 'worker', task: '[MAKE_COMMIT]', cwd: repo });
  worktrees.push(committed.worktree);
  assert.equal(committed.status, 'SUCCESS');
  assert.equal(committed.aggregation_status, 'QA_PENDING');
  assert.equal(committed.verdict, 'OK');
  assert.deepEqual(committed.files_changed, ['committed.txt']);
  assert.equal(committed.chain_attempts[0].status, 'SUCCESS');
  assert.match(committed.file_diff, /committed\.txt/);
  assert.equal(git(committed.worktree, ['status', '--porcelain']), '', 'worker result must be a clean committed worktree');

  writeFileSync(join(repo, 'baseline.txt'), 'new baseline\n', 'utf8');
  git(repo, ['add', 'baseline.txt']);
  git(repo, ['commit', '-m', 'new external baseline']);
  const empty = await impl.handleToolCall('aa_delegate', { agent: 'worker', task: '[REAL_EMPTY]', cwd: repo });
  worktrees.push(empty.worktree);
  assert.equal(empty.status, 'FAILED');
  assert.equal(empty.verdict, 'SILENT_BAIL');
  assert.deepEqual(empty.files_changed, []);
  assert.equal(empty.chain_attempts[0].status, 'FAILED');
});
