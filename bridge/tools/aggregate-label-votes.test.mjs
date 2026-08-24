import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readVotes, aggregateVotes, voteEntropy, stratifiedAuditSample, evaluateAgainstGold, decideGate, calculateWilsonLower } from './aggregate-label-votes.mjs';
const execFileAsync = promisify(execFile);
const vote = (fact_id, pass, selected, overrides = {}) => ({ fact_id, source_hash: `source-${fact_id}`, pass, prompt_hash: `prompt-${fact_id}-${pass}`, model: 'one-model', prompt_version: 'v1', labels: { BURN_TEST: { selected, rationale: 'r', evidence_excerpt: 'e' } }, ...overrides });
const complete = (id, selected = true, overrides = {}) => [1, 2, 3].map(pass => vote(id, pass, selected, overrides));

test('producer selected=false remains false; legacy value is accepted, unknown values fail closed', () => {
  const rows = [...complete(1, false), ...complete(2, true).map(row => ({ ...row, labels: { BURN_TEST: { value: true } } })), ...complete(3, true).map((row, i) => i === 1 ? ({ ...row, labels: { BURN_TEST: { selected: 'true' } } }) : row)];
  const [negative, legacy, unknown] = aggregateVotes(rows); assert.equal(negative.labels.BURN_TEST.status, 'reject'); assert.equal(negative.labels.BURN_TEST.negative_votes, 3); assert.equal(legacy.labels.BURN_TEST.status, 'unanimous'); assert.equal(unknown.labels.BURN_TEST.status, 'incomplete');
});
test('voteEntropy accepts primitive booleans', () => { assert.equal(voteEntropy([true, false]), 1); });
test('strict provenance types reject missing prompt version and invalid pass', () => { const missing = vote(1, 1, true); delete missing.prompt_version; assert.throws(() => readVotes(JSON.stringify(missing)), /prompt_version/); assert.throws(() => readVotes(JSON.stringify(vote(1, 4, true))), /pass/); });
test('producer error objects and boolean gold labels are accepted explicitly', () => { const errorRow = { ...vote(1, 1, true), error: { message: 'timeout' } }; delete errorRow.labels; assert.equal(readVotes(JSON.stringify(errorRow)).length, 1); const metrics = evaluateAgainstGold([{ fact_id: '1', labels: { BURN_TEST: { status: 'unanimous' } } }], [{ fact_id: '1', labels: { BURN_TEST: true } }]); assert.equal(metrics.per_label.BURN_TEST.tp, 1); });
test('same-model three passes are one independent annotator and three distinct prompt variants are required', () => { assert.equal(aggregateVotes(complete(1))[0].independent_annotators_count, 1); assert.equal(aggregateVotes(complete(2).map(row => ({ ...row, prompt_hash: 'same' })))[0].labels.BURN_TEST.status, 'incomplete'); assert.equal(aggregateVotes(complete(3).map((row, i) => ({ ...row, model: `different-${i}` })))[0].labels.BURN_TEST.status, 'incomplete'); });
test('duplicate success, missing pass, and error-only provenance are blocked; historical error then success is allowed', () => {
  assert.equal(aggregateVotes([...complete(1), vote(1, 1, true)])[0].labels.BURN_TEST.status, 'incomplete'); assert.equal(aggregateVotes(complete(2).filter(row => row.pass !== 3))[0].labels.BURN_TEST.status, 'incomplete');
  const errors = [1, 2, 3].map(pass => ({ ...vote(3, pass, true), error: 'timeout', labels: undefined })); assert.equal(aggregateVotes(errors)[0].status, 'incomplete');
  assert.equal(aggregateVotes([...complete(4), { ...vote(4, 2, true), error: 'timeout', labels: undefined }])[0].labels.BURN_TEST.status, 'unanimous');
});
test('audit keeps every mandatory per-label stratum beyond sampleSize, deduplicates facts, and preserves all reasons', () => {
  const data = [
    { fact_id: 'disagree', source_hash: 'd', status: 'review', labels: { LABEL_A: { status: 'review' }, LABEL_B: { status: 'review' } } },
    { fact_id: 'overlap', source_hash: 'o', status: 'unanimous', labels: { LABEL_A: { status: 'unanimous' }, LABEL_B: { status: 'reject' } } },
    { fact_id: 'a-positive', source_hash: 'ap', status: 'unanimous', labels: { LABEL_A: { status: 'unanimous' }, LABEL_B: { status: 'unanimous' } } },
    { fact_id: 'a-negative', source_hash: 'an', status: 'reject', labels: { LABEL_A: { status: 'reject' }, LABEL_B: { status: 'reject' } } },
    { fact_id: 'a-negative-2', source_hash: 'an2', status: 'reject', labels: { LABEL_A: { status: 'reject' }, LABEL_B: { status: 'reject' } } },
    { fact_id: 'b-positive', source_hash: 'bp', status: 'unanimous', labels: { LABEL_A: { status: 'reject' }, LABEL_B: { status: 'unanimous' } } },
    { fact_id: 'b-negative', source_hash: 'bn', status: 'reject', labels: { LABEL_A: { status: 'unanimous' }, LABEL_B: { status: 'reject' } } }
  ];
  const first = stratifiedAuditSample(data, { sampleSize: 1, seed: 'fixed' });
  assert.deepEqual(first, stratifiedAuditSample(data, { sampleSize: 1, seed: 'fixed' }));
  assert.ok(first.sample.length > 1);
  assert.ok(first.sample.some(item => item.fact_id === 'disagree'));
  assert.equal(first.sample.filter(item => item.fact_id === 'overlap').length, 1);
  assert.deepEqual(first.sample.find(item => item.fact_id === 'overlap').audit_reasons, ['LABEL_A:unanimous_positive', 'LABEL_B:reject_negative']);
  for (const [label, positiveStatus, negativeStatus] of [['LABEL_A', 'unanimous', 'reject'], ['LABEL_B', 'unanimous', 'reject']]) {
    for (const status of [positiveStatus, negativeStatus]) {
      const population = data.filter(item => item.labels[label].status === status).length;
      const selected = first.sample.filter(item => item.labels[label].status === status).length;
      assert.equal(selected, population);
    }
  }
});
test('audit accepts per-label positive and negative quotas', () => {
  const data = [
    ...['p1', 'p2', 'p3'].map(fact_id => ({ fact_id, source_hash: fact_id, status: 'unanimous', labels: { LABEL_A: { status: 'unanimous' } } })),
    ...['n1', 'n2', 'n3'].map(fact_id => ({ fact_id, source_hash: fact_id, status: 'reject', labels: { LABEL_A: { status: 'reject' } } }))
  ];
  const result = stratifiedAuditSample(data, { sampleSize: 1, seed: 'fixed', perLabelPositiveQuota: 1, perLabelNegativeQuota: 1 });
  assert.equal(result.sample.filter(item => item.labels.LABEL_A.status === 'unanimous').length, 1);
  assert.equal(result.sample.filter(item => item.labels.LABEL_A.status === 'reject').length, 1);
  assert.equal(result.sample.length, 2);
});
test('per-label gate passes 35/35 burn label while another label fails without pooled approval', () => {
  const gold = []; const aggregates = []; for (let i = 0; i < 35; i++) { gold.push({ fact_id: String(i), labels: { BURN_GOOD: true, BURN_BAD: { selected: i === 0 } } }); aggregates.push({ fact_id: String(i), labels: { BURN_GOOD: { status: 'unanimous' }, BURN_BAD: { status: i === 0 ? 'unanimous' : 'reject' } } }); }
  const metrics = evaluateAgainstGold(aggregates, gold); const gates = decideGate(metrics); assert.equal(metrics.per_label.BURN_GOOD.evaluated_predicted_positives, 35); assert.ok(calculateWilsonLower(35, 0) >= .90); assert.equal(gates.per_label.BURN_GOOD.pass, true); assert.equal(gates.per_label.BURN_BAD.pass, false); assert.deepEqual(gates.auto_soft_delete_labels, ['BURN_GOOD']);
});
test('integration: CLI outputs per-label unanimous/review/reject/incomplete counts and gates', async () => { const dir = await mkdtemp(join(tmpdir(), 'vote-agg-test-')); try { const votesPath = join(dir, 'votes.jsonl'); const summaryPath = join(dir, 'summary.json'); const reviewPath = join(dir, 'review.jsonl'); await writeFile(votesPath, [...complete(1, true), ...complete(2, false), ...complete(3).map((row, i) => i === 1 ? ({ ...row, labels: { BURN_TEST: { selected: false } } }) : row), ...complete(4).filter(row => row.pass !== 3)].map(JSON.stringify).join('\n')); await assert.rejects(stat(summaryPath), { code: 'ENOENT' }); await execFileAsync('node', [join(process.cwd(), 'bridge', 'tools', 'aggregate-label-votes.mjs'), '--votes', votesPath, '--out-summary', summaryPath, '--out-review', reviewPath]); const summary = JSON.parse(await readFile(summaryPath, 'utf8')); assert.deepEqual(summary.per_label_counts.BURN_TEST, { unanimous: 1, review: 1, reject: 1, incomplete: 1 }); assert.equal(summary.gates.per_label.BURN_TEST.pass, false); } finally { await rm(dir, { recursive: true, force: true }); } });
test('CLI rejects an optional flag without its value', async () => { await assert.rejects(execFileAsync('node', [join(process.cwd(), 'bridge', 'tools', 'aggregate-label-votes.mjs'), '--votes', 'v.jsonl', '--out-summary', 's.json', '--out-review', 'r.json', '--policy']), /Usage/); });
