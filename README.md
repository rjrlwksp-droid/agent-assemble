# Agent Assemble (AA) v2.0

**Runtime-agnostic, multi-slot multi-agent orchestration over MCP — with PM quota metadata, parallel micro-chunking, dual-account WSL2 isolation, cross-slot review receipts, and optional PreToolUse git guard hooks.**

Point an orchestrator (`pm`) at `aa-mcp.mjs` and define your worker slots in `aa.config.jsonc` using supported vendor/account/transport combinations (`codex`, `antigravity`, or `claude`; `account_id` applies to `codex` and `antigravity`, `codex_home`/`account_pool` to `codex`, and `transport: "wsl"` to `antigravity`). AA runs coding tasks in isolated git worktrees, exposes PM-quota-aware slot priority metadata, writes deterministic and reviewer receipts under `<git-common-dir>/aa-reviews`, and includes optional client-side `PreToolUse` git guard hooks.

---

## Requirements

- **Windows 10/11** with **PowerShell 5.1+** (optional **WSL2** distro such as `Ubuntu-24.04` for dual-account Antigravity isolation)
- **Node.js >= 20** (`engines.node` in `package.json`) and **Git**
- **Vendor CLIs** (install only those referenced by your active slots): `codex` / `chatgpt`, `agy` (Windows and/or WSL2), `claude`
- **`node-pty`** (optional): run `npm install` for ConPTY support in `adapters/agy.mjs` (falls back to pipe spawn when absent)

---

## Installation & Configuration

```powershell
git clone https://github.com/rjrlwksp-droid/agent-assemble.git
cd agent-assemble
npm install

# Interactive 5-step setup (or pass -Defaults)
.\install.ps1
```

`.\install.ps1` checks prerequisites, configures a starter `pm` -> `coder` / `qa` hierarchy, writes BOM-free UTF-8 `aa.config.jsonc`, registers the `aa` stdio MCP server (`node <AA_ROOT>/aa-mcp.mjs` in `~/.claude.json`, `~/.codex/config.toml`, or prints the manual Antigravity snippet), and smoke-tests `initialize` + `tools/list`. Note: `.\install.ps1` registers only the MCP server; it does not register `PreToolUse` hooks.

To use the 6-worker multi-slot layout (`pm` + `worker-1`..`worker-6`), copy [`config/aa.config.example.jsonc`](config/aa.config.example.jsonc) after backing up any existing `aa.config.jsonc`, adjust `wsl_distro`, `wsl_agy_bin`, `codex_home`, or `account_pool` for your machine (or set `"enabled": false` on slots such as `worker-5`/`worker-6` if WSL2 is absent), and register `node <AA_ROOT>/aa-mcp.mjs` as the `aa` stdio MCP server in your MCP client config if you skipped `.\install.ps1`:

```powershell
$ErrorActionPreference = 'Stop'
if (Test-Path aa.config.jsonc) {
  $bak = "aa.config.jsonc.bak-$(Get-Date -Format yyyyMMdd-HHmmss)-$([guid]::NewGuid().ToString('N'))"
  [System.IO.File]::Copy((Resolve-Path aa.config.jsonc).Path, (Join-Path (Get-Location).Path $bak), $false)
}
Copy-Item config\aa.config.example.jsonc aa.config.jsonc -ErrorAction Stop
```

---

## Core Architecture

- **Generic Slots & Failover (`aa-impl.mjs`)**: `pm` (`role: "orchestrator"`, `dispatchable: false`) delegates to enabled worker slot IDs listed in `delegates_to` (such as `coder`/`qa` from `.\install.ps1` or `worker-1`..`worker-6` in `config/aa.config.example.jsonc`), each configured with an ordered failover `chain` (callers can pass per-invocation `difficulty`: `"low"` | `"medium"` | `"high"` on `aa_delegate` / `aa_dispatch` / `aa_delegate_many` to reorder and effort-bound eligible chain tiers). Unused template slots set `"enabled": false` and `"model": null`. Tiers with an `account_id` acquire a non-blocking per-account lock (`tryLockAccountId`); if another running task holds that `account_id`, the tier immediately records `ACCOUNT_LOCKED` and advances to the next failover candidate rather than queuing.
- **PM Quota Metadata & Review Routing (`shares_pm_quota`)**: When both PM and worker specify `account_id`, `shares_pm_quota` is determined solely by `account_id` equality (`true` -> `"pm_shared_lowest"`, `false` -> `"primary"`, overriding `vendor` and `transport`); `vendor` + `transport` comparison applies only when either side omits `account_id`. `aa_agents` sorts non-PM-shared (`primary`) slots ahead of PM-shared slots (explicit `aa_delegate` / `aa_dispatch` calls still run the caller-requested `agent` ID directly). In auto-selected `aa_review` (`selectReviewRoute`), candidates are narrowed by non-self and cross-family diversity first, then ranked so PM-family-shared slots sort after non-PM-family slots at all risk levels, while general `pm_shared_quota` sorts ahead of backend diversity on `LOW`/`MEDIUM` risk and after backend diversity on `HIGH` risk (see `aa-impl.mjs`).
- **Windows + WSL2 Dual-Account Isolation (`adapters/agy.mjs`)**: Combines `"transport": "local"` Windows Antigravity slots with `"transport": "wsl"` Antigravity slots (`wsl_distro`, `wsl_agy_bin`) wrapped in `timeout --kill-after=10s` bounds so two separate Antigravity accounts can run on one workstation.
- **Parallel Task Dispatch**:
  - `aa_dispatch` + `aa_status` / `aa_collect` (<= `120000` ms per poll) / `aa_kill`: detached background execution for 1–4 distinct worker slots (or `steerable: true` Codex sessions controlled via `aa_steer`, `aa_interrupt`, `aa_threads`).
  - `aa_delegate` / `aa_delegate_many`: synchronous single or 1–4 slot execution; `aa_hierarchy`, `aa_agents`, `aa_quota`, and `aa_operating_plan` inspect routes and live quota state.
  - Dispatch preflight checks batch shape, distinct agent IDs, and per-task worker arguments; keeping modified file paths disjoint across parallel tasks is a PM / `aa-fanout` (`bridge/fanout.schema.json`) responsibility.
- **Review Pipeline & Optional `PreToolUse` Guard Hooks**:
  - `aa_review` runs against a temporary clone and checks post-run tree integrity via `snapshotReviewTree` (Codex prompt-adapter reviews pass `-s read-only` to `codex exec` while native `codex review --base` omits `-s`; Antigravity and Claude CLI adapters run with permission-skip flags, and post-run tree tampering fails the review with `READ_ONLY_VIOLATION` on modified/untracked files or a snapshot read error if tracked files are deleted rather than relying on an OS write sandbox). It runs `runDeterministicDiffCheck` (`bridge/hooks/lib/deterministic-diff-check.mjs`, unless `AA_DET_PRECHECK_OFF=1`) for conflict markers, `.json`/`.js`/`.mjs`/`.cjs` syntax, and test-tampering signals, supports single-pass `mode: "fast"` and two-stage `mode: "deep"` (`selectDeepAgents` + `dedupeReviewFindings`), and writes schema-3 receipts under `<git-common-dir>/aa-reviews/<diff_sha256>.json`. See `aa-impl.mjs` for exact `diversity_ok`, fallback downgrade, and `deep` pool selection semantics.
  - Host clients configured with `node <AA_ROOT>/bridge/hooks/merge-gate.mjs` (Claude/Codex `Bash`/`PowerShell`) or `node <AA_ROOT>/bridge/hooks/agy-merge-review-gate.mjs` (Antigravity `run_command`) invoke `inspectGitCommand` (`bridge/hooks/lib/review-merge-check.mjs`) on intercepted `git` tool commands. Direct terminal `git` commands are outside hook scope, wrappers fail open on unexpected internal exceptions, `git merge` inspection checks only the first non-option target token, and `MERGE_GATE_OFF=1`, `PROTECTED_PATHS_OFF=1`, `AA_REVIEW_GATE_OFF=1`, `# DISCARD-OK`, and `# REVIEW-BYPASS-OK` control explicit bypasses. See `bridge/hooks/lib/review-merge-check.mjs` and `bridge/policy/risk.mjs` for exact dirty-worktree, zero-ahead, protected-path, risk-tier, receipt, approval-ledger, and author/account diversity rules.
- **`quota-widget` Dashboard (`quota-widget/server.mjs`)**: Loopback-only (`127.0.0.1`) HTTP server (`node quota-widget/server.mjs --port 3470`) providing quota/activity endpoints, Codex slot management (`slot-manager.mjs`), credit reset flows (`reset-credits.mjs`), and Windows desktop companions (`floating.ps1`, `tray.ps1`, `start-hidden.vbs`).

---

## Testing

```bash
# Run quota-widget unit tests (Node.js + Windows floating bar UI)
node --test quota-widget/activity.test.mjs quota-widget/reset-credits.test.mjs quota-widget/slot-endpoints.test.mjs quota-widget/slot-manager.test.mjs quota-widget/slot-ui.test.mjs quota-widget/view.test.mjs qa/quota-widget.test.mjs
powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -File quota-widget/floating.test.ps1

# Run core AA, adapter, and merge-gate test suites
node --test qa/operating-model.test.mjs qa/dispatch-policy.test.mjs qa/review-merge-hardening.test.mjs qa/autocommit.test.mjs qa/agy-wsl-timeout.test.mjs adapters/heartbeat.test.mjs
```

---

## Documentation & License

See [`DESIGN.md`](DESIGN.md) and [`docs/WORKFLOW.md`](docs/WORKFLOW.md) for detailed design specifications. Licensed under [MIT](LICENSE).
