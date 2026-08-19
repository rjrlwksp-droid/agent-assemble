# 사용자 하네스 실태 조사 보고서 (As-Is)

본 문서는 현재 설정된 사용자 하네스의 구성 요소, 계약 규칙, 훅 배선 및 실행 동작의 실제 상태를 사실(Fact)에 기반하여 기록한 실태 조사서이다.

---

## 1. 하네스 구성 대상 및 파일 목록

| 구분 | 파일 경로 | 역할 및 실제 동작 |
|---|---|---|
| 계약 문서 | `C:/Users/허동호/.claude/CLAUDE.md` | PM(Claude)의 역할, 디스패치 규칙, 머지 절차, 토큰 절약 지침 선언 |
| 훅 배선 설정 | `C:/Users/허동호/.claude/settings.json` | Claude Code 라이프사이클 이벤트(PreToolUse, PostToolUse, Stop, SessionStart)와 훅 스크립트 연결 |
| 가드레일 훅 | `C:/Users/허동호/.claude/hooks/merge-gate.mjs` | `PreToolUse` (Bash\|PowerShell)에서 `git worktree remove` 시 미커밋 확인, `git merge` 시 0-커밋 확인 후 차단 |
| 가드레일 훅 | `C:/Users/허동호/.claude/hooks/frozen-guard.mjs` | `PreToolUse` (Bash\|PowerShell)에서 frozen/readonly 대상 복사·이동·리다이렉션·sed·tee·Out-File 및 git merge 차단 |
| 기록 훅 | `C:/Users/허동호/.claude/hooks/post-tool-ledger.mjs` | `PostToolUse` (Bash\|PowerShell\|Edit\|Write\|NotebookEdit)에서 변경 파일 및 실행 명령/결과를 원장(JSON)에 기록 |
| 검증 훅 | `C:/Users/허동호/.claude/hooks/done-gate.mjs` | `Stop` 이벤트에서 변경된 코드 파일에 대한 exit 0 검증 유무를 확인하여 최대 2회 중단 거부(block) |
| 동기화 훅 | `C:/Users/허동호/.claude/hooks/memory-sync.mjs` | `SessionStart` (startup\|resume)에서 대화록 아카이브 및 memory-bank 색인(`--no-summaries`) 백그라운드 구동 |
| 공유 라이브러리 | `C:/Users/허동호/.claude/hooks/lib/ledger.mjs` | 세션별 원장 파일(`%TEMP%/aa-harness/<session>.json`) 읽기/쓰기 및 파일 종류(code/docs/config) 분류 |
| 팀 설정 | `C:/Users/허동호/AA/aa.config.jsonc` | 에이전트 슬롯(`pm`, `coder-cx`, `coder-gem`, `coder-cla`), 폴백 체인, 타임아웃(`idle_ms: 600000`) 정의 |
| 브릿지 패키지 | `C:/Users/허동호/AA/bridge/` | 팬아웃 스키마(`fanout.schema.json`), 매니페스트 7종, CLI 래퍼(`aa-run.mjs`), 헌장, 스킬, 도구 보관 |

---

## 2. CLAUDE.md 규칙 전수 분류 (총 42개 규칙)

분류 기준:
- **[강제됨]**: 기계가 거부한다. 훅이 deny를 반환하거나 스크립트가 에러/비정상 종료한다.
- **[관측됨]**: 원장이나 로그에 기록만 된다. 실행 거부는 하지 않는다.
- **[선언만]**: 문서에 지침으로 쓰여 있고, 지키는지 검사하는 기계적 장치가 없다.

**전수 조사 결과: 총 42개 규칙 중 [강제됨] 11개, [관측됨] 2개, [선언만] 29개.**

| 번호 | 규칙 내용 (CLAUDE.md 위치) | 분류 | 근거 (파일:줄) 및 실제 동작 메커니즘 |
|:---:|---|:---:|---|
| 1 | PM의 목적은 토큰 절약이며 구현·탐색은 위임하고 리뷰·판단은 소유 (`CLAUDE.md:3-4`) | **[선언만]** | `CLAUDE.md:3-4`<br>PM 행동 원칙 선언문. PM이 직접 구현/탐색해도 기계적으로 차단하는 훅 없음. |
| 2 | 역할 분담: 분해·리뷰·머지·아키텍처는 PM 직접 / 구현·버그픽스는 코더 3슬롯 (`CLAUDE.md:8-11`) | **[선언만]** | `CLAUDE.md:8-11`<br>PM이 `Edit`/`Write` 도구로 소스 코드를 직접 작성해도 차단되지 않음 (`done-gate`는 사후 검증만 요구). |
| 3 | QA는 PM 소유이며 `qa` 에이전트는 없음 (`CLAUDE.md:13`) | **[강제됨]** | `aa.config.jsonc:66-105`, `aa-mcp.mjs:584`<br>`aa.config.jsonc`에 `qa` 에이전트 미정의. `aa_delegate({agent:'qa'})` 호출 시 `Agent 'qa' not defined.`로 즉시 거부됨. |
| 4 | 불변식: 짠 사람이 승인하지 않는다 — PM 직접 작성 소스는 PM 승인 금지 (`CLAUDE.md:15`) | **[선언만]** | `CLAUDE.md:15`<br>PM이 자체 작성 소스를 직접 커밋/승인해도 이를 검사하거나 차단하는 메커니즘 없음. |
| 5 | PM 직접 작성물 구분: 일회성 검증 스크립트는 자체 검증, 상주 하네스는 외부 리뷰 필수 (`CLAUDE.md:17-20`) | **[선언만]** | `CLAUDE.md:17-20`<br>상주 하네스를 PM이 수정한 후 외부 리뷰 없이 세션을 종료해도 차단 장치 없음. |
| 6 | 외부 리뷰는 코더 슬롯 명시 지정 호출: `aa_review({ agent: 'coder-cla', cwd, worktree })` (`CLAUDE.md:22-26`) | **[선언만]** | `CLAUDE.md:22-26`, `aa-mcp.mjs:568-600`<br>`aa_review` 도구는 구현되어 있으나, 호출 여부는 강제되지 않음. |
| 7 | 코더 3슬롯(`coder-cx`, `coder-gem`, `coder-cla`) 쿼터 풀 분리 (`CLAUDE.md:30-36`) | **[강제됨]** | `aa.config.jsonc:76-104`, `aa-mcp.mjs:584`<br>설정에 정의된 3개 슬롯 외의 에이전트 이름으로 디스패치 시 즉시 에러 반환. |
| 8 | 난이도별 모델·effort 오버라이드 지정 규칙 (상/중상/중/하) (`CLAUDE.md:38-46`) | **[선언만]** | `CLAUDE.md:38-46`<br>PM 디스패치 파라미터 권장 가이드. 규칙과 다른 모델/effort를 전달해도 거부되지 않음. |
| 9 | 동시 3건 디스패치는 반드시 `aa_delegate_many`로 호출 (`CLAUDE.md:47-57`) | **[선언만]** | `CLAUDE.md:47-57`<br>`aa_delegate`를 순차 3회 호출해도 차단되지 않고 순차 실행됨. |
| 10 | `aa_delegate_many` 최대 4건 제한 (`CLAUDE.md:61`) | **[강제됨]** | `aa-mcp.mjs:509-511`<br>`validateManyTasks()`에서 `tasks.length > 4`일 경우 `tasks may contain at most 4 items` 예외 발생 및 거부. |
| 11 | `aa_delegate_many` 동일 agent 중복 호출 금지 (`CLAUDE.md:61`) | **[강제됨]** | `aa-mcp.mjs:513-520`<br>`validateManyTasks()`에서 동일 agent 중복 시 `Duplicate agent '...' is not allowed` 예외 발생 및 거부. |
| 12 | `aa_delegate_many` 입력 순서 보존 및 독립 실패 격리 반환 (`CLAUDE.md:62`) | **[강제됨]** | `aa-mcp.mjs:526-530`<br>`Promise.allSettled`로 비동기 실행 후 `{ index, ok, result?, error? }` 순서 보존 배열 반환. |
| 13 | 작업을 슬롯 수만큼 파일 단위 비충돌 분해하는 PM 원칙 (`CLAUDE.md:63`) | **[선언만]** | `CLAUDE.md:63`<br>분해 지침. 중복 파일 전달 여부를 디스패치 시점에 검증하는 훅 없음. |
| 14 | 상향 트리거 판별 기준 (성능/자원 한계, 순서 규칙, 최악 입력 방어) (`CLAUDE.md:65`) | **[선언만]** | `CLAUDE.md:65`<br>난이도 판단 가이드. |
| 15 | 고유 `task_id` 기반 worktree 격리 및 `git worktree add` 뮤텍스 직렬화 (`CLAUDE.md:67`) | **[강제됨]** | `adapters/agy.mjs:42-49, 260-286`<br>`withWorktreeMutex()`로 `.git` 락 경합 방지 및 `aa-worktrees/{task_id}/...` 고유 경로 생성 강제. |
| 16 | effort `ultra` 절대 금지 (`CLAUDE.md:68`) | **[선언만]** | `CLAUDE.md:68`, `bridge/tools/validate_manifests.py:123-124`<br>`aa-mcp.mjs` 디스패치 시 `ultra`를 차단하지 않음 (`validate_manifests.py` 수동 검증 시에만 에러 처리). |
| 17 | sol effort `max` 허용하되 자체 서브에이전트 30개 이하 (`CLAUDE.md:68`) | **[선언만]** | `CLAUDE.md:68`<br>서브에이전트 개수 계측/제한 메커니즘 부재. |
| 18 | 모델/강도 오버라이드 및 `tier: 2` 폴백 차단 지원 (`CLAUDE.md:69`) | **[강제됨]** | `aa-mcp.mjs:387-398, 423`<br>`args.vendor`, `args.model`, `args.effort`, `args.tier` 인자 파싱 및 체인 적용 구현. |
| 19 | Gemini `idle_ms` 600s 상향 설정 (`CLAUDE.md:70`) | **[강제됨]** | `aa.config.jsonc:62`, `aa-mcp.mjs:404`<br>`timeouts.idle_ms: 600000` 설정 로드 및 프로세스 타이머 반영. |
| 20 | sol 실패 시 산출물 부재 특성 및 terra/high 우선 시도 권장 (`CLAUDE.md:71`) | **[선언만]** | `CLAUDE.md:71`<br>모델 선택 팁. |
| 21 | 2026-07-27 실측 데이터 및 라우팅 규칙 참조 (`CLAUDE.md:72`) | **[선언만]** | `CLAUDE.md:72`<br>배경 설명 및 문서 참조. |
| 22 | 머지 게이트 1단계: 코더 격리 worktree diff 반환 (자기 인증 금지) (`CLAUDE.md:76`) | **[선언만]** | `CLAUDE.md:76`<br>코더의 자체 인증 텍스트 작성을 기계적으로 차단하지 않음 (단, `aa-mcp.mjs`가 git diff를 직접 계산하여 반환). |
| 23 | 머지 게이트 2단계: PM이 diff를 리뷰 (레포 통독 금지) (`CLAUDE.md:77`) | **[선언만]** | `CLAUDE.md:77`<br>PM 행동 지침. |
| 24 | 머지 게이트 3단계: 통과 시 PM이 머지 (`CLAUDE.md:78`) | **[선언만]** | `CLAUDE.md:78`<br>머지 주체 선언. (단, 하위 훅인 `merge-gate.mjs`가 부적격 머지를 차단함). |
| 25 | 직접 작성 코드 자체 승인 금지 및 `aa_review` 위임 권장 (`CLAUDE.md:80-81`) | **[선언만]** | `CLAUDE.md:80-81`<br>지침 선언. |
| 26 | 기억 2층 구조 (메모리 파일 + memory-bank) (`CLAUDE.md:85`) | **[선언만]** | `CLAUDE.md:85`<br>아키텍처 설명. |
| 27 | 이어지는 작업 신호 감지 시 `mcp__memory-bank__search` 선행 호출 (`CLAUDE.md:87`) | **[선언만]** | `CLAUDE.md:87`<br>도구 호출 권장. 호출 여부 미검사. |
| 28 | 검색 결과 매칭 점수 불신 및 `read` 확인 권장 (`CLAUDE.md:89`) | **[선언만]** | `CLAUDE.md:89`<br>검색 결과 해석 지침. |
| 29 | `memory-sync.mjs`의 SessionStart 훅 자동 인덱스 갱신 및 활성 세션 색인 제외 (`CLAUDE.md:90`) | **[강제됨]** | `.claude/settings.json:47-58`, `.claude/hooks/memory-sync.mjs:1-123`<br>세션 시작 시 detached spawn으로 백그라운드 아카이브 및 색인 구동. |
| 30 | `--repair` 플래그 실행 절대 금지 (`CLAUDE.md:91`) | **[선언만]** | `CLAUDE.md:91`<br>`--repair` 명령 실행을 차단하는 훅 없음. |
| 31 | 토큰 절약 규칙 1: 대상 파일 선제 정독 금지 (`CLAUDE.md:95`) | **[선언만]** | `CLAUDE.md:95`<br>Read 툴 사용 차단 없음. |
| 32 | 토큰 절약 규칙 2: 2회 이상 탐색 시 위임 코더 청크로 재분해 (`CLAUDE.md:96`) | **[선언만]** | `CLAUDE.md:96`<br>탐색 도구 호출 횟수 제한 없음. |
| 33 | 토큰 절약 규칙 3: 독립 호출의 단일 메시지 일괄 전송 (`CLAUDE.md:97`) | **[선언만]** | `CLAUDE.md:97`<br>턴 수 제한 없음. |
| 34 | 토큰 절약 규칙 4: Claude 서브에이전트(Agent 툴)·workflow 사용자 요청 시만 사용 (`CLAUDE.md:98`) | **[선언만]** | `CLAUDE.md:98`<br>Agent 도구 호출 차단 없음. |
| 35 | PM 직접 수행 허용 1: 기존 파일 ≤5줄 외과적 수정 (`CLAUDE.md:102`) | **[선언만]** | `CLAUDE.md:102`<br>5줄 초과 수정 차단 장치 없음 (과거 저작량 검사 훅 제거됨). |
| 36 | PM 직접 수행 허용 2: 코더 반환 diff 병합·통합 (`CLAUDE.md:103`) | **[선언만]** | `CLAUDE.md:103`<br>허용 범위 선언. |
| 37 | PM 직접 수행 허용 3: 비소스 파일 (.md/.json/.yaml/config/memory/settings) (`CLAUDE.md:104`) | **[관측됨]** | `.claude/hooks/post-tool-ledger.mjs:111`, `.claude/hooks/lib/ledger.mjs:146-155`, `.claude/hooks/done-gate.mjs:198`<br>원장에 `file_kinds`로 분류 기록되며, `done-gate`에서 `code`가 아닌 파일은 검증 없이 통과됨. |
| 38 | PM 직접 수행 허용 4: 의사결정 · 아키텍처 · 검증 하네스 (`CLAUDE.md:105`) | **[선언만]** | `CLAUDE.md:105`<br>허용 범위 선언. |
| 39 | 완료 보고 시 변경 내역, 실행 명령, 출력 증거 필수 명시 (`CLAUDE.md:109-110`) | **[관측됨]** / **[강제됨]** | `.claude/hooks/post-tool-ledger.mjs:96-124`, `.claude/hooks/done-gate.mjs:191-222`<br>`post-tool-ledger`가 모든 도구 호출 및 커맨드 exit code 기록([관측됨]). `done-gate`가 코드 수정 후 exit 0 검증 미수행 시 Stop을 최대 2회 block([강제됨]). 텍스트 보고서 작성 자체는 [선언만]. |
| 40 | 위임 계약 5칸([전제], [범위], [입력], [기대출력], [종료조건]) 필수 작성 (`CLAUDE.md:112-122`) | **[선언만]** | `CLAUDE.md:112-122`<br>`aa-mcp.mjs`의 `delegateTask`는 프롬프트 문자열 포맷을 검증하지 않음. |
| 41 | 코더 자체 단위 테스트 통과를 종료조건으로 사용 금지 (PM 독립 재현 명령 요구) (`CLAUDE.md:124`) | **[선언만]** | `CLAUDE.md:124`, `bridge/tools/validate_manifests.py:120-121`<br>프롬프트 작성 지침. 단, `validate_manifests.py` 검증 시 `oracle.authored_by_coder: true`는 거부. |
| 42 | agy exit 0 + 빈 diff는 완료 아님 (SILENT_BAIL 판정 및 재시도) (`CLAUDE.md:126`) | **[강제됨]** | `adapters/agy.mjs:214-223`, `adapters/claude.mjs:67-74`<br>`classifyAgy` 및 `classifyClaude`에서 exit 0이어도 RESULT_OK나 diff가 없으면 SILENT_BAIL로 분류하고 다음 체인 시도. |
| (추가) | status TIMEOUT이어도 diff가 있으면 보존 및 반환 (`CLAUDE.md:127`) | **[강제됨]** | `adapters/agy.mjs:337-338`, `aa-mcp.mjs:484-489`<br>타임아웃 발생 시에도 `computeDiff(worktree)`를 실행하여 diff 정보를 결과에 포함하여 반환. |
| (추가) | Phase 0: 모호한 요청은 `deep-interview` 스킬 선행 실행 (`CLAUDE.md:131`) | **[선언만]** | `CLAUDE.md:131`<br>스킬 호출 권장 지침. |

---

## 3. 훅 발동 조건(Matcher) 및 우회 수단

| 훅 이름 | 이벤트 | 매처 (Matcher) | 우회 수단 (환경변수 / 주석) | 에러 처리 (Fail-open) |
|---|---|---|---|---|
| `merge-gate.mjs` | `PreToolUse` | `Bash\|PowerShell` | • 환경변수: `MERGE_GATE_OFF=1` (`:34`)<br>• 주석: `# DISCARD-OK` (`:85, :107`) | Fail-open (`process.exit(0)`)<br>예외 발생 시 0 반환으로 도구 실행 허용 (`:27, :142`) |
| `frozen-guard.mjs` | `PreToolUse` | `Bash\|PowerShell` | • 환경변수: `FROZEN_GUARD_OFF=1` (`:23`)<br>• 주석: `# FROZEN-OK` (`:502`) | Fail-open (`process.exit(0)`)<br>예외 발생 시 0 반환으로 도구 실행 허용 (`:17, :519`) |
| `post-tool-ledger.mjs` | `PostToolUse` | `Bash\|PowerShell\|Edit\|Write\|NotebookEdit` | • 없음 (모든 툴 호출 기록) | Fail-open (`process.exitCode = 0`)<br>예외 시 systemMessage만 출력 (`:130-133`) |
| `done-gate.mjs` | `Stop` | (매처 없음, 모든 Stop 이벤트) | • 환경변수: `DONE_GATE_OFF=1` (`:192`)<br>• 2회 차단 후 3번째 자동 통과 (`MAX_BLOCKS = 2`) (`:214-221`) | Fail-open (`process.exitCode = 0`)<br>예외 시 systemMessage 출력 후 허용 (`:226-229`) |
| `memory-sync.mjs` | `SessionStart` | `startup\|resume` | • 환경변수: `MEMORY_SYNC_OFF=1` (`:34`) | Fail-open (`process.exit(0)`)<br>예외 발생 시 즉시 정상 종료 (`:25, :54, :120`) |

---

## 4. 강제의 구멍 (Enforcement Holes)

현재 하네스에서 기계적 강제가 미치지 못하거나 우회되는 실제 경로 5가지이다.

### 구멍 1: `frozen-guard`의 Matcher 누락으로 인한 `Edit`/`Write` 도구 우회
- **실태**: `.claude/settings.json:9`에서 `frozen-guard.mjs`는 `PreToolUse`의 `Bash|PowerShell` 매처에만 등록되어 있다.
- **영향**: 에이전트가 `Edit`, `Write`, `NotebookEdit`, `MultiEdit` 도구를 사용하여 `bridge/fanout.schema.json`이나 `bridge/manifests/*.json` 등 frozen/readonly로 지정된 파일을 직접 수정할 때 `frozen-guard`가 아예 호출되지 않아 즉시 수정이 완료된다.

### 구멍 2: `merge-gate`의 `git` 명령 한정 검사로 인한 비-git 파일 삭제 우회
- **실태**: `merge-gate.mjs:131-138`는 오직 `git` 토큰이 포함된 셸 명령(`git worktree remove`, `git merge`)만을 검사한다.
- **영향**: 워크트리 디렉터리를 `rmdir /s /q`, `rm -rf`, `Remove-Item -Recurse`, 파이썬 스크립트, 또는 Node.js `fs.rmSync`로 직접 삭제하는 경우 `merge-gate`가 동작하지 않고 미커밋 작업물이 영구 유실된다.

### 구멍 3: `done-gate`의 2회 차단 후 자동 허용 (Loop-breaker) 및 인터프리터 일치 우회
- **실태**: `done-gate.mjs:18, 214-221`에 `MAX_BLOCKS = 2`가 정의되어 있어, 검증 없이 2회 block된 후 3번째 stop 시도시 `Two blocks were already issued; allowing stop to avoid a loop.` 경고만 남기고 세션 종료를 허용한다.
- **추가 우회 (`done-gate.mjs:135-140`)**: `interpreterCovers` 로직으로 인해 `.js` 소스코드가 변경되었을 때 아무 node 명령(예: `node -e "console.log(1)"`)이나 무관한 파일 검사(`node --check other.js`)만 exit 0으로 실행되면 `coverageFor`가 `via: "interpreter"`로 판단하여 변경된 모든 `.js` 파일이 검증된 것으로 간주된다.

### 구멍 4: `frozen-guard`의 복합 스크립트 실행 및 다양한 쓰기 도구 누락
- **실태**: `frozen-guard.mjs:313, 398, 428, 456`은 복사/이동(`cp`, `mv` 등), `sed`, `tee`, `Out-File`, `Set-Content` 및 셸 리다이렉션(`>`, `>>`)만을 파싱한다.
- **영향**: 파이썬 원라이너(`python -c "open('bridge/...','w').write('...')"`), `curl -o`, `wget -O`, `tar -xf`, `git restore`, `git checkout` 또는 환경변수를 통한 파일 덮어쓰기는 탐지하지 못한다.

### 구멍 5: `memory-sync`의 세션 시작 시점 비동기 색인과 현재 세션 간의 격차
- **실태**: `memory-sync.mjs:45-56, 90`은 `SessionStart` 시점에 자식 프로세스를 detached spawn하여 이전 세션의 대화록을 아카이브하고 색인한다.
- **영향**: 현재 진행 중인 활성 세션의 대화 내용은 다음 세션이 시작될 때까지 memory-bank에 색인되지 않으므로, 동일 세션 내에서 방금 수행한 작업이나 결정 배경은 memory-bank 검색으로 조회할 수 없다.

---

## 5. 상시 컨텍스트 비용

- **`CLAUDE.md` 컨텍스트 비용**:
  - 줄 수: **132줄**
  - 파일 용량: **9,319 바이트** (약 3,923자)
  - 대략 토큰 수: **약 2,800 ~ 3,200 토큰** (한글·영문·코드 혼합)
  - 로드 방식: 세션 시작 시 시스템 프롬프트/컨텍스트 상단에 상시 탑재됨.
- **등록된 훅 개수**:
  - `.claude/settings.json` 등록 슬롯: **4개 이벤트 그룹 (PreToolUse, PostToolUse, Stop, SessionStart)**
  - 등록된 훅 커맨드 실행 엔트리: **총 5개**
    - `PreToolUse`: 2개 (`merge-gate.mjs`, `frozen-guard.mjs`)
    - `PostToolUse`: 1개 (`post-tool-ledger.mjs`)
    - `Stop`: 1개 (`done-gate.mjs`)
    - `SessionStart`: 1개 (`memory-sync.mjs`)
  - 실제 스크립트 파일: 총 5개 파일 + 1개 공통 모듈 (`lib/ledger.mjs`)

---

## 6. 배선되지 않은 산출물 (Unwired Artifacts in `bridge/`)

`C:/Users/허동호/AA/bridge/` 내부에 생성되어 있으나, 어떤 훅, 설정(`settings.json`), MCP 서버(`aa-mcp.mjs`), 또는 자동화 파이프라인에도 연결되지 않은 산출물 목록이다:

| 파일 경로 | 원래 의도 | 현재 배선 실태 (미작동 원인) |
|---|---|---|
| `bridge/charter/coder-charter.md` | 코더 에이전트의 작업 지침 및 격리/검증 헌장 선언 | `aa-mcp.mjs` 및 `adapters/*.mjs`의 프롬프트 생성 로직(`buildPrompt`)에 주입되지 않음. 코더 슬롯(codex, agy, claude)으로 전달되는 프롬프트는 단순 task 문자열과 워크스페이스 경로만 포함하므로 코더는 헌장을 인지하지 못함. |
| `bridge/hooks/` 전체 (`done-gate.mjs`, `frozen-guard.mjs`, `post-tool-ledger.mjs`, `lib/ledger.mjs`) | 하네스 가드레일 및 검증 훅 | 실제 구동되는 훅은 `C:/Users/허동호/.claude/settings.json`에 정의된 `C:/Users/허동호/.claude/hooks/` 경로의 파일들임. `AA/bridge/hooks/`는 저장소 내 보관용 복사본이며 어떤 런타임 설정에도 배선되어 있지 않음. |
| `bridge/skills/aa-fanout/SKILL.md` | 매니페스트 기반 대규모 작업 분할 및 디스패치 스킬 | `~/.claude/skills/`나 `~/.gemini/antigravity-cli/skills` 등 에이전트의 기본 스킬 디렉터리에 등록(심링크 또는 복사)되어 있지 않음. 사용자가 직접 경로를 열어보지 않는 한 스킬로 자동 인식되지 않음. |
| `bridge/tools/validate_manifests.py` | 매니페스트 JSON 스키마 및 불변식 검증 도구 | pre-commit 훅, CI, 또는 MCP 도구로 등록되어 있지 않으며 오직 CLI에서 수동 실행해야 함. |
| `bridge/README.md` | 브릿지 아키텍처 및 `aa-run` 사용법 설명 문서 | 정적 마크다운 문서로 런타임 배선 없음. |

*(참고: `bridge/fanout.schema.json`은 `.claude/hooks/frozen-guard.mjs:148`에 내장 보호 규칙으로 배선되어 있으며, `bridge/manifests/*.json` 7개 파일은 `.claude/hooks/frozen-guard.mjs:159`에서 런타임에 읽혀 frozen/readonly 규칙으로 등록됨)*
