import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildPrompt, parseAnnotation, parseArgs, runPasses, stableHash } from './label-general-facts-v2.mjs';

const execFileAsync = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), 'label-general-facts-v2-'));
after(async () => rm(directory, { recursive: true, force: true }));

test('arguments, hashing, deterministic variants, and strict annotations without maxLength', () => {
  assert.throws(() => parseArgs([]), /required/);
  const argsInput = parseArgs(['--input', 'm.json', '--policy', 'p.json', '--out', 'o.jsonl', '--endpoint', 'http://e', '--model', 'm']);
  assert.equal(argsInput.manifest, 'm.json');

  assert.equal(stableHash({ b: 1, a: [2] }), stableHash({ a: [2], b: 1 }));
  const labels = [{ name: 'ALPHA', description: 'a' }, { name: 'BETA', description: 'b' }];
  const prompts = [0, 1, 2].map((variant) => buildPrompt({ fact: { id: 1, text: 'x' }, labels, variant }));
  const { prompt, schema } = prompts[0];
  assert.equal(new Set(prompts.map(({ promptStrategy }) => promptStrategy)).size, 3);
  assert.equal(new Set(prompts.map(({ prompt }) => stableHash(prompt))).size, 3);
  assert.ok(prompts.every(({ prompt: candidate }) => candidate.includes('one-vs-rest') && candidate.includes('not ontology domain or category assignments')));
  assert.ok(prompts[0].prompt.includes('direct-definition-one-vs-rest'));
  assert.ok(prompts[1].prompt.includes('falsification-first'));
  assert.ok(prompts[2].prompt.includes('evidence-first'));
  assert.equal('maxLength' in schema.properties.labels.properties.ALPHA.properties.rationale, false);
  assert.equal('maxLength' in schema.properties.labels.properties.ALPHA.properties.evidence_excerpt, false);
  assert.deepEqual(parseAnnotation('{"labels":{"ALPHA":{"selected":true,"rationale":"r","evidence_excerpt":"e"},"BETA":{"selected":false,"rationale":"r","evidence_excerpt":"e"}}}', labels).ALPHA.selected, true);
  assert.throws(() => parseAnnotation('{"labels":{}}', labels), /exactly match/);
});

test('unwrapped policy dict and HTTP error response handling (500 char snippet without headers/secrets)', async () => {
  let requests = 0;
  const server = createServer(async (request, response) => {
    requests += 1;
    assert.equal(request.headers['authorization'], 'Bearer test-secret-token');
    response.setHeader('content-type', 'application/json');
    response.setHeader('x-custom-secret', 'header-secret');
    response.statusCode = 400;
    response.end('Bad Request Body Content' + 'X'.repeat(600));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => server.close());

  const out = join(directory, 'error-out.jsonl');
  const result = await runPasses({
    manifestData: { facts: [{ id: 'f-1', text: 'one' }] },
    policyData: { ALPHA: 'alpha desc', BETA: 'beta desc' },
    out,
    endpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
    model: 'mock-model',
    apiKey: 'test-secret-token'
  });
  assert.equal(result.written, 3);
  assert.deepEqual(result.labels, ['ALPHA', 'BETA']);
  const rows = (await readFile(out, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(rows.length, 3);
  assert.ok(rows[0].error.message.startsWith('HTTP 400: Bad Request Body Content'));
  assert.ok(rows[0].error.message.length <= 520);
  assert.ok(!rows[0].error.message.includes('test-secret-token'));
  assert.ok(!rows[0].error.message.includes('x-custom-secret'));
  assert.ok(!rows[0].error.message.includes('header-secret'));
});

test('CLI child process execution, --resume error retry flow, exit 0, 3 success rows', async () => {
  let requestCount = 0;
  const promptHashes = new Set();
  const promptStrategies = new Set();
  const server = createServer(async (request, response) => {
    requestCount += 1;
    let body = ''; for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    assert.equal(parsed.response_format.type, 'json_schema');
    const prompt = parsed.messages[0].content;
    assert.match(prompt, /one-vs-rest/);
    promptHashes.add(stableHash(prompt));
    for (const strategy of ['direct-definition-one-vs-rest', 'falsification-first', 'evidence-first']) {
      if (prompt.includes(strategy)) promptStrategies.add(strategy);
    }
    response.setHeader('content-type', 'application/json');

    if (requestCount === 1) {
      response.statusCode = 500;
      response.end(JSON.stringify({ error: 'internal error' }));
      return;
    }

    response.statusCode = 200;
    response.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            labels: {
              ALPHA: { selected: true, rationale: 'matches', evidence_excerpt: 'one' },
              BETA: { selected: false, rationale: 'does not match', evidence_excerpt: '' }
            }
          })
        }
      }]
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => server.close());

  const manifestPath = join(directory, 'manifest.json');
  const policyPath = join(directory, 'policy.json');
  const outPath = join(directory, 'cli-out.jsonl');

  await writeFile(manifestPath, JSON.stringify({ facts: [{ id: 'f-cli-1', text: 'cli fact' }] }));
  await writeFile(policyPath, JSON.stringify({ ALPHA: 'alpha', BETA: 'beta' }));

  await assert.rejects(readFile(outPath, 'utf8'), { code: 'ENOENT' });

  const scriptPath = resolve('bridge/tools/label-general-facts-v2.mjs');
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;

  const cli1 = await execFileAsync(process.execPath, [
    scriptPath,
    '--input', manifestPath,
    '--policy', policyPath,
    '--out', outPath,
    '--endpoint', endpoint,
    '--model', 'cli-model'
  ]);
  assert.equal(cli1.stderr, '');
  const res1 = JSON.parse(cli1.stdout.trim());
  assert.equal(res1.written, 3);

  const rows1 = (await readFile(outPath, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(rows1.length, 3);
  assert.ok('error' in rows1[0]);
  assert.ok('labels' in rows1[1]);
  assert.ok('labels' in rows1[2]);

  const cli2 = await execFileAsync(process.execPath, [
    scriptPath,
    '--resume',
    '--manifest', manifestPath,
    '--policy', policyPath,
    '--out', outPath,
    '--endpoint', endpoint,
    '--model', 'cli-model'
  ]);
  assert.equal(cli2.stderr, '');
  const res2 = JSON.parse(cli2.stdout.trim());
  assert.equal(res2.written, 1);
  assert.equal(res2.skipped, 2);

  const rows2 = (await readFile(outPath, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(rows2.length, 4);

  const successRows = rows2.filter((r) => r.labels && !r.error);
  assert.equal(successRows.length, 3);
  assert.ok(successRows.every((r) => r.fact_id === 'f-cli-1' && r.labels.ALPHA.selected === true && r.labels.BETA.selected === false));
  assert.equal(promptStrategies.size, 3);
  assert.equal(promptHashes.size, 3);
  assert.equal(new Set(successRows.map((r) => r.prompt_strategy)).size, 3);
  assert.equal(new Set(successRows.map((r) => r.prompt_hash)).size, 3);
});
