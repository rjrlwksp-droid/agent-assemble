# TeamCodex 3-Account Quota Standalone Widget

## Windows notification icons

`quota-widget/tray.ps1` runs in Windows PowerShell STA mode and reads the existing local status endpoint. Launch with `powershell.exe -NoProfile -STA -File quota-widget/tray.ps1`, using a hidden window. Run only one instance. Left-click opens the dashboard; right-click shows exact values and an exit action.

The numbered icons have red weekly remaining and translucent yellow five-hour remaining rings. Missing quota data remains unavailable in the tooltip and menu. No startup task is installed.

Live status on 2026-09-07 reported five-hour reset timestamps for both Codex 2 and 3. Business membership alone must not suppress that window. The existing endpoint does not expose plan membership, so that remains unverified. Official reference: https://developers.openai.com/codex/pricing/ .

독립 로컬 위젯은 Paseo 연결 없이 TeamCodex 3개 계정의 잔여 쿼터 및 라우팅 상태를 실시간 모니터링하는 내장 Node HTTP 서버 및 브라우저 UI입니다.

---

## 1. 실행 및 재시작 방법 (Execution & Lifecycle)

### 독점 서버 시작
```bash
node quota-widget/server.mjs --port 3470
```

### 커스텀 호스트/포트 지정
```bash
node quota-widget/server.mjs --port 3470 --host 127.0.0.1
```
> **참고**: 보안 및 LAN 노출 방지를 위해 `--host`는 `127.0.0.1` 루프백 전용입니다. `0.0.0.0` 또는 외부 주소 지정 시 거부됩니다.

### 서버 종료 및 프로세스 관리
- **SIGINT / Ctrl+C**: 포그라운드 프로세스인 경우 터미널에서 `Ctrl+C`로 정지.
- **PowerShell 프로세스 종료 명령 (포트 3470 확인 후 종료)**:
  ```powershell
  Get-NetTCPConnection -LocalPort 3470 -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess | ForEach-Object { Stop-Process -Id $_ -Force }
  ```

---

## 2. 제공 엔드포인트 (Endpoints)

| HTTP Method | Path | Description | Output Format |
|---|---|---|---|
| `GET` | `/` | 정적 웹 UI 화면 (`quota-widget/public/index.html`) | `text/html` |
| `GET` | `/api/status` | TeamCodex upstream 데이터를 정제한 안전한 쿼터 정보 | `application/json` |
| `GET` | `/health` | 서버 동작 상태 및 upstream 연동 모니터링 | `application/json` |

---

## 3. 보안 경계 및 정보 정제 (Security Boundaries & Sanitization)

1. **SSRF 방지 및 Upstream 계약 (Strict Loopback Binding & Fixed Upstream Contract)**:
   - 서버 및 CLI는 `127.0.0.1` 루프백 인터페이스에만 바인딩을 허용합니다 (`0.0.0.0` 등 바인딩 시 오류 거부).
   - Upstream URL path는 정확히 `/teamclaude/status` 또는 `/teamcodex/status`로만 제한됩니다 (`/teamcodex/secret` 등의 prefix 변형 거부).
   - 외부 IP, 도메인, userinfo, query parameter, hash fragment가 포함된 URL injection은 차단됩니다 (`validateUpstreamUrl`).

2. **화이트리스트 정제 및 데이터 정규화 (`normalizeStatus`)**:
   - **계정명 표준화**: `codex-1/codex-2/codex-3` 형태의 계정명을 `Codex 1/Codex 2/Codex 3`으로 정규화하여 라우팅 표시와 일치시킵니다.
   - **우선순위 정렬 및 보정**: `priority`가 유효한 finite number가 아니면 `index + 1`로 대체하며, accounts를 priority 오름차순으로 정렬해 카드 순서를 라우팅 우선순위에 맞춥니다.
   - **사용률(Utilization) -> 잔여 퍼센트(Remaining Percentage) 정규화**: Upstream TeamCodex의 `quota.unified5h`, `quota.unified7d` 원값은 `0..1` (또는 `0..100`) utilization(사용률)입니다. 위젯 API 및 UI에서는 소비자 호환 필드명(`unified5h`, `unified7d`)을 유지하며 `remaining = 100 - utilization percentage` (예: utilization `1` -> 잔여 `0%`, `0.66` -> 잔여 `34%`, `0.27` -> 잔여 `73%`)로 정규화된 remaining percentage(잔여 퍼센트)로 변환하여 노출합니다. (`switchThreshold`는 전환 임계값 퍼센트를 그대로 유지). 음수, NaN, Infinity, 100 초과 값은 `null` 처리합니다.
   - **Epoch Reset 변환**: `unified5hReset`, `unified7dReset`의 epoch milliseconds (숫자 또는 숫자 문자열)를 ISO 8601 타임스탬프 문자열로 정규화합니다.
   - **부분 손상 격리**: 단일 계정 또는 특정 window 쿼터 데이터 손상 시 다른 계정/window 쿼터 표시에 영향을 주지 않습니다.
   - **민감 정보 차단**: 토큰, 인증 비밀번호, 내장 패스 등 보안 민감 필드는 노출하지 않습니다.

3. **장애 격리 및 크기 제한 (Fault Tolerance & Bounded Response Limits)**:
   - Upstream 통신 시 3000ms 바운디드 타임아웃과 최대 64 KiB 응답 크기 제한을 적용합니다.
   - Upstream 응답 error 이벤트 및 소켓 오류를 적절히 처리하여 unhandled error가 남지 않도록 합니다.
   - Upstream 장애 또는 크기 초과 시 `/api/status`와 `/health`는 구조화된 오류 JSON을 반환하며 전체 서버가 중단되지 않습니다.

4. **보안 헤더, XSS 방지 및 정적 파일 경로 보호 (Security Headers & Static Path Guard)**:
   - 모든 정적/API 응답에 `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` 헤더를 기본 제공합니다.
   - 정적 파일 요청 시 `decodeURIComponent`를 traversal 검사 전에 try-catch로 수행하여 malformed percent encoding 요청에 400 Bad Request JSON으로 응답합니다.
   - 브라우저 UI(`app.js`)는 innerHTML에 입력되는 모든 문자열을 `escapeHtml`로 이스케이프하거나 DOM `textContent`를 사용합니다.
   - 정적 파일 제공 시 `path.resolve` 및 `path.relative` 기반 guard로 Windows 경로 및 sibling prefix directory traversal을 원천 차단합니다.

---

## 4. UI 화면 구조 및 항목 의미 (UI Breakdown)

- **현재 라우팅 계정 (Active Route)**: 현재 우선순위에 따라 요청이 전달되고 있는 Codex 계정 (예: `Codex 1`).
- **Codex 1 / 2 / 3 개별 카드**:
  - **독립 표시**: 각 계정은 반드시 개별 카드로 표시되며 합산 잔량을 계산하지 않습니다.
  - **5시간 쿼터 (`unified5h`)**: 최근 5시간 잔여 쿼터 퍼센트 (remaining percentage; 100 - 사용률%) 및 리셋 카운트다운.
  - **7일 쿼터 (`unified7d`)**: 최근 7일 잔여 쿼터 퍼센트 (remaining percentage; 100 - 사용률%) 및 리셋 카운트다운.
  - **상태 배지**: `active` (현재 사용 중), `idle` (대기 중), `cooling_down` (쿨다운 중), `disabled` (비활성화).
- **수동 / 자동 새로고침**:
  - `Refresh` 버튼으로 즉시 새로고침 가능.
  - 브라우저 상에서 10초 주기로 자동 새로고침 수행.

---

## 5. 검증 및 테스트 (Verification)

PM 독립 검증을 위해 아래 단원 테스트 스위트를 실행합니다:

```bash
node --test qa/quota-widget.test.mjs
```

---

## 6. 작업표시줄 플로팅 위젯 (`quota-widget/floating.ps1`)

트레이 알림 아이콘이 너무 작아 식별이 어려운 문제를 해결하기 위한, 항상 위에 떠있는(always-on-top) borderless WinForms 위젯입니다. 서버(`node quota-widget/server.mjs`)가 이미 실행 중이어야 합니다.

### 실행

```powershell
powershell -NoProfile -STA -File quota-widget/floating.ps1
```

- 숨김 실행: `powershell -WindowStyle Hidden -STA -File quota-widget/floating.ps1`
- 단일 인스턴스: 이름 있는 뮤텍스(`Local\QuotaWidgetFloating`)로 중복 실행을 방지합니다. 이미 실행 중이면 조용히 종료됩니다.
- 옵션: `-StatusUrl`, `-DashboardUrl`, `-RefreshSeconds`(기본 10초).

### 구성

- Codex 1/2/3 각각 약 52px 원형 아이콘 3개가 가로로 배치된 테두리 없는 창.
- 초기 위치: 화면 작업 영역 우측 하단이되, 시스템 트레이/시계와 겹치지 않도록 오른쪽에서 160px 띄운 지점.
- 좌클릭 드래그로 창을 자유롭게 이동할 수 있습니다(위치는 재시작 시 저장되지 않습니다).
- `-Left`, `-Top` 옵션으로 시작 위치를 직접 지정할 수 있습니다(둘 다 생략 시 기본값인 화면 우측 하단 사용). 예: `-Left 100 -Top 200`. 이번 변경 범위에서는 위치를 파일 등에 저장하지 않으며, 재시작하면 다시 `-Left`/`-Top` 기본값 또는 지정값으로 돌아갑니다.
- 창 제목은 `TeamCodex Quota Widget`이며 작업표시줄에서도 선택할 수 있습니다. 2026-09-13 서버 교체와 위젯 재실행 후 사용자가 네 계정 원형 표시와 리셋 개수를 확인했습니다. Computer Use의 창 목록 누락만으로 창이 보이지 않는다고 판단하지 않습니다.
- 각 원형 아이콘: 외곽 2중 링(주간 잔여 = 빨강, 5시간 잔여 = 반투명 노랑) + 중앙 Codex 로고 + 우상단 번호 배지(1/2/3). 두 윈도우 모두 조회 실패 시 배경이 회색으로 바뀌어 "unknown" 상태를 나타내며, 0%로 오표시하지 않습니다.
- 마우스를 올리면(hover) 계정별 잔여 %와 리셋 시각(로컬 시간대 ISO 8601, 괄호 안에 Unix seconds 병기) 툴팁이 한국어로 표시됩니다. 예: `주간 잔여 60% (리셋: 2026-09-10T09:00:00+09:00 (unix 1788998400s))`.
- 우클릭 메뉴: `Open dashboard`(웹 UI 열기), `Exit`(위젯 종료).
- DPI: 프로세스 시작 시 `SetProcessDPIAware`를 호출해 고해상도 디스플레이에서 흐려짐을 줄입니다.

### 미리보기 렌더링 (`-PreviewPath`)

실제 창을 띄우지 않고, 서버에서 조회한 현재 값으로 렌더링한 원형 컨트롤 3개를 PNG로 저장한 뒤 종료합니다(자동화된 육안 검증용):

```powershell
powershell -NoProfile -STA -File quota-widget/floating.ps1 -PreviewPath C:\path\to\preview.png
```

성공 시 `PREVIEW_WRITTEN <절대경로>`를 출력하고 exit code 0으로 종료합니다.
