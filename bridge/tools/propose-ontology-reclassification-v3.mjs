#!/usr/bin/env node
/**
 * Read-only ontology reclassification proposal runner. It writes JSONL only.
 */
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROMPT_VERSION = 'ontology-reclassification-v3.0';
const MAX_CANDIDATES = 8;
const STRATEGIES = [
  ['reuse-first-direct', 'Prefer an exact existing candidate pair. Propose a new category or domain only when every candidate is materially wrong.'],
  ['candidate-falsification', 'Falsify each candidate against the fact before choosing one. Propose a new category or domain only after candidate falsification.'],
  ['evidence-first', 'Start with an exact excerpt from the fact, then select or propose the narrowest justified assignment.'],
];

function fail(message) { const error = new Error(message); error.exitCode = 2; throw error; }
function text(value) { return typeof value === 'string' ? value.trim() : ''; }
function conciseName(value) { return text(value).length > 0 && text(value).length <= 80 && !/[\r\n]/.test(value); }
function forbidden(value) { return /^(general|misc)$/i.test(text(value)); }

export function stableHash(value) {
  const normalise = (item) => Array.isArray(item) ? item.map(normalise)
    : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, normalise(item[key])])) : item;
  return createHash('sha256').update(JSON.stringify(normalise(value))).digest('hex');
}

export function parseArgs(argv) {
  const out = { endpoint: process.env.OPENAI_ENDPOINT ?? process.env.OPENAI_BASE_URL, model: process.env.OPENAI_MODEL, apiKey: process.env.OPENAI_API_KEY, resume: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--resume') { out.resume = true; continue; }
    const key = { '--manifest': 'manifest', '--input': 'manifest', '--taxonomy': 'taxonomy', '--out': 'out', '--endpoint': 'endpoint', '--model': 'model', '--api-key': 'apiKey' }[flag];
    if (!key) fail(`unknown argument: ${flag}`);
    if (++index >= argv.length) fail(`missing value for ${flag}`);
    out[key] = argv[index];
  }
  if (!out.manifest || !out.taxonomy || !out.out || !out.endpoint || !out.model) fail('--manifest, --taxonomy, --out, --endpoint, and --model are required');
  return out;
}

export function parseTaxonomy(input) {
  if (!input || !Array.isArray(input.domains) || input.domains.length === 0) fail('taxonomy must contain a non-empty domains array');
  const domains = input.domains.map((domain) => {
    if (!domain || !conciseName(domain.name)) fail('taxonomy domain names must be concise strings');
    if (domain.categories !== undefined && !Array.isArray(domain.categories)) fail(`taxonomy categories for ${domain.name} must be an array`);
    const categories = (domain.categories ?? []).map((category) => {
      if (!category || !conciseName(category.name)) fail(`taxonomy category names for ${domain.name} must be concise strings`);
      return { name: text(category.name), description: text(category.description) };
    });
    if (new Set(categories.map((category) => category.name)).size !== categories.length) fail(`taxonomy categories for ${domain.name} must be unique`);
    return { name: text(domain.name), description: text(domain.description), categories };
  });
  if (new Set(domains.map((domain) => domain.name)).size !== domains.length) fail('taxonomy domain names must be unique');
  if (input.facts !== undefined && (!input.facts || typeof input.facts !== 'object' || Array.isArray(input.facts))) fail('taxonomy facts must be an object mapping fact ids to candidates');
  return { domains, facts: input.facts ?? {} };
}

function taxonomyPairs(taxonomy) { return taxonomy.domains.flatMap((domain) => domain.categories.map((category) => ({ domain: domain.name, category: category.name, description: category.description }))); }
function hasPair(taxonomy, candidate) { return taxonomy.domains.some((domain) => domain.name === candidate.domain && domain.categories.some((category) => category.name === candidate.category)); }

export function candidatesFor(fact, taxonomy) {
  const id = String(fact.id ?? fact.fact_id ?? '');
  const raw = fact.candidates ?? taxonomy.facts[id] ?? (() => {
    const all = taxonomyPairs(taxonomy);
    return all.length <= MAX_CANDIDATES ? all : null;
  })();
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CANDIDATES) return null;
  const candidates = raw.map((candidate) => ({ domain: text(candidate?.domain), category: text(candidate?.category), description: text(candidate?.description) }));
  if (candidates.some((candidate) => !candidate.domain || !candidate.category || !hasPair(taxonomy, candidate))) return null;
  if (new Set(candidates.map((candidate) => `${candidate.domain}\u0000${candidate.category}`)).size !== candidates.length) return null;
  return candidates;
}

function proposalSchema() {
  const assignment = { type: 'object', additionalProperties: false, required: ['domain', 'category', 'assignment_mode', 'evidence_excerpt', 'rationale'], properties: {
    domain: { type: 'string' }, category: { type: 'string' }, assignment_mode: { type: 'string', enum: ['reuse', 'new_category', 'new_domain'] }, evidence_excerpt: { type: 'string' }, rationale: { type: 'string' },
    alternative: { type: 'object', additionalProperties: false, required: ['domain', 'category'], properties: { domain: { type: 'string' }, category: { type: 'string' } } },
  } };
  return { type: 'object', additionalProperties: false, required: ['proposal'], properties: { proposal: assignment } };
}

export function buildPrompt({ fact, candidates, domainNames = [], pass }) {
  const strategy = STRATEGIES[pass - 1];
  if (!strategy) fail(`unknown pass: ${pass}`);
  const schema = proposalSchema();
  const prompt = [
    'Return exactly one ontology assignment proposal; this is read-only and never applies the proposal.',
    `Strategy (${strategy[0]}): ${strategy[1]}`,
    'General and Misc are forbidden semantic results. Reuse requires an exact pair from candidates. new_category requires an existing domain and a category not already in that domain. new_domain requires a domain name not already present. Do not invent an automatic action.',
    'Return only JSON that exactly conforms to this schema:', JSON.stringify(schema),
    'Existing domain names:', JSON.stringify(domainNames),
    'Existing candidates (bounded):', JSON.stringify(candidates),
    'Fact:', JSON.stringify({ id: fact.id ?? fact.fact_id, text: fact.text ?? fact.fact ?? '', source: fact.source_exchange_ids ?? fact.source ?? null }),
  ].join('\n');
  return { prompt, schema, promptStrategy: strategy[0] };
}

function cleanJson(value) {
  const clean = String(value).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(clean); } catch { fail('model returned invalid JSON'); }
}
function existingDomain(taxonomy, name) { return taxonomy.domains.find((domain) => domain.name === name); }

export function parseProposal(value, { factText, candidates, taxonomy }) {
  const parsed = cleanJson(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length !== 1 || !parsed.proposal || typeof parsed.proposal !== 'object' || Array.isArray(parsed.proposal)) fail('model JSON must contain only proposal');
  const proposal = parsed.proposal;
  const allowed = new Set(['domain', 'category', 'assignment_mode', 'evidence_excerpt', 'rationale', 'alternative']);
  if (Object.keys(proposal).some((key) => !allowed.has(key)) || ['domain', 'category', 'assignment_mode', 'evidence_excerpt', 'rationale'].some((key) => !(key in proposal))) fail('proposal fields do not exactly match the contract');
  const out = { domain: text(proposal.domain), category: text(proposal.category), assignment_mode: proposal.assignment_mode, evidence_excerpt: text(proposal.evidence_excerpt), rationale: text(proposal.rationale) };
  if (!conciseName(out.domain) || !conciseName(out.category) || !out.rationale || !out.evidence_excerpt || !String(factText).includes(out.evidence_excerpt) || forbidden(out.domain) || forbidden(out.category)) fail('proposal has invalid names or unsupported evidence');
  if (!['reuse', 'new_category', 'new_domain'].includes(out.assignment_mode)) fail('proposal assignment_mode is invalid');
  if (proposal.alternative !== undefined) {
    if (!proposal.alternative || typeof proposal.alternative !== 'object' || Array.isArray(proposal.alternative) || Object.keys(proposal.alternative).sort().join(',') !== 'category,domain' || !conciseName(proposal.alternative.domain) || !conciseName(proposal.alternative.category)) fail('proposal alternative is invalid');
    out.alternative = { domain: text(proposal.alternative.domain), category: text(proposal.alternative.category) };
  }
  if (out.assignment_mode === 'reuse' && !candidates.some((candidate) => candidate.domain === out.domain && candidate.category === out.category)) fail('reuse proposal must exactly match an existing candidate');
  const domain = existingDomain(taxonomy, out.domain);
  if (out.assignment_mode === 'new_category' && (!domain || domain.categories.some((category) => category.name === out.category))) fail('new_category requires an existing domain and a new category');
  if (out.assignment_mode === 'new_domain' && domain) fail('new_domain must not reuse an existing domain');
  return out;
}

function extractContent(body) {
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => part.text ?? '').join('');
  fail('endpoint response has no choices[0].message.content');
}
async function emit(path, row) { await mkdir(dirname(path), { recursive: true }); await appendFile(path, `${JSON.stringify(row)}\n`, 'utf8'); }

async function priorState(path) {
  const passes = new Map(); const outcomes = new Set();
  try {
    for (const line of (await readFile(path, 'utf8')).split(/\r?\n/).filter(Boolean)) {
      try {
        const row = JSON.parse(line); const baseKey = `${row.fact_id}\u0000${row.source_hash}\u0000${row.model}\u0000${row.prompt_version}`;
        if (row.proposal && !row.error && Number.isInteger(row.pass)) passes.set(`${baseKey}\u0000${row.pass}`, row);
        if (row.resolution) outcomes.add(baseKey);
      } catch { /* malformed historical lines are not trusted */ }
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { passes, outcomes };
}
function sourceHash(fact) { return stableHash({ text: fact.text ?? fact.fact ?? '', source: fact.source_exchange_ids ?? fact.source ?? null }); }
function sameAssignment(rows) { return rows.every((row) => row.proposal.domain === rows[0].proposal.domain && row.proposal.category === rows[0].proposal.category && row.proposal.assignment_mode === rows[0].proposal.assignment_mode); }

export async function runPasses(options) {
  const manifest = options.manifestData ?? JSON.parse(await readFile(options.manifest, 'utf8'));
  const facts = Array.isArray(manifest?.facts) ? manifest.facts : fail('manifest must contain facts array');
  const taxonomy = parseTaxonomy(options.taxonomyData ?? JSON.parse(await readFile(options.taxonomy, 'utf8')));
  const state = options.resume ? await priorState(options.out) : { passes: new Map(), outcomes: new Set() };
  const fetcher = options.fetch ?? fetch;
  let written = 0; let skipped = 0; let eligible = 0; let review = 0;
  for (const fact of facts) {
    const factId = fact.id ?? fact.fact_id;
    if (factId === undefined || factId === null || !text(fact.text ?? fact.fact)) fail('every fact needs id or fact_id and text or fact');
    const hash = sourceHash(fact); const baseKey = `${factId}\u0000${hash}\u0000${options.model}\u0000${PROMPT_VERSION}`;
    const candidates = candidatesFor(fact, taxonomy);
    const rows = [];
    for (let pass = 1; pass <= 3; pass += 1) {
      const existing = state.passes.get(`${baseKey}\u0000${pass}`);
      if (existing) { rows.push(existing); skipped += 1; continue; }
      const base = { fact_id: factId, source_hash: hash, model: options.model, prompt_version: PROMPT_VERSION, pass, timestamp: new Date().toISOString() };
      if (!candidates) {
        await emit(options.out, { ...base, prompt_strategy: STRATEGIES[pass - 1][0], error: { message: 'bounded valid candidates are required; routed to review' } }); written += 1;
        continue;
      }
      const { prompt, schema, promptStrategy } = buildPrompt({ fact, candidates, domainNames: taxonomy.domains.map((domain) => domain.name), pass });
      const completeBase = { ...base, prompt_strategy: promptStrategy, prompt_hash: stableHash({ prompt_version: PROMPT_VERSION, prompt, model: options.model }) };
      try {
        const headers = { 'content-type': 'application/json' }; if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
        const response = await fetcher(options.endpoint, { method: 'POST', headers, signal: AbortSignal.timeout(options.timeoutMs ?? 120000), body: JSON.stringify({ model: options.model, messages: [{ role: 'user', content: prompt }], response_format: { type: 'json_schema', json_schema: { name: 'ontology_proposal', strict: true, schema } } }) });
        if (!response.ok) { let body = ''; try { body = await response.text(); } catch {} throw new Error(`HTTP ${response.status}${body.trim() ? `: ${body.trim().slice(0, 500)}` : ''}`); }
        const proposal = parseProposal(extractContent(await response.json()), { factText: fact.text ?? fact.fact, candidates, taxonomy });
        const row = { ...completeBase, proposal }; await emit(options.out, row); state.passes.set(`${baseKey}\u0000${pass}`, row); rows.push(row); written += 1;
      } catch (error) { await emit(options.out, { ...completeBase, error: { message: error.message } }); written += 1; }
    }
    const complete = [1, 2, 3].map((pass) => state.passes.get(`${baseKey}\u0000${pass}`)).filter(Boolean);
    if (complete.length !== 3 || !candidates) { review += 1; continue; }
    if (state.outcomes.has(baseKey)) { if (sameAssignment(complete)) eligible += 1; else review += 1; continue; }
    const resolution = sameAssignment(complete)
      ? { status: 'eligible_proposal', eligible_proposal: complete[0].proposal, agreement_hash: stableHash(complete.map((row) => ({ domain: row.proposal.domain, category: row.proposal.category, assignment_mode: row.proposal.assignment_mode }))) }
      : { status: 'review', reason: '3-pass-assignment-disagreement' };
    await emit(options.out, { fact_id: factId, source_hash: hash, model: options.model, prompt_version: PROMPT_VERSION, timestamp: new Date().toISOString(), resolution });
    state.outcomes.add(baseKey); written += 1; if (resolution.status === 'eligible_proposal') eligible += 1; else review += 1;
  }
  return { facts: facts.length, written, skipped, eligible, review };
}

export async function main(argv = process.argv.slice(2)) { console.log(JSON.stringify(await runPasses(parseArgs(argv)))); }
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) main().catch((error) => { console.error(`ERROR: ${error.message}`); process.exitCode = error.exitCode ?? 1; });
