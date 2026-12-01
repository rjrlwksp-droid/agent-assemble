import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
