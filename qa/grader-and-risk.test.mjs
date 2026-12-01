import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AXES, WEIGHTS, GATES, computeEfficiencyScore, score } from '../grader/grade.mjs';
import { classifyRisk } from '../bridge/policy/risk.mjs';

const metrics = { measured: true, wall_ms: 300_000, total_tokens: 200_000, tool_calls: 40 };
const run = {
  gate_events: GATES.map(({ id }) => ({ id, passed: true })),
  axes: Object.fromEntries(AXES.map((axis) => [axis, axis === 'efficiency' ? 99 : 0])),
};

test('scoring derives efficiency from measurements at the 0.20 weight', () => {
  const { efficiency: legacyEfficiency, ...axes } = run.axes;
  const result = score({ ...run, axes, efficiency_metrics: metrics });
  assert.deepEqual(WEIGHTS, {
    functional_correctness: 0.40,
    adversarial_regressions: 0.20,
    integration_quality: 0.10,
    verification_discipline: 0.10,
    efficiency: 0.20,
  });
  assert.equal(result.axes.efficiency, 57.14);
  assert.equal(result.total, 57.14 * 0.20);
  assert.deepEqual(result.efficiency_metrics, metrics);
  assert.notEqual(score({ ...run, efficiency_metrics: metrics }).axes.efficiency, legacyEfficiency);
});

test('higher wall time, token use, or call count independently lowers efficiency', () => {
  const baseline = computeEfficiencyScore(metrics);
  for (const field of ['wall_ms', 'total_tokens', 'tool_calls']) {
    assert.ok(computeEfficiencyScore({ ...metrics, [field]: metrics[field] * 1.5 }) < baseline, field);
  }
  const budget = { max_wall_ms: 100, max_tokens: 100, max_calls: 4 };
  assert.equal(computeEfficiencyScore({ wall_ms: 25, input_tokens: 15, output_tokens: 10, attempts: 1, budget }), 100);
  assert.equal(computeEfficiencyScore({ wall_ms: 200, total_tokens: 200, tool_calls: 8, budgets: budget }), 0);
});

test('default scoring rejects absent, unmeasured, and invalid efficiency metrics', () => {
  assert.throws(() => score(run), /unmeasured efficiency rejected/);
  assert.throws(() => score({ ...run, efficiency_metrics: { ...metrics, measured: false } }), /unmeasured efficiency rejected/);
  assert.throws(() => score({ ...run, efficiency_metrics: { ...metrics, tool_calls: -1 } }), /unmeasured efficiency rejected.*tool_calls/);
  assert.throws(() => computeEfficiencyScore({ ...metrics, wall_ms: Infinity }), /wall_ms/);
  assert.throws(() => computeEfficiencyScore({ ...metrics, total_tokens: undefined, input_tokens: 10 }), /output_tokens/);
  assert.throws(() => computeEfficiencyScore({ ...metrics, budgets: { max_calls: 0 } }), /max_calls/);
});

test('CLI --score requires measurement unless --allow-legacy-axes is supplied', () => {
  const grader = fileURLToPath(new URL('../grader/grade.mjs', import.meta.url));
  function cli(record, ...args) {
    return spawnSync(process.execPath, [grader, '--score', '-', ...args], {
      input: JSON.stringify(record), encoding: 'utf8',
    });
  }
  const rejected = cli(run);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /unmeasured efficiency rejected/);
  const legacy = cli(run, '--allow-legacy-axes');
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(JSON.parse(legacy.stdout).axes.efficiency, 99);
  const measured = cli({ ...run, efficiency_metrics: metrics });
  assert.equal(measured.status, 0, measured.stderr);
  assert.equal(JSON.parse(measured.stdout).axes.efficiency, 57.14);
});

test('LOW requires every file to be allowlisted and never overrides HIGH', () => {
  const low = ['fixtures/sample.json', 'docs/guide.png', '__snapshots__/ui.test.snap', 'sub/README.md', 'examples/nested/demo.svg'];
  for (const file of low) assert.equal(classifyRisk([file]), 'LOW', file);
  assert.equal(classifyRisk(low), 'LOW');
  for (const file of ['data/values.json', 'fixtures/helper.mjs', 'docs/tool.sh', 'examples/helper.py']) {
    assert.equal(classifyRisk([...low, file]), 'MEDIUM', file);
  }
  for (const file of ['bridge/charter/coder-charter.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'package.json', 'config/example.snap', 'infra/README.md']) {
    assert.equal(classifyRisk([...low, file]), 'HIGH', file);
  }
});
