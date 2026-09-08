import { pathToFileURL } from 'node:url';

// Fixed, trusted path to the existing Paseo credential-aware quota module.
// Never derived from request input -- this adapter must not invent its own
// auth reader or transport; it reuses createQuotaHandlers() as-is.
export const PASEO_MODULE_PATH = 'C:/Users/허동호/paseo-aa-plugin/quota.server.ts';

// External account ids exposed over the widget HTTP API, mapped to the
// exact display labels produced by the Paseo module's deriveLabel(). Only
// these three ids are ever accepted; there is no way to address an
// arbitrary/unknown account through this API.
export const ACCOUNT_LABELS = {
  'codex-1': 'Codex 1',
  'codex-2': 'Codex 2',
  'codex-3': 'Codex 3'
};

// Fixed public error messages -- never interpolate a caught error's own
// .message or any other exception detail into a response.
const ERR_UNAVAILABLE = 'Reset-credit feature unavailable';
const ERR_ACCOUNT_RESOLUTION_FAILED = 'Account resolution failed';
const ERR_PREPARE_FAILED = 'Reset-credit prepare failed';
const ERR_CONSUME_FAILED = 'Reset-credit consume failed';
const ERR_BUSY = 'Account operation already in progress';
const ERR_INVALID_ACCOUNT = 'Invalid account id';
const ERR_INVALID_CONSUME_INPUT = 'Invalid account id or confirmation id';

export function isValidAccountId(accountId) {
  return typeof accountId === 'string' && Object.prototype.hasOwnProperty.call(ACCOUNT_LABELS, accountId);
}

async function defaultLoadModule() {
  return import(pathToFileURL(PASEO_MODULE_PATH).href);
}

/**
 * Builds the reset-credit request handlers backing POST /api/reset/prepare
 * and POST /api/reset/consume.
 *
 * loadModule and moduleOverrides exist purely for dependency injection in
 * tests -- production code always uses the fixed PASEO_MODULE_PATH and the
 * default overrides below, which only stub out the Claude/Antigravity-only
 * dependencies (readClaudeUsage, readRateLimits, loadCredential,
 * claudeCodeStatus, readAaConfig) so that reset-credit requests never
 * trigger unrelated Claude usage/config lookups or Antigravity credential
 * reads. discoverAccounts is intentionally left at
 * its default -- it is the existing, credential-aware account discovery the
 * Paseo module already uses, and this adapter must not replace it.
 */
export function createResetHandlers({ loadModule = defaultLoadModule, moduleOverrides = {} } = {}) {
  let handlersPromise = null;
  // Per-account in-flight exclusion. A truthy entry means a prepare or
  // consume call for that account is running. Concurrent calls for the
  // same account are refused, never coalesced -- a consume result must
  // never be shared across different confirmationIds/operations.
  const busyAccounts = new Set();

  async function getHandlers() {
    if (!handlersPromise) {
      handlersPromise = (async () => {
        let mod;
        try {
          mod = await loadModule();
        } catch (_err) {
          throw new Error(ERR_UNAVAILABLE);
        }
        if (!mod || typeof mod.createQuotaHandlers !== 'function') {
          throw new Error(ERR_UNAVAILABLE);
        }
        const overrides = {
          readClaudeUsage: async () => ({ label: 'Claude Code', available: false, error: 'Skipped: unrelated to reset-credit request', fiveHour: null, weekly: null }),
          readRateLimits: async () => null,
          loadCredential: () => { throw new Error('Skipped: unrelated to reset-credit request'); },
          claudeCodeStatus: () => ({ label: 'Claude Code', available: false, error: 'Skipped: unrelated to reset-credit request', fiveHour: null, weekly: null }),
          readAaConfig: () => null,
          ...moduleOverrides
        };
        return mod.createQuotaHandlers(overrides);
      })().catch((err) => {
        // Do not cache a permanent failure -- allow a later request to retry
        // loading the module (e.g. if it was temporarily unavailable).
        handlersPromise = null;
        throw err;
      });
    }
    return handlersPromise;
  }

  async function resolveAccount(accountId) {
    let handlers;
    try { handlers = await getHandlers(); } catch (_err) { return { error: ERR_UNAVAILABLE }; }
    const label = ACCOUNT_LABELS[accountId];
    let status;
    try { status = await handlers.quotaStatusHandler(); } catch (_err) { return { error: ERR_ACCOUNT_RESOLUTION_FAILED }; }
    const codexAccounts = Array.isArray(status && status.codexAccounts) ? status.codexAccounts : [];
    const matches = codexAccounts.filter((acc) => acc && acc.label === label);
    if (matches.length === 0) {
      return { error: `No account found for ${label}` };
    }
    if (matches.length > 1) {
      // Never infer from order or guess when the label is not unique --
      // refuse rather than risk operating on the wrong account.
      return { error: `Ambiguous accounts found for ${label}: refusing to guess` };
    }
    const internalId = matches[0].id;
    if (typeof internalId !== 'string' || internalId.trim() === '') return { error: ERR_ACCOUNT_RESOLUTION_FAILED };
    return { internalId, accountLabel: label };
  }

  async function prepare({ accountId }) {
    if (!isValidAccountId(accountId)) {
      return { ok: false, accountId: accountId ?? null, accountLabel: null, confirmationId: null, availableCount: null, title: null, error: ERR_INVALID_ACCOUNT };
    }
    if (busyAccounts.has(accountId)) {
      return { ok: false, accountId, accountLabel: ACCOUNT_LABELS[accountId], confirmationId: null, availableCount: null, title: null, error: ERR_BUSY };
    }
    busyAccounts.add(accountId);
    try {
      let handlers;
      try { handlers = await getHandlers(); } catch (_err) { return { ok: false, accountId, accountLabel: ACCOUNT_LABELS[accountId], confirmationId: null, availableCount: null, title: null, error: ERR_UNAVAILABLE }; }
      const resolved = await resolveAccount(accountId);
      if (resolved.error) {
        return { ok: false, accountId, accountLabel: ACCOUNT_LABELS[accountId], confirmationId: null, availableCount: null, title: null, error: resolved.error };
      }
      let result;
      try { result = await handlers.prepareResetCreditHandler({ accountId: resolved.internalId }); } catch (_err) { return { ok: false, accountId, accountLabel: resolved.accountLabel, confirmationId: null, availableCount: null, title: null, error: ERR_PREPARE_FAILED }; }
      return {
        ok: Boolean(result && result.ok),
        accountId,
        accountLabel: resolved.accountLabel,
        confirmationId: (result && result.confirmationId) ?? null,
        availableCount: (result && result.availableCount) ?? null,
        title: (result && result.title) ?? null,
        error: (result && result.ok) ? null : ERR_PREPARE_FAILED
      };
    } finally { busyAccounts.delete(accountId); }
  }

  async function consume({ accountId, confirmationId }) {
    if (!isValidAccountId(accountId) || typeof confirmationId !== 'string' || confirmationId.trim() === '') {
      return { ok: false, accountId: accountId ?? null, beforeCount: null, afterCount: null, error: ERR_INVALID_CONSUME_INPUT };
    }
    if (busyAccounts.has(accountId)) return { ok: false, accountId, beforeCount: null, afterCount: null, error: ERR_BUSY };
    busyAccounts.add(accountId);
    try {
      let handlers;
      try {
        handlers = await getHandlers();
      } catch (_err) { return { ok: false, accountId, beforeCount: null, afterCount: null, error: ERR_UNAVAILABLE }; }
      const resolved = await resolveAccount(accountId);
      if (resolved.error) {
        return { ok: false, accountId, beforeCount: null, afterCount: null, error: resolved.error };
      }
      let result;
      try {
        result = await handlers.consumeResetCreditHandler({ accountId: resolved.internalId, confirmationId });
      } catch (_err) { return { ok: false, accountId, beforeCount: null, afterCount: null, error: ERR_CONSUME_FAILED, uncertain: true }; }
      const ok = Boolean(result && result.ok);
      const beforeCount = (result && result.beforeCount) ?? null;
      const afterCount = (result && result.afterCount) ?? null;
      if (ok) return { ok: true, accountId, beforeCount, afterCount, error: null };
      // Any failure reported past this point may in fact have reached the
      // provider (the module's own catch path can report beforeCount:
      // null even after dispatching) -- always uncertain, never retried.
      return { ok: false, accountId, beforeCount, afterCount, error: ERR_CONSUME_FAILED, uncertain: true };
    } finally { busyAccounts.delete(accountId); }
  }

  return { prepare, consume };
}
