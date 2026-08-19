# 하네스 3대 저장소 메커니즘 및 강제 장치 심층 조사 보고서

> **조사 대상:**
> 1. `revfactory/harness` (`C:/Users/허동호/src/harness-eval/harness`)
> 2. `baskduf/FableCodex` (`C:/Users/허동호/src/harness-eval/fablecodex`)
> 3. `jiayuan_jy/andrej-karpathy-skills` (`C:/Users/허동호/src/harness-eval/andrej-karpathy-skills`)

---

## 1. 개별 저장소 정밀 분석

### 1-1. `revfactory/harness`

#### (1) 정체
- **분류:** 복합 (Claude Code 플러그인 매니페스트 + 팩토리 메타 스킬 + 참조 가이드 6종)
- **근거 파일:**
  - `.claude-plugin/plugin.json`: Claude Code 플러그인 메타데이터
  - `.claude-plugin/marketplace.json`: 마켓플레이스 배포 설정
  - `skills/harness/SKILL.md`: 도메인 분석부터 6개 팀 패턴 에이전트/스킬을 찍어내는 메타 스킬 본체
  - `skills/harness/references/`: `agent-design-patterns.md`, `orchestrator-template.md`, `qa-agent-guide.md`, `skill-testing-guide.md`, `skill-writing-guide.md`, `team-examples.md`

#### (2) 강제 장치 (Enforcement Mechanism)
- **강제 강도:** **Soft (100% 프롬프트 지침/가이드라인 기반)**
- **메커니즘 분석:**
  - 저장소 내부에 에이전트의 실행을 가로채거나 비정상 종료시키는 기계적 장치(훅 스크립트, CLI 린터, 종료 게이트)가 **전혀 존재하지 않음**.
  - 에이전트가 규칙을 따르도록 마크다운 프롬프트 상에서 "반드시 ~하라", "금지한다"는 언어적 압박 및 마크다운 체크리스트를 제공하는 방식에 전적으로 의존함.
  - Claude Code의 Agent Teams 런타임 환경 변수(`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`)에 의존하며, 미설정 시 단일 에이전트로 조용히 폴백(fallback)됨.
- **실제 파일:줄 근거:**
  - `skills/harness/SKILL.md:86-90`: `"모든 에이전트는 반드시 프로젝트/.claude/agents/{name}.md 파일로 정의한다. 에이전트 정의 파일 없이 Agent 도구의 prompt에 역할을 직접 넣는 것은 금지한다."` → 파일 생성 강제 규칙을 텍스트로만 선언 (Soft).
  - `skills/harness/SKILL.md:93`: `"모든 에이전트는 model: "opus"를 사용한다. Agent 도구 호출 시 반드시 model: "opus" 파라미터를 명시한다."` → 모델 선택을 프롬프트 명령형으로 지시 (Soft).
  - `skills/harness/SKILL.md:430-449`: `## 산출물 체크리스트` → 에이전트 스스로 생성 완료 후 셀프 점검하도록 유도하는 마크다운 체크리스트 (Soft).
  - `docs/experimental-dependency.md:22-28`: Agent Teams API 플래그 미설정 시 팀 생성이 단일 에이전트 실행으로 폴백되어 팀 패턴이 조용히 깨진다고 기술.
- **README 주장 vs 실제 코드 괴리:**
  - **주장:** "L3 Meta-Factory / Team-Architecture Factory", "6 architectural patterns", "Validation & Testing 프레임워크" 등 거대한 런타임 오케스트레이션 시스템인 것처럼 브랜딩.
  - **실체:** 파이썬, 쉘, JS 등 실행 가능한 코드는 단 1줄도 없는 **순수 마크다운 프롬프트 팩토리**(`SKILL.md` + 6개 레퍼런스 문서). Claude에게 `.claude/agents/*.md`, `.claude/skills/*/SKILL.md` 파일을 작성하게 시키는 프롬프트 생성 템플릿의 모음이다.

#### (3) 핵심 아이디어 3개
1. **Progressive Disclosure (3단계 계층형 컨텍스트 관리)** (`skills/harness/SKILL.md:149-172`):
   - 1단계 Metadata (~100단어 상시 상주) → 2단계 `SKILL.md` (<500줄, 트리거 시 로드) → 3단계 `references/` (필요 시에만 지연 로딩) 구조로 컨텍스트 낭비를 방지.
2. **Pushy Description 패턴** (`skills/harness/SKILL.md:130-138`):
   - LLM이 스킬 호출을 보수적으로 꺼리는 현상을 막기 위해, description에 구체적인 확장자/상황 키워드와 함께 "반드시 이 스킬을 사용할 것"을 명시적으로 적어 트리거 확률을 극대화.
3. **CLAUDE.md 최소 포인터 + 진화 이력 관리** (`skills/harness/SKILL.md:258-278`, `385-399`):
   - 세션마다 상시 로드되는 `CLAUDE.md`에는 에이전트/스킬 목록을 다 적지 않고 '목표, 트리거 스킬 포인터, 변경 이력 테이블'만 남겨 컨텍스트를 극소화하고 드리프트(drift)를 방지.

#### (4) 비용 (컨텍스트 오버헤드)
- **상시 컨텍스트:** 플러그인 매니페스트/스킬 description 기준 약 100~200 토큰 상주.
- **스킬 트리거 시:** `SKILL.md` 458줄 (약 3,500 토큰) 일괄 주입.
- **참조 문서 로드 시:** 필요 문서당 약 1,500~2,500 토큰 추가 소비.
- **훅 개수:** 0개.

---

### 1-2. `baskduf/FableCodex`

#### (1) 정체
- **분류:** 복합 (Codex 플러그인 + 스킬 + 파이썬 CLI 원장 관리 도구 + 훅 예시 + 레퍼런스 문서)
- **근거 파일:**
  - `.agents/plugins/marketplace.json`: 마켓플레이스 정의
  - `plugins/codex-fable5/skills/codex-fable5/SKILL.md`: 메인 워크플로우 스킬
  - `plugins/codex-fable5/skills/codex-fable5/scripts/codex_goals.py`: 목표 및 체크포인트 검증 CLI
  - `plugins/codex-fable5/skills/codex-fable5/scripts/codex_findings.py`: 리뷰 결함(Finding) 추적 및 게이트 CLI
  - `plugins/codex-fable5/skills/codex-fable5/scripts/codex_fable_state.py`: 로컬 JSON 상태 및 파일 락킹 관리
  - `plugins/codex-fable5/skills/codex-fable5/scripts/fable_coverage.py`: 소스 섹션 커버리지 검증기
  - `examples/hooks.json`: Codex 훅 설정 예시 (`UserPromptSubmit`, `Stop`)
  - `examples/AGENTS.md`: 레포 기본 Fable-Style 가이드라인

#### (2) 강제 장치 (Enforcement Mechanism)
- **강제 강도:** **하이브리드 (도구/스크립트 레벨 Hard Gate + 에이전트 레벨 Soft/Hook 안내)**
- **메커니즘 분석:**
  - 에이전트가 CLI 스크립트(`codex-fable5 goals`, `codex-fable5 findings`)를 실행할 때, 파이썬 코드가 조건 불만족 시 **`sys.exit(1)` 또는 즉시 에러로 비정상 종료(Hard Block)**시킴.
  - 특히 목표의 최종 완료(`checkpoint --status complete`) 시점에 실제 검증 명령과 증거 문자열이 없거나, 미해결된 결함(Finding)이 남아있으면 스크립트가 작업을 완료 처리하지 않고 강제 중단함.
  - 반면 에이전트에게 이 스크립트를 호출하게 만드는 계기는 `SKILL.md` 프롬프트 안내(Soft) 및 `examples/hooks.json`의 `UserPromptSubmit`/`Stop` 훅(printf 리마인더 출력)으로 보조함.
- **실제 파일:줄 근거:**
  - `plugins/codex-fable5/skills/codex-fable5/scripts/codex_goals.py:214-224`:
    ```python
    if args.status == "complete":
        if not evidence:
            sys.exit("codex-fable5: complete checkpoints require non-empty --evidence.")
        if goal["id"] == plan["goals"][-1]["id"] and not (verify_cmd and verify_evidence):
            sys.exit("codex-fable5: final story requires --verify-cmd and --verify-evidence.")
        if goal["id"] == plan["goals"][-1]["id"]:
            findings = blocking_findings()
            if findings:
                ids = ", ".join(str(finding.get("id", "?")) for finding in findings)
                sys.exit(
                    "codex-fable5: final story requires findings gate; "
                    f"{len(findings)} blocking findings remain ({ids})."
                )
    ```
    → 마지막 목표 완료 시 증거 누락이나 잔여 결함 존재 시 무조건 `sys.exit`로 차단 (Hard).
  - `plugins/codex-fable5/skills/codex-fable5/scripts/codex_findings.py:300-304`:
    ```python
    if blockers:
        print(f"codex-fable5: findings gate failed; {len(blockers)} blocking findings remain")
        for finding in blockers:
            print(f"  {format_finding(finding)}")
        sys.exit(1)
    ```
    → 미해결 finding 존재 시 `sys.exit(1)` 리턴 (Hard).
  - `examples/hooks.json:3-25`: `UserPromptSubmit`과 `Stop` 훅에서 printf로 검증 및 미이행 약속 방지 리마인더를 출력하도록 설정 (Soft/Warning).
- **README 주장 vs 실제 코드 괴리:**
  - **주장:** "Claude Fable 5 스타일을 Codex에 구현", "Fable 모델 패리티 및 Provider Bridge" 등 거창한 모델 변환체계처럼 서술.
  - **실체:** 모델 추론 능력이나 가중치는 전혀 변경하지 않으며, 실체는 **로컬 JSON 상태(`goals.json`, `findings.json`, `ledger.jsonl`) 기반의 엄격한 증거 기록 및 파이썬 CLI 게이트 도구**임.

#### (3) 핵심 아이디어 3개
1. **Findings Ledger & Gate (결함 원장 및 종료 게이트)** (`codex_findings.py:289-304`):
   - 코드 리뷰나 테스트 실패에서 나온 지적 사항을 단순 대화 텍스트로 흘려보내지 않고 `findings.json`에 구조화된 티켓으로 등록하며, 해결 증거(`--evidence`, `--verify-evidence`) 없이 닫히지 못하게 하고 미해결 시 최종 게이트 통과를 거부.
2. **Final Story Verification Gate (최종 스토리 검증 강제)** (`codex_goals.py:215-224`):
   - 멀티스텝 작업의 마지막 목표 완료 시점에는 반드시 실제 실행한 검증 명령(`--verify-cmd`)과 그 출력 증거(`--verify-evidence`)를 함께 제출해야만 complete 상태로 전이 허용.
3. **Hypothesis-Driven Debugging Protocol (3대 상충 가설 디버깅)** (`task-routing.md:79-88`):
   - 원인 불명 버그 발생 시 최소 3개의 상충 가설 수립 → 가장 저렴한 판별 측정(discriminating measurement)으로 반증/확증 → 모든 단서를 설명하는 가설만 채택 후 전후 검증.

#### (4) 비용 (컨텍스트 오버헤드)
- **상시 컨텍스트:** 플러그인 매니페스트 약 150 토큰. `examples/AGENTS.md` 적용 시 58줄 (~600 토큰).
- **스킬 트리거 시:** `SKILL.md` 79줄 (~800 토큰) 로드.
- **훅 개수:** 예시 기준 2개 (`UserPromptSubmit`, `Stop` — 단순 한 줄 출력으로 토큰 부담 극소).
- **디스크 상태:** `.codex-fable5/` 디렉토리에 3개 JSON/JSONL 파일 로컬 보관.

---

### 1-3. `jiayuan_jy/andrej-karpathy-skills`

#### (1) 정체
- **분류:** CLAUDE.md 규칙집 / Cursor Rule / 스킬 복합 (동일한 4대 행동 지침을 여러 도구 포맷으로 단순 복제 패키징)
- **근거 파일:**
  - `CLAUDE.md`: Claude Code 전용 프로젝트 가이드라인 (66줄)
  - `CURSOR.md`: Cursor 전용 가이드라인 (54줄)
  - `.cursor/rules/karpathy-guidelines.mdc`: Cursor IDE 상시 적용 룰 (`alwaysApply: true`, 71줄)
  - `.claude-plugin/plugin.json`: Claude Code 플러그인 매니페스트
  - `skills/karpathy-guidelines/SKILL.md`: Claude Code 스킬 파일 (68줄)
  - `EXAMPLES.md`: 4대 원칙의 실제 대화/코드 예시집

#### (2) 강제 장치 (Enforcement Mechanism)
- **강제 강도:** **Soft (100% 프롬프트 지침/가이드라인 기반)**
- **메커니즘 분석:**
  - 훅, 스크립트, 린터, 종료 게이트 등 기계적 차단 장치가 **0개**.
  - LLM이 코딩 시 저지르는 흔한 실수(과도한 추상화, 주변 코드 훼손, 불필요한 가정)를 방지하도록 작성된 순수 텍스트 헌장.
  - `.cursor/rules/karpathy-guidelines.mdc`의 `alwaysApply: true`를 통해 컨텍스트 상시 주입을 강제할 수는 있으나, 에이전트의 위반 행동을 기계적으로 막지는 못함.
- **실제 파일:줄 근거:**
  - `CLAUDE.md:12-15`: `"State your assumptions explicitly. If uncertain, ask. If multiple interpretations exist, present them - don't pick silently."` → 침묵의 가정 금지 프롬프트 (Soft).
  - `CLAUDE.md:21-25`: `"No features beyond what was asked. No abstractions for single-use code... If you write 200 lines and it could be 50, rewrite it."` → 단순성 우선 프롬프트 (Soft).
  - `CLAUDE.md:34-37`: `"Don't 'improve' adjacent code, comments, or formatting. Don't refactor things that aren't broken."` → 주변 코드 수정 금지 지시 (Soft).
  - `CLAUDE.md:43`: `"The test: Every changed line should trace directly to the user's request."` → diff 최소화 평가 기준 제시 (Soft).
  - `CLAUDE.md:49-59`: `"Transform tasks into verifiable goals... 1. [Step] -> verify: [check]"` → 검증 가능한 목표 수립 지침 (Soft).
  - `.cursor/rules/karpathy-guidelines.mdc:1-4`: `alwaysApply: true` 메타데이터로 에디터 상시 주입 설정.
- **README 주장 vs 실제 코드 괴리:**
  - **주장:** Andrej Karpathy의 통찰을 바탕으로 LLM 코딩 결함을 원천 해결하는 전문 스킬/플러그인 모음.
  - **실체:** `CLAUDE.md`, `CURSOR.md`, `SKILL.md`, `.cursor/rules/*.mdc` 모두 **동일한 60~70줄짜리 텍스트를 확장자만 바꿔 4중 복사**해 둔 것에 불과함. 별도의 검증 로직이나 자동화 코드는 전무함.

#### (3) 핵심 아이디어 3개
1. **Surgical Changes (외과수술식 수정)** (`CLAUDE.md:29-44`):
   - 주변 코드/주석/포맷을 '개선'하려는 시도를 엄격히 금지하고, 내가 발생시킨 고아(orphan) 코드만 청소하며, 모든 diff 라인이 사용자 요구사항에 직접 연결되도록 강제.
2. **Simplicity First (단순성 우선 / 과엔지니어링 억제)** (`CLAUDE.md:17-27`):
   - 단일 사용 코드에 대한 추상화 금지, 요청되지 않은 설정/유연성 추가 금지, 불가능한 시나리오에 대한 과도한 예외처리 금지 ("50줄로 될 것을 200줄로 짜지 말 것").
3. **Think Before Coding (명시적 가정 공개 및 질의)** (`CLAUDE.md:7-15`):
   - 모호한 요구사항에 대해 혼자 임의로 해석하여 구현으로 폭주하지 않고, 다중 해석 가능성을 명시하거나 멈춰서 질문하도록 유도.

#### (4) 비용 (컨텍스트 오버헤드)
- **상시 컨텍스트:** 파일 전체가 66~71줄에 불과하여 약 600~800 토큰으로 매우 가벼움.
- **스킬 트리거 시:** 동일하게 약 800 토큰 소비.
- **훅 개수:** 0개.

---

## 2. 3개 저장소 비교 분석 (종합)

### 2-1. 비교 매트릭스

| 비교 항목 | `harness` | `fablecodex` | `andrej-karpathy-skills` |
| :--- | :--- | :--- | :--- |
| **정체** | L3 메타 팩토리 스킬 (MD 기반) | CLI 게이트 도구 + 스킬 + 훅 | 프롬프트 규칙집 (CLAUDE.md/MDC) |
| **강제 방식** | **Soft** (프롬프트/체크리스트) | **Hard + Soft** (파이썬 `sys.exit` 게이트) | **Soft** (프롬프트/항상 주입) |
| **실행 코드 유무** | 없음 (순수 마크다운) | 있음 (`scripts/*.py`, `bin/*`) | 없음 (순수 마크다운) |
| **상태 관리** | 없음 (대화/파일 산출물) | 로컬 JSON 원장 (`.codex-fable5/`) | 없음 (무상태) |
| **상시 컨텍스트 비용** | ~150 토큰 (트리거 시 ~3.5k) | ~150 토큰 (AGENTS.md 시 ~600) | ~600~800 토큰 (상시 로드) |
| **핵심 목적** | 팀 분해 및 스킬 세트 생성 | 증거 기반 체크포인트 & 결함 추적 | 과엔지니어링/주변수정 방지 헌장 |

---

### 2-2. 3개 저장소 간 중복·공통 개념 (Overlap)

1. **목표 지향 분해 및 검증 (Goal-Driven Verification)**:
   - 3개 저장소 모두 작업을 실행하기 전 "작업을 명시적 단계로 쪼개고, 각 단계마다 검증 기준(verify check)을 세워 통과할 때까지 루프하라"는 기본 철학을 공유함 (`harness` Phase 6, `fablecodex` goals ledger, `karpathy` Section 4).
2. **사전 검사 및 추측 억제 (Inspect First / Think Before Coding)**:
   - 코드를 바로 수정하지 않고 현재 코드베이스와 도구를 먼저 탐색하고(`rg`, workspace inspect), 모호한 지점은 가정을 드러내거나 질문하라는 지침이 공통으로 존재함.
3. **리뷰 및 결함 수습 (Review & Findings Tracking)**:
   - 2-pass review, QA 에이전트 분리, Finding 기록 등 "생성자와 검증자를 분리하고 지적된 결함을 해결하기 전까지 완료를 선언하지 않는다"는 품질 관리 패턴이 반복됨.

---

### 2-3. 사용자 구조 적합성 평가 (PM=Claude, Coder=AA 3슬롯)

> **사용자 아키텍처:**
> - **PM (Claude):** 태스크 분해, 지시, 리뷰, 머지 총괄
> - **Coder (AA 3슬롯 - codex / Gemini / Sonnet):** 격리된 worktree에서 실제 구현 수행

| 저장소 | 적합성 판정 | 상세 평가 및 활용 방안 |
| :--- | :---: | :--- |
| **`harness`** | **충돌 (일부 차용)** | • **충돌:** Claude Code 네이티브 `TeamCreate`/`SendMessage` 런타임에 종속되어 있어, AA의 독립 3슬롯 분기 모델과 런타임 구조가 맞지 않음.<br>• **차용점:** 팀 아키텍처 패턴 분류법과 Progressive Disclosure(3단계 로딩) 설계 원칙은 PM이 문서를 관리할 때 참고할 만함. |
| **`fablecodex`** | **최고 적합 (강력 추천)** | • **적합:** AA 코더 슬롯(특히 Codex/Gemini)이 "다 했습니다"라고 거짓 완료 보고를 하거나 테스트를 생략하는 환각을 물리적으로 차단하기에 최적.<br>• **적용 방안:** `codex_goals.py`와 `codex_findings.py`의 아이디어를 가져와, 코더가 PR을 올리기 전 반드시 `--verify-cmd` 및 `--verify-evidence`와 미해결 결함 0건을 통과해야 worktree가 완료되도록 기계적 게이트 구축 가능. |
| **`andrej-karpathy-skills`** | **최고 적합 (즉시 적용)** | • **적합:** 분량이 66줄로 매우 가벼워 AA 코더 3슬롯의 기본 시스템 프롬프트/규칙(`AGENTS.md` 또는 서브에이전트 charter)에 상시 주입하기에 완벽함.<br>• **효과:** 코더 에이전트들이 인접 코드를 망가뜨리거나(Surgical violation), 쓸데없는 1회용 헬퍼 클래스를 양산(Overengineering)하여 PM의 리뷰 부하를 폭증시키는 현상을 사전 억제. |

---

## 3. 결론 및 권장 액션 플랜

1. **AA 코더 슬롯용 행동 헌장 주입 (`andrej-karpathy-skills` 100% 흡수)**:
   - `CLAUDE.md`의 4대 원칙(Think Before Coding, Simplicity First, Surgical Changes, Goal-Driven Execution)을 AA 코더 3슬롯의 기본 룰셋에 탑재하여 diff 오염 및 과엔지니어링 차단.
2. **기계적 완료 게이트 구축 (`fablecodex` 메커니즘 차용)**:
   - 단순 프롬프트 지시(Soft)에 그치지 않고, 코더가 태스크 완료를 선언할 때 실제 실행된 테스트 출력 증거(`verify_evidence`)와 잔여 결함 0건(`findings gate`)을 요구하는 파이썬/쉘 스크립트 기반 Hard Gate를 AA 워크트리 종료 조건에 연동.
3. **PM 문서 관리 최적화 (`harness` Progressive Disclosure 차용)**:
   - 상시 컨텍스트를 최소화하고, 상세 지침은 온디맨드로 읽히는 3계층 문서 구조를 적용.
