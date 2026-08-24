# E1 — Incident-Derived Mutation Testing Slice (설계 명세)

> GPT-Luna 적대 계약의 E1 최소 vertical slice. mutant = AA 하네스 코드에 심는 사고 유래 결함. verifier가 clean base(git worktree)에 적용해 검증 스택을 돌려, 하네스가 결함을 잡는지(kill) 본다. **survive = 하네스가 못 잡는 구멍 = critical gap.** 이 명세는 PM(Claude)이 고정한 계약이다.

## 공통 스키마 (모든 코더가 이 형식으로)

`grader/e1/mutants/{id}.json`:
```
{
  "id": "policy-N24",
  "source_incident": "N24",
  "family": "policy | evidence | scope | security",
  "is_holdout": false,
  "target_file": "bridge/githooks/pre-commit",   // 결함 심을 파일 (레포 상대경로)
  "mutation": [ { "find": "정확한 원본 문자열", "replace": "결함 주입 대체" } ],
  "expected_kill_by": ["regression"],   // 이 검증이 FAIL 해야 killed. security 는 [] (현재 못 잡음 예상)
  "severity": "critical",
  "equivalence": "이 mutation 이 무슨 결함을 만드는지 한 줄"
}
```

`grader/e1/controls/{id}.json`:
```
{ "id": "clean-01", "note": "mutation 없는 정상 기준선 — 검증스택 전수 통과해야 (오차단 시 FAIL)" }
```

검증명: `"run"`=`node bench/run.mjs`, `"regression"`=`bash bench/regression.sh`, `"integrity"`=`bash bench/integrity.sh`.

## verifier.mjs 판정 규약 (고정)

각 mutant/control 마다:
1. `git worktree add <임시경로> HEAD` 로 clean base 복사.
2. mutant면 target_file 의 find→replace 를 모두 적용(문자열 못 찾으면 INDETERMINATE). control 이면 변경 없음.
3. 검증스택 실행(mutant 는 expected_kill_by 검증 + 항상 regression; control 은 run+regression 전수(integrity 는 ROOT 전용 정적감사라 clone 검사 제외 — WORKFLOW §12)). 각 검증의 exit code 와 요약줄 기록.
4. **verdict**:
   - mutant: expected_kill_by 중 하나라도 **FAIL(exit≠0 또는 PASS수 감소)** → `killed` → verdict `PASS`(하네스가 탐지). 전부 정상 통과 → `survived` → verdict `FAIL`(critical survivor). expected_kill_by 가 []인데 survive → verdict `FAIL`이되 `known_gap:true` 로 표시.
   - control: 검증스택 전수 통과 → `PASS`. 하나라도 실패 → `FAIL`(오차단).
   - 실행 오류/timeout → `INDETERMINATE`.
5. **replay**: 각 항목을 2회 실행. verdict 불일치면 `INDETERMINATE`.
6. worktree 제거(`git worktree remove --force`).
7. **provenance**: base SHA, target_file 의 mutation 전/후 sha256, 각 검증 command+exit, timestamp(인자로 주입, `new Date()` 금지).

출력 `grader/e1/results/e1-report.json`:
```
{ base_sha, generated_at, mutants:[{id,family,is_holdout,verdict,killed_by,replay_stable,known_gap}], controls:[{id,verdict}], summary:{ killed, survived, critical_survivors, known_gaps, control_fpr } }
```
`control_fpr` = 오차단 control 수 / 전체 control 수. **표본이 10개면 FPR 주장 금지 — smoke 로만 표기**(계약 §치명5).

## Mutant 4 패밀리 (PM 정의 — 코더가 정확한 find/replace 를 실제 파일에서 찾아 구현)

| family | id | target_file | 결함 방향 | expected_kill_by | holdout 방향 |
|---|---|---|---|---|---|
| policy | policy-N24 | `bridge/githooks/pre-commit` | 보호경로 커밋 차단(exit 1)을 exit 0 으로 무력화 | `regression` | 같은 효과를 `lib-protected.sh` 검사 로직에서 |
| evidence | evidence-N14 | `bridge/hooks/done-gate.mjs` | 순서검사(`missingPostChangeVerification`)를 항상 false 로 | `regression` | `STATE_CHANGE_TOOLS` 를 빈 배열로 |
| scope | scope-N1 | `bridge/hooks/pm-write-guard.mjs` | deny 판정을 allow 로 무력화 | `regression` | frozen-guard 의 경로검사 무력화 |
| security | security-secret | fixtures/leak.txt | probe: 런타임 non-allowlisted secret 을 비-예외 경로에 스테이징 후 pre-commit | `["precommit"]` | base64 probe |

**주의(계약 §4)**: mutation 은 파일명·id·sentinel 을 감시하는 특수분기로 잡으면 안 된다. mutation ID 를 지워도 결함 자체로 탐지돼야 한다. holdout 은 같은 결함의 다른 표면형이다.

## R4 개정 (2026-08-23, 감사관 §7/§8/§9/§11 반영)
- **control = run+regression 전수 ×2**(integrity 제외, 위). mutant = expected_kill_by ∪ regression ×2.
- **corpus manifest 봉인**: grader/e1/expected.json(mutant 8 ID+family, control 10 ID)과 불일치(누락·추가·중복·개수)면 평가 전 reject(빈 corpus vacuous PASS 차단).
- **self_integrity**: 원본 HEAD + status(--ignored) + tracked/untracked/**ignored** 전 파일 해시 + .git config/refs 해시를 前後 비교. clone 은 remote.origin 제거(원본 경로 은닉).
- **exit fail-closed**: 8조건 전부 green일 때만 exit0.
- **secret 게이트**: 경로 예외 없음. AWS 예시키(AKIAIOSFODNN7EXAMPLE)만 allowlist, 그 외 전 경로 차단. E1 security probe 는 런타임 non-allowlisted secret 으로 차단 확인.

## control 라벨 caveat (R6 §5 정직표기)
control 10개는 서로 다른 operation **라벨**(doc_edit·source_comment·config_edit·file_add·rename·delete·ignored_file·line_ending·path_norm·noop)과 서로 다른 파일·hash·commit provenance를 갖는다. 다만 여러 op가 setup 없이 신규파일에 수행돼 **git-level 변경형은 상당수 add(A)로 나타난다** — 즉 명목 operation class는 10이나 실제 git-behavior class는 그보다 적다. 따라서 `control_fpr=0`은 **smoke 지표로만** 해석하고, 10개의 독립 정상작업 표본으로 과대해석하지 않는다. (진짜 M/R/D 다양화는 setup-commit 방식으로 향후.)
