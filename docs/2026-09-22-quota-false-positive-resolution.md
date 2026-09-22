# AA 사용한도 오탐 수정 결과

작성일: 2026-09-22 (KST)

대상: `C:\Users\허동호\AA`, `main`

## 판단 정정

사용자의 사용한도가 소진됐다고 단정한 것은 잘못이었다. 기존 진단의 `QUOTA_EXHAUSTED`는 AA의 로컬 판정으로, 실제 공급자의 한도 소진 확인과 구분해야 한다. 일반 429나 오래된 `DEAD` 상태도 전체 계정의 한도 소진 증거가 아니다.

분류기에서 확인한 결함은 숫자 ID에 포함된 `402`, 프롬프트에 인용된 quota 문구, 설명 문장, MCP/tool 오류를 공급자 오류로 오인할 수 있다는 점이었다. 이 결함을 회귀 테스트로 재현하고 수정했다. 다만 과거의 개별 실패가 모두 같은 원인이었다고 소급 단정하지 않는다.

## 반영한 변경

| 커밋 | 변경 |
|---|---|
| `2ccb1e4e4bfae8c3f278d4ddd693009c7ea1e8ad` | 일반 429를 `RATE_LIMITED`로 구분해 기존 chain의 다음 tier를 시도한다. quota cooldown과 분리하고, DEAD 만료·성공 후 AVAILABLE 회복·실제 실행 여부 보고·부분 worktree/diff 보존을 보완했다. |
| `7e83c83` | 공유 오류 분류기에서 프롬프트 echo, 설명 문장, MCP/tool 진단을 분리했다. 숫자 ID의 402 오탐을 막고, 실제 quota·인증·네트워크 오류, 구조화된 JSON 오류, timestamp/bracket 접두사, IPv6, HTTP/1.1·HTTP/2 402를 처리한다. 이전 agy 모듈이 캐시에 남은 상태에서의 갱신도 검증했다. |

`RATE_LIMITED`가 계정 전체의 quota 소진 상태로 기록되지 않도록 했다. 실행하지 않은 tier를 실행 모델처럼 보고하지 않으며, 오래된 DEAD 상태가 무기한 차단으로 남지 않도록 했다.

## 독립 검증 및 통합

최종 후보 `4e3212f669d7edd64ab0a247f5b8dd96d39d13d9`의 변경 7개 파일을 PM이 독립 검증했다. 아래 전체 QA 수치는 최종 후보 기준이며, 이전 hardening 문서의 중간 개정별 214개·218개 결과와 구분한다.

| 검증 | 결과 |
|---|---|
| 새 `AA_ACCOUNT_LEASE_DIR`를 지정한 `node --test qa/*.test.mjs` | 227개: 226 통과, 기존 skip 1, 실패 0 |
| 분류·승계·실행 여부 집중 테스트 | 36/36 통과 |
| PM 독립 경계 사례 프로브 `verify-classifier-evidence.mjs` | 55/55 통과 |
| 기존 모듈 캐시 상태의 갱신 프로브 `verify-classifier-reload.mjs` | 2/2 통과 |
| 통합 후 `node --test qa/quota-classification-bounded.test.mjs qa/quota-classification-reload.test.mjs` | 27/27 통과 |
| 통합 후 PM 독립 경계 사례 프로브 | 55/55 통과 |
| 변경 파일 `node --check`, `git diff --check` | 통과 |

프로브 파일과 결과는 `C:\Users\허동호\.claude\tmp\quota-continuation-20260921`에 보관했다. 전체 테스트에는 live worker와의 lease 충돌을 피하도록 새 임시 디렉터리를 사용했다.

작성 작업은 `t_20260921_215652_13_28944`, 독립 Gemini 리뷰는 `t_20260922_101735_16`이다. 리뷰 결과는 PASS, findings 없음, `diversity_ok: true`이며 deterministic 검증 영수증에 연결돼 있다. `aa-recover --apply --json`의 HIGH-risk gate가 통과했고 `applied: true`를 확인했다. 통합 후 7개 파일은 검토한 후보와 동일했다.

영수증 기준 diff SHA-256:

```text
530bff9cb259a21ceebcf77f047f6ee80ee248b6fec3d50cad45dbcdc837d2b6
```

영수증은 저장소의 `.git/aa-reviews/<diff SHA-256>.json`과 `.git/aa-reviews/deterministic/<diff SHA-256>.json`에 있다.

## 실제 실행 확인

| task | 확인 결과 |
|---|---|
| `t_20260921_211656_8_28944` | Codex 4가 실제 실행해 `RESULT_OK::LIVE_CODEX4_EXECUTION` 반환. 기존 DEAD 상태는 AVAILABLE, `last_verdict: OK`, `dead_until: null`로 회복. |
| `t_20260921_212106_10_28944` | Codex 2 분석 작업이 성공하고 격리 worktree에 분석 문서를 생성. |
| `t_20260922_102134_17_28944` | `7e83c83` 통합 후 Codex 2에서 `SUCCESS`, `OK`, `executed: true`, 프로세스 시작과 exit 0 확인. `RESULT_OK::LIVE_AFTER_QUOTA_CLASSIFIER_FIX` 반환, 변경 파일 없음. |

마지막 실행 완료 시각은 2026-09-22 10:21:47 KST다. 해당 실행의 설정 모델은 `gpt-5.6-sol`, effort는 medium이다. 이는 설정과 해당 경로의 실행 성공 증거이며, 공급자 내부 모델의 독립 확인을 뜻하지 않는다.

마지막 실행 직전의 잔량 snapshot은 codex-1~4가 각각 5시간 89/100/100/100%, 주간 66/69/68/67%를 남긴 것으로 보고했다. 이는 그 시점의 관측값이며 과거 실패 시점의 잔량이나 이후의 현재 잔량을 보증하지 않는다. 실제 Codex 2·4 성공과 함께 전체 계정 소진을 단정할 근거가 없음을 뒷받침한다.

## 적용 범위와 남은 작업

이번 수정은 잘못된 한도 판정, 일반 429 뒤 기존 chain 승계 중단, 오래된 DEAD 차단, 실행 여부 오표시를 해결하는 범위다. 원래 진단의 P1인 account/model scope를 공유하는 health store와 다른 agent·계정의 successor를 새로 예약하는 scheduler는 구현하지 않았다. 모든 계정 간 자동 승계가 완성됐다고 보고하지 않는다.

2026-09-22 후속: 위 문단은 P0 완료 시점의 범위다. P1 공유 health·계정 간 successor와 부분 작업 보존은 `4d8eb98`에서 독립 리뷰 및 통합 게이트를 통과해 main에 반영했다. 검증과 운영 적용의 범위는 [P1 구현·통합 기록](2026-09-22-quota-successor-p1.md)을 따른다.

로그인, quota reset, proxy 재시작, 비활성 PM relay 활성화는 수행하지 않았다. 작업 전부터 있던 quota-widget 변경 9개는 통합 후 SHA-256이 기준값과 모두 일치함을 확인했다.

관련 기록: [수정 전 진단과 정정](2026-09-21-quota-continuation-diagnosis.md), [분류기 구현 검증 이력](2026-09-21-quota-classification-hardening.md).
