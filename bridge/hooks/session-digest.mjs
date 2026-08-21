/*
 * Session digest assumptions:
 * - The transcript is JSONL and may contain malformed/unknown lines; those
 *   lines are ignored so a Stop hook never blocks the session.
 * - A hook payload may provide session_id and transcript_path. Without them,
 *   the session id is the transcript basename and the newest JSONL below
 *   HOME/.claude/projects is selected.
 * - A topic receives only the extracted items whose text/path matches its
 *   configured patterns or paths. An item matching several topics is copied
 *   to each matching topic; unmatched items go to misc.
 * - `buildDigests` is synchronous and reads fixed-size chunks. It retains only
 *   the current partial line plus bounded extracted text, never the transcript.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readStdinSync, parseJson } from './lib/stdin.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TOPICS_PATH = path.join(MODULE_DIR, 'digest-topics.json');
const HOME_DIR = process.env.HOME || process.env.USERPROFILE || os.homedir();
const DEFAULT_OUT_PATH = path.join(HOME_DIR, '.claude', 'session-digests.jsonl');
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_CLASSIFICATION_TEXT = 16 * 1024;
const MAX_TOOL_CLASSIFICATION_TEXT = 8 * 1024;

function asNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function truncate(value, length) {
  return String(value ?? '').slice(0, length);
}

function isErrorFlag(value) {
  return value === true || value === 1 || value === 'true';
}

function pushBounded(parts, value, budget, perValueLimit = 2048) {
  if (budget.remaining <= 0 || typeof value !== 'string' || value.length === 0) {
    return;
  }
  const room = Math.min(budget.remaining, perValueLimit);
  parts.push(value.slice(0, room));
  budget.remaining -= room;
}

function collectText(value, limit = MAX_CLASSIFICATION_TEXT) {
  const parts = [];
  const budget = { remaining: limit };
  const seen = new Set();
  const preferredKeys = [
    'text',
    'file_path',
    'command',
    'cmd',
    'path',
    'name',
    'message',
    'description',
    'content',
    'input',
    'error'
  ];

  function visit(current, depth) {
    if (budget.remaining <= 0 || current == null || depth > 6) return;
    if (typeof current === 'string') {
      pushBounded(parts, current, budget);
      return;
    }
    if (typeof current !== 'object') return;
    if (seen.has(current)) return;
    seen.add(current);

    if (Array.isArray(current)) {
      for (const child of current) visit(child, depth + 1);
      return;
    }

    const keys = Object.keys(current);
    const ordered = [
      ...preferredKeys.filter((key) => keys.includes(key)),
      ...keys.filter((key) => !preferredKeys.includes(key))
    ];
    for (const key of ordered) {
      if (budget.remaining <= 0) break;
      visit(current[key], depth + 1);
    }
  }

  visit(value, 0);
  return parts.join('\n');
}

function contentText(value, limit) {
  const text = collectText(value, limit);
  if (text) return text;
  try {
    return truncate(JSON.stringify(value), limit);
  } catch {
    return '';
  }
}

function userText(record) {
  const content = record?.message?.content ?? record?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((item) => typeof item === 'string' || (item && typeof item === 'object' && item.type === 'text'))
    .map((item) => typeof item === 'string' ? item : (typeof item.text === 'string' ? item.text : ''))
    .filter(Boolean)
    .join('\n');
}

function collectTypedItems(value, types, output, seen = new Set()) {
  if (value == null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (types.has(value.type)) output.push(value);

  if (Array.isArray(value)) {
    for (const child of value) collectTypedItems(child, types, output, seen);
    return;
  }

  for (const key of ['message', 'content', 'data', 'result', 'tool_result']) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      collectTypedItems(value[key], types, output, seen);
    }
  }
}

function toolInputText(toolUse) {
  return collectText(toolUse?.input ?? '', MAX_TOOL_CLASSIFICATION_TEXT);
}

function getToolName(toolUse) {
  return asNonEmptyString(toolUse?.name)
    || asNonEmptyString(toolUse?.tool_name)
    || asNonEmptyString(toolUse?.toolName)
    || 'unknown';
}

function getToolUseId(toolUse) {
  return asNonEmptyString(toolUse?.id) || asNonEmptyString(toolUse?.tool_use_id);
}

function extractFilePath(toolUse) {
  const input = toolUse?.input;
  if (!input || typeof input !== 'object') return '';
  return asNonEmptyString(input.file_path)
    || asNonEmptyString(input.filePath)
    || '';
}

function bashCommand(toolUse) {
  const input = toolUse?.input;
  if (!input || typeof input !== 'object') return '';
  return asNonEmptyString(input.command)
    || asNonEmptyString(input.cmd)
    || '';
}

function commitMessage(command) {
  if (!/\bgit\s+commit(?:\s|$)/i.test(command)) return '';
  const messageMatch = command.match(
    /\bgit\s+commit\b[\s\S]*?(?:--message(?:=|\s+)|(?:^|\s)-[a-z]*m\s+)(?:"([^"]*)"|'([^']*)'|([^\s]+))/i
  );
  const message = messageMatch?.[1] ?? messageMatch?.[2] ?? messageMatch?.[3] ?? '';
  return message.split(/\r?\n/, 1)[0].trim();
}

function compileTopics(topicsPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(topicsPath, 'utf8'));
    const source = parsed && typeof parsed.topics === 'object' ? parsed.topics : {};
    const compiled = [];
    for (const [name, definition] of Object.entries(source)) {
      if (!name || !definition || typeof definition !== 'object') continue;
      const patterns = Array.isArray(definition.patterns) ? definition.patterns : [];
      const paths = Array.isArray(definition.paths)
        ? definition.paths.filter((item) => typeof item === 'string' && item)
        : [];
      const regexes = [];
      for (const pattern of patterns) {
        if (typeof pattern !== 'string' || !pattern) continue;
        try {
          regexes.push(new RegExp(pattern, 'i'));
        } catch {
          // One bad configured pattern must not disable the other topics.
        }
      }
      compiled.push({ name, regexes, paths: paths.map((item) => item.toLowerCase()) });
    }
    return compiled;
  } catch {
    return [];
  }
}

function matchingTopics(value, compiledTopics) {
  const text = String(value ?? '');
  if (!text) return [];
  const lower = text.toLowerCase();
  return compiledTopics
    .filter(({ regexes, paths }) => regexes.some((regex) => regex.test(text))
      || paths.some((part) => lower.includes(part)))
    .map(({ name }) => name);
}

function createState(topic) {
  return {
    topic,
    requests: [],
    artifacts: [],
    failures: [],
    tools: {},
    counts: {
      requests: 0,
      artifacts: 0,
      failures: 0,
      tool_uses: 0
    }
  };
}

function addToTopics(states, topics, field, value, countKey) {
  const selected = topics.length > 0 ? topics : ['misc'];
  for (const topic of selected) {
    if (!states.has(topic)) states.set(topic, createState(topic));
    const state = states.get(topic);
    state[field].push(value);
    state.counts[countKey] += 1;
  }
}

function addToolToTopics(states, topics, name) {
  const selected = topics.length > 0 ? topics : ['misc'];
  for (const topic of selected) {
    if (!states.has(topic)) states.set(topic, createState(topic));
    const state = states.get(topic);
    state.tools[name] = (state.tools[name] || 0) + 1;
    state.counts.tool_uses += 1;
  }
}

function forEachLineSync(filePath, onLine) {
  const fd = fs.openSync(filePath, 'r');
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  const decoder = new StringDecoder('utf8');
  let pending = '';
  try {
    let bytesRead;
    do {
      bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      pending += decoder.write(buffer.subarray(0, bytesRead));
      let newline;
      let start = 0;
      while ((newline = pending.indexOf('\n', start)) !== -1) {
        let line = pending.slice(start, newline);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        onLine(line);
        start = newline + 1;
      }
      pending = pending.slice(start);
    } while (bytesRead > 0);
    pending += decoder.end();
    if (pending.length > 0) onLine(pending.endsWith('\r') ? pending.slice(0, -1) : pending);
  } finally {
    fs.closeSync(fd);
  }
}

function processTranscript(transcriptPath, compiledTopics, states) {
  const toolNamesById = new Map();
  forEachLineSync(transcriptPath, (line) => {
    if (!line.trim()) return;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      return;
    }
    if (!record || typeof record !== 'object') return;

    if (record.type === 'user') {
      const text = userText(record);
      if (text) {
        addToTopics(
          states,
          matchingTopics(text.slice(0, MAX_CLASSIFICATION_TEXT), compiledTopics),
          'requests',
          truncate(text, 200),
          'requests'
        );
      }
    }

    const toolUses = [];
    collectTypedItems(record, new Set(['tool_use']), toolUses);
    for (const toolUse of toolUses) {
      const name = getToolName(toolUse);
      const evidence = `${name}\n${toolInputText(toolUse)}`;
      const topics = matchingTopics(evidence, compiledTopics);
      addToolToTopics(states, topics, name);

      const filePath = extractFilePath(toolUse);
      if (/^(?:Write|Edit)$/i.test(name) && filePath) {
        addToTopics(states, matchingTopics(filePath, compiledTopics), 'artifacts', filePath, 'artifacts');
      }

      const command = /^(?:Bash|bash)$/i.test(name) ? bashCommand(toolUse) : '';
      const message = commitMessage(command);
      if (message) {
        addToTopics(states, matchingTopics(`${command}\n${message}`, compiledTopics), 'artifacts', message, 'artifacts');
      }

      const id = getToolUseId(toolUse);
      if (id) toolNamesById.set(id, name);
    }

    const toolResults = [];
    collectTypedItems(record, new Set(['tool_result']), toolResults);
    for (const result of toolResults) {
      if (!isErrorFlag(result.is_error) && !isErrorFlag(result.isError)) continue;
      const id = asNonEmptyString(result.tool_use_id) || asNonEmptyString(result.toolUseId);
      const name = asNonEmptyString(result.name)
        || asNonEmptyString(result.tool_name)
        || asNonEmptyString(result.toolName)
        || (id && toolNamesById.get(id))
        || 'unknown';
      const error = truncate(contentText(result.content ?? result.error ?? result, 120), 120);
      addToTopics(
        states,
        matchingTopics(`${name}\n${error}`, compiledTopics),
        'failures',
        { tool: name, error },
        'failures'
      );
    }
  });
}

export function buildDigests(transcriptPath, topicsPath = DEFAULT_TOPICS_PATH) {
  const states = new Map();
  try {
    if (!asNonEmptyString(transcriptPath)) return [];
    processTranscript(transcriptPath, compileTopics(topicsPath || DEFAULT_TOPICS_PATH), states);
  } catch {
    return [];
  }
  return [...states.values()];
}

function newestTranscript() {
  const root = path.join(HOME_DIR, '.claude', 'projects');
  let newest = null;
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const candidate = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(candidate);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.jsonl')) continue;
      try {
        const stat = fs.statSync(candidate);
        if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { path: candidate, mtimeMs: stat.mtimeMs };
      } catch {
        // A disappearing transcript is harmless for a Stop hook.
      }
    }
  }
  return newest?.path || '';
}

function readHookInput(allowRead) {
  if (!allowRead || process.stdin.isTTY) return {};
  try {
    const raw = readStdinSync(0).trim();
    if (!raw) return {};
    const parsed = parseJson(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function parseArgs(argv) {
  const result = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') {
      result.json = true;
    } else if (['--transcript', '--out', '--topics', '--session-id'].includes(arg)) {
      result[arg.slice(2).replaceAll('-', '_')] = argv[index + 1] || '';
      index += 1;
    }
  }
  return result;
}

function sessionIdFor(transcriptPath, hookInput, args) {
  return asNonEmptyString(args.session_id)
    || asNonEmptyString(hookInput.session_id)
    || asNonEmptyString(hookInput.sessionId)
    || path.basename(transcriptPath, path.extname(transcriptPath));
}

function hasRecordedSession(outPath, sessionId) {
  if (!sessionId || !fs.existsSync(outPath)) return false;
  let found = false;
  try {
    forEachLineSync(outPath, (line) => {
      if (found || !line.trim()) return;
      try {
        const record = JSON.parse(line);
        if (record && record.session_id === sessionId) found = true;
      } catch {
        // Existing malformed output does not block processing.
      }
    });
  } catch {
    return false;
  }
  return found;
}

function appendRecords(outPath, records) {
  if (records.length === 0) return;
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.appendFileSync(outPath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8');
  } catch {
    // Output failure is intentionally fail-open for Stop-hook use.
  }
}

function runCli() {
  if (process.env.SESSION_DIGEST_OFF === '1') return;
  const args = parseArgs(process.argv.slice(2));
  const hookInput = readHookInput(!args.transcript);
  const transcriptPath = args.transcript
    || asNonEmptyString(hookInput.transcript_path)
    || asNonEmptyString(hookInput.transcriptPath)
    || newestTranscript();
  const outPath = args.out || DEFAULT_OUT_PATH;
  const sessionId = sessionIdFor(transcriptPath, hookInput, args);
  let records = [];

  if (transcriptPath && !hasRecordedSession(outPath, sessionId)) {
    const digests = buildDigests(transcriptPath, args.topics || DEFAULT_TOPICS_PATH);
    const timestamp = new Date().toISOString();
    records = digests.map((digest) => ({
      ts: timestamp,
      session_id: sessionId,
      topic: digest.topic,
      transcript_path: transcriptPath,
      requests: digest.requests,
      artifacts: digest.artifacts,
      failures: digest.failures,
      tools: digest.tools,
      counts: digest.counts
    }));
    appendRecords(outPath, records);
  }

  if (args.json) process.stdout.write(`${JSON.stringify(records)}\n`);
}

const isMainModule = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  try {
    runCli();
  } catch {
    // Stop hooks must always exit successfully and silently.
    if (process.argv.includes('--json')) process.stdout.write('[]\n');
  }
}
