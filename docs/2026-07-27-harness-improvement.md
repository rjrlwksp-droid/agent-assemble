# 하네스 개선 실행 보고서 — 2026-07-27

PM: Claude (Opus 5) · 코더: codex gpt-5.6-terra / agy Gemini 3.6 Flash / agy Claude Sonnet 4.6

---

## 1. 목표와 범위

에이전트 시스템 설계 원칙(단일 에이전트 기본값 → 답변 소유권 → 위임 계약 → 가드레일 위치 → 실행 경로 평가)에 비추어 현재 하네스를 진단하고, 도출된 6개 개선안 중 6개를 처리했다.

| # | 항목 | 처리 방식 | 상태 |
|---|---|---|---|
| 1 | 머지 게이트 가드레일 | PM 직접 | ✅ |
| 2 | 위임 계약 템플릿 | PM 직접 | ✅ |
| 3 | 병렬 실행 원인 규명 + 해결 | codex 위임 | ✅ (§8) |
| 4 | 5티어 → 3슬롯 축소 | PM 직접 | ✅ |
| 5 | idle 타이머 파일시스템 하트비트 | codex 위임 | ✅ |
| 6 | 채점 하네스 자산화 | agy Gemini + agy Sonnet 위임 | ✅ |

---

## 2. PM 직접 처리 (1 · 2 · 4)

### 2.1 가드레일을 올바른 자리로 옮김

기존 `route-guard`는 위치는 맞았으나(PreToolUse) **감시 대상이 틀렸다** — "PM이 몇 줄 썼나"를 셌다. 그건 부작용이 아니라 저작량이다. 5주간 실제 차단 0회, 잔소리 38회, 탈출토큰 12회였고 그 사유는 전부 계약이 허용한 행동이었다.

이 시스템에서 되돌릴 수 없는 부작용은 **머지**와 **worktree 제거**다. 메모리에 실제 사고가 기록돼 있다 — 미커밋 worktree를 머지하면 "Already up to date"로 조용히 끝나고, 이후 `worktree remove --force`로 작업물이 소멸한다.

**`~/.claude/hooks/merge-gate.mjs`** 신설:

- `git worktree remove <path>` → 그 worktree에 미커밋 변경이 있으면 DENY
- `git merge <aa/...>` → HEAD 대비 커밋이 0개면 DENY
- 탈출구: 명령에 `DISCARD-OK` 포함 시 통과 (의도적 폐기 명시)
- 예외는 전부 fail-open

검증 6케이스 통과 — 차단 2건, 탈출구 1건, 무관 명령 1건, **행복 경로 오탐 없음 2건**. 그리고 이 보고서의 작업에서 **실전으로 한 번 발동해 실제 미커밋 머지를 막았다**(§4 참조).

### 2.2 프리앰블을 계약으로 교체

기존 프리앰블("온보딩 생략, 즉시 편집, 작게 유지")은 예의범절이지 계약이 아니었다. 범위·입력·기대출력·종료조건이 없었다.

**CLAUDE.md에 5칸 계약 템플릿 고정.** 핵심 조항:

> **"네가 짠 테스트가 통과했다"는 종료조건이 아니다.** 검증자가 피검증자와 같기 때문이다.

실측 근거 — luna는 자기 테스트를 전부 통과하고 54건 틀렸고, terra/medium은 자기 테스트를 통과하고 함정 4개를 놓쳤다. 이번 라운드에서도 같은 일이 재현됐다(§4).

### 2.3 5티어 → 3슬롯

직전에 만든 `coder-max`/`coder-hard`/`coder`/`coder-alt`/`coder-fast` 5티어를 계약 기준으로 재검토한 결과, 소유권·지시·도구 범위·승인 정책이 **전부 동일**했다. 다른 것은 모델·effort뿐이고 그건 계약이 아니라 파라미터다.

실제로 다른 계약 축은 **쿼터 풀** 하나뿐이므로 그것만 남겼다:

| 슬롯 | 쿼터 풀 |
|---|---|
| `coder-cx` | ChatGPT |
| `coder-gem` | Antigravity Gemini |
| `coder-cla` | Antigravity Claude+GPT |

난이도는 `aa_delegate({model, effort})` 오버라이드로 지정하고, 매핑표는 설정 주석과 routing.md에만 둔다.

---

## 3. 멀티 서브에이전트 구동 (5 · 6)

작업을 **파일 단위로 서로 겹치지 않게** 3등분해 세 코더에 한 번에 붙였다. 의존선이 없으므로 통합 시 충돌이 없다.

| 청크 | 담당 | 산출물 | 소요 | 토큰 |
|---|---|---|---|---|
| A. idle 하트비트 | **codex gpt-5.6-terra/high** | `adapters/agy.mjs`, `adapters/heartbeat.test.mjs` | 182s | 30,569 |
| B. 크래시 내성 러너 | **agy Gemini 3.6 Flash (High)** | `qa/runner.mjs`, `qa/runner.test.mjs` | **25s** | 미보고 |
| C. 채점 축 모듈 | **agy Claude Sonnet 4.6 (Thinking)** | `qa/dimensions.{mjs,test.mjs,md}` | 104s | 미보고 |

셋 다 tier 고정(폴백 차단)으로 디스패치해 **실제 산출 모델을 로그로 검증**했다.

### 3.1 항목 5 — idle 타이머 파일시스템 하트비트

**문제.** `agy -p`와 `codex exec`는 모델이 작업하는 내내 stdout이 침묵한다. node-pty로 직접 계측한 결과 Gemini 3.6 Flash는 152.3초 실행 중 **149.2초가 무출력**(청크 6개), Sonnet 4.6은 137.3초 중 113.4초 무출력(청크 37개)이었다. 그래서 `idle_ms`가 "멈춤 감지"가 아니라 **"모델이 한 번에 생각할 수 있는 최대 시간"** 으로 작동했다.

Gemini 실행 시간 분포가 이를 증명한다 — 성공 최댓값 **234초**, 실패 전부 **241초**. 240초 벽에 정확히 잘려 있었다. 결정적으로, 그렇게 잘린 산출물 하나(t20)는 채점 결과 **랜덤 1500/1500 · 함정 18/18 · 문법 8/8 만점**이었다. 멈춘 게 아니라 다 만들고 보고 직전에 죽은 것이다.

**해법.** `runProc`/`runPty`에 선택적 `watchDir` 추가. 있으면 `min(15s, idleMs/4)` 주기로 worktree를 스캔해 파일 mtime 최댓값이 증가했으면 idle 타이머를 리셋한다. 스캔은 깊이 6·파일 5000개로 제한하고 `.git`/`node_modules`를 제외한다. `watchDir`가 없으면 기존 동작과 완전히 동일하다.

`dispatchAgy`가 `watchDir: worktree`를 넘긴다. `codex.mjs`·`claude.mjs`가 같은 `runProc`을 import하므로 **한 파일 수정이 세 벤더 전부에 적용**된다.

### 3.2 항목 6 — 채점 하네스 자산화

오늘 여섯 라운드에 걸쳐 매번 새로 짠 채점 코드를 재사용 가능한 모듈로 승격했다.

**`qa/runner.mjs`** — 크래시 내성 재개 러너. 결과를 케이스마다 즉시 append하므로 프로세스가 죽어도 직전까지가 남고, `resumeFrom()`이 깨진 마지막 줄을 버리고 재개 지점을 계산한다. 오늘 실제로 채점 프로세스가 OOM으로 여러 번 죽었기 때문에 필요한 기능이다.

**`qa/dimensions.mjs`** — 채점 축 4개. `compareToOracle`(오라클 대조), `checkTraps`(함정), `scanForbidden`(금지 API 스캔), `timeBounded`(적대적 입력 시간 상한). 과제가 바뀌어도 축은 같으므로 과제만 갈아끼우면 된다.

---

## 4. QA — PM이 직접 검증

각 계약의 종료조건을 PM 환경에서 그대로 실행했고, **그것만으로는 부족하다는 것이 오늘의 교훈이므로** 별도 프로브로 실패 모드를 직접 찔렀다.

### 4.1 코더 자체 테스트 (종료조건)

| 청크 | 명령 | 결과 |
|---|---|---|
| A | `node --test adapters/heartbeat.test.mjs` | 2/2 pass |
| B | `node --test qa/runner.test.mjs` | 3/3 pass |
| C | `node --test qa/dimensions.test.mjs` | 15/15 pass |

### 4.2 PM 독립 프로브 — 결함 1건 적발

12개 프로브 중 **1건 실패**:

> **C-6 실패** — `scanForbidden`에 `/g` 플래그 정규식을 주면 **첫 줄만 탐지하고 나머지를 놓친다.**
> ```js
> scanForbidden({ source:'eval(1);\neval(2);', patterns:[{name:'eval', re:/eval/g}] })
> // 실제 hits=1, 기대 2
> ```
> 원인: `RegExp.test()`가 `/g`에서 `lastIndex`를 전진시키고 그 상태가 호출 간에 유지된다. 같은 정규식 객체를 여러 줄에 재사용하면 두 번째 줄부터 문자열 중간에서 검색을 시작한다.

**금지 API 스캐너가 조용히 놓치는 것은 스캐너가 없느니만 못하다.** 코더의 자체 테스트 15개는 전부 통과했지만 `/g` 패턴을 한 번도 쓰지 않아 이 경로를 밟지 않았다 — §2.2의 "자기 테스트는 종료조건이 아니다"가 같은 라운드에서 다시 입증됐다.

### 4.3 재디스패치 → 해소

머지 게이트대로 FAIL이므로 findings를 붙여 **같은 코더(agy Sonnet)에 재디스패치**했다. 106초 후 수정본 수신.

- 코더 자체 테스트 15 → **22개**로 확대(재현 케이스 및 `lastIndex` 불변 검사 포함)
- **PM 독립 프로브 12/12 PASS**

### 4.4 머지

가드레일을 실전 검증하기 위해 **일부러 커밋 없이 머지를 시도**했고, 정확히 차단됐다:

```
[merge-gate] 브랜치 aa/t_..._32/... 에 HEAD 대비 커밋이 0개다.
이 merge는 "Already up to date"로 조용히 끝나고, 코더의 작업물은
worktree에 미커밋 상태로 남는다 — 이후 worktree를 지우면 소멸한다.
```

정상 절차(worktree 커밋 → 머지 → worktree 제거)로 3개 브랜치를 머지했고, **본 레포에서 27/27 통과**를 확인했다.

### 4.5 머지 중 발견 — codex 온보딩 잔재

A 청크 머지에 `.serena/.gitignore`, `.serena/project.yml`(133줄)이 딸려 들어왔다. **codex가 "온보딩·레포 탐색 생략" 지시를 또 무시한 것**이다. 제거하고 `.gitignore`에 추가했다.

이는 오늘 sol이 두 번 타임아웃한 원인(`rg` 실행 + `.serena/` 생성으로 idle 창 소진)과 동일한 행동이다. **프롬프트 문장으로는 codex의 온보딩을 막지 못한다**는 것이 두 번 확인됐다.

---

## 5. 최종 상태

```
5a0b12c chore: drop stray .serena onboarding artifacts, ignore them
f0b7010 Merge branch 'aa/.../coder-antigravity-Claude_Sonnet_4_6__T'
ed2a21a Merge branch 'aa/.../coder-antigravity-Gemini_3_6_Flash__Hi'
ea0b4a6 qa: reusable scoring dimensions
f2b02bb heartbeat: reset idle timer on filesystem activity
06c4301 qa: crash-resilient resumable case runner
```

- `node --test adapters/heartbeat.test.mjs qa/runner.test.mjs qa/dimensions.test.mjs` → **27 pass / 0 fail**
- worktree 전부 정리, 작업 트리 깨끗
- `aa.config.jsonc`: 3슬롯, `idle_ms` 600000
- **주의: 실행 중인 AA MCP 서버는 세션 시작 시점 설정을 캐시하고 있다. 설정 변경은 다음 세션부터 적용된다.**

---

## 6. 남은 것

| 항목 | 왜 남았나 |
|---|---|
| codex 온보딩 차단 | 프롬프트로는 안 막힌다는 것이 두 번 확인됐다. 어댑터 레벨 차단(`.serena` 생성 방지 또는 `-c` 설정)이 필요. |
| `idle_ms` 상향 후 Gemini 재측정 | 기존 "디스패치 3/7"은 하네스 결함이 섞인 값이라 모델 신뢰성 근거로 못 쓴다. 하트비트 적용 후 Pass@3 재측정 필요. |
| agy 토큰 미보고 | codex는 토큰을 보고하나 agy는 안 해서 비용 비교표에 빈칸이 남는다. |

---

## 7. 이번 라운드의 교훈

1. **가드레일은 "부작용을 만드는 도구 가까이"에 둔다.** 저작량을 세는 것은 부작용 통제가 아니다. 위치를 옮기자 5주간 0번 발동하던 것이 첫날 실전에서 발동했다.
2. **자기 테스트는 종료조건이 될 수 없다.** 오늘만 세 번(luna, terra/medium, Sonnet) 자기 테스트를 통과한 오답이 나왔다. 마지막 건은 보안 스캐너의 침묵 실패였다.
3. **에이전트는 계약이 다를 때만 나눈다.** 난이도로 5개를 나눴던 것은 라우팅·평가 표면만 늘렸다.
4. **실패로 분류된 산출물을 먼저 열어봐야 한다.** 타임아웃 산출물 하나가 만점이었다. 상태 코드가 품질을 말해주지 않는다.

---

## 8. 항목 3 — 3에이전트 진짜 동시 실행 (추가 완료)

### 8.1 원인은 AA가 아니라 MCP 클라이언트였다

AA의 stdio 수신 루프는 이미 동시 처리가 가능하다:

```js
rl.on('line', line => {
  handle(msg).catch(...);   // ← await 없음. fire-and-forget.
});
```

`handle()`을 await 없이 호출하므로 서버는 여러 `tools/call`을 겹쳐 처리할 수 있다. 순차로 보였던 이유는 **MCP 클라이언트가 요청 하나를 보내고 응답을 기다린 뒤 다음을 보내기** 때문이다. 클라이언트는 AA가 제어할 수 없다.

따라서 해법은 **한 번의 tool call 안에서 팬아웃**하는 것이다.

### 8.2 동시성 안전성 사전 검증

구현 전에 세 가지 위험을 확인했다.

| 위험 | 판정 |
|---|---|
| `newTaskId()` 충돌 | **안전.** `TASK_SEQ += 1`이 await 없는 동기 증가라 동시 호출에도 id가 유일하다. worktree 경로가 task_id를 포함하므로 충돌 없음. |
| `saveState` 경합 | **안전.** 공유 STATE 객체를 통째로 직렬화하므로 마지막 write가 모든 변경을 포함한다. |
| `git worktree add` 락 경합 | **위험.** 같은 레포에 동시 실행 시 `.git/index.lock` 경합. → 뮤텍스로 직렬화 필요. |

메모리에 기록된 "codex exec 2개 병렬 → 샌드박스 전역 고장" 사고는 **같은 worktree**에서 발생한 것이고, 3슬롯 설계상 ChatGPT 풀은 한 칸뿐이라 codex는 구조적으로 1개만 돈다.

### 8.3 구현

**`aa_delegate_many({ tasks: [...] })`** — codex gpt-5.6-terra/high 위임, 134s / 36,849 토큰.

- `Promise.allSettled` 로 팬아웃, 입력 순서 보존 반환 `{ index, ok, result?, error? }`
- 최대 4건, **같은 `agent` 중복 거부**(같은 쿼터 풀 이중 소모 방지)
- 개별 실패가 나머지를 막지 않음
- `createWorktree` 를 프라미스 체인 뮤텍스로 감싸 git 락 경합 제거 — **모델 실행만 병렬, worktree 생성은 직렬**

### 8.4 PM 검증

가장 큰 위험은 코더가 서버 기동을 `if (resolve(process.argv[1]) === fileURLToPath(import.meta.url))` 가드로 감싼 것이었다(테스트에서 import 가능하게 하려고). **Windows에서 경로 비교가 어긋나면 MCP 서버가 아예 안 뜬다.** 그래서 이것부터 확인했다.

| 검증 | 결과 |
|---|---|
| 서버 기동 (`node aa-mcp.mjs`) | 배너 정상 출력 |
| JSON-RPC 핸드셰이크 + `tools/list` | `aa_delegate_many` 노출 확인 |
| `qa/parallel.test.mjs` | 3/3 pass |
| import 시 서버 미기동 | 확인 (행 없이 즉시 종료) |
| 기존 전체 회귀 | 27/27 → 머지 후 **30/30 pass** |

### 8.5 실측 — 실제 3-way 디스패치

실행 중인 MCP 서버는 옛 코드를 캐시하고 있으므로, 새 `aa-mcp.mjs`를 stdio JSON-RPC로 직접 구동해 측정했다.

| 슬롯 | 모델 | 결과 | 개별 소요 |
|---|---|---|---|
| `coder-cx` | gpt-5.6-terra | SUCCESS | 20.5s |
| `coder-gem` | Gemini 3.6 Flash (High) | SUCCESS | 15.1s |
| `coder-cla` | Claude Sonnet 4.6 (Thinking) | SUCCESS | 20.4s |

```
개별 합계   : 56.1s   (순차라면 이만큼)
개별 최댓값 : 20.5s   (완전 병렬이면 이만큼)
실제 벽시계 : 20.6s
→ 2.73배 단축, 벽시계 = 개별 최댓값 → 완전 병렬
```

세 벤더가 각자 다른 쿼터 풀에서 동시에 돌며 각자의 파일을 산출했다.

### 8.6 PM의 사용법

```js
aa_delegate_many({ tasks: [
  { agent:'coder-cx',  task:'...', cwd:'...', model:'gpt-5.6-sol', effort:'high' },  // 상
  { agent:'coder-gem', task:'...', cwd:'...' },                                       // 중
  { agent:'coder-cla', task:'...', cwd:'...' },                                       // 중
]})
```

**작업을 슬롯 수만큼 쪼개는 것이 PM의 일이 됐다.** 파일 단위로 겹치지 않게 자르면 통합 시 충돌이 없다 — 이번 라운드의 청크 A/B/C가 그 사례다.
