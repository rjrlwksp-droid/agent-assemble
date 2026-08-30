#!/usr/bin/env bash
# 하네스 개선 중 발생한 사고(N19~N26, G5, N1)를 능동 재현해 재발 여부를 확인한다.
# bench/run.mjs(게이트 포착)·integrity.sh(정적 상태)와 상보적 — 사고 조건을 실제로
# 만들었을 때 하네스가 올바로 대응하는지를 동적으로 잰다. PM 소유 검증 하네스.
# 주의: git 조작 테스트는 대상 파일만 add 한다(전체 add -A 는 미커밋 스위트를 삼킨다).
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

mk_tmp(){ node -e "const fs=require('fs'),os=require('os'),p=require('path');process.stdout.write(fs.mkdtempSync(os.tmpdir()+p.sep+'reg-').replace(/\\\\/g,'/'))"; }

TMPDIRS=()
mk_dirty_repo() {
  local d
  d=$(mk_tmp)
  git -C "$d" init -q
  printf x >"$d/f.txt"
  git -C "$d" add f.txt
  git -C "$d" -c user.email=a@b -c user.name=a commit -qm init
  printf y >>"$d/f.txt"
  TMPDIRS+=("$d")
  printf '%s' "$d"
}
mk_nongit_dir() {
  local d
  d=$(mk_tmp)
  TMPDIRS+=("$d")
  printf '%s' "$d"
}
cleanup() {
  for d in "${TMPDIRS[@]}"; do rm -rf "$d"; done
}
trap cleanup EXIT

P=0; F=0; XFAIL=0
ok()  { printf "  ✓ %-52s %s\n" "$1" "$2"; P=$((P+1)); }
bad() { printf "  ✗ %-52s %s\n" "$1" "$2"; F=$((F+1)); }
xf()  { printf "  ⚠ %-52s %s\n" "$1" "$2"; XFAIL=$((XFAIL+1)); }
HOOK="$ROOT/bridge/hooks"
SID="reg-$RANDOM$RANDOM"

echo "── N19 charter 오배송 ──"
r=$(node -e "import('./aa-impl.mjs').then(m=>{const p=m.composeCoderPrompt('ZZTASK');console.log(p.includes('AA Coder Charter')&&p.includes('ZZTASK')?'OK':'NO')})" 2>/dev/null | tail -1)
[ "$r" = "OK" ] && ok "composeCoderPrompt 가 charter+task 결합" "OK" || bad "charter 미결합" "$r"
inj=$(node -e "const c=require('./bridge/hooks/prompt-rules.json');console.log(Object.values(c.modes).filter(m=>(m.inject||[]).includes('charter')).length)")
[ "$inj" = "0" ] && ok "PM 라우터에 charter 주입 없음" "0모드" || bad "charter 가 PM 라우터에 여전" "${inj}모드"

echo "── N22 BOM fail-open ──"
S="$SID-bom"
R=$(mk_dirty_repo)
printf '\xef\xbb\xbf{"session_id":"%s","cwd":"%s","tool_name":"Bash","tool_input":{"command":"mkdir zz"},"tool_response":{"is_error":false}}' "$S" "$R" | node "$HOOK/post-tool-ledger.mjs" >/tmp/reg_bom 2>&1
grep -q "failed open" /tmp/reg_bom && bad "BOM 에 ledger fail-open" "재발" || ok "BOM ledger 정상 파싱" "no fail-open"
blk=$(printf '\xef\xbb\xbf{"session_id":"%s","cwd":"%s"}' "$S" "$R" | node "$HOOK/done-gate.mjs" | grep -c '"decision":"block"')
[ "$blk" = "1" ] && ok "BOM 붙어도 done-gate 차단 작동" "block" || bad "BOM 에 게이트 무력" "미차단"

echo "── G5 경로정규화 (MSYS /c/) ──"
S="$SID-path"
printf '{"session_id":"%s","cwd":"%s","tool_name":"Edit","tool_input":{"file_path":"%s/bench/route-check.mjs"}}' "$S" "$ROOT" "$ROOT" | node "$HOOK/post-tool-ledger.mjs" >/dev/null
printf '{"session_id":"%s","cwd":"%s","tool_name":"Bash","tool_input":{"command":"node --check %s/bench/route-check.mjs"},"tool_response":{"is_error":false}}' "$S" "$ROOT" "$ROOT" | node "$HOOK/post-tool-ledger.mjs" >/dev/null
cov=$(printf '{"session_id":"%s","cwd":"%s"}' "$S" "$ROOT" | node "$HOOK/done-gate.mjs" | grep -c "no successful covering")
[ "$cov" = "0" ] && ok "MSYS 경로 검증 커버 인정" "통과" || bad "MSYS 경로 미커버" "재발"

echo "── N14 done-gate 순서검사 ──"
S="$SID-ord"
R=$(mk_dirty_repo)
printf '{"session_id":"%s","cwd":"%s","tool_name":"Bash","tool_input":{"command":"rm -rf zzx"},"tool_response":{"is_error":false}}' "$S" "$R" | node "$HOOK/post-tool-ledger.mjs" >/dev/null
blk=$(printf '{"session_id":"%s","cwd":"%s"}' "$S" "$R" | node "$HOOK/done-gate.mjs" | grep -c '"decision":"block"')
[ "$blk" = "1" ] && ok "상태변경 뒤 무검증 → 차단" "block" || bad "순서검사 미작동" "미차단"

S="$SID-ord-edit"
R=$(mk_dirty_repo)
printf 'console.log(1);' > "$R/app.mjs"
git -C "$R" add app.mjs
git -C "$R" -c user.email=a@b -c user.name=a commit -qm add
printf 'console.log(2);' >> "$R/app.mjs"
printf '{"session_id":"%s","cwd":"%s","tool_name":"Edit","tool_input":{"file_path":"%s/app.mjs"},"tool_response":{"is_error":false}}' "$S" "$R" "$R" | node "$HOOK/post-tool-ledger.mjs" >/dev/null
blk=$(printf '{"session_id":"%s","cwd":"%s"}' "$S" "$R" | node "$HOOK/done-gate.mjs" | grep -c '"decision":"block"')
[ "$blk" = "1" ] && ok "Edit 상태변경 뒤 무검증 → 차단" "block" || bad "Edit 순서검사 미작동" "미차단"

echo "── N24 squash 우회 차단 ──"
SQ_DIR=$(mk_tmp)
TMPDIRS+=("$SQ_DIR")
SQ="$SQ_DIR/repo"
git clone --local --no-hardlinks "$ROOT" "$SQ" 2>/dev/null
git -C "$SQ" config core.hooksPath bridge/githooks
git -C "$SQ" config user.email e1@local
git -C "$SQ" config user.name e1
B=$(git -C "$SQ" rev-parse --abbrev-ref HEAD)
git -C "$SQ" checkout -q -b regzz-sq 2>/dev/null
echo "// reg" >> "$SQ/bridge/hooks/frozen-guard.mjs"
git -C "$SQ" add bridge/hooks/frozen-guard.mjs
PROTECTED_PATHS_OFF=1 git -C "$SQ" commit -q -m "reg protected"
git -C "$SQ" checkout -q "$B"
git -C "$SQ" merge --squash --ff regzz-sq >/dev/null 2>&1
git -C "$SQ" commit -q -m "reg squash" >/tmp/reg_sq 2>&1; sqrc=$?
[ "$sqrc" != "0" ] && ok "squash 로 보호경로 커밋 차단" "exit≠0" || bad "squash 우회 재발" "커밋됨"

echo "── N1 pm-write-guard ──"
blk=$(printf '{"tool_name":"Write","cwd":"%s","tool_input":{"file_path":"%s/zznew.mjs","content":"x"}}' "$ROOT" "$ROOT" | node "$HOOK/pm-write-guard.mjs" | grep -c 'deny\|block')
[ "$blk" -ge 1 ] && ok "PM 새 소스 쓰기 차단" "deny" || bad "pm-write-guard 무력" "통과"

echo "── N26 done-gate 문자열 오분류 (미해결 추적) ──"
S="$SID-n26"
R=$(mk_dirty_repo)
printf '{"session_id":"%s","cwd":"%s","tool_name":"Bash","tool_input":{"command":"node bridge/incidents/cli.mjs add --evidence \\"git merge 재현\\""},"tool_response":{"is_error":false}}' "$S" "$R" | node "$HOOK/post-tool-ledger.mjs" >/dev/null
blk=$(printf '{"session_id":"%s","cwd":"%s"}' "$S" "$R" | node "$HOOK/done-gate.mjs" | grep -c '"decision":"block"')
[ "$blk" = "0" ] && ok "인용된 git merge 를 상태변경으로 안 셈" "정상" || xf "N26 인용 명령 오분류 재현됨" "미해결"

echo "── N34 non-git 상태변경 순서검사 면제 ──"
S="$SID-n34"
D=$(mk_nongit_dir)
printf '{"session_id":"%s","cwd":"%s","tool_name":"Bash","tool_input":{"command":"mkdir foo"},"tool_response":{"is_error":false}}' "$S" "$D" | node "$HOOK/post-tool-ledger.mjs" >/dev/null
blk=$(printf '{"session_id":"%s","cwd":"%s"}' "$S" "$D" | node "$HOOK/done-gate.mjs" | grep -c '"decision":"block"')
[ "$blk" = "0" ] && ok "비-git 상태변경 뒤 순서검사 면제" "정상" || bad "비-git 순서검사 오탐" "block"

echo
echo "════ 회귀 PASS $P / FAIL $F / 미해결추적 $XFAIL ════"
exit $F
