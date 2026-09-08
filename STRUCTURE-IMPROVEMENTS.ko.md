# AA 구조 분석과 개선 (2026-09-08)

## 현재 구조

MCP stdio 진입점 `aa-mcp.mjs`가 `aa-impl.mjs`를 로드한다. 구현 파일은 설정,
계정 가용성, 작업 디스패치, 상태 저장, 백그라운드 프로세스, 리뷰 라우팅과
영수증 생성을 함께 담당한다. 공급자별 실행은 `adapters/`에 있고,
검증된 변경 적용은 `bridge/tools/aa-recover.mjs`가 맡는다.

장점은 기존 worktree 격리, 비동기 task_id/collect, 공급자별 어댑터,
후보 SHA에 결합된 독립 리뷰와 복구 게이트다. 문제는 상태 I/O와 리뷰 대상
감시 범위가 큰 구현 파일 내부에 섞여 있어 병렬 실행과 장애 조건을 따로
검증하기 어렵다는 점이다.

## 이번 개선 범위

1. 상태 저장: 직접 덮어쓰기를 같은 디렉터리의 임시 파일과 원자적 교체로
   바꾼다. 기존 파일이 손상됐으면 빈 상태로 초기화하지 않고 오류를 알린다.
   오래된 백업을 자동 복원해 완료 작업을 다시 실행하는 동작은 도입하지 않는다.
2. 리뷰 감시: 공유 원본의 무관한 브랜치 변경과 검토 대상 변경을 구분한다.
   원본의 HEAD, 현재 브랜치, 설정, 인덱스와 파일은 보호하고, 격리된 리뷰
   복제본은 모든 참조 변경을 계속 감시한다.
3. effort 정책: AGY 정규화를 공통 정책에 연결한다. 현재 medium 상한,
   공급자 CLI의 지원 여부, 무제한 추론 대기 정책을 유지한다.

## 독립 판단

두 AA 감사(안티 Gemini, 안티 Claude)를 사용하고 PM이 원문·재현 결과를 대조했다.
다음 지적은 그대로 채택하지 않았다.

- refreshBackgroundTask가 완료를 실패로 덮어쓴다는 주장: 이미 잠금 안에서
  최신 current.status를 재검사하므로 제시한 경합은 입증되지 않았다.
- high effort 복원 제안: 현재 사용자 정책인 medium 상한에 어긋난다.
- 영수증 CRLF 정규화 제안: 영수증은 .git 아래에 있고 Git 추적 대상이 아니며,
  원시 바이트 무결성 검사를 완화할 근거가 부족하다.
- 모든 aa/* 참조를 감시에서 제외하는 제안: 검토 복제본의 참조 변조까지
  놓칠 수 있어 source/clone 감시 범위를 명시적으로 구분한다.

## 기준 증거

- snapshot: 2332498b43fa7aad075f04420292c9416f3feccb.
- background-dispatch-selftest: 12 assertions PASS.
- review-containment-selftest: 3 assertions PASS.
- inference-timeout-zero + parallel: 10 tests PASS.
- aa-review-selftest: 기존 medium/high 불일치 재현; 정책 정리 후보에서 33 assertions PASS.
- PM 독립 probe: 검토 파일 해시 동일, 무관한 브랜치 생성만으로 기존
  reviewSnapshotsMatch=false 재현.

운영 AA 저장소의 기존 staged/unstaged 변경을 보존하고, 별도 Git index로
스냅샷을 만든 뒤 AA 격리 worktree에서 작업했다. 운영 설정·인증은 별도이며
소스 개선을 계정 로그인이나 쿼터 공유로 표시하지 않는다.

## 남은 구조적 과제

SQLite job/step ledger, lease와 재시도 idempotency는 후속 설계 후보다.
현재 개선을 완전한 durable execution 또는 전원 장애 복구 보증이라고
표시하지 않는다. 어댑터 ESM 캐시 때문에 기존 MCP 프로세스의 모든 모듈이
자동 재로딩된다고 가정하지 않는다. 새 실행은 공통 AA 소스를 사용한다.
