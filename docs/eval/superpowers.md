# superpowers 하네스 평가서

## 1부. 8축 채점

| 축 | 점수 | 근거(실제 파일경로 + 수치) |
|---|---|---|
| 1. 규칙 기계 강제 비율 | 0 | `hooks/hooks.json` 및 `hooks/session-start` 훅 1개 존재하나, 주입성 텍스트 콘텍스트 전달 전용일 뿐 deny/fail(거부) 기계 강제 규칙 0개 (0/1 = 0%) |
| 2. 우회 경로 봉쇄성 | 0 | 게이트/오프스위치 방어 수단 및 레드팀 테스트 부재 (0/7건 방어 = 0%) |
| 3. 쌍 입력 검증기 생존성 | 0 | exit 0 vs exit 1/2 분리 검증 게이트 0개 (0/0 = 0%) |
| 4. 소비자 연동 원장 완성도 | 0 | 원장(ledger) 및 소비 트리거·마킹·규칙화·미소비 경보 4종 요소 부재 (0/4 연동 = 0%) |
| 5. 실행 체인 추적 배선율 | 5 | `hooks/hooks.json`에 `SessionStart` 이벤트 훅 `hooks/session-start`가 등록되어 런타임 이벤트 기동 100% (1/1 = 100%) |
| 6. 실행 가능 기계 검증 및 진단성 | 0 | 독립 검사 명령 및 위반 시 exit code/JSON(code, file, hint) 반환 구조 부재 |
| 7. 격리 및 스코프 경계 강제율 | 0 | `skills/using-git-worktrees/SKILL.md` 가이드라인은 존재하나, 훅/CLI 차원의 기계적 외부 쓰기 차단 런타임 훅 부재 (0%) |
| 8. 관측 레코드 분모 정밀도 | 0 | `scope`, `tag`, `expected_denominator`, `actual_count` 필드 관측 로그 부재 (0/4 = 0%) |
| 측정 불가 축 | — | PM 아키텍처 직관, 정성적 리뷰 미감, 사후 효과 상관관계 등 정정적 요인은 기계적 산출 불가하여 채점 제외 |

---

## 2부. 역방향 감사 — 이 하네스에 있고 AA 에 없는 것

### (가) 무엇을 막는가 / 무엇을 얻는가

1. **Subagent-Driven Development (SDD) & 병렬 위임 프로토콜**
   - **막는 것**: 주 에이전트(Parent Agent)가 소스 코딩을 직접 수행하며 대량의 파일 수정 및 실행 콘텍스트 오염을 일으키거나, 단일 세션에서 긴 디버깅 핑퐁에 빠지는 현상 차단.
   - **얻는 것**: 서브에이전트 단위 1개 파일/1개 기능 단위 업무 할당, 독립 worktree 브랜치 분기, 표준화된 Plan -> Implement -> Review -> Finish 개발 주기 준수를 통한 메인 에이전트의 콘텍스트 청정성 유지.
2. **SessionStart 프롬프트 핫-주입(Bootstrap Injection)**
   - **막는 것**: 에이전트 기동 시 보유 스킬 명세나 기본 시스템 규칙을 인지하지 못하고 방황하는 현상 방지.
   - **얻는 것**: 세션 초기화 시 `skills/using-superpowers/SKILL.md` 전문을 에이전트 프롬프트 맨 위에 자동 주입하여 스킬 탐색/호출 구조를 즉각 활성화.
3. **엄격한 TDD & 체계적 디버깅(Systematic Debugging) 가이드라인**
   - **막는 것**: 실패하는 검증 코드 작성 없이 본 코드를 먼저 수정하거나, 추측성 패치로 증상만 가리는 임시방편 수정 차단.
   - **얻는 것**: Red-Green-Refactor 주기 준수, Root Cause Tracing 기법 적용, 오염 원인 탐색 스크립트(`find-polluter.sh`)를 통한 재현 가능 디버깅 절차 구축.
4. **완료 전 검증 (Verification Before Completion) 거치**
   - **막는 것**: 실제 실행 결과나 테스팅 없이 텍스트 응답만으로 "작업이 완료되었다"고 선언하는 환각 차단.
   - **얻는 것**: 에이전트가 종료 선언 전 반드시 실제 검증 명령 결과(테스트 스위트 exit 0)를 직접 확인하도록 절차 강제.

### (나) 어떤 파일이 구현하는가

- `hooks/hooks.json`
- `hooks/session-start`
- `skills/using-superpowers/SKILL.md`
- `skills/subagent-driven-development/SKILL.md`
- `skills/dispatching-parallel-agents/SKILL.md`
- `skills/test-driven-development/SKILL.md`
- `skills/systematic-debugging/SKILL.md`
- `skills/verification-before-completion/SKILL.md`

### (다) AA에 이식 비용 추정

AA의 현재 상주 장치 9개(`frozen-guard`, `pm-write-guard`, `done-gate`, `post-tool-ledger`, `prompt-router`, `merge-gate`, `incident-brief`, `memory-sync`, `session-digest`)와 대조한 이식 비용:

- **SessionStart 핫-주입 이식**: AA의 `bridge/hooks/prompt-router.mjs` 및 `bridge/hooks/prompt-rules.json`이 이미 프롬프트 동적 주입을 처리하고 있으므로, `skills/using-superpowers/SKILL.md` 스타일의 스킬 탐색 인젝션을 `prompt-rules.json`에 추가하는 것은 매핑 1줄 작업 (**낮음, ~0.5일**).
- **Subagent-Driven Development (SDD) & 병렬 위임 절차 이식**: AA는 `done-gate`, `merge-gate`, `pm-write-guard` 등 게이트 통제는 매우 강하나, 서브에이전트에 정밀 지침을 내리는 위임 계약은 `prompt-rules.json`의 `delegation_contract` 문자열 수준이다. SDD/Worktree 분기 가이드를 `bridge/charter/coder-charter.md` 및 위임 템플릿에 정밀 이식하는 작업 (**보통, ~1~2일**).
- **TDD 및 체계적 디버깅(Systematic Debugging) 규칙 이식**: AA의 `bridge/hooks/done-gate.mjs` 게이트에 "실패 테스트 작성 확인"을 필수 스텝으로 결합하고 디버깅 프로토콜을 `coder-charter.md`에 명시화하는 작업 (**보통, ~1일**).

---

## 3부. 과잉 판정 — 개인 1인 운영에서 비용만 들고 이득 없는 것

1. **다중 에이전트/플랫폼 지원용 매니페스트 파편화 및 wrapper 스크립트 분기 복잡성**
   - superpowers는 Claude Code, Cursor, Copilot CLI, Kimi, OpenCode, Gemini, Hermes, Pi, Devin 등 수많은 플랫폼 호환성을 유지하기 위해 `hooks/run-hook.cmd`, `session-start` 쉘 스크립트 내부 플랫폼별 분기문(`CURSOR_PLUGIN_ROOT`, `CLAUDE_PLUGIN_ROOT`, `COPILOT_CLI` 등), `.codex-plugin`, `.cursor-plugin`, `.hermes-plugin`, `.kimi-plugin` 등 불필요한 설정 파일과 wrapper 코드를 다수 유지함.
   - 단일 에이전트 하네스(AA 1인 운영 환경)에서는 이러한 멀티 플랫폼 대응 코드가 결합도와 파편화 오버헤드만 가중시키므로 전량 불필요.
2. **시각화 그래프 자동 렌더링 파이프라인 (`skills/writing-skills/render-graphs.js` 등)**
   - 스킬 문서 내 Graphviz `.dot` 코드를 SVG로 변환하기 위해 Node.js 스크립트 및 테스트 툴링을 유지 관리함.
   - 1인 개발 환경에서는 Markdown 내 단순 텍스트 지침 또는 standard Mermaid 코드 블록으로 충분하며, 별도 빌드/렌더 파이프라인 유지는 비용 대비 이득이 없음.

---

```citations
hooks/hooks.json
hooks/session-start
skills/using-superpowers/SKILL.md
skills/subagent-driven-development/SKILL.md
skills/dispatching-parallel-agents/SKILL.md
skills/test-driven-development/SKILL.md
skills/systematic-debugging/SKILL.md
skills/verification-before-completion/SKILL.md
```
