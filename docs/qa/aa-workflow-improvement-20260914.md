# AA workflow dispatch contract correction (2026-09-14)

## Assumptions and scope

- The active desktop conversation owns the PM route. `pm` and configured `pm`/`orchestrator` roles are control-plane entries, not AA worker subprocesses.
- This change does not enable a PM relay, alter account pinning/fallback, change model effort caps, or touch production configuration/state.
- Adapter model-resolution metadata is adapter-observed catalog data. It is not proof that a remote server executed the resolved model.

## Reproduction and correction

Before the correction, `aa_delegate` rejected `pm`, but `aa_dispatch` selected a PM tier, persisted a synthetic `RUNNING` task, and spawned a detached child. Batch dispatch also accepted duplicate agents, and both batch tools could launch a valid prefix before discovering a later invalid item.

The corrected paths share a synchronous preflight for batch size, distinct agents, required fields, registration, chain overrides, and PM routing. Any failure occurs before task-state writes, worktree creation, provider calls, or child spawn. `aa_agents` and `aa_hierarchy` now expose `dispatchable:false` and `route_kind:"desktop_pm"` for PM/control-plane entries.

AGY and Claude dispatch functions are loaded through the existing mtime cache-busting adapter loader on every request, including review dispatch. A long-lived AA implementation can therefore observe an updated adapter without restarting the proxy or AA process.

## Model metadata contract

When an adapter omits `model_resolution`, compatibility is unchanged: `model_used` and chain `model` retain the configured model/alias, and no new resolution fields are emitted.

When an adapter returns:

```json
{
  "model_resolution": {
    "requested": "configured-alias",
    "resolved": "catalog-cli-target",
    "source": "live_catalog",
    "observed_at": "2026-09-14T00:00:00.000Z",
    "stale": false
  }
}
```

worker/review results and chain attempts expose the adapter object unchanged, preserve the alias as `requested_model`, and expose the adapter-selected CLI target as `resolved_model` and `model_used` (or chain `model`). Review receipts carry the same distinction. The `source`, `observed_at`, and `stale` values retain the adapter's meaning and must not be described as server-side execution attestation.

## Verification

Focused fixtures use temporary config/state/repositories only. The adapter reload fixture copies AA to a temporary directory, replaces only copied fake adapter files, and performs repeated calls through one loaded `aa-impl` instance; it performs no real inference.

```text
node --test qa/dispatch-policy.test.mjs qa/adapter-reload.test.mjs
# 5 passed, 0 failed

node --test qa/parallel.test.mjs
# 3 passed, 0 failed

node grader/background-dispatch-selftest.mjs
# TOTAL assertions: 12

node grader/aa-review-selftest.mjs
# TOTAL assertions: 33
```

Final validation also includes `node --check` for changed JavaScript modules and `git diff --check`.

## Limits and operational application

- These tests prove local dispatch/preflight and adapter reload behavior with fake adapters; they do not prove provider availability, quota state, live model execution, or production deployment.
- The known Windows baseline failure in `qa/account-leases.test.mjs` is outside this focused change. A full-suite claim must report that result separately if reproduced.
- Applying the commit to production is a separate PM-owned action. Do not restart or replace the protected proxy, supervisor, worker, or widget processes for this change; verify the deployed source and a safe request path independently.
