# Agent Assemble (AA) v0.4 — Design

AA is a **configurable, hierarchical multi-agent orchestrator** exposed over MCP.
A *front* agent reads the hierarchy you define and delegates tasks down it.
Nothing about the shape is hardcoded — any vendor can sit at any position.

## Config schema (v2)

File: `aa.config.jsonc` (JSONC — `//` and `/* */` comments allowed; BOM-free UTF-8 required).

```
version:  2
entry:    <agent-id>          # must have role "orchestrator" or "both"
strict:   false               # reserved; surfaced via aa_hierarchy but NOT enforced by aa_delegate in v0.2
timeouts:
  idle_ms: 240000             # per-dispatch idle timeout (env AA_IDLE_MS overrides)
  hard_ms: 1800000            # per-dispatch wall-clock cap (env AA_MAX_WALL_MS overrides)
agents:   { <id>: {
  role:         orchestrator | worker | both
  chain:        [ { vendor, model?, effort?, cliModel? }, ... ]  # ordered failover tiers
  review_only?: true          # if set, aa_delegate warns; aa_review auto-selects this node
  delegates_to?: [<id>, ...]  # edges; informational — the front agent is trusted to follow them
} }
```

**v1 normalization:** agent nodes with inline `vendor/model/effort` (no `chain` array) are
automatically promoted to `chain:[{ vendor, model?, effort? }]` on load. v1 configs work
unchanged.

Validation rules: `entry` agent must exist and have role `orchestrator` or `both`;
`delegates_to` targets must be defined; the delegation graph must be acyclic.

## Dispatch

### Antigravity (`adapters/agy.mjs`)

Antigravity agents are dispatched directly, bypassing oma:

1. **Worktree creation** (`createWorktree`): `git worktree add -b aa/<session>/<tier> <tmpdir> HEAD`.
   For `aa_review` with `inPlace: true`, the review runs in the provided workspace (no new worktree).
2. **ConPTY launch** (`runPty`): spawns `agy --dangerously-skip-permissions --add-dir <wt> --model <model> --print-timeout 15m -p <prompt>` via `node-pty` (Windows ConPTY). Falls back to pipe-spawn (`runProc`) if `node-pty` is not installed.
3. **Prompt construction**: task text is inlined with `Work only inside this workspace: <wt>` and `When finished, include RESULT_OK::<sessionId> in your final response.`
4. **Classification** (`classifyAgy`) — **success-signal-first** to prevent false failover from agent task content that legitimately discusses auth/quota topics:
   - `TIMEOUT` — wall or idle timer fires unconditionally.
   - `OK` — `exit 0` **AND** (`RESULT_OK::<id>` in stdout **OR** non-empty git diff).
   - Error signals scanned only within a **bounded errorRegion** (last 40 lines, or from the last `RESULT_OK::` occurrence onward) to avoid matching agent-generated text.
   - `DEAD` — auth/login/403/forbidden in errorRegion.
   - `TRANSIENT` — 503/overloaded/capacity in errorRegion.
   - `QUOTA_EXHAUSTED` — rate-limit/quota markers in errorRegion.
   - `SILENT_BAIL` — `exit 0` but no `RESULT_OK` and no diff.
   - `FAILED` — non-zero exit, no other signal matched.

### Codex (`adapters/codex.mjs`)

Codex agents are dispatched **directly** via `codex exec` with stdin prompt delivery
(no oma, no temp file, no long-arg Windows issues):

```
<codex-exe> exec -C <worktree> -s workspace-write --color never --skip-git-repo-check -m <model> [-c model_reasoning_effort="<effort>"] -
```

- The prompt (`task + workspace hint + RESULT_OK sentinel`) is written to the child's **stdin**; the trailing `-` tells codex to read from stdin.
- Binary resolution: `AA_CODEX_DIR` env → `~/.codex/plugins/.plugin-appserver` → `~/.chatgpt/plugins/.plugin-appserver` → latest versioned dir under `%LOCALAPPDATA%\OpenAI\{Codex,ChatGPT}\bin\*` (newest mtime wins).
- Sandbox: `workspace-write` for delegate tasks, `read-only` for review (`aa_review`).
- Classification (`classifyCodexDirect`) uses the **same success-signal-first** pattern as `classifyAgy`:
  - `TIMEOUT` unconditional.
  - `OK` — `exit 0` AND (`RESULT_OK::` in stdout OR non-empty git diff).
  - Errors only in bounded errorRegion (last 40 lines / from last `RESULT_OK::`).
  - `QUOTA_EXHAUSTED`, `DEAD`, `TRANSIENT`, `SILENT_BAIL`, `FAILED`.
- If the binary is not found, returns `DEAD` immediately.

### Claude (`adapters/claude.mjs`)

Claude agents are dispatched **directly** via `claude -p --dangerously-skip-permissions` with stdin prompt:

```
claude -p --dangerously-skip-permissions [--model <model>]
```

- `cwd` is set to the worktree (or `target` for review). Prompt piped via stdin.
- If `claude` is not on PATH, returns `DEAD` with an explanatory message immediately.
- Classification (`classifyClaude`) is identical in structure to `classifyCodexDirect`.

`aa_review` has two policies. `fast` (the default) uses `selectReviewRoute` for model-independent
auto-routing across all available candidate chain tiers (non-entry, non-orchestrator/pm nodes):
COOLDOWN/DEAD candidates are excluded; candidates matching a different model family from the author
are prioritized, followed by different backend, and lower tier index. When only same-family candidates
exist, `fallback_same_family` is set and a `PASS` verdict is elevated to `WARNING`. When no author info is
available in manual calls, `unknown_author=true` is set. Effort is automatically set based on risk
(LOW->low, MEDIUM->medium, HIGH->high) unless overridden. `deep` requires at least three distinct configured
review IDs: two or more discovery lenses execute concurrently against independent disposable candidate clones,
then an agent that did not discover candidates verifies the deduplicated list. A short pool is an explicit
`INDETERMINATE`, never a silent fast fallback. Every pass snapshots both its clone and the immutable source;
any mutation is an isolation failure.

Findings use `{id,severity,category,file,line,title,failure_scenario,evidence,status,origins}`.
Controller parsing accepts a JSON fence or `REVIEW_FINDINGS_JSON:` marker. Malformed
structured output fails its pass closed. Dedupe keys normalized file, nearby/overlapping
line range, and normalized root cause; the highest severity and all origins/evidence stay.
Schema-3 receipts are atomically written under `.git/aa-reviews/<diff>.json` and bind the
fixed SHA range, policy, every pass identity/execution/raw hash, counts, normalized findings,
deterministic-check receipt hash, and receipt hash. `aa-recover` accepts schemas 1/2 for
compatibility but requires a fully valid schema-3 receipt when one is presented.

### Failover loop (`aa_delegate`)

For each chain tier in order:
1. Dispatch the tier.
2. If verdict is in `{QUOTA_EXHAUSTED, TIMEOUT, DEAD, SILENT_BAIL}` → try next tier.
3. Otherwise (OK, FAILED, TRANSIENT) → stop.
4. `updateAgentState` persists AVAILABLE / COOLDOWN / DEAD to `.aa-state.json`.

### Per-dispatch overrides (`buildOverriddenChain`)

`aa_delegate` and `aa_review` accept optional `tier`, `vendor`, `model`, and `effort`
parameters, delegated to `buildOverriddenChain`:

- **tier slice**: `effectiveChain = baseChain.slice(tier)`. Validated with `Number.isInteger` (rejects NaN and out-of-range values).
- **Same-vendor merge**: when `vendor` is omitted or matches the start tier's vendor, only `model`/`effort` are replaced (the tier's other fields are kept).
- **Cross-vendor replace**: when `vendor` differs, the start tier is replaced entirely — the original tier's model/effort are NOT inherited across vendors.
- **Return**: `{ effectiveChain, overrideApplied }` where `overrideApplied` is `null` (no override) or `{ tier, vendor, model, effort }`. Exposed in responses as `override_applied` and `effective_chain`.
- **Vendor alias**: `'chatgpt'` (case-insensitive) is normalized to `'codex'` by `normalizeVendor()`, applied both at config load and at override time.

### Detached dispatch lifecycle

`aa_dispatch` persists a task before spawning its detached child, so an MCP request can return immediately while the child continues running. The lifecycle phase is `QUEUED` before child entry, `RUNNING_AGENT` while the child initializes, `RUNNING_PROVIDER` immediately before each chain-tier invocation, `FINALIZING` while results and worktree metadata are assembled, and `COMPLETED` after the terminal result is persisted. Terminal task status remains the existing `SUCCESS`, `FAILED`, `TIMEOUT`, `KILLED`, or `INTERRUPTED` value; the phase is supplemental state and does not change API compatibility.

The child updates `heartbeat_ts` at least every 10 seconds while its task is still running, including when a provider emits no stdout. `updated_ts` changes with lifecycle state. `aa_status` and the `running` entries from `aa_collect` expose the phase, heartbeat timestamp and age, active vendor/model/effort, and creation timestamp. A stale heartbeat is evidence to investigate the detached child, while a live heartbeat only proves that the child process is still executing—not that the provider has made semantic progress. Heartbeat timers are unreferenced and are cleared when the child completes or fails; killing the child terminates its timer with the process.

`aa_collect.timeout_ms` is deliberately capped at 120000 ms, below the MCP response limit. Long-running tasks must be retrieved through repeated short polls rather than one request held open for a provider's whole hard timeout.

## MCP tool surface (`aa-mcp.mjs`)

- `aa_hierarchy()` → `{ entry, version, strict, agents:[{id,vendor,model,role,review_only,chain,delegates_to}], edges:[[from,to]] }`
- `aa_agents()` → flat agent list with `chain` and `review_only`
- `aa_delegate({ agent, task, cwd })` → `{ status, task_id, agent, vendor_used, model_used, effort_used, review_only_warning?, worktree, branch, files_changed, file_diff, merge_cmd, discard_cmd, chain_attempts, exit_code, exit_reason, duration_ms, note, raw_tail }`
- `aa_review({ cwd, worktree?, agent?, focus? })` → dispatches to `review_only` agent; agent writes `[CRITICAL]/[HIGH]/[MED]/[LOW]` findings + `PASS/WARNING/FAIL` verdict to `REVIEW.md` in the review workspace. Returns `{ status, task_id, review_agent, vendor_used, model_used, review_target, files_reviewed, exit_reason, duration_ms, note, raw_tail }`.
- `aa_quota({ agent? })` → per-agent state `{ agent, vendor, model, chain_length, state, consecutive_fails, cooldown_until, reset_eta, last_ok_ts }`

Protocol: newline-delimited JSON-RPC 2.0 over stdio. Zero npm dependencies in core
(`aa-mcp.mjs`); `node-pty` is a soft dep in `adapters/agy.mjs` (dynamic import, graceful
fallback).

## Files

- `aa-mcp.mjs` — MCP server (Node ≥ 20, JSON-RPC 2.0 stdio)
- `adapters/agy.mjs` — Antigravity direct-CLI adapter (ConPTY, classifyAgy, createWorktree, runProc)
- `adapters/codex.mjs` — Codex direct `exec` adapter (resolveCodexDir, classifyCodexDirect)
- `adapters/claude.mjs` — Claude direct `-p` adapter (classifyClaude)
- `install.ps1` — interactive installer (PowerShell 5.1+)
- `config/aa.config.example.jsonc` — copy to `aa.config.jsonc` and edit
- `.aa-state.json` — runtime agent state (quota events, cooldown, consecutive_fails)

## Provenance

Generalizes the single-purpose prototype `~/conductor/conductor-mcp.mjs`
(Claude=PM → Codex, hardcoded chain) into a user-defined agent graph.
`runProc`, `classifyAgy`, `createWorktree`, `computeDiff`, and the
success-signal-first classification design are ported directly from that verified
production code.
