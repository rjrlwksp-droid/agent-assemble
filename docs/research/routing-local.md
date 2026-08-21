# Local incident-case routing: skills vs prompt-router

## Scope and measurement

Assumption: the supplied incident identifiers (`G6`, `G7`, `N14`, `N15`, `N16`, `N17`, `N18`, `N23`, `N26`) have no incident text in the permitted inputs. This note therefore does **not** invent per-ID trigger phrases; it judges the two local mechanisms and states the required constraints for a later rules change.

All byte figures are UTF-8. `description` is the YAML-front-matter description after folding `>`/`>-`; `body` is the content after the closing front-matter delimiter. Auxiliary-file counts are recursively readable regular files under the skill directory, excluding `SKILL.md` itself. “Explicit trigger” means that the description enumerates literal activation phrases/keywords (rather than only describing its purpose).

## 1. Skill inventory (20)

| Skill | description bytes | Explicit trigger keywords | Body bytes | Auxiliary files |
|---|---:|---|---:|---:|
| bookforge | 404 | Yes | 9,545 | 176 |
| deep-interview | 310 | No | 4,527 | 0 |
| gn-voice | 918 | Yes | 4,875 | 548 |
| image-prompt | 1,110 | Yes | 11,501 | 22 |
| insane-search | 1,150 | Yes | 23,623 | 55 |
| oma-deepsec | 786 | No | 20,760 | 6 |
| oma-design | 280 | No | 11,618 | 20 |
| oma-docs | 274 | No | 15,759 | 0 |
| oma-hwp | 232 | No | 7,772 | 8 |
| oma-image | 344 | No | 14,801 | 5 |
| oma-market | 466 | No | 10,292 | 13 |
| oma-pdf | 235 | No | 7,504 | 2 |
| oma-recap | 182 | No | 8,833 | 1 |
| oma-refactor | 370 | No | 11,855 | 3 |
| oma-scholar | 345 | No | 13,147 | 8 |
| oma-search | 263 | No | 7,506 | 6 |
| oma-slide | 465 | No | 15,181 | 10 |
| oma-video | 585 | No | 20,783 | 23 |
| oma-voice | 427 | No | 11,821 | 5 |
| sprite-gen | 758 | Yes | 30,471 | 106 |

Totals: descriptions **9,904 B**, bodies **262,174 B**, auxiliary files **1,017**. The five literal-trigger descriptions are `bookforge`, `gn-voice`, `image-prompt`, `insane-search`, and `sprite-gen`.

The 14 `oma-*` skills are a tooling/workflow family, not incident-case packs: `oma-deepsec` security scanning; `oma-design` product/UI design; `oma-docs` documentation consistency; `oma-hwp` Hangul document conversion; `oma-image` image generation; `oma-market` market research; `oma-pdf` PDF conversion; `oma-recap` conversation recap; `oma-refactor` behavior-preserving refactoring; `oma-scholar` scholarly research; `oma-search` search routing; `oma-slide` slide production; `oma-video` video production; and `oma-voice` local TTS/STT.

## 2. Mechanism comparison

| Question | Claude Code skill descriptions | AA `prompt-router` |
|---|---|---|
| Matching method | Local skill files expose natural-language descriptions; 20 descriptions total 9,904 B and only 5 enumerate literal triggers. The permitted files contain no skill-loader implementation, so the exact matching/scoring algorithm is not observable here. | `matchMode()` lowercases the prompt, checks 58 substring keywords and tests 12 regexes across 4 non-chat modes. It chooses highest priority, then most matches, then the fixed tie order. |
| Amount loaded | Bodies total 262,174 B (range 4,527–30,471 B), plus 1,017 auxiliary files. The local materials do not prove whether descriptions are permanently resident or bodies are lazy-loaded. | It rereads the 3,415-B JSON rules file; on a match it emits one mode line and only that mode's injection(s), capped at 40 lines. Current text injections are 117 B (`delegation_contract`) and 153 B (`worktree_paths`): explore 117 B, implement 270 B, deploy 153 B, review 0 B, excluding the mode line. No current mode injects the file-valued `charter`. |
| Cost of a false activation | Potentially a full selected skill body: 4,527–30,471 B in this inventory, before any auxiliary material it may direct the agent to read. Exact actual load cost is unproven without the loader. | Current false-match payload is 0–270 B of known text plus the mode line, and never more than 40 output lines. The rule evaluation itself is 58 substring checks plus 12 fresh `RegExp` tests per prompt. |
| Can activation be observed? | Not from the permitted local files: no skill-dispatch trace, event output, or loader code is present. | Partly yes: a selected non-chat mode writes `[prompt-router] mode=<name> (matched: <up to 3 keywords | pattern>)` to stdout. It does not name the exact regex, does not persist a log, and is silent for chat/off/rules-load failure paths. |

## 3. Constraints if used for incident routing

### Skills

There is no locally evidenced numeric maximum for how many skills can be added. Nor do the permitted sources establish the key capacity fact: whether all descriptions stay in context or only become available lazily. The present 20 descriptions are 9,904 B, but that is an inventory measurement, **not** evidence of resident-context cost. Consequently, adding nine case-specific skills has no defensible local capacity guarantee and lacks a local activation audit trail. It would also make a wrong semantic match materially more expensive than the current router's injected text.

### `prompt-router`

The code has no configured regex count limit. It loops all patterns and constructs/tests each regex on every prompt; its present measured load is 12 regexes + 58 keyword checks. Therefore nine case regexes are technically within the observed mechanism, but a maximum safe regex count or latency threshold cannot be claimed without a benchmark. Keep patterns bounded and anchored where possible; do not use nested ambiguous quantifiers. Since only one mode wins, an incident extension needs mutually exclusive case modes (or distinct priorities) and one compact, case-specific injection per winning mode. If case modes can overlap at the same priority and match count, they are outside `TIE_BREAK_ORDER`; do not rely on that tie behavior. For auditability, add a unique matched rule/case ID to the emitted line—current output identifies only the mode and up to three keywords, otherwise `pattern`.

## 4. Decision for G6, G7, N14, N15, N16, N17, N18, N23, N26

Use **`prompt-router`**, after a separately authorized change to its rules/injections. It is the fit for conditional incident guidance because it can select one compact payload, has a concrete current upper bound of 40 output lines, and exposes a mode decision on stdout. Start with the nine supplied case IDs as nine mutually exclusive rules/modes, each with a concise incident payload; retain `chat` as the no-match fallback. Define the literal trigger phrases only from each incident's actual write-up, which is outside this task's permitted inputs.

Do not make these nine cases nine Claude Code skills unless a skill-loader inspection first proves description residency/lazy-loading and supplies activation telemetry. In the available evidence, skill selection is semantic and unobservable, while router selection is deterministic over explicit rules and partly observable. The router still needs the small observability addition above before it can serve as a reliable incident-routing audit log.

## Citations

```citations
C:/Users/허동호/.claude/skills/bookforge/SKILL.md
C:/Users/허동호/.claude/skills/deep-interview/SKILL.md
C:/Users/허동호/.claude/skills/gn-voice/SKILL.md
C:/Users/허동호/.claude/skills/image-prompt/SKILL.md
C:/Users/허동호/.claude/skills/insane-search/SKILL.md
C:/Users/허동호/.claude/skills/oma-deepsec/SKILL.md
C:/Users/허동호/.claude/skills/oma-design/SKILL.md
C:/Users/허동호/.claude/skills/oma-docs/SKILL.md
C:/Users/허동호/.claude/skills/oma-hwp/SKILL.md
C:/Users/허동호/.claude/skills/oma-image/SKILL.md
C:/Users/허동호/.claude/skills/oma-market/SKILL.md
C:/Users/허동호/.claude/skills/oma-pdf/SKILL.md
C:/Users/허동호/.claude/skills/oma-recap/SKILL.md
C:/Users/허동호/.claude/skills/oma-refactor/SKILL.md
C:/Users/허동호/.claude/skills/oma-scholar/SKILL.md
C:/Users/허동호/.claude/skills/oma-search/SKILL.md
C:/Users/허동호/.claude/skills/oma-slide/SKILL.md
C:/Users/허동호/.claude/skills/oma-video/SKILL.md
C:/Users/허동호/.claude/skills/oma-voice/SKILL.md
C:/Users/허동호/.claude/skills/sprite-gen/SKILL.md
C:/Users/허동호/AppData/Local/Temp/aa-worktrees/t_20260822_003419_1/coder-cx-codex-gpt_5_6_terra/bridge/hooks/prompt-rules.json
C:/Users/허동호/AppData/Local/Temp/aa-worktrees/t_20260822_003419_1/coder-cx-codex-gpt_5_6_terra/bridge/hooks/prompt-router.mjs
C:/Users/허동호/AppData/Local/Temp/aa-worktrees/t_20260822_003419_1/coder-cx-codex-gpt_5_6_terra/bridge/skills/aa-fanout/SKILL.md
```
