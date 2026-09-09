# AA TeamCodex Reserve & Effort Policy Specification

## 1. 개요 및 배경
TeamCodex 풀 기반 운영 모델에서 worker tier 모델과 PM identity 모델 간의 reasoning effort 정책 분리를 규정한다.
기존 PM Relay의 metadata `effort_ceiling: medium` 표시는 PM 관리를 위한 파이프라인 표시일 뿐, 사용자가 승인한 worker tier의 실제 지원 상한을 규정하는 근거가 아니다. TeamCodex proxy (`buildCodexProxyArgs`)는 `userArgs` 및 response body를 전달하는 일반 제네릭 프록시이다.

## 2. Luna 모델 Worker Tier max Effort 보존 및 모델 지원 분리 (Model-Aware Effort Capping)
- **사용자 승인 지정**: Luna 모델 (`gpt-5.6-luna` 등 `/luna/i` 매칭 모델)의 worker tier에 한해 reasoning effort `max` 사용을 보존한다.
- **다층 캡핑 정책 (`capTier` / override / dispatch / adapter)**:
  - `adapters/effort-policy.mjs`: `capEffort` 및 `capTier`는 모델 컨텍스트를 검화하여 Luna worker tier인 경우 `max` effort를 보존한다.
  - PM identity (`gpt-6-astra`) 및 타 모델 worker tier는 기존 `low`~`medium` 상한 정책을 그대로 유지한다.
  - `adapters/codex.mjs`: Codex CLI 스폰 시 Luna worker tier dispatch에 대해 `-c model_reasoning_effort="max"`를 전달하고, PM Astra에 대해서는 `-c model_reasoning_effort="low"`를 전달한다.
- **Core Operating Reserve 실제 선택 및 `unverified` 유지**:
  - `core/operating-model.mjs`: PM 계정 쿼터 소진 시 예비 경로(Reserve Route)로 선택된 Luna worker는 `effort: max`, `requested_effort: max`, `max_supported: true`로 실제 라우팅 선택된다.
  - `model_max_support`는 `'unverified'`로 유지하여, 프록시를 통한 실제 명령 전달 증거와 공식적 벤더 모델 지원 여부 주장을 명확히 구별한다.

## 3. 고정 계정 일반 쿼터 소진 (429) 및 Preflight Blocker
- 고정 계정(fixed account)의 일반 쿼터 소진 (429 HTTP response / `quota_exhausted` 상태)은 TeamCodex preflight 검사의 독립된 **blocker**로 처리한다.
- 429 감지 시 임의 우회(silent escalation, 쿼터 소진 미확인 계정 스왑, 임의 effort 조작)를 엄격히 금지한다.
- 명시적인 PM 계정 쿼터 소진 확인(telemetry `quota_exhausted`)을 거친 경우에만 정해진 수순에 따라 PM 승계 및 Luna Reserve 라우팅을 진행한다.
