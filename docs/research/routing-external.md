# 외부 10개 레포지토리의 조건부 로드·라우팅 메커니즘 분석

## 1. 메커니즘 표

| 레포 | 메커니즘 이름 | 무엇으로 매칭하는가 | 상주 비용 | 지연 로드되는 부분 | 구현 파일 |
|---|---|---|---|---|---|
| **ECC** | Skill Manifest Frontmatter Progressive Disclosure & Instinct Relevance Ranking | LLM 판단(YAML frontmatter name/description) + SessionStart 시 프로젝트/스택 감지 키워드 및 신뢰도 점수 | 스킬 메타데이터 색인 (~150-300 bytes/스킬), 본문 상주 0 bytes. Instinct 상주 제한 (Max 1-2 KB) | `SKILL.md` 상세 워크플로우 본문, `.agents/skills/*/references/*.md` 참조 문서 | `ECC/hooks/hooks.json`<br>`ECC/scripts/lib/instinct-relevance.js`<br>`ECC/agent.yaml` |
| **fablize** | UserPromptSubmit Hook Bash Keyword Router | 프롬프트 키워드/정규식 매칭 (`router.sh` 내 `*debug*`, `*plan*`, `*html*`, `*test*` 등) | 0 bytes (훅 등록 JSON `hooks.json` ~120 bytes 외 컨텍스트 상주 없음) | 매칭된 팩 지침 문맥 (`packs/investigation-protocol.md`, `packs/goal-decomposition.md` 등) | `fablize/hooks/hooks.json`<br>`fablize/hooks/router.sh`<br>`fablize/hooks/finish-the-work.sh`<br>`fablize/skills/fablize/SKILL.md` |
| **claude-mem** | SQLite + ChromaDB Hybrid Vector RAG Retrieval | 하이브리드 검색 (ChromaDB 코사인 유사도 벡터 임베딩 + SQLite FTS5 키워드 BM25 랭킹) 및 MCP/Context-Injection | 컨텍스트 상주 약 200-300 bytes (훅 규칙 및 MCP 툴 스키마 정의) | 과거 세션 요약, 관찰 기록(observations), 프로젝트 메모리 동적 벡터 검색/주입 | `claude-mem/src/services/worker/search/strategies/HybridSearchStrategy.ts`<br>`claude-mem/src/utils/context-injection.ts`<br>`claude-mem/src/server/mcp/recall-mcp-server.ts`<br>`claude-mem/cursor-hooks/hooks.json` |
| **fable-ish** | Dynamic Task Risk Classification Hook & Stop Gate | 프롬프트 정규식/분류기 매칭 (`user_prompt_submit.py`에서 prompt 파싱하여 quick / normal / high risk 3단계 분류) | 0 bytes (훅 등록 JSON `hooks.json` ~300 bytes) | 위험도 등급별 검증 규율 프롬프트 및 ledger 상태 검증 게이트 지침 (`stop_gate.py`) | `fable-ish/hooks/hooks.json`<br>`fable-ish/hooks/user_prompt_submit.py`<br>`fable-ish/scripts/classify_task.py`<br>`fable-ish/hooks/stop_gate.py` |
| **context-mode** | PreToolUse Interception Truncation & Flood Guard Router (`ctx_search`) | 도구 이름 정규식 매칭 (`run_command\|view_file\|grep_search\|web_fetch\|read_url_content`) 및 `ctx_search` 타임라인 조회 | 컨텍스트 상주 약 200-500 bytes (`configs/antigravity-cli/hooks.json` 및 MCP 툴 정의) | 도구 실행 결과 축약본, 압축된 파일 컨텍스트, `ctx_search` 동적 타임라인 스냅샷 | `context-mode/configs/antigravity-cli/hooks.json`<br>`context-mode/src/search/flood-guard.ts`<br>`context-mode/src/truncate.ts` |
| **deo-harness** | Dynamic Effort Matrix & File-based State Handoff | 프롬프트 키워드/LLM 판단 (디스패치 구문 `/deo`, `effort 동적 할당` 등) | 약 300 bytes (`skills/deo-pipeline/SKILL.md` YAML frontmatter) | `.deo/<run_id>/PLAN.json`, `STATE.md` 세부 task 지침 및 `references/memory-system.md` | `deo-harness/skills/deo-pipeline/SKILL.md`<br>`deo-harness/skills/deo-pipeline/references/memory-system.md` |
| **superpowers** | Composable Skill Manifest Frontmatter Indexing & SessionStart Hook | 프롬프트에 대한 LLM 판단 (`skills/*/SKILL.md` YAML description) 및 SessionStart 훅 | 스킬 1개당 약 100-250 bytes (frontmatter 색인만 상주), 본문 상주 0 bytes | 스킬 상세 가이드 본문 (`SKILL.md`) 및 하위 참조/HTML 템플릿 | `superpowers/hooks/hooks.json`<br>`superpowers/skills/subagent-driven-development/SKILL.md` |
| **harness** | CLAUDE.md Minimal Trigger Pointer & Orchestrator Skill Reference | CLAUDE.md 내 최소 트리거 포인터 키워드 매칭 + LLM 판단 | 약 100-200 bytes (CLAUDE.md 트리거 포인터 1줄 + SKILL.md frontmatter) | `skills/harness/references/orchestrator-template.md`, `agent-design-patterns.md` 등 6가지 템플릿 | `harness/skills/harness/SKILL.md`<br>`harness/skills/harness/references/orchestrator-template.md` |
| **fablecodex** | Codex Skill Progressive Disclosure & Reference Loading | 프롬프트 내 `@codex-fable5` 명시적 호출 또는 키워드 매칭 | 약 450 bytes (`plugins/codex-fable5/skills/codex-fable5/SKILL.md` description) | `references/task-routing.md`, `references/state-memory.md` 등 9개 참조 문서 및 Python 헬퍼 스크립트 | `fablecodex/plugins/codex-fable5/skills/codex-fable5/SKILL.md`<br>`fablecodex/plugins/codex-fable5/skills/codex-fable5/references/task-routing.md` |
| **andrej-karpathy-skills** | 없음 | 없음 (`.cursor/rules/karpathy-guidelines.mdc`의 `alwaysApply: true`로 항시 컨텍스트 주입) | 전면 상주 (~2.5 KB) | 없음 | `andrej-karpathy-skills/skills/karpathy-guidelines/SKILL.md` |

---

## 2. 규모 한계

각 레포지토리의 규칙/스킬 실측 개수 및 스케일링 시 상주 비용 제어 방식은 다음과 같습니다.

1. **ECC (스킬: 1,011개 파일 / 286개 도메인 정규 스킬, 규칙: 462개 파일)**
   - **상주 비용 제어 원리**: 전체 1,000여 개의 스킬 본문을 컨텍스트에 올리지 않고, YAML frontmatter (`name`, `description`) 메타데이터만 색인으로 유지하거나 manifest 파일(`agent.yaml`) 형태로 보관합니다. 또한 `scripts/lib/instinct-relevance.js` 코드에서 SessionStart 시 프로젝트 디렉토리/기술 스택(Node, Go, Python 등) 감지 기반으로 관련 인스틴크트에 신뢰도 가산점을 계산하여, 설정된 confidence threshold 이상이고 injection cap 이내인 최소한의 항목만 컨텍스트에 주입(bounded context injection)합니다.
2. **fablize (스킬: 1개, 팩 지침: 4개) / fable-ish (스킬: 4개)**
   - **상주 비용 제어 원리**: Agent 외부 훅 스크립트(`router.sh`, `user_prompt_submit.py`)가 `UserPromptSubmit` 시점에 프롬프트 키워드를 정규식으로 평가하여 조건이 충족될 때만 해당 팩(`packs/*.md`) 하나만 stdout으로 주입합니다. 따라서 팩이나 규칙이 100개로 늘어나더라도 컨텍스트 상주 비용은 훅 등록 JSON (`hooks.json`) 크기(0~120 bytes)로 일정하게 유지됩니다.
3. **claude-mem (스킬: 22개, 규칙: 4개)**
   - **상주 비용 제어 원리**: 지속적 기억(memory)과 지식을 프롬프트에 축적하지 않고 외부 SQLite DB 및 ChromaDB 벡터 DB에 저장합니다. `HybridSearchStrategy.ts`에서 코사인 유사도 벡터 검색과 BM25 키워드 랭킹을 혼합하여 Top-K 관련 파편만 MCP 툴(`search`, `recall`) 결과로 동적 반환하므로, 지식 수량(수만 개)과 무관하게 상주 비용은 MCP 툴 정의 overhead (~200 bytes)로 고정됩니다.
4. **context-mode (스킬: 15개, 규칙: 4개)**
   - **상주 비용 제어 원리**: `configs/antigravity-cli/hooks.json`의 PreToolUse 훅과 `src/truncate.ts`, `src/search/flood-guard.ts`가 대량의 도구 출력(50KB+)을 차단 및 압축하고, 필요한 경우 `ctx_search` 타임라인 조회를 통해서만 메모리를 불러오므로 타임라인 데이터 증가에 따른 컨텍스트 팽창이 일절 발생하지 않습니다.
5. **superpowers (스킬: 39개) / harness (스킬: 7개) / fablecodex (스킬: 1개) / deo-harness (스킬: 4개)**
   - **상주 비용 제어 원리**: Agent Skill Protocol 표준에 따라 메타데이터(name, description)만 초기 색인에 포함되며, 세부 매뉴얼 본문과 참조 문서(`references/*.md`)는 LLM이 해당 작업을 수행하기로 결정한 시점에만 `view_file` 또는 tool call을 통해 단계적(Progressive Disclosure)으로 로드됩니다.
6. **andrej-karpathy-skills (스킬: 1개, 규칙: 2개)**
   - **상주 비용 제어 원리**: 별도의 조건부 로드/라우팅 메커니즘이 존재하지 않으며 (`alwaysApply: true`), 파일 내용 전체가 세션 프롬프트에 직접 상주합니다. 단일 파일 구성이므로 현재 규모에서는 작동하나 스킬 수가 증가할 경우 상주 비용이 비례하여 증가하는 한계가 있습니다.

---

## 3. 순위 (AA 이식 가치 Top 3)

1. **1위: fablize (`fablize/hooks/router.sh`)**
   - **이유**: 무거운 DB나 런타임 의존성 없이 단일 Lightweight Bash Shell 훅 스크립트만으로 `UserPromptSubmit` 시 사용자의 입력을 정규식으로 감지하여 필요한 팩 지침 문맥만 즉시 주입합니다. 컨텍스트 상주 비용이 0 bytes에 가깝고, AA 하네스 환경에 즉각적이고 안정적으로 적용할 수 있습니다.
   - **이식 비용 추정**: 파일 2개 (`hooks/router.sh`, `hooks/hooks.json`), 약 50줄.

2. **2위: claude-mem (`claude-mem/src/services/worker/search/strategies/HybridSearchStrategy.ts`)**
   - **이유**: 단순 정규식 매칭의 한계를 넘어 과거 세션의 실행 결과, 오류 해결 기록, 대규모 프로젝트 지식을 SQLite FTS5 키워드와 ChromaDB 벡터 임베딩으로 하이브리드 RAG 검색합니다. 대형 코드베이스 및 장기 세션 작업 시 컨텍스트 오염 없이 높은 정밀도로 지식을 회수할 수 있습니다.
   - **이식 비용 추정**: 파일 4~5개 (`src/services/worker/search/strategies/HybridSearchStrategy.ts`, `src/server/mcp/recall-mcp-server.ts` 등), 약 400줄.

3. **3위: ECC (`ECC/scripts/lib/instinct-relevance.js`)**
   - **이유**: 프로젝트 구조 및 기술 스택(Node, Go, Python 등) 감지 결과를 바탕으로 관련 가이드라인/인스틴크트에 가산점을 부여하고, confidence floor와 injection cap을 통해 동적으로 상주 컨텍스트 한도를 정밀 제어하는 능동적 랭킹 알고리즘을 제공합니다.
   - **이식 비용 추정**: 파일 2개 (`scripts/lib/instinct-relevance.js`, `scripts/lib/project-detect.js`), 약 150줄.

---

```citations
ECC/hooks/hooks.json
ECC/scripts/lib/instinct-relevance.js
ECC/agent.yaml
fablize/hooks/hooks.json
fablize/hooks/router.sh
fablize/hooks/finish-the-work.sh
fablize/skills/fablize/SKILL.md
claude-mem/src/services/worker/search/strategies/HybridSearchStrategy.ts
claude-mem/src/utils/context-injection.ts
claude-mem/src/server/mcp/recall-mcp-server.ts
claude-mem/cursor-hooks/hooks.json
fable-ish/hooks/hooks.json
fable-ish/hooks/user_prompt_submit.py
fable-ish/scripts/classify_task.py
fable-ish/hooks/stop_gate.py
context-mode/configs/antigravity-cli/hooks.json
context-mode/src/search/flood-guard.ts
context-mode/src/truncate.ts
deo-harness/skills/deo-pipeline/SKILL.md
deo-harness/skills/deo-pipeline/references/memory-system.md
superpowers/hooks/hooks.json
superpowers/skills/subagent-driven-development/SKILL.md
harness/skills/harness/SKILL.md
harness/skills/harness/references/orchestrator-template.md
fablecodex/plugins/codex-fable5/skills/codex-fable5/SKILL.md
fablecodex/plugins/codex-fable5/skills/codex-fable5/references/task-routing.md
andrej-karpathy-skills/skills/karpathy-guidelines/SKILL.md
```
