# 하네스 아키텍처 재설계를 위한 7개 문헌 심층 조사 및 우리 하네스 매핑 분석

> 작성일: 2026-08-19  
> 조사 주체: QA Reviewer (Antigravity / Gemini)  
> 목적: 하네스 가치 종합 진단(`docs/harness-value-synthesis.md`)에서 도출된 결함("방법론은 있으나 세션을 넘어 축적되는 자산이 없다")을 해결하기 위해, 7개 로컬 기술 문헌의 아키텍처·평가축·운영 원리를 추출하고 우리 하네스(PM=Claude + AA 코더 3슬롯)의 V2 재설계 기반을 확립한다.

---

## 0. 조사 개요 및 분석 대상 7개 문헌

| # | 문헌 파일명 | 핵심 주제 | 우리 시스템과의 연계 지점 |
|---|---|---|---|
| 1 | `enterprise-harness-complexity.txt` | 개인 하네스의 $O(n^2)$ 복잡도 폭발 및 조직/분산 확장의 한계 | 규칙 수 증가에 따른 충돌, 과잉/미달 판정 기준, M2 스코프 분리 |
| 2 | `gajae-vs-bs-harness.txt` | 프로그램 내장형(gjc) vs 외부 래퍼형(bs-*) 하네스 비교 | 검문소 위치, 무인 순환, 증거 형식화, 재실행 가능 증거 |
| 3 | `harness-conformance-opus48.txt` | 모델 변경(Codex $\rightarrow$ Opus 4.8) 시 하네스 적합성 및 게이트 실측 | 모델 비종속 바탕(Substrate), 실측 결함 주입, 게이트 8대 조건 |
| 4 | `rtk-semble-rs-comparison.txt` | 오케스트레이션 도구 및 토큰 절감 4축, Soft/Hard 분리 | 토큰 최적화 4축, 소프트 규칙의 하드 바이너리 승격 메커니즘 |
| 5 | `state-vs-document.txt` | 상태(State) vs 문서(Document), 유상태 에이전트 및 기억 루프 | 대화 밖 상태 외재화, 영속 원장, 기억 부작용(오염/아첨/독) 방어 |
| 6 | `init-project-analysis.txt` | `/init-project` 9단계 코드베이스 심층 분석 및 맞춤형 설정 | 제네릭 템플릿 배제, 프로젝트 고유 패턴/QA 추출, 스코프 격리 |
| 7 | `dynamic-workflows-harness.txt` | 동적 워크플로우 6패턴, 3대 실패모드, 정적 바닥+동적 천장 | JS 기반 제어 흐름 강제, 비용 게이트, 완료 검증 스키마 |

---

## 1. 하네스의 구성 요소 및 계층 분할

### 1.1 저자의 구성 요소 및 계층 정의

저자는 하네스를 단일 지시문이나 스크립트 모음이 아니라, **스코프(Scope)·생명주기(Lifecycle)·강제력(Hardness)·성숙도(Maturity)**에 따라 다층 레이어로 분할한다.

1. **스코프 계층 (Scope Hierarchy)**
   - **User-Scope (전역 / 공통 환경)**: PC 전역에 상시 켜져 있는 방어막. 공통 Rules(50+), HARD Hooks(15+ exit-code 기반 강제 차단), 공통 Skills(100+), 전문 Agents(30+), 교차 모델 검증(Dual Model Review: Claude + Codex/GPT-5.4), 자가개선 수집기(`trend-harvester`, `self-improve`).
   - **Project-Scope (프로젝트 환경)**: `/init-project`가 코드베이스를 직접 읽어 추출한 프로젝트 고유 규칙(`backend-patterns.md`, `frontend-patterns.md`, `qa-strategy.md`, `qa-scenarios.md`) 및 전용 게이트(`scaffold-violation`, `task-quality-gate`, `qa-gate-before-push`).

2. **런타임 이중 방어 계층 (Two-Tier Runtime Defense)**
   - **정적 바닥 방어 (Static Floor / Rules & HARD Hooks)**: 이벤트 훅(`PreToolUse`, `Stop`, `UserPromptSubmit`, `SubagentStop`)에서 `exit 2`로 물리적 차단(block)하는 결정론적 게이트. (모델 지시와 무관하게 무조건 강제).
   - **동적 천장 확장 (Dynamic Ceiling / Workflows & Agents)**: 실행 순간 JavaScript 제어 흐름(`team-deliver.js` 등)으로 작성되어 여러 하위 에이전트를 조율(fan-out, tournament, loop-until-done)하고 정형 증거(`.qa-evidence.json`)를 생성하는 오케스트레이션.

3. **상태 및 영속 원장 계층 (State & Ledger Layer)**
   - 대화 밖 파일 시스템에 영속되는 상태(`state.json`, `goals.json`)와 변경 불가능한 영수증 장부(`ledger.jsonl`, `workflow.jsonl`, `incidents.jsonl`).

4. **기억 및 자가개선 순환 계층 (Memory & Closed-Loop Layer)**
   - `memory-bank`를 통한 사실(fact) 단위 추출과, 실패 신호 감지 $\rightarrow$ 수정 $\rightarrow$ 검증 $\rightarrow$ 반영으로 이어지는 폐루프(Closed Loop). 소프트 규칙 위반이 2회 이상 누적되면 하드 게이트로 자동 승격(Soft-to-Hard promotion).

5. **입출력 최적화 계층 (4-Axis Token Compression Layer)**
   - Input Compression, CLI Output Compression (RTK), Tool Sandboxing, Semantic Code Search (semble_rs).

---

### 1.2 우리 4층 구조와의 대응표

현재 우리 하네스는 **계약(CLAUDE.md) / 라우팅(AA) / 게이트(훅) / 기억(memory)** 4층 구조로 되어 있다. 저자의 분할과 비교하면 아래와 같은 구조적 차이가 존재한다.

| 우리 4개 층 | 현재 우리 구현 상태 | 저자의 대응 계층 및 구성요소 | 핵심 차이점 및 결함 분석 |
|---|---|---|---|
| **1. 계약**<br>(Contract) | `CLAUDE.md` 단일 파일에 42개 규칙 나열 (선언 29 / 강제 11 / 관측 2) | **User-Scope Rules (50+)**<br>+ **Project-Scope Patterns (6종)**<br>+ **`settings.json` (화이트/블랙리스트)** | **[전역/프로젝트 미분리 & 선언 위주]**<br>우리는 단일 파일에 전역과 프로젝트 규칙이 섞여 있고, 69%가 검사 없는 선언문임. 저자는 `/init-project`로 프로젝트 고유 패턴을 분리하고, 강제력 없는 선언을 배제함. |
| **2. 라우팅**<br>(Routing) | AA 코더 3슬롯(Codex/Gemini/Sonnet)<br>PM의 수동 프롬프트 분해·디스패치 | **Deterministic `assign_agent`**<br>+ **Dynamic Workflows (6개 패턴)**<br>+ **Worktree-Parallel Orchestration** | **[수동 프롬프트 vs 코드화된 오케스트레이션]**<br>우리는 PM의 자연어 지시에 전적으로 의존해 목표 이탈(Goal Drift) 위험이 큼. 저자는 JS 제어 흐름(`team-deliver.js`)으로 할 일 선언 $\rightarrow$ 구현 $\rightarrow$ 검증 $\rightarrow$ 완결성 검문을 코드로 강제함. |
| **3. 게이트**<br>(Gate) | 훅 5개 (`frozen-guard`, `done-gate`, `merge-gate` 등)<br>우회 경로 다수 존재 (FAIL 판정) | **HARD Hooks (15+) with `exit 2`**<br>+ **Dual Model Review (Claude + Codex)**<br>+ **정형 스키마 검증 (`VERIFY_SCHEMA`)** | **[소프트 우회 vs 물리 차단 & 크로스 검증]**<br>우리는 훅 5개가 Edit/Write 미대응, `interpreterCovers` 오탐 등으로 7개 경로에서 우회됨. 저자는 `PreToolUse`에서 `exit 2` 물리 차단, 이종 모델 교차 검증, 정형 증거 없이는 종료 불가 구조를 확립함. |
| **4. 기억**<br>(Memory) | 세션 종료 시 증발 (`session_id` 변경 시 `{}` 리셋)<br>사고 누적 안 됨 | **대화 밖 State (`state.json`)**<br>+ **영속 원장 (`ledger.jsonl`)**<br>+ **자가개선 루프 (`self-improve`)** | **[세션 휘발 vs 영속 자산화]**<br>우리는 세션이 끝나면 원장이 증발해 매번 0에서 시작함. 저자는 대화 밖 영속 원장과 사고 기록을 축적하여 새 세션 시작 시 주입하고, 실수를 규칙으로 승격시키는 자산 층을 보유함. |

---

## 2. `state-vs-document`의 결론과 우리 진단 결함의 연결

### 2.1 `state-vs-document`의 핵심 결론
1. **"문서(document)는 읽히고, 요약되고, 잊히지만, 상태(state)는 대화 밖 파일에 박혀 강제된다."**
2. **무상태(Stateless)의 한계**: LLM의 대화창(Context window)은 임시 메모리이므로, 대화가 길어지면 자동 요약·압축(Compaction) 과정에서 세부 계획과 제약조건이 증발한다(Goal Drift).
3. **유상태(Stateful)의 3대 외재화**:
   - ① **상태(State)**: "지금 어디까지 왔나" $\rightarrow$ 대화 밖 `state.json` / 체크리스트 파일에 기록.
   - ② **게이트(Gate)**: "이 단계가 끝났나" $\rightarrow$ AI의 자기 신고가 아닌 시스템의 증거 확인.
   - ③ **기억(Memory)**: "무엇을 배웠나" $\rightarrow$ 대화 밖 영속 장부(`ledger.jsonl`, `memory-bank`).
4. **인간 역할의 전환**: 무상태에서는 인간이 '맥락 운반자(Context Carrier)'로 전락하지만, 유상태에서는 '방향 결정자 및 예외 승인자'로 격상된다.
5. **기억 관리 규율**: 기억은 무분별 저장이 아니라, 아첨 방지(P1), 임시 상태 오염 배제(P2), 오래된 결정의 대체(P3)라는 엄격한 정제 규칙이 있어야 자산이 된다.

### 2.2 우리 하네스의 핵심 결함과의 연결
- **진단서의 발견**: "이 하네스에는 방법론은 있는데 자산이 없다. 매 세션 0에서 시작하고 원장(`ledger.jsonl`)은 세션과 함께 증발한다."
- **연결 분석**:
  - 오늘 실증된 4대 사고(G1: frozen 스키마 위반, G2: worktree 이탈, G3: 빈 머지, G4: done-gate 커버리지 오탐)가 발생했음에도 대화창 안에서만 소모되고 사라진 이유는, 하네스가 이 사고들을 **'상태/원장(State)'**으로 기록하지 않고 **'대화/문서(Document)'**로 취급했기 때문이다.
  - 저자의 원리에 따르면, 사고는 대화 속 반성문이 아니라 **대화 밖 영속 원장(`incidents.jsonl`)**에 append되어야 한다.
  - 다음 세션의 PM과 코더는 백지에서 시작하는 것이 아니라, 영속 원장의 실패 기록(예: "G1 위반 3회 누적")을 주입받아 해당 행동을 물리적으로 차단하는 HARD 게이트로 승격시켜야 한다.
  - 따라서 진단서의 **V1 (사고 원장 신설)**은 `state-vs-document`가 제시하는 "문서에서 상태로의 전환"을 달성하는 정확한 해법이다.

---

## 3. `enterprise-harness-complexity`: 복잡도의 손익 분기점과 우리 판정

### 3.1 복잡도가 손해로 바뀌는 지점 (5대 한계)
1. **$O(n^2)$ 규칙 충돌 폭발**: 규칙 $n$이 선형 증가할 때 잠재적 충돌 쌍은 $\frac{n(n-1)}{2}$로 급증함. (50개 규칙 $\rightarrow$ 1,225개 충돌 지점). `convergence-loop`(멈추지 마라)와 `completion-verification`(멈추고 검증하라)처럼 모순되는 규칙 발생.
2. **Scaffold Bloat (정리 장치 부재)**: 자가개선이 실수를 볼 때마다 약한 규칙을 계속 쌓지만, 정리/가지치기(Curator)가 없으면 컨텍스트 오염과 AI 혼란을 유발함.
3. **M2 Scope 경계 붕괴**: 전역(Global)과 프로젝트(Project)의 적용 범위를 명확히 가르지 못하면, 백엔드 전용 프로젝트에 프론트엔드 검사(`no-localstorage`)가 강제되는 등 낭비 발생.
4. **조직/분산 확장 시 상태 폭발**: 다중 머신/다중 에이전트 확장 시 $N \times (N-1) / 2$ 소통 통로, 42가지 작업·워커 상태 조합, 동기화/보안 비용 폭발.
5. **사용자 대리 검증(user-proxy)의 정치적 한계**: "완료" 기준을 단일 사용자가 정하지 못하고 여러 이해관계자가 개입할 때 자동 루프가 마비됨.

### 3.2 우리 하네스 상태에 대한 명시적 판정 (훅 5개, 규칙 42개)

```
[종합 판정: 양방향 기형 (Dual Malformation)]
- 규칙 42개: 【선언 과잉 (Superficial Bloat)】
- 게이트 5개 / 자산층: 【강제력 및 자산 치명적 미달 (Under-enforced & Asset-deficient)】
```

- **규칙 42개 $\rightarrow$ "선언 과잉 (Superficial Bloat)"**:
  - 42개 규칙 중 29개(69%)가 검사 장치가 없는 단순 선언문이다.
  - 지키지 않아도 아무런 제재가 없는 조항은 통제 장치인 척하는 장식이며, $O(n^2)$ 충돌 가능성과 프롬프트 토큰만 낭비한다. 저자 기준으로 명백한 **과잉(Bloat)**이다.
- **게이트 5개 $\rightarrow$ "강제력 미달 (Under-enforced)"**:
  - 저자는 전역 15+ HARD Hooks, `exit 2` 물리 차단, 이중 검문(전역+프로젝트), 크로스 모델 검증을 운영한다.
  - 반면 우리의 훅 5개는 Bash/PowerShell 외 도구 미대응, 인자 오탐(`interpreterCovers`), 경로 하드코딩 fail-open 등 7개 경로로 우회된다. 실질적 물리 차단력이 턱없이 부족한 **미달** 상태다.
- **자산층 $\rightarrow$ "완전 결여 (Zero Asset)"**:
  - 세션을 넘어 영속되는 사고 원장(`incidents.jsonl`), `memory-bank`, 자가개선 순환이 전무하므로 자산 관점에서는 완전한 **미달**이다.

---

## 4. 하네스 비교 문헌 2종에서 추출한 평가 축 목록

`gajae-vs-bs-harness.txt`와 `rtk-semble-rs-comparison.txt`에서 하네스를 비교·평가하기 위해 사용된 **모든 평가 축(Evaluation Axes)**을 추출하여 체계화한다.

### 4.1 하네스 아키텍처 및 런타임 평가 축 (`gajae-vs-bs-harness`)

1. **검문소의 위치 및 소유 모델 (Enforcement Location & Ownership)**
   - *In-process (프로그램 내장형, gjc)*: TUI/엔진 내부에서 명령 실행 자체를 거부. 빠져나갈 틈이 없으나 유지비용이 크고 외부 환경 관할 불가.
   - *Out-of-process (외부 래퍼형, bs-*)*: OS 훅, Git 훅, CI/CD 스크립트로 외부에서 감쌈. 외부 시스템까지 포괄하나 글 지시 구간 우회 위험 존재.
2. **자율성 수준 및 인간 개입 방식 (Autonomy & Human-in-the-Loop)**
   - *단계별 승인 대기*: 계획 수립 후 사람이 승인할 때까지 블로킹 (자율성 천장).
   - *무인 순환 (Unattended Loop)*: 5분 주기 cron / 작업 보드 기반 무인 실행, 사람이 필요할 때만 질문 생성 및 비동기 결정.
3. **관할 범위 (Scope of Control)**
   - *단일 프로세스 내부*: 코드 편집, 로컬 테스트에 국한.
   - *외부 생태계 포괄*: GitHub 이슈 보드, PR 머지, CI/CD 배포, 다중 머신 동기화(cc-sync)까지 관할.
4. **증거의 형식성 및 재실행 가능성 (Evidence Determinism & Reproducibility)**
   - *자유 텍스트/스크린샷*: 사후 재현 불가, 오탐/둘러대기 취약.
   - *정형 스키마 & 재실행 가능 증거*: UI/CLI/API별 필수 증거 포맷 강제, 실행 명령·기대값·종료코드를 기록해 언제든 기계적으로 재검증 가능.
5. **세션 영속성 및 학습 누적 (Cross-Session Learning & Memory)**
   - *세션 격리*: 세션 폴더 종료 시 기록 고립.
   - *세션 초월 누적*: 실패 기록이 전역 규칙으로 승격되고 다른 프로젝트로 자동 전파.
6. **기능 확장 규율 (Extensibility & Scaffold Control)**
   - *기능 고정 (Fixed 4-Phase)*: 무분별한 기능 추가 금지, 코드 비대화 차단.
   - *동적 확장 (Extensible)*: 상황별 스킬/규칙 추가, 단 정기적 가지치기(Curator) 필수.
7. **상태 불일치 조정 및 자가 치유력 (Reconciliation & Self-Healing)**
   - 보드 상태와 실제 코드의 불일치(9가지 경로) 자동 감지 및 교정, 배포 실패 시 성공할 때까지 자동 롤백/복구.

### 4.2 오케스트레이션 및 컨텍스트/토큰 평가 축 (`rtk-semble-rs-comparison`)

8. **컨텍스트/토큰 절감 4축 (4-Axis Context Optimization)**
   - *1축: Input Compression (입력 압축)*: LLM 호출 없이 코드/diff/JSON을 정적 압축 (claw-compactor).
   - *2축: CLI Output Compression (CLI 출력 압축)*: `PreToolUse` 훅에서 터미널 출력 투명 압축 (RTK, 2000토큰 $\rightarrow$ 400토큰).
   - *3축: Tool Output Sandboxing (도구 출력 샌드박싱)*: 대용량 도구 출력을 격리 공간에서 처리하고 요약만 전달 (Playwright 56KB $\rightarrow$ 299B).
   - *4축: Semantic Code Search (코드 탐색 최적화)*: BM25 + Dense Vector + Tree-sitter AST + Dependency Graph 기반 탐색 (semble_rs, 파일 뒤지기 비용 40~93% 절감).
9. **소프트 규칙(SOFT) vs 하드 바이너리(HARD) 구현 축 (Hardness Continuum)**
   - *강제력 (Enforcement)*: LLM 프롬프트 권고(Soft) vs 네이티브 exit code 물리 차단(Hard).
   - *실행 비용 및 지연 (Latency & Cost)*: LLM 토큰 소모 및 해석 지연 vs 즉각적 바이너리/스크립트 실행.
   - *유지보수 부담 (Maintenance Overhead)*: 0원 마크다운 파일 vs 인덱싱/빌드/버전 관리 공수.
   - *승격 기준 (Promotion Trigger)*: 2회 이상 규칙 위반 실측 시 Soft에서 Hard로 승격 (`soft-to-hard-promotion`).

---

## 5. `harness-conformance-opus48`: 모델 변경 시 하네스 파괴 지점 탐지 방법

저자는 Codex(GPT-5.5)에서 Claude Opus 4.8로 모델을 전환하면서, 하네스가 깨지는 지점을 아래와 같은 **5단계 실측 검증 방법론**으로 탐지하고 증명했다.

1. **바탕(Substrate)과 인지 엔진(Model Engine)의 엄격한 분리**
   - 하네스의 뼈대(게이트, 순환, 기억)를 특정 LLM API가 아닌 **셸 스크립트(`exit code`)와 마크다운 파일**로 구성함.
   - 이를 통해 엔진 교체 시 게이트 로직을 0원 비용으로 100% 재사용하고, 모델에 종속된 파괴를 원천 방지함.

2. **측정 기준선(Baseline)의 오류 정정**
   - 초기 검증 시 설정 동기화 백업 폴더(`cc-sync`)에서 게이트 작동을 측정하여 "프로젝트 게이트 미확인"이라는 오판을 내림.
   - `/init-project`가 실제로 실행되어 전용 게이트 5개가 설치된 **진짜 프로젝트 환경**으로 기준선을 정정함.

3. **결함 주입을 통한 실측 테스트 (Fault Injection Probing)**
   - 단순한 파일 존재 검색(정적 확인)을 배제함.
   - 게이트 스크립트(hook)에 **일부러 규칙 위반 입력(비밀정보 커밋, localStorage 사용, 성급한 완료 보고 등)을 직접 투입**하여 실제로 `exit 2 (block)` 차단, 상태 파일 기록(`detect`), 권고 메시지(`advisory`)가 발동하는지 실행 증거로 검증함.

4. **실전 차단 이력 카운트 (Runtime Block Evidence)**
   - `git-push-adversarial-review-gate`(Codex 교차 검증 게이트)가 실제 작업 도중 5회 연속으로 push를 차단한 실측 이력을 수집하여 게이트의 유효성을 입증함.

5. **모델 델타(Delta) 4요소와 훅의 상호작용 검증**
   - 모델 변경으로 인해 달라진 4가지 특성을 기존 훅에 매핑하여 정합성을 검증함:
     - **대화 도중 개입(mid-conversation system message)**: `mid-loop-question-detector` 훅과 맞물려 반복 중 질문 차단이 자연스러워짐.
     - **프롬프트 캐시 최소 크기 감소 (4,096 $\rightarrow$ 1,024)**: 매 턴 주입되는 게이트·규칙의 캐시 적중률 상승 $\rightarrow$ 비용 절감 실측.
     - **과신 감소 및 솔직함 증가**: 거짓 완료 보고 감소 $\rightarrow$ '완료=증거' 1번 조건 강화.
     - **신호 정확도 향상**: 자가개선 순환(`self-improve`)의 헛신호 감소 $\rightarrow$ 순환 안정성 1.0 달성.

---

## 6. 7개 문헌 교차 분석을 통한 우리 하네스 V2 재설계 방안

우리 하네스(PM=Claude + AA 코더 3슬롯)의 V2 재설계를 위한 5대 아키텍처 원칙을 도출한다.

1. **V1 사고 원장(`incidents.jsonl`) 신설 (자산 층 구축)**
   - 세션 종료 시 증발하던 `ledger` 대신, `~/.claude/incidents.jsonl`에 오늘 발생한 G1~G4 사고를 영속 기록한다.
   - 사고가 2~3회 누적된 규칙만 HARD 게이트로 승격시키는 **자가개선 폐루프**를 구축한다.
2. **V2 우회 경로 7종 완전 봉쇄 (HARD 게이트화)**
   - `frozen-guard`에 `Edit|Write` 도구 matcher 추가.
   - `done-gate`에서 오탐 원인인 `interpreterCovers` 제거.
   - `merge-gate` 브랜치 제한 해제 및 경로 하드코딩 제거.
3. **V3 선언 29개 정리 및 스코프 분리**
   - 42개 규칙 중 검사 불가능한 선언문은 삭제하거나 관측으로 강등하고, 사고 원장에 근거가 있는 규칙만 HARD로 유지하여 $O(n^2)$ 충돌을 방지한다.
   - 전역(User-Scope)과 프로젝트(Project-Scope)를 `/init-project` 방식으로 분리한다.
4. **V4 오케스트레이션 코드화 (Dynamic Workflow 도입)**
   - PM의 수동 프롬프트 지시 대신, JS 제어 흐름(`team-deliver.js`)으로 할 일 목록 선언 $\rightarrow$ 격리 worktree 구현 $\rightarrow$ 적대적 검증 $\rightarrow$ 정형 증거 제출 $\rightarrow$ 완결성 검문의 5단계를 강제한다.
5. **V5 재실행 가능한 정형 증거 체계 확립**
   - 단순한 텍스트/로그 보고를 금지하고, `{id, done, evidence, criterion}` 형식의 `VERIFY_SCHEMA`를 충족해야만 작업 완료를 인정한다.
