# Serena 사용 실측 보고서

## 범위와 방법

- 조사 대상은 `C:/Users/허동호/.serena/logs/`의 MCP 로그이다. 실제 사용은
  `Processing request of type CallToolRequest`, 기동만은 `ListToolsRequest`로
  구분했다.
- 파일 귀속은 각 로그에서 **최초**로 확인되는 `project_root=` 또는
  `Project root:`의 마지막 경로 요소를 사용했다. `aa-worktrees/*`는
  `AA(코더)`로 합쳤다. 한 세션에서 나중에 `activate_project`로 바뀐 대상은
  기본 표에 중복 합산하지 않았다.
- PM이 제시한 기동 전 기준선은 492개 로그였다. 이 조사 세션을 시작하며
  `mcp_20260822-102022_16772.txt`(현재 AA worktree, CallToolRequest 0회)가
  하나 더 생겨, 아래 파일 수 스냅샷은 493개다. 호출 기준선은 변하지 않아
  42개 로그, 394회와 일치한다.

## 프로젝트별 집계

| 프로젝트명 (최초 project_root 마지막 요소) | 로그 수 | CallToolRequest 있는 로그 수 | 총 CallToolRequest |
|---|---:|---:|---:|
| AA(코더) | 138 | 20 | 301 |
| new-chat | 55 | 6 | 40 |
| referenced-chatgpt-conversation-this-is-untrusted | 5 | 2 | 23 |
| new-chat-2 | 8 | 1 | 14 |
| backend | 21 | 7 | 7 |
| gis-dwg-dxf-3d-1-ingestion | 12 | 2 | 4 |
| repo-1-2-groq-openrouter-3 | 8 | 2 | 3 |
| app | 139 | 1 | 1 |
| d | 5 | 1 | 1 |
| hatch-pet-c-users-codex-skills | 29 | 0 | 0 |
| antigravity-exe-ide-agy-cli | 12 | 0 | 0 |
| 미확인(project_root 없음) | 11 | 0 | 0 |
| .claude | 8 | 0 | 0 |
| c-users-appdata-roaming-antigravity | 8 | 0 | 0 |
| t | 5 | 0 | 0 |
| dl | 4 | 0 | 0 |
| r | 3 | 0 | 0 |
| codex-appserver-selftest | 2 | 0 | 0 |
| route-chat-reply-n-n-nhermes | 2 | 0 | 0 |
| 1-l-1-codex-text-link | 1 | 0 | 0 |
| 2026-04-20-new-chat | 1 | 0 | 0 |
| 2026-04-23-json-chameleon-component-llmgeneratedcomponent-props-height | 1 | 0 | 0 |
| AA | 1 | 0 | 0 |
| cx_test | 1 | 0 | 0 |
| hatch-pet-c-users-codex-skills-2 | 1 | 0 | 0 |
| high | 1 | 0 | 0 |
| hooktest | 1 | 0 | 0 |
| luna-max | 1 | 0 | 0 |
| luna-xhigh | 1 | 0 | 0 |
| max | 1 | 0 | 0 |
| off | 1 | 0 | 0 |
| on | 1 | 0 | 0 |
| proactive | 1 | 0 | 0 |
| steer-smoke-S8h1qn | 1 | 0 | 0 |
| steertest | 1 | 0 | 0 |
| Temp | 1 | 0 | 0 |
| xhigh | 1 | 0 | 0 |
| **합계** | **493** | **42** | **394** |

`music-tool`은 세션 도중의 `activate_project` 뒤에 `project_root`로 관측됐다.
해당 전환은 3개 로그에서 확인됐고, 그 3개 로그에는 CallToolRequest가 12회
있다. 이들은 최초 root가 `new-chat`인 동일 로그와 겹치므로, 합계 42/394를
보존하기 위해 위 표에는 중복으로 넣지 않았다. `목동재건축`이라는 정확한
마지막 경로 요소는 이 로그 원문에서 확인하지 못했다(미확인).

## 실제 호출된 Serena 툴

CallToolRequest 다음 1~4줄의 `Scheduling Task-...:<Tool>Tool`을 추출해
snake_case로 변환했다. 합계는 394회다.

| 툴 | 호출 수 |
|---|---:|
| find_symbol | 109 |
| search_for_pattern | 106 |
| initial_instructions | 51 |
| get_symbols_overview | 45 |
| write_memory | 26 |
| get_diagnostics_for_file | 22 |
| find_declaration | 15 |
| activate_project | 9 |
| onboarding | 5 |
| read_memory | 5 |
| get_current_config | 1 |
| **합계** | **394** |

프로젝트별 실제 값의 근거도 있다. `AA(코더)`는 `find_symbol` 105회,
`search_for_pattern` 105회, `get_symbols_overview` 33회,
`get_diagnostics_for_file` 22회를 호출했다. `new-chat`은
`get_symbols_overview` 12회와 `write_memory` 9회를 호출했고, 위의 동적
`music-tool` 전환도 그 세션들에서 관측된다. 반대로 현재 할당된 AA worktree
(`t_20260822_102020_5`) 로그는 CallToolRequest 0회다.

## 판정

- 실제 사용은 있다. 42/493개 로그(약 8.5%)에서 394회의 도구 호출이
  확인됐고, 주력은 심볼 탐색과 패턴 검색이다. 따라서 `ListToolsRequest`만
  보고 "미사용"으로 판단할 수 없다.
- 대다수는 기동만 한 것이 맞다. 451/493개 로그(약 91.5%)에는
  CallToolRequest가 없다. `.claude`(8/8),
  `hatch-pet-c-users-codex-skills`(29/29),
  `antigravity-exe-ide-agy-cli`(12/12), `codex-appserver-selftest`(2/2)는
  모두 기동만이다. 특히 selftest 2개는 사용자 프로젝트 사용이 아니라
  자가테스트로 분리한다.
- AA는 둘을 구분해야 한다. 현재 이 AA worktree는 기동만이지만, 과거
  `aa-worktrees/*`를 합친 `AA(코더)`에는 301회의 실제 호출이 있다.

## 결론

**(나) 전역 제거는 하지 말고, 실제 심볼·패턴 탐색이 확인된 AA(코더) 및
동적 `music-tool` 사용 맥락에는 유지 가치가 있다.**
