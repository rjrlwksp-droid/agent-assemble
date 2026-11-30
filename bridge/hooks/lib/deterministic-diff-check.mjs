import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const TEST_FILE_RE = /(?:^|\/)(?:__tests__\/|qa\/|tests?\/)|(?:\.test|\.spec)\.[cm]?[jt]sx?$/i;
const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const CONFLICT_LINE_RE = /^\+(?:<{7}(?:\s|$)|={7}$|>{7}(?:\s|$))/;
const TEST_REMOVAL_RE = /^-\s*(?:assert\.|expect\(|it\(|test\(|describe\(|throw\s)/;
const TEST_SKIP_ONLY_RE = /^\+[^\n]*\b(?:it|test|describe)\.(?:skip|only)\s*\(/;

function gitRaw(repo, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', '-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    windowsHide: true,
  });
}

function gitBuf(repo, args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', '-C', repo, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    windowsHide: true,
  });
}

export function scanConflictMarkersInDiff(diffText) {
  const hits = [];
  let currentFile = null;
  let newLine = 0;
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).replace(/\\/g, '/').trim();
      continue;
    }
    if (line.startsWith('@@')) {
      const m = /\+(\d+)/.exec(line);
      newLine = m ? Number(m[1]) : 1;
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (CONFLICT_LINE_RE.test(line)) {
        hits.push({ file: currentFile || '(unknown)', line: Math.max(1, newLine), marker: line.slice(1, 16).trim() });
      }
      newLine += 1;
    } else if (!line.startsWith('-')) {
      newLine += 1;
    }
  }
  return hits;
}

export function detectTestTamperingRisk(files = [], diffText = '') {
  const normFiles = files.map(f => String(f).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
  const modifiedTestFiles = normFiles.filter(f => TEST_FILE_RE.test(f));
  const mixedChanges = modifiedTestFiles.length > 0 && normFiles.some(f => !TEST_FILE_RE.test(f));
  const removedAssertions = [];
  const weakenedTests = [];
  let oldFile = null;
  let newFile = null;
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      oldFile = newFile = null;
      continue;
    }
    if (line.startsWith('--- a/')) {
      oldFile = line.slice(6).replace(/\\/g, '/').trim();
      continue;
    }
    if (line.startsWith('+++ b/')) {
      newFile = line.slice(6).replace(/\\/g, '/').trim();
      continue;
    }
    if (mixedChanges && removedAssertions.length < 10 && TEST_FILE_RE.test(oldFile || '') && TEST_REMOVAL_RE.test(line)) {
      removedAssertions.push({ file: oldFile, sample: line.slice(1).trim().slice(0, 120) });
    }
    if (TEST_FILE_RE.test(newFile || '') && TEST_SKIP_ONLY_RE.test(line)) {
      weakenedTests.push({ file: newFile, sample: line.slice(1).trim().slice(0, 120) });
    }
  }
  return {
    suspected: mixedChanges || weakenedTests.length > 0,
    modifiedTestFiles,
    removedAssertions,
    weakenedTests,
  };
}

export function runDeterministicDiffCheck({ repo, baseSha, candidateSha, files = [], diffText = '', diffSha256 = null, writeReceipt = true }) {
  const resolvedDiffSha = diffSha256 || createHash('sha256').update(String(diffText || '')).digest('hex');
  const checks = [];
  const findings = [];
  const skippedFiles = [];

  const conflictHits = scanConflictMarkersInDiff(diffText);
  checks.push({
    cmd: 'conflict-markers-scan',
    code: conflictHits.length === 0 ? 0 : 1,
    tail: conflictHits.map(h => `${h.file}:${h.line} (${h.marker})`).join('\n'),
  });
  for (const hit of conflictHits) {
    findings.push({
      id: `det-conflict-${findings.length + 1}`,
      severity: 'CRITICAL',
      category: 'correctness',
      file: hit.file,
      line: hit.line,
      title: 'Leftover Git merge conflict marker in diff',
      failure_scenario: 'Unresolved merge conflict marker breaks parsing or runtime execution.',
      evidence: `Added conflict marker "${hit.marker}" at ${hit.file}:${hit.line}`,
      status: 'confirmed',
      origins: ['deterministic'],
    });
  }

  let deletedSet = new Set();
  if (repo && baseSha && candidateSha) {
    try {
      const deleted = gitRaw(repo, ['diff', '--diff-filter=D', '--name-only', '-z', `${baseSha}..${candidateSha}`]);
      for (const file of deleted.split('\0').filter(Boolean)) {
        deletedSet.add(file.replace(/\\/g, '/'));
      }
    } catch { /* best-effort */ }
  }

  let scratchRoot = null;
  try {
    for (const rawFile of files) {
      const file = String(rawFile).replace(/\\/g, '/').replace(/^\.\//, '');
      if (!file || deletedSet.has(file)) continue;
      const ext = extname(file).toLowerCase();
      if (!JS_EXTS.has(ext) && ext !== '.json') {
        skippedFiles.push(file);
        continue;
      }

      let blob;
      try {
        blob = gitBuf(repo, ['show', `${candidateSha}:${file}`]);
      } catch {
        continue;
      }

      if (ext === '.json') {
        try {
          JSON.parse(blob.toString('utf8').replace(/^\uFEFF/, ''));
          checks.push({ cmd: `json-parse ${file}`, code: 0, tail: '' });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          checks.push({ cmd: `json-parse ${file}`, code: 1, tail: msg });
          findings.push({
            id: `det-json-${findings.length + 1}`,
            severity: 'CRITICAL',
            category: 'correctness',
            file,
            line: 1,
            title: 'Invalid JSON syntax in changed file',
            failure_scenario: 'JSON.parse fails at runtime when loading this file.',
            evidence: msg,
            status: 'confirmed',
            origins: ['deterministic'],
          });
        }
        continue;
      }

      if (JS_EXTS.has(ext)) {
        if (!scratchRoot) scratchRoot = mkdtempSync(join(tmpdir(), 'aa-detcheck-'));
        const safeName = `${checks.length}${ext}`;
        const tmpFile = join(scratchRoot, safeName);
        writeFileSync(tmpFile, blob);
        try {
          execFileSync(process.execPath, ['--check', tmpFile], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 8000,
            windowsHide: true,
          });
          checks.push({ cmd: `node --check ${file}`, code: 0, tail: '' });
        } catch (err) {
          const msg = `${err.stderr || ''}${err.stdout || ''}`.trim() || err.message;
          const lineMatch = /:(\d+)\r?\n/.exec(msg);
          const lineNum = lineMatch ? Math.max(1, Number(lineMatch[1])) : 1;
          checks.push({ cmd: `node --check ${file}`, code: err.status || 1, tail: msg.slice(-400) });
          findings.push({
            id: `det-syntax-${findings.length + 1}`,
            severity: 'CRITICAL',
            category: 'correctness',
            file,
            line: lineNum,
            title: 'JavaScript syntax check failed (node --check)',
            failure_scenario: 'SyntaxError prevents the module from loading or running.',
            evidence: msg.split(/\r?\n/).slice(0, 6).join(' | '),
            status: 'confirmed',
            origins: ['deterministic'],
          });
        }
      }
    }
  } finally {
    if (scratchRoot) {
      try { rmSync(scratchRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  const testRisk = detectTestTamperingRisk(files, diffText);
  const verdict = findings.length === 0 ? 'PASS' : 'FAIL';

  let receiptPath = null;
  let receiptSha256 = null;
  if (writeReceipt && repo) {
    try {
      const gitDirRaw = gitRaw(repo, ['rev-parse', '--git-common-dir']).trim();
      const receiptDir = resolve(repo, gitDirRaw, 'aa-reviews', 'deterministic');
      mkdirSync(receiptDir, { recursive: true });
      receiptPath = join(receiptDir, `${resolvedDiffSha}.json`);
      const receiptBody = `${JSON.stringify({
        schema: 1,
        base_sha: baseSha || null,
        candidate_sha: candidateSha || null,
        diff_sha256: resolvedDiffSha,
        checks,
        skipped_files: skippedFiles,
        findings,
        test_tampering_suspected: testRisk.suspected,
        modified_test_files: testRisk.modifiedTestFiles,
        removed_assertion_count: testRisk.removedAssertions.length,
        weakened_tests: testRisk.weakenedTests,
        verdict,
        status: verdict,
        ran_at: new Date().toISOString(),
      }, null, 2)}\n`;
      const tmpPath = join(receiptDir, `.${resolvedDiffSha}.${process.pid}.${Date.now()}.tmp`);
      writeFileSync(tmpPath, receiptBody, 'utf8');
      renameSync(tmpPath, receiptPath);
      receiptSha256 = createHash('sha256').update(receiptBody).digest('hex');
    } catch { /* best-effort receipt */ }
  }

  return {
    ok: verdict === 'PASS',
    verdict,
    status: verdict,
    diff_sha256: resolvedDiffSha,
    checks,
    skipped_files: skippedFiles,
    findings,
    test_tampering_suspected: testRisk.suspected,
    modified_test_files: testRisk.modifiedTestFiles,
    removed_assertions: testRisk.removedAssertions,
    weakened_tests: testRisk.weakenedTests,
    receipt_path: receiptPath,
    receipt_sha256: receiptSha256,
  };
}
