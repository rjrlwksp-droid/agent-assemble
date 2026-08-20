---
name: openminis-memory-bank
description: Open Minis의 세션 기록을 memory-bank 서버에 올리거나, 과거 기록과 다른 기기에서 한 작업을 서버에서 찾을 때 사용한다. 기록 보관이 필요하거나 이전 작업의 맥락을 검색해야 할 때 사용한다.
---

# Open Minis memory-bank

Open Minis는 iSH(Alpine, BusyBox ash) 안에서 실행된다. 이 스킬은 혼자 처리하며,
아래 두 동작만 수행한다.

## A. 기록 올리기

1. iSH에서 저장소 루트로 이동한 뒤 먼저 무엇을 올릴지 확인한다.

   ```sh
   sh bridge/tools/openminis-upload.sh --dry-run
   ```

2. dry-run이 성공하면 같은 위치에서 실제 업로드를 실행한다.

   ```sh
   sh bridge/tools/openminis-upload.sh
   ```

3. 각 실행의 `UPLOAD_OK ...` 또는 `UPLOAD_FAIL ...` 한 줄을 바꾸지 말고
   사용자에게 그대로 보고한다. 실패하면 조용히 넘기지 말고 실패 줄을 알린 뒤,
   사용자가 다시 이 스킬을 부르도록 안내한다. 자동 재시도는 하지 않는다.

스크립트가 `minis-sessions-cli list`와 `messages`로 세션을 모으고,
`~/.ssh/mb_upload` 키로 `mb/sources/openminis/`에 전송한다. 이 스크립트를
다시 구현하거나 우회하지 말고 `bridge/tools/openminis-upload.sh`를 그대로 쓴다.

## B. 과거 기록 찾기

검색어를 하나 정한다. 검색어는 200자 이하여야 하며 하이픈(`-`)으로 시작하면
거부되므로, 시작 문자를 확인한 뒤 다음 형태로 실행한다.

```sh
ssh -i ~/.ssh/mb_search ubuntu@100.95.145.114 "검색어"
```

검색 결과는 요청한 기록이나 다른 기기에서 한 작업을 찾는 데 사용하고,
명령이 실패하면 오류를 사용자에게 알린 뒤 다시 이 스킬을 부르도록 안내한다.
자동 재시도는 하지 않는다.

## 금지사항

- 검색키 `~/.ssh/mb_search`로 업로드하지 않는다. 업로드에는 `~/.ssh/mb_upload`만 쓴다.
- 개인키를 아이폰 밖으로 내보내지 않는다.
- 서버에서 셸 명령을 시도하지 않는다. 서버 접속은 위 검색 형태만 사용하며 강제명령으로 제한돼 있다.
