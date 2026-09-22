# Codex/AA 쿼터 승계 장애 진단 보고서

작성일: 2026-09-21

## 2026-09-22 정정 및 수정 결과

아래 표의 `QUOTA_EXHAUSTED`는 당시 AA 분류기의 판정이며, 실제 사용한도 소진이 확인됐다는 뜻이 아니다. 일반 429, 오래된 로컬 차단 상태, 출력에 인용된 quota 문구만으로 전체 계정의 사용한도 소진을 결론낼 수 없다. 사용자의 한도 미도달 지적을 반영해 해당 단정을 철회한다.

`2ccb1e4`와 `7e83c83`에서 429 분류, 잘못된 quota/auth 판정, DEAD 만료, 실행 여부 보고와 부분 산출물 보존을 수정했다. 최종 QA는 227개 중 226개 통과·기존 skip 1개이며, 수정 후 실제 Codex 2 실행도 성공했다. [최종 수정·검증 기록](2026-09-22-quota-false-positive-resolution.md)에 근거와 남은 P1 범위를 정리했다. 아래 코드 위치와 관측은 수정 전 조사 시점의 기록이다.

P1은 `4d8eb98`로 main에 통합했다. provider/pool/account/scope/model-family 공유 health와 등록 worker 간 bounded successor scheduler를 추가했고, 일반 429는 계속 `RATE_LIMITED`로 처리한다. PM 전체 QA 235 통과·기존 skip 1, 독립 AA 리뷰 PASS, 통합 후 집중 테스트 36/36을 확인했다. [P1 구현·통합 기록](2026-09-22-quota-successor-p1.md)에 계약과 증거를 정리했다. 실제 전체 한도 소진이나 운영 listener E2E 성공을 주장하지 않는다.

대상: `C:\Users\허동호\AA` (`HEAD 3250976e5b1c07db88f99be9df5512eaeac2e984`)

목적: 한 계정·모델의 실패 뒤 다음 실행이 자연스럽게 이어지지 않는 원인을 고정하고 개선 순서를 정한다.

## 결론

이번 현상은 쿼터 잔량 하나의 문제가 아니다. 현재 경로에는 다음 네 단절이 겹쳐 있다.

1. Codex CLI가 출력한 `429 Too Many Requests`가 쿼터 또는 일시적 rate limit으로 분류되지 않고 `FAILED`가 된다. `FAILED`는 `shouldFailover()` 대상이 아니어서 다음 tier가 실행되지 않는다.
2. TeamCodex 계정 상태 키가 `agent + account_pool + account_id`까지만 포함하고 모델을 포함하지 않는다. 같은 계정의 Astra 실패가 같은 계정의 Luna reserve까지 `COOLDOWN`으로 막을 수 있다.
3. `DEAD`는 만료 시간이 없어 이후 요청에서 영구 스킵된다. 현재 AA 상태의 `coder-cx-4::codex-4`는 `DEAD`이지만, 조사 시점의 로컬 TeamCodex 상태에는 codex-4가 enabled/active/credentialLoaded로 보고됐다. 이는 현재 인증 성공을 뜻하지는 않지만, AA의 영구 차단 상태가 실시간 상태와 분리되어 있다는 증거다.
4. 자동 승계 범위가 한 `agent`의 chain 안에 머문다. 계정 간 successor를 새 task로 예약하는 scheduler가 없고, 계정이 고정된 TeamCodex 요청은 proxy 내부에서도 다른 계정으로 넘어가지 않는다.

## 실제 관측

| task | 관측된 경로 | 실제 결과 | 끊긴 지점 |
|---|---|---|---|
| `t_20260921_160730_6_5704` | `coder-cx-3`, codex-3, `gpt-6-astra low` | Astra가 `QUOTA_EXHAUSTED`; 같은 계정 Luna tier는 `known COOLDOWN state; tier not launched`로 스킵 | reserve가 실제 실행되지 않았고 다른 계정 successor도 예약되지 않음 |
| `t_20260921_163047_8` | `coder-cx-4`, codex-4 | 세 tier가 모두 known `DEAD` 상태로 스킵; `attempts: 0`, worker process 없음 | 현재 provider에 접속해 재검증하지 않고 종료 |
| `t_20260921_163335_9` | `coder-cx-1`, codex-1, `gpt-5.6-sol medium` | stderr에 `429 Too Many Requests`; 결과는 `FAILED`; chain attempt는 1개 | 429가 retryable verdict가 아니어서 fallback 조건에 도달하지 않음 |

이번 세 dispatch는 `pm_session_id` 없이 직접 `aa_delegate`로 실행됐다. 따라서 `managedRoute`의 PM quota 계획과 reserve 예외가 적용됐다고 볼 수 없다. 이 경로가 일반 사용 경로라면 별도 보완이 필요하고, PM session을 필수로 할 경우에는 누락 시 명확히 `HELD`로 알려야 한다.

## 코드 근거

- `adapters/agy.mjs:34-37`의 `QUOTA_RE`에는 `429` 또는 `Too Many Requests`가 없다.
- `adapters/codex.mjs:166-191`은 quota/dead/transient 패턴에 맞지 않는 비정상 종료를 `FAILED`로 반환한다.
- `aa-impl.mjs:803-806`의 `shouldFailover()`에는 `FAILED`가 없다.
- `aa-impl.mjs:1401-1403,1460-1463`은 retryable verdict일 때만 다음 tier를 시도한다. 직접 route에서는 `!shouldFailover(verdict)`이면 chain을 끝낸다.
- `aa-impl.mjs:429-434`의 TeamCodex 상태 키는 agent/account를 사용하지만 model을 사용하지 않는다.
- `aa-impl.mjs:821-829`는 `DEAD`를 시간과 관계없이 스킵하고, 만료 처리는 `COOLDOWN`에만 있다.
- `aa-impl.mjs:1234-1252`의 known-state 스킵은 프로세스를 실행하지 않고도 attempt를 기록한다.
- `aa-impl.mjs:1424-1457`의 작업 이어받기는 quota 종료·서로 다른 TeamCodex account·정상 종료된 source process 등 좁은 조건에서만 동작한다. 새 agent를 자동 선택하지 않는다.
- `aa-impl.mjs:886-897`의 `modelResultFields()`는 마지막 entry를 기준으로 `model_used`를 만들 수 있다. 따라서 실행되지 않은 Luna가 최종 모델처럼 표시될 수 있다.
- `adapters/teamcodex-helper.mjs:111-118`은 특정 account route에 `X-TeamCodex-Account`를 강제한다.
- `teamcodex-aa/src/server.js:1686-1700`은 pinned account의 429에서 다른 계정으로 failover하지 않고 해당 응답을 반환한다. 계정 승계 책임은 AA scheduler에 남는다.

## 권장 개선 순서

### P0-1. 429 분류와 fallback을 먼저 고친다

`429 Too Many Requests`를 곧바로 `QUOTA_EXHAUSTED`로 부르면 안 된다. 다음 verdict를 분리한다.

- `QUOTA_EXHAUSTED`: 명시적 quota/usage exhausted 표식 또는 신뢰할 수 있는 reset 정보가 있는 경우. account/model scope에 cooldown을 기록한다.
- `RATE_LIMITED`: 429 또는 Too Many Requests만 확인된 경우. 계정 전체를 고갈로 표시하지 않고 짧은 bounded retry 또는 다음 eligible account로 넘긴다.
- `AUTH_FAILED`: 로그인·401·403 등 인증 증거가 있는 경우. bounded revalidation 후 실패하면 TTL이 있는 unavailable 상태로 둔다.
- `FAILED`: 원인 불명 실행 실패. 무제한 계정 전환을 하지 말고, 원인 분류가 끝날 때까지 별도 `needs_review`로 남긴다.

`RATE_LIMITED`를 `shouldFailover()`에 추가하고, `429` 회귀 테스트를 만든다. 이 수정만으로도 현재 codex-1 사례는 다음 configured tier로 넘어갈 수 있다.

### P0-2. 결과가 실제 실행을 정확히 말하게 한다

최상위 결과에 다음 필드를 추가한다.

```json
{
  "executed": false,
  "executed_model": null,
  "executed_account": null,
  "final_attempt_status": "SKIPPED_KNOWN_STATE",
  "skipped_all": true
}
```

`model_used`는 실제 child process가 실행된 경우에만 채운다. 모든 tier가 스킵된 경우 `model_used: null`로 하고 `chain_attempts[].skipped`를 사용자 화면과 영수증에 그대로 노출한다.

### P0-3. DEAD를 영구 차단하지 않는다

`DEAD`에 `dead_until`, `last_checked_at`, `reason`을 저장한다. TTL이 지나면 상태를 `UNKNOWN`으로 바꾸고 다음 dispatch에서 비용이 낮은 bounded revalidation을 한 번 수행한다. 성공하면 즉시 `AVAILABLE`로 회복하고, 같은 인증 실패가 반복될 때만 다시 TTL을 설정한다. 실시간 TeamCodex status가 `active`라는 이유만으로 실행 성공을 만들지는 않는다.

### P1. account health와 model health를 분리한다

상태 키를 무조건 모델별로 쪼개거나 무조건 계정별로 공유하지 말고, 관측된 quota scope를 저장한다.

```text
provider / pool / account / quota_scope(account|model_family) / model_family?
```

계정 전체 quota 응답이면 모든 모델을 제외하고, 모델 전용 quota 응답이면 해당 모델 family만 제외한다. 또한 `coder-cx-1`과 `coder-cx-3`처럼 같은 TeamCodex 계정을 가리키는 agent가 서로 다른 health를 보관하지 않도록 health store와 agent lease를 분리한다.

### P1. flat chain을 candidate scheduler로 바꾼다

후보를 `account × model × vendor`로 만들고 live quota snapshot과 최근 실패를 기준으로 선택한다. 기본 순서는 다음으로 한다.

1. 현재 후보의 원인 분류
2. 같은 계정 reserve가 model-scoped로 유효한지 확인
3. 다른 eligible TeamCodex account로 successor 실행
4. 모든 후보가 unavailable이면 reset 시각과 함께 `WAITING_FOR_SUCCESSOR` 반환

고정 account route를 계속 사용할 경우 TeamCodex proxy의 내부 failover에 기대지 말고 이 scheduler가 반드시 다음 account를 선택해야 한다. 같은 worktree를 이어받을 때는 source process가 정상 종료됐고 base/diff가 일치하는지 기존 recovery gate로 확인한다.

## 필요한 회귀 테스트

1. `429 Too Many Requests` → `RATE_LIMITED` → `shouldFailover() === true`.
2. `quota exhausted`와 header 없는 429를 각각 `QUOTA_EXHAUSTED`와 `RATE_LIMITED`로 분리.
3. quota scope가 model이면 Astra cooldown이 같은 계정 Luna를 스킵하지 않는지 확인.
4. `DEAD`에 TTL이 지나면 revalidation 후보가 되는지, 성공 시 `AVAILABLE`로 지워지는지 확인.
5. known-state 스킵만 발생한 결과에서 `executed === false`, `executed_model === null`인지 확인.
6. codex-3 실패 뒤 codex-1 successor가 별도 시도되고, source worktree의 base/diff가 보존되는지 확인.
7. pinned TeamCodex account가 429를 반환하면 AA scheduler가 다른 account를 선택하는지 확인.
8. 동일 account를 가리키는 두 agent가 quota/health를 서로 덮어쓰거나 영구히 불일치시키지 않는지 확인.

## 완료 기준

- retryable 429 한 건으로 task가 `FAILED`에서 끝나지 않고, 다음 eligible 후보의 시도 또는 명시적 `WAITING_FOR_SUCCESSOR`를 남긴다.
- 실행되지 않은 tier가 최종 `model_used`로 보고되지 않는다.
- stale `DEAD` 상태가 live 상태 확인 없이 영구적으로 작업을 막지 않는다.
- account/model scope, 선택 사유, skip 사유, reset 시각이 `chain_attempts`와 generation log에 남는다.
- 실제 provider 실행 성공, 쿼터 잔량, 모델 사용 가능성은 각각 별도 근거로 검증한다. 이 보고서의 관측만으로 인증 회복이나 전체 쿼터 소진을 결론내리지 않는다.

## 이번 조사에서 하지 않은 것

인증 파일·토큰을 읽지 않았고, 로그인·리셋·proxy 재시작·운영 설정 변경을 하지 않았다. TeamCodex status는 credential-free local telemetry만 조회했다. 구현과 실제 재시도 성공 검증은 이 보고서 다음 단계다.
