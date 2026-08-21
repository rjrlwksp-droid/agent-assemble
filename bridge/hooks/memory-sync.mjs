#!/usr/bin/env node
// DIRECT-EDIT-OK: PM-owned harness infra — free (no-LLM) memory-bank sync.
//
// memory-sync.mjs — SessionStart 훅
//
// 왜 memory-bank 의 `sync` 를 안 쓰나:
//   `sync` 는 복사 + 임베딩 + 색인 + **AI 요약**을 한 덩어리로 한다. 요약은 Claude Code
//   CLI 를 스폰하는데 이 머신엔 CLI가 없어 매번 실패하고, 인덱스에
//   "Invalid API key · Please run /login" 를 남긴다(실측 10건).
//   더 나쁜 건 그 실패한 워커들이 `~/.claude/projects/C--Users-----memory-bank/` 에
//   자기 대화록을 투기한다는 것 — 2026-07-28 실측 **196개(2.9MB)**. 다음 sync가 그걸
//   다시 색인해 "요약해줘" 프롬프트로 검색이 오염되는 **누적 루프**가 된다.
//   `index` 에는 `--no-summaries` 가 있으므로 복사를 직접 하고 그 플래그로 색인한다.
//   → LLM 호출 0 → 루프 자체가 불가능. EXCLUDE 는 다른 도구가 같은 짓을 할 때의 방어.
//
// 비용: 0. 임베딩은 Xenova/multilingual-e5-small 로컬 ONNX 추론이고 API 호출이 없다.
//
// 구조: 부모는 자식을 detached spawn 하고 즉시 종료(세션 시작 비차단, 실측 115ms).
//       자식이 락을 잡고 실제 작업을 한다. 락이 살아 있으면 조용히 빠진다.
//       경로는 반드시 `fileURLToPath(import.meta.url)` — `new URL(...).pathname` 은
//       한글 홈 디렉터리를 퍼센트 인코딩된 채 돌려줘 spawn 이 **항상 조용히 실패**했다
//       (2026-07-28 외부 QA F-7, 실측 재현). fail-open 이라 아무 일도 안 하고 있었다.
//
// 2026-07-28 외부 QA 리뷰(Sonnet 4.6) 지적 4건 반영본. PM 독립 프로브 16/16.
// SAFETY: all failures are fail-open and must never block a Claude Code session.
// Disable with MEMORY_SYNC_OFF=1.

import { existsSync, mkdirSync, readdirSync, statSync, copyFileSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { stripBom } from './lib/stdin.mjs';

if (process.env.MEMORY_SYNC_OFF === '1') process.exit(0);

const HOME = homedir();
const SRC = join(HOME, '.claude', 'projects');
const ARCHIVE = join(HOME, '.config', 'superpowers', 'conversation-archive');
const MB_CLI = join(HOME, 'memory-bank', 'cli', 'memory-bank.js');
const LOCK_PARENT = join(HOME, '.claude', 'run-locks');
const LOCK = join(LOCK_PARENT, 'memory-sync.lock');
const PIDFILE = join(LOCK, 'pid');
const LOCK_TTL_MS = 25 * 60 * 1000;

if (process.env.MEMORY_SYNC_CHILD !== '1') {
  try {
    const c = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      env: { ...process.env, MEMORY_SYNC_CHILD: '1' },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    c.unref();
  } catch { /* fail-open */ }
  process.exit(0);
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!e && e.code === 'EPERM'; } };

function readLock() {
  try {
    const [pidText, acquiredText] = readFileSync(PIDFILE, 'utf8').trim().split(/\s+/);
    return { pid: Number.parseInt(pidText, 10), acquiredAt: Number.parseInt(acquiredText, 10) };
  } catch { return { pid: NaN, acquiredAt: NaN }; }
}

function acquire() {
  try { mkdirSync(LOCK_PARENT, { recursive: true }); } catch { /* ignore */ }
  try {
    mkdirSync(LOCK, { recursive: false });
  } catch {
    const { pid, acquiredAt } = readLock();
    const fresh = Number.isFinite(acquiredAt) && Date.now() - acquiredAt >= 0 && Date.now() - acquiredAt < LOCK_TTL_MS;
    if (fresh && Number.isFinite(pid) && alive(pid)) return false;
    // TTL also recovers locks held by a reused or inaccessible PID (EPERM).
    try { rmSync(LOCK, { recursive: true, force: true }); mkdirSync(LOCK, { recursive: false }); }
    catch { return false; }
  }
  try { writeFileSync(PIDFILE, `${process.pid}\n${Date.now()}\n`); } catch { /* ignore */ }
  return true;
}

if (!acquire()) process.exit(0);
process.on('exit', () => { try { rmSync(LOCK, { recursive: true, force: true }); } catch { /* ignore */ } });

try {
  if (!existsSync(SRC)) process.exit(0);
  mkdirSync(ARCHIVE, { recursive: true });
  const EXCLUDE = [/memory-bank/i];
  let copied = 0, skippedDirs = 0;

  for (const project of readdirSync(SRC)) {
    if (EXCLUDE.some(re => re.test(project))) { skippedDirs++; continue; }
    const projSrc = join(SRC, project);
    let st; try { st = statSync(projSrc); } catch { continue; }
    if (!st.isDirectory()) continue;
    const projDst = join(ARCHIVE, project);
    mkdirSync(projDst, { recursive: true });

    for (const f of readdirSync(projSrc)) {
      if (!f.endsWith('.jsonl')) continue;
      const a = join(projSrc, f), b = join(projDst, f);
      let sa; try { sa = statSync(a); } catch { continue; }
      let sb = null; try { sb = statSync(b); } catch { /* destination absent */ }
      // Fast mtime+size heuristic only; it does not guarantee content integrity.
      if (sb && sb.mtimeMs >= sa.mtimeMs && sb.size === sa.size) continue;
      try { copyFileSync(a, b); copied++; } catch { /* ignore */ }
    }
  }

  if (existsSync(MB_CLI)) {
    const result = spawnSync(process.execPath, [MB_CLI, 'index', '--cleanup', '--no-summaries'], {
      stdio: 'ignore', windowsHide: true, timeout: 20 * 60 * 1000,
    });
    if (process.env.MEMORY_SYNC_VERBOSE === '1') {
      process.stderr.write(`[memory-sync] index status=${result.status} signal=${result.signal}\n`);
    }
  }
  if (process.env.MEMORY_SYNC_VERBOSE === '1') process.stderr.write(`[memory-sync] copied=${copied} excludedDirs=${skippedDirs}\n`);
} catch { /* fail-open */ }

process.exit(0);
