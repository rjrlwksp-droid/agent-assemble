import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

// Shared across checkouts and AA_STATE. Publish an already nonempty directory
// atomically: no missing-PID window and no snapshot/check-then-dispatch grant.
export const DEFAULT_LEASE_PATH = process.env.AA_ACCOUNT_LEASE_DIR || join(homedir(), '.codex', 'aa-account-leases');
export function createAccountLeases(root = DEFAULT_LEASE_PATH) {
  const pathOf = account => join(root, 'a-' + Buffer.from(account).toString('hex'));
  function read(path) {
    let names;
    try { names = readdirSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const marker = names.find(name => /^owner-[\da-f-]+\.json$/.test(name));
    if (!marker) return null; // a reaper is removing this dead generation
    try { return { ...JSON.parse(readFileSync(join(path, marker), 'utf8')), marker }; }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  function alive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('Invalid account lease PID');
    try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
  }
  function remove(path, row) {
    // Remove only this generation's unique marker. Another reaper cannot
    // remove a replacement owner's marker or its nonempty directory.
    try { unlinkSync(join(path, row.marker)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { rmdirSync(path); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
  }
  return {
    acquire(account, owner) {
      mkdirSync(root, { recursive: true });
      const path = pathOf(account);
      const marker = 'owner-' + randomUUID() + '.json';
      const prepared = join(root, '.pending-' + randomUUID());
      mkdirSync(prepared);
      try {
        writeFileSync(join(prepared, marker), JSON.stringify({ account, owner, pid: process.pid, locked_at: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
        for (let attempt = 0; attempt < 10; attempt++) {
          try {
            const row = read(path);
            if (row) {
              if (alive(row.pid)) return row.owner === owner && row.pid === process.pid;
              remove(path, row);
            } else {
              // Recover a reaper that died after unlinking its dead marker.
              // A newly published live generation is nonempty, so cannot be removed.
              try { rmdirSync(path); } catch (error) {
                if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
              }
            }
            try { renameSync(prepared, path); return true; }
            catch (error) {
              if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'ENOENT'].includes(error.code)) throw error;
            }
          } catch (error) {
            // Windows deletion contention can deny reads/unlinks/rmdir briefly.
            // Retry from a fresh generation; access denial never grants a lease.
            if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
          }
        }
        return false; // contention or filesystem failure never permits dispatch
      } finally {
        try { unlinkSync(join(prepared, marker)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        try { rmdirSync(prepared); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    },
    release(account, owner) {
      const path = pathOf(account), row = read(path);
      if (row && row.owner === owner && row.pid === process.pid) remove(path, row);
    },
    snapshot() {
      let names;
      try { names = readdirSync(root); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
      const result = {};
      for (const name of names.filter(name => /^a-[\da-f]+$/.test(name))) {
        const row = read(join(root, name));
        if (row && alive(row.pid)) result[row.account] = { taskId: row.owner, pid: row.pid, locked_at: row.locked_at, alive: true };
      }
      return result;
    },
  };
}
