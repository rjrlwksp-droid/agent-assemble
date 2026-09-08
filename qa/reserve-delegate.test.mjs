// Replaces obsolete coder-pipeline tests: Reserve must never dispatch a task.
import test from 'node:test';
import assert from 'node:assert/strict';
import { reserve_delegate, reserve_relay } from '../aa-mcp.mjs';
test('legacy and current MCP aliases refuse task dispatch without rewriting input', async () => {
  const args = { task: '  원문\r\n그대로  ', cwd: process.cwd(), session_id: 'compat-test' };
  for (const run of [reserve_delegate, reserve_relay]) {
    const result = await run(args);
    assert.match(result.error, /Task dispatch is disabled/);
    assert.equal(args.task, '  원문\r\n그대로  ');
  }
});
