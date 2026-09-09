// Explicit local installation: no credential import, token edits, git staging,
// checkout/reset, or unrelated workspace changes.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capTier } from '../adapters/effort-policy.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const backup = join(root, '.pm-relay', 'backups', new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(backup, { recursive: true });
let count = 0;
function save(path, text) {
  if (existsSync(path) && readFileSync(path, 'utf8') === text) return;
  if (existsSync(path)) copyFileSync(path, join(backup, `${count++}-${path.split(/[\\/]/).at(-1)}`));
  writeFileSync(path, text, { mode: 0o600 });
}
for (const path of [join(root, 'aa.config.jsonc'), join(root, 'qa/fixtures/operational-policy.fixture.jsonc')]) {
  const old = readFileSync(path, 'utf8');
  const comment = old.slice(0, old.indexOf('{'));
  const config = JSON.parse(old.slice(old.indexOf('{')));
  if (config.agents['coder-cla']?.chain?.[0]?.vendor === 'antigravity') {
    config.agents['coder-agy-cla'] = config.agents['coder-cla'];
    config.agents['coder-cla'] = config.agents['coder-sonnet'] || { role: 'worker', chain: [{ vendor: 'claude', model: 'sonnet' }] };
    delete config.agents['coder-sonnet'];
  }
  for (const def of Object.values(config.agents)) {
    if (def.delegates_to) def.delegates_to = [...new Set(def.delegates_to.map(id => id === 'coder-sonnet' ? 'coder-cla' : id))];
    if (def.chain) def.chain = def.chain.map(capTier);
  }
  if (!config.agents.pm.delegates_to.includes('coder-agy-cla')) config.agents.pm.delegates_to.push('coder-agy-cla');
  config.agents.pm.chain = ['codex-1', 'codex-2', 'codex-3', 'codex-4'].map(account_id => ({ vendor: 'codex', account_pool: 'teamcodex', account_id, model: 'gpt-6-astra', effort: 'low', max_effort: 'medium' }));
  // Fixture must stay independent of a particular machine's TeamCodex checkout.
  if (!config.teamcodex) config.agents.pm.chain = config.agents.pm.chain.map(({ account_pool, account_id, ...entry }) => entry);
  save(path, comment + JSON.stringify(config, null, 2) + '\n');
}
for (const base of ['.codex', '.codex-2', '.codex-3']) {
  const path = join(homedir(), base, 'config.toml');
  if (!existsSync(path)) continue;
  let text = readFileSync(path, 'utf8');
  text = text.replace(/^(\s*(?:model_reasoning_effort|model_reasoning_effort_max)\s*=\s*)["'](?:high|xhigh|max|ultra)["']/gm, '$1"medium"');
  if (!/^model_reasoning_effort\s*=/m.test(text)) text = 'model_reasoning_effort = "medium"\n' + text;
  text = text.replace(/enabled-reasoning-efforts\s*=\s*\[[\s\S]*?\]/g, 'enabled-reasoning-efforts = ["low", "medium"]');
  if (!text.includes('[mcp_servers.aa]')) text += `\n[mcp_servers.aa]\ncommand = "node"\nargs = [${JSON.stringify(join(root, 'aa-mcp.mjs').replaceAll('\\', '/'))}]\n`;
  save(path, text);
}
const local = join(root, '.codex/config.toml');
if (existsSync(local)) save(local, readFileSync(local, 'utf8').replace(/model_reasoning_effort\s*=\s*"(?:high|xhigh|max|ultra)"/g, 'model_reasoning_effort = "medium"'));
console.log(JSON.stringify({ configured: true, backup, ceiling: 'medium', pm_default: 'low', workers: ['coder-cla:claude/sonnet', 'coder-agy-cla:antigravity'] }));
