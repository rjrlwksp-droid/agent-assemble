#!/usr/bin/env node
/**
 * Triage active General memory facts.
 * General facts are determined by joining facts.ontology_category_id ->
 * ontology_categories.domain_id -> ontology_domains.name = 'General'.
 */
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export const LABELS = new Set([
  'BURN_PERSONAL_HEALTH', 'BURN_MOBILITY_VEHICLE', 'BURN_LIFE_RELATIONSHIPS',
  'REVIEW_CONSUMER_TECH', 'REVIEW_RESEARCH_EVIDENCE',
  'REVIEW_PRODUCTIVITY_AUTOMATION', 'OTHER_KEEP', 'AMBIGUOUS',
]);
const BURN = new Set(['BURN_PERSONAL_HEALTH', 'BURN_MOBILITY_VEHICLE', 'BURN_LIFE_RELATIONSHIPS']);
const DEFAULT_SHIM = 'http://127.0.0.1:8787/v1/messages';

function die(message) { const error = new Error(message); error.exitCode = 2; throw error; }
function hash(text) { return createHash('sha256').update(text).digest('hex'); }
function quoteSql(value) { return `'${String(value).replaceAll("'", "''")}'`; }
function parseArgs(argv) {
  const out = { shim: DEFAULT_SHIM, chunkSize: 25, minConfidence: 0.90 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (['--classify', '--report', '--apply-burn'].includes(flag)) { if (out.mode) die('choose exactly one mode'); out.mode = flag; continue; }
    const key = { '--db': 'db', '--out': 'out', '--manifest': 'manifest', '--shim': 'shim', '--chunk-size': 'chunkSize', '--expected-burn': 'expectedBurn', '--manifest-sha256': 'manifestSha256', '--min-confidence': 'minConfidence' }[flag];
    if (!key) die(`unknown argument: ${flag}`);
    if (++i >= argv.length) die(`missing value for ${flag}`);
    out[key] = argv[i];
  }
  if (!out.mode) die('mode required');
  if (out.chunkSize !== undefined) { out.chunkSize = Number(out.chunkSize); if (!Number.isInteger(out.chunkSize) || out.chunkSize < 1 || out.chunkSize > 100) die('chunk-size must be 1..100'); }
  if (out.minConfidence !== undefined) { out.minConfidence = Number(out.minConfidence); if (!(out.minConfidence >= 0 && out.minConfidence <= 1)) die('min-confidence must be 0..1'); }
  return out;
}
async function atomicJson(path, value) {
  const target = resolve(path); await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${randomUUID()}.tmp`;
  try { await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8'); await rename(tmp, target); }
  catch (error) { throw new Error(`atomic output failed: ${error.message}`); }
}
function readGeneral(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`
      SELECT
        f.id,
        f.category AS fact_type,
        f.ontology_category_id,
        c.name AS ontology_category_name,
        COALESCE(NULLIF(f.fact_kr, ''), f.fact) AS text,
        f.source_exchange_ids,
        f.created_at,
        f.updated_at,
        f.consolidated_count
      FROM facts f
      JOIN ontology_categories c ON c.id = f.ontology_category_id
      JOIN ontology_domains d ON d.id = c.domain_id
      WHERE f.is_active = 1 AND d.name = 'General'
      ORDER BY f.id
    `).all()
      .map((row) => ({
        id: row.id,
        fact_type: row.fact_type,
        ontology_category_id: row.ontology_category_id,
        ontology_category_name: row.ontology_category_name,
        text: row.text ?? '',
        source_exchange_ids: row.source_exchange_ids ?? null,
        created_at: row.created_at ?? null,
        updated_at: row.updated_at ?? null,
        consolidated_count: row.consolidated_count ?? null,
      }));
  } finally { db.close(); }
}
function readActiveRelations(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT r.source_fact_id, r.target_fact_id FROM ontology_relations r JOIN facts s ON s.id=r.source_fact_id JOIN facts t ON t.id=r.target_fact_id WHERE s.is_active=1 AND t.is_active=1 ORDER BY r.source_fact_id, r.target_fact_id').all();
  } finally { db.close(); }
}
function strictModelJson(text) {
  const clean = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed; try { parsed = JSON.parse(clean); } catch { die('shim returned non-JSON classification'); }
  const rows = Array.isArray(parsed) ? parsed : parsed.classifications;
  if (!Array.isArray(rows)) die('classification JSON must be an array or {classifications:[]}');
  return rows;
}
async function classifyChunk(rows, shim, attempt = 1) {
  const prompt = 'Classify each fact using exactly one allowed label. Return ONLY JSON: {"classifications":[{"id":...,"label":"...","confidence":0..1}]} with every input exactly once. Allowed labels: ' + [...LABELS].join(', ') + '. Definitions: personal health is user/family health/body/diet/exercise/history but not public-company clinical/general medical knowledge; mobility vehicle is user vehicle/bicycle ownership/driving/access/navigation/vehicle connection/theft tracking; life relationships is spouse/marriage/sex/family conflict/emotions/boundaries; consumer tech is devices/software/telecom/compatibility; research evidence is source verification/evidence/method/data availability; productivity automation is workflow/automation/spreadsheets/deployment/alerts. Facts: ' + JSON.stringify(rows.map(({ id, text }) => ({ id, text })));
  try {
    const response = await fetch(shim, { method: 'POST', signal: AbortSignal.timeout(120_000), headers: { 'content-type': 'application/json', 'x-api-key': 'dummy' }, body: JSON.stringify({ model: 'gpt-5.6-luna', max_tokens: 4096, messages: [{ role: 'user', content: prompt }] }) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    const content = Array.isArray(body.content) ? body.content.map((part) => part.text ?? '').join('') : (body.text ?? body.output_text ?? '');
    return strictModelJson(content);
  } catch (error) {
    if (attempt < 3) return classifyChunk(rows, shim, attempt + 1);
    throw new Error(`classification failed after ${attempt} attempts: ${error.message}`);
  }
}
function validateChunk(input, result) {
  const expected = new Set(input.map((x) => String(x.id))); const seen = new Set(); const byId = new Map();
  for (const row of result) {
    if (!row || !expected.has(String(row.id)) || seen.has(String(row.id))) die('model result has missing, duplicate, or unknown ID');
    if (!LABELS.has(row.label) || typeof row.confidence !== 'number' || row.confidence < 0 || row.confidence > 1) die('model result has invalid label or confidence');
    seen.add(String(row.id)); byId.set(String(row.id), { label: row.label, confidence: row.confidence });
  }
  if (seen.size !== expected.size) die('model result has missing, duplicate, or unknown ID');
  return input.map((fact) => ({ ...fact, ...byId.get(String(fact.id)) }));
}
export async function classify({ db, out, shim = DEFAULT_SHIM, chunkSize = 25 }) {
  const facts = readGeneral(db);
  if (facts.length === 0) die('no active General facts found');
  const classified = [];
  for (let i = 0; i < facts.length; i += chunkSize) classified.push(...validateChunk(facts.slice(i, i + chunkSize), await classifyChunk(facts.slice(i, i + chunkSize), shim)));
  const manifest = { version: 1, generated_at: new Date().toISOString(), db: resolve(db), input_count: facts.length, facts: classified, active_active_relations: readActiveRelations(db) };
  await atomicJson(out, manifest);
  return manifest;
}
function summary(manifest, relationCount = 0) {
  const labels = Object.fromEntries([...LABELS].map((label) => [label, 0]));
  const ontologyCategories = {}; const factTypes = {};
  for (const fact of manifest.facts) {
    if (labels[fact.label] !== undefined) labels[fact.label] += 1;
    const catName = fact.ontology_category_name ?? fact.category ?? 'unknown';
    const factType = fact.fact_type ?? fact.category ?? 'unknown';
    ontologyCategories[catName] = (ontologyCategories[catName] ?? 0) + 1;
    factTypes[factType] = (factTypes[factType] ?? 0) + 1;
  }
  const candidates = manifest.facts.filter((f) => BURN.has(f.label));
  const candidateIds = new Set(candidates.map((fact) => String(fact.id)));
  const capturedImpact = Array.isArray(manifest.active_active_relations) ? manifest.active_active_relations.filter((r) => candidateIds.has(String(r.source_fact_id)) || candidateIds.has(String(r.target_fact_id))).length : 0;
  return { input_count: manifest.facts.length, labels, categories: { ontology_categories: ontologyCategories, fact_types: factTypes }, ontology_categories: ontologyCategories, fact_types: factTypes, examples: Object.fromEntries([...LABELS].map((label) => [label, manifest.facts.find((f) => f.label === label)?.text ?? null])), burn_candidates: candidates.length, impacted_active_active_relations: capturedImpact || relationCount };
}
export async function report({ manifest }) { return summary(JSON.parse(await readFile(manifest, 'utf8'))); }
function checkManifest(manifest, active) {
  if (!Array.isArray(manifest.facts) || manifest.input_count !== manifest.facts.length) die('invalid manifest shape');
  const ids = manifest.facts.map((f) => String(f.id)); const activeIds = active.map((f) => String(f.id));
  if (new Set(ids).size !== ids.length || ids.length !== activeIds.length || ids.some((id, index) => id !== activeIds[index])) die('manifest does not exactly match active General facts');
  for (const fact of manifest.facts) if (!LABELS.has(fact.label) || typeof fact.confidence !== 'number' || fact.confidence < 0 || fact.confidence > 1) die('invalid manifest classification');
}
function activeRelationCount(db) { return db.prepare('SELECT COUNT(*) AS n FROM ontology_relations r JOIN facts s ON s.id=r.source_fact_id JOIN facts t ON t.id=r.target_fact_id WHERE s.is_active=1 AND t.is_active=1').get().n; }
async function snapshot(db, dbPath) {
  const path = `${resolve(dbPath)}.pre-burn-${Date.now()}-${randomUUID()}.sqlite`;
  db.exec(`VACUUM INTO ${quoteSql(path)}`); db.close();
  const copy = new DatabaseSync(path, { readOnly: true }); try { const integrity = copy.prepare('PRAGMA integrity_check').get().integrity_check; if (integrity !== 'ok') die(`snapshot integrity_check: ${integrity}`); } finally { copy.close(); }
  if ((await stat(path)).size < 1) die('snapshot is empty'); return path;
}
export async function applyBurn({ db: dbPath, manifest: manifestPath, expectedBurn, manifestSha256, minConfidence = 0.90 }) {
  if (!Number.isInteger(Number(expectedBurn)) || Number(expectedBurn) < 0 || !/^[a-f0-9]{64}$/i.test(manifestSha256 ?? '')) die('expected-burn and manifest-sha256 are required');
  const raw = await readFile(manifestPath, 'utf8'); if (hash(raw) !== manifestSha256.toLowerCase()) die('manifest SHA-256 mismatch');
  const manifest = JSON.parse(raw); const active = readGeneral(dbPath); checkManifest(manifest, active);
  const targets = manifest.facts.filter((f) => BURN.has(f.label) && f.confidence >= minConfidence);
  if (targets.length !== Number(expectedBurn)) die(`expected-burn mismatch: expected ${expectedBurn}, got ${targets.length}`);
  const db = new DatabaseSync(dbPath); let snapshotPath;
  try {
    const before = activeRelationCount(db); snapshotPath = await snapshot(db, dbPath);
    const writable = new DatabaseSync(dbPath); try {
      writable.exec('BEGIN IMMEDIATE');
      const update = writable.prepare(`
        UPDATE facts
        SET is_active = 0, updated_at = ?
        WHERE id = ?
          AND is_active = 1
          AND ontology_category_id IN (
            SELECT c.id
            FROM ontology_categories c
            JOIN ontology_domains d ON d.id = c.domain_id
            WHERE d.name = 'General'
          )
      `);
      const now = new Date().toISOString(); let changed = 0; for (const target of targets) changed += update.run(now, target.id).changes;
      if (changed !== targets.length) { writable.exec('ROLLBACK'); die('apply changed an unexpected number of rows'); }
      writable.exec('COMMIT');
      const after = activeRelationCount(writable); return { applied: changed, pre_active_general: active.length, post_active_general: active.length - changed, impacted_active_active_relations_before: before, impacted_active_active_relations_after: after, snapshot: snapshotPath };
    } finally { writable.close(); }
  } finally { try { db.close(); } catch {} }
}
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.mode === '--classify') { if (!args.db || !args.out) die('--classify requires --db and --out'); const manifest = await classify(args); console.log(JSON.stringify(summary(manifest))); return; }
  if (args.mode === '--report') { if (!args.manifest) die('--report requires --manifest'); console.log(JSON.stringify(await report(args))); return; }
  if (!args.db || !args.manifest) die('--apply-burn requires --db and --manifest'); console.log(JSON.stringify(await applyBurn(args)));
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch((error) => { console.error(`ERROR: ${error.message}`); process.exitCode = error.exitCode ?? 1; });
