#!/usr/bin/env node
// DIRECT-EDIT-OK: PM-owned guardrail at the irreversible side-effect site.
//
// merge-gate.mjs — Claude/Codex PreToolUse guardrail
// Delegates validation to shared lib/review-merge-check.mjs (uncommitted worktree,
// 0-commit merge, protected paths, and author-independent aa_review receipt gate).
// Inspection errors deny git merge and worktree remove; unrelated failures allow.

import { parseJson, readStdinSync } from './lib/stdin.mjs';
import { inspectGitCommand } from './lib/review-merge-check.mjs';

if (process.env.MERGE_GATE_OFF === '1') process.exit(0);

const pass = () => process.exit(0);
const deny = (reason) => {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }));
  process.exit(0);
};

function main() {
  let input;
  try {
    input = parseJson(readStdinSync(0));
  } catch {
    return pass();
  }
  const tool = input.tool_name || '';
  if (tool !== 'Bash' && tool !== 'PowerShell') return pass();

  const cmd = (input.tool_input && input.tool_input.command) || '';
  let denyReason;
  try {
    denyReason = inspectGitCommand(cmd, input.cwd || '.');
  } catch {
    if (/\bgit\b.*\b(?:merge|worktree\s+remove)\b/is.test(cmd)) {
      return deny('[merge-gate] fail-closed on internal error while inspecting git command.');
    }
    return pass();
  }
  if (denyReason) return deny(denyReason);
  return pass();
}

try {
  main();
} catch {
  process.exit(0);
}
