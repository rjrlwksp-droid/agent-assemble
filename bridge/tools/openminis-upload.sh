#!/bin/sh
# Open Minis Upload Script for iSH (Alpine / BusyBox ash)
#
# Assumptions:
# 1. Runs inside iSH (Alpine Linux, BusyBox ash shell).
# 2. `minis-sessions-cli` is installed and available in PATH.
# 3. SSH key exists at ~/.ssh/mb_upload for authentication.
# 4. Remote server is ubuntu@100.95.145.114 with internal-sftp restricted access.
# 5. Remote target directory is mb/sources/openminis/.
# 6. Upload state is saved in ~/.mb-upload-state.
#
# Usage:
#   sh bridge/tools/openminis-upload.sh [--dry-run]
#
# Output format:
#   UPLOAD_OK sessions=<n> files=<n>
#   or
#   UPLOAD_FAIL reason=<one-line>

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run)
      DRY_RUN=1
      ;;
  esac
done

STATE_FILE="$HOME/.mb-upload-state"
TMP_DIR=$(mktemp -d /tmp/openminis-upload.XXXXXX)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

LAST_DATE=""
if [ -f "$STATE_FILE" ]; then
  LAST_DATE=$(head -n 1 "$STATE_FILE" 2>/dev/null)
  case "$LAST_DATE" in
    [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;;
    *) LAST_DATE="" ;;
  esac
fi

LIST_JSON="$TMP_DIR/list.json"
if [ -n "$LAST_DATE" ]; then
  if ! minis-sessions-cli list --start "$LAST_DATE" --limit 100 > "$LIST_JSON" 2>/dev/null; then
    echo "UPLOAD_FAIL reason=minis-sessions-cli list command failed"
    exit 1
  fi
else
  if ! minis-sessions-cli list --limit 100 > "$LIST_JSON" 2>/dev/null; then
    echo "UPLOAD_FAIL reason=minis-sessions-cli list command failed"
    exit 1
  fi
fi

if [ ! -s "$LIST_JSON" ]; then
  echo "UPLOAD_FAIL reason=minis-sessions-cli list returned empty output"
  exit 1
fi

CANDIDATES="$TMP_DIR/candidates.txt"
grep -o '"session_id"[ 	]*:[ 	]*"[^"]*"' "$LIST_JSON" 2>/dev/null | sed 's/.*:[ 	]*"//;s/"$//' > "$CANDIDATES" || true

TARGETS="$TMP_DIR/targets.txt"
: > "$TARGETS"

if [ -s "$CANDIDATES" ]; then
  while IFS= read -r SESS || [ -n "$SESS" ]; do
    [ -z "$SESS" ] && continue
    if [ -f "$STATE_FILE" ] && tail -n +2 "$STATE_FILE" 2>/dev/null | grep -q "^${SESS}$"; then
      continue
    fi
    echo "$SESS" >> "$TARGETS"
  done < "$CANDIDATES"
fi

if [ ! -s "$TARGETS" ]; then
  echo "UPLOAD_OK sessions=0 files=0"
  exit 0
fi

STAGING_DIR="$TMP_DIR/staging"
mkdir -p "$STAGING_DIR"

SESS_TO_UPLOAD="$TMP_DIR/sessions_to_upload.txt"
: > "$SESS_TO_UPLOAD"

TOTAL_FILES=0

while IFS= read -r SESS || [ -n "$SESS" ]; do
  [ -z "$SESS" ] && continue

  OFFSET=0
  TOTAL=0
  SESS_FILE_COUNT=0
  SESS_SUCCESS=1

  while :; do
    MSG_FILE="$STAGING_DIR/${SESS}.${OFFSET}.json"
    if ! minis-sessions-cli messages --id "$SESS" --full --limit 100 --offset "$OFFSET" > "$MSG_FILE" 2>/dev/null; then
      SESS_SUCCESS=0
      break
    fi

    if [ ! -s "$MSG_FILE" ]; then
      SESS_SUCCESS=0
      break
    fi

    TOTAL_VAL=$(grep -o '"total"[ 	]*:[ 	]*[0-9]*' "$MSG_FILE" 2>/dev/null | sed 's/.*:[ 	]*//')
    if [ -z "$TOTAL_VAL" ]; then
      TOTAL_VAL=0
    fi

    TOTAL="$TOTAL_VAL"
    SESS_FILE_COUNT=$((SESS_FILE_COUNT + 1))
    OFFSET=$((OFFSET + 100))

    if [ "$OFFSET" -ge "$TOTAL" ]; then
      break
    fi
  done

  if [ "$SESS_SUCCESS" -eq 1 ] && [ "$SESS_FILE_COUNT" -gt 0 ]; then
    echo "$SESS" >> "$SESS_TO_UPLOAD"
    TOTAL_FILES=$((TOTAL_FILES + SESS_FILE_COUNT))
  else
    rm -f "$STAGING_DIR/${SESS}."*.json
  fi
done < "$TARGETS"

TOTAL_SESSIONS=0
if [ -s "$SESS_TO_UPLOAD" ]; then
  TOTAL_SESSIONS=$(wc -l < "$SESS_TO_UPLOAD" | tr -d ' ')
fi

if [ "$TOTAL_SESSIONS" -eq 0 ]; then
  echo "UPLOAD_OK sessions=0 files=0"
  exit 0
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "UPLOAD_OK sessions=$TOTAL_SESSIONS files=$TOTAL_FILES"
  exit 0
fi

BATCH_FILE="$TMP_DIR/sftp_batch.txt"
echo "cd mb/sources/openminis" > "$BATCH_FILE"

for f in "$STAGING_DIR"/*.json; do
  [ -f "$f" ] || continue
  echo "put \"$f\"" >> "$BATCH_FILE"
done

KEY_FILE="$HOME/.ssh/mb_upload"
RETRY_COUNT=0
MAX_RETRIES=3
TRANSFER_OK=0

while [ "$RETRY_COUNT" -lt "$MAX_RETRIES" ]; do
  RETRY_COUNT=$((RETRY_COUNT + 1))
  if sftp -o StrictHostKeyChecking=no -i "$KEY_FILE" -b "$BATCH_FILE" ubuntu@100.95.145.114 >/dev/null 2>&1; then
    TRANSFER_OK=1
    break
  fi
  if [ "$RETRY_COUNT" -lt "$MAX_RETRIES" ]; then
    sleep 5
  fi
done

if [ "$TRANSFER_OK" -ne 1 ]; then
  echo "UPLOAD_FAIL reason=sftp upload failed after 3 retries"
  exit 1
fi

TODAY=$(date +%Y-%m-%d)
TMP_STATE="$TMP_DIR/new_state"
printf "%s\n" "$TODAY" > "$TMP_STATE"

if [ -f "$STATE_FILE" ]; then
  tail -n +2 "$STATE_FILE" 2>/dev/null >> "$TMP_STATE"
fi

cat "$SESS_TO_UPLOAD" >> "$TMP_STATE"
mv "$TMP_STATE" "$STATE_FILE"

echo "UPLOAD_OK sessions=$TOTAL_SESSIONS files=$TOTAL_FILES"
exit 0
