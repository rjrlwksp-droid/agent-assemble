// adapters/teamcodex-helper.mjs — TeamCodex proxy configuration helper for Agent Assemble v0.4
import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';
import { existsSync } from 'node:fs';

/**
 * Validates TeamCodex configuration.
 * @param {object} teamcodexConfig
 * @returns {{ port: number, module_path: string, base_url: string }}
 */
export function validateTeamCodexConfig(teamcodexConfig) {
  if (!teamcodexConfig || teamcodexConfig.enabled !== true) {
    throw new Error('TeamCodex pool is disabled or not configured');
  }

  const { module_path, base_url } = teamcodexConfig;

  if (!module_path || typeof module_path !== 'string' || !isAbsolute(module_path) || !existsSync(module_path)) {
    throw new Error(`TeamCodex module_path must exist and be an absolute path: '${module_path}'`);
  }

  if (!base_url || typeof base_url !== 'string') {
    throw new Error('TeamCodex base_url is missing');
  }

  let urlObj;
  try {
    urlObj = new URL(base_url);
  } catch {
    throw new Error(`Invalid TeamCodex base_url: '${base_url}'`);
  }

  if (urlObj.protocol !== 'http:') {
    throw new Error(`TeamCodex base_url must use http protocol, got '${urlObj.protocol}'`);
  }

  if (urlObj.hostname !== '127.0.0.1' && urlObj.hostname !== 'localhost') {
    throw new Error(`TeamCodex base_url host must be loopback (127.0.0.1 or localhost), got '${urlObj.hostname}'`);
  }

  if (urlObj.username || urlObj.password) {
    throw new Error('TeamCodex base_url must not contain authentication user info');
  }

  if (urlObj.pathname && urlObj.pathname !== '/') {
    throw new Error(`TeamCodex base_url must not contain URL path: '${urlObj.pathname}'`);
  }

  if (urlObj.search) {
    throw new Error('TeamCodex base_url must not contain query parameters');
  }

  if (urlObj.hash) {
    throw new Error('TeamCodex base_url must not contain hash fragment');
  }

  const hasExplicitPort = /:\d+$/.test(base_url.replace(/\/$/, ''));
  if (!hasExplicitPort || !urlObj.port) {
    throw new Error('TeamCodex base_url must specify an explicit port');
  }

  const port = Number(urlObj.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`TeamCodex base_url port must be between 1 and 65535, got '${urlObj.port}'`);
  }

  return { port, module_path, base_url };
}

/**
 * Resolves TeamCodex proxy configuration args for a given teamcodex config by dynamically importing
 * the upstream module specified by module_path and invoking its exported buildCodexProxyArgs(port, userArgs, { accountName }).
 *
 * @param {object} teamcodexConfig - Root teamcodex config object
 * @param {string[]} [userArgs=[]] - Arguments to append or pass to builder
 * @param {object|string} [options={}] - Options object containing accountName/account_id or accountName string
 * @returns {Promise<{ args: string[] }>}
 */
export async function getTeamCodexProxyArgs(teamcodexConfig, userArgs = [], options = {}) {
  const { port, module_path } = validateTeamCodexConfig(teamcodexConfig);

  const fileUrl = pathToFileURL(module_path).href;
  let mod;
  try {
    mod = await import(fileUrl);
  } catch (err) {
    throw new Error(`Failed to import TeamCodex module at '${module_path}': ${err.message}`);
  }

  if (!mod || typeof mod.buildCodexProxyArgs !== 'function') {
    throw new Error(`TeamCodex module at '${module_path}' does not export buildCodexProxyArgs function`);
  }

  let accountName = null;
  if (typeof options === 'string') {
    accountName = options === 'teamcodex-pool' ? null : options;
  } else if (options && typeof options === 'object') {
    accountName = options.accountName !== undefined
      ? (options.accountName === 'teamcodex-pool' ? null : options.accountName)
      : (options.account_id !== undefined
        ? (options.account_id === 'teamcodex-pool' ? null : options.account_id)
        : null);
  }

  const rawResult = await mod.buildCodexProxyArgs(port, userArgs, { accountName });

  if (!Array.isArray(rawResult) || !rawResult.every(item => typeof item === 'string')) {
    throw new Error(`TeamCodex buildCodexProxyArgs export must return string[], got ${typeof rawResult}`);
  }

  if (accountName) {
    const accountValue = JSON.stringify(accountName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pinPattern = new RegExp(`"X-TeamCodex-Account"\\s*[:=]\\s*${accountValue}(?=\\s*[,}])`);
    const hasPin = rawResult.some((arg, index) => rawResult[index - 1] === '-c'
      && /^model_providers\.teamcodex_proxy(?:\.http_headers)?\s*=/.test(arg)
      && arg.includes('http_headers') && pinPattern.test(arg));
    if (!hasPin) throw new Error(`TeamCodex buildCodexProxyArgs did not emit X-TeamCodex-Account for '${accountName}'; refusing unpinned routing`);
  }

  return { args: rawResult };
}
