# aa_review 고도화 설계 — diff-bound review receipt 시스템

> 출처: hugh-kim codex-integration 페이지 + GPT 사전검토(5/5 defect 검증됨) + 내 계약 불변식.
> 원칙: **모델 review PASS ≠ correctness oracle. 결정적 repo oracle(bench/E1) 우선.** review는 보조 신호.

## 현재 aa_review 결함 (PM 실측 검증, HEAD 5f18903 기준)

| # | 결함 | 위치 | 실측 |
|---|---|---|---|
| ① | native `codex review` 미사용, generic `codex exec` | adapters/codex.mjs:185 (`exec -C`) | codex review --base/--commit 코드 전무 |
| ② | read-only인데 REVIEW.md 쓰기 지시(리뷰어가 candidate 수정) | aa-impl.mjs:1243-1246 | prompt가 repo root에 REVIEW.md 써라 |
| ③ | `git diff HEAD` → auto-commit 후 빈 diff | aa-impl.mjs:1239 | 코더 자동커밋 시 리뷰 대상 소멸 |
| ④ | 실행 status와 review verdict 혼동 | aa-impl.mjs:~1356 `out.verdict.verdict` | 디스패치 verdict(exit0/RESULT_OK)지 PASS/FAIL 파싱 아님 → FAIL이어도 SUCCESS |
| ⑤ | author-aware 아님(codex가 codex 리뷰) | 리뷰 agent=entry.vendor | author와 다른 provider 선택 로직 없음 |

## P0 — aa_review 정확성 (receipt 없이도 즉시 값어치)

1. **base/candidate/diff sha 입력·고정**: task state에 base_sha·candidate_sha 저장. review target = `base_sha..candidate_sha`(auto-commit 무관). `git diff HEAD` 폐기.
2. **native codex review adapter**: codex reviewer면 `codex review --base <base_sha>` 또는 `--commit <candidate_sha>`. 설치본에서 `codex review --help`로 capability 확인, 미지원이면 prompt reviewer로 **명시적 downgrade**(하드코딩 모델명 금지).
3. **read-only 강제, REVIEW.md 쓰기 제거**: 리뷰어는 candidate를 절대 수정 안 함. review stdout을 controller가 캡처, controller만 receipt 씀.
4. **execution_status ↔ review_verdict 분리**:
   - `execution_status = OK | TIMEOUT | AUTH_ERROR | FAILED`
   - `review_verdict = PASS | WARNING | FAIL | INDETERMINATE`
   - parse 실패·결과 누락·target mismatch = INDETERMINATE = merge 금지.
5. **author-aware cross-provider routing**: reviewer vendor ≠ author vendor. (author=codex→gemini/claude, gemini→codex, claude→codex/gemini, PM상주훅→codex 우선.) 같은 provider뿐이면 `diversity_ok=false` 기록, "독립 리뷰"라 안 부름.

## P1 — content-addressed receipt + merge gate

receipt(candidate worktree 밖 controller state 또는 `.git/aa-reviews/<diff_sha>.json`):
```json
{ "schema":1, "task_id":"", "base_sha":"", "candidate_sha":"", "diff_sha256":"",
  "reviewer_vendor":"", "reviewer_model":"", "author_vendor":"", "diversity_ok":true,
  "rubric_sha256":"", "execution_status":"OK", "review_verdict":"PASS",
  "findings":{"critical":0,"high":0,"medium":1,"low":2},
  "raw_review_sha256":"", "deterministic_checks_receipt_sha256":"", "created_at":"" }
```
- 변경 발생 → diff_sha 달라짐 → receipt 자동 무효.
- **merge 허용**: 결정적검사 PASS + receipt 존재 + base/candidate/diff 일치 + execution OK + verdict PASS + (medium/high면 diversity_ok). WARNING=PM 명시승인+사유원장. FAIL/INDETERMINATE=차단.
- plain marker(`.codex-review-passed`) 절대 복제 안 함(stale·spoof).

## P2 — Stop freshness + rescue

- **Stop gate는 receipt freshness만**(매 Stop Codex 재실행 금지): turn이 완료 주장 & 현재 diff에 receipt 있고 stale 아니고 결정적검사 receipt 최신 → 통과. 없거나 stale이면 TaskCompleted review를 block으로 요구(모델 재호출은 없을 때만).
- **rescue 4단계(main reset 금지)**: local fix → strategy change → **cross-provider rescue**(다른 provider에 task+diff+failure receipt) → **isolated worktree 폐기 후 base에서 재시작** → 사용자에 증거 bundle. failure fingerprint=`hash(check_id+exit_code+error_class+files)`. auth/quota/network는 correctness rescue count 제외.

## P3 — optional push/CI (개인 로컬은 선택)
pre-push는 같은 receipt 검사 가능하나 local hook은 우회가능→보안경계 아님. 원격 보호는 GitHub required check. **AA 내부는 push보다 merge gate 우선.**

## 위험도별 정책 (전부 Codex 붙이면 쿼터 절약 목표 훼손)
- low(문서·작은설정): review 선택/샘플링, 결정적검사 필수.
- medium(일반소스): 다른 provider 1회 review, 결정적검사 필수, receipt 필요.
- high(hook·grader·security·dep·public API): 다른 provider 1회+, 필요시 2인, 결정적검사+적대fixture, 전부 PASS.

## 코더 self-loop (사용자 원안 = Stage A 프리필터)
composeCoderPrompt에: "반환 전 종료조건 명령을 직접 돌려 통과할 때까지 루프(최대 N), 실측 출력 첨부. 미첨부=미완료." → 쓰레기 diff를 PM 도달 전에 거름(PM 왕복·토큰↓). **단 PM 독립 재현이 권위 게이트(self-loop는 대체 아님).**

## 수용 테스트 (GPT 제공, 채택)
```
review target: auto-commit도 base..candidate 리뷰됨 / candidate sha 바뀌면 receipt 무효
verdict: FAIL+exit0→차단 / parse실패→INDETERMINATE차단 / timeout·auth→correctness PASS 전환금지
diversity: author=codex,reviewer=codex→diversity false, medium/high merge 차단
read-only: 리뷰어 파일수정 시도해도 candidate tree 불변
receipt: plain marker만→차단 / diff hash 불일치→차단 / 결정적검사 receipt 누락→차단
cost: 동일 diff Stop 3회→reviewer 1회 / low docs→reviewer 생략 가능
rescue: 동일 결정적실패 2회→다른 provider rescue / quota실패→count 증가금지 / 4단계 실패→main reset없이 worktree 폐기
```

## 하지 말 것 (페이지에서 복제 금지)
plain marker · 매 Stop Codex 재실행 · 모든 변경 Codex 강제 · codex가 짠 걸 codex가 독립리뷰 · 모델명 하드코딩 · CRITICAL=0만으로 correctness PASS · main repo 일반 reset · push gate를 보안경계로 · 리뷰어가 candidate 수정 · 구현·벤치 없이 "사각지대 보완"을 성능근거로.
