import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';

import {
  buildResumeBundle,
  readHandoffJournal,
  recordReviewHandoff,
  recordTaskHandoff,
  resolveHandoffPath,
  saveHandoffJournal,
} from '../core/handoff-journal.mjs';
import { main as resumeMain, resolveLaunchCommand } from '../bridge/tools/aa-resume.mjs';

const RESUME_CLI_PATH = resolve(import.meta.dirname, '..', 'bridge', 'tools', 'aa-resume.mjs');

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
  }).trim();
}

function createTempGitRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'aa-handoff-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '--initial-branch=main');
  git(repo, 'config', 'user.name', 'AA Test');
  git(repo, 'config', 'user.email', 'aa-test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'Initial commit');

  return { root, repo };
}

test('resolveHandoffPath & saveHandoffJournal keep git status clean and resolve common dir in linked worktrees', (t) => {
  const { root, repo } = createTempGitRepo(t);
  const head = git(repo, 'rev-parse', 'HEAD');

  const expectedPath = join(realpathSync(join(repo, '.git')), 'aa-handoff.jsonl');
  assert.equal(resolveHandoffPath(repo), expectedPath);

  const empty = readHandoffJournal(repo);
  assert.equal(empty.version, 1);
  assert.equal(empty.goal, null);
  assert.deepEqual(empty.recent_tasks, []);

  const saved = saveHandoffJournal(repo, {
    goal: 'Build cross-CLI handoff journal',
    confirmed_requirements: ['Store under .git/aa-handoff.jsonl', 'Support codex/claude/agy'],
    decisions: ['Append-only JSONL journal with O_APPEND writes'],
    next_queue: ['Implement aa-resume CLI'],
    note: 'Phase 1 ready',
    last_pm_host: 'codex-pm',
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.handoff_path, expectedPath);
  assert.equal(existsSync(saved.handoff_path), true);
  assert.equal(existsSync(`${saved.handoff_path}.lock`), false);
  assert.equal(saved.journal.goal, 'Build cross-CLI handoff journal');
  assert.equal(saved.journal.last_pm_host, 'codex-pm');
  assert.ok(saved.journal.updated_at);

  // Partial patch preserves unspecified fields
  const patched = saveHandoffJournal(repo, { note: 'Phase 2 ready' });
  assert.equal(patched.journal.goal, 'Build cross-CLI handoff journal');
  assert.deepEqual(patched.journal.confirmed_requirements, [
    'Store under .git/aa-handoff.jsonl',
    'Support codex/claude/agy',
  ]);
  assert.equal(patched.journal.note, 'Phase 2 ready');

  // Linked worktree resolves to the same common .git/aa-handoff.jsonl
  const wt = join(root, 'wt-1');
  git(repo, 'worktree', 'add', '--detach', wt, head);
  assert.equal(resolveHandoffPath(wt), expectedPath);
  assert.equal(readHandoffJournal(wt).goal, 'Build cross-CLI handoff journal');

  // git status --short must remain clean
  assert.equal(git(repo, 'status', '--short'), '');
  assert.equal(git(wt, 'status', '--short'), '');
});

test('recordTaskHandoff upserts by task_id, caps at 15, tracks open_worktrees, and is best-effort on IO error', (t) => {
  const { root, repo } = createTempGitRepo(t);

  for (let i = 1; i <= 18; i += 1) {
    const res = recordTaskHandoff(repo, {
      task_id: `task-${i}`,
      status: 'completed',
      summary: `Summary ${i}`,
      worktree: `/tmp/wt-${i}`,
      branch: `aa/task-${i}`,
      merged: false,
    });
    assert.equal(res.ok, true);
  }

  // Upsert existing task-10 without exceeding 15
  const updated = recordTaskHandoff(repo, {
    task_id: 'task-10',
    status: 'merged',
    summary: 'Updated Summary 10',
    worktree: '/tmp/wt-10',
    merged: true,
  });
  assert.equal(updated.ok, true);

  const journal = readHandoffJournal(repo);
  assert.equal(journal.recent_tasks.length, 15);
  assert.equal(journal.recent_tasks[0].task_id, 'task-10');
  assert.equal(journal.recent_tasks[0].summary, 'Updated Summary 10');
  assert.equal(journal.recent_tasks.filter((item) => item.task_id === 'task-10').length, 1);
  assert.equal(journal.recent_tasks.some((item) => item.task_id === 'task-1'), false);
  assert.equal(journal.recent_tasks.some((item) => item.task_id === 'task-18'), true);

  // open_worktrees capped <= 15 and task-10 removed when merged: true
  assert.ok(journal.open_worktrees.length <= 15);
  assert.equal(journal.open_worktrees.some((wt) => wt.task_id === 'task-10'), false);
  assert.equal(journal.open_worktrees.some((wt) => wt.task_id === 'task-18'), true);

  // Best-effort on IO failure: real git repo with directory collision at aa-handoff.jsonl & non-git dir
  const { repo: blockedRepo } = createTempGitRepo(t);
  mkdirSync(join(resolve(blockedRepo, '.git'), 'aa-handoff.jsonl'), { recursive: true });
  assert.doesNotThrow(() => {
    const failed = recordTaskHandoff(blockedRepo, { task_id: 'task-err', status: 'failed' });
    assert.equal(failed.ok, false);
    assert.ok(failed.error);
  });
  const nonGitDir = join(root, 'non-git-dir');
  mkdirSync(join(nonGitDir, '.git'), { recursive: true });
  assert.throws(() => resolveHandoffPath(nonGitDir), /Not inside a git repository/);
  assert.throws(() => readHandoffJournal(nonGitDir, { strict: true }), /Not inside a git repository/);
});

test('recordReviewHandoff upserts by diff_sha256, caps at 15, and is best-effort on IO error', (t) => {
  const { repo } = createTempGitRepo(t);

  for (let i = 1; i <= 17; i += 1) {
    const res = recordReviewHandoff(repo, {
      diff_sha256: `sha-${i}`,
      verdict: 'PASS',
      summary: `Review ${i}`,
    });
    assert.equal(res.ok, true);
  }

  recordReviewHandoff(repo, {
    diff_sha256: 'sha-5',
    verdict: 'REVISE',
    summary: 'Review 5 revised',
  });

  const journal = readHandoffJournal(repo);
  assert.equal(journal.recent_reviews.length, 15);
  assert.equal(journal.recent_reviews[0].diff_sha256, 'sha-5');
  assert.equal(journal.recent_reviews[0].verdict, 'REVISE');
  assert.equal(journal.recent_reviews.some((r) => r.diff_sha256 === 'sha-1'), false);

  const { repo: blockedReviewRepo } = createTempGitRepo(t);
  mkdirSync(join(resolve(blockedReviewRepo, '.git'), 'aa-handoff.jsonl'), { recursive: true });
  assert.doesNotThrow(() => {
    const failed = recordReviewHandoff(blockedReviewRepo, { diff_sha256: 'sha-err', verdict: 'FAIL' });
    assert.equal(failed.ok, false);
    assert.ok(failed.error);
  });
});

test('aa-resume emits structured JSON on corrupted/invalid invocations and allows only .exe on Windows', (t) => {
  const { root, repo } = createTempGitRepo(t);
  for (const args of [
    ['--cwd', repo, '--json', '--unknown-flag'],
    ['--cwd', '', '--json'],
    ['--cwd', repo, '--launch', '', '--json'],
    ['--cwd', '--json'],
    ['--cwd', repo, '--launch', 'constructor', '--dry-run'],
  ]) {
    const res = spawnSync(process.execPath, [RESUME_CLI_PATH, ...args], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(res.status, 1, args.join(' '));
    assert.equal(JSON.parse(res.stdout).ok, false, args.join(' '));
  }

  writeFileSync(resolveHandoffPath(repo), '{corrupted', 'utf8');
  const res = spawnSync(process.execPath, [RESUME_CLI_PATH, '--cwd', repo, '--json'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(res.status, 1);
  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, false);
  assert.ok(payload.error);

  const { repo: utf8Repo } = createTempGitRepo(t);
  writeFileSync(resolveHandoffPath(utf8Repo), Buffer.concat([
    Buffer.from('{"type":"patch","ts":"2026-01-01T00:00:00Z","goal":"', 'utf8'),
    Buffer.from([0xff, 0xfe]),
    Buffer.from('"}\n', 'utf8'),
  ]));
  const utf8Res = spawnSync(process.execPath, [RESUME_CLI_PATH, '--cwd', utf8Repo, '--json'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(utf8Res.status, 1);
  assert.equal(JSON.parse(utf8Res.stdout).ok, false);

  const { repo: trailingUtf8Repo } = createTempGitRepo(t);
  saveHandoffJournal(trailingUtf8Repo, { goal: 'Valid baseline goal' });
  appendFileSync(resolveHandoffPath(trailingUtf8Repo), Buffer.concat([
    Buffer.from('{"type":"patch","ts":"2026-01-01T00:00:00Z","note":"', 'utf8'),
    Buffer.from([0xff, 0xfe]),
    Buffer.from('"}\n', 'utf8'),
  ]));
  assert.throws(() => buildResumeBundle(trailingUtf8Repo), /Invalid UTF-8 in handoff journal/);

  saveHandoffJournal(trailingUtf8Repo, { note: 'Recovered after bad UTF-8' });
  const recoveredUtf8Bundle = buildResumeBundle(trailingUtf8Repo);
  assert.equal(recoveredUtf8Bundle.ok, true);
  assert.equal(recoveredUtf8Bundle.journal.goal, 'Valid baseline goal');
  assert.equal(recoveredUtf8Bundle.journal.note, 'Recovered after bad UTF-8');
  assert.equal(recoveredUtf8Bundle.journal.corrupt_lines?.length, 1);
  assert.match(recoveredUtf8Bundle.resume_prompt, /경고: 손상\/미완료 저널 레코드 1건 건너뜀/);

  appendFileSync(resolveHandoffPath(trailingUtf8Repo), '{"type":"task","task":{}}\n', 'utf8');
  assert.throws(() => buildResumeBundle(trailingUtf8Repo), /missing task_id/);

  appendFileSync(resolveHandoffPath(trailingUtf8Repo), '{"type":"task","task":{"task_id":{}}}\n', 'utf8');
  assert.throws(() => buildResumeBundle(trailingUtf8Repo), /task_id/);

  appendFileSync(resolveHandoffPath(trailingUtf8Repo), '{"type":"review","review":{}}\n', 'utf8');
  assert.throws(() => buildResumeBundle(trailingUtf8Repo), /missing diff_sha256/);

  appendFileSync(resolveHandoffPath(trailingUtf8Repo), '{"type":"review","review":{"diff_sha256":{}}}\n', 'utf8');
  assert.throws(() => buildResumeBundle(trailingUtf8Repo), /diff_sha256/);

  appendFileSync(resolveHandoffPath(trailingUtf8Repo), '{"type":"patch","note":{}}\n', 'utf8');
  assert.throws(() => buildResumeBundle(trailingUtf8Repo), /Invalid handoff patch event/);

  appendFileSync(resolveHandoffPath(trailingUtf8Repo), '{"type":"patch","next_queue":"not-array"}\n', 'utf8');
  assert.throws(() => buildResumeBundle(trailingUtf8Repo), /Invalid handoff patch event/);

  appendFileSync(resolveHandoffPath(trailingUtf8Repo), '{"type":{"toString":null},"goal":"ignored"}\n', 'utf8');
  saveHandoffJournal(trailingUtf8Repo, { note: 'Recovered after null-proto type' });
  const nullProtoBundle = buildResumeBundle(trailingUtf8Repo);
  assert.equal(nullProtoBundle.ok, true);
  assert.equal(nullProtoBundle.journal.goal, 'Valid baseline goal');
  assert.equal(nullProtoBundle.journal.note, 'Recovered after null-proto type');

  const deepNestedType = `${'['.repeat(200)}1${']'.repeat(200)}`;
  appendFileSync(resolveHandoffPath(trailingUtf8Repo), `{"type":${deepNestedType},"goal":"ignored"}\n`, 'utf8');
  saveHandoffJournal(trailingUtf8Repo, { note: 'Recovered after deep-nested type' });
  const deepBundle = buildResumeBundle(trailingUtf8Repo);
  assert.equal(deepBundle.ok, true);
  assert.equal(deepBundle.journal.note, 'Recovered after deep-nested type');
  assert.equal(deepBundle.journal.corrupt_lines.some((entry) => /\[array\(1\)\]$/.test(entry.message)), true);

  const { repo: nestedListRepo } = createTempGitRepo(t);
  saveHandoffJournal(nestedListRepo, { goal: 'Nested list check' });
  const sparseRes = saveHandoffJournal(nestedListRepo, {
    confirmed_requirements: new Array(1),
    decisions: [Symbol('s'), () => {}],
    next_queue: ['ok'],
  });
  assert.equal(sparseRes.ok, true);
  assert.deepEqual(sparseRes.journal.confirmed_requirements, ['']);
  assert.deepEqual(sparseRes.journal.decisions, ['[symbol]', '[function]']);
  assert.equal(buildResumeBundle(nestedListRepo).ok, true);

  const prevExitCode = process.exitCode;
  const origLog = console.log;
  const origError = console.error;
  const logs = [];
  const errors = [];
  let circularOut;
  let exitAfterCall;
  console.log = (...items) => { logs.push(items.join(' ')); };
  console.error = (...items) => { errors.push(items.join(' ')); };
  try {
    circularOut = resumeMain(['--cwd', nestedListRepo, '--json'], {
      buildBundle: () => {
        const c = {};
        c.self = c;
        return c;
      },
    });
    exitAfterCall = process.exitCode;
  } finally {
    console.log = origLog;
    console.error = origError;
    process.exitCode = prevExitCode;
  }
  assert.equal(logs.length, 1);
  assert.equal(errors.length, 0);
  const parsedCircular = JSON.parse(logs[0]);
  assert.equal(parsedCircular.ok, false);
  assert.ok(parsedCircular.error);
  assert.equal(circularOut.ok, false);
  assert.equal(exitAfterCall, 1);

  appendFileSync(resolveHandoffPath(nestedListRepo), '{"type":"patch","confirmed_requirements":[["nested"]]}\n', 'utf8');
  assert.throws(() => buildResumeBundle(nestedListRepo), /Invalid handoff patch event/);
  const nestedJsonRes = spawnSync(process.execPath, [RESUME_CLI_PATH, '--cwd', nestedListRepo, '--json'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(nestedJsonRes.status, 1);
  assert.equal(JSON.parse(nestedJsonRes.stdout).ok, false);

  const { repo: invalidWriteRepo } = createTempGitRepo(t);
  const invalidPath = resolveHandoffPath(invalidWriteRepo);
  assert.deepEqual(recordTaskHandoff(invalidWriteRepo, {}), { ok: false, error: 'MISSING_TASK_ID' });
  assert.deepEqual(recordTaskHandoff(invalidWriteRepo, { task_id: {} }), { ok: false, error: 'INVALID_TASK_ID' });
  assert.deepEqual(recordReviewHandoff(invalidWriteRepo, {}), { ok: false, error: 'MISSING_DIFF_SHA256' });
  assert.deepEqual(recordReviewHandoff(invalidWriteRepo, { diff_sha256: {} }), { ok: false, error: 'INVALID_DIFF_SHA256' });
  assert.equal(existsSync(invalidPath), false);

  const zeroTaskRes = recordTaskHandoff(invalidWriteRepo, {
    task_id: 0,
    status: { toString: null },
    worktree: '/tmp/wt-zero',
    merged: false,
  });
  assert.equal(zeroTaskRes.ok, true);
  assert.equal(readHandoffJournal(invalidWriteRepo).recent_tasks[0]?.task_id, 0);
  assert.equal(readHandoffJournal(invalidWriteRepo).open_worktrees[0]?.task_id, 0);
  const zeroBundle = buildResumeBundle(invalidWriteRepo);
  assert.match(zeroBundle.resume_prompt, /\(task=0\)/);
  const zeroMerged = recordTaskHandoff(invalidWriteRepo, { task_id: 0, status: 'merged', merged: true });
  assert.equal(zeroMerged.ok, true);
  assert.equal(zeroMerged.journal.open_worktrees.length, 0);

  const emptyBin = join(root, 'empty-bin');
  mkdirSync(emptyBin, { recursive: true });
  assert.throws(
    () => resolveLaunchCommand('codex', ['hello'], 'win32', emptyBin),
    /Executable 'codex\.exe' not found on PATH/,
  );

  const exeBin = join(root, 'exe-bin');
  mkdirSync(exeBin, { recursive: true });
  writeFileSync(join(exeBin, 'codex.exe'), '', 'utf8');
  const resolved = resolveLaunchCommand('codex', ['hello & calc'], 'win32', exeBin);
  assert.equal(resolved.command, join(exeBin, 'codex.exe'));
  assert.deepEqual(resolved.args, ['hello & calc']);

  const prevTestCwd = process.cwd();
  process.chdir(exeBin);
  t.after(() => process.chdir(prevTestCwd));
  const resolvedRel = resolveLaunchCommand('codex', ['hello'], 'win32', '.');
  assert.equal(isAbsolute(resolvedRel.command), true);
  assert.equal(resolvedRel.command, resolve(exeBin, 'codex.exe'));
  process.chdir(prevTestCwd);

  const unsafeBin = join(root, 'unsafe-bin');
  mkdirSync(unsafeBin, { recursive: true });
  writeFileSync(join(unsafeBin, 'codex.cmd'), '@echo off\r\n', 'utf8');
  assert.throws(() => resolveLaunchCommand('codex', ['hello'], 'win32', unsafeBin), /Refusing unsafe cmd\.exe/);
});

test('handoff journal resists inherited GIT_* overrides, reports status errors, and recovers/preserves concurrent JSONL appends', async (t) => {
  const { root, repo: repoA } = createTempGitRepo(t);
  const { repo: repoB } = createTempGitRepo(t);
  const badGlobalCfg = join(root, 'bad-gitconfig');
  writeFileSync(badGlobalCfg, '[broken\n', 'utf8');

  const envSnapshot = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  process.env.GIT_DIR = join(repoA, '.git');
  process.env.GIT_CEILING_DIRECTORIES = root;
  process.env.GIT_CONFIG_GLOBAL = badGlobalCfg;
  t.after(() => {
    for (const [k, v] of Object.entries(envSnapshot)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  assert.equal(resolveHandoffPath(repoB), join(realpathSync(join(repoB, '.git')), 'aa-handoff.jsonl'));
  saveHandoffJournal(repoB, { goal: 'Repo B isolation' });
  assert.equal(readHandoffJournal(repoA).goal, null);
  for (const k of Object.keys(envSnapshot)) delete process.env[k];

  const dotGitBundle = buildResumeBundle(join(repoB, '.git'));
  assert.equal(dotGitBundle.git.status_ok, false);
  assert.equal(dotGitBundle.git.dirty_files, null);
  assert.ok(dotGitBundle.git.status_error);
  assert.match(dotGitBundle.resume_prompt, /dirty_files=unknown/);

  saveHandoffJournal(repoB, { goal: 'Interleaved goal', next_queue: ['Step 1'] });
  const beforeBuf = readFileSync(resolveHandoffPath(repoB));
  recordTaskHandoff(repoB, { task_id: 't-interleave-1', status: 'completed', summary: 'First task' });
  const afterAppendBuf = readFileSync(resolveHandoffPath(repoB));
  assert.equal(afterAppendBuf.subarray(0, beforeBuf.length).equals(beforeBuf), true);

  saveHandoffJournal(repoB, { note: 'Updated note' });
  assert.equal(readHandoffJournal(repoB).note, 'Updated note');
  recordReviewHandoff(repoB, { diff_sha256: 'deadbeef01', verdict: 'PASS', summary: 'Reviewed cleanly' });

  // Simulate missing-LF short write (valid JSON body without trailing newline)
  appendFileSync(resolveHandoffPath(repoB), '{"type":"patch","ts":"2026-01-01T00:00:00Z","goal":"Uncommitted short write"}', 'utf8');
  assert.equal(readHandoffJournal(repoB).goal, 'Interleaved goal');
  assert.throws(() => buildResumeBundle(repoB), /Unterminated handoff journal JSONL/);

  // Retry write must quarantine the unterminated tail rather than committing it
  saveHandoffJournal(repoB, { note: 'Recovered after short write' });

  const recoveredBundle = buildResumeBundle(repoB);
  assert.equal(recoveredBundle.ok, true);
  assert.equal(recoveredBundle.journal.goal, 'Interleaved goal');
  assert.equal(recoveredBundle.journal.note, 'Recovered after short write');
  assert.equal(recoveredBundle.journal.corrupt_lines?.length, 1);
  assert.match(recoveredBundle.resume_prompt, /경고: 손상\/미완료 저널 레코드 1건 건너뜀/);

  const folded = readHandoffJournal(repoB);
  assert.equal(existsSync(`${resolveHandoffPath(repoB)}.lock`), false);
  assert.equal(folded.goal, 'Interleaved goal');
  assert.deepEqual(folded.next_queue, ['Step 1']);
  assert.equal(folded.note, 'Recovered after short write');
  assert.equal(folded.corrupt_lines?.length, 1);
  assert.equal(folded.recent_tasks[0].task_id, 't-interleave-1');
  assert.equal(folded.recent_reviews[0].diff_sha256, 'deadbeef01');

  // Real concurrent multi-process O_APPEND writes must each return ok:true and preserve all records
  const { repo: concRepo } = createTempGitRepo(t);
  const journalModUrl = new URL('../core/handoff-journal.mjs', import.meta.url).href;
  const runWorker = (code) =>
    new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('exit', (codeExit) => {
        if (codeExit === 0) resolvePromise();
        else rejectPromise(new Error(`Worker exited ${codeExit}: ${stderr}`));
      });
    });

  await Promise.all([
    runWorker(`import assert from 'node:assert/strict'; import { recordTaskHandoff } from ${JSON.stringify(journalModUrl)}; assert.equal(recordTaskHandoff(${JSON.stringify(concRepo)}, { task_id: 'p-1', status: 'done' }).ok, true);`),
    runWorker(`import assert from 'node:assert/strict'; import { recordTaskHandoff } from ${JSON.stringify(journalModUrl)}; assert.equal(recordTaskHandoff(${JSON.stringify(concRepo)}, { task_id: 'p-2', status: 'done' }).ok, true);`),
    runWorker(`import assert from 'node:assert/strict'; import { recordReviewHandoff } from ${JSON.stringify(journalModUrl)}; assert.equal(recordReviewHandoff(${JSON.stringify(concRepo)}, { diff_sha256: 'p-sha-1', verdict: 'PASS' }).ok, true);`),
    runWorker(`import assert from 'node:assert/strict'; import { saveHandoffJournal } from ${JSON.stringify(journalModUrl)}; assert.equal(saveHandoffJournal(${JSON.stringify(concRepo)}, { goal: 'Concurrent goal' }).ok, true);`),
  ]);

  const concJournal = readHandoffJournal(concRepo);
  assert.equal(concJournal.goal, 'Concurrent goal');
  assert.equal(concJournal.recent_tasks.some((item) => item.task_id === 'p-1'), true);
  assert.equal(concJournal.recent_tasks.some((item) => item.task_id === 'p-2'), true);
  assert.equal(concJournal.recent_reviews.some((item) => item.diff_sha256 === 'p-sha-1'), true);
  assert.equal(existsSync(`${resolveHandoffPath(concRepo)}.lock`), false);
});

test('buildResumeBundle and aa-resume CLI (--json and --launch codex|claude|agy --dry-run)', (t) => {
  const { repo } = createTempGitRepo(t);
  const head = git(repo, 'rev-parse', 'HEAD');

  saveHandoffJournal(repo, {
    goal: 'Resume PM session seamlessly',
    confirmed_requirements: ['Zero-token journal updates'],
    decisions: ['Use common git dir'],
    next_queue: ['Verify dry-run outputs'],
    note: 'All checks ready',
    last_pm_host: 'claude-pm',
  });
  recordTaskHandoff(repo, { task_id: 't-100', status: 'done', summary: 'Created journal' });
  recordReviewHandoff(repo, { diff_sha256: 'abcdef1234567890', verdict: 'PASS', summary: 'Clean diff' });

  const bundle = buildResumeBundle(repo, {
    agentsRoster: {
      agents: [
        { name: 'pm-codex', role: 'pm', cli: 'codex', model: 'gpt-5', enabled: true },
        { name: 'worker-agy', role: 'coder', cli: 'agy', model: 'gemini', enabled: true },
        { name: 'disabled-agent', role: 'coder', enabled: false },
      ],
    },
  });

  assert.equal(bundle.ok, true);
  assert.equal(bundle.git.head, head);
  assert.equal(bundle.git.branch, 'main');
  assert.equal(bundle.git.dirty_files, 0);
  assert.equal(bundle.agents_summary.count, 2);
  assert.match(bundle.resume_prompt, /Resume PM session seamlessly/);
  assert.match(bundle.resume_prompt, /t-100/);
  assert.match(bundle.resume_prompt, /abcdef123456/);
  assert.match(bundle.resume_prompt, /pm-codex/);

  // git status --short remains empty
  assert.equal(git(repo, 'status', '--short'), '');

  // CLI: default output prints resume_prompt
  const textOut = execFileSync(process.execPath, [RESUME_CLI_PATH, '--cwd', repo], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.match(textOut, /\[AA PM 인수인계 \/ Resume Handoff\]/);
  assert.match(textOut, /Resume PM session seamlessly/);

  // CLI: --json prints full bundle, and standalone --dry-run also emits structured JSON
  const jsonOut = execFileSync(process.execPath, [RESUME_CLI_PATH, '--cwd', repo, '--json'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  const parsedJson = JSON.parse(jsonOut);
  assert.equal(parsedJson.ok, true);
  assert.equal(parsedJson.handoff_path, bundle.handoff_path);
  assert.equal(parsedJson.git.head, head);
  assert.equal(parsedJson.git.branch, 'main');
  assert.equal(parsedJson.git.dirty_files, 0);
  assert.equal(parsedJson.journal.goal, 'Resume PM session seamlessly');
  assert.ok(parsedJson.resume_prompt.includes('Resume PM session seamlessly'));

  const dryStandaloneOut = execFileSync(process.execPath, [RESUME_CLI_PATH, '--cwd', repo, '--dry-run'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(JSON.parse(dryStandaloneOut).ok, true);

  // CLI: --launch codex|claude|agy --dry-run
  for (const [cli, expectedArgs] of [
    ['codex', [parsedJson.resume_prompt]],
    ['claude', [parsedJson.resume_prompt]],
    ['agy', ['-i', parsedJson.resume_prompt]],
  ]) {
    const dryOut = execFileSync(
      process.execPath,
      [RESUME_CLI_PATH, '--cwd', repo, '--launch', cli, '--dry-run'],
      { encoding: 'utf8', timeout: 10_000 },
    );
    const dry = JSON.parse(dryOut);
    assert.deepEqual(dry, {
      ok: true,
      cli,
      bin: cli,
      args: expectedArgs,
      cwd: repo,
      handoff_path: bundle.handoff_path,
    });
  }

  // Final clean check
  assert.equal(git(repo, 'status', '--short'), '');
});
