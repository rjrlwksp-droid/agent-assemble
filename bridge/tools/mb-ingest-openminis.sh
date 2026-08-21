#!/bin/sh
# Ingest raw Open Minis JSON files into the memory-bank Open Minis source.

MB_ROOT=${MB_ROOT:-/home/ubuntu/mb}
MB_CONVERTER=${MB_CONVERTER:-$MB_ROOT/bin/openminis-to-jsonl.mjs}
MB_CLI=${MB_CLI:-$MB_ROOT/app/cli/memory-bank.js}
MB_CONFIG_DIR=${MB_CONFIG_DIR:-$MB_ROOT}
RAW_DIR=${RAW_DIR:-$MB_ROOT/sources/openminis}
# 색인기(getProjectsDir)와 sync(sync-cli.ts:171)는 ~/.claude/projects 를 하드코딩한다.
# agent-sources.json 을 읽는 getAgentSources() 는 호출자가 0개다 — 장식이다(2026-08-21 실측).
# 따라서 변환 결과는 반드시 <projects>/<프로젝트명>/ 에 놓아야 색인된다.
# sources/openminis/phone/ 에 놓았더니 색인이 24→24 로 전혀 늘지 않았다.
MB_PROJECTS_DIR=${MB_PROJECTS_DIR:-$HOME/.claude/projects}
PHONE_DIR=${PHONE_DIR:-$MB_PROJECTS_DIR/openminis}
PROCESSED_DIR=${PROCESSED_DIR:-$RAW_DIR/_processed}
NODE_BIN=${NODE_BIN:-node}

dry_run=false
case "$#" in
  0) ;;
  1)
    if [ "$1" = "--dry-run" ]; then
      dry_run=true
    else
      printf '%s\n' "Usage: $0 [--dry-run]" >&2
      exit 2
    fi
    ;;
  *)
    printf '%s\n' "Usage: $0 [--dry-run]" >&2
    exit 2
    ;;
esac

# Step 0: these checks are deliberately also run by --dry-run.
missing=false
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  printf '%s\n' "missing NODE_BIN: $NODE_BIN" >&2
  missing=true
fi
if [ ! -f "$MB_CONVERTER" ]; then
  printf '%s\n' "missing MB_CONVERTER: $MB_CONVERTER" >&2
  missing=true
fi
if [ ! -f "$MB_CLI" ]; then
  printf '%s\n' "missing MB_CLI: $MB_CLI" >&2
  missing=true
fi
if [ ! -d "$RAW_DIR" ]; then
  printf '%s\n' "missing RAW_DIR: $RAW_DIR" >&2
  missing=true
fi
if [ "$missing" = true ]; then
  exit 1
fi

if [ "$dry_run" = true ]; then
  printf '%s\n' "[계획] RAW_DIR 바로 밑의 *.json 개수를 확인한다: $RAW_DIR"
  printf '%s\n' "[계획] MEMORY_BANK_CONFIG_DIR=$MB_CONFIG_DIR \"$NODE_BIN\" \"$MB_CLI\" stats"
  printf '%s\n' "[계획] \"$NODE_BIN\" \"$MB_CONVERTER\" --in \"$RAW_DIR\" --out \"$PHONE_DIR\" --tz +09:00 --json"
  printf '%s\n' "[계획] PHONE_DIR 바로 밑의 *.jsonl 개수를 확인한다: $PHONE_DIR"
  printf '%s\n' "[계획] RAW_DIR 바로 밑의 처리한 *.json을 $PROCESSED_DIR 로 이동한다"
  printf '%s\n' "[계획] MEMORY_BANK_CONFIG_DIR=$MB_CONFIG_DIR \"$NODE_BIN\" \"$MB_CLI\" index --cleanup --no-summaries"
  printf '%s\n' "[계획] MEMORY_BANK_CONFIG_DIR=$MB_CONFIG_DIR \"$NODE_BIN\" \"$MB_CLI\" stats"
  exit 0
fi

raw_count=0
for raw_file in "$RAW_DIR"/*.json; do
  [ -f "$raw_file" ] || continue
  raw_count=$((raw_count + 1))
done

if [ "$raw_count" -eq 0 ]; then
  printf '%s\n' '올라온 것이 없다'
  exit 0
fi

extract_stat() {
  stat_label=$1
  stat_output=$2
  printf '%s\n' "$stat_output" | sed -n "s/^Total $stat_label:[[:space:]]*\\([0-9][0-9]*\\).*$/\\1/p" | sed -n '1p'
}

if ! before_stats=$(MEMORY_BANK_CONFIG_DIR="$MB_CONFIG_DIR" "$NODE_BIN" "$MB_CLI" stats 2>&1); then
  printf '%s\n' "$before_stats" >&2
  exit 1
fi
before_conversations=$(extract_stat Conversations "$before_stats")
before_exchanges=$(extract_stat Exchanges "$before_stats")
case "$before_conversations:$before_exchanges" in
  *[!0-9:]* | :* | *:)
    printf '%s\n' 'stats output is missing Total Conversations or Total Exchanges' >&2
    exit 1
    ;;
esac

if ! conversion_output=$("$NODE_BIN" "$MB_CONVERTER" --in "$RAW_DIR" --out "$PHONE_DIR" --tz +09:00 --json 2>&1); then
  printf '%s\n' "$conversion_output" >&2
  exit 1
fi
printf '%s\n' "$conversion_output"

jsonl_count=0
for jsonl_file in "$PHONE_DIR"/*.jsonl; do
  [ -f "$jsonl_file" ] || continue
  jsonl_count=$((jsonl_count + 1))
done
if [ "$jsonl_count" -eq 0 ]; then
  printf '%s\n' '변환 결과물이 없다' >&2
  exit 1
fi

if ! mkdir -p "$PROCESSED_DIR"; then
  printf '%s\n' "cannot create PROCESSED_DIR: $PROCESSED_DIR" >&2
  exit 1
fi
for raw_file in "$RAW_DIR"/*.json; do
  [ -f "$raw_file" ] || continue
  if ! mv "$raw_file" "$PROCESSED_DIR/"; then
    printf '%s\n' "cannot move raw file: $raw_file" >&2
    exit 1
  fi
done

if ! index_output=$(MEMORY_BANK_CONFIG_DIR="$MB_CONFIG_DIR" "$NODE_BIN" "$MB_CLI" index --cleanup --no-summaries 2>&1); then
  printf '%s\n' "$index_output" >&2
  exit 1
fi

if ! after_stats=$(MEMORY_BANK_CONFIG_DIR="$MB_CONFIG_DIR" "$NODE_BIN" "$MB_CLI" stats 2>&1); then
  printf '%s\n' "$after_stats" >&2
  exit 1
fi
after_conversations=$(extract_stat Conversations "$after_stats")
after_exchanges=$(extract_stat Exchanges "$after_stats")
case "$after_conversations:$after_exchanges" in
  *[!0-9:]* | :* | *:)
    printf '%s\n' 'stats output is missing Total Conversations or Total Exchanges' >&2
    exit 1
    ;;
esac

printf 'Conversations %s→%s, Exchanges %s→%s\n' \
  "$before_conversations" "$after_conversations" \
  "$before_exchanges" "$after_exchanges"
if [ "$after_conversations" -le "$before_conversations" ] && \
   [ "$after_exchanges" -le "$before_exchanges" ]; then
  printf '%s\n' '색인이 늘지 않았다' >&2
fi
