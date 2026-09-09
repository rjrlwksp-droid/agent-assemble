# 자동승계 하네스: 소스 연결 완료, 운영 적용 미검증

## 가정과 범위
- 이 격리 worktree의 `aa-impl.mjs`, `pm-relay`, `core`, 관련 QA 및 이 보고서만 수정했다. 재위임하지 않았다.
- 작업 지시의 수정 허용 범위를 따랐고 worktree에서 별도 frozen/readonly 매니페스트는 발견되지 않았다.
- 인증 파일/토큰을 열람하지 않았다. TeamCodex의 공개 상태 생성 소스와 HTTP 응답의 이름·상태·활성 여부·quota·timestamp 필드만 확인했다.
- 운영 설정 변경, 설치 스크립트 실행, 프로세스 재시작, 실제 모델 추론은 수행하지 않았다. 모델 경로 설정은 후속 PM 범위다.

## 해결한 결함
1. `pm-relay/quota-adapter.mjs`
   - 실제 `teamcodex-aa/src/server.js`와 HTTP 실측에 맞춰 기본 URL을 `http://127.0.0.1:3457/teamclaude/status`로 수정했다. 기존 `/teamcodex/status`는 HTTP 403 HTML이었다.
   - 실제 `active`를 healthy, `throttled`를 rate_limited, `exhausted`를 quota_exhausted로 변환한다. 알 수 없는 상태는 unavailable로 유지한다. disabled 계정은 제외한다.
   - quota-widget의 utilization → remaining 변환을 재사용한다. 계정 이름은 정규화 전에 명시된 codex-1/2/3만 허용하며, 중복/위치 기반 가상 이름으로 라우팅하지 않는다.
   - 원본 timestamp가 있으면 stale/invalid/future까지 그대로 판정에 반영한다. 없는 경우 HTTP 관측 시각에서 Age를 차감한다. no-store와 redirect:error를 사용한다. 실패를 checkpoint나 추론 성공으로 대체하지 않는다.
2. 실제 기본 호출 연결
   - `createPmRelay()`의 기본 quotaProvider가 live adapter다. 테스트의 비네트워크 경로에는 명시적으로 null을 주입한다.
   - `operatingPlan()`도 같은 live provider를 await한다. 실제 `delegateTask()` 호출부도 await하며, 수동 checkpoint telemetry fallback을 제거했다.
3. PM/worker 공통 계정 lease
   - `core/account-leases.mjs`를 양쪽에서 사용한다. 기본 저장소는 OS 사용자 홈의 `.codex/aa-account-leases`로 checkout 및 AA_STATE에 독립적이다. 별도 경로가 필요한 경우 양쪽에 동일한 `AA_ACCOUNT_LEASE_DIR`를 지정한다.
   - PID와 고유 소유자 marker가 이미 들어 있는 디렉터리를 atomic rename으로 게시한다. 라이브 소유자의 디렉터리는 항상 비어 있지 않으므로 다른 게시자가 덮어쓸 수 없다. 조회 후 획득 사이 경합에서도 획득 성공 없이 dispatch하지 않는다.
   - stale 회수와 release는 해당 세대의 고유 marker만 삭제하고 비어 있는 디렉터리만 제거한다. 다른 회수자가 새 소유자의 marker를 삭제하지 않는다. PID가 실제 종료된 경우 회수하며, 회수 도중 죽어 빈 디렉터리만 남은 경우도 복구한다.
   - PM은 selectPm에 lease snapshot을 전달하고, 각 최초/승계 dispatch 전에 실제 획득한다. worker의 기존 tryLockAccountId/unlockAccountId도 공통 API로 연결했다. 두 경로 모두 finally에서 해제한다.
   - SQLite 또는 추가 패키지를 사용하지 않는다. 기존 Node 20 API 범위를 유지한다(실행 검증 환경은 Node v24.17.0).

## 직접 실행한 전후 HTTP 실측
2026-09-09 03:39:19 UTC, 모델 추론 없이 같은 프로세스에서 HEAD의 이전 adapter와 수정 adapter를 각각 호출했다.

```text
BEFORE {}
AFTER codex-1: remaining_5h=0, remaining_7d=37, quotaState=quota_exhausted
AFTER codex-2: remaining_5h=99, remaining_7d=37, quotaState=healthy
AFTER codex-3: remaining_5h=78, remaining_7d=41, quotaState=healthy
source=teamcodex-status:http://127.0.0.1:3457/teamclaude/status
observed_at=2026-09-09T03:39:19.678Z
```
이 값은 해당 시각의 관측치이며 이후 가용성 보장이 아니다. 원본 API가 quota 갱신 timestamp를 제공하지 않아 HTTP 관측 freshness만 확인했다. 원본 quota 캐시 자체의 갱신 시각은 미확인이다.

## 자체 감사 명령과 실제 출력
테스트 lease가 운영 홈에 생성되지 않도록 격리 경로를 지정했다.

```powershell
$env:AA_ACCOUNT_LEASE_DIR = Join-Path $PWD '.qa-account-leases'
node --test qa/*.test.mjs
```

```text
tests 153
suites 6
pass 152
fail 0
cancelled 0
skipped 1
todo 0
duration_ms 16409.8616
```

- 6개 자식 프로세스의 동시 획득에서 성공 1개, 소유자 실제 종료 후 6개 동시 stale 회수에서도 성공 1개를 검증했다.
- PM↔worker 양방향 점유, selection snapshot 직후 경합, 예외 finally 해제, 소진 후 점유된 후계 계정 dispatch 금지를 재현했다.
- 기본 provider 호출, async worker 계획의 live 관측/락 반영과 checkpoint fallback 금지, HTTP/원본 timestamp freshness 및 계정 매핑을 검증했다.
- 첫 집중 테스트에서 fixture 오류 2개를 발견하고 수정했다. 최종 전체 테스트 결과는 위와 같다.

```text
node --check: aa-impl.mjs, pm-relay/proxy.mjs, pm-relay/quota-adapter.mjs,
  core/account-leases.mjs, qa/account-leases.test.mjs,
  qa/account-lock.test.mjs, qa/pm-relay.test.mjs, qa/quota-adapter.test.mjs
=> 8 files PASS, 각 exit 0 (문법 오류 출력 없음)
node grader/aa-review-selftest.mjs
=> TOTAL assertions: 33, exit 0
git diff --check
=> exit 0 (whitespace 오류 없음; Git CRLF 정규화 경고만 존재)
```

## 미검증과 적용 경계
- skipped 1개는 기존 실제 Desktop 진입 테스트다. 운영 서버/실제 Desktop의 자동승계, live 추론 중 PM/worker 경합은 미검증이다.
- 기존 실행 프로세스에 자동 반영됐다고 주장하지 않는다. 옛 `.aa-state.json` 락을 쓰는 실행 중 worker와 새 lease 방식의 혼합 운영은 보장하지 않는다. 후속 PM은 양쪽에 같은 소스를 적용하고 기존 작업의 종료 상태를 확인해야 한다.
- PID 재사용은 살아 있는 PID로 보수적으로 간주되어 자동 회수가 보류될 수 있다. 네트워크 파일시스템과 별도 OS 사용자 간 lease 공유는 검증하지 않았다.
- 소진 응답 이후 후계 계정이 점유된 경우 추론을 보내지 않고 503으로 중단한다. 이미 dispatch된 요청의 unresolved receipt는 기존 명시적 복구 정책에 따라 보존된다. 계정 lease의 stale 회수는 대화/요청 receipt의 자동 재실행을 의미하지 않는다.
- 모델별 경로 설정, 실제 Luna max 지원 확인은 후속 PM 범위로 남긴다.
- 자체 감사는 작성자의 품질 확인이며 독립 PM 리뷰나 병합 승인이 아니다.

RESULT_OK::t_20260909_122951_8_43056

## 커밋 전달 경계
- 원래 worktree의 `git add`는 `C:/Users/허동호/AA/.git/worktrees/pm-codex-3-codex-gpt_6_astra5/index.lock` 쓰기에서 Permission denied로 실패했다. workspace 밖 Git 메타데이터는 현재 권한으로 수정할 수 없다.
- 기준 커밋은 `58f1c5599b400c84024a2456c1a78978f7e2710a`다. workspace 내부 `.aa-result-git`에 격리 메타데이터를 만들고 원본 object store는 읽기 전용 alternate로 사용하여 동일한 부모를 가진 커밋을 작성한다.
- 전달 산출물은 `RESULT.bundle`의 `refs/heads/aa-result`다. 후속 PM은 bundle을 fetch한 뒤 커밋을 독립 검토/통합할 수 있다. 원래 worktree의 HEAD나 메인 브랜치에 통합됐다는 주장이 아니다.
