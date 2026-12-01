function nonEmptyPaths(paths) {
  return Array.isArray(paths)
    ? paths.filter(path => typeof path === 'string').map(path => path.trim()).filter(Boolean)
    : [];
}

export function composeExecutionHints({ focus_paths, verify_cmd } = {}) {
  const paths = nonEmptyPaths(focus_paths);
  const command = typeof verify_cmd === 'string' ? verify_cmd.trim() : '';
  if (!paths.length && !command) return '';

  const lines = ['[EXECUTION HINTS — SOFT SCOPE & EARLY STOP]'];
  if (paths.length) {
    lines.push(`- focus_paths: ${paths.join(', ')}. Start here and skip broad repo exploration. This is a soft hint, not a hard lock: edit adjacent files only if required by interfaces or types, and add one line in the commit message explaining why.`);
  }
  if (command) {
    lines.push(`- Designated verification command (verify_cmd): ${command}`);
    lines.push('- Early-Stop (avoid termination lag): on the first exit 0, immediately stop further exploration, refactoring, and full-suite testing; run git add + git commit and exit. On failure, limit local fix-and-retry attempts to two.');
  }
  return lines.join('\n');
}

export function findDuplicateAccounts(tasks, resolveStartEntry, toolName = 'aa_dispatch') {
  const accounts = new Map();
  for (const task of tasks) {
    const entry = resolveStartEntry(task);
    const accountId = typeof entry?.account_id === 'string' ? entry.account_id.trim() : '';
    if (!accountId) continue;
    if (accounts.has(accountId)) {
      const prevAgent = accounts.get(accountId);
      throw new Error(`Duplicate account_id '${accountId}' across agents '${prevAgent}' and '${task.agent}' in ${toolName}`);
    }
    accounts.set(accountId, task.agent);
  }
}

export function findFocusPathOverlaps(tasks) {
  const byPath = new Map();
  for (const task of tasks) {
    const paths = new Set(nonEmptyPaths(task?.focus_paths).map(path => {
      const normalized = path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    }));
    for (const path of paths) {
      if (!path) continue;
      if (!byPath.has(path)) byPath.set(path, []);
      byPath.get(path).push(task.agent);
    }
  }
  return [...byPath].filter(([, agents]) => agents.length > 1).map(([path, agents]) => ({ path, agents }));
}
