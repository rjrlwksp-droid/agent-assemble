import assert from 'node:assert/strict';
import { classifyRisk } from '../bridge/policy/risk.mjs';

const cases = [
  [['docs/a.md'], 'LOW'],
  [['docs/a.md', 'docs/sub/b.md'], 'LOW'],
  [['README.md'], 'LOW'],
  [['docs/a.md', 'src/app.ts'], 'MEDIUM'],
  [['data/values.json'], 'MEDIUM'],
  [['src/app.ts'], 'MEDIUM'],
  [[], 'MEDIUM'],
  [['package.json'], 'HIGH'],
  [['infra/config.json'], 'HIGH'],
  [['config/app.json'], 'HIGH'],
  [['aa-impl.mjs'], 'HIGH'],
  [['bridge/tools/aa-recover.mjs'], 'HIGH'],
  [['adapters/codex.mjs'], 'HIGH'],
  [['.github/workflows/ci.yml'], 'HIGH'],
  [['deploy/Dockerfile'], 'HIGH'],
  [['src/auth/login.ts'], 'HIGH'],
];

for (const [files, expected] of cases) {
  assert.equal(classifyRisk(files), expected, `${JSON.stringify(files)} should be ${expected}`);
}

console.log(`PASS ${cases.length}/${cases.length} risk-policy cases`);
