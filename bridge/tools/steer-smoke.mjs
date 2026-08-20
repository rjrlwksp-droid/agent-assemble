/**
 * steer-smoke.mjs — Steer injection smoke test
 *
 * 가정(Assumptions):
 *  - adapters/codex-appserver.mjs 가 아래 인터페이스를 export 한다:
 *      startDaemon(opts)                            -> stopFn
 *      startThread({cwd, model, effort})            -> {threadId}
 *      startTurn(threadId, promptText, opts?)       -> {turnId}
 *      waitTurn(threadId, turnId, timeoutMs)        -> {status, completed, items, timedOut}
 *      steerTurn(threadId, turnId, messageText)     -> {ok, reason?}
 *      interruptTurn(threadId, turnId)              -> {ok}
 *      listThreads()                                -> [{threadId, ...}]
 *      closeThread(threadId)                        -> {ok}
 *  - Node.js 내장 모듈만 사용(외부 패키지 없음).
 *  - 실행 위치에 무관하게 동작 — 어댑터 경로는 이 파일 기준 상대 경로로 해석.
 *
 * CLI:
 *   node bridge/tools/steer-smoke.mjs [--timeout <ms>] [--model <name>]
 *
 * 종료 코드:
 *   0  마지막 줄 STEER_PROVEN  으로 시작
 *   1  마지막 줄 STEER_NOT_PROVEN 으로 시작
 */

import { fileURLToPath, pathToFileURL } from 'url';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { execSync } from 'child_process';

// ── CLI 인자 파싱 ──────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
let timeoutMs = 180_000;
let model = 'gpt-5.6-terra';

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--timeout' && args[i + 1]) {
    timeoutMs = parseInt(args[i + 1], 10);
    i++;
  } else if (args[i] === '--model' && args[i + 1]) {
    model = args[i + 1];
    i++;
  }
}

// ── 어댑터 경로 해석 ───────────────────────────────────────────────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const adapterPath = path.resolve(__dirname, '../../adapters/codex-appserver.mjs');

// ── 헬퍼 ──────────────────────────────────────────────────────────────────────
function step(msg) { console.log(`[steer-smoke] ${msg}`); }
function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

function fail(reason) {
  console.log(`STEER_NOT_PROVEN reason=${reason}`);
  process.exit(1);
}

// ── 메인 ──────────────────────────────────────────────────────────────────────
async function main() {
  // 어댑터 파일 존재 확인
  step('어댑터 로드 중...');
  if (!fs.existsSync(adapterPath)) {
    fail(`adapter file not found: ${adapterPath}`);
  }

  let adapter;
  try {
    adapter = await import(pathToFileURL(adapterPath).href);
  } catch (err) {
    fail(`adapter import failed: ${err.message}`);
  }

  // 필수 메서드 확인
  const required = [
    'startDaemon', 'startThread', 'startTurn',
    'waitTurn', 'steerTurn', 'interruptTurn',
    'listThreads', 'closeThread',
  ];
  for (const fn of required) {
    if (typeof adapter[fn] !== 'function') {
      fail(`adapter missing ${fn}`);
    }
  }
  step('어댑터 로드 완료 — 모든 메서드 확인됨');

  // ── 1. 임시 디렉터리 생성 + git init ────────────────────────────────────────
  step('임시 디렉터리 생성 및 git init...');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-smoke-'));

  try {
    execSync('git init', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.email "smoke@test.local"', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.name "Smoke Test"', { cwd: tmpDir, stdio: 'ignore' });
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fail(`git init failed: ${err.message}`);
  }
  step(`임시 디렉터리 준비 완료: ${tmpDir}`);

  let stopDaemon;
  let threadId;
  let exitCode = 0;

  try {
    // ── 2. startDaemon → startThread ──────────────────────────────────────────
    step('데몬 시작...');
    stopDaemon = await adapter.startDaemon({});
    step('데몬 시작 완료');

    step(`스레드 시작 (model=${model})...`);
    const threadResult = await adapter.startThread({ cwd: tmpDir, model, effort: 'medium' });
    threadId = threadResult.threadId;
    step(`스레드 시작 완료: threadId=${threadId}`);

    // ── 3. startTurn — 오래 걸리는 작업 ──────────────────────────────────────
    step('턴 시작 (a.txt ~ j.txt 순차 생성 지시)...');
    const prompt =
      'a.txt 부터 j.txt 까지 10개 파일을 하나씩 순서대로 만들고 각 파일에 자기 이름을 써라. ' +
      '각 파일 생성 사이에 1초씩 기다려라.';
    const { turnId } = await adapter.startTurn(threadId, prompt);
    step(`턴 시작 완료: turnId=${turnId}`);

    // ── 4. 8초 대기 후 steerTurn ──────────────────────────────────────────────
    step('8초 대기 후 steerTurn 주입 예정...');
    await delay(8_000);

    step('steerTurn 주입 중...');
    const steerResult = await adapter.steerTurn(
      threadId,
      turnId,
      '계획 변경. 지금부터는 파일 내용을 이름이 아니라 STEERED 라고 써라.',
    );

    if (!steerResult.ok) {
      // steerTurn 실패 사유 그대로 출력
      console.log(`STEER_NOT_PROVEN reason=steerTurn failed: ${steerResult.reason ?? 'unknown'}`);
      exitCode = 1;
      return; // finally 로 정리
    }
    step('steerTurn 주입 성공');

    // ── 5. waitTurn ───────────────────────────────────────────────────────────
    step(`waitTurn 대기 중 (최대 ${timeoutMs}ms)...`);
    const waitResult = await adapter.waitTurn(threadId, turnId, timeoutMs);
    step(`waitTurn 완료: status=${waitResult.status}, timedOut=${waitResult.timedOut}`);

    if (waitResult.timedOut) {
      console.log(`STEER_NOT_PROVEN reason=waitTurn timed out after ${timeoutMs}ms`);
      exitCode = 1;
      return;
    }

    // ── 6. 생성된 파일 확인 ───────────────────────────────────────────────────
    step('생성된 파일 확인 중...');
    let allFiles = [];
    try {
      allFiles = fs.readdirSync(tmpDir).filter(f => /^[a-j]\.txt$/.test(f));
    } catch (_) { allFiles = []; }

    let steeredCount = 0;
    for (const f of allFiles) {
      try {
        const content = fs.readFileSync(path.join(tmpDir, f), 'utf8');
        if (content.includes('STEERED')) steeredCount++;
      } catch (_) { /* 읽기 실패 무시 */ }
    }
    step(`파일 확인 완료: 전체=${allFiles.length}, STEERED 포함=${steeredCount}`);

    if (steeredCount >= 1) {
      console.log(`STEER_PROVEN files=${allFiles.length} steered=${steeredCount}`);
      exitCode = 0;
    } else {
      console.log(`STEER_NOT_PROVEN reason=no STEERED files found (total=${allFiles.length})`);
      exitCode = 1;
    }

  } catch (err) {
    console.log(`STEER_NOT_PROVEN reason=unexpected error: ${err.message}`);
    exitCode = 1;
  } finally {
    // ── 7. closeThread + 데몬 종료 ────────────────────────────────────────────
    if (threadId !== undefined) {
      step('스레드 종료 중...');
      try { await adapter.closeThread(threadId); step('스레드 종료 완료'); }
      catch (err) { step(`스레드 종료 중 오류 (무시): ${err.message}`); }
    }

    if (typeof stopDaemon === 'function') {
      step('데몬 종료 중...');
      try { await stopDaemon(); step('데몬 종료 완료'); }
      catch (err) { step(`데몬 종료 중 오류 (무시): ${err.message}`); }
    }

    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      step('임시 디렉터리 삭제 완료');
    } catch (_) { /* 무시 */ }
  }

  process.exit(exitCode);
}

main().catch(err => {
  console.log(`STEER_NOT_PROVEN reason=unexpected top-level error: ${err.message}`);
  process.exit(1);
});
