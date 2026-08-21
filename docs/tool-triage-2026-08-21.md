# 도구 판정 (Tool Triage) — 2026-08-21

| 도구 | 판정 | 근거 (등록 여부 · 호출자 수) | 보존한 결과 (수치와 출처) |
|---|:--:|---|---|
| `bridge/tools/commit-compliance.mjs` | 삭제 | settings.json 등록 0건, 레포 내 호출자 0건 | Coder 커밋 이행률 감사를 1회 수행함 (`docs/HANDOFF-2026-08-21.md:24`) |
| `bridge/tools/memory-budget.mjs` | 삭제 | settings.json 등록 0건, 레포 내 호출자 0건 | `head -c 3000` 자르기로 인해 `incidents/cli.mjs`와 함께 "JSON아님" 오진 및 축6 점수 2점 기록 (`docs/harness-scorecard-2026-08-21.md:77-79`, `docs/HANDOFF-2026-08-21.md:24`) |
| `bridge/tools/state-hygiene.mjs` | 삭제 | settings.json 등록 0건, 레포 내 호출자 0건 | `.aa-state.json` 상태 파일 위생 감사 1회 수행 (`docs/HANDOFF-2026-08-21.md:24`) |
| `bridge/tools/routing-apply.mjs` | 삭제 | settings.json 등록 0건, 레포 내 호출자 0건 | `routing.json` vs `aa.config.jsonc` 일치성 감사 및 동기화 1회 수행 (`docs/HANDOFF-2026-08-21.md:24`) |
| `bridge/tools/aa-gc.mjs` | 유지 | settings.json 등록 0건, PM 유지 결정 완료 | 증거 및 상태 정리 작업 수행 (`docs/HANDOFF-2026-08-21.md:75`) |
| `bridge/tools/aa-recover.mjs` | 유지 | settings.json 등록 0건, PM 유지 결정 완료 | 작업 복구 핵심 도구 6개 중 하나로 지정되어 유지 (`docs/HANDOFF-2026-08-21.md:23`) |
| `bridge/tools/mb-llm-shim.mjs` | 유지 | settings.json 등록 0건, PM 유지 결정 완료 | memory-bank 미연결 대기 자산 (`docs/harness-scorecard-2026-08-21.md:58`, `docs/HANDOFF-2026-08-21.md:25`) |
| `bridge/tools/steer-smoke.mjs` | 유지 | settings.json 등록 0건, PM 유지 결정 완료 | 하네스 조종 스모크 테스트용 자산 (`docs/HANDOFF-2026-08-21.md:25`) |
| `bridge/tools/openminis-to-jsonl.mjs` | 유지 | settings.json 등록 0건, PM 유지 결정 완료 | OpenMinis 데이터 JSONL 변환기 |
| `bridge/tools/resolve-models.mjs` | 유지 | settings.json 등록 0건, PM 유지 결정 완료 | Primary 모델 429/타임아웃 발생 시 지정 폴백 체인 동적 전환 (`docs/past-failures-archive.md:38`) |
| `bridge/tools/validate_manifests.py` | 삭제 | settings.json 등록 0건, 레포 내 호출자 0건. **파일은 실재했다**(5,133 bytes, 커밋 0c77c35) — 최초 조사가 grep 확장자에 `.py` 를 빼먹어 "유령"으로 오판했다(N23) | fanout 매니페스트 스키마·불변식 검사기. `aa_delegate_many` 가 팬아웃을 대체해 재실행 필요 없음 |
