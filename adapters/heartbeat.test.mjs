import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runProc } from './agy.mjs';

const silentChild = (file, touch) => `
  const fs = require('node:fs');
  const file = ${JSON.stringify(file)};
  ${touch ? "setInterval(() => { const now = new Date(); fs.utimesSync(file, now, now); }, 1000);" : ''}
  setTimeout(() => process.exit(0), 6000);
`;

function runSilentChild(watchDir, touch) {
  return runProc(process.execPath, ['-e', silentChild(join(watchDir, 'activity'), touch)], {
    cwd: watchDir,
    env: process.env,
    wallMs: 10_000,
    idleMs: 3_000,
    ...(touch ? { watchDir } : {}),
  });
}

test('watchDir activity keeps a silent child alive', async () => {
  const watchDir = mkdtempSync(join(tmpdir(), 'aa-heartbeat-'));
  writeFileSync(join(watchDir, 'activity'), '');
  try {
    const result = await runSilentChild(watchDir, true);
    assert.equal(result.idleTimedOut, false);
    assert.equal(result.code, 0);
  } finally {
    rmSync(watchDir, { recursive: true, force: true });
  }
});

test('a silent child without filesystem activity idles out', async () => {
  const watchDir = mkdtempSync(join(tmpdir(), 'aa-heartbeat-'));
  try {
    const result = await runSilentChild(watchDir, false);
    assert.equal(result.idleTimedOut, true);
  } finally {
    rmSync(watchDir, { recursive: true, force: true });
  }
});
