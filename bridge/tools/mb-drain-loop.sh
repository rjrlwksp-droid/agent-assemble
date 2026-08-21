#!/bin/sh
# 일회성 드레인 드라이버 (PM 작성, 운영용).
# 남은 세션이 0 이 되면 정상 종료. 한 라운드에서 진척이 없으면 exit 1 로 멈춘다.
DB=/home/ubuntu/mb/conversation-index/db.sqlite
cd /home/ubuntu/mb/app || exit 1

q() { node -e "const d=require('better-sqlite3')('$DB',{readonly:true});console.log($1)"; }
DONE() { q "d.prepare('SELECT count(*) c FROM extraction_log').get().c"; }
LEFT() { q "d.prepare('SELECT count(DISTINCT session_id) c FROM exchanges').get().c - d.prepare('SELECT count(*) c FROM extraction_log').get().c"; }
FACTS() { q "d.prepare('SELECT count(*) c FROM facts').get().c"; }

ROUND=0
while [ "$(LEFT)" -gt 0 ]; do
  ROUND=$((ROUND+1))
  B=$(DONE)
  echo "[round $ROUND] start done=$B left=$(LEFT) facts=$(FACTS) $(date -Is)"
  env -u ANTHROPIC_API_KEY -u ANTHROPIC_BASE_URL \
      MEMORY_BANK_CONFIG_DIR=/home/ubuntu/mb \
      MEMORY_BANK_API_BASE_URL=http://127.0.0.1:8787 \
      MEMORY_BANK_API_TOKEN=dummy \
      MEMORY_BANK_SKIP_AGENT_SDK=1 \
      BACKFILL_CONCURRENCY=8 \
      node scripts/backfill-extract-worker.js --max 200 2>&1 | tail -2
  A=$(DONE)
  echo "[round $ROUND] end done=$A (+$((A-B))) left=$(LEFT) facts=$(FACTS)"
  if [ "$A" -le "$B" ]; then echo "NO_PROGRESS — abort"; exit 1; fi
done
echo "DRAIN_COMPLETE done=$(DONE) facts=$(FACTS) $(date -Is)"
