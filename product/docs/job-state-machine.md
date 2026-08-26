# 작업 상태 기계 (M0)

## 현재 사실

```text
dispatch
  -> adapter verdict (OK | QUOTA_EXHAUSTED | TIMEOUT | DEAD | SILENT_BAIL | ...)
  -> persisted task status
       OK             -> SUCCESS
       DEAD           -> BACKEND_AUTH_FAILED
       SILENT_BAIL    -> FAILED
       other failure  -> FAILED (또는 대응 상태)

agent availability는 별도 갱신
  OK -> AVAILABLE
  QUOTA_EXHAUSTED/TIMEOUT -> COOLDOWN
  DEAD -> DEAD
```

근거 함수는 `aa-impl.mjs`의 `verdictToStatus`, `updateAgentState`, `delegateTask`이다. 이 도식은 저장된 task status, 실행 어댑터의 verdict, 다음 작업 선택을 위한 availability를 같은 상태로 취급하지 않는다.

`aa_steer` (MCP)는 실행 중인 steerable task에 메시지를 보낼 뿐 status를 `INTERRUPTED`로 바꾸지 않는다. `aa_interrupt` (MCP)가 종료를 요청한 뒤 해당 status를 기록한다. 실패한 review는 실행 task를 다시 쓰는 상태가 아니라 `aa_review`의 review verdict `FAIL`이다.

## 자동 커밋 분기

`aa-impl.mjs`의 `autoCommitIfNeeded`는 변경 파일 수나 바이트 수가 임계값을 넘으면 경고를 결과에 넣고도 커밋을 시도한다. 그러므로 task의 `SUCCESS`와 `committed_by: aa-autocommit`은 서로 다른 확인 항목이다. 커밋에 실패하면 `committed_by`는 `none`이고 변경은 worktree에 남을 수 있다.

## 사용자 안내 원칙

- 행동: 상태 카드에 task status, adapter verdict, availability, `committed_by`, review verdict를 각각 표시한다.
- 영향: 쿨다운은 그 에이전트의 후속 선택에 영향을 주지만 이미 기록된 task 성공을 뒤집지 않는다.
- 최악 결과: 사용자가 `SUCCESS`만 보고 커밋·리뷰·반영까지 끝났다고 오해할 수 있다.
- 회피법: 반영 전에는 `committed_by`와 review verdict를 확인하고, recover의 검증 결과를 따로 본다.

## 제품 façade 목표

작업 타임라인이 상태 층별로 원인과 다음 확인 항목을 연결해 표시한다.

## 후속 구현

상태 전이 화면은 현재 상태 파일의 저장 시점과 실제 프로세스 종료 시점의 차이를 명시하는 관측 데이터를 추가로 필요로 한다.
