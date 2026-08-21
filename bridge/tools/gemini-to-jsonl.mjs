#!/usr/bin/env node

/**
 * Google Takeout My Activity (Gemini app / AI Mode) HTML -> memory-bank JSONL.
 *
 * Assumptions:
 * - Each activity is a div.outer-cell with one div.content-cell.
 * - The content is prompt + activity text + <br> + KST timestamp + <br> + response.
 * - Takeout does not provide conversation or message IDs, so deterministic IDs are derived
 *   from the ordered activity timestamp and position.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TIMESTAMP_PATTERN = /(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.\s*(오전|오후)\s*(\d{1,2}):(\d{2}):(\d{2})\s*KST/;
const TAG_PATTERN = /<\/?div\b[^>]*>/gi;

function parseArgs(argv) {
  const args = { gapMin: 30, json: false };
  const takeValue = (name, index) => {
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${name} requires a value`);
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--in') {
      args.input = takeValue('--in', index); index += 1;
    } else if (argument.startsWith('--in=')) {
      args.input = argument.slice(5);
    } else if (argument === '--out') {
      args.output = takeValue('--out', index); index += 1;
    } else if (argument.startsWith('--out=')) {
      args.output = argument.slice(6);
    } else if (argument === '--gap-min') {
      args.gapMin = Number(takeValue('--gap-min', index)); index += 1;
    } else if (argument.startsWith('--gap-min=')) {
      args.gapMin = Number(argument.slice(10));
    } else if (argument === '--json') {
      args.json = true;
    } else if (argument === '--help' || argument === '-h') {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }

  if (!args.help && (!args.input || !args.output)) throw new Error('--in and --out are required');
  if (!Number.isFinite(args.gapMin) || args.gapMin < 0) throw new Error('--gap-min must be a non-negative number');
  return args;
}

function isClassTag(tag, className) {
  const classMatch = /\bclass\s*=\s*(["'])(.*?)\1/i.exec(tag);
  return classMatch?.[2].split(/\s+/).includes(className) ?? false;
}

function findDivEnd(html, openStart) {
  TAG_PATTERN.lastIndex = openStart;
  let depth = 0;
  let match;
  while ((match = TAG_PATTERN.exec(html))) {
    if (match[0][1] === '/') depth -= 1;
    else depth += 1;
    if (depth === 0) return TAG_PATTERN.lastIndex;
  }
  return -1;
}

function divContentsByClass(html, className) {
  const results = [];
  TAG_PATTERN.lastIndex = 0;
  let match;
  while ((match = TAG_PATTERN.exec(html))) {
    if (match[0][1] === '/' || !isClassTag(match[0], className)) continue;
    const contentStart = TAG_PATTERN.lastIndex;
    const end = findDivEnd(html, match.index);
    if (end < 0) break;
    results.push(html.slice(contentStart, end - '</div>'.length));
    TAG_PATTERN.lastIndex = end;
  }
  return results;
}

function decodeEntities(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, body) => {
    const key = body.toLowerCase();
    if (key.startsWith('#x')) return String.fromCodePoint(Number.parseInt(key.slice(2), 16)) || entity;
    if (key.startsWith('#')) return String.fromCodePoint(Number.parseInt(key.slice(1), 10)) || entity;
    return named[key] ?? entity;
  });
}

function plainText(html) {
  return decodeEntities(html)
    .replace(/<\s*br\b[^>]*>/gi, '\n')
    .replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote|pre|ul|ol)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function toTimestamp(match) {
  const [, year, month, day, period, hourText, minute, second] = match;
  let hour = Number(hourText);
  if (period === '오전' && hour === 12) hour = 0;
  if (period === '오후' && hour !== 12) hour += 12;
  const pad = (value) => String(value).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${minute}:${second}+09:00`;
}

function extractRecord(outerHtml, sourceIndex) {
  const [contentHtml] = divContentsByClass(outerHtml, 'content-cell');
  if (!contentHtml) return null;
  const timestampMatch = TIMESTAMP_PATTERN.exec(contentHtml);
  if (!timestampMatch) return null;
  const timestamp = toTimestamp(timestampMatch);
  const prompt = plainText(contentHtml.slice(0, timestampMatch.index))
    .replace(/\s*(?:항목을\s*검색함|을\s*\(?를\)?\s*검색했습니다\.?)\s*$/u, '')
    .trim();
  const response = plainText(contentHtml.slice(timestampMatch.index + timestampMatch[0].length));
  if (!prompt || !response) return null;
  return { prompt, response, timestamp, sourceIndex };
}

function sessionIdFor(timestamp, duplicate) {
  const base = `gemini-${timestamp.replace(/[-:]/g, '').replace('+09:00', '+0900')}`;
  return duplicate === 0 ? base : `${base}-${duplicate + 1}`;
}

function runCli(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('Usage: node bridge/tools/gemini-to-jsonl.mjs --in <html-file> --out <directory> [--gap-min 30] [--json]');
    return;
  }

  const outerCells = divContentsByClass(readFileSync(resolve(args.input), 'utf8'), 'outer-cell');
  const records = [];
  let skipped = 0;
  outerCells.forEach((outerHtml, sourceIndex) => {
    const record = extractRecord(outerHtml, sourceIndex);
    if (record) records.push(record);
    else skipped += 1;
  });
  records.sort((left, right) => left.timestamp.localeCompare(right.timestamp) || left.sourceIndex - right.sourceIndex);

  const sessions = [];
  for (const record of records) {
    const last = sessions.at(-1);
    const recordMillis = Date.parse(record.timestamp);
    if (!last || recordMillis - Date.parse(last.records.at(-1).timestamp) > args.gapMin * 60_000) {
      sessions.push({ records: [record] });
    } else {
      last.records.push(record);
    }
  }

  const duplicateStarts = new Map();
  mkdirSync(resolve(args.output), { recursive: true });
  let linesOut = 0;
  for (const session of sessions) {
    const firstTimestamp = session.records[0].timestamp;
    const duplicate = duplicateStarts.get(firstTimestamp) ?? 0;
    duplicateStarts.set(firstTimestamp, duplicate + 1);
    const sessionId = sessionIdFor(firstTimestamp, duplicate);
    const lines = session.records.flatMap((record, recordIndex) => {
      const baseUuid = `${sessionId}-${String(recordIndex + 1).padStart(6, '0')}`;
      return [
        { type: 'user', message: { role: 'user', content: record.prompt }, timestamp: record.timestamp, sessionId, uuid: `${baseUuid}-user` },
        { type: 'assistant', message: { role: 'assistant', content: record.response }, timestamp: record.timestamp, sessionId, uuid: `${baseUuid}-assistant` },
      ];
    });
    writeFileSync(join(resolve(args.output), `${sessionId}.jsonl`), `${lines.map(JSON.stringify).join('\n')}\n`, 'utf8');
    linesOut += lines.length;
  }

  const summary = { records_in: outerCells.length, sessions: sessions.length, lines_out: linesOut, skipped };
  console.log(args.json ? JSON.stringify(summary) : `records_in=${summary.records_in} sessions=${summary.sessions} lines_out=${summary.lines_out} skipped=${summary.skipped}`);
}

const isMainModule = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
