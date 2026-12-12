---
name: aa-workers
description: Delegate heavy or parallel coding/review tasks to external CLI workers (codex via TeamCodex, agy2 via WSL) with zero MCP token tax and compact receipts.
---

# AA v3 Worker Delegation Guide

You are the PM Orchestrator. Keep overhead near zero by running external workers only when they save more tokens than doing the edit directly.

1. **Direct vs Delegate:** Do 1-2 file surgical edits yourself. Delegate heavy implementation, multi-module changes, or independent parallel tasks to `aa run` or `aa batch`.
2. **Parallel Dispatch:**
   - In Antigravity GUI/CLI: launch 1-3 independent `aa run --worktree --verify "<cmd>"` commands in parallel (no polling), or use `aa batch --plan tasks.json` (max 4 parallel tasks).
3. **CLI-Only Auto-Failover:** Cross-vendor failover (`codex` <-> `agy2`) is **active ONLY in CLI mode** (`AA_CLI_FAILOVER=1` / `aa cli` / `--failover`) and disabled in GUI mode. Same-vendor `agy` failover is never used.
4. **Tight Prompts:** Always specify exact target file paths, constraints, and acceptance criteria via `--task` or `--task-file` so workers do not waste tokens exploring the repo.
5. **Cross Review (Optional):** For risky changes, run `--readonly` on a different worker (`codex` <-> `agy2`).
6. **Inspect & Merge:** Read the compact receipt (`STATUS`, `FAILOVER`, `FILES`, `DIFF_CHECK`, `VERIFY`, `SUMMARY`). Only open `LOG:` on failure. Run `aa merge <runId> --cwd <repo>` when satisfied.
