#!/usr/bin/env node
// grader/aa-audit.mjs — Automated adversarial audit via LOCAL codex (read-only).
//
// Purpose: replace the manual copy-paste audit relay. This submits the full
// optional audit history + the current standalone AA target to the local codex
// CLI, runs it READ-ONLY inside the live AA repo (so it audits actual source, not
// claims), captures the adversarial verdict, and saves it to docs/audits/.
//
// This is a PROBE, not a gate: it produces a report, it does not decide merges.
// Read-only sandbox — codex cannot mutate the repo.
//
// Usage:
//   node grader/aa-audit.mjs [--context <file>] [--report <file>] [--out <file>] [--model <m>] [--effort <e>]
//   node grader/aa-audit.mjs --dry-run      # assemble + resolve codex, DO NOT dispatch
//   AA_AUDIT_MODEL=gpt-5.6-terra AA_AUDIT_EFFORT=high node grader/aa-audit.mjs
//
// Exit: 0 if codex produced a report (or --dry-run succeeded); non-zero on failure.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { resolveCodexDir, resolveCodexBin } from '../adapters/codex.mjs';
import { runProc, stripAnsi } from '../adapters/agy.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DRY = process.argv.includes('--dry-run');

function log(...a) { process.stderr.write(`[aa-audit] ${a.join(' ')}\n`); }

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

// ─── Context sources (default paths; overridable) ────────────────────────────
const ROUNDS_SUMMARY = arg('rounds', process.env.AA_AUDIT_ROUNDS || '');
// --paseo/AA_AUDIT_PASEO remain explicit compatibility aliases; neither has a default.
const LEGACY_CONTEXT = arg('paseo', process.env.AA_AUDIT_PASEO || '');
const AUDIT_CONTEXT = arg('context', process.env.AA_AUDIT_CONTEXT || LEGACY_CONTEXT ||
  join(REPO, 'docs', 'standalone-aa.md'));
const REPORT = arg('report', ''); // optional: PM's own status/claim report to be attacked

function readOr(path, label) {
  if (!path || !existsSync(path)) { log(`WARN: ${label} not found at ${path}`); return `(${label}: NOT PROVIDED)`; }
  return readFileSync(path, 'utf8');
}

function gitLine(args) {
  try { return execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).trim(); }
  catch { return '(git unavailable)'; }
}

// ─── Ground truth from the live repo ─────────────────────────────────────────
const HEAD = gitLine(['rev-parse', 'HEAD']);
const COMMIT_COUNT = gitLine(['rev-list', '--count', 'HEAD']);
const STATUS = gitLine(['status', '--short']) || '(clean)';
const RECENT = gitLine(['log', '--oneline', '-8']);

const roundsCtx = ROUNDS_SUMMARY ? readOr(ROUNDS_SUMMARY, 'optional audit history') : '(no optional audit history provided)';
const auditCtx = readOr(AUDIT_CONTEXT, 'standalone AA audit context');
const reportCtx = REPORT ? readOr(REPORT, 'PM report') : '(no separate PM report; audit the live source directly)';

// ─── Adversarial auditor prompt ──────────────────────────────────────────────
const prompt = `You are a HOSTILE, independent external auditor of the "AA" (Agent Assemble)
multi-agent harness. You are running READ-ONLY inside the live repository. Read the
ACTUAL source files in this working directory — do NOT trust any claim, summary, or
prior verdict. Your only currency is reproducible evidence from the real code.

=== GROUND TRUTH (live repo, do not take on faith — verify) ===
HEAD:          ${HEAD}
commit count:  ${COMMIT_COUNT}
git status:    ${STATUS.replace(/\n/g, '\n               ')}
recent log:
${RECENT}

=== OPTIONAL PRIOR AUDIT HISTORY (verify it; do not take it on faith) ===
${roundsCtx}

=== TARGET: STANDALONE AA ===
Audit the CURRENT code against every boundary, dependency, and acceptance statement in
this caller-selected context. The repository source remains authoritative.
${auditCtx}

=== PM's own report (attack it; the PM over-claims) ===
${reportCtx}

=== YOUR TASK ===
Go through the source. For EACH concrete requirement or claim in the target context:
  1. Name the exact file(s) and function(s) that implement it.
  2. Read them. State a verdict: VERIFIED | PARTIAL | OPEN.
     - VERIFIED requires you to cite file:line proving the behavior AND a concrete passing check.
     - OPEN/PARTIAL requires a concrete reproduction: exact input -> actual wrong output,
       or the exact missing code path. No hand-waving.
  3. If OPEN/PARTIAL, give the smallest concrete change that would close it.
Then inspect the tested runtime/audit path for mandatory external orchestrator documents,
imports, or executables, and hunt for new defects (severity, file:line, reproduction).

Rules:
- Cite file:line for every factual claim. A claim without a citation is discarded.
- Prefer a runnable reproduction over prose. You may read and reason about the code but
  the sandbox is read-only, so describe the exact command/input that reproduces.
- Do not reward intent or documentation. Only code behavior counts.

=== OUTPUT (markdown) ===
# Standalone AA — Independent Audit
## Target requirements
## Runtime dependency audit
## New defects
## Scorecard
- table: item | verdict | evidence (file:line) | fix
## OVERALL
- "OPEN: <n>, PARTIAL: <n>, VERIFIED: <n>"
- "VERDICT: ACCEPT" only if every target requirement is VERIFIED; otherwise "VERDICT: REJECT"
- one-paragraph rationale.`;

const contextDisplay = AUDIT_CONTEXT.startsWith(REPO) ? relative(REPO, AUDIT_CONTEXT) : AUDIT_CONTEXT;
if (DRY) {
  log(`DRY-RUN ok: HEAD=${HEAD.slice(0, 7)} count=${COMMIT_COUNT} status="${STATUS}" context=${contextDisplay} — codex NOT dispatched`);
  process.stdout.write(`DRY_OK::context=${contextDisplay} prompt=${prompt.length}B\n`);
  process.exit(0);
}

// ─── Resolve local codex ─────────────────────────────────────────────────────
const codexDir = resolveCodexDir();
const codexBin = resolveCodexBin(codexDir);
const isBareCmd = !codexBin.includes('/') && !codexBin.includes('\\');
if (!isBareCmd && !existsSync(codexBin)) {
  log(`FATAL: codex binary not found (resolved: ${codexBin})`);
  process.exit(2);
}
const isNodeShim = existsSync(codexBin) && !codexBin.endsWith('.exe')
  && (() => { try { return /^#!.*\bnode(?:\s|$)/.test(readFileSync(codexBin, 'utf8').slice(0, 128)); } catch { return false; } })();
const invocation = isNodeShim ? { bin: process.execPath, prefix: [codexBin] } : { bin: codexBin, prefix: [] };

const model = arg('model', process.env.AA_AUDIT_MODEL || 'gpt-5.6-terra');
const effort = arg('effort', process.env.AA_AUDIT_EFFORT || 'high');

const args = ['exec', '-C', REPO, '-s', 'read-only', '--color', 'never', '--skip-git-repo-check', '-m', model];
if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
args.push('-');

const env = { ...process.env, PATH: [codexDir, process.env.PATH || ''].filter(Boolean).join(process.platform === 'win32' ? ';' : ':') };

log(`context: rounds=${roundsCtx.length}B target=${auditCtx.length}B report=${reportCtx.length}B prompt=${prompt.length}B`);
log(`codex: ${invocation.bin} ${[...invocation.prefix, ...args].join(' ')}`);

log(`dispatching audit -> codex exec -C ${REPO} -s read-only -m ${model} (effort ${effort})`);

const res = await runProc(invocation.bin, [...invocation.prefix, ...args], {
  cwd: REPO, env,
  wallMs: Number(process.env.AA_AUDIT_WALL_MS || 2_700_000), // 45 min
  idleMs: Number(process.env.AA_AUDIT_IDLE_MS || 600_000),   // 10 min quiet
  stdin: prompt,
  stdinDelayMs: 100,
});

const clean = stripAnsi(res.stdout || '');
const stderrTail = stripAnsi(res.stderr || '').split('\n').slice(-12).join('\n');

if (res.timedOut || res.idleTimedOut) {
  log(`WARN: codex ${res.idleTimedOut ? 'idle' : 'wall'}-timeout after ${res.ms}ms — saving partial output`);
}

// ─── Save the audit ──────────────────────────────────────────────────────────
const stamp = arg('stamp', '').replace(/[^A-Za-z0-9_-]/g, '');
const outDefault = join(REPO, 'docs', 'audits', `codex-audit-${HEAD.slice(0, 7)}${stamp ? '-' + stamp : ''}.md`);
const out = arg('out', outDefault);
mkdirSync(dirname(out), { recursive: true });

const header = `<!-- automated audit: codex ${model}/${effort}, read-only, HEAD ${HEAD} (${COMMIT_COUNT} commits), exit=${res.code}, ms=${res.ms} -->\n\n`;
const body = clean.trim() || `(codex produced no stdout)\n\n--- stderr tail ---\n${stderrTail}`;
writeFileSync(out, header + body + '\n');

log(`saved -> ${out} (exit ${res.code}, ${clean.length}B)`);
process.stdout.write(`AUDIT_SAVED::${out}\n`);
process.stdout.write(clean.split('\n').slice(-40).join('\n') + '\n');

process.exit(res.code === 0 && clean.length > 0 ? 0 : 1);
