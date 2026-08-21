#!/bin/sh
# Phone Memory Bank Bootstrap Script for iSH (Alpine / BusyBox ash)
#
# Usage:
#   sh bridge/tools/phone-mb-bootstrap.sh [--dry-run]
#

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run)
      DRY_RUN=1
      ;;
  esac
done

OM_SKILL_DIR="${OM_SKILL_DIR:-$HOME/openminis/skills/openminis-memory-bank}"
OM_BIN_DIR="${OM_BIN_DIR:-$HOME/openminis/bin}"
UPLOAD_KEY="${UPLOAD_KEY:-}"
if [ -z "$UPLOAD_KEY" ]; then
  for k in "$HOME/.ssh/mb_upload" "$HOME/.ssh/openminis_upload"; do
    if [ -f "$k" ]; then UPLOAD_KEY="$k"; break; fi
  done
fi
SEARCH_KEY="$HOME/.ssh/mb_search_key"
REMOTE_HOST="ubuntu@100.95.145.114"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[1/5] ed25519 SSH 키 생성 (건너뜀 조건: $SEARCH_KEY 존재시): ssh-keygen -t ed25519 -N \"\" -f $SEARCH_KEY"
  echo "[2/5] sftp put (최대 3회 재시도): $SEARCH_KEY.pub -> /home/ubuntu/mb/inbox/mb_search_key.pub (인증키: $UPLOAD_KEY)"
  echo "[3/5] sftp get (최대 3회 재시도): /home/ubuntu/mb/outbox/SKILL.md -> $OM_SKILL_DIR/SKILL.md, /home/ubuntu/mb/outbox/openminis-upload.sh -> $OM_BIN_DIR/openminis-upload.sh (chmod +x)"
  echo "  실제 반영 경로: OM_SKILL_DIR=$OM_SKILL_DIR, OM_BIN_DIR=$OM_BIN_DIR"
  echo "[4/5] PM 이 오라클 authorized_keys 에 이 공개키를 등록해야 mb_search 가 열린다"
  echo "[5/5] ssh -i ~/.ssh/mb_search_key ubuntu@100.95.145.114 \"테스트 검색어\""
  exit 0
fi

# 업로드 키 사전검사 — 없으면 무엇이 있는지 보여주고 멈춘다.
if [ -z "$UPLOAD_KEY" ] || [ ! -f "$UPLOAD_KEY" ]; then
  echo "BOOTSTRAP_FAIL reason=업로드용 개인키를 찾지 못했다"
  echo "  찾아본 곳: $HOME/.ssh/mb_upload, $HOME/.ssh/openminis_upload"
  echo "  $HOME/.ssh 안의 파일:"
  ls -1 "$HOME/.ssh" 2>/dev/null || echo "    (디렉터리 없음)"
  echo "  다른 이름이면: UPLOAD_KEY=$HOME/.ssh/<이름> sh $0"
  exit 1
fi

# Step 1: SSH key generation (idempotent)
echo "[1/5] SSH 키 확인 및 생성 ($SEARCH_KEY)..."
if [ -f "$SEARCH_KEY" ]; then
  echo "  $SEARCH_KEY 키가 이미 존재하므로 건너뜁니다."
else
  mkdir -p "$HOME/.ssh"
  chmod 700 "$HOME/.ssh"
  if ! ssh-keygen -t ed25519 -N "" -f "$SEARCH_KEY"; then
    echo "BOOTSTRAP_FAIL reason=ssh-keygen failed"
    exit 1
  fi
  echo "  ed25519 키 생성 완료."
fi

if [ ! -f "${SEARCH_KEY}.pub" ]; then
  echo "BOOTSTRAP_FAIL reason=public key ${SEARCH_KEY}.pub not found"
  exit 1
fi

mkdir -p "$OM_SKILL_DIR"
mkdir -p "$OM_BIN_DIR"

TMP_DIR=$(mktemp -d /tmp/phone-mb-bootstrap.XXXXXX)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

# Step 2: SFTP upload key (put) - Core purpose
echo "[2/5] sftp 로 공개키 전송 (${SEARCH_KEY}.pub -> /home/ubuntu/mb/inbox/mb_search_key.pub)..."
PUT_BATCH="$TMP_DIR/sftp_put_batch.txt"
cat << EOF > "$PUT_BATCH"
put "${SEARCH_KEY}.pub" "/home/ubuntu/mb/inbox/mb_search_key.pub"
EOF

PUT_ERR_LOG="$TMP_DIR/sftp_put_err.log"
RETRY_COUNT=0
MAX_RETRIES=3
PUT_OK=0

while [ "$RETRY_COUNT" -lt "$MAX_RETRIES" ]; do
  RETRY_COUNT=$((RETRY_COUNT + 1))
  if sftp -o StrictHostKeyChecking=no -i "$UPLOAD_KEY" -b "$PUT_BATCH" "$REMOTE_HOST" >/dev/null 2>"$PUT_ERR_LOG"; then
    PUT_OK=1
    break
  fi
  if [ "$RETRY_COUNT" -lt "$MAX_RETRIES" ]; then
    sleep 5
  fi
done

if [ "$PUT_OK" -ne 1 ]; then
  echo "BOOTSTRAP_FAIL reason=sftp put failed after 3 retries"
  if [ -s "$PUT_ERR_LOG" ]; then
    cat "$PUT_ERR_LOG"
  fi
  exit 1
fi

# Step 3: SFTP receive skill & upload script (get) - Secondary purpose
echo "[3/5] sftp 로 스킬 및 업로드 스크립트 수령..."
GET_BATCH="$TMP_DIR/sftp_get_batch.txt"
cat << EOF > "$GET_BATCH"
get "/home/ubuntu/mb/outbox/SKILL.md" "${OM_SKILL_DIR}/SKILL.md"
get "/home/ubuntu/mb/outbox/openminis-upload.sh" "${OM_BIN_DIR}/openminis-upload.sh"
EOF

GET_ERR_LOG="$TMP_DIR/sftp_get_err.log"
RETRY_COUNT=0
GET_OK=0

while [ "$RETRY_COUNT" -lt "$MAX_RETRIES" ]; do
  RETRY_COUNT=$((RETRY_COUNT + 1))
  if sftp -o StrictHostKeyChecking=no -i "$UPLOAD_KEY" -b "$GET_BATCH" "$REMOTE_HOST" >/dev/null 2>"$GET_ERR_LOG"; then
    GET_OK=1
    break
  fi
  if [ "$RETRY_COUNT" -lt "$MAX_RETRIES" ]; then
    sleep 5
  fi
done

if [ "$GET_OK" -ne 1 ]; then
  echo "[WARNING] sftp get 실패 (3회 재시도 초과): 수령하지 못한 파일 (SKILL.md, openminis-upload.sh)"
  if [ -s "$GET_ERR_LOG" ]; then
    cat "$GET_ERR_LOG"
  fi
else
  chmod +x "${OM_BIN_DIR}/openminis-upload.sh" 2>/dev/null || true
  echo "  실제 파일 저장 경로:"
  echo "    OM_SKILL_DIR: ${OM_SKILL_DIR}/SKILL.md"
  echo "    OM_BIN_DIR:   ${OM_BIN_DIR}/openminis-upload.sh"
fi

# Step 4: Instructions for PM registration
echo "[4/5] PM 이 오라클 authorized_keys 에 이 공개키를 등록해야 mb_search 가 열린다"

# Step 5: Verification command output
echo "[5/5] 등록 후 검증 명령:"
echo "ssh -i ~/.ssh/mb_search_key ubuntu@100.95.145.114 \"테스트 검색어\""

exit 0
