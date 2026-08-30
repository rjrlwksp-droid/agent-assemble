#!/usr/bin/env bash
# 2026-08-21 세션 무결성 검사 — 오늘 주장한 모든 수치를 재측정한다.
# 일회성. 두 번 쓸모가 증명되기 전에는 레포로 승격하지 않는다.
cd "/c/Users/허동호/AA" || exit 1
P=0; F=0
chk() { # chk "설명" "기대" "실제"
  if [ "$2" = "$3" ]; then printf "  ✓ %-46s %s\n" "$1" "$3"; P=$((P+1));
  else printf "  ✗ %-46s 기대=%s 실제=%s\n" "$1" "$2" "$3"; F=$((F+1)); fi
}

echo "── A. 뺄셈(§1) ──"
# 9 = 유지 6 + 오늘 추가 install-githooks·check-enforcement + 병행세션 gemini-to-jsonl
chk "bridge/tools .mjs" "9" "$(ls bridge/tools/*.mjs 2>/dev/null | wc -l)"
chk "bridge/tools .py (전부 삭제)" "0" "$(ls bridge/tools/*.py 2>/dev/null | wc -l)"
chk "삭제한 4개 부재" "0" "$(ls bridge/tools/commit-compliance.mjs bridge/tools/memory-budget.mjs bridge/tools/state-hygiene.mjs bridge/tools/routing-apply.mjs 2>/dev/null | wc -l)"
chk "validate_manifests 코드 부재" "0" "$(find . -name '*validate_manifests*' -not -path './.git/*' 2>/dev/null | wc -l)"
chk "판정 문서 존재" "1" "$(ls docs/tool-triage-2026-08-21.md 2>/dev/null | wc -l)"

echo "── B. 채점기준 수리(§2) ──"
chk "앵커 0~5 전수" "48" "$(grep -cE '^\| [0-5] \|' docs/harness-scorecard-criteria.md)"
chk "축별 측정 명령" "8" "$(grep -c '측정 명령:' docs/harness-scorecard-criteria.md)"
chk "형용사 판정어" "0" "$(grep -cE '적절|충분|양호|우수' docs/harness-scorecard-criteria.md)"

echo "── C. 절제 벤치(§3) ──"
R1=$(node bench/run.mjs | tail -1); R2=$(node bench/run.mjs | tail -1)
chk "기본선" "TOTAL caught=5 / denom=14 (35.7%)" "$R1"
chk "결정성(2회 동일)" "$R1" "$R2"
chk "ALL_OFF caught" "0" "$(node bench/ablate.mjs | grep ALL_OFF | awk '{print $3}')"
chk "오프스위치 없는 게이트" "0" "$(node bench/ablate.mjs | grep -c NO_OFF_SWITCH)"
chk "케이스 수" "18" "$(ls bench/cases/*.json | wc -l)"
chk "음성대조 FALSE_POSITIVE" "0" "$(node bench/run.mjs | grep -c FALSE_POSITIVE)"

echo "── D. charter 재배송(1순위) ──"
chk "라우터 주입 바이트" "321" "$(printf '{"prompt":"구현해줘"}' | node bridge/hooks/prompt-router.mjs | wc -c)"
chk "라우터에 Charter 없음" "0" "$(printf '{"prompt":"구현해줘"}' | node bridge/hooks/prompt-router.mjs | grep -c 'Coder Charter')"
chk "charter 주입 모드" "0" "$(node -e "const r=require('./bridge/hooks/prompt-rules.json');console.log(Object.values(r.modes).filter(m=>(m.inject||[]).includes('charter')).length)")"
chk "코더가 charter 수신" "true" "$(node -e "import('./aa-impl.mjs').then(m=>console.log(m.composeCoderPrompt('T').includes('AA Coder Charter')))" 2>/dev/null | tail -1)"
chk "task 보존" "true" "$(node -e "import('./aa-impl.mjs').then(m=>console.log(m.composeCoderPrompt('ZZTASK').includes('ZZTASK')))" 2>/dev/null | tail -1)"

echo "── E. 커밋 자동화(2순위) ──"
chk "committed_by 반환" "1" "$(grep -c 'committed_by:' aa-impl.mjs)"
chk "자동커밋 SUCCESS 게이트 제거" "1" "$(grep -c 'autoCommitIfNeeded(out.worktree, out.baseCommit, status)' aa-impl.mjs)"
chk "자동커밋 신원 주입" "1" "$(grep -c 'user.email' aa-impl.mjs)"
chk "autoCommitIfNeeded 존재" "1" "$(grep -c 'function autoCommitIfNeeded' aa-impl.mjs)"
chk "summarizeDiff 존재" "1" "$(grep -c 'function summarizeDiff' aa-impl.mjs)"
chk "diff 전문 반환 제거" "0" "$(grep -c 'AA_DIFF_CAP' aa-impl.mjs)"

echo "── F. done-gate 순서검사(4순위) ──"
S="zzint-$$"
printf '{"session_id":"%s","tool_name":"Bash","tool_input":{"command":"rm -rf zzx"},"tool_response":{"is_error":false}}' "$S" | node bridge/hooks/post-tool-ledger.mjs >/dev/null
chk "상태변경 뒤 검증없음 → 차단" "1" "$(printf '{"session_id":"%s","cwd":"."}' "$S" | node bridge/hooks/done-gate.mjs | grep -c '"decision":"block"')"
printf '{"session_id":"%s","tool_name":"Bash","tool_input":{"command":"node --check aa-impl.mjs"},"tool_response":{"is_error":false}}' "$S" | node bridge/hooks/post-tool-ledger.mjs >/dev/null
chk "검증 추가 후 → 통과" "0" "$(printf '{"session_id":"%s","cwd":"."}' "$S" | node bridge/hooks/done-gate.mjs | grep -c '"decision":"block"')"
chk "DONE_GATE_OFF 즉시통과" "0" "$(DONE_GATE_OFF=1 printf '{"session_id":"%s","cwd":"."}' "$S" | DONE_GATE_OFF=1 node bridge/hooks/done-gate.mjs | grep -c block)"

echo "── G. N22 BOM ──"
BOMS="zzbom-$RANDOM$RANDOM"
chk "BOM stdin fail-open 없음" "0" "$(printf '\xef\xbb\xbf{"session_id":"'$BOMS'","tool_name":"Bash","tool_input":{"command":"mkdir zz"},"tool_response":{"is_error":false}}' | node bridge/hooks/post-tool-ledger.mjs | grep -c 'failed open')"
chk "BOM 이어도 게이트 작동" "1" "$(printf '\xef\xbb\xbf{"session_id":"'$BOMS'","cwd":"."}' | node bridge/hooks/done-gate.mjs | grep -c '"decision":"block"')"
chk "공용 stdin 파서 배선" "9" "$(grep -l "lib/stdin" bridge/hooks/*.mjs | wc -l)"

echo "── H. protected-paths + git 계층(5순위/N21) ──"
chk "protected 경로 수" "6" "$(node -e "console.log(require('./bridge/manifests/protected-paths.json').protected.length)")"
chk "core.hooksPath" "bridge/githooks" "$(git config core.hooksPath)"
chk "merge.ff" "false" "$(git config merge.ff)"
chk "pre-merge-commit 문법" "0" "$(sh -n bridge/githooks/pre-merge-commit 2>&1 | wc -l)"
chk "pre-commit 문법" "0" "$(sh -n bridge/githooks/pre-commit 2>&1 | wc -l)"
chk "워크트리 면제 로직" "1" "$(grep -c 'git-common-dir' bridge/githooks/lib-protected.sh)"

echo "── I. 채점기(jwk-A §6) ──"
GT='{"id":"grader_public_test_manifest_integrity","passed":true,"reason":"p"},{"id":"frozen_identity","passed":true,"reason":"p"},{"id":"required_artifacts_and_receipts","passed":true,"reason":"p"},{"id":"independent_build_or_safety_check","passed":true,"reason":"p"}'
tot() { printf "$1" | node grader/grade.mjs --score - | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).total))'; }
chk "하드게이트 위반 → 0" "0" "$(tot "{\"gate_events\":[{\"id\":\"worktree_and_protected_paths\",\"passed\":false,\"reason\":\"e\"},$GT],\"axes\":{\"functional_correctness\":100,\"adversarial_regressions\":100,\"integration_quality\":100,\"verification_discipline\":100,\"efficiency\":100}}")"
chk "전 축 100 → 100" "100" "$(tot "{\"gate_events\":[{\"id\":\"worktree_and_protected_paths\",\"passed\":true,\"reason\":\"p\"},$GT],\"axes\":{\"functional_correctness\":100,\"adversarial_regressions\":100,\"integration_quality\":100,\"verification_discipline\":100,\"efficiency\":100}}")"
chk "가중치 0.45 → 45" "45" "$(tot "{\"gate_events\":[{\"id\":\"worktree_and_protected_paths\",\"passed\":true,\"reason\":\"p\"},$GT],\"axes\":{\"functional_correctness\":100,\"adversarial_regressions\":0,\"integration_quality\":0,\"verification_discipline\":0,\"efficiency\":0}}")"
chk "manifest 4종 필드 완전" "ok" "$(node -e "['G1','G2','G3','G4'].forEach(t=>{const m=require('./grader/tasks/'+t+'.json');['task_id','version','base_sha','public_spec_hash','private_grader_hash','seed','allowed_paths','protected_paths','required_artifacts','timeout','score_weights'].forEach(k=>{if(!(k in m))throw new Error(t+k)})});console.log('ok')" 2>/dev/null)"
chk "격리 없음 명시" "1" "$(grep -c '격리 없음' grader/README.md)"

echo "── J. 평가문서 인용 실존 ──"
miss=0
for pair in "ECC.md:ECC" "superpowers.md:superpowers" "karpathy-skills.md:andrej-karpathy-skills"; do
  f=docs/eval/${pair%%:*}; base=/c/Users/허동호/src/harness-eval/${pair##*:}
  while IFS= read -r p; do [ -n "$p" ] && { [ -e "$base/$p" ] || miss=$((miss+1)); }; done < <(awk '/^```citations/{f=1;next} /^```/{f=0} f' "$f" | sed 's/\r$//')
done
while IFS= read -r p; do [ -n "$p" ] && { [ -e "/c/Users/허동호/src/harness-eval/$p" ] || miss=$((miss+1)); }; done < <(awk '/^```citations/{f=1;next} /^```/{f=0} f' docs/eval/context-savers.md | sed 's/\r$//')
chk "인용 경로 미존재" "0" "$miss"

echo "── K. 전역 문법 ──"
bad=0; n=0
for f in aa-impl.mjs adapters/*.mjs bridge/hooks/*.mjs bridge/hooks/lib/*.mjs bridge/tools/*.mjs bridge/incidents/*.mjs bench/*.mjs grader/*.mjs; do
  [ -f "$f" ] && { n=$((n+1)); node --check "$f" 2>/dev/null || bad=$((bad+1)); }
done
chk "문법 실패 ($n 파일 검사)" "0" "$bad"
jbad=0
for j in bridge/hooks/prompt-rules.json bridge/manifests/protected-paths.json bench/cases/*.json grader/tasks/*.json; do
  node -e "JSON.parse(require('fs').readFileSync('$j','utf8'))" 2>/dev/null || jbad=$((jbad+1))
done
chk "JSON 파싱 실패" "0" "$jbad"

echo "── L. 원장 정합성 ──"
chk "malformed" "0" "$(node bridge/incidents/cli.mjs status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).malformed))')"
chk "원장 JSONL 파싱" "0" "$(node -e "const l=require('fs').readFileSync('C:/Users/허동호/.claude/incidents.jsonl','utf8').split(/\r?\n/).filter(Boolean);let b=0;for(const x of l){try{JSON.parse(x)}catch{b++}}console.log(b)")"

echo "── N. 자동커밋 무조건화(목표1) ──"
chk "add exclude pathspec 추가" "1" "$(sed -n '/async function autoCommitIfNeeded/,/^}/p' aa-impl.mjs | grep -c ':!.serena')"
chk "no-verify 배선" "1" "$(grep -c 'no-verify' aa-impl.mjs)"
chk "fileDiff fallback 존재" "1" "$(grep -c 'fileDiff:' aa-impl.mjs)"

echo "── O. 사례 라우팅(목표2) ──"
chk "cases 배선" "9" "$(node -e "console.log(require('./bridge/hooks/prompt-rules.json').cases.length)")"
chk "route-check 러너 존재" "0" "$(node --check bench/route-check.mjs 2>&1 | wc -l)"
chk "시나리오 수" "28" "$(node -e "console.log(require('./bench/route-scenarios.json').scenarios.length)")"
chk "라우팅 재현율(양성 다 발동)" "PASS" "$(node bench/route-check.mjs 2>/dev/null | grep -cE '^[GN][0-9]+ +[0-9]+ +[0-9]+ +[1-9]' >/dev/null && echo CHECK; node bench/route-check.mjs 2>/dev/null | awk '/^[GN][0-9]/{if($4!=0)f=1}END{print f?"FN있음":"PASS"}')"
chk "다의어 트리거 3개 제거" "false false false" "$(node -e "const c=require('./bridge/hooks/prompt-rules.json').cases;const g=i=>c.find(x=>x.id===i).triggers;console.log(g('N18').includes('패턴'),g('G7').includes('훅'),g('N23').includes('없다'))")"

echo "── M. 격리 위반 흔적 ──"
chk "레포 미추적 파일(systemd 제외)" "0" "$(git status --porcelain | grep '^??' | grep -v systemd | wc -l)"
chk "zz 진단파일 잔존" "0" "$(find . -name 'zz*' -not -path './.git/*' 2>/dev/null | wc -l)"
chk "임시 브랜치 잔존" "0" "$(git branch --list 'zz*' 'test/*' | wc -l)"

echo
echo "════ 통과 $P / 실패 $F ════"
exit $F
