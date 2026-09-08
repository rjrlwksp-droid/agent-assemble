# PM 승계 검증 결과 — 2026-09-07

최종 판정(12:07 UTC 갱신): 남아 있던 운영 조건 두 가지를 충족했다. 실제 데스크톱 부모 대화 자동 릴레이와 Claude 구독 Sonnet 실제 응답을 확인했다. 기존 AA 및 teamcodex-aa 변경은 보존했다. 아래 이전 인수 기록의 CLI probe는 데스크톱 증거와 구분한다.

## 운영 인수 최종 증거

- 부모 ID: `01a07962-3ff9-78a1-9e78-cc06bad83281`. 힌트 경로만으로 확정하지 않고 앱 `state_5.sqlite`의 해당 thread 행과 rollout의 `session_meta`를 대조했다. `originator=Codex Desktop`, `source=vscode`, `thread_source=user`, `model_provider=teamcodex_proxy`. 메타데이터 증거: `../.pm-relay/desktop-parent-metadata.json`.
- 이전 `01a07bba-98b8-7e63-a011-7c5930ee25cf`는 PM CLI 자식이다. 두 ID를 alias로 합치지 않았다. 부모의 실제 cwd도 앱 메타데이터 값을 유지했다.
- 기존 데스크톱 제공자 설정은 운영 포트 `http://127.0.0.1:3457/codex`, Responses, WebSocket 비활성, low였다. 부모 ID에 Codex3 인수를 등록한 후 별도 HTTP probe 또는 CLI resume 없이 실제 데스크톱 트래픽을 관측했다. 앱 재시작이나 세션 DB 수정은 하지 않았다.
- 등록 전 부모 dispatch 0건 → 등록 후 완료 4건, 모두 `codex-3 / gpt-6-astra / low`, HTTP 200. 전송 입력 항목은 314개 이상으로 기존 대화가 이어졌다. 응답 텍스트 3건의 SHA-256이 부모 rollout에 기록된 assistant 출력과 일치했다. 수신 시각 UTC: `12:04:42.355`, `12:05:00.256`, `12:05:07.921`. 첫 응답은 텍스트 일치 증거로 세지 않았다. `../.pm-relay/desktop-auto-evidence.json`에 요청 키·입력 해시·완료 영수증 요약·수신 일치를 저장했다.
- Claude 공식 `claude auth login --claudeai`를 시작해 브라우저 로그인/코드 단계까지 준비했다. 도구 소유 입력 대기는 종료하고 사용자 터미널에서 직접 인증하도록 안내했다. 이후 공식 `auth status --json`은 `loggedIn=true`, `authMethod=claude.ai`, `subscriptionType=pro`였다. 재인증을 누가 어떻게 완료했는지는 추정하지 않는다.
- 최종 실제 실행: `claude -p --model sonnet --effort low --tools "" --output-format json`, 표준입력으로 단순 확인 요청. API 키 및 외부 base URL 환경 오버라이드를 제거한 구독 경로에서 exit 0, `is_error=false`, `SONNET_AUTH_OK`. 실제 alias 해석 모델은 `claude-sonnet-5`. `../.pm-relay/sonnet-auth-final.json`. 더 이상 로그인 입력을 요청하지 않는다.
- 이번 후속 작업에서는 성공한 기존 테스트를 반복하지 않았다. 변경은 부모 활성화 상태와 검증 자료·보고서이며 새 상주 소스 변경은 없다.

| 요구사항 | 결과와 증거 |
| --- | --- |
| Codex1 → Codex2 → Codex3 Astra | `../.pm-relay/live-probe.json`: 실제 Codex1 quota 거절 후 Codex2 응답, Codex3 별도 호출 성공. `qa/pm-relay-entrypoint.test.mjs`는 실제 worker와 로컬 upstream으로 1→2→3 순서를 검증한다. 실제 Codex2 quota→3 자동 전환은 이 기록만으로 입증하지 않는다. |
| 승계 후 기존 작업 지속 | `../.pm-relay/native-probe.json`: Astra가 파일을 한 번 생성하고 QA 실행, 같은 대화의 후속 턴에서 길이 1 확인. 모두 low. |
| Reserve 원문 전달 및 답변 미러링 | `proxy.mjs`는 input/tools를 유지하며 완료 응답 바이트를 저장·재전달한다. 원문·도구결과·전체 출력 보존은 통합시험 통과. 모델과 PM 계약 instructions는 명시적으로 적용한다. |
| PM 소유권 | Astra에 기존 도구와 이력을 전달하고 PM이 구현·위임·QA·완료판단을 소유하는 계약 적용. Reserve의 task dispatch는 거절한다. |
| effort 최대 medium, low 유지 | `adapters/effort-policy.mjs`, 어댑터 및 통합시험 통과. PM 계정 3개 모두 low, max medium. |
| coder 이름과 연결 | 현재 설정에서 coder-agy-cla=Antigravity, coder-cla=Claude Sonnet headless CLI. 실제 Claude 실행은 OAuth session expired / could not be refreshed로 실패하므로 사용 가능 판정은 보류. |
| 현재 대화 연결 | 현재 ID `01a07bba-98b8-7e63-a011-7c5930ee25cf`를 사용자의 Codex2 소진 인수 지시에 따라 Codex3로 등록. `../.pm-relay/current-session-probe.json`: 운영 포트 3457에서 HTTP 200, gpt-6-astra, CURRENT_SESSION_RELAY_OK. 명시적 HTTP 확인 요청이며 데스크톱의 자동 요청 경유 증거는 아니다. |

## 이번 인수에서 수정한 사항

- 완료된 일반 JSON Responses 응답도 정상으로 인정하고 원본 바이트를 재전달한다. 재요청 시 추가 추론이 없는지 시험했다.
- 마지막 Codex3 quota 응답의 영속 저장·동일 재전달 시험을 추가했다.
- Windows PowerShell의 한글 사용자 경로 JSON 파싱 실패를 UTF-8 명시로 수정했다. 유휴 상태에서 worker만 교체했고 기존 supervisor 37948 및 포트는 유지했다.
- 외부 소스 리뷰에 effort helper를 포함하도록 개선했다.

## 검증 및 외부 리뷰 판정

- `../.pm-relay/final-aa-tests.txt`: AA 전체 90/90 통과, 취소·건너뜀 0.
- `../.pm-relay/final-teamcodex-tests.txt`: TeamCodex Codex 경로 10/10 통과.
- 두 저장소 `git diff --check` 통과. 줄바꿈 안내만 발생했다.
- 기존 TeamCodex 전체 실행 44건 중 변경본 8건 실패, 기준본 10건 실패. 변경본 실패 8개 이름은 모두 기준본 실패 집합에 포함된다. 따라서 이번 변경으로 새로 생긴 실패라는 증거는 없지만 전체 suite 성공으로 보고하지 않는다.
- 공통 실패: continuity deadline 2건, CLI 시작 stdin 1건, worker/account reload 2건, Windows SIGHUP ENOSYS 1건, CLI api 1건, concurrent profile 1건. 원인 확정은 ENOSYS 외에는 하지 않는다. 기준본에만 있는 추가 2건도 continuity timing이다.
- 외부 리뷰의 medium→low 지적은 `capEffort`의 fallback 인자를 ceiling으로 오독한 것으로 기각했다. medium 유지 통합시험이 통과한다.
- 외부 리뷰의 마지막 quota 저장 누락 지적은 마지막 계정에서 continue 없이 저장 코드로 진행하는 제어 흐름 및 신규 재전달 시험으로 반증했다.
- 후속 계정 시도는 receipt뿐 아니라 session events에 dispatch 전에 기록된다. crash 시 불확실 요청은 자동 재실행하지 않고 409로 차단한다. 자동 안전 복구까지 구현했다는 주장은 하지 않는다.
- 64 MiB 응답 상한 및 15분 제한을 넘거나 스트림이 끊기면 성공 출력 보존 대신 불확실 실패로 차단한다. 무제한 출력 보존은 보장하지 않는다.

## 이전 인수 시 남아 있던 운영 조건 — 현재 해소

1. Claude 구독 Sonnet 실제 호출 성공: 위 최종 증거로 해소.
2. 실제 데스크톱 부모 자동 경유 및 응답 수신: 위 최종 증거로 해소. CLI probe와 구분했다.

전체 회귀 suite에 남은 기준본 공통 실패 및 응답 크기·시간 제한은 앞서 기록한 범위 그대로다. 운영 조건 해소가 이 제한까지 없앴다는 의미는 아니다.

## 최종 추가 실증
운영 포트 3457의 독립 검증 세션에서 실제 Codex2 dispatch → quota_exhausted → Codex3 dispatch → HTTP 200 / response.completed / RELAY_OK를 확인했다. 두 호출 모두 low이며 사용자 데스크톱 대화 상태는 변경하지 않았다. 증거: ../.pm-relay/live-2to3-final.json. 위 표의 실제 Codex2→3 자동 전환 미입증 항목은 이 실측으로 해소됐다.
