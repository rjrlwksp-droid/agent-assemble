import { terminalEnvelope } from './quota-scope.mjs';

// adapters/error-classifier.mjs — shared provider-error classification
// primitives for agy/codex/claude adapters.
//
// Deliberately NOT part of adapters/agy.mjs: a long-running AA process may
// already have an old adapters/agy.mjs module instance cached under its file
// URL when adapters are reloaded from disk. If codex.mjs/claude.mjs import
// these symbols by name from './agy.mjs', a stale cached agy.mjs module
// (from before this file existed, or before a symbol was added) would either
// throw "does not provide export X" or silently hand back outdated regexes.
// This module has no pre-existing cached version to collide with, so a fresh
// adapter reload always re-reads its current on-disk content.

export function stripAnsi(text) {
  return String(text || '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

// Bare "402" is NOT included: it matches any 3-digit substring (request ids,
// ports, line numbers) with no relation to payment. Only genuine HTTP 402 /
// "payment required" framing counts as quota evidence.
export const QUOTA_RE = /usage limit reached|insufficient_quota|quota (?:depleted|exhausted|exceeded|reached)|credits? (?:depleted|exhausted|exceeded)|you[\u2019']?ve hit your usage limit|payment required|\bhttp(?:\/(?:1(?:\.\d)?|2))?\s+402\b|requires_payment_method/i;
export const DEAD_RE  = /unauthorized|\b401\b|not logged in|please (?:re-?)?login|auth(?:entication)? (?:failed|required)/i;
export const TRANSIENT_RE = /econnreset|etimedout|network|temporarily|\b503\b|\b502\b|overloaded|capacity/i;
// Bare 429/"Too Many Requests"/"rate limit"/"rate_limit_exceeded" alone is not
// evidence of account-wide quota exhaustion; keep it out of QUOTA_RE.
export const RATE_LIMITED_RE = /\b429\b|too many requests|rate.?limit/i;
export const TOS_RECERT_RE = /\b(?:tos_recert_required|recertif(?:y|ication)|account\s+(?:has\s+been\s+)?(?:suspended|disabled|restricted|flagged)|verify\s+your\s+account|complete\s+(?:account\s+)?verification|terms\s+of\s+service|appeal\s+(?:your\s+)?(?:account|suspension)|permission_denied|403\s+forbidden|(?:error|status(?:[_\s]?code)?|http(?:\/(?:1(?:\.\d)?|2))?)\s*[:=]?\s*403)\b/i;
export const RESET_RE = /reset[s]?\s+(?:at|in)\s+([^\n.]+)/i;

// A line that is exactly a conversation role marker (as echoed by some CLIs
// ahead of the quoted prompt/response, e.g. "user\n<task text>") opens an
// "echo" region: everything until the next line that itself looks like a
// terminal log line is prompt/response quotation, not provider evidence.
const ROLE_MARKER_RE = /^(system|user|assistant)\s*:?$/i;
const LOG_PREFIX_RE = /^(?:(?:\[\d{4}-\d\d-\d\d[^\]]*\]|\d{4}-\d\d-\d\d(?:[T ][^ ]+)?|\d\d:\d\d:\d\d(?:\.\d+)?)\s*)*(?:\[(ERROR|WARN(?:ING)?|FATAL)\]|(ERROR|WARN(?:ING)?|FATAL))(?=\s*[:\-|]|\s+\S)/i;
// MCP/tool-subsystem log lines (e.g. "WARN mcp: auth config ignored" or
// "ERROR rmcp::transport::worker: authentication failed HTTP 401") describe a
// local tool/transport component, not the provider's own terminal response.
// They must not by themselves stand in for provider-availability evidence,
// even if they also happen to carry an ERROR/WARN prefix.
const TOOL_NAMESPACE_RE = /\b(?:mcp|rmcp|tool)(?:[-_][\w]+)?(?:::{1,2}[\w.-]+|:)/i;
function isFramedLine(line) {
  if (LOG_PREFIX_RE.test(line)) return true;
  try { return terminalEnvelope(JSON.parse(line)) !== null; } catch { return false; }
}

// Patterns that, elsewhere in this file or in the adapters, are treated as
// provider-availability evidence. Used only to decide whether an UNFRAMED
// line (no ERROR:/WARN:/FATAL: prefix, no quoted "error" marker) is a direct
// provider message (evidence phrase at the very start of the line) or prose
// that merely discusses/quotes/reports on such a phrase (evidence phrase
// appears after other words) — in the latter case the line is dropped.
const EVIDENCE_PATTERNS = [
  QUOTA_RE,
  DEAD_RE,
  TRANSIENT_RE,
  RATE_LIMITED_RE,
  TOS_RECERT_RE,
  /login|sign.?in|auth|oauth|permission_denied|forbidden|\b403\b/i,
  /resource_exhausted|exhausted your capacity|(?:usage|quota) limit reached/i,
  /overloaded|temporarily unavailable|\b503\b|\b502\b|MODEL_CAPACITY_EXHAUSTED/i,
];

function isValidUnframedEvidence(line) {
  for (const re of EVIDENCE_PATTERNS) {
    const m = re.exec(line);
    if (!m) continue;
    if (m.index === 0) return true;
  }
  return false;
}

// Drop echoed prompt/response quotation, MCP/tool-subsystem log lines, and
// unframed prose that merely mentions an evidence phrase mid-sentence,
// keeping only lines that plausibly carry terminal provider error framing
// (or a genuinely unframed provider message that IS the line, not embedded
// in it).
function filterTerminalEvidence(text) {
  const lines = stripAnsi(text || '').split('\n');
  const kept = [];
  let inEcho = false;
  for (const raw of lines) {
    let line = raw.trim();
    if (/^[\[{]/.test(line) && !LOG_PREFIX_RE.test(line)) {
      try {
        const envelope = terminalEnvelope(JSON.parse(line));
        if (!envelope) continue;
        line = JSON.stringify(envelope);
      } catch { continue; }
    }
    if (!line) continue;
    if (ROLE_MARKER_RE.test(line)) { inEcho = true; continue; }
    if (inEcho) {
      if (isFramedLine(line)) { inEcho = false; } else { continue; }
    }
    if (TOOL_NAMESPACE_RE.test(line)) continue;
    if (!isFramedLine(line) && !isValidUnframedEvidence(line)) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

// stderr-first bounded evidence region: real provider errors land on stderr,
// while stdout is the agent's own task/prompt echo and is not evidence of
// anything the provider reported. Echoed prompt quotation, MCP/tool
// subsystem log lines, and unframed prose-about-an-evidence-phrase are
// excluded from whichever stream is chosen before regex classification. If
// stderr carries nothing but excluded noise (e.g. only an MCP-layer
// diagnostic), that counts as stderr having no terminal evidence, so this
// falls through to stdout instead of surfacing the excluded noise unfiltered.
export function buildErrorRegion(stdout, stderr, opts) {
  const boundLines = (opts && opts.boundLines) || 40;
  const tail = text => stripAnsi(text || '').split('\n').slice(-boundLines).join('\n');
  const filteredStderr = filterTerminalEvidence(tail(stderr));
  if (filteredStderr.trim()) return filteredStderr;
  return filterTerminalEvidence(tail(stdout));
}

// extractQuotaScope now lives in ./quota-scope.mjs (reload-safe); re-exported
// here so a late-bound import of this symbol from error-classifier.mjs
// observes the canonical behavior instead of a stale duplicate.
export { extractQuotaScope } from './quota-scope.mjs';
