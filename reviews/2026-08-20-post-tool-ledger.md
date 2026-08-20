# QA Review — bridge/hooks/post-tool-ledger.mjs

**Reviewer:** Antigravity (QA)
**Date:** 2026-08-20
**Scope:** diff 4줄 — `exitCodeFrom()` 내 `if (candidate.is_error === false) return 0;` 추가

---

## 검토 배경

`exitCodeFrom()` 함수는 PostToolUse 페이로드에서 종료코드를 추론하며, 반환값이 `0`이어야만 `ledger.verifications` 에 기록된다 (post-tool-ledger.mjs:126). 수정 전에는 `is_error === true → 1` 매핑만 있었고 `is_error === false → 0` 분기가 없어, 성공 명령의 89%가 `exit=null` 로 낙하해 verifications 에서 유실됐다.

---

## Findings

### [LOW] F-1 — `is_error` 가 문자열 `"false"` 로 전달될 경우 분기 미적용

**위치:** post-tool-ledger.mjs:80

```js
if (candidate.is_error === false) return 0;   // 엄격 비교
```

JavaScript 엄격 비교(`===`)는 `"false"` (문자열)와 `false` (boolean)를 구별한다. Antigravity 페이로드 스펙이 `is_error` 를 항상 boolean으로 보장하면 문제없다. 그러나 일부 MCP 브릿지 구현이 JSON 직렬화 단계에서 `"false"` 문자열을 보내는 경우, 이 분기는 조용히 실패하고 기존 `exit=null` 낙하가 재발한다.

**같은 행의 직후 줄(L81)** 에서 `candidate.is_error === true` 역시 동일한 엄격 비교를 사용하므로, 이 패턴은 코드베이스 전반에 일관적으로 적용된 의도적 선택으로 보인다. 단, `is_error` 페이로드의 실제 타입이 보장되는지 확인이 권장된다.

**권고 (diff 범위 밖 — PM 판단 필요):**
```js
// 방어 옵션
if (candidate.is_error === false || candidate.is_error === "false") return 0;
```

---

## 검토 항목 판정 (PM 질의 4건)

### 1. 분기 위치 — PASS

`success/ok === true` 이후, `success/ok === false` 이전에 삽입됐다.

- `success === true` / `ok === true` 가 이미 앞에서 `return 0` 으로 빠져나가므로 중복 충돌 없음.
- 삽입된 분기는 `is_error === true → 1` 보다 앞에 위치해, false 케이스를 먼저 소비하고 남은 "불확실한 null"을 마지막 정규식 검색으로 넘기는 흐름을 해치지 않는다.
- 구조화된 숫자 `exit_code` 키들은 L71-75 루프에서 이미 선처리되므로 **구조화 값 우선순위는 유지된다**.

### 2. `is_error === false` → exit 0 추론의 타당성 — PASS

Antigravity 툴 응답 규약에서 `is_error` 는 "이 응답이 오류 응답인가"를 나타내는 이진 플래그다. `is_error === false` 는 "오류가 아님"을 명시적으로 선언한 것이므로, exit code 0 으로 매핑하는 것은 과한 추론이 아니다. L76에서 `success === true → 0` 인 전례가 있으며, `is_error === false` 는 의미상 동치다.

도구가 `is_error: false` 를 보내면서 실제로는 비-0 종료코드였던 경우는, L71-75 루프(exit_code/returncode 등 구조화 키)가 이미 먼저 실행되어 정확한 값을 반환했을 것이다. `is_error` 분기에 도달했다는 것은 구조화 종료코드가 없었다는 뜻이므로, 0 추론이 가장 안전한 기본값이다.

### 3. done-gate 지나친 관대화 위험 — PASS

`ledger.verifications` 에 기록되려면 `record.exit === 0` 이어야 한다(L126). `is_error === false` 케이스는 이전에는 `exit=null` 로 verifications 에서 **배제**됐던 것들이다. 수정 후 exit 0 으로 인정되는 것은 버그 수정이지, 기준 완화가 아니다.

done-gate 가 "변경 파일을 커버하는지"를 별도로 검사하므로, verifications 수가 늘어난다고 해서 엉뚱한 파일을 커버하는 것으로 잘못 인정되지는 않는다. 과도한 관대화 없음.

### 4. 놓친 페이로드 형태 — PARTIAL (F-1 참조)

`is_error: "false"` (문자열) 케이스는 엄격 비교로 인해 이 분기를 통과하지 못한다. F-1 에서 상술. 실측 확인 권장.

---

## 총평

diff 4줄의 논리는 **정확하고 위치도 적절하다**. 발견된 유일한 우려는 `is_error` 페이로드 타입이 문자열로 올 가능성으로, 현재 코드베이스의 엄격 비교 일관성과 실제 페이로드 스펙을 감안하면 LOW 수준이다. 코드 자체에 결함 주입 없음, 회귀 위험 없음.

---

PASS
