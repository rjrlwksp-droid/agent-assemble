#!/usr/bin/env node

/**
 * restore-memory-bank-relations.mjs
 *
 * Restores memory-bank ontology relations from a backup SQLite database into target database.
 * Strict fail-closed schema checks, snapshot safety via VACUUM INTO, endpoint active-active checks,
 * relation allowlist filtering, and ID/triple conflict validation.
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_RELATION_TYPES = new Set([
  'SUPPORTS',
  'INFLUENCES',
  'CONTRADICTS',
  'SUPERSEDES'
]);

function parseArgs(args) {
  const result = {
    db: null,
    backup: null,
    apply: false,
    expectedCandidates: null
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--db=')) {
      result.db = arg.slice(5);
    } else if (arg === '--db' && i + 1 < args.length) {
      result.db = args[++i];
    } else if (arg.startsWith('--backup=')) {
      result.backup = arg.slice(9);
    } else if (arg === '--backup' && i + 1 < args.length) {
      result.backup = args[++i];
    } else if (arg === '--apply') {
      result.apply = true;
    } else if (arg.startsWith('--expected-candidates=')) {
      result.expectedCandidates = parseInt(arg.slice(22), 10);
    } else if (arg === '--expected-candidates' && i + 1 < args.length) {
      result.expectedCandidates = parseInt(args[++i], 10);
    } else if (arg.startsWith('--expect-candidates=')) {
      result.expectedCandidates = parseInt(arg.slice(20), 10);
    } else if (arg === '--expect-candidates' && i + 1 < args.length) {
      result.expectedCandidates = parseInt(args[++i], 10);
    } else if (arg.startsWith('--expected-count=')) {
      result.expectedCandidates = parseInt(arg.slice(17), 10);
    } else if (arg === '--expected-count' && i + 1 < args.length) {
      result.expectedCandidates = parseInt(args[++i], 10);
    }
  }

  return result;
}

function verifySchema(db, dbLabel, requiredTables) {
  const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  const existingTables = new Set(tableRows.map(r => r.name));

  for (const [tableName, requiredCols] of Object.entries(requiredTables)) {
    if (!existingTables.has(tableName)) {
      throw new Error(`[${dbLabel}] Required table '${tableName}' does not exist.`);
    }

    const colInfo = db.prepare(`PRAGMA table_info("${tableName}")`).all();
    const existingCols = new Set(colInfo.map(c => c.name));

    for (const col of requiredCols) {
      if (!existingCols.has(col)) {
        throw new Error(`[${dbLabel}] Table '${tableName}' is missing required column '${col}'.`);
      }
    }
  }
}

function isFactActive(val) {
  if (val === 1 || val === true) return true;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'active';
  }
  return false;
}

function exitWithError(message, dryRun = true) {
  const errSummary = {
    status: 'error',
    error: message,
    dry_run: dryRun
  };
  console.error(JSON.stringify(errSummary, null, 2));
  process.exit(1);
}

function main() {
  const cliArgs = parseArgs(process.argv.slice(2));

  if (!cliArgs.db || !cliArgs.backup) {
    exitWithError('Missing required arguments: --db and --backup must be specified.', !cliArgs.apply);
  }

  const dbPath = path.resolve(cliArgs.db);
  const backupPath = path.resolve(cliArgs.backup);

  if (!fs.existsSync(dbPath)) {
    exitWithError(`Target DB file not found: ${dbPath}`, !cliArgs.apply);
  }
  if (!fs.existsSync(backupPath)) {
    exitWithError(`Backup DB file not found: ${backupPath}`, !cliArgs.apply);
  }

  if (cliArgs.apply && (cliArgs.expectedCandidates === null || isNaN(cliArgs.expectedCandidates))) {
    exitWithError('Safety check failed: --apply requires an explicit --expected-candidates <number> argument.', true);
  }

  let backupDb;
  try {
    backupDb = new DatabaseSync(backupPath, { readOnly: true });
  } catch (err) {
    exitWithError(`Failed to open backup DB: ${err.message}`, !cliArgs.apply);
  }

  let targetDb;
  try {
    targetDb = new DatabaseSync(dbPath, cliArgs.apply ? {} : { readOnly: true });
  } catch (err) {
    try { backupDb.close(); } catch (e) {}
    exitWithError(`Failed to open target DB: ${err.message}`, !cliArgs.apply);
  }

  try {
    // Fail closed schema verification
    verifySchema(backupDb, 'Backup DB', {
      ontology_relations: ['id', 'source_fact_id', 'relation_type', 'target_fact_id', 'reasoning', 'created_at']
    });

    verifySchema(targetDb, 'Target DB', {
      facts: ['id', 'is_active'],
      ontology_relations: ['id', 'source_fact_id', 'relation_type', 'target_fact_id', 'reasoning', 'created_at']
    });

    // Load active facts status from Target DB
    const factStatusMap = new Map();
    const factRows = targetDb.prepare('SELECT id, is_active FROM facts').all();
    for (const f of factRows) {
      factStatusMap.set(String(f.id), isFactActive(f.is_active));
    }

    // Load existing target ontology_relations for conflict & deduplication checking
    const targetExistingById = new Map(); // id -> tripleKey
    const targetExistingByTriple = new Map(); // tripleKey -> id
    const targetRels = targetDb.prepare(
      'SELECT id, source_fact_id, relation_type, target_fact_id FROM ontology_relations'
    ).all();

    for (const r of targetRels) {
      const rId = String(r.id);
      const tripleKey = `${r.source_fact_id}|${String(r.relation_type).toUpperCase()}|${r.target_fact_id}`;
      targetExistingById.set(rId, tripleKey);
      targetExistingByTriple.set(tripleKey, rId);
    }

    const initialTargetCount = targetRels.length;

    // Read backup relations
    const backupRels = backupDb.prepare(
      'SELECT id, source_fact_id, relation_type, target_fact_id, reasoning, created_at FROM ontology_relations'
    ).all();

    const totalBackupRelations = backupRels.length;

    let invalidRelationTypes = 0;
    let missingEndpoints = 0;
    let inactiveEndpoints = 0;
    let backupInternalDuplicates = 0;
    let targetAlreadyExistsDuplicates = 0;

    const backupSeenById = new Map(); // id -> tripleKey
    const backupSeenByTriple = new Map(); // tripleKey -> id

    const activeActiveCandidates = [];
    const relationsToInsert = [];

    for (const rel of backupRels) {
      const relId = String(rel.id);
      const relType = String(rel.relation_type || '').trim().toUpperCase();
      const sourceId = String(rel.source_fact_id);
      const targetId = String(rel.target_fact_id);

      // Filter 1: Allowlist check
      if (!ALLOWED_RELATION_TYPES.has(relType)) {
        invalidRelationTypes++;
        continue;
      }

      // Filter 2: Endpoint check in target DB facts
      const sourceActive = factStatusMap.get(sourceId);
      const targetActive = factStatusMap.get(targetId);

      if (sourceActive === undefined || targetActive === undefined) {
        missingEndpoints++;
        continue;
      }

      if (!sourceActive || !targetActive) {
        inactiveEndpoints++;
        continue;
      }

      const tripleKey = `${sourceId}|${relType}|${targetId}`;

      // Deduplication & Conflict check within Backup DB
      if (backupSeenById.has(relId)) {
        if (backupSeenById.get(relId) === tripleKey) {
          backupInternalDuplicates++;
          continue;
        } else {
          throw new Error(`ID conflict within backup DB: ID '${relId}' is assigned to multiple distinct triples.`);
        }
      }

      if (backupSeenByTriple.has(tripleKey)) {
        backupInternalDuplicates++;
        continue;
      }

      backupSeenById.set(relId, tripleKey);
      backupSeenByTriple.set(tripleKey, relId);

      // Unique active-active candidate
      activeActiveCandidates.push(rel);

      // Check against Target DB
      if (targetExistingById.has(relId)) {
        if (targetExistingById.get(relId) === tripleKey) {
          // Already restored in target DB
          targetAlreadyExistsDuplicates++;
        } else {
          // ID exists in target DB but with a DIFFERENT triple! ID CONFLICT!
          throw new Error(`ID conflict: Target DB already contains relation ID '${relId}' with a different triple.`);
        }
      } else if (targetExistingByTriple.has(tripleKey)) {
        // Triple already exists in target DB under a different ID
        targetAlreadyExistsDuplicates++;
      } else {
        // Safe to insert
        relationsToInsert.push(rel);
      }
    }

    const candidatesCount = activeActiveCandidates.length;
    const totalDuplicates = backupInternalDuplicates + targetAlreadyExistsDuplicates;

    let candidateMatch = true;
    if (cliArgs.expectedCandidates !== null) {
      if (cliArgs.expectedCandidates !== candidatesCount) {
        candidateMatch = false;
        throw new Error(`Candidate count mismatch: expected ${cliArgs.expectedCandidates}, but calculated ${candidatesCount} unique active-active candidates.`);
      }
    }

    if (!cliArgs.apply) {
      const summary = {
        status: 'success',
        dry_run: true,
        total_backup_relations: totalBackupRelations,
        candidates: candidatesCount,
        restored: 0,
        duplicates: totalDuplicates,
        inactive_endpoints: inactiveEndpoints,
        missing_endpoints: missingEndpoints,
        invalid_relation_types: invalidRelationTypes,
        expected_candidates: cliArgs.expectedCandidates,
        candidate_match: candidateMatch,
        snapshot_path: null
      };
      console.log(JSON.stringify(summary, null, 2));
      process.exit(0);
    } else {
      // --apply mode: create SQLite VACUUM INTO pre-apply snapshot with UTC timestamp + random unique name
      const nowIso = new Date().toISOString().replace(/[:.]/g, '-');
      const randomHex = Math.random().toString(36).substring(2, 10);
      const dbDir = path.dirname(dbPath);
      const dbBase = path.basename(dbPath);
      const snapshotPath = path.join(dbDir, `${dbBase}.${nowIso}_${randomHex}.bak`);

      // Vacuum Into
      targetDb.exec(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`);

      // Verify snapshot size and integrity
      const snapStats = fs.statSync(snapshotPath);
      if (snapStats.size === 0) {
        throw new Error(`Snapshot verification failed: created file '${snapshotPath}' is 0 bytes.`);
      }

      let snapDb;
      try {
        snapDb = new DatabaseSync(snapshotPath, { readOnly: true });
        const checkRow = snapDb.prepare('PRAGMA integrity_check').get();
        if (!checkRow || checkRow.integrity_check !== 'ok') {
          throw new Error(`Snapshot integrity check failed for '${snapshotPath}'.`);
        }
      } finally {
        if (snapDb) {
          try { snapDb.close(); } catch (e) {}
        }
      }

      // Snapshot verified OK -> BEGIN IMMEDIATE
      targetDb.exec('BEGIN IMMEDIATE');
      let restoredCount = 0;
      try {
        const insertStmt = targetDb.prepare(`
          INSERT INTO ontology_relations (id, source_fact_id, relation_type, target_fact_id, reasoning, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `);

        for (const cand of relationsToInsert) {
          insertStmt.run(
            String(cand.id),
            String(cand.source_fact_id),
            String(cand.relation_type).toUpperCase(),
            String(cand.target_fact_id),
            cand.reasoning ?? null,
            cand.created_at ?? null
          );
          restoredCount++;
        }

        targetDb.exec('COMMIT');
      } catch (err) {
        try { targetDb.exec('ROLLBACK'); } catch (e) {}
        throw new Error(`Transaction failed and was rolled back: ${err.message}`);
      }

      // Post-apply validation: check inserted count and total DB count
      const postCountRow = targetDb.prepare('SELECT COUNT(*) as cnt FROM ontology_relations').get();
      const expectedTotalCount = initialTargetCount + restoredCount;
      if (postCountRow.cnt !== expectedTotalCount) {
        throw new Error(`Post-apply count verification failed: expected ${expectedTotalCount}, got ${postCountRow.cnt}.`);
      }

      const summary = {
        status: 'success',
        dry_run: false,
        total_backup_relations: totalBackupRelations,
        candidates: candidatesCount,
        restored: restoredCount,
        duplicates: totalDuplicates,
        inactive_endpoints: inactiveEndpoints,
        missing_endpoints: missingEndpoints,
        invalid_relation_types: invalidRelationTypes,
        expected_candidates: cliArgs.expectedCandidates,
        candidate_match: candidateMatch,
        snapshot_path: snapshotPath
      };
      console.log(JSON.stringify(summary, null, 2));
      process.exit(0);
    }
  } catch (err) {
    exitWithError(err.message, !cliArgs.apply);
  } finally {
    try { backupDb.close(); } catch (e) {}
    try { targetDb.close(); } catch (e) {}
  }
}

main();
