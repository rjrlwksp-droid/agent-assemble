import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const defaultInvariantsPath = fileURLToPath(new URL('../charter/invariants.json', import.meta.url));
const defaultTargets = () => ({
  'coder-charter': fileURLToPath(new URL('../charter/coder-charter.md', import.meta.url)),
  'pm-charter': fileURLToPath(new URL('../charter/pm-charter.md', import.meta.url)),
  pm: join(homedir(), '.gemini', 'GEMINI.md'),
  'worker-codex': join(homedir(), '.codex', 'AGENTS.md'),
  'worker-claude': join(homedir(), '.claude', 'CLAUDE.md'),
});

export function checkCharterDrift({ invariantsPath = defaultInvariantsPath, targets = defaultTargets(), requireAll = false } = {}) {
  let manifestText;
  try {
    manifestText = readFileSync(invariantsPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('Invariants manifest not found');
  }
  const manifest = JSON.parse(manifestText);
  if (manifest?.version !== 1 || !Array.isArray(manifest.invariants) || !manifest.invariants.length) {
    throw new Error('Expected a version 1 manifest with at least one invariant');
  }

  const rulesByTarget = new Map();
  for (const { id, targets: targetIds, required_patterns: patterns } of manifest.invariants) {
    if (typeof id !== 'string' || !id || !Array.isArray(targetIds) || !targetIds.length ||
        targetIds.some((target) => typeof target !== 'string' || !target) ||
        !Array.isArray(patterns) || !patterns.length || patterns.some((pattern) => typeof pattern !== 'string' || !pattern)) {
      throw new Error('Expected invariant id, targets, and required_patterns');
    }
    const rule = { id, patterns: patterns.map((pattern) => new RegExp(pattern, 'imu')) };
    for (const target of targetIds) {
      if (!rulesByTarget.has(target)) rulesByTarget.set(target, []);
      rulesByTarget.get(target).push(rule);
    }
  }

  const results = [];
  for (const [target, rules] of rulesByTarget) {
    let content;
    try {
      if (Object.hasOwn(targets, target) && targets[target]) content = readFileSync(targets[target], 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (content === undefined) {
      const skipped = !requireAll && target !== 'coder-charter';
      results.push({ target, ok: skipped, skipped, reason: 'TARGET_MISSING' });
      continue;
    }
    const missing = rules.flatMap(({ id, patterns }) => patterns
      .filter((pattern) => !pattern.test(content))
      .map((pattern) => ({ invariant: id, pattern: pattern.source })));
    results.push({ target, ok: !missing.length, skipped: false, missing });
  }
  return { ok: results.every(({ ok }) => ok), targets: results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      json: { type: 'boolean' },
      invariants: { type: 'string' },
      'require-all': { type: 'boolean' },
    } });
    const result = checkCharterDrift({ invariantsPath: values.invariants, requireAll: values['require-all'] });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const { target, ok, skipped, missing, reason } of result.targets) {
        const detail = reason ?? missing.map(({ invariant, pattern }) => `${invariant}: /${pattern}/`).join('; ');
        console.log(`${skipped ? 'SKIP' : ok ? 'PASS' : 'FAIL'} ${target}${detail ? ` — ${detail}` : ''}`);
      }
    }
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: error.message }));
    else console.error(error.message);
    process.exitCode = 1;
  }
}
