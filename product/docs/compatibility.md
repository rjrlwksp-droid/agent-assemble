# 호환성 및 복구 경계 (M0)

## 현재 사실

| 항목 | 현재 경계 | 추적 위치 |
| --- | --- | --- |
| 제어 API | `aa_agents`, `aa_quota`, `aa_delegate`, `aa_status`, `aa_review`는 MCP 표면 | `aa-impl.mjs`의 tool 등록 |
| 복구 | `aa-recover`는 Node CLI | `bridge/tools/aa-recover.mjs`의 `main` |
| 기본 리뷰어 | `aa_review` 무인자 호출은 `review_only:true` 노드를 선택 | `aa-impl.mjs`의 `selectReviewAgentId`, `reviewTask` |
| 반영 방법 | 검증 뒤 worktree의 존재 파일은 목적지로 복사하고, worktree에 없는 대상 파일은 삭제 | `bridge/tools/aa-recover.mjs`의 `recover` |
| 추적 | apply 뒤 worktree에 `.aa-recovered` marker를 기록 | `bridge/tools/aa-recover.mjs`의 `recover` |

recover는 worktree나 branch를 정리하지 않는다. 반영 범위의 파일을 목적지로 복사 또는 삭제하는 도구이며, 목적지의 다른 동시 변경을 병합하는 도구가 아니다. 따라서 동시 recovery는 같은 목적지·같은 파일을 대상으로 할 때 마지막 복사 또는 삭제가 앞선 결과를 덮을 위험이 있다.

## 사용자 안내 원칙

- 행동: recovery 전에 scope, dry-run, review gate, 목적지의 동시 작업 여부를 표시한다.
- 영향: 반영은 Git merge가 아니라 파일 단위 복사·삭제다.
- 최악 결과: 동시에 같은 파일을 복구하면 한 작업의 변경이 다른 작업의 변경을 덮거나 삭제할 수 있다.
- 회피법: 동일 목적지와 겹치는 scope의 recovery를 순서대로 수행하고, 각 apply 뒤 대상 diff를 다시 확인한다.

## 제품 façade 목표

호환성 화면은 MCP 제어와 CLI 복구의 경계를 숨기지 않고, 선택 PM이나 특정 모델에 종속되지 않는 운영 절차를 안내한다.

## 후속 구현

동시 recovery 조정은 현재 코드의 제공 기능으로 단정하지 않는다. 필요하다면 목적지 잠금, 충돌 검사, 적용 전후 비교를 별도 기능으로 설계하고 검증한다.
