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
UPLOAD_KEY="${UPLOAD_KEY:-$HOME/.ssh/openminis_upload}"
SEARCH_KEY="$HOME/.ssh/mb_search_key"
REMOTE_HOST="ubuntu@100.95.145.114"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[1/5] ed25519 SSH 키 생성 (건너뜀 조건: $SEARCH_KEY 존재시): ssh-keygen -t ed25519 -N \"\" -f $SEARCH_KEY"
  echo "[2/5] sftp put: $SEARCH_KEY.pub -> /home/ubuntu/mb/inbox/mb_search_key.pub (인증키: $UPLOAD_KEY)"
  echo "[3/5] sftp get: /home/ubuntu/mb/outbox/SKILL.md -> $OM_SKILL_DIR/SKILL.md"
  echo "[3/5] sftp get: /home/ubuntu/mb/outbox/openminis-upload.sh -> $OM_BIN_DIR/openminis-upload.sh (chmod +x)"
  echo "  실제 반영 경로: OM_SKILL_DIR=$OM_SKILL_DIR, OM_BIN_DIR=$OM_BIN_DIR"
  echo "[4/5] PM 이 오라클 authorized_keys 에 이 공개키를 등록해야 mb_search 가 열린다"
  echo "[5/5] ssh -i ~/.ssh/mb_search_key ubuntu@100.95.145.114 \"테스트 검색어\""
  exit 0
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

# Step 2 & 3: SFTP upload key & receive skill / upload script
echo "[2/5] sftp 로 공개키 전송 준비 (${SEARCH_KEY}.pub -> /home/ubuntu/mb/inbox/mb_search_key.pub)..."
echo "[3/5] sftp 로 스킬 및 업로드 스크립트 수령..."

mkdir -p "$OM_SKILL_DIR"
mkdir -p "$OM_BIN_DIR"

TMP_DIR=$(mktemp -d /tmp/phone-mb-bootstrap.XXXXXX)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

BATCH_FILE="$TMP_DIR/sftp_batch.txt"
cat << EOF > "$BATCH_FILE"
put "${SEARCH_KEY}.pub" "/home/ubuntu/mb/inbox/mb_search_key.pub"
get "/home/ubuntu/mb/outbox/SKILL.md" "${OM_SKILL_DIR}/SKILL.md"
get "/home/ubuntu/mb/outbox/openminis-upload.sh" "${OM_BIN_DIR}/openminis-upload.sh"
EOF

RETRY_COUNT=0
MAX_RETRIES=3
TRANSFER_OK=0

while [ "$RETRY_COUNT" -lt "$MAX_RETRIES" ]; do
  RETRY_COUNT=$((RETRY_COUNT + 1))
  if sftp -o StrictHostKeyChecking=no -i "$UPLOAD_KEY" -b "$BATCH_FILE" "$REMOTE_HOST" >/dev/null 2>&1; then
    TRANSFER_OK=1
    break
  fi
  if [ "$RETRY_COUNT" -lt "$MAX_RETRIES" ]; then
    sleep 5
  fi
done

if [ "$TRANSFER_OK" -ne 1 ]; then
  echo "BOOTSTRAP_FAIL reason=sftp transfer failed after 3 retries"
  exit 1
fi

chmod +x "${OM_BIN_DIR}/openminis-upload.sh" 2>/dev/null || true

echo "  실제 파일 저장 경로:"
echo "    OM_SKILL_DIR: ${OM_SKILL_DIR}/SKILL.md"
echo "    OM_BIN_DIR:   ${OM_BIN_DIR}/openminis-upload.sh"

# Step 4: Instructions for PM registration
echo "[4/5] PM 이 오라클 authorized_keys 에 이 공개키를 등록해야 mb_search 가 열린다"

# Step 5: Verification command output
echo "[5/5] 등록 후 검증 명령:"
echo "ssh -i ~/.ssh/mb_search_key ubuntu@100.95.145.114 \"테스트 검색어\""

exit 0
