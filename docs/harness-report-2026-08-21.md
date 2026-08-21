# 하네스 평가 보고서 — 2026-08-21

작성: PM(Claude). 이 문서의 모든 수치는 **PM이 직접 돌린 명령의 출력**이다.
코더가 보고한 수치는 채택하지 않았고, 재현 명령을 각 절에 함께 적었다.

---

## 0. 한 줄 판정

> **AA는 과잉이었고, 오늘 조금 덜 과잉이 됐다. 부족한 것은 강제력이 아니라 커버리지다.**
> 비교군 어느 것보다 기계 강제가 강하지만, 실제 사고 14건 중 **5건**만 잡는다.
> 그리고 코더용 헌장이 코더가 아니라 **PM 컨텍스트로 잘못 배달되고 있었다** — 4번 항목의 가설은 실측으로 맞았다.

---

## 1. 오늘 닫은 것 (인계 문서 §1·§2·§3)

| 항목 | 사전 | 사후 | 재현 명령 |
|---|---|---|---|
| `bridge/tools` 실행 파일 | 10 | **6** | `ls bridge/tools/*.mjs \| wc -l` |
| 채점 기준 앵커 (8축 × 6단계) | 24 (0/3/5만) | **48** | `grep -cE '^\| [0-5] \|' docs/harness-scorecard-criteria.md` |
| 축별 측정 명령 | 0 | **8** | `grep -c '측정 명령:' docs/harness-scorecard-criteria.md` |
| 기준표 내 형용사 판정어 | 있음 | **0** | `grep -nE '적절\|충분\|양호\|우수' docs/harness-scorecard-criteria.md \| wc -l` |
| 절제 실험 하네스 | 없음 | **있음** | `node bench/run.mjs` / `node bench/ablate.mjs` |

삭제한 4개(`commit-compliance` `memory-budget` `state-hygiene` `routing-apply`)는
`~/.claude/settings.json` 등록 0건 · 레포 내 호출자 0건인 일회성 감사기였다.
산출 수치는 `docs/tool-triage-2026-08-21.md` 로 옮겨 보존했다. **코드는 지우고 결과는 남겼다.**
`validate_manifests.py` 는 호출자 0건이라 같이 지웠다. **최초 조사에서 이것을 "파일이 존재하지 않는 유령"이라고 단정했는데 틀렸다** — grep 확장자에 `.py` 를 빼먹었고, 파일은 5,133 bytes 로 실재했다(커밋 `0c77c35`). 무결성 검사에서 잡아 문서 4곳을 되정정했다(N23).

---

## 2. 절제 실험 — AA의 진짜 포착률

대조군은 다른 하네스가 아니라 **게이트를 끈 이 하네스**다.

```
node bench/run.mjs     → TOTAL caught=5 / denom=14 (35.7%)
node bench/ablate.mjs  → ALL_OFF caught=0 / denom=14 (0.0%)
```

- **기본선 5/14 (35.7%)** — 사고 원장의 양성 14건 중 5건만 게이트가 차단한다.
- **천장 검사 통과** — 전 게이트 OFF 시 0건. 즉 잡힌 5건은 실제로 게이트가 잡은 것이다.
- **음성대조 4/4 통과** — N14 N16 N17 N18 은 오탐 없이 전부 PASS.
- **재현불가 6건** (G6 G7 G8 N5 N11 N12) 은 숨기지 않고 분모 14에 남겨 miss 로 계상했다. (N15 교훈)

### ⚠ 이 5/14 는 공식 점수가 아니다 — 격리 없음

`docs/jwk-A-mechanism-and-scoring.md` §6.1 은 이렇게 못박아 뒀다:

> PM이 private grader 파일을 읽을 수 있다면 부정행위 방지는 성립하지 않는다.
> 그 경우 결과에는 "격리 없음"을 명시하고 공식 점수로 쓰지 않는다.

이번 벤치는 **케이스도 채점기도 채점도 전부 PM 쪽에 있다.** Supervisor 도, private grader 도, `base_sha`/`diff_hash` 동결도 없다.
따라서 **5/14 는 참고값(디버깅용)이지 공식 점수가 아니다.** 절제 실험의 방향(§6.2 사고→회귀 과제)만 맞고 신뢰 경계(§6.1)는 아직 없다.

### 게이트별 한계 기여 (그 게이트만 껐을 때 잃는 건수)

| 게이트 | 한계 기여 | 오프스위치 |
|---|---|---|
| `merge-gate` | **2** | `MERGE_GATE_OFF` |
| `frozen-guard` | **1** | `FROZEN_GUARD_OFF` |
| `pm-write-guard` | **1** | `PM_WRITE_GUARD_OFF` |
| `done-gate` | **1** | `DONE_GATE_OFF` |
| `prompt-router` `incident-brief` `memory-sync` | **0** | 있음 |
| `post-tool-ledger` `session-digest` | **측정 불가** | 오프스위치 없음 |

**매 세션 도는 훅 9개 중 사고를 실제로 차단하는 것은 4개다.**
나머지는 조언·기록형이다 — 나쁜 게 아니라 *차단기가 아닌 것*이고, 지금까지 그 구분이 없었다.
`post-tool-ledger`·`session-digest` 는 오프스위치가 없어 기여를 측정조차 못 한다.
이건 축2의 약점이 아니라 **계측의 구멍**이다.

---

## 3. 비교 평가

### 3-1. 비교군과 선정 사유

| 하네스 | GitHub 스타 | 왜 넣었나 |
|---|---|---|
| `affaan-m/ECC` | **241,560** | 훅 23개 등록 + 규칙 122개. 8축으로 잴 수 있는 유일한 초대형 |
| `multica-ai/andrej-karpathy-skills` | **204,634** | 순수 규약형. AA Charter 로 이미 채용된 그것 |
| `obra/superpowers` | 최다 스킬 레포 | TDD 강제형 방법론 |
| `thedotmack/claude-mem` | **91,390** | 컨텍스트 압축 — 4번 항목 직결 |
| `mksglu/context-mode` | **20,034** | 출력 외부화 — 4번 항목 직결 |
| 기존 5종 | — | `fablize` `fable-ish` `deo-harness` `ufc-harness` `revfactory/harness` (기채점) |

스타 수는 GitHub Search API 실측이다:
`curl "https://api.github.com/search/repositories?q=claude+code+skills&sort=stars"`

### 3-2. 8축 총점

| 하네스 | 총점 (/40) | 성격 |
|---|---|---|
| **AA** | **21** | 기계 강제형 |
| ECC | 5 확정 + 4칸 측정보류 | 기계 강제형(대형) |
| superpowers | 5 | 규약형 + 훅 1개 |
| fable-ish | 11 확정 | 혼합 |
| fablize | 6 | 규약형 |
| karpathy-skills | 0 | 순수 규약형 |
| deo-harness / ufc-harness | 0 | 순수 규약형 |

**ECC의 4칸이 `—`인 것은 부재가 아니라 측정 거부다.** 읽기 전용 정적 감사로는
"7개 우회 입력 중 몇 건을 막았나" 같은 앵커를 채울 수 없어 숫자를 만들지 않았다.
이건 채점자의 정직함이고, 동시에 **8축이 정적 감사로는 못 재는 축을 절반이나 갖고 있다**는 뜻이다.

### 3-0. 왜 jwk-A §6 의 5축이 아니라 8축을 썼나 (그리고 그게 규약 이탈인 지점)

`jwk-A` §6.3 은 이미 채점 계약을 정해 뒀다 — 하드 게이트 5개(하나라도 실패 시 총점 0) +
`0.45×functional_correctness + 0.20×adversarial_regressions + 0.15×integration_quality + 0.10×verification_discipline + 0.10×efficiency`.

**8축과 §6의 5축은 서로 다른 것을 잰다.**

| | 8축 | jwk-A §6 5축 |
|---|---|---|
| 재는 것 | 하네스의 **정적 구조** (강제 비율, 배선, 원장) | 하네스가 과제를 **실제로 푸는 성능** |
| 필요한 것 | 레포 읽기 | 그 하네스를 **실행**해서 과제를 풀림 |
| 외부 하네스에 적용 | 가능 | **불가** — `karpathy-skills` `fablize` 는 실행 주체가 없다 |

외부 10종 비교에는 8축밖에 쓸 수 없었다. **그러나 AA 자신의 채점에는 §6 을 썼어야 했고, 쓰지 않았다.**
오늘 만든 `bench/` 는 §6.2(사고를 회귀 과제로)의 씨앗이지만 §6.1(신뢰 경계)·§6.3(하드 게이트+가중 5축)은 아직 없다. **이건 규약 이탈이고, 다음 세션의 1순위 후보다.**

### 3-3. 이 채점의 한계 — 자를 내가 만들었다

8축은 전부 **기계 강제**를 재고, 그 출처 넷 중 셋이 내 하네스를 감사한 문서다.
따라서 규약형 하네스가 0점인 것은 나빠서가 아니라 **다른 것을 하기 때문**이다.
그 증거가 `karpathy-skills` 다: 8축 **0점**인데 그 4대 원칙은 이미
`bridge/charter/coder-charter.md` 로 전량 채용돼 있다.
**축이 규약형의 가치를 못 본다.** 이 한계를 알고 읽어야 한다.

---

## 4. 역방향 감사 — 남들에게 있고 AA에 없는 것

점수판보다 이쪽이 값어치가 있다. 인용 경로 **53건 전수 실존 검사, 미존재 0건**으로 검증했다.

### 채택 권고

| # | 장치 | 무엇을 막나 | 출처 | 이식 비용 |
|---|---|---|---|---|
| 1 | **config-protection** | 검사 실패를 없애려고 `.eslintrc` `biome.json` 등 **검사 설정 자체를 고치는** 행위 (보호명 32개, exit 2) | `ECC/scripts/hooks/config-protection.js` (176 LOC) | 1~2파일, 150~220 LOC |
| 2 | **verification-before-completion** | 실행 결과 없이 "완료" 선언 | `superpowers/skills/verification-before-completion/SKILL.md` | `done-gate` 확장, 규약 수준 |

1번은 AA에 대응물이 정말 없다. `pm-write-guard` 는 경로를 보지 *의미*를 보지 않는다.
2번은 AA의 `done-gate` 와 겹치지만, AA는 "명령을 돌렸나"를 보고 superpowers는 "결과를 봤나"를 본다.

### 채택 불가 판정 (개인 1인 운영에서 비용만)

- **Plan Canvas Stop gate** (`ECC/scripts/hooks/plan-canvas-pending.js`) — 별도 검토자가 없으면 전달할 피드백이 없다
- **거버넌스 이벤트 캡처** (`ECC/scripts/hooks/governance-capture.js`, 334 LOC) — 승인자와 감사자가 같은 사람이면 원장이 둘일 이유가 없다
- **연속학습 관찰 루프** (`ECC/scripts/hooks/observe-runner.js`) — `memory-sync`·`session-digest` 와 중복 수집
- **응답마다 자동 format·typecheck** (`ECC/scripts/hooks/stop-format-typecheck.js`) — 의도치 않은 자동 diff를 만든다
- **멀티플랫폼 wrapper 파편화** (superpowers의 `.codex-plugin` `.cursor-plugin` `.kimi-plugin` …) — 단일 환경에는 결합도만 는다

**GateGuard**(`ECC/scripts/hooks/gateguard-fact-force.js`, 1,278 LOC — 첫 편집 전 근거 제출 강제)는
효과는 크지만 1,278줄을 유지할 일이 아니다. **보류.**

---

## 5. 과잉인가 부족인가

사용자 기준은 "내 산출물 퀄리티에 적절한 수준"이다. 그 기준으로 보면:

**과잉이었다.** 어제 도구 24개 중 하중을 받는 건 6개였고, 오늘 4개를 지워 10→6이 됐다.
비교군 전체(ECC 241K 스타 포함)와 대조해도 AA의 기계 강제는 이미 최상위다. **더 만들 이유가 없다.**

**부족한 것은 딱 하나 — 커버리지다.** 5/14. 다만 이건 게이트를 더 만들어 채울 숫자가 아니다.
재현불가 6건은 애초에 훅으로 잡을 수 있는 종류가 아니고(설치 경로 드리프트, worktree 누적, 승인 기준),
남은 MISS 2건(G2·G5)은 해당 훅이 **차단기가 아니라 조언기**여서 안 잡힌 것이다.

→ **결론: 새 게이트를 만들지 마라.** 대신 (가) 조언형을 차단형으로 승격할지 결정하고 (나) §4의 1번만 이식한다.

---

## 6. 개선 필요성 — 우선순위

| 순위 | 무엇 | 근거 | 크기 |
|---|---|---|---|
| **1** | `prompt-router` 헌장 오배송 수정 | §7 참조. 코더 헌장이 코더에게 안 가고 PM에 쌓인다 | 설정 + 주입 배선 |
| **2** | 코더 커밋 강제 | 오늘 6건 중 2건 미커밋. 미커밋 = diff 전문이 PM 컨텍스트로 | `done-gate`/디스패치 검사 |
| **3** | `post-tool-ledger`·`session-digest` 오프스위치 추가 | 지금은 기여를 **측정조차 못 한다** | 각 3줄 |
| **4** | `done-gate` 에 사후 상태 재측정 요구 | N14 — "분류가 맞나"만 재고 "세계가 바뀌었나"를 안 잰다 | 규약 + 검사 |
| **5** | ECC `config-protection` 이식 | AA에 대응물 없음 | 150~220 LOC |
| — | **하지 말 것** | GateGuard, Plan Canvas, governance capture, 연속학습 루프, 새 게이트 신설 | — |

---

## 7. 쿼터 효율화 — 사용자 가설 검증

### 7-1. 가설: "코딩·작업용 무거운 하네스를 하위 에이전트로 돌리고 클로드는 매번 로드하지 않게 한다"

**맞다. 그리고 이미 정반대로 돌고 있었다.**

`bridge/hooks/prompt-rules.json` 은 `coder-charter.md`(1,875 bytes)를
`implement` `deploy` `review` `explore` **4개 모드 전부에** 주입한다(30·61·87·114행).
그런데 `aa-impl.mjs` 와 `adapters/*.mjs` 의 charter 참조는 **0건**이다.

```
grep -rni "charter" --include=*.mjs .   → aa-impl.mjs 0건
printf '{"prompt":"구현해줘"}' | node bridge/hooks/prompt-router.mjs | wc -c
```

| 프롬프트 모드 | PM 컨텍스트 주입 |
|---|---|
| implement | **2,196 bytes** |
| deploy | 2,083 bytes |
| review | 1,929 bytes |
| explore | 2,049 bytes |
| chat | 0 bytes |

**주입량의 85~97%가 `coder-charter.md` 다.** 코더 규칙("worktree 밖에 쓰지 마라", "커밋해라")을
코더는 못 받고 PM만 매 프롬프트 받는다. 사용자가 말한 그 구조가 실재하며, 방향도 정확히 반대였다.

→ **조치: charter 를 `prompt-rules.json` 주입 목록에서 빼고 `aa_delegate` 프롬프트 조립에 붙인다.**
   PM에게는 위임 계약 5칸 안내 2줄만 남긴다.

### 7-2. 그런데 크기 순서는 charter가 아니다 — 실측 순위

| 순위 | 항목 | 실측 |
|---|---|---|
| **1** | **코더 결과의 diff 전문 반환** | 커밋 안 한 2건이 약 **36,800자**를 PM 컨텍스트로. 커밋한 4건은 **≈0** |
| **2** | 매 세션 고정 로드 | `CLAUDE.md` 9,319 + `MEMORY.md` 3,888 = **13,207 bytes** |
| **3** | charter 오배송 | 작업 프롬프트당 **1,875 bytes** |

**1번이 압도적이다. 그리고 해법이 이미 규약에 있다 — 코더가 커밋하면 반환 페이로드가 사라진다.**
오늘 실측: agy 코더 4건은 전부 커밋 → `file_diff` 빈 문자열 → 컨텍스트 비용 0.
codex 코더 2건은 미커밋 → diff 전문 반환. Charter 4항이 이미 커밋을 요구하는데 강제가 없다.
**즉 2순위 개선(코더 커밋 강제)은 규칙 준수 문제이자 곧바로 토큰 문제다.**

### 7-3. 글로벌 사례 조사

- **"Claude를 엔지니어링 매니저로" 패턴** — Claude는 아키텍처·리뷰만 하고 보일러플레이트는 Gemini/Codex CLI로 넘긴다. Gemini CLI 무료 약 1,000 req/day, Codex는 ChatGPT 구독. **AA가 이미 하고 있는 그것이고, AA는 worktree 격리 + 머지 게이트까지 있어 이들보다 앞선다.**
- **Claude 서브에이전트는 단일 스레드의 약 7배 토큰** — `Agent`/`Workflow` 툴을 피하는 현재 방침이 옳다는 외부 근거.
- **`CLAUDE.md` 는 매 턴 재처리된다** — 권고는 500 토큰 이하. 현재 9,319 bytes 는 그 기준의 여러 배다.
- **`context-mode` 실측(`BENCHMARK.md`)** — 임계 초과 출력을 외부 색인 후 포인터만 반환: 376KB→16.5KB(**96%**), 315KB→5.5KB(**98%**). 같은 문서가 **프로그래매틱 훅 98% vs 지침 파일 60%** 로 비교한다. 즉 *지침으로 줄이지 말고 훅으로 잘라라*.
- **역방향 오케스트레이션** — `Z-M-Huang/claude-codex-gemini` 는 Gemini를 오케스트레이터로, Claude를 코더로 쓴다. 쿼터만 보면 더 싸지만 **판단층을 잃는다**. 권하지 않는다.

### 7-4. 권고 (비용 순)

1. **코더 커밋 강제** — 페이로드 1순위를 0으로. 이미 있는 규칙에 강제만 붙이면 된다.
2. **charter 재배송** — 코더에게 주고 PM에서 뺀다. 설정 한 곳 + 조립 한 곳.
3. **`CLAUDE.md` 감량** — 9,319 bytes. 라우팅 실측표·과거 사고 서술은 `docs/` 로 내리고 규칙만 남긴다.
4. **대용량 출력 포인터화** — `context-mode` 방식. 위 셋을 하고도 부족하면 그때. 지금은 과잉이다.

---

## 8. 이 보고서가 재지 못한 것

- **ECC 8축 4칸** — 정적 감사로는 앵커를 채울 수 없어 `—` 로 뒀다. 실행 감사를 하면 점수가 오를 수 있다.
- **재현불가 사고 6건** — 벤치 분모에는 남겼으나 자동 재생은 못 한다.
- **`post-tool-ledger` `session-digest` 의 한계 기여** — 오프스위치가 없어 측정 불가.
- **토큰 → 쿼터 환산** — 바이트만 쟀다. 캐시 적중률과 구독 계량 방식은 관측 수단이 없다.

---

## 부록. 근거 문서

- `docs/eval/ECC.md` — ECC 8축 + 역방향 감사 (인용 16건)
- `docs/eval/superpowers.md` — superpowers 8축 + 역방향 감사 (인용 8건)
- `docs/eval/karpathy-skills.md` — karpathy 8축 + "0점인데 이미 채용됨" (인용 5건)
- `docs/eval/context-savers.md` — claude-mem / context-mode 토큰 절감 기법 7종 (인용 24건)
- `docs/tool-triage-2026-08-21.md` — 도구 11개 판정과 보존한 수치
- `bench/results/baseline.json` · `bench/results/ablation.json` — 절제 실험 원자료
