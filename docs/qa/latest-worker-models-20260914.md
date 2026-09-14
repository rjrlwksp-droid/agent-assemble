# Latest worker models and committed-result classification

The AA Antigravity adapter now resolves the existing `@gemini-flash-latest-high`
and `@claude-latest-thinking` aliases immediately before dispatch. It reuses
`bridge/tools/resolve-models.mjs` and the alias definitions in `bridge/routing.json`.
Native Claude Code keeps its supported rolling `sonnet` alias.

## Selection contract

- Choose the highest numeric version within the requested provider, family,
  variant, and level. Decimal and integer major versions are supported.
- Validate family, variant, and version across the catalog slug and display name.
  A level may be absent from one field, as in the real row
  `claude-sonnet-4-6` / `Claude Sonnet 4.6 (Thinking)`. Explicit level conflicts fail.
- Missing versions, contradictory rows, and ambiguous highest-version ties fail
  explicitly. A literal override remains literal.
- AA allows at most five minutes of cached catalog age and refuses stale/offline
  fallback. Existing bridge callers retain their default six-hour cache policy.
- Concurrent live catalog requests in one process share a fetch. No provider
  model version is embedded in the new alias configuration.
- Results, attempts, and review receipts distinguish the requested alias from
  the catalog-resolved CLI target through `model_resolution`. Catalog selection
  is not remote execution attestation. A failed resolution leaves the target null.

## Committed worker results

All worker adapters receive a diff callback bound to the task's original base
commit, including Codex quota continuation. Previously, a worker that committed
its output could return an empty diff against its new HEAD and be misclassified
as `SILENT_BAIL`. The regression exercises an actual temporary Git worktree and
worker commit through the public AA delegate path. A genuinely empty worker
still fails, and independent review/integration gates still apply.

## Reproduction

```powershell
node --test qa/dynamic-model-resolution.test.mjs qa/committed-worker-result.test.mjs
node --check bridge/tools/resolve-models.mjs
node --check adapters/agy.mjs
node --check aa-impl.mjs
git diff --check
```

The dynamic suite isolates TEMP and TMP before importing the resolver, so fake
catalogs and test worktrees stay under its own temporary directory. It must not
delete or overwrite the operational model cache. PM verification compares that
cache's hash before and after the suite.

Fixture coverage includes numeric ordering, future major versions, real Sonnet
catalog shape, contradictory identity/levels, ambiguous ties, bounded freshness,
refresh after a catalog update, coalesced subprocess fetches, literal overrides,
native `sonnet` argv preservation, and alias metadata at the AGY dispatch boundary.
The inert AGY subprocess fixture validates resolution/argv preparation, not live
model inference.

## Live evidence and deployment boundary

On 2026-09-14 the PM refreshed the actual AGY catalog and obtained
`Gemini 3.8 Flash (High)` and `Claude Sonnet 4.6 (Thinking)` with source `live`
and stale `false`. A candidate AA delegate request also returned the requested
Gemini marker with the alias resolved to `Gemini 3.8 Flash (High)`.
Native Claude's `sonnet` alias was confirmed by CLI help and the official model
configuration documentation: https://code.claude.com/docs/en/model-config.

Operational configuration, shared instructions, independent review receipts,
and final production checks are recorded separately in
`C:/Users/허동호/aa-workflow-improvement-20260914/`.
No proxy, widget, OAuth registration, account routing, or PM relay change is
part of this source patch. A future model must first appear in the provider's
available catalog; the two Claude providers may publish different versions.
