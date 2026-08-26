#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  computeReviewDiff,
  computeStructuredVerdict,
  dedupeReviewFindings,
  parseReviewFindings,
  parseReviewVerdict,
  reviewIdentity,
  reviewDiversityOk,
  selectReviewVendor,
  selectReviewRoute,
} from '../aa-impl.mjs';
import {
  normalizeAgyEffort,
  buildAgyArgv,
} from '../adapters/agy.mjs';
import {
  buildClaudeArgv,
} from '../adapters/claude.mjs';

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

let assertionCount = 0;

function check(name, fn) {
  fn();
  assertionCount += 1;
  process.stdout.write(`PASS ${name}\n`);
}

check('parse FAIL', () => assert.equal(parseReviewVerdict('...\nFAIL: bug'), 'FAIL'));
check('parse PASS', () => assert.equal(parseReviewVerdict('...\nPASS'), 'PASS'));
check('parse WARNING', () => assert.equal(parseReviewVerdict('...\nWARNING x'), 'WARNING'));
check('parse missing verdict', () => assert.equal(parseReviewVerdict('no verdict line'), 'INDETERMINATE'));
check('timeout forces indeterminate', () => assert.equal(parseReviewVerdict('PASS', 'TIMEOUT'), 'INDETERMINATE'));
check('parse ANSI PASS', () => assert.equal(parseReviewVerdict('[2K\rPASS[0m'), 'PASS'));
check('parse ANSI WARNING', () => assert.equal(parseReviewVerdict('[33mWARNING[0m: minor nit'), 'WARNING'));
check('parse carriage-return FAIL', () => assert.equal(parseReviewVerdict('building...\rFAIL'), 'FAIL'));
check('failed status forces ANSI PASS indeterminate', () => assert.equal(parseReviewVerdict('[2K\rPASS[0m', 'FAILED'), 'INDETERMINATE'));
check('parse standalone PASS', () => assert.equal(parseReviewVerdict('PASS'), 'PASS'));
check('parse final ANSI PASS', () => assert.equal(parseReviewVerdict('[2K\rWARNING[0m\r\n[2K\rPASS[0m'), 'PASS'));
check('parse cursor-addressed PASS', () => assert.equal(parseReviewVerdict('No findings.[15;1HPASS[17;1HRESULT_OK::x'), 'PASS'));
check('parse cursor-addressed WARNING', () => assert.equal(parseReviewVerdict('[3;1H### Review[5;1HWARNING[6;1HReason: nit'), 'WARNING'));
check('structured finding parser normalizes a candidate', () => {
  const parsed = parseReviewFindings('```json\n{"findings":[{"severity":"HIGH","category":"correctness","file":"a\\\\b.mjs","line":7,"title":"Null dereference","failure_scenario":"missing input","evidence":"x"}]}\n```\nFAIL');
  assert.equal(parsed.error, null); assert.equal(parsed.findings[0].file, 'a/b.mjs');
});
check('malformed structured output fails closed', () => assert.equal(parseReviewFindings('REVIEW_FINDINGS_JSON: nope').error, 'MALFORMED_FINDINGS_JSON'));
check('finding status policy distinguishes fast and verify', () => {
  const finding = '{"findings":[{"severity":"HIGH","file":"a.mjs","line":1,"title":"t","failure_scenario":"f","evidence":"e"}]}';
  assert.equal(parseReviewFindings(`REVIEW_FINDINGS_JSON: ${finding}\nPASS`).error, null);
  assert.equal(parseReviewFindings(`REVIEW_FINDINGS_JSON: ${finding}\nPASS`, { requireStatuses: true }).error, 'MALFORMED_FINDING');
  assert.equal(parseReviewFindings(`REVIEW_FINDINGS_JSON: ${finding.replace('"file"', '"status":"bogus","file"')}\nPASS`).error, 'MALFORMED_FINDING');
});
check('structured findings controller verdict priority overrides prose verdict', () => {
  const highFinding = [{ severity: 'HIGH', category: 'correctness', file: 'a.mjs', line: 1, title: 't', failure_scenario: 'f', evidence: 'e' }];
  const emptyFindings = [];
  const lowFinding = [{ severity: 'LOW', category: 'correctness', file: 'a.mjs', line: 1, title: 't', failure_scenario: 'f', evidence: 'e' }];

  // HIGH finding overrides prose PASS to FAIL
  assert.equal(computeStructuredVerdict(highFinding, 'LOW'), 'FAIL');
  // Empty findings overrides prose FAIL to PASS
  assert.equal(computeStructuredVerdict(emptyFindings, 'LOW'), 'PASS');
  // LOW finding with min_severity HIGH yields PASS
  assert.equal(computeStructuredVerdict(lowFinding, 'HIGH'), 'PASS');
  // LOW finding with min_severity LOW yields WARNING
  assert.equal(computeStructuredVerdict(lowFinding, 'LOW'), 'WARNING');
  assert.equal(computeStructuredVerdict([{ ...highFinding[0], status: 'rejected' }], 'LOW'), 'PASS');
  assert.equal(computeStructuredVerdict([{ ...highFinding[0], status: 'needs_manual_review' }], 'LOW'), 'WARNING');
});
check('dedupe uses root cause and near overlapping ranges', () => {
  const findings = dedupeReviewFindings([
    { id:'a', severity:'MEDIUM', category:'correctness', file:'x.mjs', line:10, line_end:10, title:'Missing null guard', failure_scenario:'null input crashes', evidence:'a', origins:['one'] },
    { id:'b', severity:'HIGH', category:'correctness', file:'x.mjs', line:12, line_end:12, title:'Missing null guard', failure_scenario:'null input crashes', evidence:'b', origins:['two'] },
  ]);
  assert.equal(findings.length, 1); assert.equal(findings[0].severity, 'HIGH'); assert.deepEqual(findings[0].origins.sort(), ['one', 'two']);
});
check('review identity infers model family but keeps backend separate', () => {
  assert.deepEqual(reviewIdentity({ vendor:'antigravity', model:'Claude Sonnet 4.6' }), { backend:'antigravity', family:'claude', model:'Claude Sonnet 4.6' });
});
check('review identity replaces generic stored family but preserves custom family', () => {
  assert.equal(reviewIdentity({ backend:'antigravity', family:'antigravity', model:'Gemini 3.6 Flash' }).family, 'gemini');
  assert.equal(reviewIdentity({ backend:'antigravity', family:'antigravity', model:'Claude Sonnet 4.6' }).family, 'claude');
  assert.equal(reviewIdentity({ backend:'antigravity', family:'custom-review-pool', model:'Gemini 3.6 Flash' }).family, 'custom-review-pool');
});

const reviewer = selectReviewVendor('codex', ['codex', 'claude']);
check('cross-provider reviewer', () => {
  assert.notEqual(reviewer, 'codex');
  assert.equal(reviewDiversityOk('codex', reviewer), true);
});
check('forced same-provider reviewer', () => assert.equal(reviewDiversityOk('codex', 'codex'), false));

check('agy effort helper accepts low|medium|high and rejects invalid', () => {
  assert.equal(normalizeAgyEffort('high'), 'high');
  assert.equal(normalizeAgyEffort('MEDIUM'), 'medium');
  assert.equal(normalizeAgyEffort(null), null);
  assert.equal(normalizeAgyEffort('invalid'), undefined);
  const args = buildAgyArgv({ cliModel: 'gemini-2.5-pro', effort: 'high' }, 'task prompt', 'C:/tmp/wt');
  assert.ok(args.includes('--effort'));
  assert.ok(args.includes('high'));
  assert.throws(() => buildAgyArgv({ cliModel: 'gemini-2.5-pro', effort: 'invalid' }, 'task prompt', 'C:/tmp/wt'), /Invalid AGY effort/);
});

check('claude effort helper appends --effort when configured', () => {
  const args = buildClaudeArgv({ model: 'claude-3-5-sonnet', effort: 'high' });
  assert.ok(args.includes('--effort'));
  assert.ok(args.includes('high'));
});

// (a) Gemini author -> non-Gemini
check('(a) Gemini author selects non-Gemini route', () => {
  const cfg = {
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] },
      qa_gemini: { role: 'worker', review_only: true, chain: [{ vendor: 'antigravity', model: 'Gemini 3.5 Flash' }] },
      qa_claude: { role: 'worker', review_only: true, chain: [{ vendor: 'claude', model: 'claude-3-7-sonnet' }] },
    },
  };
  const author = { backend: 'antigravity', family: 'gemini', model: 'Gemini 3.5 Flash' };
  const res = selectReviewRoute({ config: cfg, state: { agents: {} }, authorIdentity: author, risk: 'LOW' });
  assert.equal(res.ok, true);
  assert.equal(res.agent, 'qa_claude');
  assert.notEqual(res.family, 'gemini');
});

// (b) Claude author -> non-Claude
check('(b) Claude author selects non-Claude route', () => {
  const cfg = {
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] },
      qa_claude: { role: 'worker', review_only: true, chain: [{ vendor: 'claude', model: 'claude-3-7-sonnet' }] },
      qa_gemini: { role: 'worker', review_only: true, chain: [{ vendor: 'antigravity', model: 'Gemini 3.5 Flash' }] },
    },
  };
  const author = { backend: 'claude', family: 'claude', model: 'claude-3-7-sonnet' };
  const res = selectReviewRoute({ config: cfg, state: { agents: {} }, authorIdentity: author, risk: 'LOW' });
  assert.equal(res.ok, true);
  assert.equal(res.agent, 'qa_gemini');
  assert.notEqual(res.family, 'claude');
});

// (c) Codex author -> non-Codex
check('(c) Codex author selects non-Codex route', () => {
  const cfg = {
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] },
      qa_codex: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', model: 'gpt-5.6' }] },
      qa_gemini: { role: 'worker', review_only: true, chain: [{ vendor: 'antigravity', model: 'Gemini 3.5 Flash' }] },
    },
  };
  const author = { backend: 'codex', family: 'codex', model: 'gpt-5.6' };
  const res = selectReviewRoute({ config: cfg, state: { agents: {} }, authorIdentity: author, risk: 'LOW' });
  assert.equal(res.ok, true);
  assert.equal(res.agent, 'qa_gemini');
  assert.notEqual(res.family, 'codex');
});

// (d) Antigravity backend에서 model family 정확 추론
check('(d) reviewIdentity infers model family accurately from model string for Antigravity backend', () => {
  assert.equal(reviewIdentity({ vendor: 'antigravity', model: 'Gemini 3.6 Flash' }).family, 'gemini');
  assert.equal(reviewIdentity({ vendor: 'antigravity', model: 'Claude Sonnet 4.6' }).family, 'claude');
  assert.equal(reviewIdentity({ vendor: 'antigravity', model: 'Codex gpt-5.5' }).family, 'codex');
});

// (e) COOLDOWN 후보 제외
check('(e) selectReviewRoute excludes COOLDOWN candidate routes', () => {
  const cfg = {
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] },
      qa_codex: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', model: 'gpt-5.6' }] },
      qa_claude: { role: 'worker', review_only: true, chain: [{ vendor: 'claude', model: 'claude-3-7-sonnet' }] },
    },
  };
  const author = { backend: 'antigravity', family: 'gemini', model: 'Gemini 3.5 Flash' };
  const st = { agents: { qa_codex: { state: 'COOLDOWN' } } };
  const res = selectReviewRoute({ config: cfg, state: st, authorIdentity: author, risk: 'LOW' });
  assert.equal(res.ok, true);
  assert.equal(res.agent, 'qa_claude');
});

// (f) LOW/MEDIUM/HIGH 자동 effort
check('(f) selectReviewRoute applies LOW/MEDIUM/HIGH automatic effort', () => {
  const cfg = {
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] },
      qa: { role: 'worker', review_only: true, chain: [{ vendor: 'codex', model: 'gpt-5.6' }] },
    },
  };
  assert.equal(selectReviewRoute({ config: cfg, state: { agents: {} }, risk: 'LOW' }).effort, 'low');
  assert.equal(selectReviewRoute({ config: cfg, state: { agents: {} }, risk: 'MEDIUM' }).effort, 'medium');
  assert.equal(selectReviewRoute({ config: cfg, state: { agents: {} }, risk: 'HIGH' }).effort, 'high');
});

// (g) 동일 family밖에 없을 때 WARNING
check('(g) selectReviewRoute flags fallback_same_family when only same family candidates exist', () => {
  const cfg = {
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] },
      qa_gemini: { role: 'worker', review_only: true, chain: [{ vendor: 'antigravity', model: 'Gemini 3.5 Flash' }] },
    },
  };
  const author = { backend: 'antigravity', family: 'gemini', model: 'Gemini 3.5 Flash' };
  const res = selectReviewRoute({ config: cfg, state: { agents: {} }, authorIdentity: author, risk: 'LOW' });
  assert.equal(res.ok, true);
  assert.equal(res.fallback_same_family, true);
});

// (h) 명시 agent+tier 존중
check('(h) selectReviewRoute respects explicitly requested agent and tier', () => {
  const cfg = {
    entry: 'pm',
    agents: {
      pm: { role: 'orchestrator', chain: [{ vendor: 'claude' }] },
      coder: {
        role: 'worker',
        chain: [
          { vendor: 'codex', model: 'gpt-5.6-terra' },
          { vendor: 'antigravity', model: 'Claude Sonnet 4.6' },
        ],
      },
    },
  };
  const res = selectReviewRoute({ config: cfg, state: { agents: {} }, agent: 'coder', tier: 1, risk: 'LOW' });
  assert.equal(res.ok, true);
  assert.equal(res.agent, 'coder');
  assert.equal(res.tier, 1);
  assert.equal(res.model, 'Claude Sonnet 4.6');
});

const repo = mkdtempSync(join(tmpdir(), 'aa-review-selftest-'));
try {
  git(repo, ['init']);
  git(repo, ['config', 'user.name', 'AA Selftest']);
  git(repo, ['config', 'user.email', 'aa-selftest@example.invalid']);
  writeFileSync(join(repo, 'sample.txt'), 'base\n');
  git(repo, ['add', 'sample.txt']);
  git(repo, ['commit', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'sample.txt'), 'candidate\n');
  git(repo, ['commit', '-am', 'candidate']);
  const candidate = git(repo, ['rev-parse', 'HEAD']);
  const diffInfo = await computeReviewDiff(repo, base, candidate);
  check('base..candidate diff survives auto-commit', () => assert.notEqual(diffInfo.diff, ''));
} finally {
  rmSync(repo, { recursive: true, force: true });
}

process.stdout.write(`TOTAL assertions: ${assertionCount}\n`);
