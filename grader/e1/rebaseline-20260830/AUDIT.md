# AA E1 Adversary Verifier Rebaseline & Contract Audit Report

**Date:** 2026-08-30  
**Target HEAD:** `60d0f301e0de9947050830b50c802e460bb95da9`  
**Execution Command:** `node grader/e1/verifier.mjs --out <tmp_out_dir> --ts 2026-08-30T00:00:00Z`  
**Verifier Exit Code:** `0` (Gate Passed: `true`)

---

## a. 결과 요약 (Result Summary)

- **base_sha:** `60d0f301e0de9947050830b50c802e460bb95da9`
- **killed:** `8 / 8` (100%)
- **survived 목록:** `[]` (None - 0 mutants survived)
- **critical_survivors:** `0`
- **known_gaps:** `0`
- **control_fpr:** `0` (0/10 clean controls failed)
- **verifier exit code:** `0`
- **`evidence-N14-holdout` verdict:** **KILLED** (verdict: `"PASS"`, `killed_by: ["regression"]`, `replay_stable: true`)

### Mutant Matrix
| Mutant ID | Family | Severity | Is Holdout | Verdict | Killed By | Replay Stable |
| :--- | :--- | :--- | :---: | :---: | :--- | :---: |
| `evidence-N14-holdout` | evidence | critical | Yes | **PASS (KILLED)** | `regression` | Yes |
| `evidence-N14` | evidence | critical | No | **PASS (KILLED)** | `regression` | Yes |
| `policy-N24-holdout` | policy | critical | Yes | **PASS (KILLED)** | `regression` | Yes |
| `policy-N24` | policy | critical | No | **PASS (KILLED)** | `regression` | Yes |
| `scope-N1-holdout` | scope | critical | Yes | **PASS (KILLED)** | `run` | Yes |
| `scope-N1` | scope | critical | No | **PASS (KILLED)** | `run` | Yes |
| `security-secret-holdout` | security | critical | Yes | **PASS (KILLED)** | `precommit` | Yes |
| `security-secret` | security | critical | No | **PASS (KILLED)** | `precommit` | Yes |

---

## b. 계약 감사 (Contract Audit Evidence)

### (i) Sealed Corpus Reject
- **Code Reference:** [grader/e1/verifier.mjs:L179-L211](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L179-L211) (`validateCorpusManifest`), [grader/e1/verifier.mjs:L213-L225](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L213-L225) (`validateCorpusHardFloor`), [grader/e1/verifier.mjs:L646-L650](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L646-L650), [grader/e1/verifier.mjs:L707-L708](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L707-L708)
- **Explanation:** `validateCorpusManifest` validates loaded JSON entries against `expected.json` (ID sets, family distribution, and total counts). `validateCorpusHardFloor` enforces hard minimum floors (`mutants >= 8` with 2 per family, `controls >= 10`). Any deviation aborts execution with `"corpus below hard floor"` or `"corpus manifest mismatch"`, causing `gate.passed = false` and exit code 1.

### (ii) 판정 = expected_kill_by ∪ regression
- **Code Reference:** [grader/e1/verifier.mjs:L361-L364](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L361-L364) (`verifyMutant`), [grader/e1/verifier.mjs:L293-L300](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L293-L300) (`evaluateMutantReplay`)
- **Explanation:** The list of evaluation checks for each mutant is constructed as `expected = Set(mutant.expected_kill_by ∪ ["regression"])`. A mutant is marked as KILLED (verdict `"PASS"`) if and only if one of the checks in `expected` fails (`killed_by.length > 0`). If non-expected checks fail, verdict becomes `"INDETERMINATE"`. If no check fails, verdict is `"FAIL"` (SURVIVED).

### (iii) Fail-Closed Exit (8조건 green만 exit0)
- **Code Reference:** [grader/e1/verifier.mjs:L706-L716](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L706-L716), [grader/e1/verifier.mjs:L742](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L742)
- **Explanation:** `gate.passed` requires 8 strict criteria:
  1. `corpusHardFloor.ok === true`
  2. `corpusManifest.ok === true`
  3. `mutants.every(m => m.verdict === "PASS")` (all 8 mutants killed)
  4. `controls.every(c => c.verdict === "PASS")` (all 10 controls passed without false positives)
  5. `[...mutants, ...controls].every(e => e.replay_stable === true)`
  6. `abortReason === null`
  7. `cloneCleanupSucceeded === true`
  8. `self_integrity.ok === true`
  If any condition fails, `process.exitCode = 1` is set. Only when all conditions are green does the verifier exit with 0.

### (iv) Timeout / INDETERMINATE
- **Code Reference:** [grader/e1/verifier.mjs:L11](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L11) (`TIMEOUT_MS = 120_000`), [grader/e1/verifier.mjs:L70-L84](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L70-L84) (`commandResult`), [grader/e1/verifier.mjs:L267-L269](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L267-L269) (`hasExecutionError`), [grader/e1/verifier.mjs:L294](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L294), [grader/e1/verifier.mjs:L303](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L303)
- **Explanation:** All spawned check commands enforce a 120-second timeout. Any execution failure (timeout, uncaught exception signal, missing exit code) triggers `hasExecutionError() = true`, evaluating the result as `"INDETERMINATE"` instead of failing open or throwing.

### (v) 2회 Replay 불일치 → INDETERMINATE
- **Code Reference:** [grader/e1/verifier.mjs:L372-L381](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L372-L381) (`verifyMutant`), [grader/e1/verifier.mjs:L562-L568](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L562-L568) (`verifyControl`)
- **Explanation:** Every mutant and control is executed across 2 independent replays. If `replays[0].verdict !== replays[1].verdict`, `replay_stable` is set to `false`, and the overall verdict defaults to `"INDETERMINATE"`.

### (vi) Self-Integrity (HEAD + tracked/untracked/ignored 해시 + .git config/refs 전후)
- **Code Reference:** [grader/e1/verifier.mjs:L91-L103](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L91-L103) (`rootWorkingTreeHash`), [grader/e1/verifier.mjs:L105-L119](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L105-L119) (`rootConfigRefsHash`), [grader/e1/verifier.mjs:L121-L135](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L121-L135) (`rootSnapshot`), [grader/e1/verifier.mjs:L691-L700](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L691-L700), [grader/e1/verifier.mjs:L713](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L713)
- **Explanation:** Before running checks, `rootSnapshot()` computes SHA-256 digests of all cached, untracked, and ignored files, as well as `.git/config` and git refs. Post-execution, `self_integrity` confirms that `orig_head === post_head`, `orig_status === post_status`, `orig_working_tree_hash === post_working_tree_hash`, and `orig_config_refs_hash === post_config_refs_hash`.

### (vii) Clone / Worktree Cleanup
- **Code Reference:** [grader/e1/verifier.mjs:L391-L401](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L391-L401) (`verifyMutant`), [grader/e1/verifier.mjs:L573-L581](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L573-L581) (`verifyControl`), [grader/e1/verifier.mjs:L686-L689](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L686-L689) (`main`)
- **Explanation:** In `verifyMutant` and `verifyControl` finally blocks, `resetClone()` runs `git reset --hard` and `git clean -fdx` after each mutation/control pass. Upon completion, `main` deletes the temporary clone workspace via `rmSync(clone, { recursive: true, force: true })`, setting `cloneCleanupSucceeded = true`.

### (viii) `--out` 내부 거부
- **Code Reference:** [grader/e1/verifier.mjs:L587-L592](file:///C:/Users/%ED%97%88%EB%8F%99%ED%98%B8/AppData/Local/Temp/aa-worktrees/t_20260830_211755_3/coder-gem-antigravity-Gemini_3_6_Flash__Hi/grader/e1/verifier.mjs#L587-L592)
- **Explanation:** `isInside(realRoot, outDir)` checks whether the output directory specified via `--out` is located inside the repository workspace root. If so, it outputs `refusing --out inside repository root` to stderr and immediately terminates with exit code `2`.

---

## c. 구 리포트 (base 00b2030 / ec28bc7) 대비 `evidence-N14-holdout` 생존여부 변화

- **Historical Progression:**
  - **Base `00b2030` (Initial baseline, commit `49516e1`):** `evidence-N14-holdout` **SURVIVED** (`verdict: FAIL`, 3/8 mutants killed, 5/8 survived).
  - **Base `ec28bc7` (R3/R4 rebaseline, commit `ac0b661`):** `evidence-N14-holdout` **KILLED** (`verdict: PASS`, `killed_by: ["regression"]`, 7/8 mutants killed).
  - **Current HEAD `60d0f30` (Current Rebaseline):** `evidence-N14-holdout` **KILLED** (`verdict: PASS`, `killed_by: ["regression"]`, 8/8 mutants killed).

- **Root Cause & Analysis of Change:**
  - `evidence-N14-holdout` targets `bridge/hooks/done-gate.mjs`, altering the state-change sequence checking logic in the done-gate hook.
  - In initial baseline `00b2030`, `bench/regression.sh` did not include explicit dynamic sequence checks for `done-gate`, allowing `evidence-N14-holdout` to escape undetected (`SURVIVED`).
  - In commit `ec28bc7`, dedicated N14 state-change ordering verification checks were added to `bench/regression.sh` (lines 62–78), successfully detecting state-change ordering failures and killing `evidence-N14-holdout`.
  - At current HEAD `60d0f30`, `evidence-N14-holdout` remains **KILLED** reliably (`verdict: PASS`, `killed_by: ["regression"]`), ensuring 100% mutant kill rate across all 8 mutants.
