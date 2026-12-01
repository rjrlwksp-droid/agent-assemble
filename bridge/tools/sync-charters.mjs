import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const AA_BEGIN = '<!-- AA:BEGIN -->';
export const AA_END = '<!-- AA:END -->';

export function syncCharterContent(existing, blockContent) {
  const block = `${AA_BEGIN}\n${String(blockContent).trimEnd()}\n${AA_END}`;
  const begin = existing.indexOf(AA_BEGIN);
  const end = begin === -1 ? -1 : existing.indexOf(AA_END, begin + AA_BEGIN.length);
  if (end !== -1) {
    return `${existing.slice(0, begin)}${block}${existing.slice(end + AA_END.length)}`;
  }
  return existing ? `${block}\n\n${existing}` : `${block}\n`;
}

export function syncCharterFile(targetPath, blockContent, { dryRun = false } = {}) {
  let existing = '';
  try {
    existing = readFileSync(targetPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const next = syncCharterContent(existing, blockContent);
  const changed = next !== existing;
  if (changed && !dryRun) {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, next, 'utf8');
  }
  return { targetPath, changed, dryRun };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      apply: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      source: { type: 'string' },
      target: { type: 'string', multiple: true },
      json: { type: 'boolean' },
    } });
    const dryRun = Boolean(values['dry-run'] || !values.apply);
    const source = values.source ?? new URL('../charter/pm-charter.md', import.meta.url);
    const targets = values.target ?? [
      join(homedir(), '.gemini', 'GEMINI.md'),
      join(homedir(), '.codex', 'AGENTS.md'),
      join(homedir(), '.claude', 'CLAUDE.md'),
    ];
    const content = readFileSync(source, 'utf8');
    const results = targets.map(target => syncCharterFile(target, content, { dryRun }));
    if (values.json) {
      console.log(JSON.stringify({ ok: true, dryRun, results }, null, 2));
    } else {
      for (const { targetPath, changed } of results) {
        console.log(`${changed ? (dryRun ? 'WOULD UPDATE' : 'UPDATED') : 'UNCHANGED'} ${targetPath}`);
      }
    }
  } catch (error) {
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: error.message }));
    else console.error(error.message);
    process.exitCode = 1;
  }
}
