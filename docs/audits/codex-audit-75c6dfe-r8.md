<!-- automated audit: codex gpt-5.6-terra/high, read-only, HEAD 75c6dfe609105d78eeef94114a607c77b860c191 (229 commits), exit=0, ms=324619 -->

# AA Governor v1 — Independent Audit

Live repository verified: clean `75c6dfe`, 229 commits. I ran read-only parser/risk/approval probes. The full self-test and E2E scripts could not complete because this sandbox denies their `mkdtemp` writes; their source confirms that requirement. [aa-review-selftest.mjs:48](/C:/Users/허동호/AA/grader/aa-review-selftest.mjs:48) [aa-review-e2e.mjs:12](/C:/Users/허동호/AA/grader/aa-review-e2e.mjs:12)

## Per-defect (A–G)

### A. ANSI verdict parser — CLOSED

Implemented by `parseReviewVerdict`. It strips ANSI, normalizes cursor-addressing/CR frames, then scans terminal lines from the end. [aa-impl.mjs:1295](/C:/Users/허동호/AA/aa-impl.mjs:1295) [aa-impl.mjs:1300](/C:/Users/허동호/AA/aa-impl.mjs:1308)

Read-only probe passed:

```text
ESC[2K + CR + PASS + ESC[0m  => PASS
ESC[15;1H + PASS             => PASS
```

Regression inputs cover ANSI PASS/WARNING, CR FAIL, and cursor-addressed PASS/WARNING. [aa-review-selftest.mjs:32](/C:/Users/허동호/AA/grader/aa-review-selftest.mjs:32) [aa-review-selftest.mjs:39](/C:/Users/허동호/AA/grader/aa-review-selftest.mjs:39)

### B. Risk classification — CLOSED

Implemented centrally by `classifyRisk`; `.json` is not LOW by default, and `package.json`, `infra/`, CI, hooks, auth, and security paths are HIGH. LOW is restricted to Markdown in `docs/` or root Markdown. [risk.mjs:1](/C:/Users/허동호/AA/bridge/policy/risk.mjs:1) [risk.mjs:10](/C:/Users/허동호/AA/bridge/policy/risk.mjs:10)

Read-only probe passed:

```text
package.json       => HIGH
infra/config.json  => HIGH
docs/readme.md     => LOW
src/app.ts         => MEDIUM
```

The committed regression cases cover these categories. [risk-policy-selftest.mjs:5](/C:/Users/허동호/AA/grader/risk-policy-selftest.mjs:5) [risk-policy-selftest.mjs:20](/C:/Users/허동호/AA/grader/risk-policy-selftest.mjs:20)

### C. Canonical `aa_recover({task_id})` interface — OPEN

`recover()` accepts only caller-supplied `worktree` and `dest`; missing either returns `MISSING_ARGS`. [aa-recover.mjs:278](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:278) [aa-recover.mjs:290](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:301) The CLI parser likewise exposes `--worktree` and `--dest`, not `--task-id`. [aa-recover.mjs:509](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:509) [aa-recover.mjs:535](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:542) The MCP tool registry has no `aa_recover` tool. [aa-impl.mjs:1698](/C:/Users/허동호/AA/aa-impl.mjs:1698) [aa-impl.mjs:1902](/C:/Users/허동호/AA/aa-impl.mjs:1902)

Reproduction:

```powershell
node bridge/tools/aa-recover.mjs --worktree W --dest D --apply
```

The interface necessarily takes arbitrary paths; there is no task-state lookup.

Smallest fix: add `aa_recover({ task_id, apply, warning_approved, approval_reason })` to `TOOLS` and `handleToolCall`; load `cwd/worktree/base_sha/candidate_sha` solely from controller state, reject absent/mismatched task state, then call an internal path-based helper.

### D. Deterministic-check receipt binding — OPEN

The review receipt is schema 1 and contains no reviewer model, rubric hash, structured findings, deterministic-check receipt hash, command, result, or timestamped test record. [aa-impl.mjs:1631](/C:/Users/허동호/AA/aa-impl.mjs:1631) [aa-impl.mjs:1646](/C:/Users/허동호/AA/aa-impl.mjs:1646) `findings` is raw stdout, not structured findings. [aa-impl.mjs:1643](/C:/Users/허동호/AA/aa-impl.mjs:1645)

The apply gate accepts schema 1 after checking only base SHA, candidate SHA, diff hash, and review verdict. [aa-recover.mjs:216](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:216) [aa-recover.mjs:231](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:231)

Concrete counterexample: the E2E’s accepted high-risk PASS path creates a normal review receipt and applies it, but no deterministic-check receipt exists anywhere in that path. [aa-review-e2e.mjs:173](/C:/Users/허동호/AA/grader/aa-review-e2e.mjs:173) [aa-review-e2e.mjs:180](/C:/Users/허동호/AA/grader/aa-review-e2e.mjs:180)

Smallest fix: define receipt schema 2; persist a deterministic-check receipt keyed to `{task_id, base_sha, candidate_sha, diff_sha256}`; require its hash, PASS status, and freshness in `reviewGate()`.

### E. WARNING approval policy — CLOSED

`evaluateApply()` blocks WARNING unless both approval boolean and a nonempty reason are present. [aa-recover.mjs:234](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:234) [aa-recover.mjs:242](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:242) Approved warnings write a diff-bound ledger before copying. [aa-recover.mjs:245](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:245) [aa-recover.mjs:450](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:450)

Read-only probe passed:

```text
WARNING + no approval       => REVIEW_WARNING_UNAPPROVED
WARNING + blank reason      => REVIEW_WARNING_UNAPPROVED
WARNING + approval + reason => allow:true
```

The file-writing ledger regression is also present, though not runnable in this sandbox. [warning-approval-selftest.mjs:70](/C:/Users/허동호/AA/grader/warning-approval-selftest.mjs:70) [warning-approval-selftest.mjs:95](/C:/Users/허동호/AA/grader/warning-approval-selftest.mjs:95)

### F. Task finalization/freshness gate — OPEN

There is no `aa_finalize_task` MCP tool or handler. [aa-impl.mjs:1826](/C:/Users/허동호/AA/aa-impl.mjs:1826) [aa-impl.mjs:1902](/C:/Users/허동호/AA/aa-impl.mjs:1902) The only similarly named `finalize` is a local dispatcher closure, unrelated to review/check freshness. [aa-impl.mjs:455](/C:/Users/허동호/AA/aa-impl.mjs:455) [aa-impl.mjs:487](/C:/Users/허동호/AA/aa-impl.mjs:487)

Smallest fix: add `aa_finalize_task({task_id})`, reload current candidate, recompute diff hash, reuse only a matching schema-2 review/test chain, otherwise return a blocked/review-required result.

### G. Validation scope — OPEN

The sole review E2E installs a fake Codex executable and configures its test agents around that shim. [aa-review-e2e.mjs:11](/C:/Users/허동호/AA/grader/aa-review-e2e.mjs:11) [aa-review-e2e.mjs:42](/C:/Users/허동호/AA/grader/aa-review-e2e.mjs:57) The fake native branch emits an artificial `PASS`; it does not establish real Codex, Claude, or Antigravity behavior. [fake-codex:24](/C:/Users/허동호/AA/grader/fake-codex/codex:24) [fake-codex:26](/C:/Users/허동호/AA/grader/fake-codex/codex:26)

The source contains 15 E2E checks, not the required cross-provider matrix. [aa-review-e2e.mjs:85](/C:/Users/허동호/AA/grader/aa-review-e2e.mjs:85) [aa-review-e2e.mjs:190](/C:/Users/허동호/AA/grader/aa-review-e2e.mjs:190)

Smallest fix: retain fake tests as fast regression, then add opt-in real-provider tests for all three author/reviewer flows, ANSI output, timeout, mutation, stale candidate, and fallback; preserve raw logs and skip explicitly when credentials are unavailable.

## Per-P0 (P0-1–P0-10)

| Item | Verdict | Evidence | Fix |
|---|---|---|---|
| P0-1 parser normalization | CLOSED | [aa-impl.mjs:1295](/C:/Users/허동호/AA/aa-impl.mjs:1295) | None |
| P0-2 decorated-terminal regression | PARTIAL | Parser-string tests exist, but fake CLI emits undecorated output. [aa-review-selftest.mjs:32](/C:/Users/허동호/AA/grader/aa-review-selftest.mjs:32) [fake-codex:24](/C:/Users/허동호/AA/grader/fake-codex/codex:24) | Make the child CLI emit decorated PASS/WARNING/FAIL and assert adapter-to-receipt behavior. |
| P0-3 risk policy | CLOSED | [risk.mjs:3](/C:/Users/허동호/AA/bridge/policy/risk.mjs:3) | None |
| P0-4 receipt v2 fields | OPEN | Schema 1 omits model/rubric/structured findings. [aa-impl.mjs:1631](/C:/Users/허동호/AA/aa-impl.mjs:1631) | Introduce schema 2. |
| P0-5 deterministic receipt gate | OPEN | Gate checks only schema-1 review fields. [aa-recover.mjs:216](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:216) | Require matching deterministic PASS receipt. |
| P0-6 task-bound recover API | OPEN | Only path-based CLI exists. [aa-recover.mjs:535](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:535) | Add task-ID tool/API. |
| P0-7 automatic task-state binding | OPEN | Task state records identities, but recover never reads state. [aa-impl.mjs:780](/C:/Users/허동호/AA/aa-impl.mjs:780) [aa-recover.mjs:278](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:278) | Resolve all apply inputs from task state. |
| P0-8 WARNING approval/ledger | CLOSED | [aa-recover.mjs:234](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:234) [aa-recover.mjs:245](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:245) | None |
| P0-9 provider-neutral finalize | OPEN | No finalization tool is registered. [aa-impl.mjs:1889](/C:/Users/허동호/AA/aa-impl.mjs:1889) | Add `aa_finalize_task`. |
| P0-10 real-provider E2E/regressions | OPEN | Fake-only E2E. [aa-review-e2e.mjs:50](/C:/Users/허동호/AA/grader/aa-review-e2e.mjs:50) | Add real-provider opt-in matrix and missing cases. |

## New defects

1. **MEDIUM — native Codex review has no enforced verdict contract.** The prompt requires a standalone PASS/WARNING/FAIL, but the native path passes only `review --base <sha>` and explicitly sends no stdin. [aa-impl.mjs:1273](/C:/Users/허동호/AA/aa-impl.mjs:1273) [aa-impl.mjs:1280](/C:/Users/허동호/AA/aa-impl.mjs:1280) [codex.mjs:216](/C:/Users/허동호/AA/adapters/codex.mjs:216) [codex.mjs:247](/C:/Users/허동호/AA/adapters/codex.mjs:247) Since acceptance still depends on `parseReviewVerdict(stdout)`, an exit-0 native response without a standalone verdict becomes `INDETERMINATE`. [aa-impl.mjs:1621](/C:/Users/허동호/AA/aa-impl.mjs:1621) [aa-impl.mjs:1629](/C:/Users/허동호/AA/aa-impl.mjs:1629)

   Fix: disable native acceptance until a real CLI contract is tested, or use a documented structured native output mode and map it deterministically to AA’s verdict schema.

2. **MEDIUM — LOW-risk changes bypass every receipt.** `reviewGate()` returns `NOT_REQUIRED` before loading any receipt for LOW risk. [aa-recover.mjs:174](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:174) [aa-recover.mjs:177](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:177) The E2E codifies this as expected behavior: a docs-only change applies without a receipt. [aa-review-e2e.mjs:182](/C:/Users/허동호/AA/grader/aa-review-e2e.mjs:182) [aa-review-e2e.mjs:184](/C:/Users/허동호/AA/grader/aa-review-e2e.mjs:184)

   Fix: require deterministic checks for every apply; if review is intentionally risk-tiered, make only the model-review requirement conditional, not the deterministic receipt.

## Scorecard

| item | verdict | evidence | fix |
|---|---|---|---|
| A / P0-1 | CLOSED | [aa-impl.mjs:1300](/C:/Users/허동호/AA/aa-impl.mjs:1300) | — |
| B / P0-3 | CLOSED | [risk.mjs:7](/C:/Users/허동호/AA/bridge/policy/risk.mjs:7) | — |
| C / P0-6 | OPEN | [aa-recover.mjs:290](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:290) | Task-ID recovery tool |
| D / P0-4/P0-5 | OPEN | [aa-recover.mjs:216](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:216) | Schema-2 deterministic chain |
| E / P0-8 | CLOSED | [aa-recover.mjs:237](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:237) | — |
| F / P0-9 | OPEN | [aa-impl.mjs:1902](/C:/Users/허동호/AA/aa-impl.mjs:1902) | Finalize tool |
| G / P0-10 | OPEN | [aa-review-e2e.mjs:55](/C:/Users/허동호/AA/grader/aa-review-e2e.mjs:55) | Real-provider E2E |
| P0-2 | PARTIAL | [aa-review-selftest.mjs:37](/C:/Users/허동호/AA/grader/aa-review-selftest.mjs:37) | Adapter-level decorated-output test |
| New: native verdict contract | OPEN | [codex.mjs:221](/C:/Users/허동호/AA/adapters/codex.mjs:221) | Structured native result or disable acceptance |
| New: LOW bypass | OPEN | [aa-recover.mjs:177](/C:/Users/허동호/AA/bridge/tools/aa-recover.mjs:177) | Deterministic receipt for all applies |

## OVERALL

**P0 OPEN: 6, PARTIAL: 1, CLOSED: 3**

**VERDICT: REJECT**

The parser, risk policy, and WARNING approval gate are materially fixed, but Governor v1’s required application chain is still absent: recovery is path-controlled rather than task-bound, review receipts are schema-1 model signals without deterministic-test evidence, and no provider-neutral finalization gate exists. Fake-CLI coverage does not validate the real three-provider contract, while LOW-risk application currently bypasses all receipts. Therefore this is not yet safe to freeze as the Paseo-facing Governor.
