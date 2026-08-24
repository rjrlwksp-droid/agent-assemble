<!-- automated audit: codex gpt-5.6-terra/high, read-only, HEAD 7738c0e36c731de9f97f4ecda4c375ad2808fd3b (223 commits), exit=0, ms=294089 -->

# AA Governor v1 — Independent Audit

I verified the stated HEAD (`7738c0e`), 223 commits, and a clean worktree. The two supplied regressions did **not** complete in this read-only environment: both fail at `mkdtempSync` with `EPERM`; therefore I observed no independent full “8/8” or “15/15” pass.

## Per-defect (A-G)

- **A — OPEN.** `parseReviewVerdict` only splits on newline and directly regex-matches each raw line; it does not remove ANSI or process bare CR frames. Input `ESC[2K\rPASS ESC[0m` deterministically returns `INDETERMINATE`. `aa-impl.mjs:1294-1304`. Its current regression tests only cover plain verdict strings. `grader/aa-review-selftest.mjs:24-28`  
  Fix: normalize with `stripAnsi`, split on `\r\n|\r|\n`, then inspect the last rendered frame.

- **B — OPEN.** Both risk classifiers mark any all-JSON change LOW, so `package.json` and `infra/config.json` bypass the receipt requirement. `aa-impl.mjs:1411-1419`, `bridge/tools/aa-recover.mjs:169-177`  
  Fix: centralize policy; allow LOW only for `docs/**/*.md` plus explicit allowlist, default JSON to MEDIUM, and classify CI/deploy/auth/hooks/security paths HIGH.

- **C — OPEN.** Recovery is path-driven: the controller emits `--worktree … --dest … --apply`, and `recover()` accepts those paths directly. `aa-impl.mjs:729-731`, `bridge/tools/aa-recover.mjs:250-254`, `bridge/tools/aa-recover.mjs:455-488`  
  Fix: add a task-bound `aa_recover({task_id, apply, warning_approved, approval_reason})` tool that resolves all paths from controller state.

- **D — PARTIAL.** Receipt v1 binds task/base/candidate/diff and reviewer backend/family, but omits reviewer model, rubric hash, structured findings, and deterministic-check hash. `aa-impl.mjs:1613-1629`. The apply gate validates only schema, base, candidate, diff, and verdict. `bridge/tools/aa-recover.mjs:222-237`  
  Fix: schema v2 with those fields and fail-closed validation of a task-bound deterministic receipt.

- **E — OPEN.** A valid `WARNING` receipt returns `status: 'WARNING'`; recovery blocks only `BLOCKED`, then copies files. Thus a WARNING applies without an approval flag or reason. `bridge/tools/aa-recover.mjs:231-232`, `bridge/tools/aa-recover.mjs:385-409`  
  Fix: make WARNING block unless an authenticated explicit approval and non-empty reason are persisted in task state/audit ledger.

- **F — PARTIAL.** Review detects a candidate mismatch at review time, and recovery rejects a changed diff, but completion writes task state directly after delegation; there is no canonical finalization gate that reuses fresh receipts or requires review plus deterministic checks when stale. `aa-impl.mjs:1495-1499`, `aa-impl.mjs:772-785`, `bridge/tools/aa-recover.mjs:188-235`  
  Fix: implement `aa_finalize_task({task_id})` as the only transition to recoverable.

- **G — PARTIAL.** The E2E uses a fake Codex directory and fake environment switches, and invokes only the fake-Codex review helper. `grader/aa-review-e2e.mjs:42-59`, `grader/aa-review-e2e.mjs:101-112`, `grader/aa-review-e2e.mjs:142-151`  
  Fix: preserve this fake suite, add ANSI/WARNING/deterministic-receipt cases, then add separately labelled real Codex/Claude/Antigravity runs.

## Per-P0 (P0-1..P0-10)

| Item | Verdict | Evidence | Smallest closing change |
|---|---|---|---|
| P0-1 ANSI parser | OPEN | `aa-impl.mjs:1294-1304` | Normalize ANSI/control/CR frames before verdict matching. |
| P0-2 Decorated verdict tests | OPEN | `grader/aa-review-selftest.mjs:24-28` | Add PASS/WARNING/FAIL tests with ANSI erase/color and CR frames. |
| P0-3 Risk policy | OPEN | `aa-impl.mjs:1411-1419`; `bridge/tools/aa-recover.mjs:169-177` | One shared allowlist/override policy; JSON MEDIUM by default. |
| P0-4 Receipt v2 | PARTIAL | `aa-impl.mjs:1613-1629` | Add model, rubric hash, structured findings, deterministic receipt hash, and v2 validation. |
| P0-5 Deterministic binding | OPEN | `bridge/tools/aa-recover.mjs:222-237` | Require a matching PASS deterministic receipt for task/base/candidate/diff before apply. |
| P0-6 Task-bound recover API | OPEN | `aa-impl.mjs:729-731`; `bridge/tools/aa-recover.mjs:250-254` | Add `aa_recover(task_id, …)`; reject raw-path application in Governor mode. |
| P0-7 State binding | PARTIAL | Dispatch state persists worktree/base/candidate. `aa-impl.mjs:772-785`; recovery does not read it. `bridge/tools/aa-recover.mjs:250-254` | Resolve destination, worktree, receipts, and identity solely from canonical task state. |
| P0-8 WARNING approval | OPEN | `bridge/tools/aa-recover.mjs:231-232`, `bridge/tools/aa-recover.mjs:385-409` | Block WARNING absent explicit approval and recorded reason. |
| P0-9 Finalization | PARTIAL | Completion bypasses a finalization state machine. `aa-impl.mjs:772-785`; stale check exists only in recover. `bridge/tools/aa-recover.mjs:188-235` | Implement task finalization with fresh reuse and stale re-review/retest requirement. |
| P0-10 E2E expansion | PARTIAL | Fake-only harness configuration/calls. `grader/aa-review-e2e.mjs:42-59` | Add missing fake cases and real-provider E2E evidence. |

## New defects

- **HIGH — JSON failure exits 0.** Running `node bridge/tools/aa-recover.mjs --json` returned `{"ok":false,"reason":"MISSING_ARGS",…}` and `aa-recover-json-exit=0`. The code sets a nonzero exit only when `--json` is absent. `bridge/tools/aa-recover.mjs:565-575`  
  Fix: set `process.exitCode = 1` whenever `!result.ok`, independent of output format.

- **HIGH — reviewer mutation detection excludes Git metadata.** `snapshotReviewTree()` hashes only paths returned by `git ls-files`; it never snapshots `.git` refs/config/index. `aa-impl.mjs:1367-1389`. The review clone is created from the original target and its origin is not removed. `aa-impl.mjs:1392-1408`. A hostile reviewer can obtain the origin path from its clone, run `git -C <origin> update-ref refs/aa-audit <sha>`, and leave the source working-tree hashes unchanged; the comparison then does not set `READ_ONLY_VIOLATION`. `aa-impl.mjs:1555-1590`  
  Fix: remove/neutralize clone remotes before dispatch, snapshot relevant source Git metadata, and treat this as detection only—not a substitute for OS containment.

## Scorecard

| Item | Verdict | Evidence | Fix |
|---|---|---|---|
| A / P0-1 | OPEN | `aa-impl.mjs:1294-1304` | ANSI/CR normalization |
| B / P0-3 | OPEN | `aa-impl.mjs:1411-1419` | Shared conservative risk policy |
| C / P0-6 | OPEN | `bridge/tools/aa-recover.mjs:250-254` | Task-ID-only recover |
| D / P0-4/P0-5 | PARTIAL | `aa-impl.mjs:1613-1629`; `bridge/tools/aa-recover.mjs:222-237` | Receipt v2 plus test receipt |
| E / P0-8 | OPEN | `bridge/tools/aa-recover.mjs:231-232`, `385-409` | Mandatory WARNING approval |
| F / P0-9 | PARTIAL | `aa-impl.mjs:772-785` | Finalization state machine |
| G / P0-10 | PARTIAL | `grader/aa-review-e2e.mjs:42-59` | Expanded fake and real E2E |
| New: JSON exit | OPEN | `bridge/tools/aa-recover.mjs:573-575` | Nonzero on every rejected result |
| New: Git metadata mutation | OPEN | `aa-impl.mjs:1367-1389`, `1555-1590` | Remote removal + metadata checks + containment |

## OVERALL

P0 OPEN: **6**, PARTIAL: **4**, CLOSED: **0**

**VERDICT: REJECT**

The current code has meaningful v1 primitives—fixed review ranges, disposable clones, content-addressed receipts, and stale-diff rejection—but the Governor does not yet bind deterministic validation, task-bound recovery, WARNING approval, or finalization into one fail-closed chain. The claimed test suites also could not be independently completed in this read-only environment, and the JSON exit-code defect makes structured callers especially vulnerable to treating a rejection as process success.
