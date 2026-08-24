#!/usr/bin/env node
/**
 * Read-only, multi-pass action/routing audit labeler for a triage-general-facts manifest.
 * Its six fixed labels are not ontology assignments; its only side effect is appending JSONL.
 */
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROMPT_VERSION = 'general-facts-v2.2';

const PROMPT_STRATEGIES = [
  {
    name: 'direct-definition-one-vs-rest',
    instruction: 'For each label, directly compare the fact against that label definition, then decide it one-vs-rest against all other labels.'
  },
  {
    name: 'falsification-first',
    instruction: 'For each label, first look for evidence that falsifies or excludes it. Select it only when no decisive counterevidence remains and its definition is satisfied one-vs-rest.'
  },
  {
    name: 'evidence-first',
    instruction: 'For each label, identify an exact evidence excerpt from the fact first. Set selected to true only when that excerpt satisfies the label definition one-vs-rest.'
  },
];

function fail(message) { const error = new Error(message); error.exitCode = 2; throw error; }

export function stableHash(value) {
  const normalise = (item) => {
    if (Array.isArray(item)) return item.map(normalise);
    if (item && typeof item === 'object') return Object.fromEntries(Object.keys(item).sort().map((key) => [key, normalise(item[key])]));
    return item;
  };
  return createHash('sha256').update(JSON.stringify(normalise(value))).digest('hex');
}

export function parseArgs(argv) {
  const out = {
    endpoint: process.env.OPENAI_ENDPOINT ?? process.env.OPENAI_BASE_URL,
    model: process.env.OPENAI_MODEL,
    apiKey: process.env.OPENAI_API_KEY,
    resume: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--resume') { out.resume = true; continue; }
    const key = { '--manifest': 'manifest', '--input': 'manifest', '--policy': 'policy', '--out': 'out', '--endpoint': 'endpoint', '--model': 'model', '--api-key': 'apiKey' }[flag];
    if (!key) fail(`unknown argument: ${flag}`);
    if (++index >= argv.length) fail(`missing value for ${flag}`);
    out[key] = argv[index];
  }
  if (!out.manifest || !out.policy || !out.out || !out.endpoint || !out.model) fail('--manifest, --policy, --out, --endpoint, and --model are required');
  return out;
}

function policyLabels(policy) {
  let source;
  if (Array.isArray(policy)) {
    source = policy;
  } else if (policy && typeof policy === 'object') {
    if (Array.isArray(policy.labels) || (policy.labels && typeof policy.labels === 'object')) {
      source = policy.labels;
    } else {
      source = policy;
    }
  }
  const labels = Array.isArray(source)
    ? source.map((item) => typeof item === 'string' ? { name: item, description: '' } : { name: item?.name, description: item?.description ?? '' })
    : source && typeof source === 'object' ? Object.entries(source).map(([name, description]) => ({ name, description: String(description ?? '') })) : [];
  if (!labels.length || labels.some((label) => !/^[A-Z][A-Z0-9_]*$/.test(label.name)) || new Set(labels.map((label) => label.name)).size !== labels.length) fail('policy labels must be unique uppercase identifiers');
  return labels.sort((left, right) => left.name.localeCompare(right.name));
}

function labelsForVariant(labels, variant) {
  const copy = labels.slice();
  if (variant === 2) return copy.reverse();
  if (variant === 1) return copy.slice(1).concat(copy[0]);
  return copy;
}

export function buildPrompt({ fact, labels, variant }) {
  const strategy = PROMPT_STRATEGIES[variant];
  if (!strategy) fail(`unknown prompt variant: ${variant}`);
  const ordered = labelsForVariant(labels, variant);
  const schema = {
    type: 'object', additionalProperties: false, required: ['labels'],
    properties: { labels: { type: 'object', additionalProperties: false, required: ordered.map((label) => label.name), properties: Object.fromEntries(ordered.map((label) => [label.name, { type: 'object', additionalProperties: false, required: ['selected', 'rationale', 'evidence_excerpt'], properties: { selected: { type: 'boolean' }, rationale: { type: 'string' }, evidence_excerpt: { type: 'string' } } }])) } },
  };
  const prompt = [
    'Independently evaluate every fixed action/routing audit label as one-vs-rest. These labels are not ontology domain or category assignments. Do not choose a single winner and do not report confidence.',
    `Strategy (${strategy.name}): ${strategy.instruction}`,
    'Return only JSON that exactly conforms to this schema:', JSON.stringify(schema),
    'Labels in this deterministic evaluation order:', JSON.stringify(ordered),
    'Fact:', JSON.stringify({ id: fact.id ?? fact.fact_id, text: fact.text ?? fact.fact ?? '', source: fact.source_exchange_ids ?? fact.source ?? null }),
  ].join('\n');
  return { prompt, schema, ordered, promptStrategy: strategy.name };
}

export function parseAnnotation(text, labels) {
  const clean = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed; try { parsed = JSON.parse(clean); } catch { fail('model returned invalid JSON'); }
  const row = parsed?.labels;
  if (!row || typeof row !== 'object' || Array.isArray(row)) fail('model JSON must contain labels object');
  const expected = labels.map((label) => label.name).sort();
  if (JSON.stringify(Object.keys(row).sort()) !== JSON.stringify(expected)) fail('model JSON labels do not exactly match policy');
  return Object.fromEntries(expected.map((name) => {
    const annotation = row[name];
    if (!annotation || typeof annotation.selected !== 'boolean' || typeof annotation.rationale !== 'string' || typeof annotation.evidence_excerpt !== 'string') fail(`invalid annotation for ${name}`);
    return [name, { selected: annotation.selected, rationale: annotation.rationale, evidence_excerpt: annotation.evidence_excerpt }];
  }));
}

function extractContent(body) {
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => part.text ?? '').join('');
  fail('endpoint response has no choices[0].message.content');
}

async function priorRows(path) {
  try {
    const contents = await readFile(path, 'utf8');
    return new Set(contents.split(/\r?\n/).filter(Boolean).map((line) => {
      try {
        const row = JSON.parse(line);
        if (row && !row.error && row.labels) {
          return `${row.fact_id}\u0000${row.source_hash}\u0000${row.model}\u0000${row.prompt_version}\u0000${row.pass}`;
        }
        return null;
      } catch { return null; }
    }).filter(Boolean));
  } catch (error) { if (error.code === 'ENOENT') return new Set(); throw error; }
}

async function emit(path, row) { await mkdir(dirname(path), { recursive: true }); await appendFile(path, `${JSON.stringify(row)}\n`, 'utf8'); }

export async function runPasses(options) {
  const manifest = options.manifestData ?? JSON.parse(await readFile(options.manifest, 'utf8'));
  const facts = Array.isArray(manifest?.facts) ? manifest.facts : fail('manifest must contain facts array');
  const labels = policyLabels(options.policyData ?? JSON.parse(await readFile(options.policy, 'utf8')));
  const seen = options.resume ? await priorRows(options.out) : new Set();
  const fetcher = options.fetch ?? fetch;
  let written = 0; let skipped = 0;
  for (const fact of facts) {
    const factId = fact.id ?? fact.fact_id;
    if (factId === undefined || factId === null) fail('every fact needs id or fact_id');
    const sourceHash = stableHash({ text: fact.text ?? fact.fact ?? '', source: fact.source_exchange_ids ?? fact.source ?? null });
    for (let variant = 0; variant < 3; variant += 1) {
      const pass = variant + 1;
      const { prompt, schema, ordered, promptStrategy } = buildPrompt({ fact, labels, variant });
      const promptHash = stableHash({ prompt_version: PROMPT_VERSION, prompt, model: options.model });
      const key = `${factId}\u0000${sourceHash}\u0000${options.model}\u0000${PROMPT_VERSION}\u0000${pass}`;
      if (seen.has(key)) { skipped += 1; continue; }
      const base = { fact_id: factId, source_hash: sourceHash, model: options.model, prompt_version: PROMPT_VERSION, prompt_strategy: promptStrategy, prompt_hash: promptHash, pass, timestamp: new Date().toISOString() };
      try {
        const headers = { 'content-type': 'application/json' };
        if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
        const response = await fetcher(options.endpoint, { method: 'POST', headers, signal: AbortSignal.timeout(options.timeoutMs ?? 120000), body: JSON.stringify({ model: options.model, messages: [{ role: 'user', content: prompt }], response_format: { type: 'json_schema', json_schema: { name: 'fact_labels', strict: true, schema } } }) });
        if (!response.ok) {
          let bodyText = '';
          try { bodyText = await response.text(); } catch {}
          const snippet = bodyText.trim().slice(0, 500);
          throw new Error(`HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`);
        }
        const labelsOut = parseAnnotation(extractContent(await response.json()), ordered);
        await emit(options.out, { ...base, labels: labelsOut }); written += 1;
      } catch (error) {
        await emit(options.out, { ...base, error: { message: error.message } }); written += 1;
      }
    }
  }
  return { facts: facts.length, written, skipped, labels: labels.map((label) => label.name) };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  console.log(JSON.stringify(await runPasses(args)));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`ERROR: ${error.message}`);
    process.exitCode = error.exitCode ?? 1;
  });
}
