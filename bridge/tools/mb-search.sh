#!/bin/sh
# mb-search — authorized_keys 의 command= 로 강제 실행되는 검색 전용 진입점.
#
# 보안 경계다. 이 스크립트가 허용하는 것만 그 키로 가능하다.
#  - SSH_ORIGINAL_COMMAND 를 검색어로만 취급한다. 셸을 거치지 않고 node 인자로 직접 넘긴다.
#  - memory-bank 의 search 만 실행한다. 하위명령은 하드코딩이라 바꿀 수 없다.
#  - 하이픈으로 시작하는 입력은 거부한다. 이 CLI 는 -- 구분자를 지원하지 않아
#    (실측 확인) 옵션 주입을 막는 유일한 방법이 거부다.
#  - 입력 길이와 출력 줄수를 제한한다.
#
# PM 실측 검증 (2026-08-21):
#   "worktree; id" / "$(id)" / "`id`" / "&& id" / "| id" 전부 리터럴 검색어로 처리됨.
#   "sync" / "index --rebuild" 도 하위명령이 아니라 검색어가 됨.
set -eu

MB_APP="/home/ubuntu/mb/app"
MB_CFG="/home/ubuntu/mb"
MAX_QUERY_LEN=200
MAX_OUTPUT_LINES=120

Q="${SSH_ORIGINAL_COMMAND:-}"

if [ -z "$Q" ]; then
  echo "usage: ssh -i <key> ubuntu@<host> \"검색어\"" >&2
  exit 2
fi

if [ "${#Q}" -gt "$MAX_QUERY_LEN" ]; then
  echo "query too long (max ${MAX_QUERY_LEN})" >&2
  exit 2
fi

# 제어문자 제거.
Q=$(printf "%s" "$Q" | tr -d "\000-\037")

# 하이픈 시작 거부 — 옵션 주입 차단.
case "$Q" in
  -*) echo "query must not start with '-'" >&2; exit 2 ;;
esac

# exec 를 쓰지 않는다. 파이프 뒤에서는 exec 가 무의미하고
# 종료코드가 head 것으로 덮여 node 실패가 숨는다(실측 확인).
cd "$MB_APP"
if OUT=$(MEMORY_BANK_CONFIG_DIR="$MB_CFG" node cli/memory-bank.js search "$Q" 2>&1); then
  printf "%s\n" "$OUT" | head -n "$MAX_OUTPUT_LINES"
else
  RC=$?
  printf "%s\n" "$OUT" | head -n 20 >&2
  exit "$RC"
fi
