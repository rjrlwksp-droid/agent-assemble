# TeamCodex quota continuation

## Assumptions and scope

- Continuation is limited to an explicit `QUOTA_EXHAUSTED` result followed by an adjacent Codex `teamcodex` tier with a different pinned `account_id`.
- The source process must have closed normally enough to provide an integer exit code, and the source result must not be a wall/idle timeout.
- The source worktree must be an isolated worktree with a branch and original base commit. The destination repository is never passed to Codex with `inPlace`.
- TIMEOUT, transient network failure, auth failure, silent bail, cross-vendor fallback, and ordinary chain fallback retain their previous new-worktree behavior.

## Interface

`delegateTask(args)` preserves the source `worktree`, `branch`, and original base commit for an eligible successor. The successor prompt includes the original task, exhausted source account/model, reported changed files, and instructions to inspect `git status`/`git diff` plus `CHECKPOINT.md`, preserve existing work, and complete only what remains.

The returned result adds `verdict`. A successful continuation returns `status: "SUCCESS", verdict: "OK"`. If every continuation account is exhausted after partial work, it returns `status: "PARTIAL", verdict: "QUOTA_EXHAUSTED"`; it never reports success.

`chain_attempts` exposes continuation ownership:

- Source: `continuation_role`, `continuation_to_tier`, `continuation_owner_from`, `continuation_owner_to`, and `source_process_terminated`.
- Successor: `continuation_role`, `continuation_from_tier`, both ownership fields, `continuation_same_worktree`, and `source_process_terminated`.

Availability state now records `last_verdict`. Only explicit quota exhaustion creates `COOLDOWN` and a bounded absolute `cooldown_until` (default 5 minutes, maximum 7 days). TIMEOUT remains `AVAILABLE`; expired cooldowns and legacy cooldown rows without `cooldown_until` are retryable.

`appServerCompletionStatus(waitRes)` maps provider `completed` to `SUCCESS`, provider `failed` to `FAILED`, and provider `cancelled`/`canceled` to `CANCELLED`. The app-server notification's `completed: true` alone can no longer turn a failed or cancelled turn into success.

## Deterministic QA evidence

`qa/quota-continuation.test.mjs` uses a local fake Codex executable and a local TeamCodex argv builder. It makes no provider or network call.

- Before: `A.txt` is absent and a normal fallback would allocate a new successor path.
- Source: pinned header `codex-2`, model `gpt-5.6-sol`, writes `A.txt`, emits a quota marker, and exits once.
- After: pinned header `codex-3`, model `gpt-5.6-luna`, sees `A.txt`, adds `B.txt`, and runs at exactly the source path. The parent HEAD, files, and status remain untouched; the returned diff names both A and B.
- Exhaust-all case: A remains recoverable with `PARTIAL/QUOTA_EXHAUSTED` and no false success.
- TIMEOUT case: successor receives a new path, no quota event is written, and the source state remains retryable.

Command:

```text
node --test qa/quota-continuation.test.mjs qa/teamcodex-pool.test.mjs qa/sunset-effort-policy.test.mjs
```

PM verification on 2026-09-07: the command above plus `qa/multi-codex-account.test.mjs`, `qa/parallel.test.mjs`, and `grader/aa-review-selftest.mjs` exited 0 with 28 tests passed, 0 failed. The review parser selftest reported 33 assertions. Separate PM probes passed for skipping an unavailable middle tier while preserving the original worktree, compound reset durations (`1h30m`, `56h35m3s`), current configured model labels, and unknown liveness of legacy PID-less tasks.

These are deterministic fake-provider tests, not evidence of natural upstream quota exhaustion. Live TeamCodex account 2 and 3 requests were observed separately. Windows supervisor stream tests remain unresolved (three 20-second timeouts and one platform skip); the 90 account-routing tests and 24 direct stream tests passed.

Quota status reports the current configured model and chain length. Relative reset hints are retained as historical hints rather than current countdowns. Task status adds worker/controller liveness without declaring old PID-less tasks dead based on age. Existing `aa_dispatch` is preferred for long jobs because synchronous MCP responses can hit the client's 300-second limit; collect the persisted result afterward.
