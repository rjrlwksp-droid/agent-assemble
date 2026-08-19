# JWK 오케스트레이션 및 설정 인프라 4종 정밀 분석 보고서

> **조사 일자**: 2026-08-19  
> **조사 대상**: `manager-orchestrator`, `usage-gate`, `cc-sync-template`, `claude-config-editor`  
> **참조 진단서**: `docs/harness-value-synthesis.md`  
> **조사 관점**: 코드 실제 구현 검증 (Claim vs Reality), 강제 강도 및 구체적 파일:줄 근거, 메커니즘 추출, AA(PM=Claude + 3코더 슬롯) 구조와의 충돌, 자산 축적 및 쿼터 관리 판정

---

## 1. manager-orchestrator (8단계 오케스트레이션)

### 1.1 정체와 실행 진입점
- **정체**: 8-Phase(P1 계획 ~ P8 완료) 소프트웨어 개발 라이프사이클을 조율하는 Manager 에이전트와 Specialist 서브에이전트 군, 그리고 이를 보조하는 Hook 파이프라인의 아키텍처 설계 명세.
- **실행 진입점**: `README.md` (37KB).
  - *실제 레포 실태*: 저장소 내에는 `README.md`, `LICENSE`, `.github/CODEOWNERS` 외에 **어떠한 실행 스크립트, 훅 파일(`auto-validate.sh` 등), 에이전트 프롬프트(`agents/manager-orchestrator.md` 등)도 존재하지 않는 100% 페이퍼 아키텍처(문서/명세)** 다.

### 1.2 강제 강도: 선언적 부탁(Soft) / 페이퍼 명세
- **판정**: **프롬프트 부탁(Soft)** (코드베이스 상 강제 장치 부재).
- **상세 분석 및 근거**:
  - README 상에서는 Layer 3 Hooks(`auto-validate.sh`, `agent-perm-check.sh` 등)가 `exit 2`로 기계적 차단(Hard Reject)을 수행한다고 주장한다.
  - 그러나 실제 레포에는 훅 스크립트가 0개이며, 문서에 명시된 규칙의 본질은 Manager 프롬프트 지침이다.
  - **파일:줄 근거**:
    - `README.md:21`: `원칙: 코드를 직접 쓰지 않음 (조율만)` — 프롬프트 지침 수준의 선언.
    - `README.md:56`: `agent-perm-check.sh ─ Manager 코드 작성 차단` — 문서상 주장되나 실제 구현 파일 부재.
    - `README.md:314-322`: Severity별 처리 규칙(CRITICAL/HIGH 블로킹) — 워크플로우 가이드.
    - `README.md:527-537`: Manager 허용(`docs/*.md`, `CHANGELOG.md`) 및 금지(`Write(src/**)`, `Edit(src/**)`) 행동 표.

### 1.3 우리가 훔쳐올 메커니즘 (구현 방식)
1. **파일 시스템 기반 SSOT (Single Source of Truth) 컨텍스트 전달 (`README.md:174-183`)**:
   - *방식*: 서브에이전트가 반환하는 구두 보고 텍스트("DB 테이블 생성 완료")를 파싱해 다음 에이전트에 넘기지 않고, 디스크에 기록된 실제 파일(`cat supabase/migrations/*.sql`, `find src/ -type f | head -30`)을 Manager가 직접 읽어 정제된 컨텍스트로 다음 프롬프트에 주입하는 방식 (`README.md:163-182`, `513`).
2. **정형화된 FINDINGS 스키마 및 Severity 기반 차등 피드백 루프 (`README.md:314-334`, `611-634`)**:
   - *방식*: QA/보안 점검 에이전트의 출력을 `### FINDING-N` 블록(`category`, `severity`, `file`, `evidence`, `suggested_fix`)으로 엄격히 포맷팅하고, CRITICAL/HIGH는 블로킹+전문가 재매핑+최대 3회 재시도, MEDIUM은 1회 시도 후 진행, LOW는 리포트에만 기록하는 3단계 차등 처리 루프.
3. **전문가별 파일 경계(File Boundary) 화이트리스트/블랙리스트 격리 (`README.md:214-227`)**:
   - *방식*: 병렬 작업 시 `frontend-specialist: src/components/**`, `backend-specialist: src/api/**` 처럼 수정 가능/금지 경로를 디렉토리 단위로 엄격히 분할해 프롬프트 제약 및 검증 경계로 삼는 구조.

### 1.4 우리 구조와의 충돌 (PM=Claude + AA 3코더 슬롯)
- **충돌 지점**:
  - `manager-orchestrator`는 Claude Code 네이티브 `Task` 도구(`task(subagent_type, ...)`) 및 `Promise.all()`을 통한 단일 프로세스 내 서브에이전트 호출을 전제한다 (`README.md:27`, `100`, `198`, `518`).
  - 반면 우리 하네스는 PM(Claude)이 메인 세션에서 `aa dispatch` CLI를 호출하여 외부 독립 프로세스(Gemini CLI, Codex, Claude)를 worktree 격리 환경에 띄우고, git 커밋/머지를 통해 결과를 취합하는 멀티 런타임 슬롯 구조다.
  - Claude Code 내부의 Task 도구 호출 방식, 공유 메모리 전제, 인프로세스 훅 체인은 AA의 비동기 CLI 디스패치 및 브랜치 머지 파이프라인에 그대로 적용할 수 없다.

---

## 2. usage-gate (실시간 사용량 기반 모델 강등 플러그인)

### 2.1 정체와 실행 진입점
- **정체**: Anthropic OAuth Usage API를 주기적으로 조회하여 5시간/7일 사용량이 임계치(기본 90%)에 도달하면 Claude Code 서브에이전트(`Task`) 생성 시 `opus` 모델을 `sonnet` 또는 `haiku`로 자동 강등/치환하는 Claude Code 플러그인.
- **실행 진입점**:
  - `.claude-plugin/plugin.json`: 플러그인 메타데이터.
  - `hooks/usage-tracker.js`: `UserPromptSubmit` 이벤트에서 실행되어 사용량 조회 및 캐싱 담당.
  - `hooks/model-gate.js`: `PreToolUse` (matcher: `Task`) 이벤트에서 실행되어 모델 파라미터 변조 담당.
  - `statusline/index.js`: 실시간 게이트 상태 표시줄.
  - `commands/setup.md`: 대화형 설정 커맨드 (`/usage-gate:setup`).

### 2.2 강제 강도: 기계의 강제 변조 (Silent Mutating Override / Hard Mutate)
- **판정**: **기계가 강제 변조 (Hard Mutate)** (오류 거부가 아닌 인자 덮어쓰기).
- **상세 분석 및 근거**:
  - 도구 실행을 차단하고 에러(exit 2)를 내어 모델에게 재시도를 요구하는 것이 아니라, `PreToolUse` 훅의 `updatedInput` 응답 필드를 통해 실행 매개변수를 직접 수정하고 `exit 0`으로 통과시킨다. 기계가 사람/모델의 의도를 강제로 오버라이드한다.
  - **파일:줄 근거**:
    - `hooks/model-gate.js:9`: `// Exit code is always 0 (allow) - model is switched silently.`
    - `hooks/model-gate.js:54`: `if (u5h < LIMIT_5H && u7d < LIMIT_7D) process.exit(0);`
    - `hooks/model-gate.js:82-96`:
      ```javascript
      const updatedInput = Object.assign({}, toolInput, { model: fallbackModel });
      const output = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: `[Usage Gate] ${reason} → auto-switched to ${fallbackModel}`,
          updatedInput,
        },
      };
      process.stdout.write(JSON.stringify(output));
      process.exit(0);
      ```
    - `hooks/usage-tracker.js:95-138`: Anthropic OAuth API 호출 및 `/tmp/claude-usage-gate/claude-usage-gate-cache.json` 기록.

### 2.3 우리가 훔쳐올 메커니즘 (구현 방식)
1. **PreToolUse `updatedInput`을 활용한 투명 인자 변조 (Transparent Argument Mutation, `hooks/model-gate.js:82-96`)**:
   - *방식*: 훅에서 잘못된 호출을 에러(`exit 2`)로 거부하면 모델이 에러 메시지를 읽고 다시 인자를 바꿔 호출하는 추가 왕복(토큰/지연)이 발생한다. 대신 `updatedInput`으로 입력을 즉시 교체하여 단일 호출로 무마시키는 기법.
2. **이벤트 분리형 비동기 메트릭 사전 캐싱 (Pre-fetch & Sync Read Pattern, `hooks/usage-tracker.js:84-138`, `hooks/model-gate.js:41-48`)**:
   - *방식*: 무거운 네트워크 API 호출(`https://api.anthropic.com/api/oauth/usage`)은 사용자 턴 시작점(`UserPromptSubmit`)에서만 TTL(60초) 기반으로 비동기 실행해 임시 파일에 캐싱하고, 도구 실행 직전(`PreToolUse`)에는 로컬 파일 동기 읽기(`JSON.parse`)만 수행하여 도구 호출 레이턴시를 1ms 미만으로 유지.
3. **OS 보안 저장소 크로스 플랫폼 토큰 자동 획득 (`hooks/usage-tracker.js:28-81`)**:
   - *방식*: 환경변수 외에도 macOS Keychain(`security find-generic-password`), Windows Credential Manager(`cmdkey` / PowerShell UTF8 Base64 파싱), Linux `~/.claude/credentials.json`을 순차 탐색하여 무설정(Zero-config)으로 인증 토큰을 추출하는 구현.

### 2.4 우리 구조와의 충돌 (PM=Claude + AA 3코더 슬롯)
- **충돌 지점**:
  - `usage-gate`의 트리거 대상은 Claude Code 내부의 `Task` 도구 호출(`hooks.json:5`: `matcher: "Task"`)이다.
  - 하지만 AA 구조에서 PM은 네이티브 Task 도구가 아닌 Bash 명령(`aa dispatch coder-gem ...`, `aa dispatch coder-cx ...`)으로 외부 에이전트를 기동한다.
  - 따라서 Claude Code 플러그인 형태의 `matcher: "Task"`는 우리 하네스에서 전혀 발동되지 않는다.

### 2.5 usage-gate 특별 질문: AA model/effort 오버라이드 대비 추가 가치인가, 중복인가?
- **판정: '동적 쿼터 감지 엔진'으로서 유효한 추가 가치가 있으며, 단순 중복이 아니다.**
- **상세 근거**:
  - **AA의 기존 상태**: 사용자가 CLI 인자(`--model`, `--effort`)나 정적 설정 파일로 고정된 오버라이드를 부여하는 '정적/수동' 제어다. 쿼터가 95% 소진되어도 설정이 opus로 되어 있으면 소진될 때까지 계속 opus를 때린다.
  - **usage-gate가 주는 것**: Anthropic OAuth Usage API(`usage-tracker.js:95-106`)를 통해 5시간 사용량(`u5h`) 및 7일 사용량(`u7d`)을 실시간으로 읽어와 임계치 초과 시 자동으로 fallback 모델(`sonnet`, `haiku`)로 강등하는 '동적 런타임 안전망'이다.
  - **이식 방안**: Claude Code 플러그인 훅이 아니라, `aa dispatch` CLI 진입점(또는 pre-dispatch 스크립트) 내부에서 `usage-tracker.js`의 `getToken()` 및 `fetchUsage()` 로직을 차용해 쿼터를 검사하고 디스패치 모델 인자를 동적으로 변경하는 방식으로 통합해야 한다.

---

## 3. cc-sync-template (~/.claude 설정 Git 동기화)

### 3.1 정체와 실행 진입점
- **정체**: 로컬 머신의 Claude Code 설정 폴더(`~/.claude/` 내 `agents`, `skills`, `hooks`, `rules`, `settings.json` 등)를 Git 저장소로 백업하고 다른 기기에 복원하는 셸 스크립트 템플릿.
- **실행 진입점**:
  - `sync.sh`: 로컬 `~/.claude/` → Git 저장소로 복사 및 커밋/푸시.
  - `apply.sh`: Git 저장소 → 로컬 `~/.claude/`로 복사 및 `chmod +x` 적용.
  - `import-sync.sh`: `memory-bank` 플러그인의 SQLite sync 데이터를 로컬로 반입.
  - `examples/commands/cc-sync.md`, `cc-apply.md`: 슬래시 커맨드 정의.

### 3.2 강제 강도: 기록/동기화 (Observe / File Sync Tool)
- **판정**: **기록만(Observe)** (정책 강제나 에러 거부 장치 전혀 없음).
- **상세 분석 및 근거**:
  - 파일 시스템 복사(`cp -r`)와 Git 명령어(`git add`, `git commit`, `git push`)를 실행하는 유틸리티 스크립트다.
  - 어떤 런타임 제약이나 모델 동작 거부 로직도 포함하지 않는다.
  - **파일:줄 근거**:
    - `sync.sh:9-16`: `sync_dir()` 함수 — 디렉토리 복사 및 하위 `.git` 제거.
    - `sync.sh:24-29`: `agents`, `hooks`, `skills`, `rules` 등 고정 디렉토리 순회 복사.
    - `apply.sh:57-58`: `chmod +x "$TARGET_DIR/hooks"/*.sh "$TARGET_DIR/scripts"/*.sh` — 권한 일괄 부여.
    - `.gitignore:16-17`: `memory/` 및 `memory-bank-sync/` 명시적 제외.

### 3.3 우리가 훔쳐올 메커니즘 (구현 방식)
1. **설정 저장소 배포 시 실행 권한 일괄 복원 (`apply.sh:57-58`)**:
   - *방식*: Git 체크아웃이나 파일 복사 시 훅/스크립트의 실행 권한(`chmod +x`)이 유실되는 문제를 방지하기 위해 apply 완료 단계에서 `hooks/*.sh`, `scripts/*.sh` 권한을 강제 재설정하는 처리.
2. **동기화 제외 블랙리스트 패턴 (`.gitignore:10-29`)**:
   - *방식*: `settings.local.json`, `claude_desktop_config.json`, `plugins/cache/`, `*.tmp` 등 기기 종속적 파일 및 보안 토큰이 포함될 수 있는 파일을 명시적으로 차단하는 템플릿.

### 3.4 우리 구조와의 충돌 (PM=Claude + AA 3코더 슬롯)
- **충돌 지점**:
  - `cc-sync-template`은 단일 사용자 머신의 `~/.claude` 환경을 1:1로 Git 레포에 미러링하는 단순 파일 복사 구조다 (`sync.sh:7-8`).
  - AA 환경은 프로젝트별 워크트리, 멀티 벤더 툴체인(Gemini, Codex 등), 벤더 브리지 파일(`.agents/`, `CLAUDE.md`, `oma-config.yaml`)이 복합적으로 얽혀 있어 단순 `~/.claude` 복사만으로는 하네스 상태가 재현되지 않는다.

### 3.5 cc-sync-template 특별 질문: '세션 넘어 축적되는 자산 부재' 문제를 푸는가? 설정 동기화와 사고 기록 축적은 다른 문제인가?
- **판정: 이 리포는 '축적되는 자산 부재' 문제를 전혀 풀지 못한다. 설정 동기화와 사고 기록 축적은 완전히 다른 차원의 문제다.**
- **상세 근거**:
  - **실제 코드 검증**:
    - `cc-sync-template`의 `.gitignore:16-17`에는 `memory/`와 `memory-bank-sync/`가 **명시적으로 gitignore에 등록되어 제외**되어 있다. 즉, 세션 중 발생한 기억이나 기록은 Git 동기화 대상에서 원천 배제된다.
    - `sync.sh`는 정적인 텍스트 파일(설정, 룰, 스킬)을 단순히 기계적으로 복사(`cp -r`)할 뿐이다.
  - **진단서(`harness-value-synthesis.md` §1~§5)와의 비교**:
    - 진단서가 지적한 하네스의 근본 결함은 "오늘 실증된 사고(G1 매니페스트 위반, G2 worktree 이탈, G3 빈 머지, G4 커버리지 오탐)가 세션 종료와 함께 증발하고 다음 세션의 PM이 0에서 다시 시작하는 것"이다.
    - 즉, 필요한 것은 **런타임에 사고 인과관계를 포착해 세션을 넘어 영속 저장하는 사고 원장(`~/.claude/incidents.jsonl`, V1)** 이다.
    - **설정 동기화**는 '이미 완성된 정적 규칙 파일(배포 아티팩트)'을 기기간에 나르는 **운반선**일 뿐이고, **사고 기록 축적**은 '런타임 실패 경험을 원장에 기록해 새 규칙의 근거를 만드는' **자산 형성 엔진**이다. 운반선은 엔진을 대체할 수 없다.

---

## 4. claude-config-editor (훅 파이프라인 GUI 편집기)

### 4.1 정체와 실행 진입점
- **정체**: Claude Code의 설정 파일(`~/.claude/settings.json`, `hooks/`, `agents/`, `skills/`, `rules/`)을 웹 브라우저에서 시각적으로 조회하고 드래그 앤 드롭으로 훅 파이프라인을 편집/저장하는 React + Node.js 웹 GUI 도구.
- **실행 진입점**:
  - 백엔드 서버: `src/api/fs-server.ts` (Node.js Native HTTP 서버, 포트 3850).
  - 프론트엔드: `src/main.tsx` / `src/App.tsx` (React 19 + Vite + Tailwind CSS).
  - 플러그인 커맨드: `commands/config-editor.md` (`/config-editor`).

### 4.2 강제 강도: 기록/편집 (Observe / Configuration Editor)
- **판정**: **기록만(Observe)** (정적 설정 편집 및 파일 저장 도구).
- **상세 분석 및 근거**:
  - 이 도구는 사용자가 GUI에서 `settings.json`이나 `hooks/*.sh` 내용을 편집하면 파일 시스템에 쓰기(`fs.writeFileSync`)를 수행하는 편집기다.
  - 런타임에 모델의 호출을 가로채거나 강제(Hard)로 정책을 집행하는 엔진이 아니다.
  - **파일:줄 근거**:
    - `src/api/fs-server.ts:153-156`: `fs.writeFileSync(fullPath, content, 'utf-8')` (PUT /api/file)
    - `src/api/fs-server.ts:186-188`: `fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf-8')` (PUT /api/settings)
    - `src/api/fs-server.ts:202-206`: `git diff HEAD -- <path>` 호출 (GET /api/diff)
    - `src/lib/hook-parser.ts:36-84`: `parseHooksToCards`, `cardsToHooksConfig`를 통한 설정 JSON ↔ UI 카드 양방향 파싱.

### 4.3 우리가 훔쳐올 메커니즘 (구현 방식)
1. **User(`~/.claude`)와 Project(`{path}/.claude`) 스코프 계층 분리 및 상속 오버레이 (`src/pages/HooksPage.tsx:48-68`, `src/api/fs-server.ts:10-15`)**:
   - *방식*: `getBaseDir(scope, projectPath)`로 전역 설정과 프로젝트별 설정을 분리 조회하고, 프로젝트 스코프 편집 화면에서 전역 훅 카드를 비활성 오버레이로 함께 렌더링하여 전역-로컬 상속 관계를 한눈에 파악하게 하는 구조.
2. **Git Diff를 이용한 설정 변경 전 인플라이트 사전 검증 (`src/api/fs-server.ts:192-211`, `src/components/DiffPreview.tsx`)**:
   - *방식*: 설정이나 훅 스크립트를 파일에 쓰기 전/후 `execFileSync('git', ['diff', 'HEAD', '--', fullPath])`를 호출하여 원본 대비 변경 내용을 즉시 diff 뷰로 보여주는 안전 검증 메커니즘.
3. **8개 훅 라이프사이클 이벤트의 선언적 카드 매핑 및 직렬화 (`src/lib/hook-parser.ts:3-84`)**:
   - *방식*: Claude Code의 8개 훅 이벤트(`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SubagentStop`, `TaskCompleted`, `Notification`, `PreCompact`)를 정규화된 `HookCard` 배열로 역직렬화하고, 편집 결과를 다시 유효한 `settings.json` 스키마로 복원하는 양방향 변환 로직.

### 4.4 우리 구조와의 충돌 (PM=Claude + AA 3코더 슬롯)
- **충돌 지점**:
  - Claude Code 네이티브 `settings.json` 스키마 및 `~/.claude/` 단일 디렉토리 트리에 강하게 결합되어 있다.
  - 프로젝트 목록 조회(`src/api/fs-server.ts:311-347`)가 `memory-bank` 플러그인의 SQLite DB(`~/.config/superpowers/conversation-index/db.sqlite`)에 하드코딩 의존하고 있어 해당 플러그인이 없으면 프로젝트 탐색이 무용지물이 된다.
  - AA의 다중 코더 슬롯(Gemini/Codex/Claude), worktree 디렉토리 동적 생성 구조, `.agents/` 디렉토리 체계와는 파일 경로 및 설정 포맷이 일치하지 않는다.

---

## 5. 4종 종합 비교 및 하네스 재설계 시사점

| 리포 | 정체 | 실제 구현 상태 (Claim vs Reality) | 강제 강도 | 우리 하네스에 가져올 핵심 메커니즘 | 우리 구조(AA 3슬롯)와의 주요 충돌 |
|---|---|---|:---:|---|---|
| **manager-orchestrator** | 8단계 오케스트레이션 명세 | **코드 0개 페이퍼 아키텍처** (README만 존재, 스크립트 없음) | Soft (선언) | ① 디스크 SSOT 컨텍스트 전달<br>② FINDINGS 정형 파싱 & Severity 루프<br>③ 파일 경계 격리 | Claude 네이티브 `Task` 단일 프로세스 전제 vs AA 비동기 CLI worktree 구조 |
| **usage-gate** | 쿼터 기반 모델 자동 강등기 | **코드 100% 동작** (OAuth API 호출 및 변조 훅 완성) | Hard Mutate (기계 강제변조) | ① PreToolUse `updatedInput` 변조<br>② UserPromptSubmit TTL 비동기 캐싱<br>③ OS 보안저장소 무설정 토큰 추출 | `matcher: "Task"` 전제 vs AA는 Bash CLI(`aa dispatch`) 실행 |
| **cc-sync-template** | ~/.claude Git 동기화 셸 | **기본 셸 스크립트** (단, memory 데이터는 gitignore 제외) | Observe (기록/동기화) | ① `chmod +x` 일괄 복원<br>② 민감정보 gitignore 패턴 | 단순 `~/.claude` 복사로는 멀티 코더 worktree 및 `.agents/` 복합 구조 미지원 |
| **claude-config-editor** | 훅/설정 관리 웹 GUI | **풀스택 GUI 완성** (React 19 + Node HTTP server) | Observe (기록/편집) | ① User/Project 스코프 상속 뷰<br>② `git diff` 인플라이트 검증<br>③ 8개 훅 양방향 카드 직렬화 | `memory-bank` SQLite 강결합, Claude 단일 설정 스키마 종속 |

---

## 6. 결론: 하네스 v2 설계를 위한 최종 제언

1. **`manager-orchestrator`의 교훈**:
   - 화려한 8-Phase 다이어그램과 훅 명세가 있어도 실제 구현된 스크립트가 없으면 전부 Soft한 선언(말뿐인 규칙)에 불과하다. 이는 우리 진단서(`harness-value-synthesis.md` §1)의 "선언 29개 vs 강제 11개" 실태와 정확히 궤를 같이한다.
   - 하지만 그들이 정리한 **"파일 시스템 SSOT"**와 **"FINDINGS Severity 루프"**는 AA PM의 프롬프트 프로토콜과 QA 게이트에 바로 수용할 가치가 높다.
2. **`usage-gate`의 교훈**:
   - 단순히 에러를 내서 재시도시키는 것(exit 2)보다 `updatedInput`이나 디스패치 파라미터 사전 변조를 통해 **"옳은 길을 가장 쉬운 길로 만드는 것"**(`harness-value-synthesis.md` §4)이 토큰과 시간 비용을 아끼는 최선의 하네스 설계다.
   - `usage-gate`의 토큰 추출 및 쿼터 API 조회 로직은 `aa dispatch` CLI에 직접 이식할 핵심 부품이다.
3. **`cc-sync-template`의 교훈**:
   - 설정 파일 복사와 사고 기록 축적을 혼동해서는 안 된다. 아무리 설정을 Git으로 동기화해도 런타임 사고(`incidents.jsonl`)를 누적하지 않으면 하네스는 성장하지 않는다.
4. **`claude-config-editor`의 교훈**:
   - 설정 변경 시 `git diff`를 통한 사전 검증과 User/Project 스코프 분리는 향후 하네스 관리 도구 구축 시 매우 유용한 UI/UX 패턴이다.
