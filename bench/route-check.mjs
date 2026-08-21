#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scenariosPath = resolve(root, 'bench', 'route-scenarios.json');
const rulesPath = resolve(root, 'bridge', 'hooks', 'prompt-rules.json');
const routerPath = resolve(root, 'bridge', 'hooks', 'prompt-router.mjs');

const { scenarios } = JSON.parse(readFileSync(scenariosPath, 'utf8'));
const { cases } = JSON.parse(readFileSync(rulesPath, 'utf8'));
const caseIds = cases
  .map((caseItem) => caseItem?.id)
  .filter((id) => typeof id === 'string')
  .sort();

function firedCases(prompt) {
  const result = spawnSync(process.execPath, [routerPath], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PROMPT_ROUTER_OFF: '0' },
    input: JSON.stringify({ prompt })
  });
  const fired = new Set();

  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    if (!line.includes('[case]')) continue;
    for (const match of line.matchAll(/\[(N\d+|G\d+)\]/g)) fired.add(match[1]);
  }

  return fired;
}

function equalSets(left, right) {
  return left.size === right.size && [...left].every((item) => right.has(item));
}

function percent(numerator, denominator) {
  return `${(denominator === 0 ? 1 : numerator / denominator) * 100}%`;
}

const metrics = new Map(caseIds.map((id) => [id, { tp: 0, fp: 0, fn: 0 }]));
const mismatches = [];
let passed = 0;

for (const scenario of scenarios) {
  const expected = new Set(scenario.expect_fired);
  const fired = firedCases(scenario.prompt);

  if (equalSets(fired, expected)) passed += 1;
  else mismatches.push({ ...scenario, expected, fired });

  for (const id of new Set([...expected, ...fired])) {
    if (!metrics.has(id)) metrics.set(id, { tp: 0, fp: 0, fn: 0 });
    const metric = metrics.get(id);
    if (expected.has(id) && fired.has(id)) metric.tp += 1;
    else if (fired.has(id)) metric.fp += 1;
    else metric.fn += 1;
  }
}

console.log('ID  TP FP FN  정밀도  재현율');
for (const [id, { tp, fp, fn }] of [...metrics.entries()].sort(([left], [right]) => left.localeCompare(right))) {
  console.log(`${id}  ${tp}  ${fp}  ${fn}  ${percent(tp, tp + fp)}  ${percent(tp, tp + fn)}`);
}

if (mismatches.length > 0) {
  console.log('\nMISMATCH SCENARIOS');
  for (const { prompt, expected, fired, note } of mismatches) {
    console.log(`prompt: ${prompt}`);
    console.log(`expect: ${[...expected].sort().join(', ') || '(none)'}`);
    console.log(`fired: ${[...fired].sort().join(', ') || '(none)'}`);
    console.log(`note: ${note}`);
  }
}

console.log(`SCENARIO PASS ${passed} / ${scenarios.length}`);
if (mismatches.length > 0) process.exitCode = 1;
