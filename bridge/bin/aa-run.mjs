#!/usr/bin/env node
/**
 * Run a command without returning its full output to the caller's context.
 * Only Node.js standard-library modules are used here.
 */
import { createWriteStream, promises as fs } from 'node:fs';
import { finished } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';

const DEFAULT_TAIL = 40;
const MAX_TAIL = 60;
const LOG_DIRECTORY = path.join(tmpdir(), 'aa-run');

function usage(message) {
  if (message) process.stderr.write(`aa-run: ${message}\n`);
  process.stderr.write(
    'Usage: node aa-run.mjs [--tail N] [--log PATH] [--json] -- <cmd> [args...]\n',
  );
  process.exitCode = 2;
}

function parseInteger(value, flag) {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`${flag} must be a non-negative integer`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > MAX_TAIL) {
    throw new Error(`${flag} must be at most ${MAX_TAIL}`);
  }
  return number;
}

function defaultLogPath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(LOG_DIRECTORY, `aa-run-${stamp}-${process.pid}.log`);
}

function parseArguments(argv) {
  let tail = DEFAULT_TAIL;
  let logPath;
  let json = false;
  let index = 0;

  while (index < argv.length && argv[index] !== '--') {
    const argument = argv[index];
    if (argument === '--json') {
      json = true;
    } else if (argument === '--tail') {
      if (++index >= argv.length) throw new Error('--tail requires a value');
      tail = parseInteger(argv[index], '--tail');
    } else if (argument.startsWith('--tail=')) {
      tail = parseInteger(argument.slice('--tail='.length), '--tail');
    } else if (argument === '--log') {
      if (++index >= argv.length) throw new Error('--log requires a path');
      logPath = argv[index];
    } else if (argument.startsWith('--log=')) {
      logPath = argument.slice('--log='.length);
      if (!logPath) throw new Error('--log requires a path');
    } else {
      throw new Error(`unknown option ${argument}`);
    }
    index += 1;
  }

  if (argv[index] !== '--') throw new Error('missing -- before command');
  const command = argv.slice(index + 1);
  if (command.length === 0) throw new Error('missing command');

  return {
    tail,
    json,
    command,
    logPath: path.resolve(process.cwd(), logPath ?? defaultLogPath()),
  };
}

async function readTailLines(logPath, limit) {
  if (limit === 0) return [];

  const handle = await fs.open(logPath, 'r');
  try {
    const { size } = await handle.stat();
    if (size === 0) return [];

    const blockSize = 64 * 1024;
    let position = size;
    let newlines = 0;
    const blocks = [];

    while (position > 0 && newlines <= limit) {
      const length = Math.min(blockSize, position);
      position -= length;
      const block = Buffer.allocUnsafe(length);
      await handle.read(block, 0, length, position);
      for (let i = 0; i < block.length; i += 1) {
        if (block[i] === 0x0a) newlines += 1;
      }
      blocks.unshift(block);
    }

    const text = Buffer.concat(blocks).toString('utf8');
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    return lines.slice(-limit).map((line) => line.endsWith('\r') ? line.slice(0, -1) : line);
  } finally {
    await handle.close();
  }
}

function signalExitCode(signal) {
  return 128 + (constants.signals[signal] ?? 0);
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    usage(error.message);
    return;
  }

  await fs.mkdir(path.dirname(options.logPath), { recursive: true });
  const log = createWriteStream(options.logPath, { flags: 'w' });
  let bytes = 0;
  let newlineCount = 0;
  let sawBytes = false;
  let finalByte = 0;

  const writeChunk = (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    sawBytes ||= buffer.length > 0;
    if (buffer.length > 0) finalByte = buffer.at(-1);
    for (let i = 0; i < buffer.length; i += 1) {
      if (buffer[i] === 0x0a) newlineCount += 1;
    }
    log.write(buffer);
  };

  let child;
  let spawned = false;
  let forwardedSignal;
  const forwardSignal = (signal) => {
    forwardedSignal ??= signal;
    if (child?.pid) child.kill(signal);
  };
  const signalHandlers = ['SIGINT', 'SIGTERM', 'SIGHUP'];

  try {
    child = spawn(options.command[0], options.command.slice(1), {
      cwd: process.cwd(),
      shell: false,
      stdio: ['inherit', 'pipe', 'pipe'],
      windowsHide: true,
    });
    spawned = true;
    child.stdout.on('data', writeChunk);
    child.stderr.on('data', writeChunk);
    for (const signal of signalHandlers) process.once(signal, () => forwardSignal(signal));

    const result = await new Promise((resolve) => {
      child.once('error', (error) => resolve({ error }));
      child.once('close', (code, signal) => resolve({ code, signal }));
    });

    if (result.error) {
      const message = `aa-run: could not start ${options.command[0]}: ${result.error.message}\n`;
      writeChunk(Buffer.from(message, 'utf8'));
      result.code = 127;
    }

    child.stdout?.destroy();
    child.stderr?.destroy();
    log.end();
    await finished(log);

    const tail = await readTailLines(options.logPath, options.tail);
    const lines = newlineCount + (sawBytes && finalByte !== 0x0a ? 1 : 0);
    const exitCode = result.code ?? null;
    const report = {
      logPath: options.logPath,
      output: { bytes, lines },
      tail,
      exitCode,
    };

    if (options.json) {
      process.stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      process.stdout.write(`Log: ${report.logPath}\n`);
      process.stdout.write(`Output: ${bytes} bytes, ${lines} lines\n`);
      process.stdout.write(`Tail (${tail.length} lines):\n`);
      for (const line of tail) process.stdout.write(`${line}\n`);
      process.stdout.write(`Exit code: ${exitCode ?? `signal ${result.signal ?? forwardedSignal ?? 'unknown'}`}\n`);
    }

    if (exitCode !== null) {
      process.exitCode = exitCode;
    } else {
      process.exitCode = signalExitCode(result.signal ?? forwardedSignal);
    }
  } catch (error) {
    if (spawned) {
      const message = `aa-run: internal error: ${error.stack ?? error.message}\n`;
      log.write(Buffer.from(message, 'utf8'));
      log.end();
      await finished(log).catch(() => {});
    }
    process.stderr.write(`aa-run: ${error.message}\n`);
    process.exitCode = 1;
  } finally {
    for (const signal of signalHandlers) process.removeAllListeners(signal);
  }
}

await main();
