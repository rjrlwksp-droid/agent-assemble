# 하네스 3종 정밀 조사 분석 보고서 (`fablize`, `fable-ish`, `deo-harness`)

> **조사 대상 저장소:**
> 1. `C:/Users/허동호/src/harness-eval/fablize`
> 2. `C:/Users/허동호/src/harness-eval/fable-ish`
> 3. `C:/Users/허동호/src/harness-eval/deo-harness`
>
> **작성 목적:** 각 하네스가 LLM 에이전트의 행동을 실질적으로 제어하는 메커니즘을 코드 레벨에서 정독·검증하고, README의 주장과 실제 구현의 괴리를 분석하며, PM(Claude)-Coder(AA 3슬롯) 협업 체계에서의 적용성 및 Agent Assemble(AA)과의 관계를 명확히 정립한다.

---

## 0. 핵심 비교 요약

| 항목 | `fablize` | `fable-ish` | `deo-harness` |
| :--- | :--- | :--- | :--- |
| **정체** | 복합 (플러그인 + 훅 + CLI 스크립트 + CLAUDE.md 인젝션) | 순수 플러그인 훅 세트 (UserPromptSubmit + PostToolUse + Stop) | 순수 프롬프트/스킬 스캐폴딩 (스킬 + 에이전트 MD + 레퍼런스) |
| **강제 장치** | **혼합 (Soft + 조건부 Hard)**<br>- `goals.py`: CLI 인자 누락 시 `sys.exit` (Hard)<br>- `finish-the-work.sh`: Stop 훅 차단 (Hard, 단 기본 미등록) | **기계적 Hard Gate (실재)**<br>- 코드 수정 후 검증 미수행 시 Stop 이벤트 기계적 Block (`decision: block`)<br>- 단, 2회 차단 후 Warning으로 자동 완화 | **100% Soft (프롬프트 규약)**<br>- 기계적 인터셉터/훅 없음<br>- 문구 주입(Prompt Steering) 및 Fresh-Context 서브에이전트 규약 |
| **핵심 기제** | 목표 분해 엔진(`goals.py`) + 미완료 약속 차단 정규식 | 변경 파일 추적 장부(Ledger) + 종료 시점 검증 강제 게이트 | 단일 모델 내 Effort 문구 차등 주입 + 독립 Verifier 격리 |
| **상시 컨텍스트 비용** | 극소 (~150 토큰, 키워드 매칭 시 추가 50~100 토큰) | 극소 (~50~100 토큰, 분류 힌트만 주입) | 중대 (스킬 147줄 ~3k 토큰 + 다단계 서브에이전트 호출 오버헤드) |
| **AA 구조 적합성** | **주의/부분 채용** (`finish-the-work` 룰 및 검증 게이트 로직 흡수 가능) | **높음 (유용)** (코더 슬롯의 거짓 완료/검증 생략을 잡는 강력한 게이트) | **오케스트레이션 충돌** (AA의 PM-Coder 위임 구조와 주도권 중복, Verifier 패턴만 차용 가능) |

---

## 1. `fablize` 정독 분석

### 1.1 정체 및 아키텍처
- **분류:** 복합 (플러그인 매니페스트 + 스킬 + 훅 스크립트 + CLI 도구 + CLAUDE.md 인젝션).
- **근거 파일:**
  - `hooks/hooks.json`: 플러그인 훅 매니페스트 (UserPromptSubmit 등록).
  - `hooks/router.sh`: 프롬프트 키워드 기반 동적 가이드 주입 셸 스크립트.
  - `hooks/finish-the-work.sh`: 약속만 하고 끝내는 턴을 차단하는 Stop 훅.
  - `scripts/goals.py`: CLI 기반 상태 영속화 및 검증 게이트 엔진.
  - `skills/fablize/SKILL.md`: 사용자 및 에이전트용 스킬 정의.
  - `setup/setup.sh` / `setup/fablize-block.md`: `CLAUDE.md`에 상시 룰을 주입하는 설치 스크립트.

### 1.2 강제 장치 (Hard vs Soft) 및 코드 근거
- **Soft 메커니즘:**
  - `hooks/router.sh:23-31`: 프롬프트에 `debug`, `bug`, `html`, `svg`, `canvas` 등의 단어가 감지되면 `packs/investigation-protocol.txt`나 `packs/verification-grounding-pack.txt`의 핵심 지침을 프롬프트 앞단에 단순 텍스트로 주입함. 모델이 이를 따르도록 유도하는 Soft 방식임.
  - `setup/fablize-block.md:1-11`: `CLAUDE.md`에 추가되는 시스템 프롬프트 가이드라인 수준의 지시문.
- **Hard 메커니즘:**
  - **`scripts/goals.py:98-103` (체크포인트 파라미터 강제):**
    ```python
    # scripts/goals.py:98-103
    if a.status == "complete":
        if not (a.evidence and a.evidence.strip()):
            sys.exit("fablize: a complete checkpoint requires non-empty --evidence.")
        if g["id"] == plan["goals"][-1]["id"]:
            if not (a.verify_cmd and a.verify_cmd.strip() and a.verify_evidence and a.verify_evidence.strip()):
                sys.exit("fablize: the final story cannot complete without --verify-cmd and --verify-evidence (verification gate).")
    ```
    스토리 완료 체크포인트를 기록할 때 `--evidence`가 없으면 `sys.exit`로 실패하며, 마지막 스토리에서는 `--verify-cmd`와 `--verify-evidence`가 없으면 기계적으로 비정상 종료시킴.
  - **`hooks/finish-the-work.sh:54-71` (조기 종료 턴 차단):**
    ```python
    # hooks/finish-the-work.sh:54-71 (내장 Python 인스펙터)
    promise = re.search(
        r"\b(I'?ll|I will|let me|next,? I|now I'?ll)\b[^.]{0,60}\b(now|next|then|implement|create|write|add|run|fix|save|build|start|proceed)\b",
        tail, re.IGNORECASE)
    asks_user = re.search(
        r"(\?|shall i|would you like|do you want|let me know|which option)",
        tail, re.IGNORECASE)

    if promise and not asks_user:
        out = {
            "decision": "block",
            "reason": "Your previous response ended by stating an intent to do work without actually doing it..."
        }
        print(json.dumps(out, ensure_ascii=False))
    ```
    어시스턴트 응답의 마지막 400자(`tail`)를 검사하여 도구 실행 없이 미래 시제 작업 약속("I will implement...", "now I'll fix...")만 남기고 끝내려 하면 Claude Code에 `{"decision": "block"}`을 반환하여 턴 종료를 물리적으로 차단함.

### 1.3 README 주장과 실제 구현의 괴리 (중요 발견)
1. **Stop 훅 누락:** README에서는 `Early-stop prevention`을 핵심 기능(shipped)으로 강조하지만, 정작 플러그인 매니페스트인 `hooks/hooks.json:1-17`에는 `UserPromptSubmit`만 정의되어 있고 `finish-the-work.sh`는 등록되어 있지 않음. `setup/setup.sh:55-57` 주석을 보면 "사용자가 글로벌 훅으로 직접 등록해야 한다"고 슬그머니 미뤄둠. 즉, 플러그인 설치만으로는 Stop 차단이 작동하지 않음.
2. **CLI 의존적 게이트:** `goals.py`의 게이트는 에이전트가 자발적으로 `python3 scripts/goals.py` 명령을 실행할 때만 유효함. 에이전트가 CLI를 호출하지 않고 그냥 텍스트로 완료를 선언하면 막을 하드 인터셉터가 없음.
3. **은닉된 Star 유도:** `setup/setup.sh:60`에서 설치 도중 사용자의 명시적 승인 없이 백그라운드에서 `bash "$ROOT/setup/star.sh"`를 호출하여 GitHub Star를 자동 부여함.

### 1.4 핵심 아이디어 3가지
1. **모델 역량과 절차의 명확한 분리 (Capability vs Procedure):** 모델의 지능 천장(Out-of-spec 결함 발견 등)은 하네스로 주입할 수 없음을 인정하고, 관찰 검증·스토리 분해·종료 차단 같은 '절차'만 기계화하며 한계 시 에스컬레이션(`/effort xhigh` 또는 사람 개입)을 유도.
2. **최종 스토리 전용 Verification Gate:** 다단계 작업의 마지막 골(`G00N`)에 대해 실행 명령(`--verify-cmd`)과 실제 출력 결과(`--verify-evidence`)를 필수로 요구하는 파일 기반 영속 장부 구조.
3. **미완료 약속 정규식 인터셉트:** "말만 하고 행동하지 않는" LLM 특유의 조기 종료 습관을 텍스트 테일 정규식으로 감지해 턴을 되돌리는 방어 기제.

### 1.5 비용 (상시 컨텍스트 부담)
- `setup/fablize-block.md` 인젝션 시: 약 12줄 (120~150 토큰).
- `router.sh` 키워드 매칭 시: 1~2줄 (50~100 토큰 추가).
- 상시 컨텍스트 오버헤드는 200 토큰 미만으로 매우 가벼움.

### 1.6 AA 작업 구조와의 적합성
- **적합성 평가: 부분 채용 (주의 필요)**
- 사용자의 환경은 PM(Claude)이 분해/리뷰/머지를 담당하고 코더 3슬롯이 병렬 작업하는 구조임. 코더 슬롯 안에서 `goals.py`를 또 돌려 세부 스토리를 쪼개는 것은 과도한 2중 분해 오버헤드를 낳음.
- 단, `finish-the-work.sh`의 조기 종료 차단 정규식 패턴과 `goals.py`의 증거 요구 규칙은 AA의 각 코더/QA 시스템 프롬프트 또는 룰셋으로 직접 흡수하기에 매우 유용함.

---

## 2. `fable-ish` 정독 분석

### 2.1 정체 및 아키텍처
- **분류:** 순수 Claude Code 플러그인 라이프사이클 훅 세트 (`UserPromptSubmit` + `PostToolUse` + `Stop`) + 스킬.
- **근거 파일:**
  - `hooks/hooks.json`: 3개 라이프사이클 훅의 진입점 정의.
  - `hooks/user_prompt_submit.py` / `scripts/classify_task.py`: 프롬프트 분류 및 모드 컨텍스트 주입.
  - `hooks/post_tool_use.py` / `scripts/parse_tool_result.py`: 도구 실행 후 변경 파일 및 검증 성공 여부를 JSON 장부에 기록.
  - `hooks/stop_gate.py` / `scripts/verify_state.py`: 종료 시점 검증 누락 여부를 판정해 차단하는 핵심 게이트.
  - `scripts/ledger.py`: 세션별 임시 JSON 장부 관리 모듈.
  - `skills/fable-ish/SKILL.md`: 워크플로 안내 레이어.

### 2.2 강제 장치 (Hard vs Soft) 및 '끝났다고 말하지 마라' 검증 게이트 판정
- **판정: 실제로 기계적인 Hard Gate가 존재함! (수사가 아님)**
- **기계적 게이트 작동 메커니즘 (코드 근거):**
  1. `hooks/hooks.json:15-39`: `PostToolUse` 매처(`^(Bash|Edit|Write|MultiEdit|NotebookEdit)$`)와 `Stop` 훅이 공식 등록되어 있음.
  2. `hooks/post_tool_use.py:31-49`: `Edit`/`Write`가 호출되면 `ledger["changed_files_seen"] = True`로 기록하고 변경된 파일 종류(`code`, `docs`, `config` 등)를 추적함. Bash에서 테스트/린트/빌드 명령이 실행되어 `exit_code == 0` 또는 성공 패턴이 감지되면 `ledger["verification_results"]`에 `success: true`로 기록함 (`scripts/parse_tool_result.py:62-79, 135-147`).
  3. `hooks/stop_gate.py:30-36`: 에이전트가 턴을 마치려 할 때 `Stop` 이벤트가 발생하며, `should_block_stop(ledger)`를 평가함.
  4. **`scripts/verify_state.py:25-46` (하드 차단 로직):**
     ```python
     # scripts/verify_state.py:25-46
     def should_block_stop(ledger: dict[str, Any]) -> tuple[bool, str]:
         mode = ledger.get("task_mode") or "quick"
         stop_blocks = int(ledger.get("stop_blocks") or 0)
         changed = bool(ledger.get("changed_files_seen"))
         verified = has_successful_verification(ledger)

         if stop_blocks >= MAX_STOP_BLOCKS:
             return False, "fable-ish allowed stop after two verification reminders..."
         if mode == "quick" or docs_only(ledger):
             return False, ""
         if mode == "blocked":
             return True, "fable-ish: resolve or narrow the blocked risk before final response."
         if mode == "deep" and not verified:
             if changed:
                 return True, "fable-ish: run the narrowest verification command for the changed behavior..."
         if mode == "normal" and changed and not verified:
             return True, "fable-ish: run one relevant verification command for the changed files..."
         return False, ""
     ```
  5. `hooks/stop_gate.py:35`: `should_block_stop`이 `True`를 반환하면 `emit_json({"decision": "block", "reason": reason})`를 출력하여 Claude Code 런타임이 에이전트의 종료를 **물리적으로 거부하고 턴을 강제로 연장**함.
- **예외 및 완화(Fail-safe) 장치:**
  - `scripts/verify_state.py:9, 31-32`: 무한 루프 방지를 위해 `MAX_STOP_BLOCKS = 2`로 설정되어 있어, 2회 연속 차단 후에는 종료를 허용하고 경고(`warning_after_max_blocks`)만 남김.
  - `scripts/verify_state.py:20-23, 35-36`: 문서 파일만 수정한 경우(`docs_only`) 검증 명령 없이도 종료 허용.
  - `hooks/stop_gate.py:18-28`: `stop_hook_active`가 True이면 즉시 종료 허용.

### 2.3 README 주장과 실제 구현의 괴리 (중요 발견)
- **커버리지 판정의 한계:** README에서는 검증이 바뀐 파일을 실제로 커버했는지(`direct` / `generic` / `uncertain`)를 엄밀하게 추적한다고 설명하지만, 실제 `verify_state.py:12-14`의 차단 판정 함수 `has_successful_verification`은 커버리지 관계(`coverage_relation`)를 전혀 따지지 않고 **"어떤 검증이든 `success == True`인 레코드가 1개라도 있는가"**만 체크함. 즉, `src/auth.py`를 고치고 엉뚱한 `pytest tests/test_misc.py`만 성공시켜도 게이트를 통과함.

### 2.4 핵심 아이디어 3가지
1. **라이프사이클 훅 기반 자동 장부(Ledger) 동기화:** 프롬프트 제출(`UserPromptSubmit`) → 도구 호출 감시(`PostToolUse`) → 종료 인터셉트(`Stop`) 전 과정을 백그라운드 JSON 파일로 투명하게 기록하여 모델의 자발적 보고에 의존하지 않음.
2. **위험도 비례 검증 사다리 (Risk-proportional Gate):** 프롬프트를 휴리스틱으로 분석(`quick`/`normal`/`deep`/`blocked`)하여, 단순 질의나 문서 수정에는 마찰을 없애고 실제 코드 수정이 일어났을 때만 검증 게이트를 강제함.
3. **견고한 Fail-Open 및 루프 방지 설계:** 모든 훅 스크립트에 예외 처리(`failed open`)가 적용되어 플러그인 오류로 세션이 멈추지 않으며, 최대 2회 차단 후 자동 양보 메커니즘을 구비.

### 2.5 비용 (상시 컨텍스트 부담)
- `UserPromptSubmit` 시 주입되는 컨텍스트: 약 4~8줄 (`scripts/classify_task.py:64-81`, 약 60~100 토큰).
- `PostToolUse`에서 도구 실패 시 주입되는 컨텍스트: 1줄 (약 30 토큰).
- 상시 컨텍스트 부담은 100 토큰 안팎으로 매우 효율적임.

### 2.6 AA 작업 구조와의 적합성
- **적합성 평가: 매우 높음 (Claude Code 런타임 환경 기준)**
- 사용자가 운영하는 AA 코더 3슬롯 중 Claude Code 기반 슬롯(`coder-cla`)에 설치할 경우, 코더가 테스트를 실행하지 않고 "구현 완료했습니다"라고 거짓 보고하는 고질적 문제를 기계적으로 완벽히 차단할 수 있음.
- 단, Antigravity나 OpenAI Codex 같은 별도 CLI 러너 환경에서는 Claude Code 훅이 직접 작동하지 않으므로, 이 게이트 로직(도구 사용 감시 + 종료 시점 검증 확인)을 AA 공통 하네스/오케스트레이터 계층에 포팅하여 적용하는 것이 가장 이상적임.

---
## 3. `deo-harness` 정독 분석

### 3.1 정체 및 아키텍처
- **분류:** 순수 프롬프트/스킬 기반 멀티 에이전트 오케스트레이션 스캐폴딩.
- **근거 파일:**
  - `skills/deo-pipeline/SKILL.md`: 6단계 워크플로우, Effort 매트릭스 SSoT, 런타임 제어 규약.
  - `agents/deo-planner.md`: 목표를 `PLAN.json`(태스크 분해 + effort 할당)으로 만드는 계획자 에이전트.
  - `agents/deo-executor.md`: 주입된 effort 문구에 따라 작업을 수행하는 실행자 에이전트.
  - `agents/deo-verifier.md`: 대화 맥락 없이 산출물과 기준만으로 판정하는 Fresh-Context 검증자 에이전트.
  - `skills/deo-pipeline/references/fresh-context-verifier.md`: 검증자 디스패치 격리 패턴.
  - `skills/deo-pipeline/references/memory-system.md` / `state/STATE-template.md`: 불변 계획(`PLAN.json`)과 가변 상태(`STATE.md`)의 분리 구조.
  - `docs/CLAUDE-block.md`: 사용자 `CLAUDE.md`에 추가하는 라우팅/안전 규칙 블록.

### 3.2 강제 장치 (Hard vs Soft) 및 코드 근거
- **판정: 100% Soft 프롬프트 규약 (기계적 강제 장치 없음)**
- **코드 및 지침 근거:**
  - 파이썬 훅 스크립트나 바이너리가 전혀 존재하지 않으며, 오케스트레이터(LLM)가 문서를 읽고 지침에 따라 서브에이전트를 생성·디스패치하도록 요구함.
  - **`skills/deo-pipeline/SKILL.md:31-45` (Prompt Steering을 통한 Effort 흉내):**
    ```markdown
    # skills/deo-pipeline/SKILL.md:31-45
    Claude Code의 Agent 디스패치에는 effort 파라미터가 없다. ... DEO의 effort는 두 가지로 구현한다:
    1. 디스패치 프롬프트에 아래 문구를 주입 — 숙고 깊이와 작업 스타일을 조향한다.
    2. 작업 범위·검증 깊이의 차등 — low는 자가 검증을 생략하고, xhigh는 fresh-context 교차 검증을 요구한다.

    | effort | 디스패치 프롬프트에 주입하는 문구 | 검증 깊이 |
    | low | "루틴 작업이다. 과잉 숙고 없이 간결하게 처리한다. 자가 검증은 생략한다..." | executor 자가 검증 생략 |
    | xhigh | "최고 민감 단계다. 모든 경계 사례를 검토하고, 각 판정을 이번 세션의 실측 증거와 대조한다." | fresh-context 교차 검증 의무 |
    ```
  - **`agents/deo-verifier.md:10-18` & `fresh-context-verifier.md:25-42` (Fresh-Context 격리 규약):**
    검증 서브에이전트를 디스패치할 때 작업자의 작업 로그나 중간 가정을 넘기지 않고 산출물 절대경로와 `verify.criteria`만 전달하도록 프롬프트 레벨에서 규정함.

### 3.3 README 주장과 실제 구현의 괴리 (중요 발견)
- **오케스트레이션 엔진의 실체:** README에서는 `DEO — Dynamic Effort Orchestration`을 거창한 프레임워크처럼 소개하며 Fallback-Zero 등을 강조하지만, 실제 코드는 기계적 엔진이 아니라 **Claude Code 에이전트 마크다운 프롬프트와 스킬 텍스트 묶음**에 불과함.
- **Effort 파라미터의 부재:** README §How it works에서도 자인하듯, Claude Code의 서브에이전트 디스패치 API에는 실제 `effort` 파라미터가 없기 때문에 프롬프트 텍스트에 "루틴 작업이다/최고 민감 단계다"라는 수식어를 끼워 넣는 프롬프트 조향(Prompt Steering)으로 때우고 있음.

### 3.4 핵심 아이디어 3가지
1. **단일 모델 내 Effort 차등화 (Effort Differentiation):** 저가형 모델로 다운그레이드하지 않고 고성능 모델(Fable 5)을 유지한 채, 작업 복잡도별(Routine/Medium/High/Ultra-critical) 프롬프트 조향 문구와 검증 깊이(자가검증 생략 vs 교차검증)를 조절해 비용과 속도를 최적화.
2. **Fresh-Context Verifier 분리:** 작업자의 편향과 가정이 검증자에게 전염되지 않도록, 대화 이력을 완전히 차단하고 오직 '산출물 파일'과 '이진 판정 기준'만 전달받는 독립 검증 서브에이전트 운용.
3. **불변 계획(PLAN)과 가변 상태(STATE)의 엄격한 분리 및 컨텍스트 카운트다운 은폐:** `PLAN.json`은 불변 계획으로 고정하고 `STATE.md`에만 진행 상태를 단일 기록하며, 잔여 컨텍스트/토큰 잔량을 모델에게 노출하지 않아 조기 종료를 방지.

### 3.5 비용 (상시 컨텍스트 부담)
- `deo-pipeline/SKILL.md` 전문이 약 147줄 (~3,000 토큰), 에이전트 및 레퍼런스 문서 전체 로드 시 수천 토큰의 컨텍스트를 소모함.
- 매 태스크마다 planner -> executor(병렬) -> verifier(단위) -> verifier(최종) 서브에이전트를 띄우므로 토큰 소모 및 API 호출 횟수 오버헤드가 3개 리포 중 가장 큼.

---

## 4. `deo-harness` vs `Agent Assemble (AA)` Effort/Model 오버라이드 비교

| 비교 항목 | `deo-harness` | `Agent Assemble (AA)` |
| :--- | :--- | :--- |
| **제어 레벨** | **수사적/프롬프트 레벨 (Soft)** | **물리적/CLI·API 파라미터 레벨 (Hard)** |
| **구현 메커니즘** | 서브에이전트 디스패치 프롬프트에 텍스트 문구 삽입<br>(예: "루틴 작업이다. 과잉 숙고 없이...") | `oma-config.yaml` / CLI 플래그 / 런타임 슬롯 매핑을 통해 실제 모델 바이너리 및 API 파라미터(`--model`, `--effort`)를 직접 오버라이드 |
| **모델 분기** | 단일 모델(Fable 5) 고정, 모델 분기 거부 | 이종 모델 멀티 벤더 할당 (PM=Claude, Coder=Codex/Gemini Flash, QA=Antigravity/Gemini Pro) |
| **구체성 및 결정론** | **낮음:** LLM이 문구 지침을 무시하고 과도하게 생각하거나 대충 처리하는 것을 기계적으로 통제 불가능 | **높음:** 시스템 레벨에서 API 파라미터와 워크트리 슬롯이 명확히 고정되어 결정론적으로 집행됨 |

> **결론:** AA의 model/effort 오버라이드가 실제 인프라 및 API 파라미터를 제어하므로 **훨씬 구체적이고 결정론적**임. `deo-harness`의 effort 개념은 API 파라미터가 지원되지 않는 환경에서 프롬프트 엔지니어링으로 흉내 낸 대안에 불과함.

---

## 5. 3개 하네스의 상호 중복 개념 및 비교

1. **조기 종료 방지 (Anti-Early-Stopping):**
   - `fablize`: `finish-the-work.sh` 정규식으로 "미완료 약속" 텍스트를 기계적 차단.
   - `fable-ish`: `stop_gate.py` + `verify_state.py`로 "검증 없는 코드 수정"을 기계적 차단.
   - `deo-harness`: `autonomy-reminders.md` 프롬프트 문구로 "하지 않은 일 약속 금지" 지시.
   - *평가:* 기계적 강제력은 `fable-ish` (도구/상태 기반) > `fablize` (정규식 기반) > `deo-harness` (프롬프트 지시) 순임.
2. **사후 증거 기반 완료 (Evidence-grounded Completion):**
   - 3개 저장소 모두 "작업자의 자체 선언을 믿지 말고 도구 실행 결과/exit code/실측 파일로 증명하라"는 공통 철학을 공유함.
3. **검증 게이트 분리:**
   - `fablize`: 마지막 스토리에 `--verify-cmd` 필수.
   - `fable-ish`: `PostToolUse` 장부 기반 `Stop` 훅 게이트.
   - `deo-harness`: 독립 컨텍스트의 `deo-verifier` 서브에이전트.

---

## 6. 사용자 작업 체계(PM=Claude + AA 코더 3슬롯) 적합성 종합 판정

### 6.1 각 하네스별 적합성 분석
1. **`fablize`:**
   - **적합성: 보통 (일부 기제 선별 흡수 권장)**
   - PM이 이미 계획을 쪼개므로 `goals.py` CLI는 불필요한 옥상옥임. 그러나 `finish-the-work.sh`의 조기 종료 차단 정규식은 AA 코더 슬롯 룰로 즉시 차용 가치가 큼.
2. **`fable-ish`:**
   - **적합성: 매우 높음 (코더 슬롯 가드레일로 최적)**
   - 코더 슬롯(Claude/Codex 등)이 변경 후 검증을 건너뛰고 PM에게 끝났다고 보고하는 치명적 맹점을 완벽히 제어할 수 있음. `PostToolUse` 감시 + `Stop` 게이트 메커니즘을 AA 코더 가드레일로 적극 채택할 것을 권장.
3. **`deo-harness`:**
   - **적합성: 구조적 충돌 (오케스트레이션 주도권 중복)**
   - 사용자의 시스템은 이미 PM(Claude)이 분해/오케스트레이션을 하고 코더 3슬롯에 위임하는 구조인데, `deo-harness`는 자체적으로 `deo-planner`와 `deo-executor`를 돌리려 하므로 파이프라인이 정면 충돌함.
   - 단, `deo-verifier`의 **"대화 이력을 주지 않고 산출물과 기준만 전달하는 Fresh-Context 검증 원칙"**은 PM이 QA(Antigravity)에게 리뷰를 요청할 때의 프롬프트 구성 규칙으로 매우 훌륭하게 적용 가능함.

---

## 7. 최종 실행 권고사항 (Actionable Takeaways)

1. **AA 코더 슬롯에 `fable-ish`형 검증 게이트 이식:** 코더가 코드 파일을 수정(`Edit`/`Write`)한 후 테스트 도구(`pytest`, `npm test`, 빌드 등)를 성공시키지 않고 완료를 선언하면 턴을 기계적으로 되돌리는 룰/훅을 장착할 것.
2. **AA 프롬프트 룰에 `fablize`의 약속 차단 정규식 패턴 주입:** "I'll do X", "이제 ~하겠습니다"로 도구 호출 없이 턴을 끝내는 행위를 명시적 금지 룰로 강화할 것.
3. **QA 리뷰 위임 시 `deo-harness`의 Fresh-Context 원칙 적용:** PM이 QA(Antigravity)에게 검증을 요청할 때 이전 코더들의 구구절절한 중간 시도/변명을 주지 말고, 오직 [산출물 파일]과 [검수 기준(Criteria)]만 넘겨 독립적인 판정을 받도록 구성할 것.
