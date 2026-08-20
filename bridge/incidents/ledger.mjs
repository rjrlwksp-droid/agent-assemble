/**
 * @file ledger.mjs
 * @assumption
 * 1. 기존 이벤트에 kind 필드가 없으면 fold 시 'incident'로 간주한다 (하위호환성 유지).
 * 2. kind 축은 'incident' | 'success' | 'artifact' 3가지를 지원한다.
 * 3. 기존 수치 필드(total, unconsumed, consumed, rejected, consumption_rate, alarm)는 incident만을 집계하며, by_kind에 종류별 카운트를 추가한다.
 */

import { mkdir, open, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_LANDINGS = new Set(['판단층', '강제층']);

export function getLedgerPath() {
  return process.env.INCIDENTS_PATH || path.join(os.homedir(), '.claude', 'incidents.jsonl');
}

export async function appendEvent(ev) {
  const ledgerPath = getLedgerPath();
  await mkdir(path.dirname(ledgerPath), { recursive: true });
  const handle = await open(ledgerPath, 'a+');
  try {
    const { size } = await handle.stat();
    let prefix = '';
    if (size > 0) {
      const lastByte = Buffer.allocUnsafe(1);
      await handle.read(lastByte, 0, 1, size - 1);
      if (lastByte[0] !== 0x0a) prefix = '\n';
    }
    await handle.appendFile(`${prefix}${JSON.stringify(ev)}\n`, 'utf8');
  } finally {
    await handle.close();
  }
}

async function readEvents() {
  let raw;
  try {
    raw = await readFile(getLedgerPath(), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { events: [], malformed: 0 };
    throw error;
  }

  const events = [];
  let malformed = 0;
  for (const line of raw.split(/\r?\n/u)) {
    if (line.trim() === '') continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      malformed += 1;
    }
  }
  return { events, malformed };
}

export async function fold() {
  const { events, malformed } = await readEvents();
  const incidents = new Map();

  for (const event of events) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
    const id = typeof event.id === 'string' ? event.id : '';
    if (!id) continue;

    const kind = typeof event.kind === 'string'
      ? event.kind
      : (event.op === 'success' ? 'success' : event.op === 'artifact' ? 'artifact' : 'incident');

    if (event.op === 'add' || kind === 'incident') {
      if (event.op === 'add') {
        if (incidents.has(id)) continue;
        const { op: _op, ...firstAdd } = event;
        incidents.set(id, {
          kind: 'incident',
          ...firstAdd,
          occurrences: 1,
          consumed_at: null,
          consumed_by_rule: null,
          status: 'unconsumed',
        });
        continue;
      }
    }

    if (kind === 'success' || event.op === 'success') {
      if (incidents.has(id)) continue;
      const { op: _op, ...firstData } = event;
      incidents.set(id, {
        kind: 'success',
        ...firstData,
      });
      continue;
    }

    if (kind === 'artifact' || event.op === 'artifact') {
      if (incidents.has(id)) continue;
      const { op: _op, ...firstData } = event;
      incidents.set(id, {
        kind: 'artifact',
        ...firstData,
      });
      continue;
    }

    const state = incidents.get(id);
    if (!state) continue;

    if (event.op === 'recur') {
      state.occurrences += 1;
      state.last_recur_at = event.ts ?? null;
      state.last_recur_evidence = event.evidence ?? null;
    } else if (event.op === 'consume') {
      state.consumed_at = event.ts ?? null;
      state.consumed_by_rule = event.rule ?? null;
      state.landing = event.landing ?? state.landing;
      state.consumed_ref = event.ref ?? null;
      state.status = 'consumed';
    } else if (event.op === 'reject') {
      state.rejected_at = event.ts ?? null;
      state.rejected_reason = event.reason ?? null;
      state.status = 'rejected';
    }
  }

  let incidentCount = 0;
  let successCount = 0;
  let artifactCount = 0;

  for (const item of incidents.values()) {
    const k = item.kind || 'incident';
    if (k === 'success') successCount += 1;
    else if (k === 'artifact') artifactCount += 1;
    else incidentCount += 1;
  }

  const by_kind = {
    incident: incidentCount,
    success: successCount,
    artifact: artifactCount,
  };

  return { incidents, malformed, total: incidentCount, by_kind };
}

export async function promotable(snapshot) {
  const current = snapshot ?? await fold();
  return [...current.incidents.values()]
    .filter((incident) => (incident.kind || 'incident') === 'incident' && incident.occurrences >= 2 && incident.status === 'unconsumed')
    .sort((a, b) => b.occurrences - a.occurrences || a.id.localeCompare(b.id));
}

function ageInDays(ts, now) {
  const time = Date.parse(ts);
  if (!Number.isFinite(time)) return null;
  return Math.max(0, Math.floor((now - time) / DAY_MS));
}

export async function status(now = Date.now()) {
  const snapshot = await fold();
  const states = [...snapshot.incidents.values()];
  const incidentStates = states.filter((state) => (state.kind || 'incident') === 'incident');
  const unconsumedStates = incidentStates.filter((state) => state.status === 'unconsumed');
  const consumed = incidentStates.filter((state) => state.status === 'consumed').length;
  const rejected = incidentStates.filter((state) => state.status === 'rejected').length;
  const promotableStates = await promotable(snapshot);
  const ages = unconsumedStates
    .map((state) => ageInDays(state.ts, now))
    .filter((age) => age !== null);
  const oldestUnconsumedDays = ages.length ? Math.max(...ages) : null;
  const cutoff = now - 30 * DAY_MS;
  const recentConsumeCount = incidentStates.filter((state) => {
    if (!state.consumed_at) return false;
    const time = Date.parse(state.consumed_at);
    return Number.isFinite(time) && time >= cutoff;
  }).length;

  const reasons = [];
  if (unconsumedStates.length >= 5) {
    reasons.push(`unconsumed>=5 (${unconsumedStates.length})`);
  }
  if (oldestUnconsumedDays !== null && oldestUnconsumedDays >= 14) {
    reasons.push(`oldest_unconsumed_days>=14 (${oldestUnconsumedDays})`);
  }
  if (promotableStates.length > 0 && recentConsumeCount === 0) {
    reasons.push(`promotable_without_consume_30d (${promotableStates.map((item) => item.id).join(',')})`);
  }

  const denominator = consumed + rejected + unconsumedStates.length;
  return {
    total: snapshot.by_kind.incident,
    unconsumed: unconsumedStates.length,
    consumed,
    rejected,
    malformed: snapshot.malformed,
    promotable: promotableStates.map((item) => item.id),
    oldest_unconsumed_days: oldestUnconsumedDays,
    consumption_rate: denominator === 0 ? 0 : consumed / denominator,
    alarm: reasons.length > 0,
    alarm_reasons: reasons,
    by_kind: snapshot.by_kind,
    incidents: incidentStates.sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

export async function brief(now = Date.now()) {
  const report = await status(now);
  const unconsumedStates = report.incidents
    .filter((incident) => incident.status === 'unconsumed')
    .sort((a, b) => b.occurrences - a.occurrences || a.id.localeCompare(b.id));

  const lines = [];
  if (report.alarm) lines.push(`사고 원장 알람: ${report.alarm_reasons.join('; ')}`);
  const available = 15 - lines.length;
  for (const incident of unconsumedStates.slice(0, available)) {
    const marker = incident.occurrences >= 2 ? '[승격후보] ' : '';
    const detail = oneLine(incident.what_failed || incident.type || '(설명 없음)');
    const candidate = oneLine(incident.rule_candidate);
    lines.push(`${marker}${oneLine(incident.id)} (${incident.occurrences}회) ${detail}${candidate ? ` | 규칙 후보: ${candidate}` : ''}`);
  }
  lines.push(`성공: ${report.by_kind?.success ?? 0}건, 산출물: ${report.by_kind?.artifact ?? 0}건`);
  return `${lines.join('\n')}\n`;
}

export function isValidLanding(value) {
  return VALID_LANDINGS.has(value);
}
