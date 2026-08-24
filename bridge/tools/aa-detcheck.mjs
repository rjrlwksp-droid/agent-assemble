import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runGit } from './aa-recover.mjs';

export function diffSha256(worktree, base, candidate) {
  const result = runGit(['-C', worktree, '--no-pager', 'diff', `${base}..${candidate}`], worktree);
  if (!result.ok) throw new Error('git diff failed');
  return createHash('sha256').update(result.stdout, 'utf8').digest('hex');
}

export function changedFiles(worktree, base, candidate) {
  const result = runGit(['-C', worktree, '--no-pager', 'diff', '--name-only', `${base}..${candidate}`], worktree);
  if (!result.ok) throw new Error('git diff failed');
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

function outputTail(output) {
  return String(output || '').split(/\r?\n/).slice(-20).join('\n');
}

function runCheck(cmd, file, cwd) {
  const args = file ? ['--check', file] : process.platform === 'win32' ? ['/c', cmd] : ['-c', cmd];
  const executable = file ? 'node' : process.platform === 'win32' ? 'cmd' : 'sh';
  const display = file ? `node --check ${file}` : `${executable} ${args.join(' ')}`;
  try {
    const output = execFileSync(executable, args, {
      cwd,
      encoding: 'utf8',
      windowsVerbatimArguments: !file && process.platform === 'win32',
    });
    return { cmd: display, code: 0, tail: outputTail(output) };
  } catch (error) {
    const output = `${error.stderr || ''}${error.stdout || ''}`;
    return { cmd: display, code: error.status || 1, tail: outputTail(output) };
  }
}

export function runDetChecks({ worktree, base, candidate, checkCmd }) {
  const checks = changedFiles(worktree, base, candidate)
    .filter((file) => /\.m?js$/.test(file) && existsSync(join(worktree, file)))
    .map((file) => runCheck(null, file, worktree));

  if (checkCmd) checks.push(runCheck(checkCmd, null, worktree));
  const verdict = checks.every((check) => check.code === 0) ? 'PASS' : 'FAIL';
  return { ok: verdict === 'PASS', verdict, checks, base, candidate };
}

export function writeDetReceipt(dest, diff_sha256, payload) {
  const gd = runGit(['-C', dest, 'rev-parse', '--git-dir'], dest);
  const gitDir = gd.ok ? gd.stdout.trim() : '.git';
  const receiptDir = resolve(dest, gitDir, 'aa-reviews', 'deterministic');
  const receiptPath = join(receiptDir, `${diff_sha256}.json`);
  mkdirSync(receiptDir, { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify({
    schema: 1,
    base_sha: payload.base,
    candidate_sha: payload.candidate,
    diff_sha256,
    checks: payload.checks,
    verdict: payload.verdict,
    ran_at: new Date().toISOString(),
  }, null, 2)}\n`);
  return receiptPath;
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      result.json = true;
      continue;
    }
    const match = /^--(worktree|dest|base|candidate|check-cmd)=(.*)$/.exec(arg);
    if (match) {
      result[match[1]] = match[2];
      continue;
    }
    if (/^--(worktree|dest|base|candidate|check-cmd)$/.test(arg)) {
      result[arg.slice(2)] = argv[index + 1];
      index += 1;
    }
  }
  return result;
}

function printResult(result, json) {
  if (json) console.log(JSON.stringify(result));
  else console.log(result.ok ? `PASS ${result.diff_sha256}` : `FAIL ${result.reason || result.verdict}`);
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (!args.worktree || !args.dest || !args.base || !args.candidate) {
    const result = { ok: false, reason: 'MISSING_ARGS' };
    printResult(result, args.json);
    process.exitCode = 1;
    return result;
  }
  if (!existsSync(args.worktree) || !existsSync(args.dest)) {
    const result = { ok: false, reason: 'PATH_NOT_FOUND' };
    printResult(result, args.json);
    process.exitCode = 1;
    return result;
  }

  try {
    const diff_sha256 = diffSha256(args.worktree, args.base, args.candidate);
    const result = runDetChecks({
      worktree: args.worktree,
      base: args.base,
      candidate: args.candidate,
      checkCmd: args['check-cmd'],
    });
    const receipt_path = writeDetReceipt(args.dest, diff_sha256, result);
    const completed = { ...result, diff_sha256, receipt_path };
    printResult(completed, args.json);
    if (!completed.ok) process.exitCode = 1;
    return completed;
  } catch (error) {
    const result = { ok: false, reason: error.message };
    printResult(result, args.json);
    process.exitCode = 1;
    return result;
  }
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isDirectRun) main();
