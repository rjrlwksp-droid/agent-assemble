# AA + 하네스 워크플로우 — 전체 설명서 (외부 평가용)

> 목적: 이 문서 하나만 읽고 제3자(다른 LLM·다른 개발자)가 이 워크플로우의 구조·설계결정·강점·한계를 평가할 수 있도록 자기완결적으로 서술한다. 수치는 전부 실측이며 출처를 병기한다. 과장하지 않는다 — 약점도 그대로 적는다.

작성: PM(Claude Opus). 대상 저장소: `C:/Users/허동호/AA`. 커밋 수는 문서에 박지 않는다(커밋할 때마다 stale) — **권위는 번들 MANIFEST 와 `git rev-list --count HEAD`**. 기간 2026-06 ~ 08-24.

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

**단 이는 트레이드오프다(2차 P0-8)**: 파일 특정이 caller·test·config·dynamic import 를 놓칠 수 있다. 최소 P0/P1 read-only preflight(caller/test/config 확인, 미해결 동적참조는 `UNRESOLVED_DYNAMIC` 표시)는 실험 예정 — 현재 미구현.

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

**왜 두 층인가**: Claude 훅의 `PreToolUse permissionDecision:deny` 는 **bypass permissions 모드에서 강제되지 않는다**(실측 N21). 반면 `Stop decision:block` 과 git 훅은 강제된다. 그래서 되돌릴 수 없는 경계(커밋·머지)의 강제를 **권한 모드와 무관한 git 훅 계층**으로 옮겼다. **단 git 훅은 보안경계가 아니다(2차 P0-7)**: `git commit --no-verify` 와 `git -c core.hooksPath=/dev/null commit` 로 우회된다 — 정상 Git 경로(commit·merge·squash)를 차단할 뿐 적대적 우회는 못 막는다. `pre-commit`이 필요한 건 `git merge --squash`·cherry-pick·직접커밋이 `pre-merge-commit`을 우회하기 때문(외부 감사가 실측).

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
| `bench/run.mjs` | 게이트가 사고를 포착하나(ROOT 정준값·결정적) | 5/14 (clone 3/14, §12) |
| `bench/ablate.mjs` | 게이트 하나씩 끄기(절제) — 천장 | ALL_OFF 0/14 |
| `bench/route-check.mjs` | 사례 라우팅 정밀도 | 27/28 |
| `bench/regression.sh` | 개선 중 사고의 재발 여부(hermetic) | 11/11 |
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

## 12. Luna 적대감사 대응 (1·2·3차 누적) — 2026-08-23

GPT-5.6 Luna 가 이 문서를 3회 적대 평가했다. 1차 반증계약, 2차 "파일 미전달→E3", **3차는 verifier.mjs 의 fail-OPEN 을 줄번호까지 직접 재현**(REJECT 17/28). 아래는 실행 결과이며, 재현 명령·SHA·원자료·훅 소스를 증거 번들로 함께 제출한다.

### E1 — mutation testing, disposable clone + fail-CLOSED (grader/e1/)
3차 감사가 verifier 를 fail-open 으로 재현(FAIL/INDETERMINATE 여도 exit0, 원본 오염 미감지, --out 무검증, control 등가·mutant regression 누락). **verifier 를 fail-CLOSED 로 재작성**했다:
- **exit fail-closed(P0-1)**: exit 0 은 8조건(mutant/control 전원 PASS·replay 안정·abort 없음·cleanup·self_integrity·report write·load_error 0·INDETERMINATE 0) 전부 참일 때만. `gate:{passed,reasons}` 로 사유 노출. **실측: survivor 1건 → exit 1, 8/8 → exit 0, --out ROOT내부 → exit 2.**
- **원본 격리(P0-2)**: `AA_REPO_ROOT=clone`, self_integrity 가 원본 HEAD+status(untracked 포함)+working_tree_hash 를 前後 비교. **실측 self_integrity.ok=true, 원본 트리 0줄 불변.**
- **--out 외부강제(P0-3)**: realpath 로 ROOT 내부면 시작 즉시 거부(exit 2).
- **control 실체화(P0-4)**: 각 control 이 고유 benign 커밋 + run+regression **전수 ×2 replay**, replay_stable 계산. **10/10 PASS, 오차단 0.**
- **mutant 계약(P0-5)**: `expected ∪ regression` 실행, baseline 전수통과+안정 아니면 INDETERMINATE, find occurrence=1 assert.

**최종 실측(PM 직접, 원본 불변): killed 8/8, survived 0, critical_survivor 0, control_fpr 0, gate.passed=true, exit 0, self_ok=true.** 지표는 감사관 요구대로 분리한다:
- **code mutation 6/6** (policy×2·scope×2·evidence×2 — run/regression 이 탐지)
- **security probe 2/2** (plain AKIA·base64 를 비-예외 경로에 스테이징 → pre-commit 차단). *이는 하네스 코드 변이가 아니라 scanner 입력 probe다 — 7/8/8 로 합치지 않는다.*

### E1 이 스스로 잡은 실제 결함들 (fail-closed 가 노출)
- **integrity.sh 원본 오염**: `cd "/c/..."` 하드코딩 + ROOT 전용 수치(커밋·caught=5)라 clone에서 오염·무의미 → E1 clone 검사에서 제외(run+regression). integrity 는 별도 ROOT 정적감사.
- **run.mjs 케이스 ROOT 결합**: G1(frozen-guard)이 절대경로 하드코딩이라 clone에서 미발동(clone 2/14 vs ROOT 5/14 — **감사관의 "3/14 vs 5/14" 근본원인**). `{{ROOT}}` 플레이스홀더 치환으로 이식성 확보 → clone 에서도 발동.
- **STATE_CHANGE_TOOLS dead code(등가변이)**: evidence-holdout 이 STATE_CHANGE_TOOLS=[] 를 겨냥했으나, Write/Edit 가 `ledger.commands` 에 안 들어가(post-tool-ledger 는 shell 만 기록) 그 분기가 도달 불가 = **등가변이(un-killable)**. mutation testing 이 dead code 를 정확히 발견. 홀드아웃을 라이브 표면(STATE_CHANGE_COMMAND_RE)으로 교정 → killed.

### 신규/수정 강제 (2차 유지)
- secret 게이트 non-bypassable(SECRET_SCAN_OFF 제거, E1 코퍼스만 예외) — red-team 4-probe DEFENDED.
- regression `reset --hard` 임시 clone 격리(원본 미커밋 보존), done-gate 비-git 오탐(N34) 수정, hermetic(N37).
- escaped 는 **telemetry**(감지·보고, containment 아님 — 이미 쓰인 이탈 못 되돌림).

### 아직 미해결·금지 주장 (정직)
- **git 훅 우회**: `--no-verify`/`core.hooksPath` 로 뚫린다(§5). red-team BYPASS 로 실측.
- **preflight 부재**: 위임이 caller/test/config/dynamic import 를 놓칠 수 있다(§3, 미구현).
- **경제성 A/B·private evaluator·별도 sandbox**: 미구축(CAPABILITY_BLOCKED — 별도 신뢰 VM 없음).
- **5/14**: ROOT 정준값(결정적 5/5/5)·clone 3/14(git상태 게이트 미발동). 실제 실행 성능 아님 — 과소/과대 미상. "과소평가" 결론은 exec-eval 에서 SUPERSEDED.
- **주장하지 않는 것**: 공식 포착률·5/14 과소평가·private/hidden 평가·secret 외 fail-closed·escaped containment.

### 증거 번들 (3차)
WORKFLOW·claim-ledger(current HEAD)·matrix(37/37)·exec-eval·**verifier 소스**·mutant 8·control 10·**e1-report.json(8/8,gate.passed,self_ok)**·**실제 훅 소스**(pre-commit·lib-protected·run·regression·integrity·done-gate 등)·red-team 로그·§11 수용테스트 로그·**1-명령 재현 스크립트**·MANIFEST(SHA[자기해시 제외]·커밋SHA·前後 git status).

### R4 대응 (2026-08-23, 감사관 §8/§9/§11 — 새로 열린 항목)
감사관이 fail-closed verifier의 새 구멍 3개를 직접 재현. 전부 닫음(실측):
- **빈 corpus vacuous PASS(§8)**: 빈 mutants/controls → every()=참 → gate.passed 였음. **corpus manifest 봉인**(expected.json: mutant8 ID+family, control10 ID; 불일치 시 평가 전 reject). 실측: 빈corpus → gate.passed=false, exit≠0.
- **ignored/clone-origin 원본오염(§9)**: self_integrity 가 --exclude-standard 라 gitignore 파일 오염 미탐 + clone 이 remote.origin.url 에 원본경로 노출. **수정**: self_integrity 가 tracked+untracked+**ignored** 전 파일 해시 + .git config/refs 해시까지 前後 비교, clone remote.origin 제거. 실측 self_ok=true·원본 0줄 불변.
- **secret 게이트 E1 경로 예외 통로(§11)**: grader/e1/{fixtures,mutants,controls} 전체 예외였음. **경로예외 제거 → AWS 예시키(AKIAIOSFODNN7EXAMPLE)만 allowlist, 그 외 전 경로 차단**. E1 security probe 는 런타임 non-allowlisted secret 으로 차단 확인. 실측: 예시키 통과·다른 secret 은 E1 경로서도 차단.
- **cyber-safe 재현**: 번들에 repo git-bundle(clone 시 LF — §11 CRLF 파싱깨짐 해소) + opaque **e1-selftest.sh**(PASS/FAIL·exit만 출력, 시크릿 값 미노출, 완성형 credential at-rest 0). 감사관이 한 명령으로 필터 없이 재현.
- **정직 실측 최종**: killed 8/8(code 6/6+security probe 2/2)·gate.passed·exit0·self_ok·control 10/10·원본 불변.

**아직 남은(감사관 §6/미구현)**: control 10개가 사실상 1클래스(파일추가)라 벤치정 다양성 부족(향후) · git훅 --no-verify/hooksPath 우회 · 경제성 A/B·private evaluator·별도 sandbox=CAPABILITY_BLOCKED.

### incident↔gate 매트릭스
`docs/incident-gate-matrix.md` — 사고 37건↔case↔gate↔탐지기(37/37).

---

## 13. Luna 4차 종결 + 5차 고도화 — 2026-08-24

4차 감사(REJECT 17/28)는 **fail-open 결함을 전부 닫힌 것으로 인정**하고, 남은 것을 (a)이식성 (b)corpus oracle 독립성 (c)문서/artifact 정합으로 좁혔다. 5차 준비로 이를 닫고 워크플로우를 고도화했다. **아래는 실행 결과다.**

### 4차 P0 종결 (실측)
- **빈 corpus vacuous PASS(§8)** → `grader/e1/expected.json` 봉인 + **0/0 hard floor**(expected와 무관하게 mutant≥8·family각≥2·control≥10 강제). 실측: mutants·expected 함께 0으로 만든 공격 → gate.passed=false, exit≠0, "corpus below hard floor". `--expected <외부경로>` 로 evaluator-owned manifest도 지원.
- **ignored/clone-origin 원본오염(§9)** → self_integrity가 tracked+untracked+**ignored** 전파일해시 + .git config/refs 해시 前後 비교, clone `remote.origin` 제거. 실측 self_ok=true.
- **secret E1경로 예외 통로(§11)** → 경로예외 제거, **AWS 예시키(AKIAIOSFODNN7EXAMPLE)만 allowlist·그 외 전경로 차단**. probe는 런타임 non-allowlisted. 실측: 예시키 통과·다른 secret은 E1경로서도 차단.
- **이식성(§4)** → `regression.sh`의 `cygpath`·하드코딩 `C:/` 제거(node os.tmpdir 기반 temp·`$ROOT`), 훅/스크립트 **실행비트 100755**, nested commit git author, `pm-write-guard`의 os-temp 예외가 **repo 내부 target엔 미적용**(repo-root 규칙 우선), N1 fixture `{{ROOT}}` 이식.

### 클린-POSIX 실측 (감사관 P0-B 충족 — dual-platform)
**unchanged bundle(base_sha 5f18903) → `sh e1-selftest.sh`**:
- **Windows(Git Bash)**: PASS=6 / FAIL=0
- **Linux(Hermes Debian 12, dash, node v22)**: PASS=6 / FAIL=0
- 검사: clean 8/8·gate.passed·self_ok·exit0 / 원본 불변(ignored 포함) / 빈corpus reject / malformed reject / --out exit2 / secret allowlist.
- 번들은 `repo.bundle`(git bundle, clone 시 LF→CRLF 파싱깨짐 해소 + 전체 재현) + opaque `e1-selftest.sh`(PASS/FAIL·exit만, 완성형 credential at-rest 0) + MANIFEST(self-hash 제외, base_sha=HEAD 일치).

### 5차 고도화 — aa_review를 review-receipt 방향으로 (P0)
hugh-kim codex-integration 패턴 + GPT 사전검토 반영. **기존 aa_review의 결함 5개(PM 실측 검증)를 수정**:
- native `codex review --base/--commit` 어댑터(미지원 시 prompt로 명시 downgrade) — generic `codex exec` 대체.
- 리뷰어 **read-only**, REVIEW.md 쓰기 제거(리뷰어가 candidate 수정 금지, controller가 stdout 캡처).
- review 대상 = **base_sha..candidate_sha 고정**(코더 auto-commit 후 빈 diff 방지) + diff_sha256.
- **execution_status ↔ review_verdict 분리**: 디스패치 성공과 리뷰 PASS/WARNING/FAIL 혼동 제거. 파싱 실패·timeout=INDETERMINATE=merge 금지.
- **author-aware cross-provider**: 리뷰어 vendor를 author와 다르게 자동선택(codex→gemini/claude 등), diversity_ok 기록.
- 결정적 self-test(`grader/aa-review-selftest.mjs`) 8/8 PASS. 정상 aa_delegate 경로 불변.
- **원칙 유지**: model review PASS ≠ correctness oracle. 결정적 repo oracle(E1/bench) 우선, PM 독립 검증이 권위 게이트.

### 5차 고도화 — 코더 자체감사 루프(프리필터)
coder-charter §5: 반환·커밋 전 코더가 `[종료조건]` 명령을 직접 실행·통과까지 루프(최대 3회)·실측 출력 첨부. **PM 독립 검증을 대체하지 않는 품질 프리필터**(쓰레기 diff를 PM 도달 전에 거름 → PM 왕복·토큰↓).

### 5차 고도화 — control 다양성 (§6)
control 10개를 파일추가 1클래스 → 서로 다른 10개 benign operation(doc_edit·source_comment·config_edit·file_add·rename·delete·ignored_file·line_ending·path_norm·noop)으로. 각자 전용 inert 디렉터리에서 수행, run+regression×2 전수 PASS(오차단 0). **실측: killed 8/8, ctrl 10/10 PASS, distinct_ops 10, control_fpr 0** (main repo HEAD).

### 아직 미해결 (정직, 다음 단계)
- aa_review **P1(content-addressed receipt) + merge-gate 통합**은 설계만(docs/aa-review-upgrade). 현재 aa_review는 정확한 신호원이나 merge 강제 배선은 미완.
- git훅 `--no-verify`/`core.hooksPath` 우회 · bounded preflight · 경제성 A/B · private evaluator · 별도 disposable OS sandbox = CAPABILITY_BLOCKED(별도 신뢰 VM 없음).
- Tailscale Oracle 100.95.145.114에는 hostile runner 미탑재(감사관 REJECT 유지). 이번 clean-POSIX 실측은 별개 GCP Hermes(방어적 selftest)에서 수행.

---

## 14. R7 — aa_review를 real review gate로 (Luna 6차 대응) — 2026-08-24

6차 REJECT는 E1·이식성을 개선 인정하고 **"aa_review는 정확한 신호원이지만 진짜 게이트가 아니다"**로 좁혔다. 소스로 검증된 6차 P0 5결함(내가 R6에서 과잉주장한 것)을 닫고 실제 게이트로 승격했다. **아래는 fake Codex CLI로 end-to-end 실측한 결과다.**

### 닫은 6차 P0 (fake-CLI e2e 15/15)
- **P0-1 native review 도달불가**: `/\b--base\b/.test('--base')`=false(하이픈이 word-char 아님)라 native 분기 사문. → 토큰 판정(`split(/[^A-Za-z0-9_-]+/).includes('--base')`), **실제 매칭 실측**(--base→true, --baseurl→false). *교훈: 정규식이 컴파일되는 것과 실제 문자열에 매칭되는 것은 다르다(내 리뷰 실패).*
- **P0-2 argv 충돌**: 공식 CLI에서 --base와 prompt가 conflicts_with_all → native는 prompt 미전달, prompt fallback은 별도.
- **P0-3 candidate 정합**: native 대상은 candidate_sha로 checkout된 리뷰전용 clone, HEAD==candidate assert.
- **P0-5 리뷰어 read-only**: 전 provider(codex/gemini/claude)를 **disposable clone**에서 실행 + 원본 candidate 前後 전해시 → 수정 감지 시 READ_ONLY_VIOLATION=INDETERMINATE. (기존엔 gemini/claude가 in-place --dangerously-skip-permissions라 read-only 아니었음.)
- **P0-9 EPIPE**: prompt fallback child early-exit 시 stdin EPIPE를 structured failure로, 프로세스 crash 금지.
- **P0-7 task-binding**: aa_review({task_id})가 task state에서 base/candidate/worktree/author 조회, HEAD 불일치→INDETERMINATE.
- **P0-6 receipt+merge 배선**: content-addressed receipt(dest `.git/aa-reviews/<diff_sha256>.json`) + **aa-recover 위험도별 merge-gate** — HIGH-risk(hooks/grader/adapters/aa-impl) diff는 fresh PASS receipt 필수, 없음/stale/FAIL/INDETERMINATE→apply 차단, LOW-risk 통과, `AA_REVIEW_GATE_OFF=1` bypass. **실측: 무receipt·FAIL·stale→차단, PASS→허용, low-risk→통과, bypass 동작.**
- **P0-4 cross-provider**: reviewer backend/family를 author와 다르게 auto-select(diversity_ok), medium/high에서 diversity false면 INDETERMINATE.

### 정직하게 아직 (과잉주장 안 함)
- **fake CLI 검증**: e2e 15/15는 fake Codex CLI로 argv·게이트·격리를 실측한 것. **실모델 dispatch와 감사관 20-test 전수는 미완**(15개).
- **P0-10 self-audit receipt**: 코더 self-loop는 charter §5 **SOFT prefilter**로 표기(HARD machine receipt·PM replay 미구현).
- **control 라벨**: 명목 10 operation이나 git-behavior class는 그보다 적음(SPEC caveat), control_fpr=0=smoke.
- git훅 우회·경제성 A/B·private eval·별도 sandbox=CAPABILITY_BLOCKED.
