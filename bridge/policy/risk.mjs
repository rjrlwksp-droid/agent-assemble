export function classifyRisk(files) {
  const list = Array.isArray(files) ? files : [];
  const HIGH_EXACT = new Set(['aa-impl.mjs', 'aa-mcp.mjs', 'package.json', 'package-lock.json']);
  const HIGH_PREFIX = ['bridge/hooks/', 'bridge/githooks/', 'bridge/charter/', 'bridge/tools/', 'bridge/policy/', 'grader/', 'adapters/', 'config/', 'infra/', 'deploy/', '.github/', '.gitlab/', 'ci/'];
  const HIGH_PATH = /(^|\/)(auth|secret|secrets|credential|credentials|security|\.env)(\/|\.|$)/i;
  const HIGH_FILE = /(^|\/)(dockerfile|docker-compose[^/]*|[^/]+\.tf)$/i;
  const HIGH_CHARTER = /^(AGENTS|CLAUDE|GEMINI)\.md$/i;
  const isHigh = f => HIGH_EXACT.has(f) || HIGH_PREFIX.some(p => f.startsWith(p)) || HIGH_PATH.test(f) || HIGH_FILE.test(f) || HIGH_CHARTER.test(f);
  if (list.some(isHigh)) return 'HIGH';
  const isLowEligible = f => /^docs\/.+\.(md|txt|svg|png|jpg|jpeg|webp)$/i.test(f)
    || /(^|\/)(README|CHANGELOG|LICENSE)(\.(md|txt))?$/i.test(f)
    || /^(fixtures|examples)\/.+\.(md|txt|json|snap|svg|png)$/i.test(f)
    || /\.snap$/i.test(f);
  if (list.length > 0 && list.every(isLowEligible)) return 'LOW';
  return 'MEDIUM';
}
