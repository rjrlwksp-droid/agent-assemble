import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPrompt, candidatesFor, parseArgs, parseProposal, parseTaxonomy, runPasses } from './propose-ontology-reclassification-v3.mjs';

const directory = await mkdtemp(join(tmpdir(), 'ontology-v3-'));
after(async () => rm(directory, { recursive: true, force: true }));
const taxonomyData = { domains: [{ name: 'Work', categories: [{ name: 'Planning', description: 'plans' }, { name: 'Delivery' }] }, { name: 'Home', categories: [{ name: 'Repair' }] }] };

test('strict taxonomy, bounded candidates, and proposal validation', () => {
  const taxonomy = parseTaxonomy(taxonomyData);
  assert.throws(() => parseArgs([]), /required/);
  assert.equal(candidatesFor({ id: '1' }, taxonomy).length, 3);
  assert.equal(candidatesFor({ id: '1', candidates: Array.from({ length: 9 }, () => ({ domain: 'Work', category: 'Planning' })) }, taxonomy), null);
  const prompt = buildPrompt({ fact: { id: '1', text: 'Plan delivery' }, candidates: [{ domain: 'Work', category: 'Planning' }], domainNames: ['Work', 'Home'], pass: 2 });
  assert.match(prompt.prompt, /candidate-falsification/);
  assert.match(prompt.prompt, /Existing domain names:\n\["Work","Home"\]/);
  assert.deepEqual(parseProposal(JSON.stringify({ proposal: { domain: 'Work', category: 'Planning', assignment_mode: 'reuse', evidence_excerpt: 'Plan', rationale: 'planning evidence' } }), { factText: 'Plan delivery', candidates: [{ domain: 'Work', category: 'Planning' }], taxonomy }).assignment_mode, 'reuse');
  assert.throws(() => parseProposal(JSON.stringify({ proposal: { domain: 'General', category: 'Planning', assignment_mode: 'reuse', evidence_excerpt: 'Plan', rationale: 'x' } }), { factText: 'Plan delivery', candidates: [{ domain: 'Work', category: 'Planning' }], taxonomy }), /invalid names/);
  assert.throws(() => parseProposal(JSON.stringify({ proposal: { domain: 'Home', category: 'Repair', assignment_mode: 'reuse', evidence_excerpt: 'Plan', rationale: 'x' } }), { factText: 'Plan delivery', candidates: [{ domain: 'Work', category: 'Planning' }], taxonomy }), /exactly match/);
});

test('three exact assignments emit one eligible proposal and resume makes no requests', async () => {
  const out = join(directory, 'eligible.jsonl'); let calls = 0;
  const fetcher = async () => ({ ok: true, json: async () => { calls += 1; return { choices: [{ message: { content: JSON.stringify({ proposal: { domain: 'Work', category: 'Planning', assignment_mode: 'reuse', evidence_excerpt: 'Plan', rationale: 'matches plan' } }) } }] }; } });
  const input = { manifestData: { facts: [{ id: 'f-1', text: 'Plan the delivery.' }] }, taxonomyData, out, endpoint: 'http://example.test/v1/chat/completions', model: 'mock', fetch: fetcher };
  const result = await runPasses(input);
  assert.deepEqual({ written: result.written, eligible: result.eligible, review: result.review }, { written: 4, eligible: 1, review: 0 });
  assert.equal(calls, 3);
  const rows = (await readFile(out, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(rows.filter((row) => row.proposal).length, 3);
  assert.equal(rows.at(-1).resolution.status, 'eligible_proposal');
  const resumed = await runPasses({ ...input, resume: true, fetch: async () => { throw new Error('must not call'); } });
  assert.deepEqual({ written: resumed.written, skipped: resumed.skipped, eligible: resumed.eligible }, { written: 0, skipped: 3, eligible: 1 });
});

test('disagreement and absent bounded candidates are routed to review', async () => {
  const out = join(directory, 'review.jsonl'); let index = 0;
  const choices = ['Planning', 'Delivery', 'Planning'];
  const fetcher = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ proposal: { domain: 'Work', category: choices[index++], assignment_mode: 'reuse', evidence_excerpt: 'work', rationale: 'evidence' } }) } }] }) });
  const result = await runPasses({ manifestData: { facts: [{ id: 'f-2', text: 'work delivery' }] }, taxonomyData, out, endpoint: 'http://example.test', model: 'mock', fetch: fetcher });
  assert.equal(result.review, 1);
  const rows = (await readFile(out, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(rows.at(-1).resolution.status, 'review');
  const noCandidates = await runPasses({ manifestData: { facts: [{ id: 'f-3', text: 'work', candidates: [] }] }, taxonomyData, out: join(directory, 'missing.jsonl'), endpoint: 'http://example.test', model: 'mock', fetch: fetcher });
  assert.deepEqual({ written: noCandidates.written, review: noCandidates.review }, { written: 3, review: 1 });
});
