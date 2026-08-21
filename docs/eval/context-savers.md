# 컨텍스트 토큰 절감 기법 조사 보고서 (claude-mem & context-mode)

## 배경 및 문제 의식
Claude 코드 세션이 매 세션 무거운 하네스(CLAUDE.md 9KB, 스킬 정의, 9개 상주 훅 출력, MCP 툴 스키마, 메모리 파일)를 로드하면서 대량의 토큰(쌀러)을 소비하는 문제가 존재합니다. Agent Assemble(AA)은 핵심 구현을 외부 에이전트(codex/gemini)로 위임하여 이를 줄이고자 하며, 본 보고서는 `thedotmack/claude-mem` 및 `mksglu/context-mode` 두 오픈소스의 토큰 절감 기법을 조사하여 AA에의 적용 가능성과 위험을 평가합니다.

---

### 1부. 기법 목록

#### 1. 프로그래시브 디스클로저 3단계 워크플로우 (Progressive Disclosure Workflow)
- **무엇을 언제 줄이는가**: 세션 중간 (관찰/기억 검색 시점). 관찰 기록 검색 시 전체 본문을 한 번에 컨텍스트에 덤프하지 않고 compact index ID만 우선 반환(~50-100 토큰/개)한 뒤, 필요 항목만 선택적 배치 조회(`get_observations`, ~500-1,000 토큰/개)하여 토큰 낭비를 줄임.
- **어떤 파일이 구현하는가**: 
  - `claude-mem/src/services/worker/search/SearchOrchestrator.ts`
  - `claude-mem/src/services/worker/search/ResultFormatter.ts`
  - `claude-mem/src/cli/claude-md-commands.ts`
- **수치적 주장 근거**: 
  - **README 주장**: README.md L252에 "상세 조회 전 필터링을 통해 약 10배(~10x) 토큰 절감" 표기.
  - **코드 기반 추정**: `claude-mem/src/cli/claude-md-commands.ts` L54의 `estimateTokens()` 함수에서 관찰 항목당 발견 토큰 수치를 추정 및 렌더링.

#### 2. 세션 시작 시 관찰 요약 레이어 주입 (Session Summary Layer Injection)
- **무엇을 언제 줄이는가**: 세션 시작 시점 (SessionStart). 이전 세션 전체 날것(raw) 트랜스크립트/대화 히스토리를 덤프하는 대신, 백그라운드 LLM 워커가 추출한 핵심 관찰 요약(Summary Card / Observation)만 렌더링하여 주입.
- **어떤 파일이 구현하는가**: 
  - `claude-mem/src/utils/context-injection.ts`
  - `claude-mem/src/services/transcripts/processor.ts`
  - `claude-mem/src/services/worker/agents/ResponseProcessor.ts`
- **수치적 주장 근거**: 
  - **README 주장**: README.md L126, L175에 "세션 간 지속적 맥락 유지 및 컨텍스트 자동 압축" 표기.
  - **측정/설정 코드**: `claude-mem/src/npx-cli/cmem-pro-costs.ts` L41에 observation 수집/처리당 평균 `TOKENS_PER_OBSERVATION = 56,000` 토큰 수치를 벤치마크 측정치로 명시.

#### 3. 민감/노이즈 태그 스트리핑 및 프롬프트 정화 (Private Tag Stripping & Noise Filtering)
- **무엇을 언제 줄이는가**: 세션 중간 (관찰 수집 및 백그라운드 요약 시점). 사용자 프롬프트/출력 중 `<private>` 태그, 중복 노이즈, 무의미한 불용어를 정규식으로 사전 정화하여 DB 및 주입 컨텍스트 토큰 소비 방지.
- **어떤 파일이 구현하는가**: 
  - `claude-mem/src/utils/tag-stripping.ts`
  - `claude-mem/src/services/worker/validation/PrivacyCheckValidator.ts`
- **수치적 주장 근거**: 
  - **README 주장**: README.md L180에 "Privacy Control - `<private>` 태그를 사용한 저장/주입 제외" 명시. 정량적 수치보다는 기능적 제외 주장.

#### 4. 임계값 초과 출력의 FTS5 외부 색인 및 포인터 전환 (Large Output Externalization to FTS5 Pointer)
- **무엇을 언제 줄이는가**: 세션 중간 (PostToolUse / 툴 실행 후). 툴 출력(로그, 쉘 실행, 파일 읽기 등)이 100KB(약 25k 토큰) 임계값을 초과할 때, 이를 컨텍스트 윈도우에 직접 덤프하지 않고 SQLite FTS5 DB에 자동 색인 후 간략한 쿼리 포인터 메시지만 남김.
- **어떤 파일이 구현하는가**: 
  - `context-mode/src/search/auto-memory.ts`
  - `context-mode/src/truncate.ts`
  - `context-mode/src/search/unified.ts`
  - `context-mode/src/session/db.ts`
- **수치적 주장 근거**: 
  - **측정 코드 및 BENCHMARK.md 데이터**: `context-mode/BENCHMARK.md` (Part 3)에 376KB raw 데이터 처리 시 16.5KB 컨텍스트 소비(**96% 절감**) 실측 수치 기록. `context-mode/tests/session/multi-adapter-stats.test.ts` 및 `context-mode/tests/live-benchmark.ts` 테스트 코드로 검증.

#### 5. 정형 데이터 샌드박스 축약 렌더링 (`ctx_execute_file` Data Summarization)
- **무엇을 언제 줄이는가**: 세션 중간 (로그/테스트/CSV/빌드출력 조회 시점). 대용량 테스트 로그, tsc 에러, git log, nginx 접근 로그 등을 LLM에 전달하기 전 샌드박스에서 파싱·요약하여 핵심 통계/에러 요약만 전달.
- **어떤 파일이 구현하는가**: 
  - `context-mode/src/executor.ts`
  - `context-mode/src/adapters/claude-code/hooks.ts`
  - `context-mode/src/adapters/claude-code/index.ts`
- **수치적 주장 근거**: 
  - **측정 코드 및 BENCHMARK.md 데이터**: `context-mode/BENCHMARK.md` (Part 1 Table)에 14개 실제 시나리오 벤치마크(315KB raw -> 5.5KB context, **98% 절감**) 명시. `context-mode/tests/session/format-report-real-bytes.test.ts` 테스트 코드로 수치 파싱 및 절감 검증.

#### 6. PreCompact / PreCompress 스냅샷 저장 및 재개 복원 (Resume Snapshot Persistence)
- **무엇을 언제 줄이는가**: 세션 압축 시점 (PreCompact / PreCompress) 및 세션 시작/재개 시점 (SessionStart). 컨텍스트 압축 직전 색인 문서/포인터 상태 스냅샷을 DB에 저장하고, `--continue` 세션 재개 시 복원하여 중복 쿼리/검색 토큰 소모 예방.
- **어떤 파일이 구현하는가**: 
  - `context-mode/src/session/snapshot.ts`
  - `context-mode/src/lifecycle.ts`
- **수치적 주장 근거**: 
  - **README 주장**: README.md L1223에 "--continue sessions preserve indexed docs across restarts. No re-fetching, no wasted context tokens." 명시. `context-mode/tests/session/resume-leg-boundary.test.ts` 테스트 코드 존재.

#### 7. 프로그래매틱 훅 인터셉션으로 컨텍스트 폭증 강제 차단 (Programmatic Hook Interception)
- **무엇을 언제 줄이는가**: 세션 시작 및 툴 호출 시점. `tool_call` 단계에서 `curl`, `wget`, Playwright snapshot 등 수십 KB 단위의 출력을 유발하는 툴을 훅 수준에서 샌드박스 툴로 차단/대체하여 컨텍스트 윈도우 폭증 차단.
- **어떤 파일이 구현하는가**: 
  - `context-mode/src/adapters/claude-code/hooks.ts`
  - `context-mode/src/adapters/pi/extension.ts`
  - `context-mode/src/adapters/base.ts`
  - `context-mode/src/util/hook-config.ts`
- **수치적 주장 근거**: 
  - **README 주장**: README.md L1410-L1426에 프로그래매틱 훅 적용 시 약 98% 절감 vs 지침 파일(AGENTS.md/GEMINI.md) 적용 시 약 60% 절감 수치 비교표 수록.

---

### 2부. 적용 가능성

| 기법 | AA 판정 | 이유 (한 줄) |
|---|---|---|
| 1. 프로그래시브 디스클로저 (claude-mem) | **변형적용** | AA 메모리/이력 조회 시 전량 로드 대신 요약 ID/목록만 1차 반환하고 필요 시 세부 획득하도록 MCP 인터페이스 분리 가능. |
| 2. 세션 시작 관찰 요약 주입 (claude-mem) | **즉시적용** | 9KB CLAUDE.md와 매 세션 로드 메모리를 SessionStart 훅에서 1~2KB 수준 백그라운드 요약 텍스트로 즉시 축소 주입 가능. |
| 3. 민감/노이즈 태그 스트리핑 (claude-mem) | **즉시적용** | AA 9개 상주 훅 출력의 불필요 ANSI 색상 코드, 중복 헤더, 시스템 디버그 로그를 정규식 스트리핑하여 페이로드 축소. |
| 4. FTS5 외부 색인 및 포인터 전환 (context-mode) | **변형적용** | AA 훅 출력 및 외부 에이전트(codex/gemini) 대용량 응답(10KB+)을 컨텍스트에 덤프하지 않고 파일/DB 색인 후 포인터만 반환 가능. |
| 5. 정형 데이터 샌드박스 축약 (context-mode) | **변형적용** | AA의 9개 훅 중 빌드/검증 훅 출력을 날것 덤프 대신 샌드박스 파서로 요약 통계(패스/실패 수치)만 전달하도록 개편. |
| 6. PreCompact 스냅샷 재개 복원 (context-mode) | **불필요** | AA는 외부 에이전트로 단발성 위임 세션을 유지하므로 세션 내 대규모 컴팩션 재개 상태 저장이 불필요. |
| 7. 프로그래매틱 훅 인터셉션 (context-mode) | **즉시적용** | AA bridge/hooks/ 9개 훅의 SessionStart·UserPromptSubmit 페이로드를 프로그래매틱 필터로 트림/차단하여 쌀러 소진 예방. |

---

### 3부. 위험

1. **프로그래시브 디스클로저 3단계 워크플로우**:
   - **잃는 것**: 세부 코드 문맥 및 즉각적 접근성. 1차 색인 정보만으로 LLM이 오판하거나 추가 조회를 위한 라운드트립 턴(Turn) 소모로 오파율/검색 실패 위험 증가.
2. **세션 시작 시 관찰 요약 레이어 주입**:
   - **잃는 것**: 미세한 엣지 케이스 및 이전 세션의 상세 결정 배경. 요약 LLM 모델의 정보 탈락으로 인해 핵심 제약사항 환각(Hallucination) 위험.
3. **민감/노이즈 태그 스트리핑 및 프롬프트 정화**:
   - **잃는 것**: 정규식 정화 과정에서 실수로 포함된 특수 포맷 지침 유실. 정규식 오작동에 따른 지침 오탐 삭감(False Positive) 위험.
4. **임계값 초과 출력의 FTS5 외부 색인 및 포인터 전환**:
   - **잃는 것**: 툴 출력 전체에 대한 LLM의 즉각적 추론 맥락. 키워드 검색 쿼리 실패 시 DB에 보관된 실제 에러/코드 탐색 누락 위험.
5. **정형 데이터 샌드박스 축약 렌더링**:
   - **잃는 것**: Raw 스택트레이스, 타임스탬프 상세 및 개별 성공 로그. 파서 미지원 미희귀 에러 발생 시 원인 분석 단서 완전 유실 위험.
6. **PreCompact / PreCompress 스냅샷 저장 및 재개 복원**:
   - **잃는 것**: 스냅샷 저장 시점과 재개 시점 사이의 최신 소스코드/디스크 변경사항 동기화. 디스크 상태 불일치로 인한 오작동 위험.
7. **프로그래매틱 훅 인터셉션으로 컨텍스트 폭증 강제 차단**:
   - **잃는 것**: 대용량 페치/출력 내부의 정밀 데이터. 훅이 출력을 과도하게 차단할 경우 코딩/외부 에이전트가 필요한 원본 컨텍스트에 접근하지 못하고 헛돌 위험.

---

### 인용 경로 전수

```citations
claude-mem/src/services/worker/search/SearchOrchestrator.ts
claude-mem/src/services/worker/search/ResultFormatter.ts
claude-mem/src/services/worker/http/routes/SearchRoutes.ts
claude-mem/src/cli/claude-md-commands.ts
claude-mem/src/utils/context-injection.ts
claude-mem/src/utils/claude-md-utils.ts
claude-mem/src/services/transcripts/processor.ts
claude-mem/src/services/worker/agents/ResponseProcessor.ts
claude-mem/src/utils/tag-stripping.ts
claude-mem/src/services/worker/validation/PrivacyCheckValidator.ts
claude-mem/src/npx-cli/cmem-pro-costs.ts
context-mode/src/search/auto-memory.ts
context-mode/src/truncate.ts
context-mode/src/search/unified.ts
context-mode/src/session/db.ts
context-mode/src/executor.ts
context-mode/src/adapters/claude-code/hooks.ts
context-mode/src/adapters/claude-code/index.ts
context-mode/src/session/snapshot.ts
context-mode/src/lifecycle.ts
context-mode/src/adapters/pi/extension.ts
context-mode/src/adapters/base.ts
context-mode/src/util/hook-config.ts
context-mode/BENCHMARK.md
```
