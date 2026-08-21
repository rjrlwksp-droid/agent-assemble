# andrej-karpathy-skills 하네스 평가서

## 1부. 8축 채점

| 축 | 점수 | 근거(실제 파일경로 + 수치) |
|---|---|---|
| 1. 규칙 기계 강제 비율 | 0 | 기계적 훅/게이트/CLI 코드 부재. 자연어 문서 지침만 존재하여 deny/fail 기계 강제 비율 0% (0/0 = 0%) |
| 2. 우회 경로 봉쇄성 | 0 | 훅 및 게이트 부재로 레드팀 공격 차단율 0건 (0/7건 = 0%) |
| 3. 쌍 입력 검증기 생존성 | 0 | exit 0 vs exit 1/2 분리 검증 게이트 0개 (0/0 = 0%) |
| 4. 소비자 연동 원장 완성도 | 0 | 원장(ledger) 및 소비 트리거·마킹·규칙화·미소비 경보 4종 요소 부재 (0/4 = 0%) |
| 5. 실행 체인 추적 배선율 | 0 | 훅 스크립트 및 settings.json 배선 0개 (0/0 = 0%) |
| 6. 실행 가능 기계 검증 및 진단성 | 0 | 독립 검사 명령 및 exit code/JSON 반환 진단 도구 부재 |
| 7. 격리 및 스코프 경계 강제율 | 0 | worktree/경로 이탈을 기계적으로 차단하는 런타임 훅 부재 (0%) |
| 8. 관측 레코드 분모 정밀도 | 0 | `scope`, `tag`, `expected_denominator`, `actual_count` 필드 포함 관측 레코드 부재 (0/4 = 0%) |
| 측정 불가 축 | — | PM 아키텍처 직관, 정성적 리뷰 미감, 사후 효과 상관관계 등 정정적 요인은 기계적 산출 불가하여 채점 제외 |

---

## 2부. 역방향 감사 — 이 하네스에 있고 AA 에 없는 것

### (가) 무엇을 막는가 / 무엇을 얻는가

1. **4대 원칙의 극단적 단순성 및 템플릿화**
   - **막는 것**: 복잡한 하네스 프레임워크 팽창, 코드베이스 및 훅 스크립트의 불필요한 복잡성 증가, 에이전트 지침 전달 시의 모호함.
   - **얻는 것**: 단 하나의 핵심 Markdown 파일(`skills/karpathy-guidelines/SKILL.md`)에 4대 핵심 원칙(Think Before Coding, Simplicity First, Surgical Changes, Goal-Driven Execution)을 응축하여 전파하는 극상의 명확성.
2. **"If you write 200 lines and it could be 50, rewrite it" (200/50의 법칙)**
   - **막는 것**: 에이전트가 요구받지 않은 가설적 추상화, 방어적 코드 작성, 불필요한 설정을 남발하여 코드베이스가 수백 줄로 팽창하는 현상 차단.
   - **얻는 것**: 구현 직후 스스로 "선임 엔지니어가 과도하게 복잡하다고 할 것인가?"를 정성 점검하도록 명확한 라인 수 감축 기준 제시.
3. **고아(Orphan) 정리와 타인 코드 불침범 구별 원칙**
   - **막는 것**: 리팩토링이나 수정 과정에서 기존의 무관한 dead code를 함부로 건드리거나, 반대로 자신이 만든 미사용 import/변수를 남겨두는 불일치 현상 차단.
   - **얻는 것**: "자신의 변경으로 발생한 고아 코드만 제거하고, 기존 dead code는 언급만 하라"는 명확한 수정 경계 확립.

### (나) 어떤 파일이 구현하는가

- `skills/karpathy-guidelines/SKILL.md`
- `CLAUDE.md`
- `.cursor/rules/karpathy-guidelines.mdc`
- `README.md`
- `.claude-plugin/plugin.json`

### (다) AA에 이식 비용 추정

AA의 현재 상주 장치 9개(`frozen-guard`, `pm-write-guard`, `done-gate`, `post-tool-ledger`, `prompt-router`, `merge-gate`, `incident-brief`, `memory-sync`, `session-digest`) 및 Charter 문서와의 대조 결과:

- **이미 채용 완료 상태 (이식 비용 0일)**:
  - karpathy-skills는 8축 평가 0점이지만, 핵심 4대 원칙(Think Before Coding, Simplicity First, Surgical Changes, Goal-Driven Execution)은 이미 AA의 `bridge/charter/coder-charter.md` (lines 1-24)에 100% 동일한 4대 축으로 완전 채용되어 있음.
  - AA 상주 장치 중 `bridge/hooks/prompt-router.mjs`가 `bridge/hooks/prompt-rules.json` 배선에 따라 `implement`, `explore`, `review`, `deploy` 모드 주입 시 `bridge/charter/coder-charter.md`를 매 위임마다 에이전트 컨텍스트에 자동 핫-주입하고 있음.
  - 따라서 추가 이식 비용은 **0일** (이미 완료됨).

---

## 3부. 과잉 판정 — 개인 1인 운영에서 비용만 들고 이득 없는 것

1. **기계적 방어막(Hooks/Gates) 전무로 인한 인간 의존성 및 검수 오버헤드**
   - karpathy-skills는 100% 자연어 프롬프트 지침에만 의존하며, 에이전트가 지침을 어기거나(자연어 환각) frozen 파일 수정 및 경로 이탈 시도를 거부할 기계적 훅(`frozen-guard`, `pm-write-guard` 등)이 전혀 없음.
   - 1인 개발 환경에서 기계적 강제 장치 없이 프롬프트로만 통제하려는 시도는, 에이전트의 실수를 방지하기 위해 인간이 매번 모든 diff와 실행 결과를 직접 감시해야 하는 "인간 검수 수공 비용"을 과도하게 가중시킴.

---

```citations
skills/karpathy-guidelines/SKILL.md
CLAUDE.md
.cursor/rules/karpathy-guidelines.mdc
README.md
.claude-plugin/plugin.json
```
