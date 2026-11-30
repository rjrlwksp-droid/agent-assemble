#!/usr/bin/env node
// Antigravity PreToolUse hook for run_command:
// Enforces uncommitted worktree guard, 0-commit merge guard, protected paths,
// and author-independent aa_review receipt gate.
// SAFETY: every unexpected error is fail-open (allow, exit 0).

import { readFileSync } from 'node:fs';
import { inspectGitCommand } from './lib/review-merge-check.mjs';

function respond(payload) {
  process.stdout.write(JSON.stringify(payload));
  process.exit(0);
}

function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    return respond({ decision: 'allow' });
  }
  if (!raw.trim()) return respond({ decision: 'allow' });

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return respond({ decision: 'allow' });
  }

  const toolName = input?.toolCall?.name || '';
  if (toolName !== 'run_command') return respond({ decision: 'allow' });

  const cmd = input?.toolCall?.args?.CommandLine || input?.toolCall?.args?.commandLine || '';
  const cwd = input?.cwd || '.';
  const denyReason = inspectGitCommand(cmd, cwd);
  if (denyReason) {
    return respond({
      decision: 'deny',
      reason: denyReason,
    });
  }
  return respond({ decision: 'allow' });
}

try {
  main();
} catch {
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
  process.exit(0);
}
