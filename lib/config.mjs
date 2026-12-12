import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function readJsonOptional(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

function mergeConfig(base, override) {
  if (!override || typeof override !== 'object') return base;
  const merged = {
    ...base,
    ...override,
    workers: { ...(base.workers || {}) },
  };
  if (override.workers && typeof override.workers === 'object') {
    for (const [name, patch] of Object.entries(override.workers)) {
      if (patch && typeof patch === 'object') {
        merged.workers[name] = { ...(merged.workers[name] || {}), ...patch };
      }
    }
  }
  return merged;
}

/**
 * Load AA worker configuration from workers.json merged with optional local/user overrides.
 */
export function loadConfig(rootDir = PACKAGE_ROOT, env = process.env) {
  const basePath = join(rootDir, 'workers.json');
  const base = readJsonOptional(basePath) || { defaultWorker: 'codex', timeoutSec: 600, logDir: null, workers: {} };

  const candidates = [
    join(rootDir, 'workers.local.json'),
    join(env.USERPROFILE || env.HOME || homedir(), '.config', 'aa-workers.json'),
    env.AA_WORKERS_CONFIG || null,
  ];

  let config = base;
  for (const path of candidates) {
    const override = readJsonOptional(path);
    if (override) config = mergeConfig(config, override);
  }
  return config;
}

/**
 * Resolve and create the directory where raw worker logs are stored.
 */
export function resolveLogDir(config) {
  const dir = config?.logDir || join(tmpdir(), 'aa-workers');
  mkdirSync(dir, { recursive: true });
  return dir;
}
