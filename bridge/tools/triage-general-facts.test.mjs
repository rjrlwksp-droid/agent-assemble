import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyBurn, classify, report, LABELS } from './triage-general-facts.mjs';

const labels = [
  'BURN_PERSONAL_HEALTH', 'BURN_MOBILITY_VEHICLE', 'BURN_LIFE_RELATIONSHIPS',
  'REVIEW_CONSUMER_TECH', 'REVIEW_RESEARCH_EVIDENCE',
  'REVIEW_PRODUCTIVITY_AUTOMATION', 'OTHER_KEEP', 'AMBIGUOUS'
];

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'triage-general-'));
  const dbPath = join(dir, 'facts.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE facts(
      id INTEGER PRIMARY KEY,
      fact TEXT,
      fact_kr TEXT,
      category TEXT,
      ontology_category_id INTEGER,
      is_active INTEGER,
      updated_at TEXT,
      created_at TEXT,
      consolidated_count INTEGER,
      source_exchange_ids TEXT
    );
    CREATE TABLE ontology_relations(source_fact_id INTEGER, target_fact_id INTEGER);
    CREATE TABLE ontology_categories(id INTEGER PRIMARY KEY, domain_id INTEGER, name TEXT);
    CREATE TABLE ontology_domains(id INTEGER PRIMARY KEY, name TEXT);
  `);

  db.prepare('INSERT INTO ontology_domains VALUES(?,?)').run(1, 'General');
  db.prepare('INSERT INTO ontology_domains VALUES(?,?)').run(2, 'Work');

  db.prepare('INSERT INTO ontology_categories VALUES(?,?,?)').run(10, 1, 'General Info');
  db.prepare('INSERT INTO ontology_categories VALUES(?,?,?)').run(20, 2, 'Work Tasks');

  const categoriesList = ['knowledge', 'preference', 'decision', 'constraint', 'pattern', 'architecture', 'knowledge', 'preference'];
  const insert = db.prepare('INSERT INTO facts VALUES(?,?,?,?,?,?,?,?,?,?)');
  labels.forEach((label, i) => {
    const factKr = i % 2 === 0 ? `한글 ${label} fact` : '';
    insert.run(i + 1, `${label} fact`, factKr, categoriesList[i], 10, 1, 'old', 'old', 1, JSON.stringify([`ex-${i + 1}`]));
  });
  // Non-General domain fact (domain_id = 2 -> Work)
  insert.run(99, 'not general fact', '업무 팩트', 'knowledge', 20, 1, 'old', 'old', 1, '["ex-99"]');

  db.prepare('INSERT INTO ontology_relations VALUES(?,?)').run(1, 4);
  db.prepare('INSERT INTO ontology_relations VALUES(?,?)').run(4, 5);
  db.close();
  return { dir, dbPath };
}

async function withShim(handler) {
  const server = (await import('node:http')).createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { url: `http://127.0.0.1:${port}/v1/messages`, close: () => new Promise((resolve) => server.close(resolve)) };
}

function dbState(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      activeGeneral: db.prepare("SELECT f.id FROM facts f JOIN ontology_categories c ON c.id=f.ontology_category_id JOIN ontology_domains d ON d.id=c.domain_id WHERE d.name='General' AND f.is_active=1 ORDER BY f.id").all().map((x) => x.id),
      factsCount: db.prepare('SELECT COUNT(*) n FROM facts').get().n,
      relationsCount: db.prepare('SELECT COUNT(*) n FROM ontology_relations').get().n,
      categoriesCount: db.prepare('SELECT COUNT(*) n FROM ontology_categories').get().n,
      domainsCount: db.prepare('SELECT COUNT(*) n FROM ontology_domains').get().n,
    };
  } finally { db.close(); }
}

async function makeManifest(env) {
  const shim = await withShim(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const facts = JSON.parse(JSON.parse(data).messages[0].content.match(/Facts: (.*)$/)[1]);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      content: [{
        text: JSON.stringify({
          classifications: facts.map((f, i) => ({
            id: f.id,
            label: labels[f.id - 1],
            confidence: i < 3 ? 0.95 : 0.5
          }))
        })
      }]
    }));
  });
  const path = join(env.dir, 'manifest.json');
  const manifest = await classify({ db: env.dbPath, out: path, shim: shim.url, chunkSize: 8 });
  await shim.close();
  return { path, manifest };
}

test('classify covers all labels, uses join for General (8 facts, non-General excluded, non-General category values ok), and report preserves category info', async (t) => {
  const env = await fixture();
  t.after(() => rm(env.dir, { recursive: true, force: true }));
  const { path, manifest } = await makeManifest(env);
  assert.equal(manifest.facts.length, 8);
  assert.deepEqual(manifest.facts.map((f) => f.id), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(new Set(manifest.facts.map((x) => x.label)), LABELS);

  // Verify manifest fact structure
  const first = manifest.facts[0];
  assert.equal(first.id, 1);
  assert.equal(first.fact_type, 'knowledge');
  assert.equal(first.ontology_category_id, 10);
  assert.equal(first.ontology_category_name, 'General Info');
  assert.equal(first.text, '한글 BURN_PERSONAL_HEALTH fact');
  assert.equal(first.source_exchange_ids, '["ex-1"]');

  // Verify text fallback when fact_kr is empty string
  const second = manifest.facts[1];
  assert.equal(second.text, 'BURN_MOBILITY_VEHICLE fact');

  const result = await report({ manifest: path });
  assert.equal(result.burn_candidates, 3);
  assert.equal(result.labels.AMBIGUOUS, 1);
  assert.equal(result.impacted_active_active_relations, 1);
  assert.equal(result.ontology_categories['General Info'], 8);
  assert.equal(result.fact_types.knowledge, 2);
});

test('classify rejects missing duplicate and unknown model IDs without final manifest', async (t) => {
  const env = await fixture();
  t.after(() => rm(env.dir, { recursive: true, force: true }));
  for (const bad of [[{ id: 1, label: labels[0], confidence: .9 }], [{ id: 1, label: labels[0], confidence: .9 }, { id: 1, label: labels[0], confidence: .9 }], [{ id: 999, label: labels[0], confidence: .9 }]]) {
    const shim = await withShim((req, res) => res.end(JSON.stringify({ content: [{ text: JSON.stringify({ classifications: bad }) }] })));
    const path = join(env.dir, `${Math.random()}.json`);
    await assert.rejects(classify({ db: env.dbPath, out: path, shim: shim.url, chunkSize: 8 }));
    await assert.rejects(stat(path));
    await shim.close();
  }
});

test('classify rejects 0 General active facts and writes no manifest (fail closed)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'triage-general-empty-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'facts.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE facts(id INTEGER PRIMARY KEY, fact TEXT, fact_kr TEXT, category TEXT, ontology_category_id INTEGER, is_active INTEGER, updated_at TEXT, created_at TEXT, consolidated_count INTEGER, source_exchange_ids TEXT);
    CREATE TABLE ontology_relations(source_fact_id INTEGER, target_fact_id INTEGER);
    CREATE TABLE ontology_categories(id INTEGER PRIMARY KEY, domain_id INTEGER, name TEXT);
    CREATE TABLE ontology_domains(id INTEGER PRIMARY KEY, name TEXT);
  `);
  db.close();

  const manifestPath = join(dir, 'manifest.json');
  await assert.rejects(classify({ db: dbPath, out: manifestPath }), /no active General facts/);
  await assert.rejects(stat(manifestPath));
});

test('apply default path writes nothing; hash/count mismatch writes 0 changes', async (t) => {
  const env = await fixture();
  t.after(() => rm(env.dir, { recursive: true, force: true }));
  const { path } = await makeManifest(env);
  const raw = await readFile(path, 'utf8');
  const before = dbState(env.dbPath);
  await assert.rejects(applyBurn({ db: env.dbPath, manifest: path }));
  assert.deepEqual(dbState(env.dbPath), before);
  await assert.rejects(applyBurn({ db: env.dbPath, manifest: path, expectedBurn: 3, manifestSha256: '0'.repeat(64) }));
  assert.deepEqual(dbState(env.dbPath), before);
  await assert.rejects(applyBurn({ db: env.dbPath, manifest: path, expectedBurn: 2, manifestSha256: createHash('sha256').update(raw).digest('hex') }));
  assert.deepEqual(dbState(env.dbPath), before);
});

test('apply only target 3 high-confidence burn labels, preserves row counts & relations, creates snapshot, and second run fails closed', async (t) => {
  const env = await fixture();
  t.after(() => rm(env.dir, { recursive: true, force: true }));
  const { path } = await makeManifest(env);
  const raw = await readFile(path, 'utf8');
  const before = dbState(env.dbPath);
  assert.equal(before.factsCount, 9);
  assert.equal(before.relationsCount, 2);
  assert.equal(before.categoriesCount, 2);
  assert.equal(before.domainsCount, 2);

  const result = await applyBurn({ db: env.dbPath, manifest: path, expectedBurn: 3, manifestSha256: createHash('sha256').update(raw).digest('hex') });
  assert.equal(result.applied, 3);
  assert.equal((await stat(result.snapshot)).size > 0, true);

  const after = dbState(env.dbPath);
  // Only target 3 facts (ids 1, 2, 3) become inactive. Active general ids are now [4, 5, 6, 7, 8].
  assert.deepEqual(after.activeGeneral, [4, 5, 6, 7, 8]);
  // Row counts for all tables are invariant (no rows deleted)
  assert.equal(after.factsCount, 9);
  assert.equal(after.relationsCount, 2);
  assert.equal(after.categoriesCount, 2);
  assert.equal(after.domainsCount, 2);

  // Second apply must fail closed
  await assert.rejects(applyBurn({ db: env.dbPath, manifest: path, expectedBurn: 3, manifestSha256: createHash('sha256').update(raw).digest('hex') }));
  assert.deepEqual(dbState(env.dbPath), after);
});
