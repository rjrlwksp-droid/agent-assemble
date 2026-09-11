import { reserveView, validCreditCount, creditText, activityView } from './view.mjs';
document.addEventListener('DOMContentLoaded', () => {
  const container = document.getElementById('account-cards-container');
  const currentRoutingEl = document.getElementById('current-routing');
  const switchThresholdEl = document.getElementById('switch-threshold');
  const lastUpdatedEl = document.getElementById('last-updated');
  const connectionStatusEl = document.getElementById('connection-status');
  const globalErrorBanner = document.getElementById('global-error-banner');
  const globalErrorText = document.getElementById('global-error-text');
  const btnRefresh = document.getElementById('btn-refresh');

  const resetModal = document.getElementById('reset-modal');
  const modalAccountLabel = document.getElementById('modal-account-label');
  const modalAccountId = document.getElementById('modal-account-id');
  const modalAvailableCount = document.getElementById('modal-available-count');
  const modalLoading = document.getElementById('modal-loading');
  const modalContent = document.getElementById('modal-content');
  const modalErrorMessage = document.getElementById('modal-error-message');
  const modalBtnConfirm = document.getElementById('modal-btn-confirm');
  const modalBtnCancel = document.getElementById('modal-btn-cancel');
  const modalBtnClose = document.getElementById('modal-btn-close');

  let currentData = null;
  let currentPrepareState = null;
  let isSubmitting = false;
  let lastDeepLinkHash = '';
  let prepareGeneration = 0;
  let resetStatus = {};

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getAccountId(acc) {
    if (typeof acc === 'string') {
      const str = acc.trim().toLowerCase();
      if (/^codex[\s-]1$/i.test(str) || str === '1') return 'codex-1';
      if (/^codex[\s-]2$/i.test(str) || str === '2') return 'codex-2';
      if (/^codex[\s-]3$/i.test(str) || str === '3') return 'codex-3';
      if (/^codex[\s-]4$/i.test(str) || str === '4') return 'codex-4';
      return str.replace(/\s+/g, '-');
    }
    if (acc && acc.accountId) return String(acc.accountId);
    const name = ((acc && acc.name) || '').trim().toLowerCase();
    if (/^codex[\s-]1$/i.test(name) || name === '1') return 'codex-1';
    if (/^codex[\s-]2$/i.test(name) || name === '2') return 'codex-2';
    if (/^codex[\s-]3$/i.test(name) || name === '3') return 'codex-3';
    if (/^codex[\s-]4$/i.test(name) || name === '4') return 'codex-4';
    return name.replace(/\s+/g, '-');
  }

  async function fetchActivity() {
    const el = document.getElementById('activity-summary');
    if (!el) return;
    let data;
    try {
      const response = await fetch('/api/activity', { signal: AbortSignal.timeout(2500) });
      if (response.ok) data = await response.json();
    } catch (_) {}
    const view = activityView(data);
    el.textContent = view.line;
    el.title = view.history;
    const history = document.getElementById('activity-history');
    if (history) history.textContent = view.history;
  }
  fetchActivity();
  setInterval(fetchActivity, 3000);

  async function fetchStatus() {
    btnRefresh.disabled = true;
    const icon = btnRefresh.querySelector('.icon-spin');
    if (icon) icon.classList.add('spinning');

    try {
      const response = await fetch('/api/status', { signal: AbortSignal.timeout(5000) });
      if (!response.ok) {
        throw new Error(`HTTP Error ${response.status}`);
      }
      const data = await response.json();
      currentData = data;
      try { const rs = await fetch('/api/reset/status', { signal: AbortSignal.timeout(2500) }); const rj = await rs.json(); resetStatus = Object.fromEntries((rj.accounts || []).filter(a => a.accountId).map(a => [a.accountId, a])); } catch (_) { resetStatus = {}; }
      render(data);
      handleDeepLink();
    } catch (err) {
      showError('사용량을 확인할 수 없습니다.');
    } finally {
      btnRefresh.disabled = false;
      if (icon) icon.classList.remove('spinning');
    }
  }

  function showError(msg) {
    globalErrorBanner.classList.remove('hidden');
    globalErrorText.textContent = msg;
    connectionStatusEl.textContent = 'Degraded';
    connectionStatusEl.className = 'badge badge-error';
  }

  function hideError() {
    globalErrorBanner.classList.add('hidden');
    connectionStatusEl.textContent = 'Connected';
    connectionStatusEl.className = 'badge badge-active';
  }

  function formatTime(isoStr) {
    if (!isoStr) return '--:--:--';
    try {
      const d = new Date(isoStr);
      if (isNaN(d.getTime())) return '--:--:--';
      return d.toLocaleTimeString();
    } catch (_) {
      return '--:--:--';
    }
  }

  function formatCountdown(resetTimeStr) {
    if (!resetTimeStr) return '시각 확인 불가';
    try {
      const resetDate = new Date(resetTimeStr);
      const now = new Date();
      const diffMs = resetDate - now;
      if (isNaN(diffMs)) return '시각 확인 불가';
      if (diffMs <= 0) return 'Reset imminent / resetting';

      const totalSec = Math.floor(diffMs / 1000);
      const days = Math.floor(totalSec / 86400);
      const hours = Math.floor((totalSec % 86400) / 3600);
      const minutes = Math.floor((totalSec % 3600) / 60);

      if (days > 0) {
        return `Resets in ${days}d ${hours}h`;
      }
      if (hours > 0) {
        return `Resets in ${hours}h ${minutes}m`;
      }
      return `Resets in ${minutes}m`;
    } catch (_) {
      return '시각 확인 불가';
    }
  }

  function getFillClass(pct) {
    if (pct === null || pct === undefined) return '';
    if (pct > 50) return 'fill-high';
    if (pct > 20) return 'fill-mid';
    return 'fill-low';
  }

  function render(data) {
    if (!data.ok) {
      showError('사용량을 확인할 수 없습니다.');
    } else {
      hideError();
    }

    currentRoutingEl.textContent = data.currentAccount || 'None';
    switchThresholdEl.textContent = data.switchThreshold !== null ? `${data.switchThreshold}%` : 'N/A';
    lastUpdatedEl.textContent = formatTime(data.timestamp);

    const accounts = Array.isArray(data.accounts) ? data.accounts : [];

    if (accounts.length === 0) {
      container.innerHTML = `<div class="card-skeleton">No Codex accounts found.</div>`;
      return;
    }

    container.innerHTML = accounts.map(acc => {
      const isRouted = Boolean(data.currentAccount && acc.name === data.currentAccount);
      const statusBadgeClass = acc.status === 'active' ? 'badge-active'
        : acc.status === 'cooling_down' ? 'badge-cooldown'
        : acc.status === 'idle' ? 'badge-idle'
        : 'badge-error';

      const quotaObj = acc.quota || {};
      const u5h = quotaObj.unified5h;
      const u7d = quotaObj.unified7d;

      let quotaContent = '';

      if (!acc.quotaAvailable) {
        const errorMsg = escapeHtml(acc.error || 'Quota data unavailable');
        quotaContent = `
          <div class="quota-unavailable-box">
            ⚠️ 사용량 확인 불가 (${errorMsg})
          </div>
        `;
      } else {
        const u5hPct = u5h !== null ? Math.min(100, Math.max(0, u5h)) : 0;
        const u7dPct = u7d !== null ? Math.min(100, Math.max(0, u7d)) : 0;

        const u5hClass = getFillClass(u5h);
        const u7dClass = getFillClass(u7d);

        const u5hCountdown = escapeHtml(formatCountdown(quotaObj.unified5hReset));
        const u7dCountdown = escapeHtml(formatCountdown(quotaObj.unified7dReset));

        quotaContent = `
          <div class="quota-group">
            <div class="quota-item">
              <div class="quota-header">
                <span class="quota-label">일반 5시간 잔여</span>
                <span class="quota-val">${u5h !== null ? escapeHtml(u5h.toFixed(1) + '%') : 'N/A'}</span>
              </div>
              <div class="progress-bar-container">
                <div class="progress-bar-fill ${escapeHtml(u5hClass)}" style="width: ${u5hPct}%;"></div>
              </div>
              <div class="quota-countdown">${u5hCountdown} · ${escapeHtml(quotaObj.unified5hReset ? new Date(quotaObj.unified5hReset).toLocaleString() : "시각 확인 불가")}</div>
            </div>

            <div class="quota-item">
              <div class="quota-header">
                <span class="quota-label">일반 7일 잔여</span>
                <span class="quota-val">${u7d !== null ? escapeHtml(u7d.toFixed(1) + '%') : 'N/A'}</span>
              </div>
              <div class="progress-bar-container">
                <div class="progress-bar-fill ${escapeHtml(u7dClass)}" style="width: ${u7dPct}%;"></div>
              </div>
              <div class="quota-countdown">${u7dCountdown} · ${escapeHtml(quotaObj.unified7dReset ? new Date(quotaObj.unified7dReset).toLocaleString() : "시각 확인 불가")}</div>
            </div>
          </div>
        `;
      }

      quotaContent += reserveView(acc.pools?.reserve).map(w => `<div class="quota-item"><div class="quota-header"><span class="quota-label">${escapeHtml(w.label)} 잔여</span><span class="quota-val">${escapeHtml(w.remaining)}</span></div><div class="quota-countdown" title="${escapeHtml(w.resetsAt ? new Date(w.resetsAt).toLocaleString() : '')}">${escapeHtml(formatCountdown(w.resetsAt))}</div></div>`).join('');
      const safeName = escapeHtml(acc.name);
      const safeStatus = escapeHtml(acc.status);
      const safePriority = escapeHtml(acc.priority);
      const accountId = getAccountId(acc);
      const safeAccountId = escapeHtml(accountId);
      const creditInfo = resetStatus[accountId] || {};
      const countText = ` (${creditText(creditInfo.availableCount)})`;
      const expiresText = creditInfo.expiresAt ? ` · 만료 ${escapeHtml(new Date(creditInfo.expiresAt).toLocaleString('ko-KR'))}` : ' · 만료 알 수 없음';

      return `
        <div class="account-card ${isRouted ? 'routed' : ''}" data-account-id="${safeAccountId}">
          <div class="card-header">
            <div class="account-title-group">
              <div class="account-name">${safeName}</div>
              ${isRouted ? '<span class="routing-indicator">● 현재 계정</span>' : ''}
            </div>
            <div class="card-header-actions">
              <span class="badge ${escapeHtml(statusBadgeClass)}">${safeStatus} (P${safePriority})</span>
              <button class="btn-reset" ${creditInfo.availableCount === 0 ? 'disabled' : ''} data-account-id="${safeAccountId}" aria-label="${safeName} 리셋" title="${safeName} 리셋">리셋${countText}</button><span class="reset-expiry">${creditInfo.availableCount === 0 ? '보유 없음 · 리셋 불가' : expiresText}</span>
            </div>
          </div>
          ${quotaContent}
        </div>
      `;
    }).join('');
  }

  // --- Modal & Reset Flow Functions ---
  function showModalLoading() {
    modalAvailableCount.textContent = '확인 불가';
    modalLoading.classList.remove('hidden');
    modalContent.classList.add('hidden');
    modalErrorMessage.classList.add('hidden');
    modalErrorMessage.className = 'alert alert-error hidden';
    modalBtnConfirm.disabled = true;
    modalBtnConfirm.textContent = '크레딧 1개 사용';
    modalBtnCancel.disabled = false;
    modalBtnCancel.textContent = '취소';
  }

  function showModalReady() {
    modalLoading.classList.add('hidden');
    modalContent.classList.remove('hidden');
    modalErrorMessage.classList.add('hidden');
    modalBtnConfirm.disabled = false;
    modalBtnConfirm.textContent = '크레딧 1개 사용';
    modalBtnCancel.disabled = false;
    modalBtnCancel.textContent = '취소';
  }

  function showModalError(msg) {
    modalLoading.classList.add('hidden');
    modalContent.classList.remove('hidden');
    modalErrorMessage.className = 'alert alert-error';
    modalErrorMessage.textContent = msg;
    modalErrorMessage.classList.remove('hidden');
    modalBtnConfirm.disabled = true;
    modalBtnCancel.disabled = false;
  }

  function closeModal() {
    if (isSubmitting) return;
    prepareGeneration++;
    if (resetModal) resetModal.classList.add('hidden');
    currentPrepareState = null;
  }

  async function openResetPrepare(accountId) {
    if (!accountId || isSubmitting) return;

    const currentGen = ++prepareGeneration;
    currentPrepareState = null;

    if (modalAccountLabel) modalAccountLabel.textContent = accountId.replace('codex-', 'Codex ');
    if (modalAccountId) modalAccountId.textContent = accountId;
    if (modalAvailableCount) modalAvailableCount.textContent = '알 수 없음';

    document.querySelectorAll('.account-card').forEach(card => {
      if (card.getAttribute('data-account-id') === accountId) {
        card.classList.add('card-reset-highlight');
      } else {
        card.classList.remove('card-reset-highlight');
      }
    });

    if (resetModal) resetModal.classList.remove('hidden');
    showModalLoading();
    if (modalBtnCancel) modalBtnCancel.focus();

    try {
      const res = await fetch('/api/reset/prepare', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Quota-Reset': '1'
        },
        body: JSON.stringify({ accountId })
      });

      const data = await res.json().catch(() => null);

      if (currentGen !== prepareGeneration) return;

      if (!res.ok || !data || !data.ok) {
        currentPrepareState = null;
        if (modalAvailableCount && validCreditCount(data?.availableCount)) modalAvailableCount.textContent = creditText(data.availableCount);
        const errorMsg = data?.availableCount === 0 ? '보유 없음 · 리셋 불가' : (data?.error || `HTTP Error ${res.status}`);
        showModalError(`리셋 준비 실패: ${errorMsg}`);
        return;
      }

      currentPrepareState = {
        accountId: data.accountId || accountId,
        confirmationId: data.confirmationId,
        accountLabel: data.accountLabel || data.title || accountId,
        availableCount: data.availableCount
      };

      if (modalAccountLabel) modalAccountLabel.textContent = currentPrepareState.accountLabel;
      if (modalAccountId) modalAccountId.textContent = currentPrepareState.accountId;

      if (modalAvailableCount) modalAvailableCount.textContent = creditText(currentPrepareState.availableCount);
      if (!validCreditCount(currentPrepareState.availableCount) || currentPrepareState.availableCount === 0) {
        showModalError(currentPrepareState.availableCount === 0 ? '보유 없음 · 리셋 불가' : '리셋권 확인 불가');
        currentPrepareState = null;
        return;
      }

      showModalReady();
      if (modalBtnConfirm) modalBtnConfirm.focus();
    } catch (err) {
      if (currentGen !== prepareGeneration) return;
      currentPrepareState = null;
      showModalError(`네트워크 오류: ${err.message}`);
    }
  }

  async function confirmReset() {
    if (!currentPrepareState || !validCreditCount(currentPrepareState.availableCount) || currentPrepareState.availableCount === 0 || !currentPrepareState.confirmationId || isSubmitting) return;

    const snapshot = {
      accountId: currentPrepareState.accountId,
      confirmationId: currentPrepareState.confirmationId
    };

    isSubmitting = true;
    modalBtnConfirm.disabled = true;
    modalBtnCancel.disabled = true;
    modalBtnConfirm.textContent = '처리 중...';

    try {
      const res = await fetch('/api/reset/consume', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Quota-Reset': '1'
        },
        body: JSON.stringify({
          accountId: snapshot.accountId,
          confirmationId: snapshot.confirmationId
        })
      });

      let data = null;
      try {
        data = await res.json();
      } catch (_) {
        data = null;
      }

      if (!data || !res.ok || !data.ok || data.uncertain) {
        isSubmitting = false;
        modalBtnConfirm.textContent = '크레딧 1개 사용';
        modalBtnConfirm.disabled = true;
        modalBtnCancel.disabled = false;
        modalBtnCancel.textContent = '닫기';

        if (data && data.uncertain) {
          showModalError(`처리 상태 불확실: ${data.error || '결과를 확인할 수 없습니다.'}`);
        } else if (!data) {
          showModalError('처리 상태 불확실: 응답 파싱 실패 (결과를 확인할 수 없습니다.)');
        } else if (res.status >= 500) {
          showModalError(`처리 상태 불확실: 서버 오류 (HTTP ${res.status})`);
        } else {
          const errorMsg = data?.availableCount === 0 ? '보유 없음 · 리셋 불가' : (data?.error || `HTTP Error ${res.status}`);
          showModalError(`리셋 실패: ${errorMsg}`);
        }
        return;
      }

      isSubmitting = false;
      modalLoading.classList.add('hidden');
      modalContent.classList.remove('hidden');
      modalErrorMessage.className = 'alert alert-success';
      modalErrorMessage.textContent = `리셋 성공! (변경 전: ${data.beforeCount ?? '--'}, 변경 후: ${data.afterCount ?? '--'})`;
      modalBtnConfirm.textContent = '완료';
      modalErrorMessage.classList.remove('hidden');

      modalBtnConfirm.disabled = true;
      modalBtnCancel.textContent = '닫기';
      modalBtnCancel.disabled = false;

      fetchStatus();
    } catch (err) {
      isSubmitting = false;
      modalBtnConfirm.textContent = '크레딧 1개 사용';
      modalBtnConfirm.disabled = true;
      modalBtnCancel.disabled = false;
      modalBtnCancel.textContent = '닫기';
      showModalError(`처리 상태 불확실: 네트워크 오류 (${err.message})`);
    }
  }

  function handleDeepLink() {
    if (isSubmitting) return;
    const hash = window.location.hash || '';
    if (!hash || hash === lastDeepLinkHash) return;

    const match = hash.match(/#reset=(codex-[1-4])/i);
    if (match) {
      lastDeepLinkHash = hash;
      const targetId = match[1].toLowerCase();
      openResetPrepare(targetId);
    }
  }

  window.addEventListener('hashchange', () => {
    if (isSubmitting) return;
    lastDeepLinkHash = '';
    handleDeepLink();
  });

  container.addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-reset');
    if (btn) {
      const accountId = btn.getAttribute('data-account-id');
      if (accountId) {
        openResetPrepare(accountId);
      }
    }
  });

  if (modalBtnConfirm) modalBtnConfirm.addEventListener('click', confirmReset);
  if (modalBtnCancel) modalBtnCancel.addEventListener('click', closeModal);
  if (modalBtnClose) modalBtnClose.addEventListener('click', closeModal);
  if (resetModal) {
    resetModal.addEventListener('click', (e) => {
      if (e.target === resetModal) closeModal();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && resetModal && !resetModal.classList.contains('hidden')) {
      closeModal();
    }
  });

  btnRefresh.addEventListener('click', fetchStatus);

  // Initial fetch and 10s auto-refresh
  fetchStatus();
  setInterval(fetchStatus, 10000);
});
