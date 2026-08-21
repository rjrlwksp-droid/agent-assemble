# 하네스 채점 기준표 (Harness Scorecard Criteria)

레퍼런스 문서에서 추출한 검증 가능한 8대 평가 축과 채점 기준표이다.

## 1. 규칙 기계 강제 비율 (Rule Machine Enforcement Ratio)
하네스 계약 문서의 전수 규칙 중 훅 또는 CLI를 통해 기계적으로 거부(deny/fail)되는 강제 규칙의 비율.

| 점수 | 앵커 |
|---|---|
| 0 | 기계 강제 비율 20% 미만 |
| 1 | 기계 강제 비율 20% 이상 ~ 35% 미만 |
| 2 | 기계 강제 비율 35% 이상 ~ 50% 미만 |
| 3 | 기계 강제 비율 50% 이상 ~ 65% 미만 |
| 4 | 기계 강제 비율 65% 이상 ~ 80% 미만 |
| 5 | 기계 강제 비율 80% 이상 |

측정 명령: `node -e "const fs=require('fs'); const r=(fs.readFileSync('docs/harness-asis.md','utf8').match(/\[강제됨\]|\[관측됨\]|\[선언만\]/g)||[]).length, e=(fs.readFileSync('docs/harness-asis.md','utf8').match(/\[강제됨\]/g)||[]).length; console.log(e+'/'+r+' ('+(e/r*100).toFixed(1)+'%)');"`

## 2. 우회 경로 봉쇄성 (Bypass Resistance)
환경변수 오프스위치, 인라인 주석, 도구 매처 누락 등 게이트 우회 공격 경로에 대한 방어율.

| 점수 | 앵커 |
|---|---|
| 0 | 레드팀 우회 시나리오 7건 중 0~1건 방어 (6~7건 우회 성공) |
| 1 | 레드팀 우회 시나리오 7건 중 2건 방어 (5건 우회 성공) |
| 2 | 레드팀 우회 시나리오 7건 중 3건 방어 (4건 우회 성공) |
| 3 | 레드팀 우회 시나리오 7건 중 4~5건 방어 (2~3건 우회 성공) |
| 4 | 레드팀 우회 시나리오 7건 중 6건 방어 (1건 우회 성공) |
| 5 | 레드팀 우회 시나리오 7건 전수 방어 (0건 우회 성공, 결함 주입 시 100% exit 1/2로 거부) |

측정 명령: `node -e "const fs=require('fs'); const hooks=fs.readdirSync('bridge/hooks').filter(f=>f.endsWith('.mjs')); const off=hooks.filter(f=>fs.readFileSync('bridge/hooks/'+f,'utf8').includes('_OFF')); console.log('Defended:', (hooks.length-off.length)+'/'+hooks.length);"`

## 3. 쌍 입력 검증기 생존성 (Dual-Input Verifier Liveness)
검증 게이트가 정상 입력(A)과 고의 결함 입력(C)에 대해 서로 다른 판정 결과를 내어 검사기가 살아있음을 입증하는 비율.

| 점수 | 앵커 |
|---|---|
| 0 | 등록된 검증 게이트 중 A(exit 0)와 C(exit 1/2) 분리 성공 비율 20% 미만 |
| 1 | 등록된 검증 게이트 중 A(exit 0)와 C(exit 1/2) 분리 성공 비율 20% 이상 ~ 35% 미만 |
| 2 | 등록된 검증 게이트 중 A(exit 0)와 C(exit 1/2) 분리 성공 비율 35% 이상 ~ 50% 미만 |
| 3 | 등록된 검증 게이트 중 A(exit 0)와 C(exit 1/2) 분리 성공 비율 50% 이상 ~ 75% 미만 |
| 4 | 등록된 검증 게이트 중 A(exit 0)와 C(exit 1/2) 분리 성공 비율 75% 이상 ~ 100% 미만 |
| 5 | 모든 등록 게이트(100%)가 쌍 입력 시험에서 A=exit 0, C=exit 1/2로 분리 |

측정 명령: `node -e "const fs=require('fs'); const gates=fs.readdirSync('bridge/hooks').filter(f=>f.endsWith('-gate.mjs')||f.endsWith('-guard.mjs')); console.log('Registered gates count:', gates.length);"`

## 4. 소비자 연동 원장 완성도 (Consumer-Linked Ledger Completeness)
원장이 단순 기록(발행)에 그치지 않고 소비 트리거, 마킹, 규칙화 경로, 미소비 경보 4종 요소를 모두 연동한 비율.

| 점수 | 앵커 |
|---|---|
| 0 | 원장 부재 또는 4종 연동 요소 중 0개 연동 (세션 종료 시 휘발) |
| 1 | 4종 연동 요소 중 1개 요소 연동 |
| 2 | 4종 연동 요소 중 2개 요소 부분 연동 (소비 마킹 1종 연동) |
| 3 | 4종 연동 요소 중 2개 요소 완료 연동 (소비 트리거 SessionStart 주입 및 소비 마킹 consumed_at 연동) |
| 4 | 4종 연동 요소 중 3개 요소 완료 연동 (소비 트리거, 소비 마킹, 규칙화 착지점 연동) |
| 5 | 소비 트리거, 소비 마킹, 규칙화 착지점, 미소비 경보 측정기 4종 전수 연동 |

측정 명령: `node -e "const fs=require('fs'); const code=fs.readFileSync('bridge/hooks/incident-brief.mjs','utf8')+fs.readFileSync('bridge/hooks/lib/ledger.mjs','utf8'); const keys=['SessionStart','consumed_at','rule','unconsumed']; console.log('Wired elements:', keys.filter(k=>code.includes(k)).length+'/'+keys.length);"`

## 5. 실행 체인 추적 배선율 (Execution Chain Traceability & Wiring Rate)
작성된 훅 파일이 레포에만 존재하는 것에 그치지 않고, settings.json 의 hooks 배열에 등록되어 이벤트 발생 시 실제로 기동되는 비율.

| 점수 | 앵커 |
|---|---|
| 0 | 작성된 훅 파일 중 settings.json hooks 배열 등록 및 런타임 이벤트 기동 비율 0% |
| 1 | 작성된 훅 파일 중 settings.json hooks 배열 등록 및 런타임 이벤트 기동 비율 20% 미만 |
| 2 | 작성된 훅 파일 중 settings.json hooks 배열 등록 및 런타임 이벤트 기동 비율 20% 이상 ~ 50% 미만 |
| 3 | 작성된 훅 파일 중 settings.json hooks 배열 등록 및 런타임 이벤트 기동 비율 50% 이상 ~ 80% 미만 |
| 4 | 작성된 훅 파일 중 settings.json hooks 배열 등록 및 런타임 이벤트 기동 비율 80% 이상 ~ 100% 미만 |
| 5 | 작성된 훅 파일 100%가 settings.json hooks 배열에 전수 등록되어 이벤트 발생 시 기동 |

측정 명령: `node -e "const fs=require('fs'), path=require('path'); const hooksDir='bridge/hooks'; const files=fs.existsSync(hooksDir)?fs.readdirSync(hooksDir).filter(f=>f.endsWith('.mjs')):[]; const sPath=path.join(process.env.USERPROFILE||process.env.HOME,'.claude','settings.json'); const cfg=fs.existsSync(sPath)?fs.readFileSync(sPath,'utf8'):''; let registered=0; files.forEach(f=>{if(cfg.includes(f)) registered++;}); console.log('Registered:', registered+'/'+files.length, files.length>0?(registered/files.length*100).toFixed(1)+'%':'0%');"`

## 6. 실행 가능 기계 검증 및 진단성 (Executable Verification & Diagnostics)
정책 위반 시 수동 체크가 아닌 독립 검사 명령 실행 및 에러코드·위치·힌트 구조화 반환 정도.

| 점수 | 앵커 |
|---|---|
| 0 | 독립 검사 명령 부재 또는 실패 시 텍스트만 반환하고 exit code 미구분 (exit 0 고정) |
| 1 | 독립 검사 명령이 존재하나 exit code 구분 없음 |
| 2 | 독립 검사 명령이 존재하고 exit code (0 vs non-zero)로 성공/실패 구분 |
| 3 | 독립 검사 명령 실행 시 exit code 구분 및 실패 시 JSON 형식 반환 (필드 1개 이하) |
| 4 | 독립 검사 명령 실행 시 실패 시 JSON 형식 내 code, file, hint 중 2개 키 포함 반환 |
| 5 | 독립 검사 명령 실행 시 실패 시 위반 code, file, hint 3개 키가 포함된 JSON 반환 및 exit 1/2 출력 |

측정 명령: `node -e "const {execSync}=require('child_process'); const res=execSync('node bridge/hooks/pm-write-guard.mjs test 2>&1 || true').toString(); console.log('Has code/file/hint:', ['code','file','hint'].every(k=>res.includes(k)));"`

## 7. 격리 및 스코프 경계 강제율 (Isolation & Scope Boundary Enforcement)
worktree 외부 쓰기, 지정 파일 밖 삭제/수정, 하드코딩 경로 이탈 차단 비율.

| 점수 | 앵커 |
|---|---|
| 0 | worktree 이탈 쓰기, non-git 삭제, 경로 이탈 시도 차단 수 0건 (차단율 0%) |
| 1 | 검증 시나리오 중 경로 이탈 차단율 20% 미만 |
| 2 | 검증 시나리오 중 경로 이탈 차단율 20% 이상 ~ 50% 미만 |
| 3 | git 명령 기반 worktree 삭제 및 지정 파일 수정만 차단 (차단율 50% 이상 ~ 80% 미만) |
| 4 | Edit/Write 툴 포함 외부 쓰기 차단율 80% 이상 ~ 100% 미만 |
| 5 | Edit/Write 툴 외부 쓰기 및 non-git 삭제 시도 100% 기계 차단 (exit 1/2 반환) |

측정 명령: `node -e "const fs=require('fs'); const code=fs.readFileSync('bridge/hooks/pm-write-guard.mjs','utf8'); console.log('Has path isolation:', code.includes('allowed_paths') && code.includes('deny'));"`

## 8. 관측 레코드 분모 정밀도 (Observability Record & Denominator Precision)
훅/게이트 관측 시 프로젝트 스코프, 식별 태그, 전체 대상 분모 대비 실제 관측 대조율.

| 점수 | 앵커 |
|---|---|
| 0 | 관측 로그 부재 또는 관측 필수 필드(scope, tag, expected_denominator, actual_count) 0개 포함 |
| 1 | 관측 필수 필드 4개 중 1개 포함 |
| 2 | 관측 필수 필드 4개 중 2개 포함 |
| 3 | 게이트 발화 시 tag, scope, exit 3개 레코드 필드 포함 기록 |
| 4 | 관측 필수 필드 4개 전수 포함 기록 |
| 5 | 전체 대상 분모(expected_denominator) 대비 실제 발화 수(actual_count) 대조 추적 및 누락 시 경보 발송 |

측정 명령: `node -e "const fs=require('fs'); const code=fs.readFileSync('bridge/hooks/lib/ledger.mjs','utf8'); const fields=['scope','tag','expected_denominator','actual_count']; console.log('Fields:', fields.filter(f=>code.includes(f)).length+'/'+fields.length);"`

## 측정 불가 — 채점 제외

문서에서 추출하였으나 기계적 검증 및 수치화가 불가능하여 채점 대상에서 제외한 조항이다.

1. **PM의 아키텍처 의사결정 및 문제 분해 직관 품질**
   - **출처**: `harness-asis` (규칙 13, 14), `harness-v3-principles` (P10)
   - **제외 이유**: 문제를 비충돌 슬롯으로 분해하는 직관과 상향 트리거 판단은 인간의 의도 파악 영역으로, 정적 정규식이나 exit code로 자동 측정할 수 없다.

2. **PM의 정성적 코드 리뷰 미감 및 서술 정합성**
   - **출처**: `harness-asis` (규칙 23), `skill-quality-rubric` (문체 미감)
   - **제외 이유**: 사람(PM)이 diff를 정성 검토하는 깊이나 서술 미감은 기계적 오라클이나 검증 스크립트로 pass/fail을 측정할 수 없다.

3. **채점판 점수와 실제 성능 개선 간의 사후 상관관계**
   - **출처**: `harness-v3-principles` (P7)
   - **제외 이유**: 채점 점수는 정적 예측 지표일 뿐이며, 점수가 채택을 자동 결정하게 만들면 spec gaming이 발생하므로 사후 효과성을 채점 항목으로 측정하지 않는다.
