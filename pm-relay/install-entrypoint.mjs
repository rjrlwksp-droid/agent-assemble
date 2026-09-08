import { copyFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const configPath = join(homedir(), '.config/teamcodex.json');
process.env.TEAMCLAUDE_CONFIG = configPath;
const { atomicConfigUpdate } = await import(pathToFileURL(join(homedir(), 'teamcodex-aa/src/config.js')));
const before = JSON.parse(readFileSync(configPath, 'utf8'));
copyFileSync(configPath, join(root, '.pm-relay', `teamcodex.config.before-${Date.now()}.json`));
await atomicConfigUpdate(config => {
  config.aaPmRelayModule = join(root, 'pm-relay/proxy.mjs');
  config.aaPmRelayStateDir = join(root, '.pm-relay');
});
const after = JSON.parse(readFileSync(configPath, 'utf8'));
if (JSON.stringify(before.accounts) !== JSON.stringify(after.accounts)) throw new Error('Account configuration changed; inspect backup before proceeding');
console.log(JSON.stringify({ entrypoint_configured: true, accounts_unchanged: true, requires_idle_worker_reload: true }));
