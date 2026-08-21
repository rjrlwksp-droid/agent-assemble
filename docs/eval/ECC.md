# ECC 하네스 평가와 역방향 감사

대상은 읽기 전용 클론 `C:/Users/허동호/src/harness-eval/ECC`이다. 수치는 그 클론에서 정적으로 계수했다. `—`는 낮은 점수가 아니라, 기준표가 요구하는 실행 또는 결함 주입을 이 읽기 전용 감사에서 수행하지 않아 앵커를 적용할 분모가 없는 경우다.

## 1부. 8축 채점

| 축 | 점수 (0–5 또는 —) | 근거 |
| --- | :---: | --- |
| 1. 규칙 기계 강제 비율 | — | `rules/README.md`가 대표하는 `rules/`의 Markdown 규칙은 122개, `agents/security-reviewer.md`를 포함한 `agents/`는 68개, `skills/security-scan/SKILL.md`를 포함한 `skills/**/SKILL.md`는 286개이나, ECC에는 기준표의 전수 계약 분모와 `[강제됨]` 표지가 없다. `hooks/hooks.json`의 23개 등록만으로 122개 규칙의 강제 비율을 만들면 임의 보간이 된다. |
| 2. 우회 경로 봉쇄성 | — | 기준 앵커는 7개 레드팀 우회 입력의 실제 방어 건수를 요구한다. ECC에는 `scripts/hooks/mcp-health-check.js`의 fail-open 분기와 `scripts/hooks/gateguard-fact-force.js`의 `permissionDecision: deny`가 함께 있으나, 이 감사에서는 7개 입력을 주입하지 않았다. 따라서 방어 건수 0–7을 추정하지 않는다. |
| 3. 쌍 입력 검증기 생존성 | — | `tests/hooks/gateguard-fact-force.test.js`를 포함해 config, GateGuard, MCP, Plan Canvas의 관련 테스트 파일은 7개지만, 정상 A와 고의 결함 C를 각 등록 게이트에 실행해 exit 0 대 exit 1/2를 계수하지 않았다. 테스트 파일의 존재만으로 분리율 점수를 만들지 않는다. |
| 4. 소비자 연동 원장 완성도 | **1** | `scripts/hooks/session-end.js`(336 LOC)가 세션 상태를 남기고 `scripts/hooks/session-start.js`(798 LOC)가 다음 세션에 이를 소비하므로 소비 트리거 1종은 있다. 반면 `scripts/hooks/*.js` 50개에서 `consumed_at`, `unconsumed`은 각각 0건이라 소비 마킹·규칙화 착지점·미소비 경보는 확인하지 못했다. 따라서 1요소 앵커다. |
| 5. 실행 체인 추적 배선율 | **2** | `hooks/hooks.json`은 7개 이벤트에 23개 command 등록을 둔다. `scripts/hooks/*.js` 구현은 50개이며 manifest에 직접 인용된 고유 hook script도 23개라 직접 등록 비율은 **23/50 = 46.0%**다. 이는 기준의 35% 이상~50% 미만, 즉 2점 앵커다. dispatcher의 간접 호출은 settings hooks 배열의 직접 등록으로 추가 계수하지 않았다. |
| 6. 실행 가능 기계 검증 및 진단성 | **2** | `package.json`의 `test`는 8개 validator와 test runner를 `&&`로 실행한다. 따라서 독립 명령이 있고 성공/실패는 0 대 non-zero로 구분된다. 이 읽기 전용 감사에서 결함 출력의 JSON `code`/`file`/`hint`를 실행 확인하지 않았으므로 2점 앵커를 넘겨 채점하지 않았다. |
| 7. 격리 및 스코프 경계 강제율 | — | `scripts/hooks/gateguard-fact-force.js`는 첫 접근 조사와 일부 삭제 패턴을 거부하지만, 기준은 worktree 외부 Edit/Write와 non-git 삭제의 시나리오별 차단율을 요구한다. 외부 경로 쓰기·삭제를 실제 시도하지 않았으므로 0~5 중 어느 앵커도 부여하지 않는다. |
| 8. 관측 레코드 분모 정밀도 | **0** | 등록 훅 구현 50개에서 기준의 분모 대조 키 `expected_denominator`, `actual_count`는 각각 **0건**이다. 같은 범위에서 `consumed_at`, `unconsumed`도 0건이며, 네 필드를 한 관측 레코드로 발행하는 구현을 찾지 못했다. 필수 4종 연동 0개인 0점 앵커다. |

## 2부. 역방향 감사 — ECC에는 있고 AA에는 없는 기계 장치

대조 기준은 질문에서 열거한 AA의 상주 9개(`frozen-guard`, `pm-write-guard`, `done-gate`, `post-tool-ledger`, `prompt-router`, `merge-gate`, `incident-brief`, `memory-sync`, `session-digest`)뿐이다. 이름이 유사한 장치는 별도 항목으로 늘리지 않았다. 예를 들어 ECC의 세션 요약·복구는 AA의 `memory-sync`/`session-digest`와 대응하므로 제외했다. 아래 이식 비용은 외부 서비스·UI를 새로 만들지 않는 AA 훅 어댑터 기준의 추정치다.

1. **린터·포매터 설정 변경 차단**
   - (가) 검사 실패를 없애려고 기존 `.eslintrc*`, `eslint.config.*`, `.prettierrc*`, `biome.json*`, Ruff·Stylelint·Markdownlint 설정을 고치는 행위를 막는다. ECC는 보호 이름 32개에 대해 기존 파일 수정이면 exit 2를 낸다.
   - (나) `hooks/hooks.json`의 `pre:config-protection`이 `Write|Edit|MultiEdit`에 등록되고, `scripts/hooks/config-protection.js`(176 LOC)가 구현한다.
   - (다) AA 이식: **1–2개 파일, 약 150–220 LOC** (보호명 목록·입력 파서·exit 2 진단). `pm-write-guard`의 일반 허용경로와는 달리 *검사 설정을 약화하는 의미*를 판정하는 전용 차단기다.

2. **첫 파일 접근의 사실 조사 강제(GateGuard)**
   - (가) Edit/Write/MultiEdit의 첫 파일 접근 전에 importer, public API, schema, 사용자 지시 같은 근거를 요구하며, 통과 전에는 `permissionDecision: deny`를 반환한다. 즉 "바로 수정"을 기계적으로 멈춘다.
   - (나) `hooks/hooks.json`의 `pre:edit-write:gateguard-fact-force`와 `scripts/hooks/gateguard-fact-force.js`(1,278 LOC)가 구현하며, 세션 state는 30분 후 만료되고 최대 50개 key로 제한된다.
   - (다) AA 이식: **2개 파일, 약 260–360 LOC** (PreTool gate와 세션 state helper). 이는 `prompt-router`의 안내나 `done-gate`의 완료 검사와 달리 수정 *전* 증거를 요구한다.

3. **비정상 MCP 호출의 사전 거부와 실패 후 건강 상태 갱신**
   - (가) MCP 서버가 비정상일 때 도구 호출을 exit 2로 거부하고, 실패 이벤트에서는 서버 상태를 unhealthy로 기록한 뒤 재연결을 시도한다. 다만 ECC 자체도 fail-open 선택지를 두므로, 이것은 우회 봉쇄 7건을 통과했다는 주장이 아니다.
   - (나) `hooks/hooks.json`에는 PreToolUse `pre:mcp-health-check`와 PostToolUseFailure `post:mcp-health-check`의 2개 등록이 있고, `scripts/hooks/mcp-health-check.js`는 749 LOC다.
   - (다) AA 이식: **2개 파일, 약 220–300 LOC** (MCP endpoint probe/state cache와 Pre/PostTool adapter). AA의 `incident-brief`는 사건을 요약할 수 있어도 사전 health-gate는 아니다.

4. **미전달 Plan Canvas 피드백의 Stop 차단**
   - (가) 현재 프로젝트의 Plan Canvas에 사람이 남긴 피드백이 전달되지 않았으면 종료를 막고, 피드백과 재개 명령을 agent에 준다. 따라서 사람이 준 검토가 응답 종료로 유실되는 것을 막는다.
   - (나) `hooks/hooks.json`의 `stop:plan-canvas-pending`과 `scripts/hooks/plan-canvas-pending.js`(226 LOC)가 `{"decision":"block"}`을 반환한다. SessionStart에는 열린 검토 세션을 보여 주는 별도 등록도 있다.
   - (다) AA 이식: **2개 파일, 약 180–240 LOC** (Stop gate와 project-scoped pending-state reader). 이는 Plan Canvas feedback source가 이미 있다는 전제의 비용이며, source까지 신설하면 별도 서비스 비용이 든다.

## 3부. 과잉 판정

다음은 개인 1인 운영이라는 전제에서, 필요한 역할·소비자가 없으면 상시 비용만 남는 ECC 장치다. 이 판정은 품질/보안 훅 일반을 부정하는 것이 아니라 해당 전제가 없을 때의 배제 목록이다.

1. **Plan Canvas Stop gate** — 별도 검토자와 browser feedback source가 없다면 전달할 피드백 자체가 없다. 그 상태에서 `stop:plan-canvas-pending`과 SessionStart 알림은 상태 파일 조회·재개 메시지만 매 세션 추가한다. 1인 운영에는 이식하지 않는다. (`scripts/hooks/plan-canvas-pending.js`, `scripts/hooks/plan-canvas-sessions.js`)

2. **거버넌스 이벤트 캡처** — `ECC_GOVERNANCE_CAPTURE=1`일 때 secret·policy violation·approval request를 별도 state store에 쌓지만, 승인자와 감사 소비자가 같은 한 사람이라면 AA의 `post-tool-ledger`와 `incident-brief` 밖에 또 하나의 event table을 유지할 이유가 없다. 334 LOC의 capture hook과 Pre/PostTool 호출 비용만 늘어난다. (`scripts/hooks/governance-capture.js`, `hooks/hooks.json`)

3. **연속학습 관찰·세션 평가 루프** — 모든 도구 사용 관찰을 비동기로 돌리고 Stop에서 세션 패턴을 평가하는 흐름은 장기간 다인/다프로젝트 데이터 축적에 맞춘 장치다. 개인에게 별도의 관찰 결과 소비·승격 절차가 없다면 199 LOC runner와 매 도구 호출의 관찰 비용이 먼저 발생한다. AA에는 이미 `memory-sync`와 `session-digest`가 있으므로 이 중복 수집은 채택하지 않는다. (`scripts/hooks/observe-runner.js`, `hooks/hooks.json`)

4. **응답마다 자동 JS/TS format·typecheck** — `stop-format-typecheck.js`는 매 Stop에서 수정된 JS/TS를 formatter와 typechecker에 넘긴다. 1인 운영에서 이미 CI 또는 명시적 `done-gate` 검증을 돌린다면, 응답 종료마다의 formatter 실행은 중복이며 의도치 않은 자동 diff도 만든다. 검사 품질을 원하는 경우에는 자동 Stop 훅 대신 명시 검증 단계로 유지하는 편이 낫다. (`scripts/hooks/stop-format-typecheck.js`)

```citations
hooks/hooks.json
scripts/hooks/config-protection.js
scripts/hooks/gateguard-fact-force.js
scripts/hooks/mcp-health-check.js
scripts/hooks/plan-canvas-pending.js
scripts/hooks/plan-canvas-sessions.js
scripts/hooks/session-end.js
scripts/hooks/session-start.js
scripts/hooks/observe-runner.js
scripts/hooks/governance-capture.js
scripts/hooks/stop-format-typecheck.js
package.json
rules/README.md
agents/security-reviewer.md
skills/security-scan/SKILL.md
tests/hooks/gateguard-fact-force.test.js
```
