// bridge/tools/routing-apply.mjs — Consistency checker and applier for routing.json vs aa.config.jsonc
import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ─── JSONC Parser (No external dependencies) ──────────────────────────────────
export function parseJsonc(text) {
  let result = '', inString = false, inLineComment = false, inBlockComment = false, escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], nx = text[i + 1] || '';
    if (inLineComment) { if (ch === '\n') { inLineComment = false; result += ch; } continue; }
    if (inBlockComment) { if (ch === '*' && nx === '/') { inBlockComment = false; i++; } continue; }
    if (inString) {
      result += ch;
      if (ch === '\\') { escape = !escape; }
      else if (ch === '"' && !escape) { inString = false; escape = false; }
      else { escape = false; }
      continue;
    }
    if (ch === '"') { inString = true; result += ch; continue; }
    if (ch === '/' && nx === '/') { inLineComment = true; i++; continue; }
    if (ch === '/' && nx === '*') { inBlockComment = true; i++; continue; }
    result += ch;
  }
  return JSON.parse(result);
}

// ─── Default Path Resolution ──────────────────────────────────────────────────
function getDefaultPaths() {
  const cwd = process.cwd();
  const candidateConfig = resolve(cwd, 'aa.config.jsonc');
  const candidateRouting = resolve(cwd, 'bridge', 'routing.json');

  const configPath = existsSync(candidateConfig)
    ? candidateConfig
    : resolve(__dirname, '..', '..', 'aa.config.jsonc');

  const routingPath = existsSync(candidateRouting)
    ? candidateRouting
    : resolve(__dirname, '..', 'routing.json');

  return { configPath, routingPath };
}

// ─── Model & Vendor Matcher ───────────────────────────────────────────────────
function matchesModelSpec(actualItem, expectedVendor, expectedModel, expectedEffort, aliases = {}) {
  if (!actualItem) return false;

  // Vendor check (codex vs chatgpt alias normalization)
  const actualVendor = (actualItem.vendor || '').toLowerCase();
  let expVendor = (expectedVendor || '').toLowerCase();
  if (expVendor === 'chatgpt') expVendor = 'codex';
  const normActualVendor = actualVendor === 'chatgpt' ? 'codex' : actualVendor;

  if (expVendor && normActualVendor !== expVendor) {
    return false;
  }

  // Effort check (if expected specifies effort)
  if (expectedEffort) {
    const actualEffort = (actualItem.effort || '').toLowerCase();
    if (actualEffort !== expectedEffort.toLowerCase()) {
      return false;
    }
  }

  // Model check
  const actualModel = (actualItem.model || '').toLowerCase();
  const expModel = (expectedModel || '').toLowerCase();

  if (actualModel === expModel) {
    return true;
  }

  if (expModel.startsWith('@')) {
    const aliasObj = aliases[expectedModel] || aliases[expModel];
    if (aliasObj) {
      const family = (aliasObj.family || '').toLowerCase();
      const variant = (aliasObj.variant || '').toLowerCase();
      const level = (aliasObj.level || '').toLowerCase();

      if (family && !actualModel.includes(family)) return false;
      if (variant && !actualModel.includes(variant)) return false;
      if (level && !actualModel.includes(level)) return false;
      return true;
    }
  }

  return actualModel === expModel;
}

// ─── Violation Checker ────────────────────────────────────────────────────────
function checkViolations(config, routing) {
  const violations = [];
  const banned = routing.banned || {};

  for (const [ruleKey, ruleInfo] of Object.entries(banned)) {
    if (!ruleInfo || ruleInfo.banned !== true) continue;

    const scopeStr = (ruleInfo.scope || '').toLowerCase();
    const reason = ruleInfo.reason || ruleInfo.finding || 'Banned rule violation';

    let bannedEffort = null;
    if (ruleKey.includes('ultra')) bannedEffort = 'ultra';
    else if (ruleKey.includes('max')) bannedEffort = 'max';
    else if (ruleKey.includes('xhigh')) bannedEffort = 'xhigh';

    let bannedVendor = null;
    if (ruleKey.includes('codex') || ruleKey.includes('chatgpt')) bannedVendor = 'codex';
    else if (ruleKey.includes('claude')) bannedVendor = 'claude';

    let scopeModel = null;
    const modelMatch = scopeStr.match(/(gpt-[0-9.]+(?:-[a-z0-9]+)?)/i);
    if (modelMatch) {
      scopeModel = modelMatch[1].toLowerCase();
    }

    const agents = config.agents || {};
    for (const [agentId, agentDef] of Object.entries(agents)) {
      const chain = agentDef.chain || [];
      chain.forEach((item, index) => {
        const itemVendor = (item.vendor || '').toLowerCase();
        const normItemVendor = itemVendor === 'chatgpt' ? 'codex' : itemVendor;
        const itemEffort = (item.effort || '').toLowerCase();
        const itemModel = (item.model || '').toLowerCase();

        if (bannedVendor && normItemVendor !== bannedVendor && !itemVendor.includes(bannedVendor)) {
          return;
        }

        if (bannedEffort && itemEffort !== bannedEffort) {
          return;
        }

        if (scopeModel && !itemModel.includes(scopeModel)) {
          return;
        }

        violations.push({
          agent: agentId,
          chainIndex: index,
          rule: ruleKey,
          scope: ruleInfo.scope || null,
          item: { vendor: item.vendor, model: item.model, effort: item.effort },
          reason
        });
      });
    }
  }

  return violations;
}

// ─── Main exported checkRouting function ─────────────────────────────────────
export function checkRouting(options = {}) {
  const defaults = getDefaultPaths();
  const configPath = options.configPath || defaults.configPath;
  const routingPath = options.routingPath || defaults.routingPath;

  if (!existsSync(configPath)) {
    throw new Error(`Config file not found: ${configPath}`);
  }
  if (!existsSync(routingPath)) {
    throw new Error(`Routing file not found: ${routingPath}`);
  }

  const routingText = readFileSync(routingPath, 'utf8');
  const routing = JSON.parse(routingText);

  const configText = readFileSync(configPath, 'utf8');
  const config = parseJsonc(configText);

  const matches = [];
  const mismatches = [];

  const tiers = routing.tiers || {};
  const aliases = routing.aliases || {};
  const agents = config.agents || {};

  for (const [tierId, tier] of Object.entries(tiers)) {
    const agentId = tier.agent;
    const agentDef = agents[agentId];
    const actualChainZero = (agentDef && agentDef.chain && agentDef.chain[0]) || null;

    const expected = {
      vendor: tier.vendor,
      model: tier.model,
      ...(tier.effort ? { effort: tier.effort } : {})
    };

    if (!actualChainZero) {
      mismatches.push({
        agent: agentId,
        tier: tierId,
        expected,
        actual: null,
        reason: `Agent '${agentId}' or its chain[0] is missing in aa.config.jsonc`
      });
      continue;
    }

    const isMatch = matchesModelSpec(
      actualChainZero,
      tier.vendor,
      tier.model,
      tier.effort,
      aliases
    );

    if (isMatch) {
      matches.push({
        agent: agentId,
        tier: tierId,
        expected,
        actual: {
          vendor: actualChainZero.vendor,
          model: actualChainZero.model,
          ...(actualChainZero.effort ? { effort: actualChainZero.effort } : {})
        }
      });
    } else {
      mismatches.push({
        agent: agentId,
        tier: tierId,
        expected,
        actual: {
          vendor: actualChainZero.vendor,
          model: actualChainZero.model,
          ...(actualChainZero.effort ? { effort: actualChainZero.effort } : {})
        },
        reason: `Mismatch: model '${actualChainZero.model}' (effort '${actualChainZero.effort || 'none'}') vs tier '${tierId}' model '${tier.model}' (effort '${tier.effort || 'none'}')`
      });
    }
  }

  const violations = checkViolations(config, routing);

  return { matches, mismatches, violations };
}

// ─── JSONC Chain Replacement Helper ──────────────────────────────────────────
function updateAgentChainZeroInJsonc(content, agentId, newChainZeroObj) {
  const agentKeyPattern = new RegExp(`"${agentId}"\\s*:\\s*\\{`, 'g');
  const match = agentKeyPattern.exec(content);
  if (!match) {
    throw new Error(`Agent '${agentId}' not found in config JSONC`);
  }

  const agentStartIndex = match.index;
  const chainPattern = /"chain"\s*:\s*\[/g;
  chainPattern.lastIndex = agentStartIndex;
  const chainMatch = chainPattern.exec(content);

  if (!chainMatch) {
    throw new Error(`"chain" array for agent '${agentId}' not found in config JSONC`);
  }

  const chainArrayStart = chainMatch.index + chainMatch[0].length;
  const firstObjStart = content.indexOf('{', chainArrayStart);

  if (firstObjStart === -1) {
    throw new Error(`First chain object for agent '${agentId}' not found`);
  }

  let inString = false;
  let escape = false;
  let firstObjEnd = -1;

  for (let i = firstObjStart + 1; i < content.length; i++) {
    const ch = content[i];
    if (inString) {
      if (ch === '\\') escape = !escape;
      else if (ch === '"' && !escape) { inString = false; escape = false; }
      else escape = false;
    } else {
      if (ch === '"') inString = true;
      else if (ch === '}') {
        firstObjEnd = i;
        break;
      }
    }
  }

  if (firstObjEnd === -1) {
    throw new Error(`End of first chain object for agent '${agentId}' not found`);
  }

  const newChainStr = JSON.stringify(newChainZeroObj, null, 1).replace(/\n\s*/g, ' ');
  const updated = content.slice(0, firstObjStart) + newChainStr + content.slice(firstObjEnd + 1);

  // Validate comments preserved and syntax remains valid JSONC
  parseJsonc(updated);

  return updated;
}

// ─── Main exported applyRouting function ─────────────────────────────────────
export function applyRouting(options = {}) {
  const defaults = getDefaultPaths();
  const configPath = options.configPath || defaults.configPath;
  const routingPath = options.routingPath || defaults.routingPath;

  const backupPath = `${configPath}.bak`;
  copyFileSync(configPath, backupPath);

  let content = readFileSync(configPath, 'utf8');
  const routing = JSON.parse(readFileSync(routingPath, 'utf8'));

  const primaryTiers = {};
  for (const [tierId, tier] of Object.entries(routing.tiers || {})) {
    if (tier.agent && !primaryTiers[tier.agent]) {
      primaryTiers[tier.agent] = { tierId, ...tier };
    }
  }

  const config = parseJsonc(content);
  const updatedAgents = [];

  for (const [agentId, tier] of Object.entries(primaryTiers)) {
    const agentDef = (config.agents && config.agents[agentId]) || null;
    const actualChainZero = (agentDef && agentDef.chain && agentDef.chain[0]) || null;

    const alreadyMatches = matchesModelSpec(
      actualChainZero,
      tier.vendor,
      tier.model,
      tier.effort,
      routing.aliases || {}
    );

    if (!alreadyMatches) {
      const newChainZero = {
        vendor: tier.vendor,
        model: tier.model,
        ...(tier.effort ? { effort: tier.effort } : {})
      };

      content = updateAgentChainZeroInJsonc(content, agentId, newChainZero);
      updatedAgents.push(agentId);
    }
  }

  writeFileSync(configPath, content, 'utf8');

  return {
    applied: true,
    backupPath,
    updatedAgents
  };
}

// ─── CLI Entrypoint ──────────────────────────────────────────────────────────
function main() {
  const args = process.argv.slice(2);
  const isJson = args.includes('--json');
  const isApply = args.includes('--apply');

  let configPath = null;
  let routingPath = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config' && args[i + 1]) {
      configPath = resolve(args[i + 1]);
      i++;
    } else if (args[i] === '--routing' && args[i + 1]) {
      routingPath = resolve(args[i + 1]);
      i++;
    }
  }

  const opts = { configPath, routingPath };

  try {
    if (isApply) {
      const applyRes = applyRouting(opts);
      if (!isJson) {
        console.log(`[routing-apply] Backup created: ${applyRes.backupPath}`);
        console.log(`[routing-apply] Updated chain[0] for agents: ${applyRes.updatedAgents.join(', ')}`);
      }
    }

    const result = checkRouting(opts);

    if (isJson) {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    } else {
      console.log('=== Routing Consistency Check Results ===\n');
      console.log('Matches:');
      if (result.matches.length === 0) {
        console.log('  (none)');
      } else {
        result.matches.forEach(m => {
          console.log(`  - Tier ${m.tier} (${m.agent}): MATCH ${JSON.stringify(m.actual)}`);
        });
      }

      console.log('\nMismatches:');
      if (result.mismatches.length === 0) {
        console.log('  (none)');
      } else {
        result.mismatches.forEach(m => {
          console.log(`  - Tier ${m.tier} (${m.agent}): MISMATCH`);
          console.log(`    Expected: ${JSON.stringify(m.expected)}`);
          console.log(`    Actual:   ${JSON.stringify(m.actual)}`);
        });
      }

      console.log('\nViolations:');
      if (result.violations.length === 0) {
        console.log('  (none)');
      } else {
        result.violations.forEach(v => {
          console.log(`  - Agent ${v.agent} chain[${v.chainIndex}]: VIOLATION (${v.rule}) - ${v.reason}`);
        });
      }
    }
  } catch (err) {
    if (isJson) {
      console.error(JSON.stringify({ error: err.message }));
    } else {
      console.error(`[routing-apply] Error: ${err.message}`);
    }
    process.exit(1);
  }
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main();
}
