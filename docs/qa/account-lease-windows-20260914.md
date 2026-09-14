# Windows account lease regression — 2026-09-14

가정/범위: c154e0b8733366136e43a05ca5b7db59d94d8278 기준 격리 worktree,
Windows PowerShell / Node v24.17.0. 허용된 세 파일만 변경한다.
운영 상태, 서비스, 프록시, 인증, 원본 checkout은 변경하지 않는다.
본 결과는 worker 자체 검증이며 PM 독립 QA/병합 승인을 대신하지 않는다.

## 확인한 원인

원본 테스트는 child stderr를 버려 `child exited before result: 1`만 보였다.
stderr를 pipe로 관찰하고 세 테스트를 함께 실행하자, **변경하지 않은 baseline
lease 구현**의 `remove()`에서 다음 실제 Windows 오류가 재현됐다.

```text
Error: child exited before result: 1 (no signal)
Error: EPERM: operation not permitted, rmdir
  ...\Temp\aa-lease-race-QXaEbP\account-leases\a-636f6465782d31
    at remove (core/account-leases.mjs:27:11)
    at Object.acquire (core/account-leases.mjs:42:13)
errno: -4048, code: 'EPERM', syscall: 'rmdir'
tests 23 / pass 22 / fail 1
```

처음 rmdir만 처리한 후보도 반복 실행 5회차에서 실패했다.

```text
Error: EPERM: operation not permitted, unlink
  ...\Temp\aa-lease-race-7i3kYd\account-leases\a-636f6465782d31\owner-8aea579a-5114-4440-8083-4221b09106ed.json
    at remove (core/account-leases.mjs:26:11)
    at Object.acquire (core/account-leases.mjs:44:13)
tests 24 / pass 23 / fail 1
```

실측 결함은 stale 정리 중 EPERM이 획득 루프 밖으로 전파되어 child를 종료시키는
것이다. 정확한 Windows 커널/파일 핸들 경합 순서는 추적하지 않았다.
PM 원문 `C:/Users/허동호/aa-workflow-improvement-20260914/baseline-tests.txt`의
22/23 결과와 동일한 실패 형태를 재현했으나, 원문에는 stderr가 없어 그 실행의
정확한 syscall까지 동일하다고 단정하지 않는다. 모델/권한 확장이 원인이라는
근거는 없으며, IPC/path fixture 결함으로 관찰된 것도 아니다.

## 변경과 안전성

- `core/account-leases.mjs`: 기존 10회 획득 루프 내부에서 EPERM/EACCES를 받으면
  다음 시도에서 generation을 다시 읽는다. 읽기 거부를 빈 lease로 해석하지 않는다.
  계속 실패하면 false이며, 획득 성공은 기존 live owner의 동일 PID/owner 또는
  준비 디렉터리 atomic rename 성공에만 한정한다.
- unique marker 삭제, 비어 있는 디렉터리만 rmdir, live PID 보호는 그대로다.
  release/snapshot의 오류 계약은 변경하지 않았다. sleep/타임아웃 증대도 없다.
- `qa/account-leases.test.mjs`: child stderr 마지막 8192자를 보존하고 close에서
  종료 코드/신호와 함께 보고한다. fixture는 해당 모듈 import 전에 새 tmp 기본
  lease 루트를 설정하고 종료 시 정리한다. 기존 worker API 테스트도 라이브 기본
  경로를 사용하지 않는다. 프로세스 종료는 테스트가 직접 생성한 child에만 한다.
- 회귀 검증: 기존 6개 프로세스의 최초 획득/죽은 owner 재획득에서 각각 정확히
  1개 성공, 잘못된 owner의 해제 거부, 정상 해제 후 재획득을 유지한다.
  추가 deterministic probe는 empty/stale-rmdir/stale-unlink 경계에서 replacement를
  게시한 뒤 EPERM/EACCES를 주입하여 replacement 보존을 확인한다.
  지속적인 읽기 거부도 false, owner 보존, pending 디렉터리 정리를 확인한다.
  EACCES 및 읽기 거부는 주입 검증이며 실제 재현 오류는 EPERM rmdir/unlink다.

## Before / after 실행 근거

초기 변경 전 원본 실행은 별도의 PowerShell 프로세스에서 아래처럼 독립 경로를
설정하고 실행했다. 기존 운영 환경 변수/파일은 변경하지 않았다.

```powershell
$env:AA_ACCOUNT_LEASE_DIR = Join-Path $env:TEMP ('aa-cx3-baseline-' + [guid]::NewGuid())
node --test qa/account-leases.test.mjs qa/operating-model.test.mjs
```

원본 결과 16/16 통과. stderr만 관찰한 단일 race 테스트도 30회 통과했으므로
한 번의 성공을 수정 증거로 삼을 수 없었다. 이후 위의 세 파일 동시 실행에서
원본 runtime의 EPERM을 관찰했다.

동일한 최종 fixture/독립 tmp 조건에서 worktree 내부 runtime만
`git show c154e0b:core/account-leases.mjs` 내용으로 잠시 복원한 뒤 다음 명령을
실행하고 finally에서 candidate를 복원했다. 원본 checkout에는 쓰지 않았다.

```text
node --test --test-name-pattern='Windows cleanup contention|persistent Windows read denial' qa/account-leases.test.mjs
✖ Windows cleanup contention preserves a live replacement generation
✖ persistent Windows read denial fails closed and preserves the owner
tests 2 / pass 0 / fail 2
Error: simulated Windows cleanup contention (EPERM)
Error: simulated access denial (EPERM)
baseline_node_exit=1
```

최종 candidate에서 직접 실행한 종료조건 및 출력:

```text
node --test qa/account-leases.test.mjs qa/operating-model.test.mjs
ℹ tests 18
ℹ pass 18
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 443.4234

node --test qa/account-leases.test.mjs qa/operating-model.test.mjs qa/inference-timeout-zero.test.mjs
ℹ tests 25
ℹ pass 25
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 2785.4774

node --check core/account-leases.mjs
node --check qa/account-leases.test.mjs
git diff --check
(각각 exit 0, 출력 없음)
```

세 파일 반복 검증에서도 최종 후보 9회 연속 25/25를 확인했다. 루프 10회차도
PASS였으나 baseline 복원 probe와 시간 구간이 겹칠 수 있어 반복 증거에서 제외한다.
위 2785.4774ms 결과는 루프 종료와 candidate 복원 확인 후 별도로 실행한 최종값이다.

미검증: 다른 Node/OS 버전, 실제 운영 부하/배포, 모든 Windows 파일시스템 오류,
장기 스트레스. 제한된 반복 성공을 모든 경합이 제거되었다는 증명으로 삼지 않는다.
영구적인 권한 오류는 획득 false가 되며, 원인별 운영 진단 API 추가는 범위 밖이다.

## 커밋 인계

`git add core/account-leases.mjs qa/account-leases.test.mjs docs/qa/account-lease-windows-20260914.md`
와 `git commit -m "fix: retry Windows account lease cleanup contention"`를 실제 시도했으나
둘 다 공유 Git metadata의 `index.lock`: Permission denied로 실패했다.
권한 확장/우회는 하지 않았다. 세 변경 파일을 worktree에 보존했으며 AA autocommit
회수가 필요하다. HEAD는 여전히 c154e0b8733366136e43a05ca5b7db59d94d8278이며
이는 완료 커밋이 아닌 baseline이다. 신규 commit SHA 없음.
