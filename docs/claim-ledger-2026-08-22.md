# Claim Ledger — WORKFLOW.md 주장의 실측 검증 (E0)

> GPT-5.6 Luna 적대 계약(`adversarial_claude_contract.md`)의 [0. 증거 동결] 요구에 따라, `WORKFLOW.md`의 모든 핵심 수치·불변식을 실제 코드/실행으로 검증하고 분류한다. 서사·칭찬·"설계상" 금지. 각 항목은 재현 명령을 단다.

- 동결: HEAD `03d652d`, branch `main`, dirty 0(systemd 제외), 커밋 130.
- 분류: **CODE_PROVEN**(소스가 증거) / **RUN_PROVEN**(실행 재현) / **SELF_REPORTED**(1회 계측, 재현 불가) / **MISLEADING**(참이나 다른 뜻으로 읽힘) / **CONTRADICTED**(반증됨).

## 주장별 판정

| # | WORKFLOW.md 주장 | 분류 | 재현 명령 / 근거 |
|---|---|---|---|
| 1 | 훅 고유 9·등록 10, 전부 소스 존재 | **CODE_PROVEN** | `settings.json` 파싱 + `existsSync` → 10개 등록 전부 `bridge/hooks/*.mjs` 존재 |
| 2 | git 훅이 되돌릴 수 없는 경계를 강제 | **CONTRADICTED(부분)** | `git merge --squash --ff` 후 `git commit --no-verify` → **보호경로 커밋 성공**. 정상경로만 막고 `--no-verify`·`core.hooksPath --unset`로 우회됨. 문서 §5는 우회를 인정하나 "권한모드 무관 강제"라는 표현이 보안경계로 오독됨 |
| 3 | 포착률 5/14 (35.7%) | **MISLEADING** | `bench/run.mjs`에 `aa_delegate` 호출 **0회**(grep=0). 합성 stdin을 훅에 흘려 차단만 잰다. 실제 코더 과제를 풀지 않음 → "하네스 품질"이 아니라 "14개 공개 케이스 훅 규칙 적합도". 문서 §9는 "격리 없는 참고값"이라 인정했으나 계약 P0은 더 강함: 실행기 부재 |
| 4 | 병렬 2.73배 단축 | **SELF_REPORTED** | 2026-07-27 벽시계 **1회** 계측. 재현 스크립트·다중 trial 없음. E3 등급 |
| 5 | 사고 소비율 1.00 | **CODE_PROVEN(원장)** | `incidents cli status` → 미소비 0. **단 이는 원장 처리 완결도이지 재발방지 100%가 아님**(재발률·오탐률 별도 필요) |
| 6 | 라우팅 재현율 100%·정밀도 8/9 | **RUN_PROVEN(제한)** | `node bench/route-check.mjs` → 27/28. **단 28개 공개 시나리오 적합도. holdout·adversarial set 없음** → 일반화 지표 아님 |
| 7 | regression 9/9 | **RUN_PROVEN** | `bash bench/regression.sh` → 9 PASS. 능동 재현(합성 stdin). 실제 코더 미실행 |
| 8 | integrity 58/58 | **RUN_PROVEN** | `bash bench/integrity.sh` → 58 통과. 정적 상태 재측정 |
| 9 | ALL_OFF 0/14 (천장) | **RUN_PROVEN(약)** | `bench/ablate.mjs`. 계약 지적: gate별 kill matrix·clean FPR 없이 "무언가 작동"만 뜻함 |
| 10 | 짠 사람이 승인하지 않는다 | **조직적 분리(기술 아님)** | PM·코더가 동일 사용자 권한. worktree는 git 격리지 프로세스 보안 격리 아님. 계약 P0 |

## CLAIM_DRIFT 요약 (문서와 코드/실행이 다른 지점)

1. **git 훅 강제(#2)** — `--no-verify` 실측 우회. 표현을 "정상 Git 경로 차단, 보안경계 아님"으로 교정 필요.
2. **5/14(#3)** — 실행기 부재. "포착률"이 아니라 "훅 규칙 적합도"로 강등. 계약 REJECT 목록: "5/14를 공식 포착률로 사용".
3. **커버리지** — 사고 30건 중 `run.mjs` 18건(초기), 12건(N19~N30)은 `regression.sh`로 분산. 단일 분모 없음.

## 실측으로 확인한 것 / 못 한 것

- **확인**: 훅 소스 존재, `--no-verify` 우회, bench의 코더 미실행, incident↔case 매핑, 5종 스택 현재값.
- **못 함(CAPABILITY_BLOCKED)**: 보안 경계(외부 코더 OS 권한·secret·network) — 별도 disposable 환경·trust identity 없이 hostile red-team 불가. 계약 E3은 운영 Oracle(`100.95.145.114`)에 hostile runner 설치를 REJECT함.
- **못 함(설계 부재)**: 실제 outcome 기반 포착률(실행기 없음), Net Benefit(Claude 토큰·비용 A/B), holdout 일반화.

---

## 3차 갱신 (2026-08-23, current HEAD 1c1152b / 커밋 202 / 사고 37)

원 동결(03d652d/130/30)은 1차 시점이다. 현재 값으로 재측정한 핵심(§12 상세):
- **E1 verifier fail-CLOSED**: killed 8/8·gate.passed·exit0·self_ok, survivor시 exit≠0, --out ROOT내부 exit2 (실측).
- **regression 11/0**(hermetic), **integrity 별도 ROOT 감사**(clone 부적합 판명).
- **secret 게이트 non-bypassable**(SECRET_SCAN_OFF 제거).
- **5/14**: ROOT 정준(결정적), clone 3/14(git상태 게이트) — "과소평가" 철회.
- 위 표의 개별 수치는 이 갱신·§12·현재 bench 출력으로 대체된다(SUPERSEDED).

## R4 현행 (current HEAD, 커밋 207)
원 동결(03d652d/130)과 3차 갱신(1c1152b)은 과거 시점이다. **번들 base = current HEAD**. E1 verifier 는 fail-closed(빈corpus reject·ignored 오염 감지·secret allowlist)로 갱신됐고, regression 11/0, e1-report.base_sha 는 번들 HEAD 와 일치한다. 위 표의 개별 수치는 §12·현재 bench 출력으로 대체(SUPERSEDED).

## R7 현행 (2026-08-24, HEAD 2264077 / 커밋 218)
aa_review를 real gate로 승격(native review 도달·리뷰어 disposable clone 격리·task-binding·content-addressed receipt·aa-recover 위험도별 merge-gate). fake-CLI e2e 15/15. 개별 수치는 §13/현재 bench로 대체.

## 커밋수 표기 원칙 (감사관 반복지적 근본해결)
문서에 커밋 총수를 하드코딩하면 다음 커밋 즉시 stale 이 된다(R4 187vs204, R6 215vs216, R7 218vs221 실측). 따라서 **커밋수의 권위는 번들 MANIFEST(생성 시점 계측)와 `git rev-list --count HEAD`** 이며, 서술 문서에는 박지 않는다.
