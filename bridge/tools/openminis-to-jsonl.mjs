#!/usr/bin/env node

/**
 * Open Minis session records -> memory-bank JSONL.
 *
 * Assumptions:
 * - created_at is "YYYY-MM-DD HH:MM" with no seconds or timezone.
 * - +09:00 (KST) is the default timezone; callers may override it with opts.tz.
 * - message_id is stable within a session and is emitted as uuid and used for deduplication.
 * - JSONL output contains only parser records; these comments are the artifact assumptions header.
 */

import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_TZ = '+09:00';
const VALID_ROLES = new Set(['user', 'assistant']);
const CREATED_AT_PATTERN = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})$/;
const TIMEZONE_PATTERN = /^(?:Z|[+-]\d{2}:\d{2})$/;

function normalizeOptions(opts = {}) {
  const tz = opts?.tz ?? DEFAULT_TZ;
  if (typeof tz !== 'string' || !TIMEZONE_PATTERN.test(tz)) {
    throw new TypeError(`Invalid timezone: ${String(tz)}`);
  }
  return { tz };
}

function toIsoTimestamp(createdAt, tz) {
  if (typeof createdAt !== 'string') {
    throw new TypeError('created_at must be a string');
  }

  const match = CREATED_AT_PATTERN.exec(createdAt);
  if (!match) {
    throw new TypeError(`Invalid created_at: ${createdAt}`);
  }

  const [, date, hours, minutes] = match;
  return `${date}T${hours}:${minutes}:00${tz}`;
}

function convertWithStats(inputObj, opts = {}) {
  const { tz } = normalizeOptions(opts);
  const stats = { skipped_role: 0, empty_text: 0 };

  if (inputObj?.ok === false || !Array.isArray(inputObj?.data?.messages)) {
    return { lines: [], ...stats };
  }

  const sessionId = inputObj.data.session_id;
  const lines = [];

  for (const message of inputObj.data.messages) {
    if (!VALID_ROLES.has(message?.role)) {
      stats.skipped_role += 1;
      continue;
    }

    if (typeof message.text !== 'string' || message.text.length === 0) {
      stats.empty_text += 1;
      continue;
    }

    lines.push({
      type: message.role,
      message: {
        role: message.role,
        content: message.text,
      },
      timestamp: toIsoTimestamp(message.created_at, tz),
      sessionId,
      uuid: message.message_id,
    });
  }

  return { lines, ...stats };
}

/**
 * Convert one Open Minis response object into memory-bank line objects.
 * The input object is not mutated.
 */
export function convert(inputObj, opts = {}) {
  return convertWithStats(inputObj, opts).lines;
}

function parseArgs(argv) {
  const args = { tz: DEFAULT_TZ, json: false };

  const takeValue = (name, index) => {
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`${name} requires a value`);
    }
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--in') {
      args.input = takeValue('--in', index);
      index += 1;
    } else if (argument.startsWith('--in=')) {
      args.input = argument.slice('--in='.length);
    } else if (argument === '--out') {
      args.output = takeValue('--out', index);
      index += 1;
    } else if (argument.startsWith('--out=')) {
      args.output = argument.slice('--out='.length);
    } else if (argument === '--tz') {
      args.tz = takeValue('--tz', index);
      index += 1;
    } else if (argument.startsWith('--tz=')) {
      args.tz = argument.slice('--tz='.length);
    } else if (argument === '--json') {
      args.json = true;
    } else if (argument === '--help' || argument === '-h') {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }

  if (!args.help && (!args.input || !args.output)) {
    throw new Error('--in and --out are required');
  }

  return args;
}

function inputFiles(inputPath) {
  const inputStat = statSync(inputPath);
  if (!inputStat.isDirectory()) {
    return [inputPath];
  }

  return readdirSync(inputPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === '.json')
    .map((entry) => join(inputPath, entry.name))
    .sort();
}

function skipFile(filePath, reason) {
  console.error(`[skip] ${filePath}: ${reason}`);
}

function compareLines(left, right) {
  if (left.timestamp < right.timestamp) return -1;
  if (left.timestamp > right.timestamp) return 1;

  const leftUuid = String(left.uuid);
  const rightUuid = String(right.uuid);
  if (leftUuid < rightUuid) return -1;
  if (leftUuid > rightUuid) return 1;
  return 0;
}

function runCli(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('Usage: node bridge/tools/openminis-to-jsonl.mjs --in <file-or-directory> --out <directory> [--tz +09:00] [--json]');
    return;
  }

  const files = inputFiles(resolve(args.input));
  const sessions = new Map();
  const summary = {
    files_in: files.length,
    sessions: 0,
    lines_out: 0,
    skipped_role: 0,
    empty_text: 0,
    deduped: 0,
  };

  for (const filePath of files) {
    let inputObj;
    try {
      inputObj = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (error) {
      skipFile(filePath, `invalid JSON (${error.message})`);
      continue;
    }

    if (inputObj?.ok === false) {
      skipFile(filePath, 'ok=false');
      continue;
    }

    if (!Array.isArray(inputObj?.data?.messages)) {
      skipFile(filePath, 'data.messages is missing or not an array');
      continue;
    }

    const sessionId = inputObj.data.session_id;
    if (sessionId === undefined || sessionId === null || sessionId === '') {
      skipFile(filePath, 'data.session_id is missing');
      continue;
    }

    const converted = convertWithStats(inputObj, { tz: args.tz });
    summary.skipped_role += converted.skipped_role;
    summary.empty_text += converted.empty_text;

    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, new Map());
    }

    const sessionLines = sessions.get(sessionId);
    for (const line of converted.lines) {
      if (sessionLines.has(line.uuid)) {
        summary.deduped += 1;
        continue;
      }
      sessionLines.set(line.uuid, line);
    }
  }

  mkdirSync(resolve(args.output), { recursive: true });

  for (const [sessionId, lineMap] of sessions) {
    const lines = [...lineMap.values()].sort(compareLines);
    const outputPath = join(resolve(args.output), `${sessionId}.jsonl`);
    const output = lines.map((line) => JSON.stringify(line)).join('\n');
    writeFileSync(outputPath, output.length > 0 ? `${output}\n` : '', 'utf8');
    summary.lines_out += lines.length;
  }

  summary.sessions = sessions.size;
  console.log(args.json ? JSON.stringify(summary) : `files_in=${summary.files_in} sessions=${summary.sessions} lines_out=${summary.lines_out} skipped_role=${summary.skipped_role} empty_text=${summary.empty_text} deduped=${summary.deduped}`);
}

const isMainModule = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
