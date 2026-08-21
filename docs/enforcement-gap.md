# PreToolUse & Git Hooks Enforcement Gap & Solution

## Findings & Closed Bypasses
- **PreToolUse Gap**: `permissionDecision: "deny"` is ignored in Claude Code sessions.
- **Git Hook Solution**: Shifted primary enforcement to Git `pre-commit` hook (`bridge/githooks/pre-commit`) backed by shared logic (`bridge/githooks/lib-protected.sh`).
- **Closed Bypass Vectors**:
  - `git merge --squash --ff`: Now blocked because staged changes touching protected paths are checked during `git commit`.
  - Direct commits, `git cherry-pick`, `git rebase`, `git am`, `git apply`: Now blocked at `git commit` stage when protected paths are staged in the index.
- **Worktree Exemption**:
  - Linked worktrees (`git rev-parse --git-dir` != `git rev-parse --git-common-dir`) are exempted from `pre-commit` checks.
  - This guarantees AA Coders can work freely in isolated worktrees without stranding code artifacts, while boundary gates enforce protection when changes enter the main repository.

## Remaining Open Bypasses (Intentional Operator Bypasses)
The following vectors remain unblocked by Git hooks:
1. `git commit --no-verify` / `git merge --no-verify`
2. `git config --unset core.hooksPath`

> [!NOTE]
> These two options are **NOT bugs or security flaws**, but **intentional operator bypass mechanisms** designed into Git itself. They are classified as functional equivalents of setting `PROTECTED_PATHS_OFF=1`.

## Verification Commands
```bash
node bridge/tools/install-githooks.mjs

# 1. Syntax Check
sh -n bridge/githooks/pre-commit

# 2. Positive test (Main repo protected path commit fails)
git checkout -b zzp-fail-p && touch bridge/hooks/test_tmp && git add .
git commit -m "test protected commit" || true # FAIL (exit 1)
git reset --hard HEAD && git checkout - && git branch -D zzp-fail-p

# 3. Negative test (Unprotected path commit succeeds)
git checkout -b zzp-pass-d && touch docs/test_tmp.md && git add .
git commit -m "test docs commit" # SUCCESS (exit 0)
git reset --hard HEAD~1 && git checkout - && git branch -D zzp-pass-d

# 4. Squash merge bypass closed test
git checkout -b zzp-squash-p
touch bridge/hooks/test_squash && git add .
PROTECTED_PATHS_OFF=1 git commit -m "branch protected commit"
git checkout - && git merge --squash --ff zzp-squash-p
git commit -m "squash commit" || true # FAIL (exit 1)
git reset --hard HEAD && git branch -D zzp-squash-p

# 5. Bypass switch test (PROTECTED_PATHS_OFF=1 succeeds)
git checkout -b zzp-bypass-p && touch bridge/hooks/test_bypass && git add .
PROTECTED_PATHS_OFF=1 git commit -m "bypass test" # SUCCESS (exit 0)
git reset --hard HEAD~1 && git checkout - && git branch -D zzp-bypass-p

# 6. Worktree exemption test (Linked worktree commit succeeds)
git worktree add ../zzp-test-wt -b zzp-wt-p
(cd ../zzp-test-wt && touch bridge/hooks/test_wt && git add . && git commit -m "wt commit") # SUCCESS (exit 0)
git worktree remove --force ../zzp-test-wt && git branch -D zzp-wt-p
```
