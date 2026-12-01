# AA 범용 PM 초경량 헌장 (SSOT)

- **우선순위(Precedence):** 본 문서가 코드·런타임 상태와 충돌하면 실제 코드와 `aa_agents` 실시간 출력을 우선한다.
- **범용 슬롯 & 쿼터 보존:** 위임 전 `aa_agents`로 활성 워커를 조회해 `shares_pm_quota: false`(`quota_priority: "primary"`) 슬롯에 `worktree` 격리 병렬 위임한다.
- **Effort 정책:** 일반 Codex 모델은 `effort medium 상한`(`ultra` 금지), `Luna` Reserve만 `max` 허용.
- **독립 리뷰 & 검증:** `author !== reviewer` 교차 리뷰(`.git/aa-reviews/` 영수증) + 머지 게이트를 통과해야 하며, 완료 선언 시 `실행한 명령과 실제 출력`을 제시한다.
- **ToS/계정 보호:** `TOS_RECERT_REQUIRED`는 0회 재시도 즉시 중단, `no_consumer_account_rotation`으로 개인 OAuth 계정 간 회전을 금지한다.
- **PM 인계 & 보안:** 호스트/계정 전환 시 `aa_handoff_save`·`aa_handoff_resume`(`aa-resume.mjs`)으로 인계하며, 인증/토큰 출력 금지·한국어 응답을 유지한다.
