# AA 운영 지도 (M0)

## 범위와 표기

이 문서는 현재 동작을 제품의 운영 화면으로 설명하는 M0 초안이다. `현재 사실`은 저장소 코드로 확인한 내용이고, `제품 façade 목표`와 `후속 구현`은 아직 제공되지 않는 화면 또는 정책이다. 사용자가 PM을 선택하며, 특정 PM 에이전트나 모델은 고정하지 않는다.

## 현재 사실

| 표면 | 역할 | 추적 위치 | 사용자에게 보이는 영향 |
| --- | --- | --- | --- |
| `aa_agents` (MCP) | 구성된 에이전트와 `review_only` 속성을 나열 | `aa-impl.mjs`의 `getAgents` | 실행 담당과 리뷰 후보를 구분해 볼 수 있다. 전용 QA 역할이 없다는 것과 리뷰 실행 노드가 없다는 것은 다른 문제다. |
| `aa_quota` (MCP) | 저장된 에이전트 가용성·쿨다운 정보를 읽음 | `aa-impl.mjs`의 `getQuotaStatus` | 삭제된 오래된 에이전트가 남아 보일 수 있는 현재 결함이 있으므로, 목록만으로 현재 구성이라고 단정하지 않는다. |
| `aa_delegate` (MCP) | 격리 worktree에서 작업을 실행하고 결과를 상태에 기록 | `aa-impl.mjs`의 `delegateTask` | `SUCCESS`는 실행 성공이다. 변경이 커밋됐다는 뜻은 아니므로 `committed_by`를 별도로 확인한다. |
| `aa_status` (MCP) | 저장된 task record를 반환 | `aa-impl.mjs`의 `statusTasks` | persisted task status는 어댑터 판정이나 에이전트 가용성과 별개의 층이다. |
| `aa_review` (MCP) | 고정 commit 범위를 읽기 전용으로 검토 | `aa-impl.mjs`의 `reviewTask` | 인자를 생략하면 `review_only:true` 노드를 기본 선택한다. PM이 QA를 소유해도 이 실행 경로는 지원된다. |
| `aa-recover` (CLI) | 검증을 거친 변경을 목적지에 반영 | `bridge/tools/aa-recover.mjs`의 `recover` | MCP 도구가 아니다. apply 시 파일을 복사하거나 대상에만 있는 파일을 삭제하고 marker를 남긴다. |

## 상태를 혼동하지 않는 법

| 층 | 값 또는 예 | 의미 |
| --- | --- | --- |
| task status | `SUCCESS`, `FAILED`, `BACKEND_AUTH_FAILED` | 컨트롤러가 기록한 작업 결과 |
| adapter verdict | `OK`, `SILENT_BAIL`, `DEAD`, `TIMEOUT` | 단일 실행을 어댑터가 해석한 결과 |
| agent availability | `AVAILABLE`, `COOLDOWN`, `DEAD` | 후속 선택을 위한 저장된 백엔드 상태 |
| review verdict | `PASS`, `WARNING`, `FAIL`, `INDETERMINATE` | 실행 성공과 독립인 변경 검토 결론 |

`DEAD` 어댑터 판정은 task status에서 `BACKEND_AUTH_FAILED`가 된다. `SILENT_BAIL`은 `FAILED`가 된다. review의 실패는 review verdict `FAIL`이며 task 실행 결과와 섞지 않는다.

## 사용자 안내 원칙

- 행동: 실행 뒤에는 task status, adapter verdict, `committed_by`, review verdict를 함께 표시한다.
- 영향: 하나가 성공이어도 다른 층의 성공을 추론하지 않는다.
- 최악 결과: 실행 성공으로 보이는데 변경이 커밋되지 않았거나, 리뷰 실패 변경을 사용자가 적용할 수 있다.
- 회피법: 적용 전 `committed_by`와 고정 diff의 review receipt를 확인하고, 필요한 경우 CLI recover의 dry-run 결과부터 검토한다.

## 제품 façade 목표

단일 작업 화면이 위 네 층과 recovery gate 결론을 분리해 보여 주고, 사용자 선택 PM의 다음 행동을 안내한다.

## 후속 구현

- 목록 화면에서 오래된 삭제 에이전트가 quota에 잔류하는 문제를 현재 구성과 구별해 표시한다.
- `aa_status` 결과와 CLI recovery 결과를 한 화면에서 연결하는 읽기 전용 표시를 설계한다.
