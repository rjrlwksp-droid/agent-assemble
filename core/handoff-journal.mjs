import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const JOURNAL_VERSION = 1;
const MAX_RECENT_ITEMS = 15;
const SCALAR_PATCH_KEYS = ['goal', 'note', 'last_pm_host'];
const LIST_PATCH_KEYS = ['confirmed_requirements', 'decisions', 'next_queue'];

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('GIT_')) delete env[key];
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  return env;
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

function isValidTaskId(value) {
  return (typeof value === 'string' && value.trim().length > 0) || (typeof value === 'number' && Number.isFinite(value));
}

function isValidDiffSha(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidPatchShape(event) {
  for (const key of SCALAR_PATCH_KEYS) {
    if (event[key] !== undefined && event[key] !== null && typeof event[key] !== 'string') {
      return false;
    }
  }
  for (const key of LIST_PATCH_KEYS) {
    if (event[key] !== undefined && (!Array.isArray(event[key]) || !event[key].every((item) => typeof item === 'string'))) {
      return false;
    }
  }
  return true;
}

function safeDisplay(value) {
  if (value === null) return 'null';
  if (value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) return `[array(${value.length})]`;
  try {
    return JSON.stringify(value) ?? `[${typeof value}]`;
  } catch {
    return `[${typeof value}]`;
  }
}

function buildPatchPayload(patch) {
  const payload = {};
  if (patch && typeof patch === 'object') {
    for (const key of SCALAR_PATCH_KEYS) {
      if (patch[key] !== undefined) {
        payload[key] = patch[key] === null ? null : String(patch[key]);
      }
    }
    for (const key of LIST_PATCH_KEYS) {
      if (patch[key] !== undefined) {
        payload[key] = Array.isArray(patch[key])
          ? Array.from(patch[key], (item) => (typeof item === 'string' ? item : safeDisplay(item)))
          : [];
      }
    }
  }
  return payload;
}

function appendJournalEvent(handoffPath, event) {
  mkdirSync(dirname(handoffPath), { recursive: true });
  const eventId = event.event_id || randomUUID();
  const payloadBuf = Buffer.from(`null\n${JSON.stringify({ ...event, event_id: eventId })}\n`, 'utf8');
  const fd = openSync(handoffPath, 'a');
  try {
    const written = writeSync(fd, payloadBuf, 0, payloadBuf.length, null);
    if (written !== payloadBuf.length) {
      throw new Error(`Incomplete handoff journal append (${written}/${payloadBuf.length} bytes)`);
    }
  } finally {
    closeSync(fd);
  }
  return eventId;
}

function readJournalEvents(handoffPath, { strict = false } = {}) {
  let rawBuf;
  try {
    rawBuf = readFileSync(handoffPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { events: [], corruptLines: [] };
    throw error;
  }
  const events = [];
  const corruptLines = [];
  let lastValidLine = 0;
  let lastCorruptLine = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const lineBuffers = [];
  let start = 0;
  for (let i = 0; i < rawBuf.length; i += 1) {
    if (rawBuf[i] === 0x0a) {
      lineBuffers.push(rawBuf.subarray(start, i));
      start = i + 1;
    }
  }
  const hasUnterminatedTail =
    start < rawBuf.length && rawBuf.subarray(start).some((b) => b !== 0x0d && b !== 0x20 && b !== 0x09);

  for (let i = 0; i < lineBuffers.length; i += 1) {
    let lineBuf = lineBuffers[i];
    if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
      lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
    }
    let decoded;
    try {
      decoded = decoder.decode(lineBuf).trim();
    } catch (error) {
      lastCorruptLine = i + 1;
      corruptLines.push({ line: lastCorruptLine, message: `Invalid UTF-8 in handoff journal at line ${lastCorruptLine}: ${error?.message || error}` });
      continue;
    }
    if (!decoded) continue;
    let parsed;
    try {
      parsed = JSON.parse(decoded);
    } catch (error) {
      lastCorruptLine = i + 1;
      corruptLines.push({ line: lastCorruptLine, message: `Invalid handoff journal JSONL at line ${lastCorruptLine}: ${error?.message || error}` });
      continue;
    }
    if (parsed === null) continue;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      lastCorruptLine = i + 1;
      corruptLines.push({ line: lastCorruptLine, message: `Invalid handoff journal event at line ${lastCorruptLine}: expected JSON object` });
      continue;
    }
    if (parsed.type !== 'patch' && parsed.type !== 'task' && parsed.type !== 'review') {
      lastCorruptLine = i + 1;
      const typeLabel = typeof parsed.type === 'string'
        ? parsed.type
        : (Array.isArray(parsed.type) ? `[array(${parsed.type.length})]` : `[${typeof parsed.type}]`);
      corruptLines.push({ line: lastCorruptLine, message: `Unsupported handoff journal event type at line ${lastCorruptLine}: ${typeLabel}` });
      continue;
    }
    if (parsed.type === 'task') {
      const summary = parsed.task === undefined ? parsed : (parsed.task && typeof parsed.task === 'object' && !Array.isArray(parsed.task) ? parsed.task : null);
      if (!summary || !isValidTaskId(summary.task_id ?? summary.id)) {
        lastCorruptLine = i + 1;
        corruptLines.push({ line: lastCorruptLine, message: `Invalid handoff task event at line ${lastCorruptLine}: missing task_id` });
        continue;
      }
    } else if (parsed.type === 'review') {
      const summary = parsed.review === undefined ? parsed : (parsed.review && typeof parsed.review === 'object' && !Array.isArray(parsed.review) ? parsed.review : null);
      if (!summary || !isValidDiffSha(summary.diff_sha256)) {
        lastCorruptLine = i + 1;
        corruptLines.push({ line: lastCorruptLine, message: `Invalid handoff review event at line ${lastCorruptLine}: missing diff_sha256` });
        continue;
      }
    } else if (!isValidPatchShape(parsed)) {
      lastCorruptLine = i + 1;
      corruptLines.push({ line: lastCorruptLine, message: `Invalid handoff patch event at line ${lastCorruptLine}` });
      continue;
    }
    lastValidLine = i + 1;
    events.push(parsed);
  }
  if (hasUnterminatedTail) {
    lastCorruptLine = lineBuffers.length + 1;
    corruptLines.push({
      line: lastCorruptLine,
      message: `Unterminated handoff journal JSONL record at line ${lastCorruptLine}`,
    });
  }
  if (
    strict &&
    (hasUnterminatedTail || (corruptLines.length > 0 && (events.length === 0 || lastCorruptLine > lastValidLine)))
  ) {
    throw new Error(corruptLines[corruptLines.length - 1].message);
  }
  return { events, corruptLines };
}

function foldEventsToJournal(events, cwd) {
  const journal = createDefaultJournal(cwd);
  for (const event of events) {
    const ts = typeof event.ts === 'string' && event.ts ? event.ts : null;
    if (event.type === 'patch') {
      for (const key of SCALAR_PATCH_KEYS) {
        if (event[key] !== undefined) {
          journal[key] = event[key] === null ? null : String(event[key]);
        }
      }
      for (const key of LIST_PATCH_KEYS) {
        if (event[key] !== undefined) {
          journal[key] = normalizeStringArray(event[key]);
        }
      }
      if (ts) journal.updated_at = ts;
      continue;
    }
    if (event.type === 'task') {
      const summary = event.task && typeof event.task === 'object' ? event.task : event;
      const taskId = summary.task_id ?? summary.id;
      if (!isValidTaskId(taskId)) continue;
      const now = ts || summary.recorded_at || new Date().toISOString();
      const entry = {
        ...summary,
        task_id: taskId,
        recorded_at: summary.recorded_at || now,
      };
      journal.recent_tasks = upsertBounded(journal.recent_tasks, 'task_id', taskId, entry);
      journal.open_worktrees = updateOpenWorktrees(journal.open_worktrees, summary, taskId, now);
      if (ts) journal.updated_at = ts;
      continue;
    }
    if (event.type === 'review') {
      const summary = event.review && typeof event.review === 'object' ? event.review : event;
      const diffSha = summary.diff_sha256;
      if (!isValidDiffSha(diffSha)) continue;
      const now = ts || summary.recorded_at || new Date().toISOString();
      const entry = {
        ...summary,
        diff_sha256: diffSha,
        recorded_at: summary.recorded_at || now,
      };
      journal.recent_reviews = upsertBounded(journal.recent_reviews, 'diff_sha256', diffSha, entry);
      if (ts) journal.updated_at = ts;
    }
  }
  return journal;
}

export function resolveHandoffPath(cwd = process.cwd()) {
  const targetCwd = resolve(cwd || process.cwd());
  if (!existsSync(targetCwd) || !statSync(targetCwd).isDirectory()) {
    throw new Error(`Target directory does not exist: ${targetCwd}`);
  }
  const commonDir = runGitCommand(targetCwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (commonDir && existsSync(commonDir) && statSync(commonDir).isDirectory()) {
    return join(commonDir, 'aa-handoff.jsonl');
  }
  throw new Error(`Not inside a git repository: ${targetCwd}`);
}

function readHandoffJournalAtPath(handoffPath, targetCwd, { strict = false } = {}) {
  const { events, corruptLines } = readJournalEvents(handoffPath, { strict });
  const journal = foldEventsToJournal(events, targetCwd);
  if (corruptLines.length > 0) {
    journal.corrupt_lines = corruptLines;
  }
  return journal;
}

export function readHandoffJournal(cwd = process.cwd(), { strict = false } = {}) {
  const targetCwd = resolve(cwd || process.cwd());
  let handoffPath;
  if (strict) {
    handoffPath = resolveHandoffPath(targetCwd);
  } else {
    try {
      handoffPath = resolveHandoffPath(targetCwd);
    } catch {
      return createDefaultJournal(targetCwd);
    }
  }
  return readHandoffJournalAtPath(handoffPath, targetCwd, { strict });
}

function appendAndVerifyEvent(handoffPath, targetCwd, event) {
  const eventId = appendJournalEvent(handoffPath, event);
  const { events, corruptLines } = readJournalEvents(handoffPath, { strict: false });
  if (!events.some((item) => item.event_id === eventId)) {
    throw new Error(`Appended handoff event (${eventId}) was corrupted or lost during concurrent write`);
  }
  const journal = foldEventsToJournal(events, targetCwd);
  if (corruptLines.length > 0) {
    journal.corrupt_lines = corruptLines;
  }
  return journal;
}

export function saveHandoffJournal(cwd = process.cwd(), patch = {}) {
  const targetCwd = resolve(cwd || process.cwd());
  const handoffPath = resolveHandoffPath(targetCwd);
  const now = new Date().toISOString();
  const payload = buildPatchPayload(patch);
  const journal = appendAndVerifyEvent(handoffPath, targetCwd, {
    type: 'patch',
    ts: now,
    ...payload,
  });
  return { ok: true, handoff_path: handoffPath, journal };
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
      if (isValidTaskId(taskId) && item.task_id === taskId) return false;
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
    if (isValidTaskId(taskId) && item.task_id === taskId) return false;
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
    if (taskId === undefined || taskId === null || taskId === '') {
      return { ok: false, error: 'MISSING_TASK_ID' };
    }
    if (!isValidTaskId(taskId)) {
      return { ok: false, error: 'INVALID_TASK_ID' };
    }

    const targetCwd = resolve(cwd || process.cwd());
    const handoffPath = resolveHandoffPath(targetCwd);
    const now = new Date().toISOString();
    const journal = appendAndVerifyEvent(handoffPath, targetCwd, {
      type: 'task',
      ts: now,
      task: {
        ...taskSummary,
        task_id: taskId,
        recorded_at: taskSummary.recorded_at || now,
      },
    });
    return { ok: true, handoff_path: handoffPath, journal };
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
    if (diffSha === undefined || diffSha === null || diffSha === '') {
      return { ok: false, error: 'MISSING_DIFF_SHA256' };
    }
    if (!isValidDiffSha(diffSha)) {
      return { ok: false, error: 'INVALID_DIFF_SHA256' };
    }

    const targetCwd = resolve(cwd || process.cwd());
    const handoffPath = resolveHandoffPath(targetCwd);
    const now = new Date().toISOString();
    const journal = appendAndVerifyEvent(handoffPath, targetCwd, {
      type: 'review',
      ts: now,
      review: {
        ...reviewSummary,
        diff_sha256: diffSha,
        recorded_at: reviewSummary.recorded_at || now,
      },
    });
    return { ok: true, handoff_path: handoffPath, journal };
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
      lines.push(`- ${safeDisplay(req)}`);
    }
  }

  if (journal.decisions.length > 0) {
    lines.push('');
    lines.push('주요 결정:');
    for (const dec of journal.decisions) {
      lines.push(`- ${safeDisplay(dec)}`);
    }
  }

  if (journal.next_queue.length > 0) {
    lines.push('');
    lines.push('다음 작업 큐:');
    journal.next_queue.forEach((item, idx) => {
      lines.push(`${idx + 1}. ${safeDisplay(item)}`);
    });
  }

  if (journal.recent_tasks.length > 0) {
    lines.push('');
    lines.push(`최근 태스크 (${journal.recent_tasks.length}건 중 최대 5건):`);
    for (const task of journal.recent_tasks.slice(0, 5)) {
      const status = safeDisplay(task.status ?? task.verdict ?? 'unknown');
      const title = safeDisplay(task.summary ?? task.title ?? '');
      lines.push(`- ${safeDisplay(task.task_id)} [${status}]${title ? `: ${title}` : ''}`);
    }
  }

  if (journal.recent_reviews.length > 0) {
    lines.push('');
    lines.push(`최근 리뷰 (${journal.recent_reviews.length}건 중 최대 5건):`);
    for (const rev of journal.recent_reviews.slice(0, 5)) {
      const verdict = safeDisplay(rev.verdict ?? rev.status ?? 'unknown');
      const shortSha = safeDisplay(rev.diff_sha256).slice(0, 12);
      const revSummary = safeDisplay(rev.summary ?? '');
      lines.push(`- ${shortSha} [${verdict}]${revSummary ? `: ${revSummary}` : ''}`);
    }
  }

  if (journal.open_worktrees.length > 0) {
    lines.push('');
    lines.push(`미병합 워크트리 (${journal.open_worktrees.length}건):`);
    for (const wt of journal.open_worktrees.slice(0, 5)) {
      const wtPath = safeDisplay(wt.worktree);
      const taskPart = isValidTaskId(wt.task_id) ? ` (task=${wt.task_id})` : '';
      const branchPart = wt.branch ? ` [${safeDisplay(wt.branch)}]` : '';
      lines.push(`- ${wtPath}${taskPart}${branchPart}`);
    }
  }

  if (agents_summary.count > 0) {
    lines.push('');
    lines.push(`활성 에이전트 (${agents_summary.count}):`);
    for (const agent of agents_summary.agents.slice(0, 10)) {
      const meta = [agent.role, agent.cli, agent.model].filter(Boolean).map(safeDisplay).join('/');
      lines.push(`- ${safeDisplay(agent.name)}${meta ? ` (${meta})` : ''}`);
    }
  }

  if (journal.note) {
    lines.push('');
    lines.push(`메모: ${journal.note}`);
  }

  if (journal.corrupt_lines?.length > 0) {
    lines.push('');
    lines.push(`경고: 손상/미완료 저널 레코드 ${journal.corrupt_lines.length}건 건너뜀`);
  }

  lines.push('');
  lines.push('위 인수인계 컨텍스트를 기준으로 현재 저장소 상태부터 작업을 이어서 진행하세요.');
  return lines.join('\n');
}

export function buildResumeBundle(cwd = process.cwd(), { agentsRoster = null } = {}) {
  const targetCwd = resolve(cwd || process.cwd());
  const handoff_path = resolveHandoffPath(targetCwd);
  const journal = readHandoffJournalAtPath(handoff_path, targetCwd, { strict: true });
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
