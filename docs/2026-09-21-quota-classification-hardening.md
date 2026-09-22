# 쿼터 분류 오탐 방지 (bounded false-quota classification hardening)

작성일: 2026-09-21

대상: `adapters/agy.mjs`, `adapters/codex.mjs`, `adapters/claude.mjs`

## 배경

이전 세션(`docs/2026-09-21-quota-continuation-diagnosis.md`)에서 429/RATE_LIMITED
분리와 승계 로직을 고쳤다. 이번 작업은 별도 축: **PM이 합성 재현으로 확인한 두 개의
false-positive QUOTA_EXHAUSTED 케이스**를 막는다.

## PM이 재현한 두 버그 (합성 회귀 증거, 과거 실제 사고의 증명은 아님)

1. `classifyCodexDirect({code:1, stdout:'user\nPlease fix quota exhausted
   classification\n', stderr:'ERROR: connection reset by peer'}, {files:[]})`
   → `QUOTA_EXHAUSTED` 반환. 에이전트에게 전달된 **task/prompt 텍스트가 stdout에
   에코**되면서 "quota exhausted" 문자열이 QUOTA_RE를 만족시켰고, 이는 실제
   stderr의 일반 네트워크 에러(`connection reset by peer`)보다 먼저 검사됐다.
2. `classifyCodexDirect({code:1, stdout:'request id=14021', stderr:'ERROR:
   worker connection closed'}, {files:[]})` → `QUOTA_EXHAUSTED` 반환.
   `QUOTA_RE`의 `402` 대안이 **경계 없는 bare 숫자**여서 "14021" 안의 "402"
   부분 문자열에 매치됐다 (DEAD_RE의 `\b401\b`, RATE_LIMITED_RE의 `\b429\b`,
   TRANSIENT_RE의 `\b503\b`/`\b502\b`는 이미 단어 경계가 있었는데 QUOTA_RE의
   402만 예외였다).

실제 codex-4 계정을 대상으로 한 별도의 최소 live probe(이번 작업과 무관)는
성공했고 과거 DEAD 상태가 AVAILABLE로 회복됐다 — 이는 이번 수정과 별개의
관측이며, 이번 문서가 다루는 classifier 버그의 과거 실제 발생을 증명하지 않는다.

## 수정

### 1. `QUOTA_RE`의 bare `402` 제거 (`adapters/agy.mjs`)

```
- .../you'?ve hit your usage limit|402|requires_payment_method/i
+ .../you'?ve hit your usage limit|payment required|\bhttp\/?\s*402\b|requires_payment_method/i
```

이제 "402"만으로는 절대 매치되지 않는다. 명시적으로 "payment required" 문구
또는 "http 402"/"HTTP/1.1 402" 형태로 프레이밍된 경우에만 QUOTA_EXHAUSTED로
분류한다. `requires_payment_method`, `insufficient_quota`,
`usage limit reached` 등 기존의 구체적인 provider 문자열은 그대로 유지된다.

### 2. `buildErrorRegion(stdout, stderr)` — stderr 우선 bounded evidence region (`adapters/agy.mjs`)

세 어댑터(`classifyAgy`, `classifyCodexDirect`, `classifyClaude`) 모두 기존에는
`${stdout}\n${stderr}`를 합친 뒤 마지막 40줄(또는 마지막 `RESULT_OK::` 이후)만
잘라 errorRegion으로 썼다. 이 bounding은 **echo된 prompt/task 텍스트가 짧으면
여전히 stdout 안에 남아있다** — 위 버그 1이 정확히 이 경우다.

새 규칙: 실제 provider 에러는 관례적으로 stderr에 찍힌다. stdout은 에이전트의
자기 발화/task 에코이며 provider가 보고한 것에 대한 증거가 아니다.

```js
export function buildErrorRegion(stdout, stderr, { boundLines = 40 } = {}) {
  const tail = text => stripAnsi(text || '').split('\n').slice(-boundLines).join('\n');
  const stderrRegion = tail(stderr).trim();
  if (stderrRegion) return stderrRegion;
  return tail(stdout);
}
```

- stderr가 비어있지 않으면 **stderr만** 검사한다 (bounded 40줄 tail).
- stderr가 비어있을 때만 stdout으로 폴백한다 (일부 CLI는 stderr 없이 stdout에만
  에러를 쓴다).
- 성공 판정(`exit 0 && (RESULT_OK:: || diff)`)은 이 함수 호출 이전 단계에서
  이미 끝나므로, 여기 도달하는 시점엔 실패 또는 애매한 exit-0 상태뿐이다.

이 변경으로 버그 1과 2 모두 해결된다: stderr가 비어있지 않으므로 stdout의
echo된 task 텍스트나 "14021" 같은 숫자는 아예 스캔 대상에서 제외된다.

## 관찰된 것 vs 검증되지 않은 것

**관찰(재현됨):**
- 위 두 fixture는 수정 전 코드에서 실제로 `QUOTA_EXHAUSTED`를 반환했다(합성
  입력으로 직접 호출해 확인).
- 수정 후 `node --test qa/quota-classification-bounded.test.mjs`의 9개
  테스트가 모두 통과한다(아래 종료조건 출력 참고).
- 기존 스위트 `node --test qa/*.test.mjs`: 209 중 207 pass, 1 skip, 1 fail.
  유일한 실패(`qa/quota-continuation.test.mjs`의 "explicit TeamCodex quota
  continues..." 테스트)는 **이 수정과 무관한 환경 문제**로 확인됐다 — 이
  worktree의 변경을 전부 되돌린(`git stash`) 베이스 커밋에서도 동일한 에러
  메시지(`chain[0] coder-cx-2 account 'codex-2' is locked, failing over`)로
  똑같이 실패한다. 이는 `core/account-leases.mjs`가 이 머신의 실제 공유 경로
  `~/.codex/aa-account-leases`에 PID 기반 lease를 쓰기 때문이며, 같은 머신에서
  동시에 실행 중인 다른 프로세스가 'codex-2' 계정을 잡고 있으면 이 테스트는
  격리되지 않는다.

**검증되지 않은 것 (주장하지 않음):**
- 실제 프로덕션에서 이 정확한 두 버그가 과거에 실제로 발생했는지는 이 문서가
  증명하지 않는다. PM이 합성 입력으로 함수를 직접 호출해 재현한 것이다.
- 실제 provider(Codex/Claude/Antigravity)의 쿼터 잔량, 인증 상태, 또는 모델
  가용성은 이 변경으로 검증되지 않는다.
- `buildErrorRegion`의 stderr-우선 규칙은 기존 회귀 테스트(모두 stderr에
  quota/rate-limit/auth 텍스트를 두는 fixture)와 새 fixture로만 검증됐다.
  stdout에만 진짜 provider 에러를 쓰고 stderr가 완전히 비어있는 실제 CLI가
  있다면 그 경우는 여전히 stdout 폴백 경로를 탄다(의도된 동작).

## 변경 파일

- `adapters/agy.mjs` — `QUOTA_RE` bare-402 제거, `buildErrorRegion()` 신규 export, `classifyAgy` 적용
- `adapters/codex.mjs` — `classifyCodexDirect`가 `buildErrorRegion` 사용
- `adapters/claude.mjs` — `classifyClaude`가 `buildErrorRegion` 사용
- `qa/quota-classification-bounded.test.mjs` — 신규 회귀 테스트 9건
- `docs/2026-09-21-quota-classification-hardening.md` — 본 문서

## 개정 (2026-09-21, PM 독립 검증 후)

PM이 이 문서의 첫 candidate 커밋(`0297f7f`)을 별도 테스트로 검증한 결과, 명세에
있던 요구사항 중 세 가지가 빠져 있었다. 아래는 그 세 가지와 실제 수정 내용이다.

### 발견된 갭 (PM 독립 프로브, `verify-classifier-evidence.mjs` 34개 시나리오 중 3개 실패)

1. `stderr: 'WARN mcp: auth config ignored\nERROR: HTTP 429 Too Many Requests'`
   → `DEAD`가 반환됨(기대: `RATE_LIMITED`). MCP 서브시스템의 WARN 라인에 있는
   "auth"라는 단어가 DEAD 판정의 범용 정규식(`/auth/i`)을 만족시켰다 — 실제
   provider 응답은 다음 줄의 429인데도.
2. `stderr: 'ERROR rmcp::transport::worker: authentication failed HTTP 401\nERROR: HTTP 429 Too Many Requests'`
   → `DEAD`가 반환됨(기대: `RATE_LIMITED`). 동일한 문제: `rmcp::transport::worker`
   컴포넌트 계층의 401이 실제 provider의 터미널 429보다 먼저 매치됐다.
3. `stderr: 'OpenAI Codex\nuser\nPlease fix quota exhausted classification\nERROR: ECONNRESET'`
   → `QUOTA_EXHAUSTED`가 반환됨(기대: `TRANSIENT`). codex의 human-readable
   stderr는 실패 시 역할 마커(`user`)와 함께 프롬프트 원문을 그대로 echo한다.
   `buildErrorRegion`이 stderr 전체를 그대로 스캔했기 때문에, 이 echo된 프롬프트
   안의 "quota exhausted classification" 문구가 실제 에러(`ECONNRESET`)보다
   먼저 QUOTA_RE를 만족시켰다. stdout 에코만 걸러내고 **stderr 안의 에코는
   걸러내지 않았던 것**이 원 커밋의 누락이었다.

### 수정: `buildErrorRegion`에 terminal-evidence 필터 추가

`filterTerminalEvidence()`가 `buildErrorRegion`이 고른 region(stderr 우선,
stdout 폴백) 안에서 줄 단위로 두 가지를 제외한다:

- **에코된 프롬프트/응답 인용**: `user`/`assistant`/`system` 단독 역할-마커
  줄을 만나면 "echo 모드"에 들어가고, `ERROR`/`WARN`/`FATAL` 접두 줄을 다시
  만날 때까지(진짜 로그 줄이 나올 때까지) 그 사이 줄은 provider 증거로 취급하지
  않는다.
- **MCP/tool 서브시스템 로그**: `\bmcp\b` 또는 `\w+::\w+` 네임스페이스 패턴을
  포함한 줄(예: `WARN mcp: ...`, `ERROR rmcp::transport::worker: ...`)은 로컬
  도구/트랜스포트 계층을 가리키는 것이지 provider의 터미널 응답이 아니므로
  제외한다.

필터를 통과한 뒤에도 아무 줄도 남지 않으면(edge case) 필터 이전 원본으로
폴백한다 — 증거를 완전히 잃지는 않는다. 프레이밍이 없는 순수 provider 메시지
(예: `"You've hit your usage limit; resets in 30m"`, ERROR/WARN 접두 없음)는
로그-접두 검사와 무관하게 그대로 유지된다 — "explicit terminal provider error
framing/known actual unframed provider messages" 요구사항.

### 수정: 캐시된 `agy.mjs`에 안전한 리로드 — `adapters/error-classifier.mjs` 신설

PM의 두 번째 프로브(`verify-classifier-reload.mjs`)는 원 커밋에서 **둘 다
import 에러로 실패**했다: `./agy.mjs does not provide export buildErrorRegion`.
원인은 `buildErrorRegion`이 `adapters/agy.mjs`에 정의돼 있었고,
`adapters/codex.mjs`/`adapters/claude.mjs`가 이를 `./agy.mjs`에서 이름으로
import했기 때문이다. AA는 장시간 실행되는 프로세스에서 어댑터를 디스크에서
다시 읽어 리로드할 수 있는데, Node의 ES 모듈 캐시는 **파일 URL 단위**로
캐시되므로 이미 임포트된 적 있는 `agy.mjs`(예: 이번 수정 이전 버전, 즉
`buildErrorRegion`이 아예 없던 버전)가 캐시에 남아있으면, `codex.mjs`/
`claude.mjs`를 다시 읽어도 그 안의 `import ... from './agy.mjs'`는 여전히
캐시된 옛 모듈 인스턴스를 가리킨다.

해결: 분류기 관련 심볼(`QUOTA_RE`, `DEAD_RE`, `TRANSIENT_RE`,
`RATE_LIMITED_RE`, `RESET_RE`, `stripAnsi`, `buildErrorRegion`)을 새 파일
`adapters/error-classifier.mjs`로 옮겼다. 이 파일은 이번 수정 전에는
존재하지 않았으므로 어떤 장시간 프로세스도 이 URL을 이전에 임포트한 적이
없다 — 따라서 리로드 시 **항상 디스크의 현재 내용을 새로 읽는다**, `agy.mjs`
URL에 무엇이 캐시돼 있든 상관없이.

- `adapters/agy.mjs`는 `error-classifier.mjs`에서 이 심볼들을 import한 뒤
  동일한 이름으로 **재-export**한다 — 기존에 `adapters/agy.mjs`에서 이
  심볼들을 가져오던 다른 소비자(`qa/*.test.mjs`, `grader/aa-audit.mjs` 등)와의
  하위 호환을 깨지 않는다.
- `adapters/codex.mjs`/`adapters/claude.mjs`는 분류기 심볼을
  `./error-classifier.mjs`에서 직접 import하고, `runProc`/`createWorktree`는
  기존대로 `./agy.mjs`에서 import한다(이 둘은 분류기 신선도 요구사항과
  무관하고, 동작을 바꾸지 않았다).

`qa/quota-classification-reload.test.mjs`가 이 경계를 영구 회귀 테스트로
고정한다: 실제 base 커밋(`2ccb1e4`, `error-classifier.mjs`가 없던 시점)의
`agy.mjs`를 워밍업으로 먼저 임포트한 뒤, 현재 트리의 모든 어댑터 파일로
덮어쓰고 `codex.mjs`/`claude.mjs`를 다시 임포트해 `classifyCodexDirect`/
`classifyClaude`가 여전히 현재 동작(TRANSIENT)을 내는지 확인한다.

### 종료조건 실행 결과 (2026-09-21, 이 worktree에서 직접 실행)

```
$ node verify-classifier-evidence.mjs <worktree>
{"total":34,"passed":34,"failed":[]}

$ node verify-classifier-reload.mjs <worktree>
{"results":[
  {"name":"codex","verdict":"TRANSIENT","passed":true},
  {"name":"claude","verdict":"TRANSIENT","passed":true}
]}

$ AA_ACCOUNT_LEASE_DIR=<fresh temp dir> node --test qa/*.test.mjs
ℹ tests 214
ℹ pass 213
ℹ fail 0
ℹ skipped 1
```

(이전 개정에서 실패로 보고됐던 `qa/quota-continuation.test.mjs`의 TeamCodex
lease 테스트는 `AA_ACCOUNT_LEASE_DIR`을 임시 디렉터리로 분리하자 이 수정과
무관했던 환경 문제였음이 확인됐고, 이번 실행에서는 통과했다.)

`node --check`는 변경된 4개 어댑터/신규 파일 모두 통과했고, `git diff --check`는
공백 오류 없이 clean이다.

### 변경 파일 (개정판)

- `adapters/error-classifier.mjs` — 신규. `QUOTA_RE`/`DEAD_RE`/`TRANSIENT_RE`/
  `RATE_LIMITED_RE`/`RESET_RE`/`stripAnsi`/`buildErrorRegion`의 단일 진실
  공급원. `buildErrorRegion`에 echo-프롬프트 및 MCP/tool 네임스페이스 필터
  추가.
- `adapters/agy.mjs` — 위 심볼 로컬 정의를 제거하고 `error-classifier.mjs`에서
  import 후 재-export. `classifyAgy` 동작은 이 필터링 강화 외에는 불변.
- `adapters/codex.mjs`, `adapters/claude.mjs` — 분류기 심볼 import 출처를
  `./agy.mjs`에서 `./error-classifier.mjs`로 변경(리로드-안전성). `runProc`/
  `createWorktree`는 계속 `./agy.mjs`에서 import.
- `qa/quota-classification-bounded.test.mjs` — MCP WARN/rmcp 네임스페이스
  라인 제외, codex stderr 프롬프트-echo 제외, 언프레임드 provider 메시지
  보존을 검증하는 4개 테스트 추가.
- `qa/quota-classification-reload.test.mjs` — 신규. base 커밋 `2ccb1e4`
  기준의 캐시-중독 시나리오를 영구 회귀로 고정.

## 2차 개정 (같은 날, PM 프로브가 34→46→55개 시나리오로 확장되며 발견된 갭)

PM의 `verify-classifier-evidence.mjs`가 반복적으로 확장됐다(34 → 46 → 55개
시나리오). 각 확장마다 이 어댑터의 실제 갭이 하나씩 새로 드러났다. 최종
수정은 "generic quota 문구를 아예 제거"가 아니라, **어떤 줄을 provider
증거로 인정할지 판단하는 필터를 한 단계 더 정교하게 만드는 것**이었다(중간에
QUOTA_RE의 generic alternative를 통째로 제거했다가, 46→55 확장에서 "ERROR:
quota exhausted; resets in 30m"이 여전히 QUOTA_EXHAUSTED여야 한다는 시나리오가
추가되며 그 접근이 틀렸음이 드러나 되돌렸다 — 아래가 최종 형태다).

### 발견된 갭들

1. `stderr: 'WARN mcp: authentication failed HTTP 401'`(다른 줄 없음) →
   기대 `FAILED`, 실제 `DEAD`. 원인: 필터링 후 evidence가 전부 사라지면
   `buildErrorRegion`이 **필터링 전 원본**으로 폴백했다.
2. `stdout: '{"type":"error","message":"insufficient_quota"}', stderr: 'WARN mcp: auth config ignored'`
   → 기대 `QUOTA_EXHAUSTED`, 실제 `DEAD`(같은 원인 — stderr가 전부 노이즈로
   필터링된 뒤 stdout으로 폴백해야 하는데 원본 stderr로 폴백했다).
3. `stdout: 'The report explains why quota exhausted is sometimes the wrong classification.'`
   (stderr 없음) → 기대 `FAILED`, 실제 `QUOTA_EXHAUSTED`. `QUOTA_RE`의
   generic alternative(`quota (?:exhausted|...)`)가 문장 중간에 있어도
   매치됐다.
4. `stderr: 'ERROR: quota exhausted; resets in 30m'` → 기대 `QUOTA_EXHAUSTED`.
   generic alternative를 완전히 제거하면 이 **진짜 터미널 에러 프레이밍**
   케이스가 깨진다 — generic quota 문구 자체는 유효한 provider 신호이며,
   문제는 문구가 아니라 그 문구가 **어디에 나타나는지**였다.
5. `stdout: "The report quotes: You've hit your usage limit; resets in 30m"`
   → 기대 `FAILED`. 특정(specific) 캐노니컬 문구조차 산문 인용 안에 있으면
   증거가 아니다.
6. `stdout: 'This task improves auth and OAuth login handling.'` → 기대
   `FAILED`. DEAD 판정에 쓰이는 범용 `auth`/`oauth`/`login` 패턴도 동일한
   문제를 겪는다.

### 최종 설계: "framed" 대 "unframed" 줄 구분 + unframed 줄의 매치 위치 검사

`adapters/error-classifier.mjs`의 `filterTerminalEvidence()`가 (기존 echo-마커
제외, MCP/tool 네임스페이스 제외에 더해) 각 줄에 대해 다음을 적용한다:

- **FRAMED 줄**: `ERROR`/`WARN`/`WARNING`/`FATAL` 접두사로 시작하거나,
  인용된 `"error"` 토큰(예: `{"type":"error",...}`처럼 구조화된 출력이
  스스로를 에러로 라벨링한 경우)을 포함하면 FRAMED로 간주하고, 그 안 어디에
  증거 패턴이 있든 그대로 신뢰한다(기존 동작과 동일 — "actual generic 429"
  같이 `ERROR: exceeded retry limit, last status: 429 ...`처럼 프레이밍 뒤에
  다른 말이 낀 케이스도 여전히 통과해야 하므로, FRAMED 줄에는 위치 제약을
  걸지 않는다).
- **UNFRAMED 줄**: 위 조건에 해당하지 않으면, `QUOTA_RE`/`DEAD_RE`/
  `TRANSIENT_RE`/`RATE_LIMITED_RE`와 각 어댑터가 쓰는 보조 패턴(범용
  auth/login/oauth, resource_exhausted, overloaded 등)을 모두 검사해 **어느
  하나라도 줄의 맨 앞(`index !== 0`)이 아닌 위치에서 매치되면 그 줄 전체를
  버린다.** 매치가 전혀 없거나, 있어도 전부 위치 0에서만 일어나면(즉 그
  문구 자체가 줄의 시작이면) 그대로 둔다.

이 구분이 6개 갭을 전부 설명한다:
- `"You've hit your usage limit; resets in 30m"`(unframed, 그 자체가 줄
  전체) → 위치 0에서 매치 → 유지 → `QUOTA_EXHAUSTED`.
- `"The report quotes: You've hit your usage limit; resets in 30m"`(unframed,
  앞에 산문) → 매치가 위치 0이 아님 → 줄 전체 폐기 → `FAILED`.
- `"ERROR: quota exhausted; resets in 30m"`(framed, ERROR: 접두) → 위치 제약
  없이 매치 → `QUOTA_EXHAUSTED`.
- `'{"type":"error","message":"insufficient_quota"}'`(framed, 인용된
  `"error"` 토큰) → 위치 제약 없이 매치 → `QUOTA_EXHAUSTED`.
- `"This task improves auth and OAuth login handling."`(unframed, 앞에 산문)
  → `auth` 매치가 위치 0이 아님 → 폐기 → `FAILED`.

### 최종 설계: `buildErrorRegion` — stderr가 필터링 후 완전히 비면 stdout으로 폴백

`filterTerminalEvidence(tail(stderr))`가 빈 문자열이면(원본 stderr가
비어 있었든, 전부 MCP 노이즈/echo/위치-미달 산문이어서 걸러졌든) stderr에
터미널 증거가 없다고 판단하고 `filterTerminalEvidence(tail(stdout))`로
넘어간다. 더 이상 "필터링 전 원본으로 되돌아가는" 폴백은 없다 — 증거가
전부 걸러졌다면 그 사실 자체가 최종 결과다(다음 스트림으로 넘어가거나,
더 이상 스트림이 없으면 빈 문자열을 반환해 기본 `FAILED`/`SILENT_BAIL`
경로로 떨어진다).

### 종료조건 최종 실행 결과

```
$ node verify-classifier-evidence.mjs <worktree>
{"total":55,"passed":55,"failed":[]}

$ node verify-classifier-reload.mjs <worktree>
{"results":[{"name":"codex","verdict":"TRANSIENT","passed":true},{"name":"claude","verdict":"TRANSIENT","passed":true}]}

$ AA_ACCOUNT_LEASE_DIR=<fresh temp dir> node --test qa/*.test.mjs
ℹ tests 218
ℹ pass 217
ℹ fail 0
ℹ skipped 1
```

`node --check`는 4개 어댑터/신규 파일 전부 통과. `git diff --check`는 clean.

### 변경 파일 (최종)

- `adapters/error-classifier.mjs` — 신규. 분류기 regex/헬퍼의 단일 진실
  공급원. `buildErrorRegion`에 (a) echo-프롬프트 제외, (b) MCP/tool
  네임스페이스 제외, (c) framed-vs-unframed 줄 구분과 unframed 줄의 매치
  위치 검사, (d) stderr가 필터링 후 완전히 비면 stdout으로 폴백 — 네 겹의
  필터를 적용.
- `adapters/agy.mjs` — 분류기 심볼 로컬 정의 제거, `error-classifier.mjs`에서
  import 후 재-export. `classifyAgy`의 판정 순서 자체는 불변.
- `adapters/codex.mjs`, `adapters/claude.mjs` — 분류기 심볼 import 출처를
  `./agy.mjs`에서 `./error-classifier.mjs`로 변경(리로드-안전성). `runProc`/
  `createWorktree`는 계속 `./agy.mjs`에서 import.
- `qa/quota-classification-bounded.test.mjs` — MCP WARN/rmcp 네임스페이스
  줄 제외, codex stderr 프롬프트-echo 제외, framed/unframed 구분(산문 속
  quota/auth 문구 배제, ERROR: 프레이밍된 generic quota 문구는 유지,
  구조화된 `"error"` 페이로드 유지, stderr 전체가 노이즈일 때 stdout 폴백)을
  검증하는 8개 테스트 추가.
- `qa/quota-classification-reload.test.mjs` — 신규. base 커밋 `2ccb1e4`
  기준의 캐시-중독 시나리오를 영구 회귀로 고정.
- `docs/2026-09-21-quota-classification-hardening.md` — 본 문서(1차/2차
  개정 통합, 최종 설계로 갱신).
