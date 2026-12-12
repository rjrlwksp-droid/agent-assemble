# Agent Assemble (AA) v3.0

**Antigravity(Neon/Carbon) 오케스트레이터 하부에 `codex` · `agy2` 워커를 매 턴 0토큰으로 연결하는 초경량 CLI 러너**

> 기존 v2.0(18도구 MCP 하네스)은 Git 태그 `v2-archive`에 보존되어 있습니다.

## 왜 v3로 재설계했는가?
- **MCP 스키마 세금 제거**: 매 턴 ~3,427토큰이 고정 지출되던 18개 MCP 도구를 제거하고, Progressive Disclosure 스킬(`skill/SKILL.md`) + 순수 CLI(`aa`)로 전환 (**평소 대화 0토큰/턴**).
- **왕복 폴링 제거**: Antigravity `run_command` 비동기 완료 알림을 그대로 사용해 `status`/`collect` 폴링 턴 제거.
- **압축 영수증**: 3.5~16KB JSON 대신 ~15줄(`STATUS`, `FILES`, `DIFF_CHECK`, `VERIFY`, `SUMMARY`, `LOG`)만 반환.
- **0토큰 결정론 검증**: `git diff --check` + `--verify "<테스트>"`를 워커 실행 직후 자동 수행.

## 설치
```powershell
npm link
mkdir "$env:USERPROFILE\.gemini\config\skills\aa-workers" -Force
Copy-Item skill\SKILL.md "$env:USERPROFILE\.gemini\config\skills\aa-workers\SKILL.md" -Force
```

## 명령어
```powershell
# 활성 워커 및 TeamCodex(:3457) 쿼터 상태 확인
aa workers

# 격리 worktree에서 워커 실행 + 자동 테스트 검증
aa run --worker codex --cwd C:\path\to\repo --worktree --verify "npm test" --task "..."

# 읽기 전용 리뷰 실행
aa run --worker codex --cwd C:\path\to\repo --readonly --task "변경 사항 버그 검토"

# 검증 완료된 worktree 브랜치 머지 및 정리
aa merge <runId> --cwd C:\path\to\repo
aa clean --cwd C:\path\to\repo
```

## 워커 구성 (`workers.json` + `workers.local.json`)
- `codex`: `codex exec` → **TeamCodex (`http://127.0.0.1:3457`)** 경유 (2계정 통합 풀)
- `agy-local`: Windows 공식 `agy.exe -p`
- `agy2`: WSL2 `Ubuntu-24.04` 공식 `agy -p` (기본 `enabled: false` — WSL 재부팅 및 `agy login` 후 `workers.local.json` 또는 `~/.config/aa-workers.json`에서 `"enabled": true`로 활성화)

## 테스트
```powershell
npm test
```
