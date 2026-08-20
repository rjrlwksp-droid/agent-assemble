#!/usr/bin/env node
/**
 * state-hygiene.mjs — .aa-state.json 위생 도구
 *
 * CLI:
 *   node bridge/tools/state-hygiene.mjs [--json] [--apply] [--keep-days N]
 *                                        [--state <경로>] [--config <경로>]
 *
 * Export:
 *   auditState({statePath, configPath, keepDays})
 *     -> { orphan_agents:[], old_tasks:[], stale_running:[], totals:{} }
 *
 * 의존성: Node 내장 모듈만 (fs, path, os, process)
 */

import fs   from 'node:fs';
import path  from 'node:path';
import os    from 'node:os';

const DEFAULT_STATE_PATH  = path.join(os.homedir(), 'AA', '.aa-state.json');
const DEFAULT_CONFIG_PATH = path.join(os.homedir(), 'AA', 'aa.config.jsonc');
const DEFAULT_KEEP_DAYS   = 30;

function parseJsonc(text) {
  let out = '';
  let i = 0;
  const len = text.length;
  while (i < len) {
    if (text[i] === '"') {
      let j = i + 1;
      while (j < len) {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === '"')  { j++; break; }
        j++;
      }
      out += text.slice(i, j);
      i = j;
      continue;
    }
    if (text[i] === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      out += ' ';
      continue;
    }
    if (text[i] === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i + 2);
      i = end === -1 ? len : end;
      continue;
    }
    out += text[i++];
  }
  out = out.replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(out);
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

export function auditState({
  statePath  = DEFAULT_STATE_PATH,
  configPath = DEFAULT_CONFIG_PATH,
  keepDays   = DEFAULT_KEEP_DAYS,
} = {}) {
  const stateRaw  = fs.readFileSync(statePath,  'utf8');
  const configRaw = fs.readFileSync(configPath, 'utf8');
  const state  = JSON.parse(stateRaw);
  const config = parseJsonc(configRaw);
  const stateAgents  = Object.keys(state.agents  || {});
  const configAgents = new Set(Object.keys(config.agents || {}));
  const tasks        = state.tasks || {};
  const orphan_agents = stateAgents.filter(k => !configAgents.has(k));
  const cutoffMs = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  const old_tasks = Object.entries(tasks)
    .filter(([, t]) => t.ended_ts && new Date(t.ended_ts).getTime() < cutoffMs)
    .map(([id]) => id);
  const stale_running = Object.entries(tasks)
    .filter(([, t]) => t.status === 'RUNNING' && !isPidAlive(t.pid))
    .map(([id]) => id);
  const totals = {
    state_agents : stateAgents.length,
    config_agents: configAgents.size,
    total_tasks  : Object.keys(tasks).length,
    old_tasks    : old_tasks.length,
    stale_running: stale_running.length,
    orphan_agents: orphan_agents.length,
  };
  return { orphan_agents, old_tasks, stale_running, totals };
}

function atomicWrite(targetPath, content) {
  const tmp = targetPath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, targetPath);
}

function applyFixes({ statePath, audit }) {
  const { orphan_agents, old_tasks, stale_running } = audit;
  const bakPath = statePath + '.bak';
  fs.copyFileSync(statePath, bakPath);
  console.error('[hygiene] backup written -> ' + bakPath);
  const stateRaw = fs.readFileSync(statePath, 'utf8');
  const state    = JSON.parse(stateRaw);
  for (const agentId of orphan_agents) {
    delete state.agents[agentId];
  }
  if (old_tasks.length > 0) {
    const archivePath = statePath.replace(/\.json$/, '.archive.jsonl');
    const archiveLines = old_tasks.map(id => {
      const entry = { id, ...state.tasks[id], _archived_ts: new Date().toISOString() };
      return JSON.stringify(entry);
    }).join('\n') + '\n';
    fs.appendFileSync(archivePath, archiveLines, 'utf8');
    console.error('[hygiene] ' + old_tasks.length + ' tasks archived -> ' + archivePath);
    for (const id of old_tasks) {
      delete state.tasks[id];
    }
  }
  for (const id of stale_running) {
    if (state.tasks[id]) {
      state.tasks[id].status = 'ORPHANED';
      state.tasks[id]._orphaned_ts = new Date().toISOString();
    }
  }
  atomicWrite(statePath, JSON.stringify(state, null, 2));
  console.error('[hygiene] state written -> ' + statePath);
}

function main() {
  const argv = process.argv.slice(2);
  let jsonMode   = false;
  let applyMode  = false;
  let keepDays   = DEFAULT_KEEP_DAYS;
  let statePath  = DEFAULT_STATE_PATH;
  let configPath = DEFAULT_CONFIG_PATH;
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--json':
        jsonMode = true;
        break;
      case '--apply':
        applyMode = true;
        break;
      case '--keep-days':
        keepDays = parseInt(argv[++i], 10);
        if (isNaN(keepDays) || keepDays < 0) {
          console.error('--keep-days 는 0 이상의 정수여야 합니다.');
          process.exit(1);
        }
        break;
      case '--state':
        statePath = path.resolve(argv[++i]);
        break;
      case '--config':
        configPath = path.resolve(argv[++i]);
        break;
      default:
        console.error('알 수 없는 인수: ' + argv[i]);
        process.exit(1);
    }
  }
  if (!jsonMode) console.error('[hygiene] 감사 시작...');
  let audit;
  try {
    audit = auditState({ statePath, configPath, keepDays });
  } catch (e) {
    console.error('[hygiene] 오류: ' + e.message);
    process.exit(2);
  }
  if (!jsonMode) {
    console.error('[hygiene] 유령 에이전트: ' + (audit.orphan_agents.join(', ') || '없음'));
    console.error('[hygiene] 오래된 task (>' + keepDays + '일): ' + audit.old_tasks.length + '건');
    console.error('[hygiene] 고아 RUNNING task: ' + audit.stale_running.length + '건');
  }
  if (applyMode) {
    if (!jsonMode) console.error('[hygiene] --apply 모드: 수정 적용 중...');
    try {
      applyFixes({ statePath, audit });
    } catch (e) {
      console.error('[hygiene] apply 오류: ' + e.message);
      process.exit(2);
    }
    if (!jsonMode) console.error('[hygiene] 완료.');
  } else {
    if (!jsonMode) console.error('[hygiene] dry-run 완료. 실제 변경 없음.');
  }
  console.log(JSON.stringify(audit, null, 2));
  process.exit(0);
}

main();
