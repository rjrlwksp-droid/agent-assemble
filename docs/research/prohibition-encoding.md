# 하지 말아야 할 것(금지 규칙)의 하네스 인코딩 방식 조사 보고서

## 개요 및 연구 배경
Agent Assemble(AA) 하네스는 사건(Incident)이 발생할 때마다 재발 방지를 위해 금지 규칙을 추가하는 방식으로 발전해 왔으며, 누적 금지 규칙은 현재 **26개**에 달한다. 그러나 이 중 시스템 문서 및 지침에 상주시출되는 규칙은 **2개**에 불과하며, 대다수의 규칙은 파편화되거나 실행 기계에 강제되지 못하고 있다. 
본 보고서는 `C:/Users/허동호/src/harness-eval/` 아래 10개 주요 하네스 클론과 `C:/Users/허동호/.claude/skills/`, 로컬 AA `bridge/` 및 `docs/`를 실측 조사하여 금지 규칙의 **형식(Format)**, **분량(Quantity)**, **위치(Location)**, 그리고 **문자열 매칭 검사 사례와 그 한계 및 대안**을 비교 분석하고, AA의 26개 금지 규칙을 최적으로 재배치하기 위한 구조적 권고안을 제시한다.

---

## 1. 형식 (Format) — 부정문 vs 긍정형 스코프 vs 기계 차단

다른 하네스들이 금지 지침을 표현하는 방식은 크게 세 가지 패턴으로 분류된다.

1. **부정문 ("하지 마라", Negative Statements)**: `Do NOT`, `NEVER`, `MUST NOT`, `금지` 등의 표현으로 특정 금지 행위를 직접 명시하는 방식. 단일 사건 직후 직관적으로 작성하기 쉬우나, 프롬프트 팽창과 우회(Paraphrasing)에 취약하다.
2. **긍정문 + 범위 제약 ("이것만 해라", Positive Scoped Directives)**: `MUST ONLY`, `ALWAYS`, `Required` 및 허용 범위를 명시하는 방식. 행동의 경계를 정의하므로 미정의 행동을 자연스럽게 억제하며 콘텍스트 밀도가 높다.
3. **기계 차단 (Machine Enforcement)**: 훅(`PreToolUse`, `PostToolUse`, `Stop`), Git 훅(`pre-commit`), FS/뮤텍스 락, 프로세스 Exit Code(`exit 2` 등)로 프롬프트와 무관하게 허가되지 않은 실행을 기계적으로 거부하는 방식.

### 레포지토리별 부정문·긍정형·기계차단 실측 계수

| 레포지토리 (Repository) | 부정형 문장 수 (Neg Lines) | 긍정형 문장 수 (Pos Lines) | 기계 차단 스크립트 수 (Machine Blocks) | 총 규칙/문서 파일 수 (Rule Files) |
|---|:---:|:---:|:---:|:---:|
| **ECC** | 2,975 | 4,579 | 141 | 2,695 |
| **andrej-karpathy-skills** | 29 | 15 | 0 | 9 |
| **claude-mem** | 794 | 867 | 35 | 247 |
| **context-mode** | 324 | 407 | 137 | 122 |
| **deo-harness** | 11 | 22 | 0 | 14 |
| **fable-ish** | 10 | 10 | 4 | 10 |
| **fablecodex** | 91 | 73 | 0 | 31 |
| **fablize** | 7 | 33 | 2 | 10 |
| **harness** | 27 | 81 | 0 | 22 |
| **superpowers** | 626 | 687 | 1 | 115 |

*주: 기계 차단 스크립트 수(Machine Blocks)는 `hooks/`, `scripts/hooks/`, `githooks/` 등 라이프사이클 이벤트에서 실행 거부(deny/block/exit non-zero)를 수행하는 코드 파일의 실측 개수이다.*

---

## 2. 분량 (Quantity) — 금지 규칙의 규모와 실측

금지 규칙의 분량은 하네스의 아키텍처 철학에 따라 정반대의 극단을 보인다.

1. **극단적 단순성 계열 (Karpathy 계열)**:
   - `andrej-karpathy-skills`는 규칙 파일 전체를 통틀어 단 4대 핵심 원칙(**Think Before Coding**, **Simplicity First**, **Surgical Changes**, **Goal-Driven Execution**)으로 응축되어 있다 (`skills/karpathy-guidelines/SKILL.md`).
   - 부정문 수치(29줄)는 주로 "불필요한 파일 생성 금지", "무관한 인접 코드 수정 금지" 등 4대 축 하위의 외과적 수술 지침에 집중되어 있다.

2. **초대형 거버넌스 계열 (ECC 계열)**:
   - `ECC`는 `rules/README.md`에 명시된 규칙 문서만 122개, 전체 2,695개 규칙/스킬/에이전트 파일에 2,975개의 부정문과 4,579개의 긍정문 규칙이 빽빽하게 배치되어 있다.
   - 단, 자연어 지침의 비중이 커서 기계 강제 비율이 100%에 미치지 못하며 문서 관리가 복잡해지는 수반 비용이 확인된다.

3. **중범위 게이트 중심 계열 (superpowers / context-mode / fable-ish)**:
   - `superpowers`는 14개 핵심 스킬 모듈에 626개의 부정문 규칙을 분산 배치하고 세션 기동 시 `skills/using-superpowers/SKILL.md`를 핫-주입한다.
   - `fable-ish`는 4개의 핵심 훅(`post_tool_use.py`, `stop_gate.py` 등)을 통해 소형·집중형으로 금지를 기계 제어한다.
   - **미확인 요소**: 조사 대상 하네스 중 '금칙어 단어로 에이전트 생성 텍스트 전체를 실시간 센서링하여 거부하는 전용 NLP 분류기'를 둔 레포지토리는 확인되지 않음(**없음**).

---

## 3. 위치 (Location) — 금지의 상주·조건부·코드 배치 구조

금칙/지침 규칙이 존재하는 위치는 토큰 비용과 기계 강제력에 직결된다.

1. **상시 로드 문서 (Always-Loaded Prompts / Root Specs)**:
   - 위치: `CLAUDE.md`, `AGENTS.md`, `charter/coder-charter.md`
   - 특징: 에이전트 세션의 매 턴마다 프롬프트 컨텍스트에 포함됨.
   - 장단점: 인지 확실성이 높으나, 금지 규칙 26개가 모두 상주할 경우 프롬프트 팽창으로 인한 토큰 비용(쌀러 소진)과 지침 이탈(Prompt Decay) 발생.

2. **조건부 / 동적 주입 문서 (Conditional Docs & Subagent Rules)**:
   - 위치: `skills/*/SKILL.md`, `.cursor/rules/*.mdc`, `.agents/rules/*.md`
   - 특징: 특정 도구 사용, 역할 위임, 모드 전환(`prompt-router.mjs`) 시점에만 선택적으로 에이전트 컨텍스트에 주입됨.
   - 장단점: 상시 토큰 소비를 대폭 줄이고 해당 도메인 작업 시에만 정밀 지침 전달 가능.

3. **코드 및 기계 훅 (Code & Hook Enforcement)**:
   - 위치: `bridge/hooks/*.mjs`, `bridge/githooks/pre-commit`, `scripts/hooks/*.js`
   - 특징: 프롬프트 영역 외부에 존재하는 결정론적(Deterministic) JS/Python/Bash 코드.
   - 장단점: **프롬프트 토큰 소비 0**. 에이전트의 환각이나 지침 무시와 관계없이 100% 강제 거부 가능.

---

## 4. 문자열 매칭 검사 사례, 한계 및 대안

### (1) 문자열 매칭(String/Regex Matching) 검사 사례
실측 결과, 하네스 코드 레벨에서 금지 규칙을 문자열/정규식으로 검사하는 대표적 사례는 다음과 같다:

1. **ECC `block-no-verify.js`**:
   - `PreToolUse`에서 Bash 명령 입력 문자열을 파싱하여 `--no-verify`, `-c core.hooksPath=` 문자열을 정규식으로 감지하고 발견 시 `exit 2`로 실행 거부 (`C:/Users/허동호/src/harness-eval/ECC/scripts/hooks/block-no-verify.js:24-60`).
2. **ECC `doc-file-warning.js`**:
   - Write 도구 입력의 파일 경로 문자열을 검사하여 `NOTES.md`, `TODO.txt` 등 아드혹 문서를 정규식 `/^(NOTES|TODO|SCRATCH|TEMP|DRAFT|WIP)\.(md|txt)$/`으로 찾아 경고 메시지 출력 (`C:/Users/허동호/src/harness-eval/ECC/scripts/hooks/doc-file-warning.js:22-41`).
3. **AA `frozen-guard.mjs`**:
   - `PreToolUse` Bash 명령 입력 텍스트에서 `/cp\s+/`, `/mv\s+/`, `/sed\s+/`, `/git merge\s+/` 등 명령 키워드와 보호 경로 문자열을 매칭하여 거부 (`bridge/hooks/frozen-guard.mjs`).

### (2) 문자열 매칭 방식의 구조적 한계 (Bypass Vectors)
문자열/금칙어 목록 검사 방식은 다음과 같은 치명적 우회 경로에 취약하다:

1. **도구 교체 우회 (Tool Switching Bypass)**:
   - Bash 명령 텍스트 매처는 에이전트가 `Edit`, `Write`, `MultiEdit` 도구로 스위칭하여 파일을 수정하거나 Shell 밖에서 직접 작성할 때 완전히 무력화됨 (`docs/harness-asis.md` 구멍 1).
2. **쉘 구문 변형 우회 (Shell Syntax Obfuscation)**:
   - Shell command 파싱은 큰따옴표/작은따옴표 분할(`g'i't com'm'it`), 따옴표 감싸기(`"git" commit`), 변수 대입(`CMD=git; $CMD commit`), Base64 디코딩 실행, 래퍼 스크립트(Python/Node execution) 호출로 정규식 매칭을 손쉽게 우회함.
3. **프롬프트 금칙어 패러프레이징 (Paraphrasing Decay)**:
   - 프롬프트 레벨의 "샘플 코드를 쓰지 마라"는 자연어 금칙어 지침은, LLM이 이를 "스캐폴딩 템플릿 작성"으로 패러프레이징하면 프롬프트 가드레일을 그대로 통과함.

### (3) 우월한 대안 방식 (Alternative Structural Approaches)

하네스들이 문자열 매칭의 한계를 극복하기 위해 채택한 대안은 다음과 같다:

1. **인덱스 상태 기반 Fail-Closed Git 훅 (`bridge/githooks/pre-commit`)**:
   - **방식**: 명령 문자열을 검사하는 대신, `git commit` 시점의 실제 Git 색인 상태(`git diff --cached --name-only`)를 물리적으로 조사함.
   - **효과**: 에이전트가 `Edit` 툴을 썼든, `sed`를 썼든, python으로 썼든 상관없이 보호 경로 파일이 스테이징에 포함되어 있다면 `pre-commit` 훅에서 즉시 `exit 1`로 물리 차단함 (`docs/enforcement-gap.md`).
2. **Worktree 물리적 격리 경계 (Worktree Physical Isolation)**:
   - **방식**: 에이전트의 작업 공간을 `aa-worktrees/{task_id}/` 독립 독립 디렉토리로 고정하고, 워크트리 외부 파일 지정을 파일시스템 경로 락 및 Git 루트 분리로 물리 차단함 (`superpowers` 및 AA `adapters/agy.mjs`).
3. **양성 전제 상태 머신 (Positive State Precondition - ECC GateGuard)**:
   - **방식**: 금지 명령어를 찾는 대신, `Edit`/`Write` 전에 "사실 조사(Fact Discovery)"를 거쳤는지의 positive session state 존재 여부를 검사하여, 전제 상태가 없으면 `permissionDecision: deny`를 반환함 (`ECC/scripts/hooks/gateguard-fact-force.js`).
4. **프로그래매틱 출력 컴팩션 및 포인터 전환 (context-mode `executor.ts`)**:
   - **방식**: 에이전트에게 "대용량 출력을 내지 마라"고 프롬프트로 금지하는 대신, 100KB 초과 툴 출력을 코드 레벨에서 인터셉트하여 SQLite FTS5 DB 포인터로 자동 전환함 (`context-mode/src/executor.ts`).

---

## 5. AA 권고 — 26개 금지 규칙의 재배치 및 인코딩 구조

AA의 누적된 26개 금지 규칙을 **상시 프롬프트 팽창 없이, 문자열 매칭 우회 없이 100% 강제**하기 위해 다음과 같은 3단계 재배치 아키텍처를 권고한다.

```
       [ 26개 금지 규칙 재배치 구조 ]

  1. 상시 로드 헌장 문서 (CLAUDE.md / Coder Charter)
     └─ 4대 긍정형 범주 (Think Before Coding / Simplicity First / Surgical Changes / Goal-Driven Execution)
     └─ 18개 부정 규칙 흡수 (프롬프트 상시 로드 1KB 미만 유지)

  2. 기계 강제 코드 (bridge/githooks/pre-commit & bridge/hooks/*.mjs)
     └─ 6개 파일/상태 규칙 (frozen 경로 변경, worktree 이탈, --no-verify, 0-커밋 머지 등)
     └─ 프롬프트 0토큰 + Git Index/Status 물리 차단

  3. 동적 주입 스킬 문서 (skills/*/SKILL.md)
     └─ 2개 도메인 특화 규칙 (prompt-router를 통한 작업 시점 핫-주입)
```

### 상세 실행 계획

1. **상시 로드 헌장 문서로 18개 규칙 흡수 (Karpathy 긍정형 범주화)**:
   - 사고 시 추가된 18개 부정문 지침("샘플 파일 쓰지 마라", "인접 코드 리팩토링 마라", "0-커밋 종료 마라" 등)을 `CLAUDE.md` 및 `bridge/charter/coder-charter.md`의 **4대 긍정형 스코프 원칙** 하위 항목으로 표준화하여 흡수한다.
   - 상시 프롬프트 문량을 1KB 이하로 슬림화하여 매 턴 쌀러 소진을 방지한다.

2. **6개 핵심 가드레일을 Git Index 기반 기계 훅으로 이동**:
   - `frozen` 파일 변경, worktree 외부 쓰기, `--no-verify` 사용, 0-커밋 머지, config protection 등 6개 규칙은 명령 문자열 매칭(`frozen-guard.mjs`) 대신 **`bridge/githooks/pre-commit` 및 deterministic JS 게이트**로 전면 이전한다.
   - 에이전트의 프롬프트 환각이나 표현 우회와 무관하게 exit code 1/2로 100% 차단한다 (`docs/enforcement-gap.md` 검증 완료).

3. **2개 도메인 규칙의 동적 주입 스킬화**:
   - 특정 도메인(예: 백그라운드 태스크, 타사 API 연동)과 관련된 2개 금지 규칙은 `skills/*/SKILL.md`로 분리하고, `bridge/hooks/prompt-router.mjs`를 통해 해당 작업 수행 시에만 핫-주입되도록 고정한다.

4. **미확인/없음 상태 명시적 통제**:
   - 에이전트 프롬프트 금칙어 목록 방식은 완전히 배제하며, 모든 거부는 Git index 검사 및 세션 상태 검사로 단일화한다.

---

```citations
C:/Users/허동호/src/harness-eval/ECC/rules/README.md
C:/Users/허동호/src/harness-eval/ECC/scripts/hooks/block-no-verify.js
C:/Users/허동호/src/harness-eval/ECC/scripts/hooks/config-protection.js
C:/Users/허동호/src/harness-eval/ECC/scripts/hooks/doc-file-warning.js
C:/Users/허동호/src/harness-eval/ECC/scripts/hooks/gateguard-fact-force.js
C:/Users/허동호/src/harness-eval/andrej-karpathy-skills/skills/karpathy-guidelines/SKILL.md
C:/Users/허동호/src/harness-eval/superpowers/skills/using-superpowers/SKILL.md
C:/Users/허동호/src/harness-eval/context-mode/src/executor.ts
C:/Users/허동호/AppData/Local/Temp/aa-worktrees/t_20260822_003419_2/coder-cla-antigravity-Gemini_3_6_Flash__Hi/docs/enforcement-gap.md
C:/Users/허동호/AppData/Local/Temp/aa-worktrees/t_20260822_003419_2/coder-cla-antigravity-Gemini_3_6_Flash__Hi/docs/harness-asis.md
```
