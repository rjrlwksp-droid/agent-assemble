# 하네스 v2 설계 — 루브릭 기반 격차 진단과 보강

2026-08-19. `docs/skill-quality-rubric.md`의 **D. 하네스 평가용 변환표**를 사용자 하네스에 적용하고, `docs/harness-survey-{a,b}.md`가 조사한 외부 하네스 6종에서 실제로 작동하는 기제만 골라 이식한다.

## 0. 평가 대상 = 현재 사용자 하네스

| 층 | 실체 | 강제 강도 |
|---|---|---|
| 계약 | `~/.claude/CLAUDE.md` (위임 5칸, 머지 게이트, 종료조건, 증거 보고) | **Soft** |
| 라우팅 | `~/AA/aa.config.jsonc` (슬롯 3개, 체인 폴백, model/effort 오버라이드) | **Hard** (실제 파라미터) |
| 실행 게이트 | `~/.claude/hooks/merge-gate.mjs` (PreToolUse) | **Hard** (2건) |
| 기억 | `~/.claude/hooks/memory-sync.mjs` (SessionStart) | 부수효과 |
| 팬아웃 | `~/AA/bridge/` (aa-run, 매니페스트 7, 오라클) | **Hard** (오라클) |

`merge-gate.mjs`가 거는 하드 차단은 정확히 둘이다 — dirty worktree 제거(`:97`), 0-커밋 no-op 머지(`:119`). 둘 다 `# DISCARD-OK` 주석으로 우회 가능하고, 모든 예외 경로가 `exit 0`(fail-open, `:27`)이다.

## 1. 8축 채점 (0/1/2)

| 축 | 점수 | 근거 |
|---|:--:|---|
| 1. 진입·이탈 경계 | **2** | CLAUDE.md가 "직접 해도 되는 것" 4항목과 위임 대상을 조건과 함께 분리 선언 |
| 2. 입력 결정 컴파일 | **2** | 난이도(상/중상/중/하)→model·effort 표 + 상향 트리거 3종이 명시 |
| 3. 컨텍스트 라우팅 | **2** | "대상 파일을 먼저 정독하지 마라", "두 번째 탐색이면 재분해" 등 예산 규칙 존재 |
| 4. 산출 계약·추적 | **1** | 완료 보고 형식은 정의됐으나 **저장 위치·구조화 레코드가 없다.** 대화가 끝나면 소실 |
| 5. 불변식 제약 언어 | **2** | "짠 사람이 승인하지 않는다", effort ultra 금지, 슬롯 중복 금지가 예외까지 명시 |
| 6. 실행 검증 | **1** | 오라클은 매니페스트에 있으나 **PM이 오라클을 돌렸는지 검사하는 장치가 없다** |
| 7. 진단·복구 상태 | **1** | merge-gate는 사유·우회법을 출력하나, 재시도/에스컬레이션 상태 전이가 없다 |
| 8. 유한 분류 체계 | **2** | 난이도 4분류 → 슬롯·모델·effort 매핑이 닫혀 있다 |

**합계 13/16.** 낮은 축은 전부 같은 뿌리다 — **선언은 있는데 그 선언을 검사하는 기계가 없다.**

## 2. 오늘 세션에서 실증된 격차 3건

설계가 아니라 실측이다. 이번 세션에서 실제로 발생했다.

| # | 사건 | 무엇이 막지 못했나 |
|---|---|---|
| G1 | `coder-cla`가 frozen인 `bridge/fanout.schema.json`을 재작성 → 매니페스트 3개 89개 위반 | 매니페스트가 `frozen`을 선언하지만 **그 선언을 강제하는 것은 PM의 눈뿐** |
| G2 | `coder-cla`가 worktree를 벗어나 메인 레포에 직접 씀 → `file_diff` 빈 채로 파일은 이미 main에 | merge-gate는 `git merge`만 본다. **머지를 거치지 않은 침입은 무방비** |
| G3 | 코더 3명 모두 커밋 안 함 → `merge_cmd`가 빈 머지 | merge-gate가 **잡도록 설계돼 있었으나**, PM이 `git merge` 대신 복사해서 미발동 |

G3이 핵심 교훈이다. 게이트는 존재했는데 **우회 경로가 더 편해서** 발동하지 않았다. 하네스는 "옳은 길을 막지 않는 것"이 아니라 **"틀린 길이 더 어렵게 만드는 것"**이어야 한다.

## 3. 외부 6종에서 채택/기각

| 리포 | 강제 | 판정 | 사유 |
|---|---|---|---|
| **fable-ish** | **Hard** (Stop 훅 `{"decision":"block"}`) | **채택** | 유일하게 진짜 기계적 종료 게이트. 단 `has_successful_verification`이 커버리지를 안 봐서 무관한 테스트로도 통과 — **이 결함은 고쳐서 이식** |
| **fablecodex** | **Hard** (`sys.exit`) | **채택** | findings 원장 + 최종 검증 게이트. 축4·6 격차에 정확히 대응 |
| **andrej-karpathy** | Soft (66줄) | **채택** | 가볍고 코더 상시 헌장으로 최적. AA 코더엔 현재 상주 헌장이 **없다** |
| **fablize** | 혼합 | **부분** | `finish-the-work.sh` 정규식 아이디어만. ⚠️ `setup.sh`가 **동의 없이 GitHub Star를 자동 부여** — 설치 금지 |
| **harness** | Soft (코드 0줄) | **기각** | Claude Code `TeamCreate` 종속. AA 3슬롯 구조와 런타임이 충돌 |
| **deo-harness** | Soft (문구 주입) | **기각** | Claude Code에 effort 파라미터가 없어 "루틴 작업이다" 같은 **문구로 흉내**낸다. AA는 `aa_delegate({model, effort})`로 **실제 파라미터**를 넘긴다 — 이미 더 구체적이다. fresh-context verifier 격리 패턴만 참고 |

## 4. 보강 항목

### H1 — done-gate (축 6, 7 / 격차 G3)
`~/.claude/hooks/done-gate.mjs` + PostToolUse 원장.

세션에서 소스 파일이 변경됐는데 **그 변경을 겨냥한** 검증 명령이 exit 0으로 돌지 않았으면 Stop을 차단한다. fable-ish의 커버리지 결함을 고쳐 이식한다 — 성공한 아무 명령이나가 아니라, 변경된 경로를 인자·cwd·출력에 포함한 명령이어야 한다. 2회 차단 후 경고로 완화(무한 루프 방지), 모든 예외는 fail-open.

### H2 — frozen-guard (축 5 / 격차 G1·G2)
`~/.claude/hooks/frozen-guard.mjs` + PreToolUse.

`bridge/manifests/*.json`의 `frozen`·`readonly`를 읽어, 그 경로를 건드리는 머지·복사·쓰기를 거부한다. G2를 막기 위해 **머지 경로만이 아니라 worktree 밖 경로로의 직접 쓰기**도 본다.

### H3 — coder charter (축 1, 5)
`bridge/charter/coder-charter.md`. karpathy 4원칙을 AA 코더 계약으로 번역해 모든 `aa_delegate` 프롬프트에 상시 선행 주입. 60줄 이하 유지.

### 이번 라운드 보류
- **findings 원장**(fablecodex) — 축 4의 근본 해결이지만 H1과 원장 구조를 공유해야 하므로 H1 안정화 후.
- **worktree escape 자동 탐지** — 훅으로 잡기 어렵다. 우선 H2로 피해를 막고, 탐지는 `aa-fanout` 절차에 수동 확인으로 둔다.

## 5. 불변식

PM이 이 계획을 썼으므로 **PM이 구현하면 안 된다**(짠 사람이 승인하지 않는다). H1~H3은 코더 슬롯이 구현하고, PM은 훅을 실제로 발동시켜 검수한다. 훅은 상주 하네스이므로 조용히 실패할 수 있다 — 종료조건은 반드시 **차단이 실제로 일어나는 것을 관찰**하는 형태여야 한다.
