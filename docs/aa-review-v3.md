# aa_review schema 3

`aa_review` fixes `base_sha`, `candidate_sha`, and `diff_sha256` before any provider
runs. Reviewers never receive the source tree: each pass receives a fresh disposable
clone at the candidate SHA. The controller snapshots the clone and source before/after.

`fast` is the compatibility policy: one reviewer, structured JSON when available, and the
existing final `PASS`/`WARNING`/`FAIL` parser for legacy prose. Automatic reviewer selection
uses `selectReviewRoute` to score all available candidate chain tiers (non-entry, non-orchestrator/pm
nodes): candidates in `COOLDOWN` or `DEAD` are excluded; candidate tiers matching a different
model family from the author are prioritized, followed by different backend, and lower tier index.
When only same-family candidates are available, `fallback_same_family` is set and a `PASS` verdict
is elevated to `WARNING`. When no author info is present in manual calls, `unknown_author=true` is set.
Auto effort maps `LOW` risk to `low`, `MEDIUM` to `medium`, and `HIGH` to `high` effort.

`deep` requires two discovery passes and a separate verifier. Discovery uses `Promise.allSettled`;
a missing reviewer, failed execution, malformed JSON, or mutation returns `INDETERMINATE` instead of degrading.

The discovery output is deduplicated by normalized file, overlapping or near line range,
and a normalized root-cause fingerprint. The verifier may return `confirmed`, `rejected`, or
`needs_manual_review`. Confirmed HIGH/CRITICAL is `FAIL`; confirmed MEDIUM/LOW or manual
review is `WARNING`; no confirmed findings with all required passes successful is `PASS`.

Schema 3 receipts are atomically replaced at `.git/aa-reviews/<diff_sha256>.json`. They
store policy, `review_route` metadata (author and selected agent/tier/backend/family/model,
risk, selection reason, fallback flags), each provider/backend/family/model execution, raw hashes,
finding counts, normalized findings, deterministic check receipt hash, and a hash of the receipt body.
`aa-recover` verifies that binding and required pass success fail-closed. It continues to
accept existing schema 1 and schema 2 receipts for historical work.
