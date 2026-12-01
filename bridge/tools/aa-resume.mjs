import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildResumeBundle } from '../../core/handoff-journal.mjs';

const CLI_BUILDERS = {
  codex: (prompt) => ({ bin: 'codex', args: [prompt] }),
  claude: (prompt) => ({ bin: 'claude', args: [prompt] }),
  agy: (prompt) => ({ bin: 'agy', args: ['-i', prompt] }),
};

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
      parsed.cwd = arg.slice('--cwd='.length);
      continue;
    }
    if (arg === '--cwd') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --cwd');
      parsed.cwd = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith('--launch=')) {
      parsed.launch = arg.slice('--launch='.length);
      continue;
    }
    if (arg === '--launch') {
      if (i + 1 >= argv.length) throw new Error('Missing value for --launch');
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
  for (const ext of ['.exe', '.cmd', '.bat']) {
    for (const dir of dirs) {
      const candidate = join(dir, `${bin}${ext}`);
      if (!existsSync(candidate)) continue;
      if (ext === '.exe') return { command: candidate, args };
      return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', candidate, ...args] };
    }
  }
  return { command: bin, args };
}

export function buildLaunchSpec(cli, prompt) {
  const builder = CLI_BUILDERS[cli];
  if (!builder) {
    throw new Error(`Unsupported --launch CLI: ${cli} (expected codex|claude|agy)`);
  }
  return builder(prompt);
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    const errPayload = { ok: false, error: error.message };
    console.error(JSON.stringify(errPayload));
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
    bundle = buildResumeBundle(opts.cwd);
  } catch (error) {
    const errPayload = { ok: false, error: error?.message || String(error) };
    if (opts.json || opts.dryRun) console.log(JSON.stringify(errPayload));
    else console.error(errPayload.error);
    process.exitCode = 1;
    return errPayload;
  }

  if (!opts.launch) {
    if (opts.json) {
      console.log(JSON.stringify(bundle, null, 2));
    } else {
      console.log(bundle.resume_prompt);
    }
    return bundle;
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

  const resolved = resolveLaunchCommand(spec.bin, spec.args);
  const child = spawnSync(resolved.command, resolved.args, {
    cwd: opts.cwd,
    stdio: 'inherit',
  });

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
