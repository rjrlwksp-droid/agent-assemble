#!/bin/sh
# lib-protected.sh: Common logic for Git hooks checking protected paths

check_protected_paths() {
  HOOK_NAME="${1:-pre-commit}"
  ACTION_NAME="${2:-Commit}"
  BYPASS_CMD="${3:-git commit}"

  if [ "$PROTECTED_PATHS_OFF" = "1" ]; then
    exit 0
  fi

  GIT_DIR="$(git rev-parse --git-dir 2>/dev/null)"
  GIT_COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null)"

  if [ -n "$GIT_DIR" ] && [ -n "$GIT_COMMON_DIR" ] && [ "$GIT_DIR" != "$GIT_COMMON_DIR" ]; then
    echo "[$HOOK_NAME] Skipped: linked worktree detected" >&2
    exit 0
  fi

  node -e '
  const { readFileSync } = require("fs");
  const { execSync } = require("child_process");
  const { join } = require("path");

  const hookName = process.argv[1] || "pre-commit";
  const actionName = process.argv[2] || "Commit";
  const bypassCmd = process.argv[3] || "git commit";

  try {
    const gitRoot = execSync("git rev-parse --show-toplevel", { encoding: "utf8" }).trim();
    const manifestPath = join(gitRoot, "bridge/manifests/protected-paths.json");

    let protectedPatterns = [];
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      protectedPatterns = manifest.protected || [];
    } catch (e) {
      process.exit(0);
    }

    if (!protectedPatterns.length) {
      process.exit(0);
    }

    const stagedStr = execSync("git diff --cached --name-only", { encoding: "utf8" }).trim();
    if (!stagedStr) process.exit(0);

    const stagedFiles = stagedStr.split(/\r?\n/).map(s => s.trim()).filter(Boolean);

    function globToRegex(globPattern) {
      let pat = globPattern.replace(/\\/g, "/");
      let regexStr = "^";
      let i = 0;
      while (i < pat.length) {
        if (pat.slice(i, i + 3) === "/**") {
          regexStr += "(?:/.*)?";
          i += 3;
        } else if (pat.slice(i, i + 2) === "**") {
          regexStr += ".*";
          i += 2;
        } else if (pat[i] === "*") {
          regexStr += "[^/]*";
          i++;
        } else if (pat[i] === "?") {
          regexStr += "[^/]";
          i++;
        } else if (/[.+^${}()|[\]\\]/.test(pat[i])) {
          regexStr += "\\" + pat[i];
          i++;
        } else {
          regexStr += pat[i];
          i++;
        }
      }
      regexStr += "$";
      return new RegExp(regexStr);
    }

    const matched = [];
    for (const file of stagedFiles) {
      const fileNorm = file.replace(/\\/g, "/");
      for (const pat of protectedPatterns) {
        const patNorm = pat.replace(/\\/g, "/");
        const rx = globToRegex(patNorm);
        if (rx.test(fileNorm)) {
          matched.push({ file: fileNorm, pattern: patNorm });
          break;
        }
      }
    }

    if (matched.length > 0) {
      console.error(`[${hookName}] ERROR: ${actionName} blocked. Staged changes touch protected paths:`);
      for (const m of matched) {
        console.error(`  - ${m.file} (matches pattern: ${m.pattern})`);
      }
      console.error(`Bypass available: run with PROTECTED_PATHS_OFF=1 ${bypassCmd}`);
      process.exit(1);
    }
  } catch (err) {
    process.exit(0);
  }
  ' "$HOOK_NAME" "$ACTION_NAME" "$BYPASS_CMD"
}
