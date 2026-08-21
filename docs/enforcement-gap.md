# PreToolUse Enforcement Gap & Workaround

## Findings & Solution
- **PreToolUse Gap**: `permissionDecision: "deny"` is ignored in Claude Code sessions.
- **Stop Hook**: `decision: "block"` IS enforced (e.g. `done-gate`).
- **Solution**: Shift enforcement to Git `pre-merge-commit` hook (`bridge/githooks/pre-merge-commit`).
- **Bypass**: `PROTECTED_PATHS_OFF=1 git merge <branch>`

## Verification Commands
```bash
node bridge/tools/install-githooks.mjs

# 1. Negative test (Protected edit -> merge fails)
git checkout -b test/fail-p && touch bridge/hooks/test_tmp && git add . && git commit -m "tmp"
git checkout - && git merge test/fail-p # FAIL (exit 1)
git merge --abort 2>/dev/null || true

# 2. Bypass test (PROTECTED_PATHS_OFF=1 -> merge succeeds)
PROTECTED_PATHS_OFF=1 git merge test/fail-p # SUCCESS
git reset --hard HEAD~1

# 3. Positive test (Unprotected edit -> merge succeeds)
git checkout -b test/pass-d && touch docs/test_tmp.md && git add . && git commit -m "tmp docs"
git checkout - && git merge test/pass-d # SUCCESS
git reset --hard HEAD~1

# 4. Cleanup
git branch -D test/fail-p test/pass-d
```
