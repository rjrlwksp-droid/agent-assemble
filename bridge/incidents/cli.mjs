#!/usr/bin/env node

/**
 * @file cli.mjs
 * @assumption
 * 1. success 명령은 --id, --what, --evidence, --topic 4개 필수를 받는다.
 * 2. artifact 명령은 --id, --path, --kind-of, --why, --topic 5개 필수를 받으며 --kind-of는 commit|tool|doc|config 중 하나이다.
 * 3. 두 명령 모두 --topic을 필수 옵션으로 요구한다.
 */

import { appendEvent, brief, fold, isValidLanding, status } from './ledger.mjs';

const COMMANDS = new Set(['add', 'recur', 'consume', 'reject', 'status', 'brief', 'success', 'artifact']);
const VALID_KINDS_OF = new Set(['commit', 'tool', 'doc', 'config']);

function parseOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith('--') || token.length === 2) throw new Error(`알 수 없는 인자: ${token}`);
    const key = token.slice(2);
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`값이 필요합니다: --${key}`);
    options[key] = value;
    index += 1;
  }
  return options;
}

function requireOptions(options, names) {
  for (const name of names) {
    if (!options[name]) throw new Error(`필수 옵션이 없습니다: --${name}`);
  }
}

function requireOnly(options, names) {
  const allowed = new Set(names);
  for (const name of Object.keys(options)) {
    if (!allowed.has(name)) throw new Error(`알 수 없는 옵션: --${name}`);
  }
}

function requireLanding(value) {
  if (!isValidLanding(value)) throw new Error('--landing은 판단층 또는 강제층이어야 합니다.');
}

function requireKindOf(value) {
  if (!VALID_KINDS_OF.has(value)) throw new Error('--kind-of는 commit, tool, doc, config 중 하나여야 합니다.');
}

async function requireIncident(id) {
  const snapshot = await fold();
  const item = snapshot.incidents.get(id);
  if (!item || (item.kind && item.kind !== 'incident')) throw new Error(`존재하지 않는 사고 ID: ${id}`);
}

export async function run(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  if (!COMMANDS.has(command)) {
    throw new Error('명령: add | recur | consume | reject | status | brief | success | artifact');
  }

  if (command === 'status') {
    if (rest.length) throw new Error('status 명령은 옵션을 받지 않습니다.');
    process.stdout.write(`${JSON.stringify(await status(), null, 2)}\n`);
    return;
  }
  if (command === 'brief') {
    if (rest.length) throw new Error('brief 명령은 옵션을 받지 않습니다.');
    process.stdout.write(await brief());
    return;
  }

  const options = parseOptions(rest);
  const ts = new Date().toISOString();

  if (command === 'add') {
    const names = ['id', 'stage', 'type', 'what', 'evidence', 'damage', 'rule', 'landing'];
    requireOnly(options, names);
    requireOptions(options, names);
    requireLanding(options.landing);
    const snapshot = await fold();
    if (snapshot.incidents.has(options.id)) throw new Error(`이미 존재하는 사고 ID: ${options.id}`);
    await appendEvent({
      op: 'add',
      kind: 'incident',
      id: options.id,
      ts,
      stage: options.stage,
      type: options.type,
      what_failed: options.what,
      evidence: options.evidence,
      damage: options.damage,
      rule_candidate: options.rule,
      landing: options.landing,
    });
    return;
  }

  if (command === 'success') {
    const names = ['id', 'what', 'evidence', 'topic'];
    requireOnly(options, names);
    requireOptions(options, names);
    const snapshot = await fold();
    if (snapshot.incidents.has(options.id)) throw new Error(`이미 존재하는 ID: ${options.id}`);
    await appendEvent({
      op: 'success',
      kind: 'success',
      id: options.id,
      ts,
      what: options.what,
      evidence: options.evidence,
      topic: options.topic,
    });
    return;
  }

  if (command === 'artifact') {
    const names = ['id', 'path', 'kind-of', 'why', 'topic'];
    requireOnly(options, names);
    requireOptions(options, names);
    requireKindOf(options['kind-of']);
    const snapshot = await fold();
    if (snapshot.incidents.has(options.id)) throw new Error(`이미 존재하는 ID: ${options.id}`);
    await appendEvent({
      op: 'artifact',
      kind: 'artifact',
      id: options.id,
      ts,
      path: options.path,
      kind_of: options['kind-of'],
      why: options.why,
      topic: options.topic,
    });
    return;
  }

  if (command === 'recur') {
    const names = ['id', 'evidence'];
    requireOnly(options, names);
    requireOptions(options, names);
    await requireIncident(options.id);
    await appendEvent({ op: 'recur', id: options.id, ts, evidence: options.evidence });
    return;
  }

  if (command === 'consume') {
    const names = ['id', 'rule', 'landing', 'ref'];
    requireOnly(options, names);
    requireOptions(options, names);
    requireLanding(options.landing);
    await requireIncident(options.id);
    await appendEvent({
      op: 'consume',
      id: options.id,
      ts,
      rule: options.rule,
      landing: options.landing,
      ref: options.ref,
    });
    return;
  }

  const names = ['id', 'reason'];
  requireOnly(options, names);
  requireOptions(options, names);
  await requireIncident(options.id);
  await appendEvent({ op: 'reject', id: options.id, ts, reason: options.reason });
}

try {
  await run();
} catch (error) {
  process.stderr.write(`incident ledger: ${error?.message || String(error)}\n`);
  process.exitCode = 1;
}
