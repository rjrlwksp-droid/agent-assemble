#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdinAsync, parseJson } from './lib/stdin.mjs';

const MAX_OUTPUT_LINES = 40;
const TIE_BREAK_ORDER = ['implement', 'deploy', 'review', 'explore', 'chat'];
const hookDirectory = dirname(fileURLToPath(import.meta.url));
const rulesPath = resolve(hookDirectory, 'prompt-rules.json');

function writeRulesLoadFailure() {
  process.stdout.write('[prompt-router] rules unavailable: bridge/hooks/prompt-rules.json could not be read; continuing without routing.\n');
}

const READONLY_KEYWORDS = [
  '읽기 전용', '읽기전용',
  '수정 금지', '수정금지',
  '커밋 금지', '커밋금지',
  '변경 금지', '변경금지',
  'read-only', 'readonly', 'read only',
  'no edit', 'no-edit', 'no modify', 'no-modify',
  'no commit', 'no-commit',
  'do not edit', 'do not modify', 'do not commit',
  'dont edit', 'dont modify', 'dont commit'
];

function matchMode(prompt, modes) {
  const normalizedPrompt = prompt.toLocaleLowerCase();
  const matchedReadOnlyKw = READONLY_KEYWORDS.filter((kw) => normalizedPrompt.includes(kw.toLocaleLowerCase()));
  const isReadOnly = matchedReadOnlyKw.length > 0;
  const candidates = [];

  for (const [name, rule] of Object.entries(modes)) {
    if (name === 'chat') continue;

    const matchedKeywords = (Array.isArray(rule.keywords) ? rule.keywords : [])
      .filter((keyword) => typeof keyword === 'string' && normalizedPrompt.includes(keyword.toLocaleLowerCase()));
    let matchedPatternCount = 0;

    for (const pattern of Array.isArray(rule.patterns) ? rule.patterns : []) {
      if (typeof pattern !== 'string') continue;
      try {
        if (new RegExp(pattern, 'iu').test(prompt)) matchedPatternCount += 1;
      } catch {
        // A malformed individual pattern is ignored so routing remains fail-open.
      }
    }

    const matchCount = matchedKeywords.length + matchedPatternCount;
    if (matchCount > 0) {
      candidates.push({
        name,
        priority: Number.isFinite(rule.priority) ? rule.priority : 0,
        matchCount,
        matchedKeywords
      });
    }
  }

  if (isReadOnly) {
    const nonWriteCandidates = candidates.filter((c) => c.name !== 'implement' && c.name !== 'deploy');
    if (nonWriteCandidates.length > 0) {
      nonWriteCandidates.sort((left, right) => {
        if (right.priority !== left.priority) return right.priority - left.priority;
        if (right.matchCount !== left.matchCount) return right.matchCount - left.matchCount;
        return TIE_BREAK_ORDER.indexOf(left.name) - TIE_BREAK_ORDER.indexOf(right.name);
      });
      return nonWriteCandidates[0];
    }
    return { name: 'explore', priority: 100, matchCount: 1, matchedKeywords: matchedReadOnlyKw };
  }

  if (candidates.length === 0) return { name: 'chat', matchedKeywords: [] };

  candidates.sort((left, right) => {
    if (right.priority !== left.priority) return right.priority - left.priority;
    if (right.matchCount !== left.matchCount) return right.matchCount - left.matchCount;
    return TIE_BREAK_ORDER.indexOf(left.name) - TIE_BREAK_ORDER.indexOf(right.name);
  });

  return candidates[0];
}

async function renderInjection(key, injection) {
  if (!injection || typeof injection !== 'object') return '';
  if (injection.type === 'text') return typeof injection.text === 'string' ? injection.text : '';

  if (injection.type === 'file') {
    try {
      const filePath = resolve(hookDirectory, injection.path);
      return await readFile(filePath, 'utf8');
    } catch {
      return typeof injection.missing === 'string'
        ? injection.missing
        : `[prompt-router] injection unavailable: ${key} could not be read.`;
    }
  }

  return '';
}

function capOutput(lines) {
  if (lines.length <= MAX_OUTPUT_LINES) return lines;
  const omittedCount = lines.length - (MAX_OUTPUT_LINES - 1);
  return [
    ...lines.slice(0, MAX_OUTPUT_LINES - 1),
    `[prompt-router] truncated ${omittedCount} line(s).`
  ];
}

async function main() {
  if (process.env.PROMPT_ROUTER_OFF === '1') return;

  let rules;
  try {
    rules = JSON.parse(await readFile(rulesPath, 'utf8'));
  } catch {
    writeRulesLoadFailure();
    return;
  }

  let payload;
  try {
    payload = parseJson(await readStdinAsync());
  } catch {
    return;
  }

  if (!payload || typeof payload.prompt !== 'string') return;

  const selected = matchMode(payload.prompt, rules.modes ?? {});
  const outputParts = [];

  if (selected.name !== 'chat') {
    const matchedLabel = selected.matchedKeywords.slice(0, 3).join(', ') || 'pattern';
    outputParts.push(`[prompt-router] mode=${selected.name} (matched: ${matchedLabel})`);
    const modeRule = rules.modes?.[selected.name];

    for (const injectionKey of Array.isArray(modeRule?.inject) ? modeRule.inject : []) {
      const rendered = await renderInjection(injectionKey, rules.injections?.[injectionKey]);
      if (rendered) outputParts.push(rendered);
    }
  }

  const normalizedPrompt = payload.prompt.toLocaleLowerCase();
  for (const caseItem of Array.isArray(rules.cases) ? rules.cases : []) {
    if (!caseItem || typeof caseItem.hint !== 'string') continue;
    const triggers = Array.isArray(caseItem.triggers) ? caseItem.triggers : [];
    const matched = triggers.some(
      (trigger) => typeof trigger === 'string' && normalizedPrompt.includes(trigger.toLocaleLowerCase())
    );
    if (matched) {
      outputParts.push(`[case] ${caseItem.hint}`);
    }
  }

  if (outputParts.length === 0) return;

  const lines = outputParts
    .join('\n')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  while (lines.at(-1) === '') lines.pop();

  process.stdout.write(`${capOutput(lines).join('\n')}\n`);
}

main().catch(() => {
  process.exitCode = 0;
});
