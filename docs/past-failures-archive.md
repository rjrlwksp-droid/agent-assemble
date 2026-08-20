# 과거 세션 대화록 실패 고고학 (Past Failures Archive Archaeology)

> 과거 세션 대화록 아카이브(`~/.config/superpowers/conversation-archive/C--Users------claude/*.jsonl` 32개 세션)에서 발생한 실제 실패·장애 사건을 전수 신호 검색(Grep/Context Analysis)하여 공통 원인별로 분류한 유형 도출 보고서.

---

## 1. 실패 유형 종합 분류표 (Failure Taxonomy)

| 유형 ID | 유형명 | 발생 횟수 | 원인 주체 | 조용한 실패 | 분류 | 대표 근거 (파일명 + 위치 및 사건 요약) |
|---|---|:---:|:---:|:---:|:---:|---|
| **G1** | 코더의 금지된 파일(frozen/readonly) 수정 | 2회 | 코더 | 예 | 기존 G1 | `f7a82120-0e41-4396-bfb9-fea96fe3f983.jsonl:~450`<br>코더가 `bridge/fanout.schema.json`을 재작성하여 7개 매니페스트 스키마 위반 초래 |
| **G2** | 코더의 격리 worktree 이탈 및 메인 레포 직접 쓰기 | 2회 | 코더 | 예 | 기존 G2 | `f7a82120-0e41-4396-bfb9-fea96fe3f983.jsonl:~450`<br>코더가 할당된 worktree 밖 메인 레포에 직접 파일을 써서 diff 없이 main 브랜치 오염 |
| **G3** | 코더 미커밋으로 인한 빈 머지 (0-commit merge) | 4회 | 코더/PM | 예 | 기존 G3 | `0e817d49-1f80-4f4d-a49c-c7492ea5e4be.jsonl:170`<br>코더 작업 산출물이 `git add -N`/커밋되지 않은 채 머지되어 빈 diff로 성공 오인 |
| **G4** | 검증 게이트 위양성 (무관한 명령으로 통과 판정) | 3회 | 하네스 | 예 | 기존 G4 | `7d9f78c6-b7a2-4711-87f9-16d680abcb76.jsonl:556`<br>`node -e ""` 한 줄이나 무관한 커맨드가 실행되었음에도 done-gate가 전체 파일 검증으로 오판 |
| **G5** | 검증 게이트 위음성 (올바른 검증을 미인식해 차단) | 3회 | 하네스 | 아니오 | 기존 G5 | `7d9f78c6-b7a2-4711-87f9-16d680abcb76.jsonl:556`<br>인제스트 코드 수정 후 유효한 테스트를 실행했으나 인자 매칭 실패로 불필요하게 Stop 차단 |
| **G6** | 채점기/평가기의 정상 산출물 오탐 | 2회 | 하네스/테스트 | 아니오 | 기존 G6 | `f7a82120-0e41-4396-bfb9-fea96fe3f983.jsonl:439-446`<br>luna 사이클 채점기에서 정상적인 자기루프(self-loop) 엣지 케이스 54건을 실패로 오판 |
| **G7** | 훅/스크립트 무음 미동작 (설정 누락/무효화) | 3회 | PM/환경 | 예 | 기존 G7 | `c1b2df17-f223-4f66-a111-193c43a5c6cc.jsonl:830-845`<br>`~/.claude/CLAUDE.md` 및 `settings.json` 훅 설정 누락으로 정책 레이어가 아무런 에러 없이 미작동 |
| **G8** | 가드의 무관한 안전 경로 오탐 차단 | 2회 | 하네스 | 아니오 | 기존 G8 | `0e6f8017-5916-41fc-adc7-15ec0d5a8941.jsonl:246`<br>안전한 임시 파일 정리 명령이 `Remove-Item on system path '~'` 패턴에 걸려 오탐 차단 |
| **N1** | PM 단독 구현 이탈 및 QA/위임 계약 우회 | 4회 | PM(Claude) | 예 | **신규** | `c1b2df17-f223-4f66-a111-193c43a5c6cc.jsonl:822-845`<br>STURA 파이프라인 세션에서 PM이 코더 위임 마찰 후 직접 구현으로 퇴행, QA 리뷰 0회로 종결 |
| **N2** | 도메인 데이터/포맷 호환성 누락으로 산출물 유실 | 3회 | 코더/PM | 예 | **신규** | `7d9f78c6-b7a2-4711-87f9-16d680abcb76.jsonl:355, 542`<br>AutoCAD AC1032 DXF의 `LWPOLYLINE`을 파싱하지 못해 건물 514동·등고선 174개가 누락된 채 3DM 생성 |
| **N3** | 외부 모델 API 쿼터/레이트리밋(429) 파이프라인 중단 | 5회 | 외부/코더 | 아니오 | **신규** | `e3366cf7-586b-4bd4-8255-4acc27d8b20d.jsonl:3, 83`<br>무료 키 Pro 호출(쿼터 0)로 429 발생 및 Gemini 다운(61s 타임아웃) 시 폴백 미배선으로 중단 |
| **N4** | Windows 환경 특인성(PowerShell/인코딩) 실행 실패 | 6회 | 코더/PM | 아니오 | **신규** | `baca0a85-1af1-4812-a69c-94dd4db605c7.jsonl:250`<br>PowerShell 파이프라인 구문 에러 및 한글(CP949 vs UTF-8) 유니코드 디코딩 충돌 |
| **N5** | 서브에이전트 종료 후 stale worktree 누적 방치 | 2회 | 하네스/코더 | 예 | **신규** | `e802f940-49cf-4a30-a907-8845d6b94aea.jsonl:5`<br>과거 conductor/oma 에이전트 세션의 git worktree 50여 개가 정리되지 않고 디스크/Git에 방치 |
| **N6** | 경량 모델의 포맷 계약 위반 (CoT 유출 및 JSON 파싱 실패) | 3회 | 코더/모델 | 아니오 | **신규** | `f4b541a9-65a4-4f27-a930-a44371b94fe8.jsonl:192`<br>gemma 라우터가 사고과정(CoT)을 그대로 출력해 JSON 파싱 에러 발생, 오케스트레이터 정지 |
| **N7** | 클라이언트 런타임 환경(Desktop vs Code) 설정 불일치 | 2회 | PM/코더 | 예 | **신규** | `eb94b8fb-8645-42a2-84c9-b3933d63a69f.jsonl:163-165`<br>사용자는 Claude Desktop 환경인데 에이전트가 Claude Code 설정(`~/.claude.json`)에만 MCP 기록 |
| **N8** | Stop 후크 피드백 루프 및 불필요한 반복 팝업 | 3회 | 하네스 | 아니오 | **신규** | `9ef05e2c-73c7-4f7f-b786-a31e72818214.jsonl:1356`<br>파일 저장/완료 확인 훅이 동일한 선택창을 연속 3회 띄워 토큰 낭비 및 사용자 피로 유발 |
| **N9** | OS 보안 권한(AppArmor userns) 미설정으로 도구 실행 거부 | 2회 | 사용자환경 | 아니오 | **신규** | `f4b541a9-65a4-4f27-a930-a44371b94fe8.jsonl:88`<br>Linux bwrap 샌드박스가 unprivileged userns 제한으로 `Operation not permitted` 내며 Codex 차단 |
| **N10** | 셸 작업 디렉토리(CWD) 리셋으로 인한 Git/OMA 명령 실패 | 2회 | PM/런타임 | 아니오 | **신규** | `0e817d49-1f80-4f4d-a49c-c7492ea5e4be.jsonl:160`<br>명령 실행 도구의 CWD가 `.claude`로 리셋되어 `fatal: not a git repository` 발생 |

---

## 2. 신규 유형별 현재 하네스 커버 여부 판정

| 신규 유형 | 지금 하네스가 잡을 수 있나? | 담당 게이트 / 메커니즘 | 미포착 사유 또는 하네스 동작 방식 |
|---|:---:|---|---|
| **N1: PM 단독 구현 이탈 및 QA/위임 계약 우회** | **예** (부분 강제) | `PreToolUse route-guard` (`~/.claude/settings.json`), `bridge/hooks/prompt-router.mjs` | PM이 소스 코드에 직접 `Edit`/`Write`/`MultiEdit`을 호출하면 route-guard가 차단하고 `aa_delegate`를 강제함. 단, Bash 인라인 스크립트를 통한 우회는 추가 감사 필요. |
| **N2: 도메인 데이터/포맷 호환성 누락으로 산출물 유실** | **아니오** | - | 하네스는 파일 변경과 exit code만 검사할 뿐, 도메인 파일(DXF LWPOLYLINE, 3DM 객체 수 등)의 논리적 온전성을 알지 못함. 도메인 골든 오라클 테스트가 별도 정의되어야 함. |
| **N3: 외부 API 쿼터/레이트리밋(429) 파이프라인 중단** | **예** | `adapters/` 체인 폴백, `config/aa.config.example.jsonc`, `bridge/tools/resolve-models.mjs` | Primary 모델에서 429/타임아웃 발생 시 지정된 fallback 체인(Flash, Groq 등)으로 자동 전환 및 effort 강등을 수행하여 파이프라인 중단을 방지함. |
| **N4: Windows 환경 특인성(PowerShell/인코딩) 실행 실패** | **아니오** | - | 하네스 훅 자체는 Node.js 크로스플랫폼이나, 에이전트가 서브셸에서 실행하는 PowerShell 파이프라인 구문이나 UTF-8/CP949 인코딩 충돌을 사전에 가로채지 못함. |
| **N5: 서브에이전트 종료 후 stale worktree 누적 방치** | **아니오** | - | 현재 하네스는 worktree 생성 및 실행 후 자동 prune/GC 수명주기 관리 게이트가 없어 비정상 종료된 세션의 디렉토리가 지속 누적됨. |
| **N6: 경량 모델의 포맷 계약 위반 (CoT 유출 및 JSON 파싱 실패)** | **예** | `bridge/manifests/*.fanout.json` JSON Schema 검증, 어댑터 파서 | 에이전트 응답 수신 시 JSON 스키마 유효성을 검사하며, 파싱 실패 시 fail-closed로 재시도 또는 상위 모델로 에스컬레이션함. |
| **N7: 클라이언트 런타임 환경(Desktop vs Code) 설정 불일치** | **아니오** | - | 하네스는 현재 프로세스(`claude`, `codex`, `agy`)의 컨텍스트만 인지하며, 상위 호스트 UI 클라이언트(Desktop 앱 vs CLI)와의 설정 동기화 게이트가 없음. |
| **N8: Stop 후크 피드백 루프 및 불필요한 반복 팝업** | **예** | `bridge/hooks/done-gate.mjs` (`MAX_BLOCKS = 2`) | `done-gate.mjs`에 `MAX_BLOCKS = 2`가 구현되어 있어 2회 연속 차단 후에는 Stop을 허용(fail-open)하여 무한 루프와 토큰 낭비를 물리적으로 방지함. |
| **N9: OS 보안 권한(AppArmor userns) 미설정으로 도구 실행 거부** | **아니오** | - | 호스트 OS 커널 보안 설정(`apparmor_restrict_unprivileged_userns`) 및 bwrap 권한은 하네스 애플리케이션 계층 밖의 시스템 결함임. |
| **N10: 셸 작업 디렉토리(CWD) 리셋으로 인한 Git/OMA 명령 실패** | **예** | `bridge/hooks/done-gate.mjs`, `bridge/hooks/lib/ledger.mjs` (`nearestProjectRoot`) | `ledger.mjs`와 `done-gate.mjs`가 상대경로와 CWD를 `comparable()`, `nearestProjectRoot()`를 통해 절대경로로 정규화하여 작업 디렉토리 리셋을 방어함. |

---

## 3. 신규 실패 유형별 상세 분석

### N1. PM 단독 구현 이탈 및 QA/위임 계약 우회 (PM Solo-Coding & QA Bypass)
- **원인 주체**: PM (Claude)
- **손해**: 품질 검증 누락, 잘못된 아키텍처 구현 통과, PM 토큰/컨텍스트 고갈
- **조용한 실패 여부**: 예 (에러 없이 PM이 직접 코딩하여 완료 처리됨)
- **사례**: STURA 3D 지형 파이프라인 세션(`c1b2df17-f223-4f66-a111-193c43a5c6cc.jsonl:822`)에서 Codex idle timeout 등 마찰이 생기자 PM이 하네스 헌장(Coder 위임, Anti QA 검증)을 무시하고 직접 구현으로 복귀함. 그 결과 Anti QA 리뷰가 0회로 끝나며 심각한 품질 결함이 잔존함.

### N2. 도메인 데이터/포맷 호환성 누락으로 산출물 유실 (Domain Format Ingestion Incomplete)
- **원인 주체**: 코더/PM
- **손해**: 핵심 산출물 유실, 사용자 수동 재작업 발생
- **조용한 실패 여부**: 예 (엔진은 에러 없이 0개 객체 파싱 후 빈 3DM 생성)
- **사례**: `7d9f78c6-b7a2-4711-87f9-16d680abcb76.jsonl:355, 542`에서 AutoCAD AC1032 버전 변경으로 도면 객체가 `POLYLINE`에서 `LWPOLYLINE`으로 변환되었으나, 인제스트 파서가 이를 인식하지 못해 건물 514동과 등고선 174개가 통째로 유실된 채 모델이 생성됨.

### N3. 외부 모델 API 쿼터/레이트리밋(429) 파이프라인 중단
- **원인 주체**: 외부 API / 하네스 라우팅 설정
- **손해**: 워크플로 중단, 장시간 대기 및 세션 실패
- **조용한 실패 여부**: 아니오
- **사례**: `e3366cf7-586b-4bd4-8255-4acc27d8b20d.jsonl:83` 및 `2c3abdad-6f90-4aec-b655-77a28d591015.jsonl:515`에서 Gemini Pro 호출 시 429 쿼터 제한 및 61초 타임아웃으로 에이전트 서비스가 마비됨. 저비용 Flash 모델 대체 및 체인 폴백 배선으로 복구됨.

### N4. Windows 환경 특인성(PowerShell/인코딩) 실행 실패
- **원인 주체**: 코더/PM
- **손해**: 스크립트 실행 크래시, 반복적 재시도로 인한 시간 낭비
- **조용한 실패 여부**: 아니오
- **사례**: `baca0a85-1af1-4812-a69c-94dd4db605c7.jsonl:250` 및 `1a700792-edee-4cd0-ab4e-ecd017edd35a.jsonl:1131`에서 PowerShell 인라인 파이프라인(`|`) 오류 및 CP949 인코딩 환경에서 특수문자(`\u2014`) 디코딩 실패가 발생하여 테스트 및 배치 작업이 중단됨.

### N5. 서브에이전트 종료 후 stale worktree 누적 방치
- **원인 주체**: 하네스 수명주기 관리 미흡
- **손해**: 디스크 공간 낭비, Git 브랜치/워크트리 추적 혼란
- **조용한 실패 여부**: 예
- **사례**: `e802f940-49cf-4a30-a907-8845d6b94aea.jsonl:5`에서 과거 conductor/oma 에이전트들이 생성했던 50여 개의 격리 worktree와 임시 브랜치가 정리되지 않아 레포 관리에 장애를 일으킴.

### N6. 경량 모델의 포맷 계약 위반 (CoT 유출 및 JSON 파싱 실패)
- **원인 주체**: 코더/모델
- **손해**: 파서 크래시, 디스코드 봇 오케스트레이션 중단
- **조용한 실패 여부**: 아니오
- **사례**: `f4b541a9-65a4-4f27-a930-a44371b94fe8.jsonl:192`에서 gemma 경량 모델이 구조화된 JSON 대신 사고 과정을 서술하여 파싱 실패 발생. `gemini-3.1-flash-lite`와 JSON 강제 모드로 교체하여 해결됨.

### N7. 클라이언트 런타임 환경(Desktop vs Code) 설정 불일치
- **원인 주체**: PM/코더
- **손해**: MCP 도구 미적용, 사용자가 도구를 사용할 수 없음
- **조용한 실패 여부**: 예
- **사례**: `eb94b8fb-8645-42a2-84c9-b3933d63a69f.jsonl:163-165`에서 사용자는 Claude Desktop 앱을 사용 중이었으나, 에이전트가 Claude Code CLI 전용 설정(`~/.claude.json`)에만 MCP를 등록하여 실제 Desktop 환경에서 기능이 동작하지 않음.

### N8. Stop 후크 피드백 루프 및 불필요한 반복 팝업
- **원인 주체**: 하네스 훅 로직
- **손해**: 과도한 토큰 소비, 사용자 피로도 증가
- **조용한 실패 여부**: 아니오
- **사례**: `9ef05e2c-73c7-4f7f-b786-a31e72818214.jsonl:1356`에서 파일 저장 확인 프롬프트가 매 턴마다 반복 출력되어 사용자가 "왜 계속 여러 개 저장하라고 나와? 토큰 낭비야"라고 피드백함.

### N9. OS 보안 권한(AppArmor userns) 미설정으로 도구 실행 거부
- **원인 주체**: 사용자 호스트 환경
- **손해**: 서브에이전트(Codex) 샌드박스 구동 불가
- **조용한 실패 여부**: 아니오
- **사례**: `f4b541a9-65a4-4f27-a930-a44371b94fe8.jsonl:88`에서 Linux 커널의 `kernel.apparmor_restrict_unprivileged_userns = 1` 설정으로 인해 bubblewrap(bwrap) 샌드박스가 네트워크 네임스페이스를 생성하지 못하고 `Operation not permitted`로 실패함.

### N10. 셸 작업 디렉토리(CWD) 리셋으로 인한 Git/OMA 명령 실패
- **원인 주체**: PM / 도구 런타임
- **손해**: 명령 실행 실패 및 불필요한 재시도 턴 소모
- **조용한 실패 여부**: 아니오
- **사례**: `0e817d49-1f80-4f4d-a49c-c7492ea5e4be.jsonl:160`에서 도구 실행기의 CWD가 기본 홈/`.claude` 디렉토리로 리셋되어 `oma agent:spawn` 실행 시 `fatal: not a git repository`가 발생함.
