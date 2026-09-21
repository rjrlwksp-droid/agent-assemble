# 쿼터 승계 P0 개선 및 검증

확인일: 2026-09-21. 기준 커밋: `8f1b19b979ed950720747b63d62e79951c43d816`.

## 반영 범위

- `429`, `Too Many Requests`, `rate_limit_exceeded`, `rate limit reached`는 `RATE_LIMITED`로 분류한다. 명시적인 `insufficient_quota`·usage/quota exhausted는 `QUOTA_EXHAUSTED`를 유지한다. 일반 rate limit은 quota cooldown/event를 만들지 않고 기존 설정 chain의 다음 tier로 진행한다.
- 공통 프로세스 실행기가 실제 spawn 성공을 기록한다. adapter preflight 실패·known-state skip에는 실행 모델을 채우지 않는다. `executed`는 전체 chain 중 실제 실행 유무이며, `model_used`·`executed_model`·계정·vendor·effort는 마지막 실제 실행의 값을 따른다. 각 attempt의 `process_started`, 기존 `skipped`, 최상위 `final_attempt_status`로 마지막 후보의 스킵을 별도로 확인한다.
- `DEAD`에 `dead_until`, `last_checked_at`, `dead_reason`을 저장한다. 기본 TTL은 30분이다. `AA_DEAD_TTL_MS`는 유한 양수만 허용하고 1초~7일로 제한한다. TTL이 없는 레거시 객체와 만료 상태는 재시도 대상이며, 만료 DEAD는 `UNKNOWN`으로 전환한다. 실제 `OK`만 `AVAILABLE`로 복구한다. SUNSET 및 기존 계정 lease는 유지한다.
- 마지막 후보가 실행되지 않아 작업 경로가 없더라도 마지막 실제 실행의 worktree/diff를 보존한다. quota로 종료됐고 변경 파일이 있으면 `PARTIAL`로 보고한다.

`executed_model`은 실제 시작된 CLI에 전달된 모델 값(또는 adapter가 해석한 모델)이다. 원격 공급자가 실제 사용한 모델에 대한 독립 증명은 아니다.

## PM 독립 검증

아래 결과는 최종 보완을 포함한 후보에서 PM이 직접 확인했다.

| 검증 | 결과 |
|---|---|
| `node --test qa/*.test.mjs` | 200 tests, 199 pass, 1 기존 skip, 0 fail |
| 429 뒤 다음 configured tier 실제 spawn 및 quota event 0건 | 통과 |
| 같은 계정 Astra quota 뒤 Luna known skip: Astra identity와 A.txt 보존, PARTIAL | 통과 |
| `AA_DEAD_TTL_MS=Infinity`: 예외 없이 bounded DEAD TTL·확인 시각·사유 저장 | 통과 |
| expired DEAD 재시도 후 원인 불명 실패: AVAILABLE이 아닌 UNKNOWN 유지 | 통과 |
| Codex·Claude·AGY의 rate-limit/명시적 quota 분류 | 통과 |
| spawn ENOENT는 `process_started=false`, parent checkout 보존 | 통과 |

추가 경계 검증은 인증 파일이나 실제 공급자 대신 생성한 fake CLI, 설정·상태·lease 디렉터리를 사용했다. 재현 명령:

```powershell
node 'C:\Users\허동호\.claude\tmp\quota-continuation-20260921\verify-boundaries.mjs' '<검증할 AA checkout 절대 경로>'
```

결과 파일: `C:\Users\허동호\.claude\tmp\quota-continuation-20260921\boundary-result.json`.

회귀 테스트는 `qa/quota-continuation.test.mjs`, `qa/quota-exec-metadata.test.mjs`에 있다. 실행을 모사하는 기존 adapter-reload fixture에도 `process_started=true`를 명시했다. 새 테스트 계정에는 별도 이름을 사용하여 다른 테스트의 account lease와 경합하지 않게 했다.

추가 `node --check`, `git diff --check`, 결정적 검증 영수증, 독립 리뷰와 recovery gate는 최종 candidate SHA/diff hash를 기준으로 수행한다. 파일·검증 완료와 실제 운영 인증 성공은 별개의 상태다.

## 남은 범위와 운영 한계

이 변경은 P0에 한정된다. 계정/model-family health 공유·분리와 등록 계정 간 자동 successor scheduler(P1), WAITING_FOR_SUCCESSOR 정책은 구현하지 않았다. 따라서 같은 계정 Astra quota가 Luna를 함께 스킵시키는 기존 health 범위 문제와 agent chain 밖 자동 승계는 남아 있다.

실제 계정의 인증 회복·전체 쿼터 잔량·실제 공급자를 통한 계정 간 승계 성공은 검증하지 않았다. 로그인·quota reset·운영 proxy 재시작·PM relay 활성화를 수행하지 않았다. 기존 장기 실행 MCP 프로세스에는 공유 adapter 모듈 캐시가 남을 수 있으므로, 새 프로세스에서 로드한 코드 검증과 기존 프로세스 적용 여부를 구분해야 한다.
