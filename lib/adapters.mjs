import { spawn, execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const HOME = process.env.USERPROFILE || process.env.HOME || homedir();

export function resolveCodexBin(worker = {}) {
  if (worker.bin && existsSync(worker.bin)) return worker.bin;
  if (process.env.AA_CODEX_BIN && existsSync(process.env.AA_CODEX_BIN)) {
    return process.env.AA_CODEX_BIN;
  }
  const candidates = [
    join(
      process.env.APPDATA || join(HOME, 'AppData', 'Roaming'),
      'npm', 'node_modules', '@openai', 'codex', 'node_modules',
      '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe',
    ),
    join(HOME, '.codex', 'plugins', '.plugin-appserver', 'codex.exe'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return process.platform === 'win32' ? 'codex.exe' : 'codex';
}

export function resolveAgyBin(worker = {}) {
  if (worker.bin && existsSync(worker.bin)) return worker.bin;
  if (process.env.AA_AGY_BIN && existsSync(process.env.AA_AGY_BIN)) {
    return process.env.AA_AGY_BIN;
  }
  const localAppData = process.env.LOCALAPPDATA || join(HOME, 'AppData', 'Local');
  const candidate = join(localAppData, 'agy', 'bin', 'agy.exe');
  if (existsSync(candidate)) return candidate;
  return process.platform === 'win32' ? 'agy.exe' : 'agy';
}

function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      return;
    } catch { /* fall through */ }
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
}

/**
 * Spawn a subprocess with shell=false, streaming output to logPath and keeping a bounded tail.
 */
export function spawnLogged(cmd, args, { cwd, stdin, timeoutSec = 600, logPath } = {}) {
  return new Promise(resolve => {
    const started = Date.now();
    const logStream = logPath ? createWriteStream(logPath, { flags: 'a' }) : null;
    let tail = '';
    let timedOut = false;
    let settled = false;

    const appendTail = chunk => {
      const text = chunk.toString('utf8');
      if (logStream && !logStream.destroyed) logStream.write(text);
      tail += text;
      if (tail.length > 16384) tail = tail.slice(-16384);
    };

    const child = spawn(cmd, args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const elapsedSec = Math.round((Date.now() - started) / 100) / 10;
      const done = () => resolve({ code: code ?? 1, timedOut, elapsedSec, tail });
      if (logStream) {
        logStream.end(done);
      } else {
        done();
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, Math.max(1, timeoutSec) * 1000);
    timer.unref?.();

    child.stdout.on('data', appendTail);
    child.stderr.on('data', appendTail);
    child.stdin.on('error', () => { /* ignore EPIPE if child exits early */ });

    child.on('error', err => {
      appendTail(`\n[spawn error] ${err.message}\n`);
      finish(1);
    });
    child.on('close', code => finish(code));

    if (stdin != null) {
      try {
        child.stdin.write(stdin, 'utf8');
      } catch { /* handled via stdin error/close */ }
    }
    try { child.stdin.end(); } catch { /* ignore */ }
  });
}

/**
 * Execute a configured worker (codex or agy local/wsl) and return execution summary.
 */
export async function runWorker(_workerName, workerCfg, opts) {
  const {
    workDir,
    prompt,
    readonly = false,
    model,
    effort,
    timeoutSec = 600,
    logPath,
    lastMsgPath,
  } = opts;

  const effModel = model ?? workerCfg.model ?? null;
  const effEffort = effort ?? workerCfg.effort ?? null;

  if (workerCfg.type === 'codex') {
    const bin = resolveCodexBin(workerCfg);
    const args = [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '--color', 'never',
      '-C', workDir,
      '-s', readonly ? 'read-only' : 'workspace-write',
      '-c', 'approval_policy="never"',
      '-o', lastMsgPath,
    ];
    if (effModel) args.push('-m', effModel);
    if (effEffort) args.push('-c', `model_reasoning_effort="${effEffort}"`);
    args.push('-');

    const res = await spawnLogged(bin, args, { cwd: workDir, stdin: prompt, timeoutSec, logPath });
    let summaryText = '';
    if (lastMsgPath && existsSync(lastMsgPath)) {
      summaryText = readFileSync(lastMsgPath, 'utf8').trim();
    }
    if (!summaryText) summaryText = res.tail.trim();
    return { ...res, summaryText };
  }

  if (workerCfg.type === 'agy') {
    const agyArgs = [
      '-p', prompt,
      '--output-format', 'text',
      '--print-timeout', `${timeoutSec}s`,
      '--disable-slash-commands',
    ];
    if (readonly) {
      agyArgs.push('--mode', 'plan');
    } else {
      agyArgs.push('--dangerously-skip-permissions');
    }
    if (effModel) agyArgs.push('--model', effModel);
    if (effEffort) agyArgs.push('--effort', effEffort);

    if (workerCfg.transport === 'wsl') {
      const distro = workerCfg.wslDistro || 'Ubuntu-24.04';
      let wslBin = workerCfg.wslBin || '~/.local/bin/agy';
      if (wslBin.startsWith('~/')) {
        const wslHome = execFileSync('wsl.exe', ['-d', distro, '--', 'printenv', 'HOME'], {
          encoding: 'utf8',
          windowsHide: true,
        }).trim();
        wslBin = `${wslHome}/${wslBin.slice(2)}`;
      }
      const wslArgs = ['-d', distro, '--cd', workDir, '--', wslBin, ...agyArgs];
      const res = await spawnLogged('wsl.exe', wslArgs, { cwd: workDir, timeoutSec, logPath });
      return { ...res, summaryText: res.tail.trim() };
    }

    const bin = resolveAgyBin(workerCfg);
    const res = await spawnLogged(bin, agyArgs, { cwd: workDir, timeoutSec, logPath });
    return { ...res, summaryText: res.tail.trim() };
  }

  throw new Error(`Unsupported worker type: ${workerCfg.type}`);
}

/**
 * Run a deterministic verification command in workDir.
 */
export async function runVerify(verifyCmd, workDir, timeoutSec = 180) {
  const cmd = process.platform === 'win32' ? 'powershell.exe' : 'sh';
  const args = process.platform === 'win32'
    ? ['-NoProfile', '-NonInteractive', '-Command', verifyCmd]
    : ['-c', verifyCmd];
  const res = await spawnLogged(cmd, args, { cwd: workDir, timeoutSec });
  return { ok: res.code === 0 && !res.timedOut, code: res.code, tail: res.tail };
}
