import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readJsonFile, writeJsonFileAtomic } from './state-store.mjs';

const JOURNAL_VERSION = 1;
const MAX_RECENT_ITEMS = 15;
const SCALAR_PATCH_KEYS = ['goal', 'note', 'last_pm_host'];
const LIST_PATCH_KEYS = ['confirmed_requirements', 'decisions', 'next_queue'];
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const GIT_OVERRIDE_VARS = [
  'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
];

function cleanGitEnv() {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of GIT_OVERRIDE_VARS) delete env[key];
  return env;
}

function sleepMs(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function tryReclaimStaleLock(lockDir, ownerPath, staleMissingOwnerMs) {
  try {
    const dirStat = statSync(lockDir, { bigint: true });
    let rawOwner;
    try {
      rawOwner = readFileSync(ownerPath, 'utf8');
    } catch (readError) {
      if (readError?.code === 'ENOENT') {
        const ageMs = Date.now() - Number(dirStat.mtimeMs);
        if (ageMs > staleMissingOwnerMs) {
          try { rmdirSync(lockDir); } catch { /* another writer populated owner.json or removed dir */ }
        }
      }
      return;
    }
    const owner = JSON.parse(rawOwner);
    if (!Number.isInteger(owner?.pid) || isProcessAlive(owner.pid)) return;
    if (statSync(lockDir, { bigint: true }).ino !== dirStat.ino) return;
    if (readFileSync(ownerPath, 'utf8') !== rawOwner) return;
    try { unlinkSync(ownerPath); } catch { /* already gone */ }
    try { rmdirSync(lockDir); } catch { /* replaced by a live writer */ }
  } catch { /* lock cleared or corrupted during transition */ }
}

function acquireHandoffLock(handoffPath, timeoutMs = 5000, staleMissingOwnerMs = 5000) {
  const lockDir = `${handoffPath}.lock`;
  const ownerPath = join(lockDir, 'owner.json');
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  mkdirSync(dirname(handoffPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      mkdirSync(lockDir);
      try {
        writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, token }), 'utf8');
      } catch (error) {
        try { unlinkSync(ownerPath); } catch { /* ignore */ }
        try { rmdirSync(lockDir); } catch { /* ignore */ }
        throw error;
      }
      return { lockDir, ownerPath, token };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring handoff lock: ${lockDir}`);
      }
      tryReclaimStaleLock(lockDir, ownerPath, staleMissingOwnerMs);
      sleepMs(20);
    }
  }
}

function withHandoffLock(handoffPath, fn, timeoutMs = 5000) {
  const lease = acquireHandoffLock(handoffPath, timeoutMs);
  try {
    return fn();
  } finally {
    try {
      const current = JSON.parse(readFileSync(lease.ownerPath, 'utf8'));
      if (current?.token === lease.token) {
        try { unlinkSync(lease.ownerPath); } catch { /* ignore */ }
        try { rmdirSync(lease.lockDir); } catch { /* ignore */ }
      }
    } catch { /* owner file missing or replaced */ }
  }
}

function runGitCommand(cwd, args) {
  try {
    return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
      encoding: 'utf8',
      env: cleanGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    }).trim();
  } catch {
    return null;
  }
}

function createDefaultJournal(cwd) {
  return {
    version: JOURNAL_VERSION,
    updated_at: null,
    repo: cwd,
    goal: null,
    confirmed_requirements: [],
    decisions: [],
    next_queue: [],
    note: null,
    last_pm_host: null,
    recent_tasks: [],
    recent_reviews: [],
    open_worktrees: [],
  };
}

function normalizeStringArray(value) {
  return Array.isArray(value) ? [...value] : [];
}

function normalizeJournal(raw, cwd) {
  const base = createDefaultJournal(cwd);
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: Number.isInteger(raw.version) ? raw.version : JOURNAL_VERSION,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : null,
    repo: typeof raw.repo === 'string' && raw.repo ? raw.repo : cwd,
    goal: typeof raw.goal === 'string' ? raw.goal : null,
    confirmed_requirements: normalizeStringArray(raw.confirmed_requirements),
    decisions: normalizeStringArray(raw.decisions),
    next_queue: normalizeStringArray(raw.next_queue),
    note: typeof raw.note === 'string' ? raw.note : null,
    last_pm_host: typeof raw.last_pm_host === 'string' ? raw.last_pm_host : null,
    recent_tasks: normalizeStringArray(raw.recent_tasks),
    recent_reviews: normalizeStringArray(raw.recent_reviews),
    open_worktrees: normalizeStringArray(raw.open_worktrees),
  };
}

export function resolveHandoffPath(cwd = process.cwd()) {
  const targetCwd = resolve(cwd || process.cwd());
  if (!existsSync(targetCwd) || !statSync(targetCwd).isDirectory()) {
    throw new Error(`Target directory does not exist: ${targetCwd}`);
  }
  const commonDir = runGitCommand(targetCwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (commonDir && existsSync(commonDir) && statSync(commonDir).isDirectory()) {
    return join(commonDir, 'aa-handoff.json');
  }
  throw new Error(`Not inside a git repository: ${targetCwd}`);
}

export function readHandoffJournal(cwd = process.cwd()) {
  const targetCwd = resolve(cwd || process.cwd());
  let handoffPath;
  try {
    handoffPath = resolveHandoffPath(targetCwd);
  } catch {
    return createDefaultJournal(targetCwd);
  }
  const raw = readJsonFile(handoffPath, () => createDefaultJournal(targetCwd));
  return normalizeJournal(raw, targetCwd);
}

export function saveHandoffJournal(cwd = process.cwd(), patch = {}, { lockTimeoutMs = 5000 } = {}) {
  const targetCwd = resolve(cwd || process.cwd());
  const handoffPath = resolveHandoffPath(targetCwd);
  return withHandoffLock(handoffPath, () => {
    const raw = readJsonFile(handoffPath, () => createDefaultJournal(targetCwd));
    const journal = normalizeJournal(raw, targetCwd);

    if (patch && typeof patch === 'object') {
      for (const key of SCALAR_PATCH_KEYS) {
        if (patch[key] !== undefined) {
          journal[key] = patch[key] === null ? null : String(patch[key]);
        }
      }
      for (const key of LIST_PATCH_KEYS) {
        if (patch[key] !== undefined) {
          journal[key] = Array.isArray(patch[key]) ? [...patch[key]] : [];
        }
      }
    }

    journal.updated_at = new Date().toISOString();
    writeJsonFileAtomic(handoffPath, journal);
    return { ok: true, handoff_path: handoffPath, journal };
  });
}

function upsertBounded(list, keyField, keyValue, entry, limit = MAX_RECENT_ITEMS) {
  const filtered = list.filter((item) => !(item && typeof item === 'object' && item[keyField] === keyValue));
  return [entry, ...filtered].slice(0, limit);
}

function extractWorktreePath(taskSummary) {
  if (typeof taskSummary.worktree_path === 'string' && taskSummary.worktree_path) {
    return taskSummary.worktree_path;
  }
  if (typeof taskSummary.worktree === 'string' && taskSummary.worktree) {
    return taskSummary.worktree;
  }
  if (taskSummary.worktree && typeof taskSummary.worktree.path === 'string' && taskSummary.worktree.path) {
    return taskSummary.worktree.path;
  }
  if (typeof taskSummary.open_worktree === 'string' && taskSummary.open_worktree) {
    return taskSummary.open_worktree;
  }
  if (taskSummary.open_worktree && typeof taskSummary.open_worktree.path === 'string' && taskSummary.open_worktree.path) {
    return taskSummary.open_worktree.path;
  }
  return null;
}

function updateOpenWorktrees(openWorktrees, taskSummary, taskId, now) {
  const worktree = extractWorktreePath(taskSummary);
  const isMerged =
    taskSummary.merged === true ||
    taskSummary.worktree_status === 'merged' ||
    taskSummary.worktree_status === 'cleaned' ||
    taskSummary.merge_status === 'merged' ||
    taskSummary.status === 'merged';

  if (isMerged) {
    return openWorktrees.filter((item) => {
      if (!item || typeof item !== 'object') return false;
      if (worktree && item.worktree === worktree) return false;
      if (taskId && item.task_id === taskId) return false;
      return true;
    });
  }

  const isUnmerged =
    Boolean(worktree) &&
    (taskSummary.unmerged === true ||
      taskSummary.merged === false ||
      taskSummary.worktree_status === 'unmerged' ||
      taskSummary.merge_status === 'unmerged' ||
      taskSummary.status === 'unmerged' ||
      taskSummary.merged === undefined);

  if (!isUnmerged) {
    return openWorktrees;
  }

  const wtEntry = {
    task_id: taskId ?? null,
    worktree,
    branch: taskSummary.branch ?? null,
    status: taskSummary.worktree_status ?? taskSummary.status ?? 'unmerged',
    updated_at: now,
  };
  const filtered = openWorktrees.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (item.worktree === worktree) return false;
    if (taskId && item.task_id === taskId) return false;
    return true;
  });
  return [wtEntry, ...filtered].slice(0, MAX_RECENT_ITEMS);
}

export function recordTaskHandoff(cwd = process.cwd(), taskSummary) {
  try {
    if (!taskSummary || typeof taskSummary !== 'object') {
      return { ok: false, error: 'INVALID_TASK_SUMMARY' };
    }
    const taskId = taskSummary.task_id ?? taskSummary.id;
    if (!taskId) {
      return { ok: false, error: 'MISSING_TASK_ID' };
    }

    const targetCwd = resolve(cwd || process.cwd());
    const handoffPath = resolveHandoffPath(targetCwd);
    return withHandoffLock(handoffPath, () => {
      const journal = normalizeJournal(readJsonFile(handoffPath, () => createDefaultJournal(targetCwd)), targetCwd);
      const now = new Date().toISOString();

      const entry = {
        ...taskSummary,
        task_id: taskId,
        recorded_at: taskSummary.recorded_at || now,
      };

      journal.recent_tasks = upsertBounded(journal.recent_tasks, 'task_id', taskId, entry);
      journal.open_worktrees = updateOpenWorktrees(journal.open_worktrees, taskSummary, taskId, now);
      journal.updated_at = now;

      writeJsonFileAtomic(handoffPath, journal);
      return { ok: true, handoff_path: handoffPath, journal };
    });
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

export function recordReviewHandoff(cwd = process.cwd(), reviewSummary) {
  try {
    if (!reviewSummary || typeof reviewSummary !== 'object') {
      return { ok: false, error: 'INVALID_REVIEW_SUMMARY' };
    }
    const diffSha = reviewSummary.diff_sha256;
    if (!diffSha) {
      return { ok: false, error: 'MISSING_DIFF_SHA256' };
    }

    const targetCwd = resolve(cwd || process.cwd());
    const handoffPath = resolveHandoffPath(targetCwd);
    return withHandoffLock(handoffPath, () => {
      const journal = normalizeJournal(readJsonFile(handoffPath, () => createDefaultJournal(targetCwd)), targetCwd);
      const now = new Date().toISOString();

      const entry = {
        ...reviewSummary,
        diff_sha256: diffSha,
        recorded_at: reviewSummary.recorded_at || now,
      };

      journal.recent_reviews = upsertBounded(journal.recent_reviews, 'diff_sha256', diffSha, entry);
      journal.updated_at = now;

      writeJsonFileAtomic(handoffPath, journal);
      return { ok: true, handoff_path: handoffPath, journal };
    });
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

function readGitState(cwd) {
  const head = runGitCommand(cwd, ['rev-parse', 'HEAD']);
  const branch = runGitCommand(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  let dirtyFiles = null;
  let statusError = null;
  try {
    const statusRaw = execFileSync('git', ['--no-optional-locks', '-C', cwd, 'status', '--porcelain'], {
      encoding: 'utf8',
      env: cleanGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    dirtyFiles = statusRaw.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  } catch (error) {
    statusError = error?.message || 'git status failed';
  }
  return {
    head: head || null,
    branch: branch || null,
    dirty_files: dirtyFiles,
    status_ok: statusError === null,
    ...(statusError ? { status_error: statusError } : {}),
  };
}

function summarizeAgentsRoster(agentsRoster) {
  if (!agentsRoster || typeof agentsRoster !== 'object') {
    return { count: 0, agents: [] };
  }

  let entries = [];
  if (Array.isArray(agentsRoster)) {
    entries = agentsRoster.map((item, idx) => ({ name: item?.name || item?.id || `agent-${idx}`, ...item }));
  } else if (Array.isArray(agentsRoster.agents)) {
    entries = agentsRoster.agents.map((item, idx) => ({ name: item?.name || item?.id || `agent-${idx}`, ...item }));
  } else if (agentsRoster.agents && typeof agentsRoster.agents === 'object') {
    entries = Object.entries(agentsRoster.agents).map(([name, val]) => ({ name, ...(val && typeof val === 'object' ? val : {}) }));
  } else {
    entries = Object.entries(agentsRoster)
      .filter(([, val]) => val && typeof val === 'object')
      .map(([name, val]) => ({ name, ...val }));
  }

  const active = entries
    .filter((entry) => entry.enabled !== false && entry.active !== false && entry.status !== 'disabled')
    .map((entry) => ({
      name: entry.name || entry.id || 'unknown',
      role: entry.role ?? null,
      cli: entry.cli ?? entry.adapter ?? entry.vendor ?? null,
      model: entry.model ?? null,
      status: entry.status ?? 'active',
    }));

  return {
    count: active.length,
    agents: active,
  };
}

function formatResumePrompt({ handoff_path, journal, git, agents_summary }) {
  const dirtyLabel = git.status_ok ? git.dirty_files : `unknown (${git.status_error})`;
  const lines = [
    '[AA PM 인수인계 / Resume Handoff]',
    `저장소: ${journal.repo}`,
    `저널: ${handoff_path}`,
    `Git: branch=${git.branch ?? 'unknown'}, head=${git.head ? git.head.slice(0, 12) : 'none'}, dirty_files=${dirtyLabel}`,
  ];

  if (journal.last_pm_host) {
    lines.push(`직전 PM 호스트: ${journal.last_pm_host}`);
  }
  if (journal.updated_at) {
    lines.push(`최종 갱신: ${journal.updated_at}`);
  }

  lines.push('');
  lines.push(`목표(Goal): ${journal.goal || '(미지정)'}`);

  if (journal.confirmed_requirements.length > 0) {
    lines.push('');
    lines.push('확정 요구사항:');
    for (const req of journal.confirmed_requirements) {
      lines.push(`- ${typeof req === 'string' ? req : JSON.stringify(req)}`);
    }
  }

  if (journal.decisions.length > 0) {
    lines.push('');
    lines.push('주요 결정:');
    for (const dec of journal.decisions) {
      lines.push(`- ${typeof dec === 'string' ? dec : JSON.stringify(dec)}`);
    }
  }

  if (journal.next_queue.length > 0) {
    lines.push('');
    lines.push('다음 작업 큐:');
    journal.next_queue.forEach((item, idx) => {
      lines.push(`${idx + 1}. ${typeof item === 'string' ? item : JSON.stringify(item)}`);
    });
  }

  if (journal.recent_tasks.length > 0) {
    lines.push('');
    lines.push(`최근 태스크 (${journal.recent_tasks.length}건 중 최대 5건):`);
    for (const task of journal.recent_tasks.slice(0, 5)) {
      const status = task.status ?? task.verdict ?? 'unknown';
      const title = task.summary ?? task.title ?? '';
      lines.push(`- ${task.task_id} [${status}]${title ? `: ${title}` : ''}`);
    }
  }

  if (journal.recent_reviews.length > 0) {
    lines.push('');
    lines.push(`최근 리뷰 (${journal.recent_reviews.length}건 중 최대 5건):`);
    for (const rev of journal.recent_reviews.slice(0, 5)) {
      const verdict = rev.verdict ?? rev.status ?? 'unknown';
      const shortSha = String(rev.diff_sha256).slice(0, 12);
      lines.push(`- ${shortSha} [${verdict}]${rev.summary ? `: ${rev.summary}` : ''}`);
    }
  }

  if (journal.open_worktrees.length > 0) {
    lines.push('');
    lines.push(`미병합 워크트리 (${journal.open_worktrees.length}건):`);
    for (const wt of journal.open_worktrees.slice(0, 5)) {
      lines.push(`- ${wt.worktree}${wt.task_id ? ` (task=${wt.task_id})` : ''}${wt.branch ? ` [${wt.branch}]` : ''}`);
    }
  }

  if (agents_summary.count > 0) {
    lines.push('');
    lines.push(`활성 에이전트 (${agents_summary.count}):`);
    for (const agent of agents_summary.agents.slice(0, 10)) {
      const meta = [agent.role, agent.cli, agent.model].filter(Boolean).join('/');
      lines.push(`- ${agent.name}${meta ? ` (${meta})` : ''}`);
    }
  }

  if (journal.note) {
    lines.push('');
    lines.push(`메모: ${journal.note}`);
  }

  lines.push('');
  lines.push('위 인수인계 컨텍스트를 기준으로 현재 저장소 상태부터 작업을 이어서 진행하세요.');
  return lines.join('\n');
}

export function buildResumeBundle(cwd = process.cwd(), { agentsRoster = null } = {}) {
  const targetCwd = resolve(cwd || process.cwd());
  const handoff_path = resolveHandoffPath(targetCwd);
  const journal = readHandoffJournal(targetCwd);
  const git = readGitState(targetCwd);
  const agents_summary = summarizeAgentsRoster(agentsRoster);
  const resume_prompt = formatResumePrompt({ handoff_path, journal, git, agents_summary });

  return {
    ok: true,
    handoff_path,
    journal,
    git,
    agents_summary,
    resume_prompt,
  };
}
