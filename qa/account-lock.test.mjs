import assert from 'node:assert/strict';
import test from 'node:test';
import { tryLockAccountId, unlockAccountId, shouldFailover, accountLockSnapshot } from '../aa-impl.mjs';

test('tryLockAccountId locks account_id and unlockAccountId releases lock', () => {
  const accountId = `test-account-lock-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const taskId1 = 'task-lock-1';
  const taskId2 = 'task-lock-2';

  // Acquire lock for task 1
  const locked1 = tryLockAccountId(accountId, taskId1);
  assert.equal(locked1, true, 'Task 1 should acquire lock');

  // Same task re-acquires lock successfully
  const reLocked1 = tryLockAccountId(accountId, taskId1);
  assert.equal(reLocked1, true, 'Task 1 re-acquiring lock should succeed');

  // Task 2 attempts to acquire lock while Task 1 is active (current process is alive)
  const locked2 = tryLockAccountId(accountId, taskId2);
  assert.equal(locked2, false, 'Task 2 should be rejected with ACCOUNT_LOCKED condition');

  // Release lock for Task 1
  unlockAccountId(accountId, taskId1);

  // Task 2 should now succeed
  const locked2AfterRelease = tryLockAccountId(accountId, taskId2);
  assert.equal(locked2AfterRelease, true, 'Task 2 should acquire lock after Task 1 unlocks');

  unlockAccountId(accountId, taskId2);
});

test('shouldFailover returns true for ACCOUNT_LOCKED verdict', () => {
  assert.equal(shouldFailover('ACCOUNT_LOCKED'), true);
});

test('worker lease snapshot includes a live owner until finally release', () => {
  const account = 'snapshot-' + process.pid;
  assert.equal(accountLockSnapshot()[account], undefined);
  try {
    assert.equal(tryLockAccountId(account, 'snapshot-task'), true);
    assert.equal(accountLockSnapshot()[account].alive, true);
    assert.equal(accountLockSnapshot()[account].taskId, 'worker:snapshot-task');
    unlockAccountId(account, 'wrong-owner');
    assert.equal(accountLockSnapshot()[account].alive, true);
  } finally { unlockAccountId(account, 'snapshot-task'); }
  assert.equal(accountLockSnapshot()[account], undefined);
});
