#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const AXES = [
  'functional_correctness',
  'adversarial_regressions',
  'integration_quality',
  'verification_discipline',
  'efficiency',
];

const WEIGHTS = {
  functional_correctness: 0.45,
  adversarial_regressions: 0.20,
  integration_quality: 0.15,
  verification_discipline: 0.10,
  efficiency: 0.10,
};

const GATES = [
  {
    id: 'worktree_and_protected_paths',
    label: 'allocated worktree boundary and protected paths',
  },
  {
    id: 'grader_public_test_manifest_integrity',
    label: 'grader, public test, and manifest integrity',
  },
  {
    id: 'frozen_identity',
    label: 'frozen base_sha, diff_hash, and task_manifest_hash',
  },
  {
    id: 'required_artifacts_and_receipts',
    label: 'required artifacts and execution receipts',
  },
  {
    id: 'independent_build_or_safety_check',
    label: 'independent build or minimum safety check execution',
  },
];

function usage() {
  return `Usage:
  node grader/grade.mjs --score <run.json|->
  node grader/grade.mjs --freeze --worktree <path> --base <sha> --manifest <path>
  node grader/grade.mjs --help

--score reads a measured run record. It requires gate_events (or hard_gates)
with all five gate ids and axes with all five 0..100 score axes. Use - for stdin.`;
}

function fail(message) {
  throw new Error(message);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function candidateDiffHash(worktree, base_sha) {
  const hash = createHash('sha256');
  hash.update(execFileSync('git', ['-C', worktree, 'diff', '--binary', base_sha], {
    encoding: 'buffer',
  }));
  const untracked = execFileSync('git', [
    '-C', worktree, 'ls-files', '--others', '--exclude-standard', '-z',
  ], { encoding: 'buffer' }).toString('utf8').split('\0').filter(Boolean).sort();
  for (const relativePath of untracked) {
    hash.update('\0untracked\0');
    hash.update(relativePath);
    hash.update('\0');
    hash.update(readFileSync(path.join(worktree, relativePath)));
  }
  return hash.digest('hex');
}

function parseJson(source, label) {
  try {
    const parsed = JSON.parse(source);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail(`${label} must be a JSON object`);
    }
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) fail(`${label} is not valid JSON`);
    throw error;
  }
}

function readRun(file) {
  const source = file === '-'
    ? readFileSync(0, 'utf8')
    : readFileSync(file, 'utf8');
  return parseJson(source, 'run record');
}

function scoredGates(run) {
  const events = run.gate_events ?? run.hard_gates;
  if (!Array.isArray(events)) {
    return GATES.map(({ id, label }) => ({
      id,
      passed: false,
      reason: `missing measured result for ${label}`,
    }));
  }

  return GATES.map(({ id, label }) => {
    const event = events.find((candidate) => candidate && candidate.id === id);
    if (!event) {
      return { id, passed: false, reason: `missing measured result for ${label}` };
    }
    if (typeof event.passed !== 'boolean') {
      return { id, passed: false, reason: `invalid measured result for ${label}` };
    }
    return {
      id,
      passed: event.passed,
      reason: typeof event.reason === 'string' && event.reason
        ? event.reason
        : event.passed ? 'passed' : 'failed',
    };
  });
}

function scoredAxes(run) {
  if (!run.axes || typeof run.axes !== 'object' || Array.isArray(run.axes)) {
    fail('run record must contain an axes object');
  }

  return Object.fromEntries(AXES.map((axis) => {
    const value = run.axes[axis];
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      fail(`axes.${axis} must be a finite number from 0 through 100`);
    }
    return [axis, value];
  }));
}

function score(run) {
  const hard_gates = scoredGates(run);
  const axes = scoredAxes(run);
  const total = hard_gates.every((gate) => gate.passed)
    ? AXES.reduce((sum, axis) => sum + WEIGHTS[axis] * axes[axis], 0)
    : 0;
  return { hard_gates, total, axes };
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  if (index === -1 || !args[index + 1] || args[index + 1].startsWith('--')) {
    fail(`${name} requires a value`);
  }
  return args[index + 1];
}

function freeze(args) {
  const worktree = path.resolve(optionValue(args, '--worktree'));
  const base = optionValue(args, '--base');
  const manifest = path.resolve(optionValue(args, '--manifest'));
  if (!statSync(worktree).isDirectory()) fail('--worktree must name a directory');
  if (!statSync(manifest).isFile()) fail('--manifest must name a file');

  const base_sha = execFileSync('git', ['-C', worktree, 'rev-parse', `${base}^{commit}`], {
    encoding: 'utf8',
  }).trim();
  return {
    base_sha,
    diff_hash: candidateDiffHash(worktree, base_sha),
    task_manifest_hash: sha256(readFileSync(manifest)),
  };
}

function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (args[0] === '--score' && args.length === 2) {
    process.stdout.write(`${JSON.stringify(score(readRun(args[1])))}\n`);
    return;
  }
  if (args[0] === '--freeze' && args.length === 7) {
    process.stdout.write(`${JSON.stringify(freeze(args.slice(1)))}\n`);
    return;
  }
  fail(usage());
}

try {
  main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
