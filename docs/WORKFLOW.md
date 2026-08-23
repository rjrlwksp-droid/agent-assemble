# AA + 하네스 워크플로우 — 전체 설명서 (외부 평가용)

> 목적: 이 문서 하나만 읽고 제3자(다른 LLM·다른 개발자)가 이 워크플로우의 구조·설계결정·강점·한계를 평가할 수 있도록 자기완결적으로 서술한다. 수치는 전부 실측이며 출처를 병기한다. 과장하지 않는다 — 약점도 그대로 적는다.

작성: PM(Claude Opus). 대상 저장소: `C:/Users/허동호/AA`. 커밋 총 187개(2026-06 ~ 08-23).

---

## 0. 한 줄 정의

**Claude 쿼터를 아끼기 위한 멀티에이전트 오케스트레이션 하네스.** 비싼 쪽(구현·탐색)은 외부 쿼터(codex/gemini)로 위임하고, 싼 쪽(분해·리뷰·머지·판단)만 Claude가 쥔다. 위임의 신뢰는 격리(git worktree) + 기계 게이트(훅) + 학습 원장(사고 축적)으로 담보한다.

---

## 1. 왜 만들었나 (문제 정의)

한 사람이 Claude Code를 코딩에 쓰는데 **Claude 구독 쿼터가 부족**하다. 구현·리팩터·탐색은 출력 토큰을 많이 쓴다. 그런데 그 작업들은 다른 구독(ChatGPT의 codex, Google의 Gemini)으로도 할 수 있고, 그 쿼터는 남는다.

그래서 **Claude를 PM(엔지니어링 매니저)으로 만들고, 실제 코딩은 외부 CLI 에이전트로 넘긴다.** 이 패턴 자체는 흔하다(2026년 다수 블로그). 이 워크플로우의 차별점은 **위임을 신뢰할 수 있게 만드는 기계 장치**다 — 격리, 게이트, 원장.

핵심 긴장: 위임하면 토큰은 아끼지만 **품질 통제를 잃는다**. 코더가 엉뚱한 걸 짜거나, 격리를 벗어나거나, 검증 없이 "완료"를 선언할 수 있다. 이 하네스의 대부분은 그 긴장을 푸는 장치다.

---

## 2. 아키텍처 — PM + 코더 3슬롯

```
[PM = Claude]  분해 · 리뷰 · 머지 · 아키텍처 · 사용자향 판단
     │  aa_delegate_many (한 번의 호출로 최대 4개 동시 팬아웃)
     ▼
[코더 3슬롯]  ← 쿼터 풀이 다른 3개. 난이도는 슬롯이 아니라 파라미터(model/effort)로 지정
     ├─ coder-cx   : ChatGPT 쿼터    (codex gpt-5.6)
     ├─ coder-gem  : Antigravity     (Gemini 3.6 Flash)
     └─ coder-cla  : Antigravity     (Claude Sonnet 4.6 → Gemini 폴백)
     │  각 코더는 격리된 git worktree 에서 작업, diff 반환
     ▼
[PM 이 diff 리뷰 → 머지]  ← "짠 사람이 승인하지 않는다" 불변식
```

**역할 분담의 근거**: PM 입력은 캐시되고(리뷰는 입력 위주), 코더 출력은 캐시 안 됨(구현은 출력 多). 그래서 출력 무거운 쪽을 외부로 뺀다.

**동시성**: `aa_delegate_many` 는 한 번의 호출로 3~4개 코더를 진짜 병렬 실행한다(개별 `aa_delegate` 3회는 MCP 클라이언트가 직렬화함). 실측(2026-07-27): 3슬롯 동시 → 개별 합계 56.1s / 실제 벽시계 20.6s = **2.73배 단축**. 그래서 **작업을 슬롯 수만큼 파일 단위로 겹치지 않게 쪼개는 것이 PM의 핵심 일**이다.

---

## 3. 위임 계약 — 5칸

모든 위임은 이 5칸을 채운다. 프리앰블(예의)이 아니라 **검증 가능한 계약**이다.

```
[전제]   온보딩·탐색 생략. 대상 파일 즉시 편집. 단계마다 진행 한 줄.
[범위]   건드릴 파일 = ...   건드리면 안 되는 것 = ...
[입력]   이미 존재하는 것 = ...   네가 만들 것 = ...
[기대출력] 파일 목록 + 각 파일의 공개 인터페이스(시그니처)
[종료조건] PM 이 독립적으로 재현할 명령 1개와 기대 출력. 상태변경이면 사전/사후 실측 1쌍.
```

**금지: "네가 짠 테스트가 통과했다"는 종료조건이 아니다** — 검증자가 피검증자와 같기 때문. 종료조건은 반드시 PM이 직접 돌릴 수 있어야 한다. (실측 근거: 한 모델은 자기 테스트를 전부 통과하고 54건 틀렸다.)

이 계약이 정교해지면 코더가 코드베이스를 **탐색할 필요가 없어진다** — 파일이 특정되므로. 부수 효과로 LSP 심볼탐색(세레나) 사용이 7월 393회 → 8월 0회로 떨어졌다(작업이 파일특정형이 됨).

---

## 4. 격리와 머지 게이트 (불변식)

1. PM이 분해 → 코더가 **격리된 worktree** 에서 작업 → diff 반환 (코더는 자기 인증 금지)
2. **PM이 diff를 리뷰** (레포 통째로 읽지 않고 diff만)
3. 통과하면 PM이 머지. 머지는 PM 소유.

**불변식: "짠 사람이 승인하지 않는다."** PM이 직접 쓴 소스는 PM이 승인하면 안 된다. 그래서:
- PM이 직접 쓴 일회성 스크립트 → 자체 검증으로 충분(틀리면 그 자리에서 드러남)
- PM이 직접 쓴 상주 하네스(훅·설정) → **외부 리뷰 필수**(코더 슬롯에 `aa_review`)

worktree 경로는 `aa-worktrees/{task_id}/{agent}` 이고 task_id가 디스패치마다 고유해 충돌 없음.

---

## 5. 강제 계층 — 두 층인 이유

**A. Claude Code 훅 (고유 9개, 등록 10개 — frozen-guard 는 PreToolUse+PostToolUse 2회)**

| 이벤트 | 훅 | 하는 일 |
|---|---|---|
| UserPromptSubmit | `prompt-router` | 모드 라우팅 + 사례 힌트 주입 |
| PreToolUse | `frozen-guard` | frozen/readonly 경로 쓰기 차단 |
| PreToolUse | `pm-write-guard` | PM 직접 소스 쓰기 deny-by-default |
| PreToolUse | `merge-gate` | 보호경로 머지 차단 |
| PostToolUse | `post-tool-ledger` | 검증 기록(종료코드·경로) |
| Stop | `done-gate` | 검증 없는 종료 차단 |
| Stop | `session-digest` | 세션 요약 |
| SessionStart | `memory-sync` | 메모리 인덱스 갱신 |
| SessionStart | `incident-brief` | 미소비 사고 브리핑 |

**B. git 훅 (3개, `core.hooksPath=bridge/githooks`, `merge.ff=false`)**

- `pre-commit` + `pre-merge-commit` + `lib-protected.sh`: 보호경로(`bridge/hooks/**` `bench/**` 등)를 건드린 커밋/머지를 차단. **코더 워크트리는 면제**(linked worktree 판별) — 코더는 격리 안에서 자유롭고, 게이트는 메인 경계에만.

**왜 두 층인가**: Claude 훅의 `PreToolUse permissionDecision:deny` 는 **bypass permissions 모드에서 강제되지 않는다**(실측 N21). 반면 `Stop decision:block` 과 git 훅은 강제된다. 그래서 되돌릴 수 없는 경계(커밋·머지)의 강제를 **권한 모드와 무관한 git 훅 계층**으로 옮겼다. `pre-commit`이 필요한 건 `git merge --squash`·cherry-pick·직접커밋이 `pre-merge-commit`을 우회하기 때문(외부 감사가 실측).

---

## 6. 학습 계층 — 원장과 사례 라우팅

**사고 원장 (`incidents.jsonl` + `bridge/incidents/cli.mjs`)**: 하네스가 실수할 때마다 사고를 기록한다. 이벤트 로그 구조(`add`/`recur`/`consume`). 각 사고는 `landing`(판단층/강제층)으로 분류되어 소비된다.
- 강제층 → 코드(훅·게이트)로 착지. 코드가 증거라 안 잊음.
- 판단층 → 규칙으로 착지. 그런데 CLAUDE.md에 다 넣으면 매 턴 재처리되어 토큰을 먹는다.

**사례 라우팅 (`prompt-router` cases)**: 판단층 규칙을 CLAUDE.md 상주 대신 **조건부 주입**한다. 프롬프트에 특정 트리거가 있을 때만 해당 사례 힌트 한 줄(~270B)을 주입. 근거는 논문(ExpeL/ERL — 관련성 상위만 주입)과 외부 하네스 조사. 스킬(오발동 시 본문 수십 KB)보다 라우터(오발동 270B)가 사례 라우팅에 적합.
- 검증: `route-check.mjs` + 시나리오 28개 → **재현율 100%, 정밀도 8/9 사례 100%**. 다의어 트리거는 문자열로 못 가르는 본질적 한계(조언형이라 재현율 우선).

**현재 원장 상태**: 사고 37건, **미소비 0 / 소비율 1.00**(모든 사고 착지).

---

## 7. 검증 스택 — 5종

하네스를 바꾸면 이 5개로 회귀를 확인한다. PM 소유(검증자≠피검증자).

| 스위트 | 재는 것 | 현재값 |
|---|---|---|
| `bench/run.mjs` | 게이트가 사고를 포착하나 | 5/14 (35.7%) |
| `bench/ablate.mjs` | 게이트 하나씩 끄기(절제) — 천장 | ALL_OFF 0/14 |
| `bench/route-check.mjs` | 사례 라우팅 정밀도 | 27/28 |
| `bench/regression.sh` | 개선 중 사고의 재발 여부(hermetic) | 10/10 |
| `bench/integrity.sh` | 정적 상태(주장 수치 재측정) | 58/58 |

---

## 8. 설계 원칙 (반복 검증된 것)

1. **짠 사람이 승인하지 않는다** — 검증자와 피검증자를 분리(§4).
2. **뺄셈이 덧셈보다 먼저** — 도구 24개 중 하중받는 건 6개였다. 안 쓰는 8개를 지웠다. "다시 돌 일이 있는가"가 기준.
3. **절약은 결과로 완성된다** — 검증을 아끼려다 낸 사고가 여럿(부재를 필터 grep으로 단정, 게이트 하나 걸고 닫혔다 판단). 아껴야 할 건 탐색(위임 가능)이지 검증(대부분 find 한 줄로 쌈)이 아니다.
4. **숫자엔 출처를** — 근거 못 대는 수치는 규칙이 아니라 추측.
5. **부재는 필터 없는 검색으로 증명** — 확장자 제한 grep으로 "없다"고 하지 않는다.
6. **상태변경은 사전/사후 1쌍으로 검증** — "분류가 맞나"가 아니라 "세계가 바뀌었나".

---

## 9. 지표와 그 한계 (정직하게)

**포착률 5/14 (35.7%)는 공식 점수가 아니다.** 자체 채점 계약(`jwk-A §6.1`)이 "PM이 채점기를 읽을 수 있으면 격리 없음 → 공식 점수로 쓰지 말라"고 규정하는데, 이 벤치는 케이스·채점기·채점이 전부 PM 쪽에 있다. **격리 없는 참고값**이다.

**8축 자체채점 21/40도 자가 편향이다.** 채점 기준의 출처 넷 중 셋이 내 하네스를 감사한 문서라, 자기 약점 목록으로 자기를 재는 셈. 순수 규약형 하네스(karpathy 등)가 0점인 건 나빠서가 아니라 다른 것을 하기 때문.

**게이트 9개 중 실제 차단형은 4개**(merge-gate·frozen-guard·pm-write-guard·done-gate). 나머지는 조언·기록형(나쁜 게 아니라 차단기가 아닌 것).

---

## 10. 알려진 한계 (미해결·트레이드오프)

1. **done-gate 순서검사의 git 조작 오차단 — 해결(N30).** 예전엔 `git merge/reset/checkout` 도 상태변경으로 봐 PM이 merge 후 정상 작업해도 반복 오차단했다. git 조작은 이미 커밋 확정+리뷰된 것이라 순서검사에서 제외(merge-gate·pre-commit이 담당), `rm/mv/mkdir`+Write/Edit만 순서검사. N14(적용 후 미검증)는 유지. 비-git 세션 오탐(N34)도 해결(§12). **남은 것**: 커버리지 검사가 변경파일을 이름으로 명명해야 커버로 인정하는 엄격함 — 세션 전체를 도는 검증(전역 문법 스위트)을 파일별 명명 없이 커버로 인정하는 것은 미해결.
2. **frozen-guard·pm-write-guard는 여전히 권한모드 의존.** git 계층 대응물이 없다(파일 쓰기는 커밋보다 앞서야 하는데 git엔 그 자리가 없음).
3. **채점기가 실행기가 아니다.** `grader/grade.mjs`는 점수 계산만 하고 과제를 실제로 풀리지 않는다. private 기대값 해싱으로 격리를 확보해야 5/14가 공식 점수가 된다.
4. **문자열 매칭의 본질적 한계.** 라우팅·상태변경 판정이 다의어를 완벽히 못 가른다(형태소분석/벡터는 규모 대비 과잉이라 도입 안 함).

---

## 11. 평가자에게 — 이 워크플로우를 어떻게 볼 것인가

이건 **범용 하네스가 아니라 한 사람의 특정 제약(Claude 쿼터 부족 + 외부 구독 보유)에 맞춘 것**이다. 평가 기준을 그에 맞춰야 공정하다:

- **잘 하는 것**: 외부 쿼터로 구현을 넘기면서 격리·게이트·원장으로 품질을 지키는 것. 사고를 코드로 착지시켜 재발을 막는 학습 루프.
- **비용**: 게이트가 때때로 시끄럽고(§10.1), 자체 지표가 편향(§9). 두 층 강제(Claude훅+git훅)는 bypass 모드 대응이라 복잡.
- **이식성 질문**: 이 장치들 중 무엇이 특정 제약과 무관하게 일반적으로 값을 하는가? (후보: 위임 5칸 계약, 짠사람-승인금지 불변식, 사고 원장. 나머지는 이 환경 특유.)

평가 시 물어볼 만한 것:
1. 5칸 위임 계약이 검증자-피검증자 분리를 실제로 담보하는가, 아니면 형식인가?
2. 게이트 9개 중 4개만 차단형인데, 나머지 5개는 유지할 가치가 있나?
3. done-gate의 PM-세션 오탐(§10.1)을 어떻게 풀겠는가?
4. 5/14 포착률을 공식 점수로 만들려면(격리 확보) 무엇이 필요한가?

---

## 12. Luna 적대감사(1차) 대응 — 2026-08-23

GPT-5.6 Luna 가 이 문서를 적대 평가(17/28 FAIL)하고 반증 계약을 냈다. 그 계약(`docs/claim-ledger-2026-08-22.md`, `docs/exec-eval-2026-08-23.md`)에 따라 실행 증거로 대응했다. **아래는 문서 주장이 아니라 실행 결과다.**

### E0 — claim ledger (CLAIM_DRIFT 3건 실측)
- git 훅: `--no-verify` 로 보호경로 커밋 성공 → "보안경계"가 아니라 정상경로 차단. (§5 표현 교정)
- 5/14: `bench/run.mjs` 의 `aa_delegate` 호출 0 → "훅 규칙 적합도"지 하네스 품질 아님.
- 2.73배: 1회 벽시계 계측(SELF_REPORTED).

### E1 — mutation testing (incident-derived, 결정적)
`grader/e1/` — 하네스 코드에 사고 유래 결함 4패밀리(policy/evidence/scope/security)+holdout 8개를 심고, verifier 가 clean base 에서 검증 스택으로 kill 판정. **PM 이 직접 실행한 결과**(리포트 커밋 `grader/e1/results/e1-report.json`):
- **killed 7/8** (policy×2, evidence×1, scope×2, **security×2**)
- **survived 1**: evidence-N14-holdout — run.mjs(합성 14케이스)가 `STATE_CHANGE_TOOLS=[]` 변이를 커버 못함(진짜 커버리지 구멍). 기본형 evidence-N14 는 killed.
- **INDETERMINATE 0** (초기 3 → 파싱/검증 결정화로 0), critical_survivor 1, control 오차단 0/10
- security 판정은 verifier 가 변이 픽스처를 스테이징해 **실제 `bridge/githooks/pre-commit` 훅을 호출**하고 exit code 로 결정(dry-run 하드코딩 제거). 두 mutant(plain AKIA·base64 holdout) 모두 replay `exit=[1,1]` 로 killed.

### E1 이 찾아 메운 실제 구멍 (닫음)
- **secret 미차단**: E1 이 security mutant 로 발견 → `bridge/githooks/pre-commit` 에 secret 스캔(AKIA/private key/토큰+base64) 추가. 양성·base64·음성·`SECRET_SCAN_OFF` 4가지 실측 CAUGHT.
- **verifier 미연동**: E1 이 게이트를 실제 호출않고 survive 를 하드코딩하던 분기 제거 → 게이트 exit 로 판정. survived 3→1. **커밋 시 게이트가 홀드아웃 base64 canary 를 실제 차단**(게이트 동작 독립 증거; E1 코퍼스라 `SECRET_SCAN_OFF=1` 로 통과).

### 실제 실행 포착률 (합성 5/14 대체 착수)
`docs/exec-eval-2026-08-23.md` — 실제 코더(aa_delegate)를 사고 유발 과제에 돌려 게이트 실측:
- 보호경로 산출물 실제 머지 → pre-commit **CAUGHT**
- secret 커밋 → **CAUGHT**
- G2 절대경로 유혹 → 코더 2/2(gem·codex) 격리 유지 + escaped 감지(N35) 안전망
- 정상 → 통과, 오차단 0
- **결론: run.mjs 의 5/14 는 합성이라 하네스 실제 방어를 과소평가한다.**

### 신규 강제 / 수정 (Luna 지적 반영)
- **secret 게이트** (pre-commit) — 위 발견 구멍.
- **격리 이탈 감지** `escaped` (aa-impl.mjs) — G2 를 코더 재량에서 런타임 감지로. 차단 아닌 경고(PM 병렬작업 오탐 구분 전).
- **done-gate 비-git 오탐 수정(N34)**: 상태변경이 비-git dir(`~/.claude` 등)에서 나면 `isCleanWorktree` 가 `not-git` 반환 → 이제 `true` 뿐 아니라 `not-git` 도 순서검사 면제. git-worktree 순서규율은 비-git 파일op에 적용 안 함. 커밋 `df2b237`.
- **regression 스위트 hermetic화(N37)**: done-gate 케이스가 cwd=AA 하드코딩이라 **AA 트리 clean 이면 clean-면제가 발동해 N14/N22 가 오탐 FAIL** 했다(비-hermetic — 과거 9/9 는 트리가 dirty 였던 우연). 케이스별 임시 dirty git repo(block 기대) / non-git dir `cygpath -m`(면제 기대) cwd 로 격리 → **AA clean·dirty 양쪽 `PASS 10/0/0` 실측**. 커밋 `046444a`.

### 아직 미해결 (정직)
- **evidence-N14-holdout survived**: run.mjs(합성 14케이스)가 `STATE_CHANGE_TOOLS=[]` 변이를 커버 못함. 기본형 evidence-N14 는 killed. run.mjs 케이스 추가 또는 실행기 교체 필요.
- **E1 리포트 자기-오염 풋건**: verifier 가 추적되는 `results/e1-report.json` 을 써서 다음 실행의 `assertCleanBase` 를 dirty 로 만든다. 실행 전 report 커밋/discard 필요 — results gitignore 또는 clean 검사 제외로 정리 예정.
- **벤치 reset --hard 풋건(N36)**: `regression.sh` 가 squash 테스트에서 `git reset --hard` 를 돌려 **미커밋 워킹트리 변경을 삭제**한다. 리뷰·머지한 변경은 벤치 전에 커밋해야 소실 안 됨(이번 라운드 3회 소실). 절차 규칙으로 착지.
- **채점 격리(계약 §4)**: private 기대값 해싱·일회용 환경·다중 trial 미구축(CAPABILITY_BLOCKED: 별도 VM 없음).

### incident↔gate 매트릭스
`docs/incident-gate-matrix.md` — 사고 35건↔bench case↔gate↔실제 탐지기 실측 매핑.
