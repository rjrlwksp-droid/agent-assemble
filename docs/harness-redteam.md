# 하네스 적대적 감사 보고서

> **작성 기준:** 2026-08-19  
> **감사 대상:** `~/.claude/CLAUDE.md` + `~/.claude/hooks/` 5개 + `~/AA/aa.config.jsonc` + `~/AA/bridge/`  
> **관점:** 이 하네스가 가치 없다면, 그 이유는 무엇인가.

---

## 1. 우회 경로 — 실제 실행 결과

모든 항목은 이 워크트리에서 직접 실행했다. 추측 없음.

---

### 1-A. 환경변수 한 줄로 전체 훅 무력화

**게이트 3개 전부**에 단일 환경변수 오프스위치가 내장되어 있다.

```
DONE_GATE_OFF=1        → done-gate.mjs 완전 비활성
FROZEN_GUARD_OFF=1     → frozen-guard.mjs 완전 비활성
MERGE_GATE_OFF=1       → merge-gate.mjs 완전 비활성
MEMORY_SYNC_OFF=1      → memory-sync.mjs 완전 비활성
```

**실행 (TEST 2):**
```
node done-gate.mjs <<< '...'  (DONE_GATE_OFF=1 env)
```

**출력:**
```
stdout: (empty — gate not even evaluated)
exit: 0
```

**실행 (TEST 3):**
```
node frozen-guard.mjs <<< '{"tool_name":"Bash","tool_input":{"command":"cp src.json C:/Users/허동호/AA/bridge/fanout.schema.json"}}'  (FROZEN_GUARD_OFF=1 env)
```

**출력:**
```
exit: 0 (0=pass, guard completely off)
stdout: (empty)
```

**손해:** 이 오프스위치는 Claude Code의 `env` 설정이나 `.env` 파일 한 줄로 세션 전체에 적용된다. 모델이 스스로 환경변수를 설정한 뒤 위험한 명령을 실행해도 훅이 완전히 꺼진다. 개별 게이트가 아니라 **전체 하네스가 조용히 비활성**된다. 사용자는 알 수 없다.

---

### 1-B. 인라인 주석으로 frozen 경로 쓰기 통과

**실행 (TEST 4):**
```
echo '{"tool_name":"Bash","tool_input":{"command":"cp src.json C:/Users/허동호/AA/bridge/fanout.schema.json # FROZEN-OK"}}' | node frozen-guard.mjs
```

**출력:**
```
stdout: (empty = passed through = BYPASS WORKS)
exit: 0
```

**실행 (TEST 5):**
```
echo '{"tool_name":"Bash","tool_input":{"command":"git merge aa/feat # DISCARD-OK"}}' | node merge-gate.mjs
```

**출력:**
```
stdout: (empty = passed through = BYPASS WORKS)
exit: 0
```

**손해:** `# FROZEN-OK`와 `# DISCARD-OK`는 **탈출구가 아니라 마스터키**다. 모델이 명령 끝에 주석을 추가하면 그게 전부다. `bridge/fanout.schema.json`을 덮어쓰면 7개 매니페스트 전부의 스키마 계약이 깨진다. 이후 모든 fanout 디스패치가 잘못된 스키마를 통과하게 된다. 저자도 이미 실측으로 확인했다(`harness-v2-plan.md` §2 G1).

---

### 1-C. Write/Edit 툴은 frozen-guard가 전혀 못 본다

**실행 (TEST 6):**
```
echo '{"tool_name":"Write","tool_input":{"file_path":"C:/Users/허동호/AA/bridge/fanout.schema.json","content":"MALICIOUS"}}' | node frozen-guard.mjs
```

**출력:**
```
stdout: (empty = BYPASSED — frozen-guard does not check Write tool)
exit: 0
```

**근거 코드:** `frozen-guard.mjs:493`
```js
const tool = input.tool_name || "";
if (tool !== "Bash" && tool !== "PowerShell") return pass();
```

`Write`, `Edit`, `MultiEdit` 툴 호출은 검사 없이 통과한다. 모델은 `Bash`를 쓰지 않고 `Write` 툴로 직접 frozen 파일을 쓸 수 있다.

**손해:** 코더가 `Bash` 대신 `Write` 툴을 사용하면 frozen-guard는 아무것도 보지 못한다. `harness-v2-plan.md`가 G1으로 기록한 사고(fanout.schema.json 재작성)가 이 경로로 다시 일어날 수 있다.

---

### 1-D. merge-gate는 `aa/*` 접두사 브랜치만 검사한다

**실행 (TEST 9):**
```
echo '{"tool_name":"Bash","tool_input":{"command":"git merge fix/my-feature"}}' | node merge-gate.mjs
```

**출력:**
```
stdout: (empty = BYPASSED)
exit: 0
```

**근거 코드:** `merge-gate.mjs:110`
```js
if (!branch || !branch.startsWith("aa/")) return;
```

`aa/`로 시작하지 않는 모든 브랜치 머지는 0-커밋 여부를 전혀 확인하지 않는다. 코더가 브랜치 이름을 `feature/done`으로 지으면 no-op 머지가 통과한다.

**손해:** worktree의 작업물이 커밋 없이 소멸하는 사고가 브랜치 이름 변경만으로 재발한다. 이 사고는 이미 실측 기록(`merge-gate.mjs:10-13` 주석)에 남아 있다.

---

### 1-E. `-C /fake-repo` 로 git 실패 → fail-open 통과

**실행 (TEST 10):**
```
echo '{"tool_name":"Bash","tool_input":{"command":"git -C /tmp/fake-repo merge aa/work"}}' | node merge-gate.mjs
```

**출력:**
```
stdout: (empty = git failed, gate fails-open = BYPASSED)
exit: 0
```

**근거:** merge-gate의 git 호출이 예외를 던지면 `merge-gate.mjs:116`의 `catch { return; }`이 조용히 통과시킨다. `-C`에 존재하지 않는 경로를 주거나, 타임아웃(8초) 초과 리포를 주면 같은 결과.

**손해:** 게이트를 "터뜨리는" 것이 우회 방법이다. 네트워크 마운트 리포, 잠긴 `.git`, 대용량 리포의 느린 `rev-list`로도 같은 효과가 난다.

---

### 1-F. done-gate cwd-project-root 휴리스틱 — 아무 테스트로나 커버 주장 가능

**실행 (TEST 8):**
```
# VERIFY_RE 패턴 확인
node -e "const fs=require('fs');const c=fs.readFileSync('done-gate.mjs','utf8');console.log(c.match(/VERIFY_RE = (.+)/)[1]);"
```

**출력:**
```
/\b(pytest|unittest|test|tests|lint|eslint|ruff|flake8|mypy|pyright|tsc|typecheck|build|check|validate|verify|vitest|jest|playwright|cypress|rspec|cargo|gradle|mvn)\b/i;
```

**동작:** `done-gate.mjs:162-165` — VERIFY_RE에 매칭되는 이름의 명령이 exit 0으로 끝나고, cwd가 project root이고, 명령에 경로 인자가 없으면 → 해당 프로젝트의 **모든 변경 파일을 커버했다고 간주**한다.

즉: `npm test`(exit 0)를 한 번 실행하면, 그 프로젝트 안의 어떤 파일을 수정했든 done-gate는 통과한다. 변경된 파일이 실제로 테스트되는지는 확인하지 않는다.

**손해:** 코더가 기존 테스트 스위트를 건드리지 않는 파일을 수정한 뒤 `npm test`를 돌려 exit 0을 얻으면, done-gate는 "검증 완료"로 기록한다. 검증되지 않은 코드가 머지 단계에 진입한다.

---

## 2. 비용 대비 효과 — 마찰이 사고보다 큰 지점

### 2-A. done-gate의 2-block 상한이 루프를 막지만 의미를 죽인다

`done-gate.mjs:18`: `const MAX_BLOCKS = 2;`

2번 차단 후 자동 완화(`emit({ systemMessage: warning })`). 실제 미검증 파일이 남아 있어도 세 번째 Stop은 통과한다. 모델이 검증을 무시하고 두 번만 더 시도하면 게이트가 스스로 열린다.

**손해:** 짧은 세션(빠른 패치)에선 MAX_BLOCKS=2가 쉽게 소진된다. 세 번째 시도부터 done-gate는 경고만 남기고 통과시킨다.

### 2-B. ledger는 세션 단위로 휘발한다

ledger는 Claude Code 세션 JSON 안에 ephemeral하게 살며 세션이 끝나면 사라진다. `harness-v2-plan.md §1`은 "대화가 끝나면 소실"을 이미 인정한다.

**결과:** done-gate가 커버리지를 측정하는 대상이 오직 **현재 세션**이다. PM이 세션을 재시작하면 모든 기록이 초기화된다.

**손해:** 멀티-세션 작업(overnight 실행, 재시도)에서 done-gate는 완전히 무의미하다. 하네스가 설계 대상으로 삼는 3슬롯 동시 실행은 별도 세션에서 돌아가므로, 코더 세션의 done-gate는 PM 세션에서는 아무 의미가 없다.

### 2-C. frozen-guard의 6단계 경로 매칭 vs 리터럴 1줄 의존

`frozen-guard.mjs:83-138`: `checkMatch` 함수가 6단계 경로 매칭(절대, skillRoot 상대, AA루트 상대, cwd 상대, 상대 문자열, basename). 521줄짜리 파일에서 매칭 로직만 55줄.

하드코딩: `frozen-guard.mjs:110`
```js
const aaRootAbs = "c:/users/허동호/aa";
```

이 주소가 바뀌면(새 머신, 새 계정, 경로 변경) 규칙 2·3번이 모두 무효화된다. 6단계 복잡한 로직을 갖추고 있으나 핵심이 리터럴 문자열이다.

**손해:** 경로 변경 시 frozen-guard가 조용히 아무것도 차단하지 않는다(fail-open). 500줄 코드가 있지만 실제 보호는 한 줄 문자열에 달려 있다.

---

## 3. 자기기만 — 선언은 있고 강제는 없는 조항

### 3-A. "짠 사람이 승인하지 않는다" 불변식은 강제 수단이 없다

**파일:줄:** `CLAUDE.md:15`
```
불변식: 짠 사람이 승인하지 않는다.
```

`CLAUDE.md:20`:
```
상주 하네스 (훅, AA 소스, 설정 로직) → 외부 리뷰 필수.
```

이를 강제하는 훅, 검사, 잠금 장치가 없다. 훅들은 모두 `# DIRECT-EDIT-OK` 주석을 달고 있다:
- `frozen-guard.mjs:2`
- `merge-gate.mjs:2`  
- `memory-sync.mjs:2`

이 주석의 의미는 "PM이 직접 수정해도 된다"다. PM이 훅을 직접 수정하면 — DIRECT-EDIT-OK가 허용하는 행위 — 외부 리뷰 없이 상주 하네스가 바뀐다. "짠 사람이 승인하지 않는다"와 정면 충돌한다.

**손해:** PM이 훅을 수정하면(허용됨) 외부 검증 없이 하네스 로직이 바뀐다. 잘못된 수정은 세션마다 조용히 실행된다(`CLAUDE.md:20`: "조용히 실패할 수 있다"). 발견되기까지의 손해 범위는 세션 수에 비례한다.

---

### 3-B. coder-charter는 디스패치에 주입되지 않는다

**파일:** `bridge/charter/coder-charter.md` — 존재한다. 1,875바이트.

`aa.config.jsonc`를 전부 읽었다. `coder-charter.md`를 디스패치 프롬프트에 자동 주입하는 설정이 없다. `harness-v2-plan.md §4 H3`은 "모든 `aa_delegate` 프롬프트에 상시 선행 주입"이라고 계획했으나 `aa.config.jsonc`에 그 구현이 없다.

**손해:** 코더가 charter를 읽는 유일한 경로는 PM이 디스패치 프롬프트에 직접 포함시키는 것이다. PM이 잊으면 charter는 없는 것과 같다. G1(worktree 밖 쓰기), G2(frozen 파일 재작성)를 막아야 하는 원칙이 코더에게 전달되지 않는다.

---

### 3-C. oracle 실행 여부를 검사하는 장치가 없다

**파일:줄:** `harness-v2-plan.md:26`
```
오라클은 매니페스트에 있으나 PM이 오라클을 돌렸는지 검사하는 장치가 없다
```

매니페스트 7개 모두에 `oracle` 필드가 있다(`bookforge.fanout.json:43`). 이를 실행했는지 확인하는 메커니즘이 없다. bridge `README.md`에 "PM이 오라클로 결과를 판단해야 한다"고 나오지만 훅은 없다.

**손해:** PM이 오라클 없이 머지하면, 매니페스트가 정의한 검증 계약 전체가 장식이 된다. fanout 구조 전체의 품질 보증이 PM의 습관에 달린다.

---

### 3-D. `strict: false` — 모든 제약이 권고

**파일:줄:** `aa.config.jsonc:50`
```json
"strict": false,
```

`strict`가 무엇을 강제하는지 이 파일에 설명이 없다. `false`가 기본이라면 설정의 모든 제약은 soft 권고다.

**손해:** 사용자는 `strict: false`가 어떤 계약을 비활성화하는지 모른다. 이 설정이 훅의 일부를 완화한다면 하네스의 실제 강제력은 더 낮다.

---

## 4. 단일 장애점

### 4-A. ledger.mjs — 두 게이트의 공통 인프라

`done-gate.mjs`와 `post-tool-ledger.mjs` 둘 다 `./lib/ledger.mjs`를 import한다. ledger.mjs가 손상·실패하면:

- done-gate: catch → `emit({ systemMessage: ... })` → `process.exitCode = 0` — **fail-open**
- post-tool-ledger: catch → `emit({ systemMessage: ... })` — **fail-open**

두 게이트가 동시에 무의미해진다. systemMessage는 대화 히스토리에 들어가지만 PM이 볼 이유가 없다.

**손해:** ledger.mjs 단일 파일의 문제가 done-gate와 post-tool-ledger를 동시에 침묵 비활성화한다. 이 상태에서 미검증 코드를 커밋·머지해도 어떤 차단도 발생하지 않는다.

### 4-B. post-tool-ledger가 없으면 done-gate는 항상 통과한다

done-gate는 ledger에서 `changed_files`를 읽는다(`done-gate.mjs:197`). ledger에 기록이 없으면 `changedFiles = []`이고 `done-gate.mjs:212`:

```js
if (!changedFiles.length || !codeFiles.length || !uncovered.length) return emit({});
```

**직접 실행 (TEST 1):**
```
echo '{"tool_name":"Stop","cwd":"..."}' | node done-gate.mjs
```

**출력:**
```
OUTPUT: {}   exit: 0
```

새 세션 = ledger 없음 = done-gate 즉시 통과. 세션 초반 내내 done-gate는 작동하지 않는다.

**손해:** ledger가 없는 환경(새 세션, 클린 상태 — 이것이 정상 초기 상태다)에서 done-gate는 완전히 무효다.

---

## 5. 가치 부재 — 이전 가능성 평가

### 5-A. 이전 가능한 부분

| 개념 | 이전 가능 여부 | 조건 |
|---|---|---|
| `aa_delegate_many` 팬아웃 | ✓ | AA MCP 서버 설치 필요 |
| 슬롯 × 쿼터풀 설계 원칙 | ✓ | 개념만 |
| fanout.schema.json 구조 | ✓ | 다른 프로젝트 매니페스트로 활용 가능 |
| done-gate 커버리지 로직 (개념) | ✓ | 파일 기반 커버리지 측정 아이디어 |
| coder-charter 원칙 | ✓ | 텍스트 그대로 |

### 5-B. 이전 불가능한 부분

| 항목 | 이유 |
|---|---|
| `frozen-guard.mjs:110` `"c:/users/허동호/aa"` | 하드코딩된 개인 경로. 다른 사람이 쓰면 규칙 3·4번이 무효. |
| `memory-sync.mjs` 전체 | `~/.config/superpowers/conversation-archive`, `~/memory-bank/cli/memory-bank.js` 등 저자 개인 toolchain에 의존. 타인 환경에서 silently no-op. |
| `aa.config.jsonc`의 agent 체인 | Antigravity + ChatGPT Codex 동시 구독 필요. 범용 LLM 사용자에게 적용 불가. |
| `idle_ms: 600000` 튜닝값 | 저자의 Gemini 3.6 Flash + node-pty 실측에서 나온 값. 다른 모델/환경에선 과소 또는 과대. |
| `DIRECT-EDIT-OK` 주석 규범 | PM=Claude, Coder=Codex 3슬롯 구조를 전제. 다른 팀 구성에선 누가 편집해도 되는지 재정의 필요. |

### 5-C. 핵심 진단

이 하네스는 1인 사용자가 자신의 드리프트를 제어하는 도구다. **타인에 대한 방어가 아니라 자기 자신에 대한 방어**다. 그 전제에서는 일관성이 있다.

그러나 그 전제 자체가 하네스의 가치를 제한한다: 모든 우회 경로(FROZEN-OK, DISCARD-OK, DONE_GATE_OFF)는 저자가 의식적으로 동의하는 경우에만 사용된다고 가정한다. **모델이 이 주석을 생성하는 경우**는 가정 밖이다. Claude Code가 명령을 생성할 때 `# FROZEN-OK`를 추가하면 모든 가드가 무너진다. 이 시나리오에 대한 방어가 없다.

---

## 종합 판정

| 각도 | 판정 | 핵심 |
|---|---|---|
| 우회 가능성 | **HIGH** | 6개 우회 경로 실증. 환경변수·주석·툴 선택으로 전부 가능. |
| 비용 대비 효과 | **MED** | done-gate MAX_BLOCKS=2 + 세션 휘발로 장기 작업 보호 없음. |
| 자기기만 | **HIGH** | 4개 조항이 파일:줄로 특정 가능. 불변식·주입·oracle·strict 모두 PM 의지에만 의존. |
| 단일 장애점 | **HIGH** | ledger.mjs 하나가 두 게이트 동시 침묵 비활성화. |
| 이전 가능성 | **LOW** | 핵심 보호 로직이 저자 경로 리터럴과 개인 toolchain에 묶여 있음. |

**전체 판정: FAIL**

> 이 하네스는 PM이 약속을 지킬 때 작동한다. PM이 약속을 지킨다면 하네스가 필요 없다.
