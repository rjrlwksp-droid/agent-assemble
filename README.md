# Agent Assemble (AA) v0.4

**Configurable, hierarchical multi-agent orchestration over MCP.**

You decide the org chart. Point a *front* agent at AA; it delegates coding tasks down a
hierarchy **you** define in one config file. Any vendor can sit at any position —
Claude as PM, Codex + Antigravity as coders, Antigravity as QA reviewer.

## Requirements

- **Windows** with **PowerShell 5.1+**
- **Node.js ≥ 20** (required by `aa-mcp.mjs`)
- **Git** (worktree isolation)
- **Vendor CLIs** — only the ones you actually use need to be installed (none is mandatory at repo level)
  - `codex` / `chatgpt` (OpenAI CLI — being renamed; both names are recognized) — dispatched directly via `codex exec` + stdin
  - `agy` (Antigravity CLI) — dispatched directly via `adapters/agy.mjs`
  - `claude` (Claude Code CLI) — dispatched directly via `claude -p --dangerously-skip-permissions` + stdin
- **node-pty** (optional) — required for full ConPTY support in the Antigravity adapter.
  Install with `npm install` in the repo root. Without it, `agy` falls back to pipe-spawn
  (degraded output capture).

## Quickstart

```powershell
git clone https://github.com/rjrlwksp-droid/agent-assemble.git
cd agent-assemble

# Interactive: choose front CLI, coder chain, QA model
.\install.ps1

# Or accept all defaults silently
.\install.ps1 -Defaults
```

The installer does the following in order:
1. **Pre-flight** — verifies Node ≥ 20, git, `aa-mcp.mjs` presence, and detects vendor CLIs.
2. **Selection** — prompts for front (PM) CLI, coder chain (ordered failover tiers), and QA model/vendor.
3. **Config generation** — writes `aa.config.jsonc` (BOM-free UTF-8; existing file backed up).
4. **MCP registration** — registers `node aa-mcp.mjs` in the front CLI's config:
   - `claude` → `~/.claude.json` (`mcpServers.aa`) via `claude mcp add` or JSON merge
   - `codex` → `~/.codex/config.toml` (`[mcp_servers.aa]`)
   - `antigravity` → manual: installer prints the required JSON snippet (see §Troubleshooting)
5. **Smoke test** — sends `initialize` + `tools/list` JSON-RPC to the server and verifies all 5 tools respond.

## Choose your models & roles

This is the core selling point. Config v2 lets you assign any vendor/model to any role:

```jsonc
{
  "version": 2,
  "entry": "pm",
  "timeouts": { "idle_ms": 240000, "hard_ms": 1800000 },
  "agents": {
    "pm": {
      "role": "orchestrator",
      "chain": [{ "vendor": "claude" }],
      "delegates_to": ["coder", "qa"]
    },
    "coder": {
      "role": "worker",
      "chain": [
        { "vendor": "codex",       "model": "gpt-5.6-terra", "effort": "high" },
        { "vendor": "antigravity", "model": "Claude Sonnet 4.6 (Thinking)" },
        { "vendor": "antigravity", "model": "Gemini 3.5 Flash (High)" }
      ]
    },
    "qa": {
      "role": "worker",
      "review_only": true,
      "chain": [{ "vendor": "antigravity", "model": "Gemini 3.1 Pro (High)" }]
    }
  }
}
```

**`chain`** is an ordered list of fallback tiers. When a tier returns
`QUOTA_EXHAUSTED`, `TIMEOUT`, `DEAD`, or `SILENT_BAIL`, AA automatically tries
the next tier. On `OK`, it stops. On unrecoverable errors (`FAILED`, `TRANSIENT`)
it also stops without falling over.

**`review_only: true`** marks an agent as a QA-only node. `aa_delegate` to such an agent
emits a warning; `aa_review` auto-selects it when no `agent` argument is given.

**v1 backward compat:** configs using inline `vendor/model/effort` fields (without a `chain`
array) are automatically normalized to `chain:[{...}]` on load — no migration needed.

### Multiple Codex accounts

Give every Codex login a stable `account_id` and a distinct absolute
`codex_home`. AA passes that directory as `CODEX_HOME` to Codex while keeping
credentials private. `aa_agents`, `aa_hierarchy`, task results, and `aa_quota`
expose `account_id` but omit `codex_home`.

```jsonc
"coder-cx-1": { "role": "worker", "chain": [{ "vendor": "codex", "account_id": "codex-1", "codex_home": "C:\\Users\\you\\.codex-1", "model": "gpt-5.6-terra" }] },
"coder-cx-2": { "role": "worker", "chain": [{ "vendor": "codex", "account_id": "codex-2", "codex_home": "C:\\Users\\you\\.codex-2", "model": "gpt-5.6-terra" }] },
"coder-cx-3": { "role": "worker", "chain": [{ "vendor": "codex", "account_id": "codex-3", "codex_home": "C:\\Users\\you\\.codex-3", "model": "gpt-5.6-terra" }] }
```

### TeamCodex Account Pool

AA supports delegating Codex tasks to a TeamCodex proxy pool. Configure the root `teamcodex` section:

```jsonc
"teamcodex": {
  "enabled": true,
  "module_path": "C:/Users/you/teamcodex-aa/src/codex.js",
  "base_url": "http://127.0.0.1:3457"
}
```

In the tier definition, set `account_pool: "teamcodex"` and `account_id: "teamcodex-pool"`:

```jsonc
"coder-pool": {
  "role": "worker",
  "chain": [
    {
      "vendor": "codex",
      "account_pool": "teamcodex",
      "account_id": "teamcodex-pool",
      "codex_home": "C:\\Users\\you\\.codex-pool",
      "model": "gpt-5.6-terra"
    }
  ]
}
```

*Upstream helper import source:* `buildCodexProxyArgs(port, userArgs)` is imported from `teamcodex.module_path` (or via `adapters/teamcodex-helper.mjs`) to generate inline CLI flags (`-c model_provider="teamcodex_proxy"`, `-c chatgpt_base_url="http://127.0.0.1:<port>"`) and loopback environment variables (`CHATGPT_BASE_URL`, `OPENAI_BASE_URL`) without writing to global Codex configuration files.

Known `COOLDOWN` or `DEAD` tiers are skipped before launch. Quota, transient
capacity, timeout, auth, and silent-bail failures continue to the next tier.

## MCP tools

| Tool | Purpose |
|------|---------|
| `aa_hierarchy` | Returns the full agent graph (nodes, edges, chain tiers, `review_only` flags). |
| `aa_agents` | Flat list of agents with vendor, model, role, chain, and `review_only`. |
| `aa_delegate` | Dispatch a coding task to an agent. Tries chain tiers in order, fails over on quota/timeout/auth/silent-bail. Returns status, vendor used, file diff, and `merge_cmd`/`discard_cmd`. Supports `tier`, `vendor`, `model`, `effort` per-dispatch overrides. |
| `aa_review` | Dispatches a read-only, SHA-bound review. Supports automatic QA routing (`selectReviewRoute`) preferring cross-family and cross-backend AVAILABLE candidates. `mode:'fast'` (default) keeps one-reviewer compatibility; `mode:'deep'` runs at least two parallel discovery lenses and a separate verifier. Supports `tier` override. Receipts are atomic schema 3 JSON under `.git/aa-reviews/`. |
| `aa_quota` | Quota and availability state per agent (AVAILABLE / COOLDOWN / DEAD). Optional `agent` filter. |

## Per-dispatch overrides

The configured chain is just the default — every call can override it:

```js
// Use the frontier model for this one hard task only
aa_delegate({ agent:'coder', task:'...', cwd:'...', model:'gpt-5.6-sol', effort:'high' })

// Skip earlier tiers and go straight to Gemini Flash (tier 2)
aa_delegate({ agent:'coder', task:'...', cwd:'...', tier:2 })

// Run review using explicit agent and tier
aa_review({ cwd:'...', agent:'coder', tier:1, mode:'fast' })

// Deep mode requires distinct configured IDs: two discovery reviewers plus a verifier
aa_review({ cwd:'...', mode:'deep', lenses:['correctness','security'], agents:['qa-a','qa-b','qa-verifier'], min_severity:'LOW' })
```

Overrides apply to the start tier only; the rest of the failover chain is preserved.
`vendor:'chatgpt'` is automatically normalized as an alias of `'codex'`.

## Recommended workflow (merge gate)

For normal implementation, high-effort work, or anything expected to exceed four minutes, use the detached async path:

1. PM calls `aa_dispatch({ agent: "coder", task: "...", cwd: "..." })`; it returns task IDs immediately.
2. Poll with `aa_collect({ task_ids: ["..."], timeout_ms: 30000 })` (or 60000) until `running` is empty. `aa_status` exposes the child PID, lifecycle phase, active provider route, and heartbeat while it runs.
3. For each completed `SUCCESS`, call `aa_review({ cwd: "...", worktree: "<returned worktree>" })`, then use `merge_cmd`/`recover_cmd` only after a `PASS` review receipt. On `WARNING`/`FAIL`, address findings and repeat or use `discard_cmd`.

Use `aa_delegate` only for short diagnostics or work expected to finish within a few minutes, because it keeps the MCP request open.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `agy` MCP registration shows "manual steps required" | The installer prints the exact JSON snippet. Add it to your agy MCP config file and restart agy. |
| `agy` adapter logs "node-pty unavailable, falling back to pipe spawn" | Run `npm install` in the repo root to install `node-pty`. Without it, ConPTY is disabled and output capture may degrade. |
| Agent times out before producing output | The provider idle timeout is 240 s by default; set `AA_IDLE_MS` or `timeouts.idle_ms` if appropriate. The provider hard wall timeout is `AA_MAX_WALL_MS` / `timeouts.hard_ms` (default 1800 s). These are separate from the MCP response timeout: use detached `aa_dispatch` and `aa_collect` polls of at most 120 s for long work. |
| Config file parse error mentioning BOM | Save `aa.config.jsonc` as **UTF-8 without BOM**. Notepad's default "UTF-8" in Windows 10+ adds a BOM. Use VS Code or PowerShell's `[System.IO.File]::WriteAllText`. |

## Status

v0.4 — see [`DESIGN.md`](DESIGN.md).

## License

MIT
