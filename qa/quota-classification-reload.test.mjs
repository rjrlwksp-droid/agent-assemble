// qa/quota-classification-reload.test.mjs — regression for the "stale cached
// agy.mjs" adapter-reload hazard (2026-09-21).
//
// A long-running AA process may reload adapters/codex.mjs and
// adapters/claude.mjs from disk after a fix lands, while an older
// adapters/agy.mjs module instance stays cached in the Node ES module
// registry under its original file URL (Node never re-reads a URL it has
// already resolved). If codex.mjs/claude.mjs import classifier symbols by
// name from './agy.mjs', that import either throws "does not provide export
// X" (when the symbol didn't exist yet in the stale cached version) or
// silently returns stale regex/helper behavior. adapters/error-classifier.mjs
// exists specifically to route around this: it is never part of the stale
// cache because it holds the current classifier implementation, so a fresh
// disk read always sees current behavior regardless of what is cached under
// adapters/agy.mjs's URL.
//
// This test reproduces the hazard against a real base git ref (a commit
// before adapters/error-classifier.mjs existed) rather than asserting
// against the current tree, so it fails loudly if a future change
// reintroduces a named import of classifier symbols from './agy.mjs' in
// codex.mjs/claude.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, copyFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// A commit predating adapters/error-classifier.mjs and its buildErrorRegion
// export — the "already cached, pre-fix" module instance a long-running
// process might be holding.
const BASE_REF = '2ccb1e4';

test('codex/claude classifier reload survives a stale cached pre-fix agy.mjs module instance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-classifier-reload-regress-'));
  for (const file of ['adapters/agy.mjs', 'adapters/codex.mjs', 'adapters/claude.mjs', 'adapters/effort-policy.mjs', 'bridge/tools/resolve-models.mjs']) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), execFileSync('git', ['-C', REPO_ROOT, 'show', `${BASE_REF}:${file}`], { windowsHide: true }));
  }
  // Warm the module cache with the stale pre-fix adapters/agy.mjs, simulating
  // a long-running process that imported it before the fix landed.
  await import(pathToFileURL(join(root, 'adapters/agy.mjs')).href);
  // Now simulate the reload: overwrite every current adapter file on disk,
  // including the new error-classifier.mjs, with today's tree.
  for (const name of readdirSync(join(REPO_ROOT, 'adapters')).filter(n => n.endsWith('.mjs'))) {
    copyFileSync(join(REPO_ROOT, 'adapters', name), join(root, 'adapters', name));
  }
  const results = [];
  for (const [name, symbol] of [['codex', 'classifyCodexDirect'], ['claude', 'classifyClaude']]) {
    const fn = (await import(pathToFileURL(join(root, 'adapters', `${name}.mjs`)).href + '?v=reload-regress'))[symbol];
    const observed = fn({ code: 1, stdout: 'user\nFix quota exhausted handling', stderr: 'ERROR: ECONNRESET', timedOut: false, idleTimedOut: false }, { files: [] });
    results.push({ name, verdict: observed.verdict });
  }
  for (const r of results) {
    assert.equal(r.verdict, 'TRANSIENT', `${r.name} classifier must reload with current behavior (got ${r.verdict}), not throw or fall back to stale cached agy.mjs exports`);
  }
});
