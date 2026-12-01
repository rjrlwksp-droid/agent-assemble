# Agent Assemble (AA) v2.0

**"비싼 Max·Pro 요금제 하나 지를 돈은 없지만 코딩은 멈출 수 없어서" 만든, 생존형 가성비 다계정 스케일아웃 MCP 오케스트레이션 하네스**

---

## 1. 만든 의의 — 왜 이 하네스를 만들었는가?

솔직히 고백하면 거창한 AI 연구가 아니라 **월 200달러짜리 Max·고가 Pro 요금제 결제창 앞에서 조용히 뒤로 가기를 누른 날** 시작된 프로젝트입니다.

*"무제한급 초고가 요금제 하나로 스케일업(Scale-up)하기엔 지갑이 너무 아픈데, 대신 저렴한 기본 요금제 여러 개를 엮어서 스케일아웃(Scale-out)으로 버텨보면 안 될까?"*

그렇게 **가성비 요금제로 최대한 오래 살아남기 위해** 머리를 쥐어짜다 보니, 역설적으로 단일 초고성능 AI 하나에게 모든 일을 독박 씌울 때 터지던 고질병까지 한꺼번에 해결하는 구조가 나왔습니다.

1. **귀하신 메인(PM) 쿼터 사수 작전**
   - 한 톨의 토큰도 아쉬운 판에 아키텍처 설계와 최종 결재를 맡아야 할 메인 세션(`pm`)이 단순 보일러플레이트 타이핑과 반복 디버깅에 쿼터를 태우다 5시간·7일 한도에 걸려 뻗어버리면 대참사입니다. AA에서는 PM이 설계와 지휘만 맡고, 손발이 많이 가는 구현은 별도 워커 슬롯들이 분담합니다.
2. **가성비 다계정 병렬 분산 & 논스톱 바통 터치**
   - 비싼 요금제 하나 대신 저렴한 여러 계정(다중 Codex 계정 + Windows/WSL2 분리 Antigravity 계정)을 범용 슬롯(`worker-1`..`worker-6`)으로 묶어 독립 Git worktree에서 동시에 돌립니다. 특정 계정이 한도에 걸리거나 응답이 지연되면 드러누워 기다리는 대신 체인(`chain`)을 따라 다음 슬롯으로 즉시 바통을 넘깁니다.
3. **0토큰 결정론 검문소 + 남의 눈으로 교차 채점 (`author !== reviewer`)**
   - 아까운 LLM 리뷰 쿼터를 쓰기 전에 충돌 마커나 문법 오류부터 결정론적 검사(`deterministic-diff-check.mjs`)로 공짜로 걸러냅니다. 또한 코드를 짠 에이전트가 셀프 채점하며 슬쩍 테스트 조건을 낮춰 통과시키는 자기합리화(Self-Bias)를 막기 위해, 반드시 **다른 슬롯·다른 모델 계열**이 검토하고 SHA 결합 영수증(`<git-common-dir>/aa-reviews/<diff_sha256>.json`)을 남기게 만들었습니다.
4. **타임아웃으로 날리는 토큰 방지 (마이크로 청킹)**
   - 한 에이전트에게 파일 10개를 한꺼번에 던져주다 컨텍스트가 꼬여 타임아웃으로 쿼터만 증발하는 일을 막기 위해, 파일이 겹치지 않는 작은 단위로 잘게 쪼개 병렬 위임(`aa_dispatch`, `aa_delegate_many`)합니다.

결국 **"저렴한 요금제로 끝까지 버텨보자"**는 절박함에서 출발한 배선 작업이, 단일 공급자나 특정 요금제에 종속되지 않고 OpenAI(`codex`), Antigravity(`agy` — Gemini/Claude), Anthropic(`claude`) CLI를 단일 `aa.config.jsonc`로 지휘하는 범용 오케스트레이션 하네스 **Agent Assemble(AA) v2**가 되었습니다.

---

## 2. 핵심 아키텍처 및 작동 경계

- **범용 슬롯과 논블로킹 계정 락 (`aa-impl.mjs`)**
  - `pm`(`role: "orchestrator"`, `dispatchable: false`)은 직접 코딩 태스크를 실행하지 않고 `delegates_to`에 등록된 활성 워커 슬롯(예: `.\install.ps1` 기본 구성의 `coder`/`qa`, 또는 예제의 `worker-1`..`worker-6`)에 작업을 위임합니다.
  - 공급자별 지원 조합: `account_id`는 `codex`·`antigravity`, `codex_home`/`account_pool`은 `codex`, `transport: "wsl"`은 `antigravity` 슬롯에서 지원됩니다. 미사용 예비 슬롯은 `"enabled": false`, `"model": null`로 선언합니다.
  - 호출 시 `difficulty`(`"low"` | `"medium"` | `"high"`) 인자를 전달하면 체인 내 후보 티어 순서와 `effort` 상한을 조정합니다.
  - `account_id`가 지정된 티어는 실행 전 프로세스 내 계정 락(`tryLockAccountId`)을 획득하며, 다른 실행 중인 태스크가 동일 `account_id`를 점유 중이면 대기 큐에 줄 서지 않고 즉시 `ACCOUNT_LOCKED`를 기록한 뒤 다음 페일오버 티어로 이동합니다.

- **PM 쿼터 관계 판별 및 리뷰 라우팅 (`shares_pm_quota`)**
  - PM과 워커 양쪽에 `account_id`가 설정된 경우 `vendor`·`transport`와 무관하게 오직 `account_id` 일치 여부만으로 `shares_pm_quota`(`true` -> `"pm_shared_lowest"`, `false` -> `"primary"`)를 판정하며, 한쪽이라도 `account_id`가 없을 때만 `vendor` + `transport` 일치 여부로 판정합니다.
  - `aa_agents`는 독립 슬롯(`primary`)을 PM 공유 슬롯보다 앞에 정렬합니다(단, `aa_delegate` / `aa_dispatch` 호출 시 명시한 `agent` ID를 임의로 다른 슬롯으로 치환하지는 않습니다).
  - 자동 리뷰어 선택(`selectReviewRoute`)은 비자기(non-self) 및 교차 모델 계열 후보를 먼저 추린 뒤, 모든 위험도에서 PM 동일 계열 공유 슬롯을 후순위로 두고, 일반 `pm_shared_quota`는 `LOW`/`MEDIUM` 위험도에서는 백엔드 다양성보다 먼저, `HIGH` 위험도에서는 백엔드 다양성 다음 순위로 후순위 배치합니다.

- **Windows + WSL2 이중 계정 격리 (`adapters/agy.mjs`)**
  - 단일 Windows PC에서 호스트 로컬 Antigravity(`"transport": "local"`)와 WSL2 배포판 내부 Antigravity(`"transport": "wsl"`, `wsl_distro`, `wsl_agy_bin`)를 분리 호출하고 `timeout --kill-after=10s` 벽시계 제한을 적용해 두 개의 독립 계정을 충돌 없이 병행 운용할 수 있습니다.

- **2단계 검증 파이프라인과 `PreToolUse` 가드 훅의 실제 강제 범위**
  - **`aa_review`:** 임시 복제본(clone)에서 리뷰를 수행한 뒤 `snapshotReviewTree`로 사후 파일 무결성을 검증합니다(Codex 프롬프트 어댑터 리뷰는 `codex exec -s read-only`를 전달하며 네이티브 `codex review --base`는 `-s`를 생략합니다. Antigravity·Claude 어댑터는 권한 생략 플래그로 구동되므로 OS 수준 쓰기 샌드박스가 아니라 사후 변경 감지 시 `READ_ONLY_VIOLATION` 또는 파일 삭제 시 스냅샷 읽기 실패로 리뷰를 실패 처리합니다).
  - **결정론적 사전 검사 (`bridge/hooks/lib/deterministic-diff-check.mjs`):** `AA_DET_PRECHECK_OFF=1`이 아닌 한 Git 충돌 마커, `.json`/`.js`/`.mjs`/`.cjs` 문법 오류, 테스트 파일 단언문 감소·`.skip`/`.only` 추가 등 변조 의심 신호를 검사합니다.
  - **리뷰 모드:** 단일 리뷰어 호환 경로인 `mode: "fast"`와 병렬 렌즈 탐색 후 별도 검증자가 판정하는 `mode: "deep"`(`selectDeepAgents` + `dedupeReviewFindings`)을 지원하며, `<git-common-dir>/aa-reviews/<diff_sha256>.json`에 스키마-3 영수증을 기록합니다(세부 `diversity_ok`·폴백 강등·풀 선택 규칙은 `aa-impl.mjs` 참조).
  - **선택적 `PreToolUse` 머지 게이트 (`bridge/hooks/lib/review-merge-check.mjs`):** 호스트 클라이언트에 `node <AA_ROOT>/bridge/hooks/merge-gate.mjs`(Claude/Codex `Bash`/`PowerShell`) 또는 `node <AA_ROOT>/bridge/hooks/agy-merge-review-gate.mjs`(Antigravity `run_command`)를 등록했을 때 클라이언트가 가로챈 `git` 도구 명령에만 작동합니다. 터미널에서 직접 실행하는 `git` 명령은 훅 범위 밖이며, 래퍼 내부 예외 발생 시 도구 실행 중단을 막기 위해 fail-open으로 동작하고, `git merge`는 첫 번째 비옵션 브랜치 토큰만 검사합니다(`MERGE_GATE_OFF=1`, `PROTECTED_PATHS_OFF=1`, `AA_REVIEW_GATE_OFF=1`, `# DISCARD-OK`, `# REVIEW-BYPASS-OK` 우회 제어 지원. 세부 규칙은 `review-merge-check.mjs` 및 `bridge/policy/risk.mjs` 참조).

- **`quota-widget` 로컬 대시보드 (`quota-widget/server.mjs`)**
  - `127.0.0.1` 루프백 전용 HTTP 서버(`node quota-widget/server.mjs --port 3470`)로 계정별 잔여 쿼터·최근 활동 조회, Codex 슬롯 로그인/제거/재로그인(`slot-manager.mjs`), 크레딧 리셋(`reset-credits.mjs`), Windows 상단 플로팅 바(`floating.ps1`)·트레이 아이콘(`tray.ps1`)·백그라운드 런처(`start-hidden.vbs`)를 제공합니다.

---

## 3. 요구사항 (Requirements)

- **Windows 10/11** 및 **PowerShell 5.1+** (이중 Antigravity 계정 분리 시 `Ubuntu-24.04` 등 **WSL2** 선택 사용)
- **Node.js >= 20** (`package.json`의 `engines.node`) 및 **Git**
- **공급자 CLI** (활성화한 슬롯에서 사용하는 도구만 설치): `codex` / `chatgpt`, `agy`(Windows 및/또는 WSL2), `claude`
- **`node-pty`** (선택): 저장소 루트에서 `npm install` 실행 시 `adapters/agy.mjs` ConPTY 지원 활성화 (미설치 시 파이프 모드로 자동 폴백)

---

## 4. 설치 및 설정 방법

### 기본 대화형 설치 (`.\install.ps1`)

```powershell
git clone https://github.com/rjrlwksp-droid/agent-assemble.git
cd agent-assemble
npm install

# 대화형 5단계 설정 (기본값 자동 적용 시 -Defaults 추가)
.\install.ps1
```

`.\install.ps1`은 필수 도구 점검, 기본 `pm` -> `coder` / `qa` 계층 설정, UTF-8(BOM 없음) `aa.config.jsonc` 생성, 클라이언트별 `aa` MCP 서버 등록(`~/.claude.json`, `~/.codex/config.toml`, 또는 Antigravity 수동 등록 안내 출력), `initialize` + `tools/list` 스모크 테스트를 수행합니다. (`PreToolUse` 머지 게이트 훅은 자동 등록하지 않으므로 필요 시 클라이언트 훅 설정에 별도 등록합니다.)

### 6워커 멀티슬롯 예제 구성 (`pm` + `worker-1`..`worker-6`)

[`config/aa.config.example.jsonc`](config/aa.config.example.jsonc)를 기반으로 6워커 구성을 사용할 때는 기존 `aa.config.jsonc`를 `.gitignore` 대상 백업 파일(`aa.config.jsonc.bak-*`)로 안전하게 보존한 뒤 복사하고, 본인 환경에 맞게 `wsl_distro`, `wsl_agy_bin`, `codex_home`, `account_pool` 경로를 수정하거나 사용하지 않는 슬롯(예: WSL2 미사용 시 `worker-5`/`worker-6`)에 `"enabled": false`를 설정하세요(`.\install.ps1`을 생략한 경우 MCP 클라이언트에 `node <AA_ROOT>/aa-mcp.mjs` 등록 필요):

```powershell
$ErrorActionPreference = 'Stop'
if (Test-Path aa.config.jsonc) {
  $bak = "aa.config.jsonc.bak-$(Get-Date -Format yyyyMMdd-HHmmss)-$([guid]::NewGuid().ToString('N'))"
  [System.IO.File]::Copy((Resolve-Path aa.config.jsonc).Path, (Join-Path (Get-Location).Path $bak), $false)
}
Copy-Item config\aa.config.example.jsonc aa.config.jsonc -ErrorAction Stop
```

---

## 5. 주요 MCP 도구 요약

| 도구 | 설명 |
|------|------|
| `aa_hierarchy` / `aa_agents` | 슬롯 계층, 체인 티어, `dispatchable`, `shares_pm_quota`, `quota_priority` 정렬 목록 조회 |
| `aa_quota` / `aa_operating_plan` | 슬롯·계정 가용 상태(`AVAILABLE` / `COOLDOWN` / `DEAD`) 조회 및 요구사항 기반 라우팅 계획 |
| `aa_dispatch` | 1~4개 독립 워커 슬롯 백그라운드 비동기 병렬 실행 (또는 `steerable: true` Codex 실행) |
| `aa_status` / `aa_collect` / `aa_kill` | 백그라운드 태스크 상태/하트비트 조회, 결과 수거(최대 `120000` ms 폴링), 프로세스 트리 종료 |
| `aa_delegate` / `aa_delegate_many` | 단일 또는 1~4개 독립 워커 슬롯 동기식 병렬 위임 (파일 경로 비중복 분할은 PM/`aa-fanout` 책임) |
| `aa_steer` / `aa_interrupt` / `aa_threads` | 실행 중인 `steerable: true` Codex 앱서버 스레드 제어 |
| `aa_review` | 임시 클론 기반 결정론적 검사 + `fast`/`deep` 리뷰 수행 및 `.git/aa-reviews` 영수증 발급 |

---

## 6. 테스트 실행

```bash
# quota-widget 단위·엔드포인트·UI 테스트 및 Windows 플로팅 바 테스트
node --test --test-concurrency=1 quota-widget/activity.test.mjs quota-widget/reset-credits.test.mjs quota-widget/slot-endpoints.test.mjs quota-widget/slot-manager.test.mjs quota-widget/slot-ui.test.mjs quota-widget/view.test.mjs
powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -File quota-widget/floating.test.ps1

# 핵심 AA 오케스트레이션·어댑터·머지 게이트 회귀 테스트
node --test qa/operating-model.test.mjs qa/dispatch-policy.test.mjs qa/review-merge-hardening.test.mjs qa/autocommit.test.mjs qa/agy-wsl-timeout.test.mjs adapters/heartbeat.test.mjs
```

---

## 7. 상세 문서 및 라이선스

상세 설계와 워크플로 규약은 [`DESIGN.md`](DESIGN.md) 및 [`docs/WORKFLOW.md`](docs/WORKFLOW.md)를 참고하세요. 본 프로젝트는 [MIT](LICENSE) 라이선스를 따릅니다.
