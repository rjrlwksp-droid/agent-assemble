import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReviewFindings } from '../aa-impl.mjs';
import { AGY_PRINT_TIMEOUT, buildAgyArgv, classifyAgy, normalizeAgyEffort, parseAgyStreamJson } from '../adapters/agy.mjs';

const tier = { cliModel: 'GPT-4o', effort: 'high' };
const worktree = 'C:/worktree';
const prompt = 'Review changes';
const commonArgs = ['--add-dir', worktree, '--model', tier.cliModel, '--print-timeout', AGY_PRINT_TIMEOUT, '-p', prompt];

test('agy argv preserves legacy permissions, flag order and effort cap', () => {
  const expected = ['--dangerously-skip-permissions', ...commonArgs, '--effort', 'medium'];
  assert.deepEqual(buildAgyArgv(tier, prompt, worktree), expected);
  assert.deepEqual(buildAgyArgv({ ...tier, allow_uncapped_effort: true }, prompt, worktree, {}), expected);
  assert.deepEqual(buildAgyArgv({ cliModel: tier.cliModel }, prompt, worktree), ['--dangerously-skip-permissions', ...commonArgs]);
});

test('agy review and explicit plan use sandbox permissions and preserve schema/settings', () => {
  const schema = { type: 'object' };
  const settings = { modelProvider: 'gemini', permissions: { allow: ['run_command'], deny: ['custom_tool'] } };
  const reviewSettings = {
    ...settings,
    permissions: {
      ...settings.permissions,
      deny: ['custom_tool', 'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'notebook_edit'],
    },
  };
  assert.deepEqual(buildAgyArgv(tier, prompt, worktree, {
    reviewMode: true, outputFormat: 'stream-json', jsonSchema: schema, settings, allowUncappedEffort: true,
  }), [
    '--dangerously-skip-permissions', '--sandbox', '--disable-slash-commands', '--output-format', 'stream-json',
    '--json-schema', JSON.stringify(schema), '--settings', JSON.stringify(reviewSettings),
    ...commonArgs, '--effort', 'high',
  ]);
  assert.deepEqual(buildAgyArgv(tier, prompt, worktree, { reviewMode: true, mode: 'plan' }), [
    '--mode', 'plan', '--sandbox', ...commonArgs, '--effort', 'medium',
  ]);
  for (const [input, expected] of [
    [JSON.stringify(settings), JSON.stringify(reviewSettings)],
    ['/tmp/custom-settings.json', '/tmp/custom-settings.json'],
  ]) {
    const args = buildAgyArgv(tier, prompt, worktree, { reviewMode: true, settings: input });
    assert.equal(args[args.indexOf('--settings') + 1], expected);
  }
  assert.deepEqual(buildAgyArgv(tier, prompt, worktree, {
    sandbox: true, disableSlashCommands: true, outputFormat: 'text', jsonSchema: 'schema', settings: 'settings',
  }), [
    '--sandbox', '--disable-slash-commands', '--output-format', 'text',
    '--json-schema', 'schema', '--settings', 'settings', ...commonArgs, '--effort', 'medium',
  ]);
  assert.deepEqual(buildAgyArgv({ ...tier, effort: 'max' }, prompt, worktree, {
    outputFormat: 'stream-json', allowUncappedEffort: true,
  }).slice(-2), ['--effort', 'max']);
});

test('agy uncapped effort is opt-in and excludes ultra', () => {
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(normalizeAgyEffort(effort, { allowUncapped: true }), effort);
  }
  assert.equal(normalizeAgyEffort('med', { allowUncapped: true }), 'medium');
  assert.equal(normalizeAgyEffort('ultra', { allowUncapped: true }), undefined);
  assert.equal(normalizeAgyEffort('ultra'), 'medium');
  assert.equal(normalizeAgyEffort('none'), undefined);
});

const ndjson = (...events) => events.map(event => JSON.stringify(event)).join('\n');

test('agy parses structured review results, metadata and ANSI-framed NDJSON', () => {
  const findings = [{
    severity: 'MEDIUM', file: 'adapter.mjs', line: 12, title: 'Missing guard',
    failure_scenario: 'A blank response is accepted.', evidence: 'The guard only checks the exit code.',
  }];
  const structuredOutput = { findings, summary: 'One finding.', verdict: 'FAIL' };
  const usage = { output_tokens: 17 };
  const raw = '\x1b[32m' + ndjson(
    { event: 'init', conversation_id: 'conversation-1' },
    { event: 'step_update', text_delta: 'Partial response' },
    { event: 'result', result: { status: 'SUCCESS', structured_output: structuredOutput, usage, response: 'Ignored' } },
  ) + '\x1b[0m';
  const parsed = parseAgyStreamJson(raw);
  assert.deepEqual(parsed, {
    recognized: true, conversationId: 'conversation-1', stepCount: 1, terminalStatus: 'SUCCESS',
    structuredOutput, responseText: `One finding.\nREVIEW_FINDINGS_JSON: ${JSON.stringify({ findings })}\nFAIL`,
    errorText: null, usage,
  });
  const review = parseReviewFindings(parsed.responseText);
  assert.equal(review.present, true);
  assert.equal(review.error, null);
  assert.deepEqual(review.findings.map(({ title }) => title), ['Missing guard']);
  assert.equal(parseAgyStreamJson(ndjson({ event: 'result', result: { structured_output: { answer: 42 } } })).responseText, '{"answer":42}');
});

test('agy joins text deltas across noise and honors a nonempty final response', () => {
  const updates = ndjson(
    { event: 'step_update', text_delta: 'First' },
    { event: 'step_update' },
    { event: 'step_update', step: { text_delta: ' second' } },
  );
  const raw = `\nnot JSON\r\nnull\n{"event":"unknown"}\n${updates}\n`;
  const parsed = parseAgyStreamJson(raw);
  assert.equal(parsed.recognized, true);
  assert.equal(parsed.responseText, 'First second');
  assert.equal(parsed.stepCount, 3);
  assert.equal(parseAgyStreamJson(raw + ndjson({ event: 'result', result: { response: 'Final' } })).responseText, 'Final');
  assert.equal(parseAgyStreamJson('human-readable output\nnull').recognized, false);
});

test('agy projects non-success terminal statuses as errors', () => {
  const event = { event: 'result', result: { status: 'ERROR', error: 'permission_denied' } };
  const parsed = parseAgyStreamJson(ndjson(event));
  assert.equal(parsed.terminalStatus, 'ERROR');
  assert.equal(parsed.errorText, 'ERROR: permission_denied');
  for (const [error, expected] of [
    [{ message: 'quota hit', code: 429 }, 'ERROR: quota hit'],
    [{ code: 429 }, 'ERROR: {"code":429}'],
  ]) {
    const result = { status: 'ERROR', error };
    assert.equal(parseAgyStreamJson(ndjson({ event: 'result', result })).errorText, expected);
  }
  assert.equal(parseAgyStreamJson(ndjson({ event: 'result', result: { status: 'ERROR' } })).errorText, 'ERROR: ERROR');
});

test('agy reports headless denials without a final response, even after streaming text', () => {
  const result = { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] };
  const update = { event: 'step_update', text_delta: 'Checking...' };
  const parsed = parseAgyStreamJson(ndjson(update, { event: 'result', result }));
  assert.equal(parsed.responseText, 'Checking...');
  assert.equal(parsed.errorText, 'ERROR: agy headless permission denied (command)');
  assert.equal(parseAgyStreamJson(ndjson({ event: 'result', result })).errorText, parsed.errorText);
  assert.equal(parseAgyStreamJson(ndjson(update, { event: 'result', result: { ...result, response: '  ' } })).errorText, parsed.errorText);
  assert.equal(parseAgyStreamJson(ndjson(update, { event: 'result', result: { ...result, response: 'Done' } })).errorText, null);
});

test('agy review exit 0 with output succeeds without diff or sentinel, but timeout wins', () => {
  const result = { code: 0, stdout: '\x1b[32mReview complete\x1b[0m' };
  const review = { reviewMode: true };
  assert.deepEqual(classifyAgy(result, { files: [] }, review), {
    verdict: 'OK', reason: 'agy review exit 0 with output', reset_hint: null,
  });
  assert.equal(classifyAgy(result, { files: [] }).verdict, 'SILENT_BAIL');
  assert.equal(classifyAgy({ ...result, idleTimedOut: true }, null, review).verdict, 'TIMEOUT');
  assert.notEqual(classifyAgy({ ...result, stdout: '\x1b[32m \x1b[0m' }, null, review).verdict, 'OK');
});
