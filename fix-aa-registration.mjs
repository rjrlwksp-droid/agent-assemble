// DIRECT-EDIT-OK: dispatcher bootstrap fixer — repairs the delegation channel itself (circular to delegate)
// Idempotently repairs the `aa` MCP registration in ~/.claude.json.
// Run with ALL Claude Code sessions closed (the app rewrites that file on exit):
//   node fix-aa-registration.mjs
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const CFG = path.join(os.homedir(), '.claude.json');
const GOOD = { type: 'stdio', command: 'node', args: [fileURLToPath(new URL('./aa-mcp.mjs', import.meta.url)).replace(/\\/g, '/')], env: {} };

const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
cfg.mcpServers = cfg.mcpServers || {};
const cur = cfg.mcpServers.aa;
const curPath = cur && cur.args && cur.args[0];
if (curPath && fs.existsSync(curPath) && cur.command === 'node') {
  console.log('OK: aa registration already valid ->', curPath);
  process.exit(0);
}
if (!fs.existsSync(GOOD.args[0])) {
  console.error('FATAL: aa-mcp.mjs not found at', GOOD.args[0]);
  process.exit(1);
}
fs.copyFileSync(CFG, CFG + '.bak-aa-fixer');
cfg.mcpServers.aa = GOOD;
fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), 'utf8');
console.log('FIXED: aa ->', GOOD.args[0], '(was:', String(curPath), ') backup: .bak-aa-fixer');
