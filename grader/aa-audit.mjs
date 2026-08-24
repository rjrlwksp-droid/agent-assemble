#!/usr/bin/env node
// grader/aa-audit.mjs — Automated adversarial audit via LOCAL codex (read-only).
//
// Purpose: replace the manual copy-paste audit relay. This submits the full
// rounds-1..6 context + the current AA Governor v1 P0 target to the local codex
// CLI, runs it READ-ONLY inside the live AA repo (so it audits actual source, not
// claims), captures the adversarial verdict, and saves it to docs/audits/.
//
// This is a PROBE, not a gate: it produces a report, it does not decide merges.
// Read-only sandbox — codex cannot mutate the repo.
//
// Usage:
//   node grader/aa-audit.mjs [--report <file>] [--out <file>] [--model <m>] [--effort <e>]
//   node grader/aa-audit.mjs --dry-run      # assemble + resolve codex, DO NOT dispatch
//   AA_AUDIT_MODEL=gpt-5.6-terra AA_AUDIT_EFFORT=high node grader/aa-audit.mjs
//
// Exit: 0 if codex produced a report (or --dry-run succeeded); non-zero on failure.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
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
const ROUNDS_SUMMARY = arg('rounds', process.env.AA_AUDIT_ROUNDS ||
  'C:/Users/허동호/Documents/카카오톡 받은 파일/AA_HARNESS_ROUNDS_1_TO_6_FULL_SUMMARY.md');
const PASEO_DOC = arg('paseo', process.env.AA_AUDIT_PASEO ||
  'C:/Users/허동호/Documents/Codex/2026-08-24/1/PASEO_AA_ORACLE_ARCHITECTURE_AND_CLAUDE_HANDOFF.md');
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

const roundsCtx = readOr(ROUNDS_SUMMARY, 'rounds 1-6 summary');
const paseoCtx = readOr(PASEO_DOC, 'PASEO Governor v1 target');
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

=== CONTEXT: Rounds 1-6 audit history (do NOT re-litigate items already CLOSED here;
    focus your effort on what is still open and on NEW defects) ===
${roundsCtx}

=== TARGET: AA Governor v1 — the ONLY scope that matters now ===
The design/handoff below (§10.4 lists 7 directly-reproduced defects A-G; §11 lists the
P0 close-out list). Audit the CURRENT code against these. For anything the design claims
was reproduced, re-reproduce it yourself against the real source.
${paseoCtx}

=== PM's own report (attack it; the PM over-claims) ===
${reportCtx}

=== YOUR TASK ===
Go through the source. For EACH of §10.4 defects A-G, and EACH §11 P0 item (P0-1..P0-10):
  1. Name the exact file(s) and function(s) that would implement it.
  2. Read them. State a verdict: CLOSED | PARTIAL | OPEN.
     - CLOSED requires you to cite file:line proving the fix AND a concrete passing check.
     - OPEN/PARTIAL requires a concrete reproduction: exact input -> actual wrong output,
       or the exact missing code path. No hand-waving.
  3. If OPEN/PARTIAL, give the smallest concrete change that would close it.
Then hunt for NEW defects the design did not list (severity, file:line, reproduction).

Rules:
- Cite file:line for every factual claim. A claim without a citation is discarded.
- Prefer a runnable reproduction over prose. You may read and reason about the code but
  the sandbox is read-only, so describe the exact command/input that reproduces.
- Do not reward intent or documentation. Only code behavior counts.

=== OUTPUT (markdown) ===
# AA Governor v1 — Independent Audit
## Per-defect (A-G)
## Per-P0 (P0-1..P0-10)
## New defects
## Scorecard
- table: item | verdict | evidence (file:line) | fix
## OVERALL
- "P0 OPEN: <n>, PARTIAL: <n>, CLOSED: <n>"
- "VERDICT: ACCEPT" only if every P0 is CLOSED; otherwise "VERDICT: REJECT"
- one-paragraph rationale.`;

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

log(`context: rounds=${roundsCtx.length}B paseo=${paseoCtx.length}B report=${reportCtx.length}B prompt=${prompt.length}B`);
log(`codex: ${invocation.bin} ${[...invocation.prefix, ...args].join(' ')}`);

if (DRY) {
  log(`DRY-RUN ok: HEAD=${HEAD.slice(0, 7)} count=${COMMIT_COUNT} status="${STATUS}" — codex NOT dispatched`);
  process.stdout.write(`DRY_OK::prompt=${prompt.length}B model=${model} effort=${effort}\n`);
  process.exit(0);
}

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
