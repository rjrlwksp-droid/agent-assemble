---
name: aa-workers
description: Delegate heavy or parallel coding/review tasks to external CLI workers (codex via TeamCodex, agy2 via WSL) with zero MCP token tax and compact receipts.
---

# AA v3 Worker Delegation Guide

You are the PM Orchestrator. Keep overhead near zero by running external workers only when they save more tokens than doing the edit directly.

1. **Direct vs Delegate:** Do 1-2 file surgical edits yourself. Delegate heavy implementation, multi-module changes, or independent parallel tasks to `aa run`.
2. **Parallel Dispatch (Zero Polling):** Launch 1-3 independent `aa run --worktree --verify "<cmd>"` commands in parallel via `run_command`. Do not poll; wait for completion notifications.
3. **Tight Prompts:** Always specify exact target file paths, constraints, and acceptance criteria via `--task` or `--task-file` so workers do not waste tokens exploring the repo.
4. **Cross Review (Optional):** For risky changes, run `--readonly` on a different worker (`codex` <-> `agy2`).
5. **Inspect & Merge:** Read the compact receipt (`STATUS`, `FILES`, `DIFF_CHECK`, `VERIFY`, `SUMMARY`). Only open `LOG:` on failure. Run `aa merge <runId> --cwd <repo>` when satisfied.
