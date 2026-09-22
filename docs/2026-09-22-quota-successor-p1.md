# 계정·모델 상태와 자동 승계 P1

작성일: 2026-09-22

상태: 구현 및 PM 독립 검증 후보. 독립 AA 리뷰와 main 통합 결과는 아래 기록에 추가한다.

## 변경된 동작

일반 429는 `RATE_LIMITED`로 처리한다. 명시적 공급자 오류 근거 없이 전체 계정의 사용한도 소진으로 판단하지 않는다. 누락·오래된 telemetry, 계정명, 모델명, 프롬프트 인용, MCP 오류는 quota 소진 근거가 아니다.

공유 health의 identity는 다음과 같다.

```text
provider / pool / account / scope(account|model_family|unknown) / family / exact model
```

- `account`: 해당 계정 전체를 제한한다.
- `model_family`: 관측한 모델 family만 제한한다.
- `unknown`: 관측한 정확한 물리 모델 경로만 제한한다. 동일 계정·모델을 가리키는 agent 별명끼리는 공유한다.
- 일반 429·연결 오류·timeout은 quota health를 만들지 않는다.
- `DEAD` 인증 오류는 quota와 구분한 account health이며 만료 후 재검증할 수 있다.
- scope가 없던 과거 agent 상태를 계정 전체 health로 승격하지 않는다. 만료·성공 시의 상태 복구는 다른 모델의 독립 실패 근거를 지우지 않는다.

Scope는 terminal JSON의 명시적 `quota_scope`를 우선한다. 상충하는 값과 명시적 `unknown`은 unknown으로 남긴다. JSON에서는 확인된 오류 envelope의 message만 prose 판정에 사용하고 identity/data/generic scope는 제외한다. 일반 오류와 타임스탬프 로그의 “account quota”, “model quota”는 해당 범위를 보존한다.

요청 worker의 등록 chain을 먼저 실행한 뒤 다른 등록 TeamCodex worker의 일반 모델을 한 번씩 시도한다. disabled, PM/orchestrator, review-only, 활성 PM 계정, 중복 물리 후보는 자동 successor에서 제외한다. 다른 worker의 reserve는 전체 일반 한도가 소진됐다고 추정해 선택하지 않는다. vendor/model/effort와 `chatgpt` 별칭 계약을 유지한다.

실행 직전 계정 lease 및 최신 shared health를 확인하고, 종료 결과를 health에 반영한 뒤 lease를 반납한다. `aa_quota`와 자동 리뷰 후보도 같은 shared health를 읽는다. 기존 모듈 캐시가 남아 있는 상태의 재로딩을 검증했다.

## 작업과 결과 보존

정상 종료된 `QUOTA_EXHAUSTED` 또는 `RATE_LIMITED` 시도에서 남은 파일·부분 커밋·checkpoint를 같은 격리 worktree에서 이어받는다. source HEAD, branch, base, diff와 작업 트리 snapshot을 다시 비교해 외부 변경을 거부한다. timeout, 격리 이탈, 취소 상태는 별도로 처리한다.

후보가 모두 사용할 수 없거나 필터로 0개가 되면 `WAITING_FOR_SUCCESSOR`를 반환·영속화한다. 실행 여부와 모델·계정, 제외 사유, 부분 산출물, 근거 있는 `next_retry_at`을 보존하며 모르는 시각은 null이다. `aa_collect`로 완료된 controller 결과를 조회할 수 있다. 자동 재시도 daemon이나 무한 대기를 추가하지 않았다.

## 검증

모든 회귀는 fake provider와 임시 저장소·상태·lease를 사용한다.

| 검증 | PM 독립 실행 결과 |
|---|---|
| 새 `AA_ACCOUNT_LEASE_DIR`에서 `node --test qa/*.test.mjs` | 236개: 235 통과, 기존 skip 1, 실패 0 |
| `node grader/aa-review-selftest.mjs` | 33 assertions 통과 |
| 독립 프로브 11종 | 승계 105, reload 3, scope 7, classifier 55, 빈 후보 1, scope 경계 24, 별칭 14, 정책 reload 3, 리뷰 health 3, structured JSON 21, 로그 framing 15 통과 |
| 변경된 JavaScript 각각 `node --check` | 통과 |
| `git diff --check` | 통과 |

skip 1개는 실제 데스크톱 자격 증명이 필요한 기존 `qa/pm-relay-entrypoint.test.mjs`다. 계정 전체 소진을 유도한 upstream E2E는 수행하지 않았다. 운영 listener 재시작, quota reset, 로그인 변경, PM relay 활성화도 수행하지 않았다.

PM 프로브와 로그는 `C:\Users\허동호\.claude\tmp\quota-continuation-20260921`에 보관한다. `run-p1-final-checks.mjs`가 전체 QA와 리뷰 자체검사 로그를 기록하며, `bridge/tools/aa-detcheck.mjs`가 변경 JS 문법검사와 같은 후보 SHA·diff hash의 영수증을 만든다.

관련 기록: [진단과 정정](2026-09-21-quota-continuation-diagnosis.md), [P0 수정 결과](2026-09-22-quota-false-positive-resolution.md).