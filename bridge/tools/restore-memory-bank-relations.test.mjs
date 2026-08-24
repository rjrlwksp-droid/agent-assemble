#!/usr/bin/env node

/**
 * restore-memory-bank-relations.test.mjs
 *
 * Test suite for restore-memory-bank-relations.mjs using node:test and node:assert.
 * Verifies real schema usage, dry-run behavior, --apply safety checks, fail closed schema validation,
 * ID conflict safety, snapshot creation, snapshot immutability across re-executions, and idempotency.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const scriptPath = path.join(__dirname, 'restore-memory-bank-relations.mjs');
const tmpDir = path.join(__dirname, 'tmp_test_fixtures');

function setupFixtures() {
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true });
  }

  const backupDbPath = path.join(tmpDir, 'backup.db');
  const targetDbPath = path.join(tmpDir, 'target.db');

  // Clean old fixtures if present
  if (fs.existsSync(tmpDir)) {
    const files = fs.readdirSync(tmpDir);
    for (const file of files) {
      fs.unlinkSync(path.join(tmpDir, file));
    }
  }

  // Create Backup DB using exact real schema for ontology_relations:
  // (id TEXT PK, source_fact_id TEXT, relation_type TEXT, target_fact_id TEXT, reasoning TEXT, created_at TEXT default)
  const backupDb = new DatabaseSync(backupDbPath);
  backupDb.exec(`
    CREATE TABLE ontology_relations (
      id TEXT PRIMARY KEY,
      source_fact_id TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      target_fact_id TEXT NOT NULL,
      reasoning TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const backupInsert = backupDb.prepare(`
    INSERT INTO ontology_relations (id, source_fact_id, relation_type, target_fact_id, reasoning, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  // 1-5: Valid active-active candidates
  backupInsert.run('rel_1', 'fact_1', 'SUPPORTS', 'fact_2', 'reason 1', '2026-01-01 00:00:00');
  backupInsert.run('rel_2', 'fact_2', 'INFLUENCES', 'fact_3', 'reason 2', '2026-01-02 00:00:00');
  backupInsert.run('rel_3', 'fact_3', 'CONTRADICTS', 'fact_4', 'reason 3', '2026-01-03 00:00:00');
  backupInsert.run('rel_4', 'fact_4', 'SUPERSEDES', 'fact_5', 'reason 4', '2026-01-04 00:00:00');
  backupInsert.run('rel_5', 'fact_1', 'SUPPORTS', 'fact_5', 'reason 5', '2026-01-05 00:00:00');

  // 6: Duplicate triple in backup (different ID)
  backupInsert.run('rel_6', 'fact_1', 'SUPPORTS', 'fact_2', 'reason duplicate', '2026-01-06 00:00:00');

  // 7: Inactive endpoint
  backupInsert.run('rel_7', 'fact_1', 'SUPPORTS', 'fact_inactive', 'reason inactive', '2026-01-07 00:00:00');

  // 8: Missing endpoint
  backupInsert.run('rel_8', 'fact_1', 'SUPPORTS', 'fact_missing', 'reason missing', '2026-01-08 00:00:00');

  // 9: Invalid relation type
  backupInsert.run('rel_9', 'fact_1', 'INVALID_TYPE', 'fact_2', 'reason invalid', '2026-01-09 00:00:00');

  backupDb.close();

  // Create Target DB using exact real schema:
  // facts (id TEXT PK, is_active)
  // ontology_relations (id TEXT PK, source_fact_id TEXT, relation_type TEXT, target_fact_id TEXT, reasoning TEXT, created_at TEXT default)
  const targetDb = new DatabaseSync(targetDbPath);
  targetDb.exec(`
    CREATE TABLE facts (
      id TEXT PRIMARY KEY,
      is_active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE ontology_relations (
      id TEXT PRIMARY KEY,
      source_fact_id TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      target_fact_id TEXT NOT NULL,
      reasoning TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX idx_ontology_relations_triple
      ON ontology_relations (source_fact_id, relation_type, target_fact_id);
  `);

  const factInsert = targetDb.prepare('INSERT INTO facts (id, is_active) VALUES (?, ?)');
  factInsert.run('fact_1', 1);
  factInsert.run('fact_2', 1);
  factInsert.run('fact_3', 1);
  factInsert.run('fact_4', 1);
  factInsert.run('fact_5', 1);
  factInsert.run('fact_inactive', 0);

  targetDb.close();

  return { backupDbPath, targetDbPath };
}

function cleanupFixtures() {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function getFileHash(filePath) {
  const fileBuffer = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(fileBuffer).digest('hex');
}

function runScript(args) {
  try {
    const output = execFileSync(process.execPath, [scriptPath, ...args], {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    return { exitCode: 0, stdout: output, stderr: '' };
  } catch (err) {
    return {
      exitCode: err.status || 1,
      stdout: err.stdout ? err.stdout.toString() : '',
      stderr: err.stderr ? err.stderr.toString() : ''
    };
  }
}

test('restore-memory-bank-relations integration test suite', async (t) => {
  const { backupDbPath, targetDbPath } = setupFixtures();

  t.after(() => {
    cleanupFixtures();
  });

  await t.test('Dry-run mode does not modify target relations (0 -> 0)', () => {
    const res = runScript(['--db', targetDbPath, '--backup', backupDbPath]);
    assert.equal(res.exitCode, 0, `Expected exit 0, stderr: ${res.stderr}`);

    const json = JSON.parse(res.stdout);
    assert.equal(json.dry_run, true);
    assert.equal(json.candidates, 5);
    assert.equal(json.restored, 0);
    assert.equal(json.inactive_endpoints, 1);
    assert.equal(json.missing_endpoints, 1);
    assert.equal(json.invalid_relation_types, 1);
    assert.equal(json.duplicates, 1);

    const db = new DatabaseSync(targetDbPath);
    const count = db.prepare('SELECT COUNT(*) as c FROM ontology_relations').get().c;
    db.close();
    assert.equal(count, 0);
  });

  await t.test('--apply without --expected-candidates fails safely before writing', () => {
    const res = runScript(['--db', targetDbPath, '--backup', backupDbPath, '--apply']);
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr + res.stdout, /--expected-candidates/);

    const db = new DatabaseSync(targetDbPath);
    const count = db.prepare('SELECT COUNT(*) as c FROM ontology_relations').get().c;
    db.close();
    assert.equal(count, 0);
  });

  await t.test('--apply with candidate count mismatch fails safely before writing', () => {
    const res = runScript(['--db', targetDbPath, '--backup', backupDbPath, '--apply', '--expected-candidates', '99']);
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr + res.stdout, /mismatch/i);

    const db = new DatabaseSync(targetDbPath);
    const count = db.prepare('SELECT COUNT(*) as c FROM ontology_relations').get().c;
    db.close();
    assert.equal(count, 0);
  });

  await t.test('Incorrect schema fails closed before writing', () => {
    const invalidDbPath = path.join(tmpDir, 'invalid_schema.db');
    const db = new DatabaseSync(invalidDbPath);
    db.exec('CREATE TABLE wrong_table (id TEXT);');
    db.close();

    const res = runScript(['--db', invalidDbPath, '--backup', backupDbPath, '--apply', '--expected-candidates', '5']);
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr + res.stdout, /Required table/i);
  });

  await t.test('ID conflict fails closed before writing', () => {
    const conflictDbPath = path.join(tmpDir, 'conflict_target.db');
    const db = new DatabaseSync(conflictDbPath);
    db.exec(`
      CREATE TABLE facts (id TEXT PRIMARY KEY, is_active INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE ontology_relations (
        id TEXT PRIMARY KEY,
        source_fact_id TEXT NOT NULL,
        relation_type TEXT NOT NULL,
        target_fact_id TEXT NOT NULL,
        reasoning TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    db.prepare('INSERT INTO facts (id, is_active) VALUES (?, ?), (?, ?)').run('fact_1', 1, 'fact_2', 1);
    // Pre-insert rel_1 with a DIFFERENT triple than backup
    db.prepare(`
      INSERT INTO ontology_relations (id, source_fact_id, relation_type, target_fact_id, reasoning)
      VALUES (?, ?, ?, ?, ?)
    `).run('rel_1', 'fact_1', 'CONTRADICTS', 'fact_2', 'different triple with same ID');
    db.close();

    const res = runScript(['--db', conflictDbPath, '--backup', backupDbPath, '--apply', '--expected-candidates', '5']);
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr + res.stdout, /ID conflict/i);
  });

  let firstSnapshotPath = null;
  let firstSnapshotHash = null;

  await t.test('1st --apply inserts active-active candidates (0 -> 5), preserves id/reasoning/created_at, and creates snapshot', () => {
    const res = runScript(['--db', targetDbPath, '--backup', backupDbPath, '--apply', '--expected-candidates', '5']);
    assert.equal(res.exitCode, 0, `Expected exit 0, stderr: ${res.stderr}`);

    const json = JSON.parse(res.stdout);
    assert.equal(json.dry_run, false);
    assert.equal(json.candidates, 5);
    assert.equal(json.restored, 5);
    assert.ok(json.snapshot_path, 'Snapshot path must be returned');

    firstSnapshotPath = json.snapshot_path;
    assert.equal(fs.existsSync(firstSnapshotPath), true, 'Snapshot file must exist');
    assert.ok(fs.statSync(firstSnapshotPath).size > 0, 'Snapshot size must be > 0');

    // Record 1st snapshot hash for immutability check
    firstSnapshotHash = getFileHash(firstSnapshotPath);

    // Verify relations in target DB and preserved columns
    const db = new DatabaseSync(targetDbPath);
    const count = db.prepare('SELECT COUNT(*) as c FROM ontology_relations').get().c;
    assert.equal(count, 5);

    const rel1 = db.prepare('SELECT * FROM ontology_relations WHERE id = ?').get('rel_1');
    assert.ok(rel1);
    assert.equal(rel1.source_fact_id, 'fact_1');
    assert.equal(rel1.relation_type, 'SUPPORTS');
    assert.equal(rel1.target_fact_id, 'fact_2');
    assert.equal(rel1.reasoning, 'reason 1');
    assert.equal(rel1.created_at, '2026-01-01 00:00:00');

    db.close();
  });

  await t.test('2nd --apply is idempotent (5 -> 5, restored: 0), creates unique snapshot, and leaves 1st snapshot hash immutable', () => {
    const res = runScript(['--db', targetDbPath, '--backup', backupDbPath, '--apply', '--expected-candidates', '5']);
    assert.equal(res.exitCode, 0, `Expected exit 0, stderr: ${res.stderr}`);

    const json = JSON.parse(res.stdout);
    assert.equal(json.dry_run, false);
    assert.equal(json.candidates, 5);
    assert.equal(json.restored, 0);
    assert.equal(json.duplicates, 6);
    assert.ok(json.snapshot_path, 'Second snapshot path must be returned');

    const secondSnapshotPath = json.snapshot_path;
    assert.notEqual(firstSnapshotPath, secondSnapshotPath, 'Snapshot paths must be different across runs');
    assert.equal(fs.existsSync(secondSnapshotPath), true, 'Second snapshot file must exist');

    // Verify 1st snapshot is unmodified (hash unchanged)
    const currentFirstSnapshotHash = getFileHash(firstSnapshotPath);
    assert.equal(currentFirstSnapshotHash, firstSnapshotHash, 'First snapshot hash must be immutable');

    // Verify DB count remains 5
    const db = new DatabaseSync(targetDbPath);
    const count = db.prepare('SELECT COUNT(*) as c FROM ontology_relations').get().c;
    db.close();
    assert.equal(count, 5);
  });
});
