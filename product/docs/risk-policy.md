# 위험 정책 (M0)

## 현재 사실

위험 수준은 `LOW`, `MEDIUM`, `HIGH`만 존재한다. 분류 근거는 `bridge/policy/risk.mjs`의 `classifyRisk`이며, recovery 쪽 호출 지점은 `bridge/tools/aa-recover.mjs`의 `classifyRecoveryRisk`다.

`aa-recover`의 apply는 `reviewGate`와 `evaluateApply`으로 검증한다. 고위험 변경은 고정 commit 정보와 일치하는 새 review receipt와 같은 diff의 결정적 검사 영수증이 필요하며, 차단·경고·우회 여부는 gate 결과로 기록된다. 이 정책은 변경 반영 경로의 조건이지, 모든 위험을 없애는 보장은 아니다.

Claude 또는 Antigravity reviewer는 disposable clone에서 사후 변경을 탐지해 해당 리뷰를 거절할 수 있다. 이는 쓰기 권한이 원천적으로 없다는 뜻은 아니며, 검토 뒤 clone 밖 영향까지 되돌린다는 보장도 아니다.

격리 이탈은 `aa-impl.mjs`의 `dispatchChainEntry`가 실행 뒤 목적지 HEAD 변경 또는 dirty 상태를 비교해 감지한다. 사후 탐지이므로 쓰기를 예방하거나 자동 롤백하는 장치는 아니다.

`withStateLock`은 `aa-impl.mjs`에서 상태 쓰기를 직렬화한다. 프로세스 중단에도 안전한 단일 파일 기록을 보장하지는 않는다.

## 사용자 안내 원칙

- 행동: 위험 수준, receipt 일치 여부, reviewer 변경 탐지, 격리 이탈 감지를 분리해 보고한다.
- 영향: gate 통과는 지정된 반영 조건을 만족했다는 뜻이며 시스템 전체 안전 보증은 아니다.
- 최악 결과: 동시 변경·중단·reviewer 쓰기로 인해 의도와 다른 파일 상태가 남거나, 이탈을 발견했지만 이미 영향이 생겼을 수 있다.
- 회피법: apply 전에 dry-run과 고정 diff receipt를 확인하고, 독립 clone review를 사용하며, 상태 파일은 복구 가능한 기록으로 취급한다.

## 제품 façade 목표

위험 설명은 판단 이름 대신 사용자가 취할 행동, 영향, 최악 결과, 회피법을 함께 제시한다.

## 후속 구현

상태 기록의 중단 내성과 격리 이탈 뒤의 복구 절차는 별도 설계·검증 없이는 제품 보장으로 승격하지 않는다.
