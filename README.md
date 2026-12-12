# Agent Assemble (AA) v3.0

**Antigravity / Codex 오케스트레이터 하부에 `codex` · `agy2` 워커를 매 턴 0토큰으로 연결하는 초경량 CLI 러너**

> 기존 v2.0(18도구 MCP 하네스)은 Git 태그 `v2-archive`에 보존되어 있습니다.

## 핵심 특징
- **매 턴 0토큰**: MCP 스키마 세금(~3,427토큰/턴) 제거 → 공용 Progressive Disclosure 스킬(`skill/SKILL.md`) + 순수 CLI(`aa`)
- **CLI 전용 이종 페일오버**: `aa cli` (`AA_CLI_FAILOVER=1`) 또는 `--failover`로 실행할 때만 타임아웃/429/쿼터 오류 시 `codex` ↔ `agy2` 자동 전환 (GUI 세션에서는 자동 페일오버 OFF, 동종 `agy`↔`agy` 전환 차단)
- **병렬 배치 & 압축 영수증**: `aa batch --plan tasks.json`으로 최대 4개 worktree 병렬 실행, 각 태스크는 ~15줄 영수증(`STATUS`, `FILES`, `DIFF_CHECK`, `VERIFY`, `SUMMARY`, `LOG`)만 반환

## 설치 (Antigravity + Codex 공용 스킬)
```powershell
npm link
mkdir "$env:USERPROFILE\.gemini\config\skills\aa-workers" -Force
mkdir "$env:USERPROFILE\.codex\skills\aa-workers" -Force
Copy-Item skill\SKILL.md "$env:USERPROFILE\.gemini\config\skills\aa-workers\SKILL.md" -Force
Copy-Item skill\SKILL.md "$env:USERPROFILE\.codex\skills\aa-workers\SKILL.md" -Force
```

## 명령어
```powershell
# CLI 전용 자동 페일오버 모드로 대화형 CLI 실행
aa cli agy     # 또는 aa cli codex

# 활성 워커 및 CLI_FAILOVER 상태 확인
aa workers

# 격리 worktree에서 워커 실행 + 자동 테스트 검증
aa run --worker codex --cwd C:\path\to\repo --worktree --verify "npm test" --task "..."

# JSON 배열(최대 4건) 병렬 배치 실행
aa batch --plan tasks.json

# 검증 완료된 worktree 브랜치 머지 및 정리
aa merge <runId> --cwd C:\path\to\repo
aa clean --cwd C:\path\to\repo
```

## 테스트
```powershell
npm test
```
