# jwk C-패턴 조사 보고서

> **조사 목적**: 하네스 재설계의 참조 패턴 수집. 진단서(`harness-value-synthesis.md`) 결함 Ⅰ·Ⅱ·Ⅲ에 대응하는 구현 사례를 추출하고, 도입 시 생기는 새 문제를 함께 기술한다.
>
> **판정 기준**: PM 검수 (1) 핵심 질문 3개에 명시적 답변과 파일:줄 근거 (2) whiplash verdict 스키마 필드 전부 (3) 리포당 도입 문제 ≥1

---

## 0. 진단서 요약 — 조사 전제

| 결함 | 내용 |
|---|---|
| Ⅰ | 세션 넘어 축적되는 자산이 없다 (원장 증발) |
| Ⅱ | 규칙 42개 중 29개가 검사 장치 없는 선언 |
| Ⅲ | 게이트가 7경로 우회된다 |

---

## 1. whiplash-loop

### 핵심 질문 1: '1라운드 강제 리젝트'가 '짜 사람이 승인하지 않는다'를 기계화하는가?

**결론: 부분적으로 기계화하나, 동일한 문제는 아니다.**

#### 메커니즘 추적

`whiplash-reviewer.toml:19`:
```
Round 1 must return FAIL unless the correct action is immediate human escalation.
```

`SKILL.md:28`:
```
Round 1 is a mandatory calibration rejection unless the correct outcome is immediate human escalation.
```

**작동 원리**: 리뷰어가 Round 1에 항상 FAIL을 내야 한다는 **프롬프트 의무**가 agent 정의와 스킬 지침 양쪽에 중복 기재되어 있다. 우리 불변식 "짜 사람이 승인하지 않는다"와 구조가 유사하다.

**그러나 차이가 있다**:
- 우리 불변식: "짜 사람과 승인자가 동일 인물이어선 안 된다" (역할 분리)
- whiplash Round 1: "1라운드는 무조건 FAIL" (시간 분리 + 증거 요구)

**가짜 통과 방지 메커니즘**:

1. `whiplash-reviewer.toml:5` — `sandbox_mode = "read-only"`: 리뷰어가 직접 코드를 수정할 수 없다. 통과 선언 후 스스로 패치하는 경로가 물리적으로 차단된다.

2. `whiplash-reviewer-verdict.schema.json:72-92` — `evidence` 배열: 리뷰어는 통과 근거를 `kind`(test/lint/typecheck/build/manual/diff/reasoning) 및 `status`(pass/fail/not_run/unclear)로 구조화해 제출해야 한다. SKILL.md:36-44의 carry-forward 로직이 `evidence` 상태를 다음 라운드에 들고 돌아오므로 not_run 항목이 누적된다.

3. `SKILL.md:139-141` — "Do not present the task as complete until the reviewer passes it."

**핵심 한계**: 이 모든 것이 **프롬프트 지침**이다. 에이전트가 Round 1에 FAIL 대신 PASS를 출력해도 런타임이 이를 거부할 수단이 없다.

---

### verdict 스키마 필드 전부

파일: `.codex/agents/whiplash-reviewer-verdict.schema.json`  
`additionalProperties: false` (L4) — 스키마 외 필드 불허.

**최상위 필수 필드** (L5-16):

| 필드 | 타입 | 허용값 / 제약 |
|---|---|---|
| `decision` | string enum | `"pass"` \| `"fail"` |
| `summary` | string | minLength: 1 |
| `retryable` | boolean | — |
| `needs_human` | boolean | — |
| `continue_loop` | boolean | — |
| `loop_exit_reason` | string | — |
| `recommended_next_action` | string enum | `"finish"` \| `"retry_worker"` \| `"ask_human"` |
| `issues` | array of object | — |
| `evidence` | array of object | — |
| `worker_orders` | array of string | 각 항목 minLength: 1 |
| `proof_required` | array of string | 각 항목 minLength: 1 |

**`issues` 항목 필드** (L48):  
`severity`(low/medium/high/critical), `message`(str), `file`(str), `line`(int ≥1), `suggested_fix`(str)

**`evidence` 항목 필드** (L77):  
`kind`(test/lint/typecheck/build/manual/diff/reasoning), `status`(pass/fail/not_run/unclear), `details`(str)

---

### 도입 시 생기는 새 문제

1. **Round 1 의무 리젝트는 루프 인플레이션을 유발한다.** 완벽한 첫 답변도 FAIL이 된다. 5라운드 제한(`SKILL.md:30`) 안에 수렴하지 못하면 human escalation 처리되며, 이 경우 루프 자체가 낭비다.

2. **프롬프트 의무는 bypass 가능하다.** 트리거 키워드(`위플래쉬`/`플레처소환`)가 없으면 스킬 자체가 활성화되지 않는다(`SKILL.md:8`). 코더가 트리거를 생략하면 일반 응답이 나온다 — 우리 frozen-guard의 `FROZEN-OK` 주석 우회와 동일 구조다.

3. **서브에이전트 분리는 조건부다.** `SKILL.md:26`: "If subagent delegation is available in the current session and the user has explicitly asked". 조건이 없으면 같은 컨텍스트에서 역할 전환만 한다 — 짜 사람과 리뷰어가 물리적으로 분리되지 않는다.

4. **verdict 스키마가 Codex 전용이다.** 파일 경로가 `.codex/agents/`다. Claude Code 환경에는 이 에이전트 정의 방식이 작동하지 않는다.

---

## 2. oh-my-openagent

### 핵심 질문 2: '최고의 에이전트 하네스'라는 자칭의 근거와 구현 간극

**자칭 근거 (실제 코드에서 확인 가능한 것)**:
- 다중 에이전트 카테고리 라우팅 (`src/tools/delegate-task/tools.ts:49-54`)
- 스킬 자동 주입 파이프라인: `resolveSkillContent` → `buildSystemContent` (`tools.ts:143-148`, `prompt-builder.ts:41-71`)
- Sisyphus-Junior 에이전트 격리: category task를 별도 에이전트로 위임 (`tools.ts:116-118`)
- fallback chain을 통한 모델 가용성 관리 (`subagent-resolver.ts:161-167`)

**구현 간극 (파일:줄 근거)**:

| 자칭 | 실제 코드 |
|---|---|
| "최고의" — 리뷰/품질 보증 내포 | `.claude/agents/plan-reviewer.md` 에이전트는 user가 명시 요청 시만 사용. 자동 리뷰 루프 없음 |
| 스킬 자동 활성화 | `tools.ts:100`: `load_skills`는 **호출자가 명시 지정**(`REQUIRED - pass [] if no skills needed`). 자동이 아니다 |
| 에이전트 분리 | `subagent-resolver.ts:26-28`: `subagent_type` 비어 있으면 에러 반환. 분리는 호출자가 명시해야 함 |
| "짠 사람이 승인하지 않는다" 불변식 | 없음. `plan-reviewer.md:46`: "Only flag genuine issues" — 강제 리젝트 없음 |

**핵심 간극**: `buildSystemContent`(`prompt-builder.ts:41-71`)가 skillContent를 에이전트 프롬프트 앞에 붙이는 것은 구현되어 있다. 그러나 **어떤 스킬을 언제 주입할지 결정하는 자동화 로직이 없다**. `load_skills=[]`를 넘기면 스킬 없이 실행된다 — 일반 에이전트 호출과 동일하다.

### 도입 시 생기는 새 문제

1. **Opencode 플랫폼 종속성.** `tools.ts:1`: `import { tool } from "@opencode-ai/plugin"`. Claude Code 환경에서는 이 플러그인 인터페이스가 없다. 포팅하려면 전체 plugin 인터페이스를 재구현해야 한다.

2. **`load_skills` 강제 요구가 자동화를 막는다.** `tools.ts:134-139`: `load_skills`가 undefined이면 에러를 던진다. 호출자가 매번 스킬 목록을 명시해야 하므로, "PM이 기억해야 하면 없는 것과 같다"(진단서 §V4) 문제가 그대로 남는다.

3. **category ↔ subagent_type 상호 배타 설계가 에러를 숨긴다.** `tools.ts:113-118`: 둘 다 넘기면 category가 조용히 이긴다. Note가 출력되지만 예외는 아니다. 잘못된 호출이 통과된다.

4. **Sisyphus-Junior 직접 호출 차단(`subagent-resolver.ts:32-39`)이 디버깅을 막는다.** 실제 오류가 Sisyphus-Junior 내부에서 나도 직접 재현할 수 없다.

---

## 3. claude-code-infrastructure-showcase

### 핵심 질문 3: 스킬 자동활성화 — showcase가 charter 미배선 문제를 어떻게 푸는가

우리 charter는 "어떤 디스패치에도 주입되지 않는다"(진단서 §V4). showcase의 구체 구현:

#### 구현 체인 (5단계)

**Step 1** — `settings.json:19-27`: `UserPromptSubmit` 훅에 shell 스크립트 등록.
사용자가 프롬프트를 제출할 때마다 Claude Code 런타임이 자동으로 훅을 실행한다 — PM 기억 불필요.

```json
"UserPromptSubmit": [{
  "hooks": [{"type": "command",
    "command": "$CLAUDE_PROJECT_DIR/.claude/hooks/skill-activation-prompt.sh"}]
}]
```

**Step 2** — `skill-activation-prompt.sh:4-5`: stdin으로 들어오는 훅 JSON을 TypeScript로 전달.
```bash
cd "$CLAUDE_PROJECT_DIR/.claude/hooks"
cat | npx tsx skill-activation-prompt.ts
```

**Step 3** — `skill-activation-prompt.ts:39-46`: stdin에서 `prompt` 필드 추출, `skill-rules.json` 로드.
```typescript
const data: HookInput = JSON.parse(readFileSync(0, 'utf-8'));
const prompt = data.prompt.toLowerCase();
const rules = JSON.parse(readFileSync(rulesPath, 'utf-8'));
```

**Step 4** — `skill-activation-prompt.ts:51-78`: keyword 매칭 + 정규식 intent 매칭.
```typescript
const keywordMatch = triggers.keywords.some(kw => prompt.includes(kw.toLowerCase()));
const intentMatch = triggers.intentPatterns.some(pattern =>
    new RegExp(pattern, 'i').test(prompt));
```

**Step 5** — `skill-activation-prompt.ts:81-119`: 우선순위별 stdout 출력. Claude Code가 이 출력을 모델 컨텍스트에 주입한다.

**`skill-rules.json` 스키마**: 스킬별 `type`(guardrail/domain), `enforcement`(block/suggest/warn), `priority`, `promptTriggers`(keywords + intentPatterns), `fileTriggers`(pathPatterns + contentPatterns).

`enforcement: block` 스킬(`skill-rules.json:88-89`)은 스킬 사용 전 실행을 차단 메시지로 막는다 — 진단서 Ⅲ(게이트 우회)에 대한 showcase의 답: **프롬프트 제출 시점 선제 개입**.

#### 우리 charter 배선에 직접 적용 가능한 최소 구현

```json
// .claude/settings.json에 추가
"UserPromptSubmit": [{"hooks": [{"type": "command",
  "command": "$CLAUDE_PROJECT_DIR/.claude/hooks/charter-check.sh"}]}]
```
charter 키워드(구현, 배포, merge 등) 포함 프롬프트에서 charter 파일을 읽어 맥락에 주입.

### 도입 시 생기는 새 문제

1. **`enforcement: block`은 모델 단에서 강제되지 않는다.** `skill-rules.json:88`의 `"enforcement": "block"`은 훅이 stdout으로 메시지를 출력하는 것뿐이다(`skill-activation-prompt.ts:119`: `console.log(output)`). 출력이 모델 컨텍스트에 주입되지만, 모델이 그 메시지를 무시하면 통과된다. 진정한 차단은 exit code 2가 필요하다 — 이 구현에는 없다. **진짜 block이 아니다**.

2. **`CLAUDE_PROJECT_DIR` 미설정 시 조용히 실패한다.** `skill-activation-prompt.ts:44`: `process.env.CLAUDE_PROJECT_DIR || '$HOME/project'`. 변수 미설정 시 리터럴 `$HOME/project`를 경로로 사용 — 존재하지 않으면 예외 발생, catch 후 `process.exit(1)`. Claude Code는 훅 오류를 무시하고 계속 진행한다. **fail-open**.

3. **`fileTriggers`가 미구현이다.** `skill-rules.json:64-85`에 `fileTriggers.pathPatterns`와 `contentPatterns`가 정의되어 있지만, `skill-activation-prompt.ts`의 매칭 로직(L51-78)은 `promptTriggers`만 처리한다. `fileTriggers`를 읽는 코드가 없다 — 문서와 구현 불일치.

4. **세션 내 스킬 중복 알림.** `skill-rules.json:144`: `"sessionSkillUsed": true` skip condition이 있으나, `skill-activation-prompt.ts`에 session 상태 추적 코드가 없다. 매 프롬프트마다 같은 스킬 알림이 반복된다.

---

## 4. 종합: 이식 가능한 패턴

| 패턴 | 출처 파일:줄 | 우리 결함 대응 | 이식 주의사항 |
|---|---|---|---|
| `UserPromptSubmit` 훅으로 charter/스킬 자동 주입 | showcase `settings.json:19-27` | 결함 Ⅱ·V4(배선 없는 선언) | exit code 구분 필요 (0=continue, 2=block) |
| verdict 스키마로 리뷰어 출력 구조화 | whiplash `whiplash-reviewer-verdict.schema.json:1-110` | 결함 Ⅱ(검사 장치 없는 선언) | 스키마 준수 강제할 validator 별도 필요 |
| Round 1 강제 리젝트로 증거 요구 | whiplash `SKILL.md:28`, `whiplash-reviewer.toml:19` | 결함 Ⅱ·Ⅲ(우회 방지) | 트리거 키워드 없으면 비활성화됨 |
| `skill-rules.json` keyword/intent 매칭 | showcase `skill-rules.json`, `skill-activation-prompt.ts:51-78` | 결함 V4 | `fileTriggers` 미구현 상태 주의 |
| `sandbox_mode = "read-only"` 리뷰어 격리 | whiplash `whiplash-reviewer.toml:5` | 결함 Ⅲ(게이트 우회) | Codex 전용; Claude Code 동등물 = 별도 서브에이전트 |

---

## 5. 판정

| 리포 | 실증적 장점 | 치명 한계 |
|---|---|---|
| **whiplash-loop** | verdict 스키마 구조화, Round 1 강제 FAIL 패턴 | 전부 프롬프트 의무; bypass 가능; Codex 전용 에이전트 정의 |
| **oh-my-openagent** | 스킬-프롬프트 주입 파이프라인 구현됨 | Opencode 플랫폼 종속; `load_skills` 수동 지정 필수; 자동화 불완전 |
| **showcase** | `UserPromptSubmit` 훅 배선이 실제 작동함 | `enforcement: block`이 진짜 차단 아님; `fileTriggers` 미구현; fail-open |

**세 리포 모두 동일한 근본 문제를 가진다**: 핵심 보장이 모델의 프롬프트 순응에 달려 있고, 런타임 수준의 기계적 강제가 없다. 우리 하네스의 결함 Ⅲ(7경로 우회)와 구조적으로 같다.

진단서 §4의 결론 — "이 하네스는 PM이 약속을 지킬 때 작동한다" — 은 세 리포에도 동등하게 적용된다.
