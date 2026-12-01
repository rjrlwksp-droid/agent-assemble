import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildResumeBundle } from '../../core/handoff-journal.mjs';

const CLI_BUILDERS = new Map([
  ['codex', (prompt) => ({ bin: 'codex', args: [prompt] })],
  ['claude', (prompt) => ({ bin: 'claude', args: [prompt] })],
  ['agy', (prompt) => ({ bin: 'agy', args: ['-i', prompt] })],
]);

export function parseArgs(argv) {
  const parsed = {
    cwd: process.cwd(),
    json: false,
    launch: null,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      parsed.json = true;
      continue;
    }
    if (arg === '--dry-run') {
      parsed.dryRun = true;
      continue;
    }
    if (arg.startsWith('--cwd=')) {
      const value = arg.slice('--cwd='.length);
      if (!value) throw new Error('Missing value for --cwd');
      parsed.cwd = value;
      continue;
    }
    if (arg === '--cwd') {
      if (i + 1 >= argv.length || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Missing value for --cwd');
      parsed.cwd = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith('--launch=')) {
      const value = arg.slice('--launch='.length);
      if (!value) throw new Error('Missing value for --launch');
      parsed.launch = value;
      continue;
    }
    if (arg === '--launch') {
      if (i + 1 >= argv.length || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Missing value for --launch');
      parsed.launch = argv[i + 1];
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  parsed.cwd = resolve(parsed.cwd || process.cwd());
  return parsed;
}

export function resolveLaunchCommand(bin, args, platform = process.platform, envPath = process.env.PATH || '') {
  if (platform !== 'win32') return { command: bin, args };
  const dirs = envPath.split(delimiter).filter(Boolean);
  let sawBatch = null;
  for (const dir of dirs) {
    const absDir = isAbsolute(dir) ? dir : resolve(process.cwd(), dir);
    const exe = resolve(absDir, `${bin}.exe`);
    if (existsSync(exe) && statSync(exe).isFile()) return { command: exe, args };
    for (const ext of ['.cmd', '.bat']) {
      const candidate = resolve(absDir, `${bin}${ext}`);
      if (existsSync(candidate) && statSync(candidate).isFile() && !sawBatch) sawBatch = candidate;
    }
  }
  if (sawBatch) {
    throw new Error(`Refusing unsafe cmd.exe invocation for batch launcher: ${sawBatch}. Install ${bin}.exe on PATH.`);
  }
  throw new Error(`Executable '${bin}.exe' not found on PATH.`);
}

export function buildLaunchSpec(cli, prompt) {
  if (!CLI_BUILDERS.has(cli)) {
    throw new Error(`Unsupported --launch CLI: ${cli} (expected codex|claude|agy)`);
  }
  return CLI_BUILDERS.get(cli)(prompt);
}

export function main(argv = process.argv.slice(2), { buildBundle = buildResumeBundle } = {}) {
  const wantsJson = argv.includes('--json') || argv.includes('--dry-run');
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    const errPayload = { ok: false, error: error.message };
    if (wantsJson) console.log(JSON.stringify(errPayload));
    else console.error(errPayload.error);
    process.exitCode = 1;
    return errPayload;
  }

  if (!existsSync(opts.cwd)) {
    const errPayload = { ok: false, error: `Working directory not found: ${opts.cwd}` };
    if (opts.json || opts.dryRun) console.log(JSON.stringify(errPayload));
    else console.error(errPayload.error);
    process.exitCode = 1;
    return errPayload;
  }

  let bundle;
  try {
    bundle = buildBundle(opts.cwd);
  } catch (error) {
    const errPayload = { ok: false, error: error?.message || String(error) };
    if (opts.json || opts.dryRun) console.log(JSON.stringify(errPayload));
    else console.error(errPayload.error);
    process.exitCode = 1;
    return errPayload;
  }

  if (!opts.launch) {
    try {
      if (opts.json || opts.dryRun) {
        console.log(JSON.stringify(bundle, null, 2));
      } else {
        console.log(bundle.resume_prompt);
      }
      return bundle;
    } catch (error) {
      const errPayload = { ok: false, error: error?.message || String(error) };
      if (opts.json || opts.dryRun) console.log(JSON.stringify(errPayload));
      else console.error(errPayload.error);
      process.exitCode = 1;
      return errPayload;
    }
  }

  let spec;
  try {
    spec = buildLaunchSpec(opts.launch, bundle.resume_prompt);
  } catch (error) {
    const errPayload = { ok: false, error: error.message };
    if (opts.json || opts.dryRun) console.log(JSON.stringify(errPayload));
    else console.error(errPayload.error);
    process.exitCode = 1;
    return errPayload;
  }

  if (opts.dryRun) {
    const dryPayload = {
      ok: true,
      cli: opts.launch,
      bin: spec.bin,
      args: spec.args,
      cwd: opts.cwd,
      handoff_path: bundle.handoff_path,
    };
    console.log(JSON.stringify(dryPayload, null, 2));
    return dryPayload;
  }

  let resolved;
  let child;
  try {
    resolved = resolveLaunchCommand(spec.bin, spec.args);
    child = spawnSync(resolved.command, resolved.args, {
      cwd: opts.cwd,
      stdio: 'inherit',
    });
  } catch (error) {
    const errPayload = { ok: false, cli: opts.launch, bin: spec.bin, error: error.message };
    if (opts.json) console.log(JSON.stringify(errPayload));
    else console.error(errPayload.error);
    process.exitCode = 1;
    return errPayload;
  }

  if (child.error) {
    const errPayload = { ok: false, cli: opts.launch, bin: spec.bin, error: child.error.message };
    if (opts.json) console.log(JSON.stringify(errPayload));
    else console.error(child.error.message);
    process.exitCode = 1;
    return errPayload;
  }

  const exitCode = child.status !== null ? child.status : (child.signal ? 1 : 0);
  process.exitCode = exitCode;
  return {
    ok: exitCode === 0,
    cli: opts.launch,
    bin: spec.bin,
    args: spec.args,
    cwd: opts.cwd,
    handoff_path: bundle.handoff_path,
    status: exitCode,
    ...(child.signal ? { signal: child.signal } : {}),
  };
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isDirectRun) main();
