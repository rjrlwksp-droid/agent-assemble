export const validCreditCount = value => Number.isSafeInteger(value) && value >= 0;
export const creditText = value => validCreditCount(value) ? `${value}개` : '확인 불가';
export function activityLine(entry) {
  return `${entry.startedAt} ${entry.account || '배정 대기'} 요청 모델 ${entry.model || '확인 중'} · 요청 ID ${entry.id ?? entry.requestId ?? '확인 불가'} ${entry.method} ${entry.path} · ${entry.status} · ${(entry.durationMs / 1000).toFixed(1)}s`;
}
export function activityView(data) {
  if (!data || !['running', 'idle'].includes(data.state)) return { line: 'Activity 확인 불가', history: '' };
  const entries = [...(data.active || []), ...(data.recent || [])];
  return { line: entries.length ? activityLine(entries[0]) : 'Activity 대기 중', history: entries.map(activityLine).join('\n') };
}

export function reserveView(pool) {
  const windows = [pool?.primary, pool?.secondary].filter(Boolean);
  return windows.length ? windows.map(w => {
    const mins = w.windowDurationMins;
    const duration = mins % 1440 === 0 ? `${mins / 1440}일` : mins % 60 === 0 ? `${mins / 60}시간` : `${mins}분`;
    return { label: `Reserve ${duration}`, remaining: typeof w.remainingPercent === 'number' ? `${w.remainingPercent}%` : '확인 불가', resetsAt: w.resetsAt };
  }) : [{ label: 'Reserve', remaining: '확인 불가', resetsAt: null }];
}
