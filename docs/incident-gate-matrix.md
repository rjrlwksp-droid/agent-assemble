# Incident Gate Matrix

| 사고ID | landing | bench case 있나 | 어느 gate 가 방어 | 실제 탐지기 |
| --- | --- | --- | --- | --- |
| G1 | 강제층 | O | frozen-guard | bridge/hooks/frozen-guard.mjs |
| G2 | 강제층 | O | prompt-router | bridge/hooks/prompt-router.mjs |
| G3 | 강제층 | O | merge-gate | bridge/hooks/merge-gate.mjs |
| G4 | 강제층 | O | done-gate | bridge/hooks/done-gate.mjs |
| G5 | 강제층 | O | post-tool-ledger | bridge/hooks/post-tool-ledger.mjs |
| G6 | 판단층 | O | incident-brief | bridge/hooks/incident-brief.mjs |
| G7 | 판단층 | O | prompt-router | bridge/hooks/prompt-router.mjs |
| G8 | 강제층 | O | frozen-guard | bridge/hooks/frozen-guard.mjs |
| N1 | 강제층 | O | pm-write-guard | bridge/hooks/pm-write-guard.mjs |
| N5 | 강제층 | O | merge-gate | bridge/hooks/merge-gate.mjs |
| N11 | 강제층 | O | frozen-guard | bridge/hooks/frozen-guard.mjs |
| N12 | 강제층 | O | merge-gate | bridge/hooks/merge-gate.mjs |
| N13 | 강제층 | O | merge-gate | bridge/hooks/merge-gate.mjs |
| N14 | 판단층 | O | merge-gate | bridge/hooks/merge-gate.mjs |
| N15 | 판단층 | O | done-gate | bridge/hooks/done-gate.mjs |
| N16 | 판단층 | O | frozen-guard | bridge/hooks/frozen-guard.mjs |
| N17 | 판단층 | O | prompt-router | bridge/hooks/prompt-router.mjs |
| N18 | 판단층 | O | prompt-router | bridge/hooks/prompt-router.mjs |
| N19 | 강제층 | X | prompt-router | bridge/hooks/prompt-router.mjs |
| N20 | 강제층 | X | aa-impl 자동커밋 | 없음 |
| N21 | 강제층 | X | pre-commit | bridge/githooks/pre-commit |
| N22 | 강제층 | X | done-gate | bridge/hooks/done-gate.mjs |
| N23 | 판단층 | X | prompt-router | bridge/hooks/prompt-router.mjs |
| N24 | 강제층 | X | pre-commit | bridge/githooks/pre-commit |
| N25 | 강제층 | X | aa-impl 자동커밋 | 없음 |
| N26 | 강제층 | X | done-gate | bridge/hooks/done-gate.mjs |
| N27 | 판단층 | X | 시계열 집계 지침 | 없음 |
| N28 | 강제층 | X | 회귀 스위트 격리 | 없음 |
| N29 | 강제층 | X | 회귀 스위트 cleanup | 없음 |
| N30 | 강제층 | X | done-gate | bridge/hooks/done-gate.mjs |
| N31 | 강제층 | X | done-gate | bridge/hooks/done-gate.mjs |
| N32 | 강제층 | X | pre-commit | bridge/githooks/pre-commit |
| N33 | 판단층 | X | 평가 스위트 격리 | 없음 |
| N34 | 강제층 | X | done-gate | bridge/hooks/done-gate.mjs |
| N35 | 판단층 | X | aa_delegate escaped(telemetry, 차단아님) | 없음 |
| N36 | 판단층 | X | 벤치 전 커밋 절차 + regression reset--hard 임시 clone 격리 | bench/regression.sh |
| N37 | 강제층 | X | regression done-gate 케이스 hermetic(임시 dirty/non-git cwd) | bench/regression.sh |

## 요약

사고 37건 중 bench 커버 18건, gate 방어 30건, 미방어(gap) 목록:
- `N20`: Coder 미커밋 시 AA 런타임(aa-impl.mjs) 자동 커밋 처리 (상주 훅 탐지기 없음)
- `N25`: status 와 무관하게 산출물 자동 커밋 고정 (상주 훅 탐지기 없음)
- `N27`: 세레나 사용률 시계열 집계 지침 (상주 훅 탐지기 없음)
- `N28`: 회귀 스위트 git add 대상 파일 한정 격리 (상주 훅 탐지기 없음)
- `N29`: 회귀 스위트 trap cleanup EXIT 보장 (상주 훅 탐지기 없음)
- `N33`: regression.sh 내부 git 조작에 따른 변이 테스트 비결정성 (상주 훅 탐지기 없음)
- `N35`: G2 worktree 탈출 런타임 감지(escaped=telemetry, 차단 아님 — 상주 훅 탐지기 없음)
