#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REQUIRED_PROVENANCE = ['fact_id', 'source_hash', 'pass', 'prompt_hash', 'model', 'prompt_version'];
const STATUSES = ['unanimous', 'review', 'reject', 'incomplete'];
const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0;
const validFactId = value => isNonEmptyString(value) || (typeof value === 'number' && Number.isFinite(value));
/** Only the producer selected field or explicit legacy value is a vote. */
function getLabelValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (typeof value.selected === 'boolean') return value.selected;
  if (typeof value.value === 'boolean') return value.value;
  return undefined;
}
const getGoldValue = value => typeof value === 'boolean' ? value : getLabelValue(value);
const provenanceKey = row => [row.fact_id, row.source_hash, row.model, row.prompt_version, row.pass].join('\u0000');
const isSuccess = row => !Object.hasOwn(row, 'error');
const stableRank = (item, seed) => createHash('sha256').update(`${seed}\u0000${item.fact_id}\u0000${item.source_hash}`).digest('hex');

export function calculateWilsonLower(tp, fp, z = 1.959964) {
  const n = tp + fp;
  if (n === 0) return 0;
  const p = tp / n; const z2 = z * z;
  const lower = (p + z2 / (2 * n) - z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return Math.max(0, Number(lower.toFixed(6)));
}

/** Reads JSONL and rejects malformed provenance before aggregation. */
export function readVotes(text) {
  if (typeof text !== 'string') throw new Error('readVotes expects a string input');
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map((line, index) => {
    let row;
    try { row = JSON.parse(line); } catch (error) { throw new Error(`Malformed JSON on line ${index + 1}: ${error.message}`); }
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`Malformed provenance on line ${index + 1}: entry must be an object`);
    for (const field of REQUIRED_PROVENANCE) if (!Object.hasOwn(row, field)) throw new Error(`Malformed provenance on line ${index + 1}: missing required field '${field}'`);
    if (!validFactId(row.fact_id)) throw new Error(`Malformed provenance on line ${index + 1}: 'fact_id' must be a non-empty string or finite number`);
    for (const field of ['source_hash', 'prompt_hash', 'model', 'prompt_version']) if (!isNonEmptyString(row[field])) throw new Error(`Malformed provenance on line ${index + 1}: '${field}' must be a non-empty string`);
    if (!Number.isInteger(row.pass) || row.pass < 1 || row.pass > 3) throw new Error(`Malformed provenance on line ${index + 1}: 'pass' must be integer 1, 2, or 3`);
    if (Object.hasOwn(row, 'error')) {
      if (!(isNonEmptyString(row.error) || isNonEmptyString(row.error?.message))) throw new Error(`Malformed provenance on line ${index + 1}: 'error' must contain a non-empty message`);
    } else if (!row.labels || typeof row.labels !== 'object' || Array.isArray(row.labels)) {
      throw new Error(`Malformed provenance on line ${index + 1}: successful row 'labels' must be an object`);
    }
    return row;
  });
}

export function voteEntropy(values) {
  if (!Array.isArray(values)) return 0;
  const bools = values.map(value => typeof value === 'boolean' ? value : getLabelValue(value)).filter(value => typeof value === 'boolean');
  if (bools.length === 0) return 0;
  const p = bools.filter(Boolean).length / bools.length;
  return p === 0 || p === 1 ? 0 : Number((-(p * Math.log2(p) + (1 - p) * Math.log2(1 - p))).toFixed(6));
}

/** Aggregates synthetic prompt consistency; one model remains one annotator. */
export function aggregateVotes(rows) {
  if (!Array.isArray(rows)) throw new Error('aggregateVotes expects an array of vote rows');
  const byFact = new Map();
  for (const row of rows) { const id = String(row.fact_id); if (!byFact.has(id)) byFact.set(id, []); byFact.get(id).push(row); }
  return [...byFact.entries()].map(([factId, factRows]) => {
    if (new Set(factRows.map(row => row.source_hash)).size !== 1) throw new Error(`Source hash mismatch for fact_id '${factId}'`);
    const successes = factRows.filter(isSuccess); const successByKey = new Map();
    for (const row of successes) { const key = provenanceKey(row); if (!successByKey.has(key)) successByKey.set(key, []); successByKey.get(key).push(row); }
    const duplicateSuccess = [...successByKey.values()].some(group => group.length > 1);
    const labelNames = new Set(successes.flatMap(row => Object.keys(row.labels ?? {})));
    const labels = {};
    for (const labelName of labelNames) {
      const passes = [1, 2, 3].map(pass => successes.filter(row => row.pass === pass));
      const values = passes.map(group => group.length === 1 ? getLabelValue(group[0].labels?.[labelName]) : undefined);
      const known = values.filter(value => typeof value === 'boolean');
      const complete = !duplicateSuccess
        && new Set(successes.map(row => `${row.model}\u0000${row.prompt_version}`)).size === 1
        && passes.every(group => group.length === 1)
        && new Set(passes.flatMap(group => group.map(row => row.prompt_hash))).size === 3;
      const status = !(complete && known.length === 3) ? 'incomplete' : known.every(Boolean) ? 'unanimous' : known.some(Boolean) ? 'review' : 'reject';
      labels[labelName] = { positive_votes: known.filter(Boolean).length, negative_votes: known.filter(value => !value).length, total_votes: known.length, ratio: known.length ? Number((known.filter(Boolean).length / known.length).toFixed(4)) : 0, entropy: voteEntropy(values.map(selected => ({ selected }))), status };
    }
    const statuses = Object.values(labels).map(label => label.status);
    const status = successes.length === 0 || statuses.includes('incomplete') ? 'incomplete' : statuses.includes('review') ? 'review' : statuses.includes('unanimous') ? 'unanimous' : 'reject';
    return { fact_id: factId, source_hash: factRows[0].source_hash, total_rows: factRows.length, successful_rows: successes.length, independent_annotators_count: 1, models: [...new Set(factRows.map(row => row.model))], status, labels };
  });
}

/** Hash-seeded audit sample. Mandatory per-label strata are never truncated. */
export function stratifiedAuditSample(aggregates, options = {}) {
  if (!Array.isArray(aggregates)) return { sample: [], strataCounts: {} };
  const sampleSize = options.sampleSize ?? 10; const seed = options.seed ?? 'aggregate-label-votes-v1';
  const quota = (value, fallback) => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
  const positiveQuota = quota(options.perLabelPositiveQuota, 35); const negativeQuota = quota(options.perLabelNegativeQuota, 35);
  const selected = new Set(); const sample = []; const strataCounts = {};
  const ordered = items => [...items].sort((a, b) => stableRank(a, seed).localeCompare(stableRank(b, seed)));
  const add = (item, reason) => {
    const id = String(item.fact_id);
    if (!selected.has(id)) { selected.add(id); sample.push({ ...item, audit_reasons: [reason] }); }
    else { const existing = sample.find(candidate => String(candidate.fact_id) === id); if (!existing.audit_reasons.includes(reason)) existing.audit_reasons.push(reason); }
    strataCounts[reason] = (strataCounts[reason] ?? 0) + 1;
  };
  for (const item of ordered(aggregates.filter(item => item.status === 'review' || Object.values(item.labels ?? {}).some(label => label.status === 'review')))) add(item, 'disagreement');
  const labelNames = new Set(aggregates.flatMap(item => Object.keys(item.labels ?? {})));
  for (const label of [...labelNames].sort()) {
    for (const item of ordered(aggregates.filter(candidate => candidate.labels?.[label]?.status === 'unanimous')).slice(0, positiveQuota)) add(item, `${label}:unanimous_positive`);
    for (const item of ordered(aggregates.filter(candidate => candidate.labels?.[label]?.status === 'reject')).slice(0, negativeQuota)) add(item, `${label}:reject_negative`);
  }
  for (const item of ordered(aggregates.filter(item => item.status === 'incomplete'))) { if (sample.length >= sampleSize) break; add(item, 'incomplete'); }
  for (const item of ordered(aggregates.filter(item => item.status === 'unanimous'))) { if (sample.length >= sampleSize) break; add(item, 'unanimous_deterministic'); }
  for (const item of ordered(aggregates)) { if (sample.length >= sampleSize) break; add(item, 'deterministic_fill'); }
  return { sample, strataCounts };
}

/** Returns per-label gold metrics. There is deliberately no pooled gate metric. */
export function evaluateAgainstGold(aggregates, gold) {
  const goldMap = new Map();
  const entries = Array.isArray(gold) ? gold.map(item => [item?.fact_id, item?.labels ?? {}]) : Object.entries(gold ?? {}).map(([id, value]) => [id, value?.labels ?? value]);
  for (const [id, labels] of entries) if (id !== undefined) goldMap.set(String(id), labels ?? {});
  const aggregateMap = new Map((aggregates ?? []).map(item => [String(item.fact_id), item]));
  const names = new Set([...goldMap.values()].flatMap(labels => Object.keys(labels ?? {}))); for (const item of aggregates ?? []) for (const name of Object.keys(item.labels ?? {})) names.add(name);
  const per_label = {};
  for (const label of names) {
    let tp = 0, fp = 0, fn = 0, tn = 0;
    for (const [id, goldLabels] of goldMap) { const actual = getGoldValue(goldLabels[label]) === true; const predicted = aggregateMap.get(id)?.labels?.[label]?.status === 'unanimous'; if (predicted && actual) tp++; else if (predicted) fp++; else if (actual) fn++; else tn++; }
    const positives = tp + fp; const precision = positives ? tp / positives : 0; const recall = tp + fn ? tp / (tp + fn) : 0;
    per_label[label] = { tp, fp, fn, tn, evaluated_predicted_positives: positives, precision: Number(precision.toFixed(4)), recall: Number(recall.toFixed(4)), f1: Number((precision + recall ? 2 * precision * recall / (precision + recall) : 0).toFixed(4)), wilson_lower: calculateWilsonLower(tp, fp) };
  }
  return { per_label };
}

/** Gates each label independently; only burn labels can become auto-soft-delete candidates. */
export function decideGate(metrics, policy = {}) {
  const minPrecision = policy.minPrecision ?? 0.98; const minWilsonLower = policy.minWilsonLower ?? 0.90; const minPredictedPositives = policy.minPredictedPositives ?? 35;
  const configuredBurnLabels = policy.burnLabels ? new Set(policy.burnLabels) : null; const per_label = {};
  for (const [label, metric] of Object.entries(metrics?.per_label ?? {})) {
    const burn = configuredBurnLabels ? configuredBurnLabels.has(label) : label.startsWith('BURN_');
    const checks = { empirical_precision: { pass: metric.precision >= minPrecision, actual: metric.precision, required: minPrecision }, wilson_lower: { pass: metric.wilson_lower >= minWilsonLower, actual: metric.wilson_lower, required: minWilsonLower }, evaluated_predicted_positives: { pass: metric.evaluated_predicted_positives >= minPredictedPositives, actual: metric.evaluated_predicted_positives, required: minPredictedPositives }, burn_label: { pass: burn, actual: burn, required: true }, unanimous_only: { pass: true, actual: true, required: true } };
    const pass = Object.values(checks).every(check => check.pass); per_label[label] = { pass, gate: pass ? 'auto-soft-delete' : 'review', blocked: !pass, checks };
  }
  return { per_label, auto_soft_delete_labels: Object.entries(per_label).filter(([, gate]) => gate.pass).map(([label]) => label) };
}

function parseCliArgs(argv) { const args = {}; for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { const key = argv[i].slice(2); args[key] = argv[i + 1]?.startsWith('--') || !argv[i + 1] ? true : argv[++i]; } return args; }
async function main() {
  const args = parseCliArgs(process.argv.slice(2)); if (![args.votes, args['out-summary'], args['out-review']].every(value => typeof value === 'string') || args.policy === true || args.gold === true) throw new Error('Usage: aggregate-label-votes.mjs --votes <file> --out-summary <file> --out-review <file> [--policy <file|json>] [--gold <file>]');
  const rows = readVotes(await readFile(resolve(args.votes), 'utf8')); const policy = args.policy ? JSON.parse(args.policy.trim().startsWith('{') ? args.policy : await readFile(resolve(args.policy), 'utf8')) : {}; const aggregates = aggregateVotes(rows);
  const names = new Set(aggregates.flatMap(item => Object.keys(item.labels)));
  const evaluation = args.gold ? evaluateAgainstGold(aggregates, JSON.parse(await readFile(resolve(args.gold), 'utf8'))) : { per_label: Object.fromEntries([...names].map(label => [label, { tp: 0, fp: 0, fn: 0, tn: 0, evaluated_predicted_positives: 0, precision: 0, recall: 0, f1: 0, wilson_lower: 0 }])) };
  const gates = decideGate(evaluation, policy);
  const per_label_counts = Object.fromEntries([...names].map(label => [label, Object.fromEntries(STATUSES.map(status => [status, aggregates.filter(item => item.labels[label]?.status === status).length]))]));
  const summary = { total_facts: aggregates.length, per_label_counts, gates, audit_sample_count: stratifiedAuditSample(aggregates, policy.auditOptions).sample.length, evaluation, aggregates };
  await writeFile(resolve(args['out-summary']), JSON.stringify(summary, null, 2), 'utf8'); const review = aggregates.filter(item => item.status === 'review' || item.status === 'incomplete').map(JSON.stringify); await writeFile(resolve(args['out-review']), review.length ? `${review.join('\n')}\n` : '', 'utf8');
}
const isMain = process.argv[1] && (fileURLToPath(import.meta.url) === resolve(process.argv[1]) || process.argv[1].endsWith('aggregate-label-votes.mjs'));
if (isMain) main().catch(error => { console.error(`Error: ${error.message}`); process.exit(1); });
