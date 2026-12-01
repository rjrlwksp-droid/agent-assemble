import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildClaudeArgv } from '../adapters/claude.mjs';
import { AA_BEGIN, AA_END, syncCharterContent, syncCharterFile } from '../bridge/tools/sync-charters.mjs';

const script = fileURLToPath(new URL('../bridge/tools/sync-charters.mjs', import.meta.url));
const block = `${AA_BEGIN}\nnew charter\n${AA_END}`;

function fixture(t) {
  const root = mkdtempSync(fileURLToPath(new URL('../.aa-charter-test-', import.meta.url)));
  const paths = [];
  t.after(() => {
    for (const path of paths) rmSync(path, { force: true });
    rmdirSync(root);
  });
  return name => {
    const path = join(root, name);
    paths.push(path);
    return path;
  };
}

test('all three Codex exec argv arrays disable project docs', () => {
  const source = readFileSync(new URL('../adapters/codex.mjs', import.meta.url), 'utf8');
  const execStarts = [...source.matchAll(/\b(args|promptArgs)\s*=\s*\[\s*'exec',/g)];
  assert.equal(execStarts.length, 3);
  for (const [index, match] of execStarts.entries()) {
    const argv = source.slice(match.index, execStarts[index + 1]?.index);
    assert.ok(argv.includes(`${match[1]}.push('-c', 'project_doc_max_bytes=0', '-');`));
  }
});

test('Claude argv selects project and local setting sources', () => {
  const args = buildClaudeArgv({});
  const index = args.indexOf('--setting-sources');
  assert.notEqual(index, -1);
  assert.equal(args[index + 1], 'project,local');
});

test('managed block replacement preserves both sides and is idempotent', () => {
  const before = '\uFEFFpersonal rules\r\n<!-- note -->\r\n';
  const after = '\r\n\r\nmore personal rules\t';
  const next = syncCharterContent(`${before}${AA_BEGIN}\r\nold\r\n${AA_END}${after}`, 'new charter  \r\n');
  assert.equal(next, `${before}${block}${after}`);
  assert.equal(syncCharterContent(next, 'new charter'), next);
});

test('unmarked and empty content get the managed block at the beginning', () => {
  assert.equal(syncCharterContent('personal\r\n', 'new charter'), `${block}\n\npersonal\r\n`);
  assert.equal(syncCharterContent('', 'new charter'), `${block}\n`);
});

test('CLI defaults to dry run, keeps explicit dry run read-only, and applies to repeated targets', t => {
  const path = fixture(t);
  const source = path('source.md');
  const existing = path('existing.md');
  const missing = path('missing.md');
  writeFileSync(source, 'new charter', 'utf8');
  writeFileSync(existing, 'personal', 'utf8');
  const run = (...flags) => JSON.parse(execFileSync(process.execPath, [
    script, '--source', source, '--target', existing, '--target', missing, '--json', ...flags,
  ], { encoding: 'utf8' }));
  for (const flags of [[], ['--apply', '--dry-run']]) {
    const result = run(...flags);
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.results.map(({ changed }) => changed), [true, true]);
    assert.equal(readFileSync(existing, 'utf8'), 'personal');
    assert.equal(existsSync(missing), false);
  }
  assert.equal(run('--apply').dryRun, false);
  assert.equal(readFileSync(existing, 'utf8'), `${block}\n\npersonal`);
  assert.equal(readFileSync(missing, 'utf8'), `${block}\n`);
});

test('in-place sync updates both hard links without changing the inode', t => {
  const path = fixture(t);
  const target = path('AGENTS.md');
  const alias = path('linked-AGENTS.md');
  writeFileSync(target, `${AA_BEGIN}\nold charter\n${AA_END}\n`, 'utf8');
  linkSync(target, alias);
  const inode = statSync(target, { bigint: true }).ino;
  syncCharterFile(target, 'new charter', { dryRun: false });
  for (const file of [target, alias]) {
    assert.equal(readFileSync(file, 'utf8'), `${block}\n`);
    assert.equal(statSync(file, { bigint: true }).ino, inode);
  }
});

test('default --source resolves pm-charter.md and --apply creates missing parent dirs', t => {
  const root = mkdtempSync(join(tmpdir(), 'aa-sync-default-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nestedTarget = join(root, 'nested', 'dir', 'GEMINI.md');
  const dry = JSON.parse(execFileSync(process.execPath, [script, '--dry-run', '--target', nestedTarget, '--json'], { encoding: 'utf8' }));
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(existsSync(nestedTarget), false);
  const applied = JSON.parse(execFileSync(process.execPath, [script, '--apply', '--target', nestedTarget, '--json'], { encoding: 'utf8' }));
  assert.equal(applied.ok, true);
  assert.equal(readFileSync(nestedTarget, 'utf8').includes(AA_BEGIN), true);
  assert.equal(readFileSync(nestedTarget, 'utf8').includes('author !== reviewer'), true);
});

test('dispatchCodex spawns fake codex CLI with project_doc_max_bytes=0', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aa-codex-clean-'));
  t.after(() => {
    rmSync(join(tmpdir(), 'aa-worktrees', 'clean-sess'), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const binDir = join(root, 'bin');
  const repoDir = join(root, 'repo');
  const argvFile = join(root, 'argv.json');
  const fakeBin = join(binDir, 'codex');
  execFileSync('git', ['init', repoDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.invalid'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '--allow-empty', '-m', 'init'], { stdio: 'ignore' });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(fakeBin, `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');\nconsole.log('RESULT_OK::clean-sess');\n`, 'utf8');
  chmodSync(fakeBin, 0o755);
  const prevCodexDir = process.env.AA_CODEX_DIR;
  process.env.AA_CODEX_DIR = binDir;
  t.after(() => {
    if (prevCodexDir === undefined) delete process.env.AA_CODEX_DIR;
    else process.env.AA_CODEX_DIR = prevCodexDir;
  });
  const { dispatchCodex } = await import(new URL(`../adapters/codex.mjs?v=${Date.now()}`, import.meta.url).href);
  const res = await dispatchCodex({ id: 'w-clean', vendor: 'codex', model: 'gpt-6.2-sol', effort: 'medium' }, 'hello', repoDir, 'clean-sess', async () => ({ diff: '', files: [] }));
  assert.equal(res.verdict.verdict, 'OK');
  const spawned = JSON.parse(readFileSync(argvFile, 'utf8'));
  const flagIdx = spawned.indexOf('-c');
  assert.ok(spawned.some((v, idx) => v === '-c' && spawned[idx + 1] === 'project_doc_max_bytes=0'), `missing project_doc_max_bytes=0 in ${JSON.stringify(spawned)}`);
  assert.notEqual(flagIdx, -1);
});
