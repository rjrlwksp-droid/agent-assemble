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
  let identitiesMap = {};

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
      const mStr = str.match(/^codex[\s-](\d+)$/i);
      if (mStr) return `codex-${mStr[1]}`;
      const mDigit = str.match(/^(\d+)$/);
      if (mDigit) return `codex-${mDigit[1]}`;
      return str.replace(/\s+/g, '-');
    }
    if (acc && acc.accountId) return String(acc.accountId);
    const name = ((acc && acc.name) || '').trim().toLowerCase();
    const mName = name.match(/^codex[\s-](\d+)$/i);
    if (mName) return `codex-${mName[1]}`;
    const mDigit2 = name.match(/^(\d+)$/);
    if (mDigit2) return `codex-${mDigit2[1]}`;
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
      try {
        const idRes = await fetch('/api/slots/identities', { signal: AbortSignal.timeout(2500) });
        if (idRes.ok) {
          const idData = await idRes.json();
          if (idData && idData.ok && Array.isArray(idData.identities)) {
            identitiesMap = {};
            for (const item of idData.identities) {
              const rawId = getAccountId(item.name);
              identitiesMap[rawId] = item;
              identitiesMap[item.name] = item;
            }
          }
        }
      } catch (_) {
        // identities 조회 실패 시 카드 렌더는 그대로(표시만 생략)
      }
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

  function render(data, customIdentities = null) {
    if (!data.ok) {
      showError('사용량을 확인할 수 없습니다.');
    } else {
      hideError();
    }

    currentRoutingEl.textContent = data.currentAccount || 'None';
    switchThresholdEl.textContent = data.switchThreshold !== null ? `${data.switchThreshold}%` : 'N/A';
    lastUpdatedEl.textContent = formatTime(data.timestamp);

    const accounts = Array.isArray(data.accounts) ? data.accounts : [];

    const headerTitleEl = typeof document !== 'undefined' ? document.querySelector?.('.header-title h1') : null;
    if (headerTitleEl) {
      headerTitleEl.textContent = `TeamCodex ${accounts.length}-Account Quota`;
    }

    if (accounts.length === 0) {
      container.innerHTML = `<div class="card-skeleton">No Codex accounts found.</div>`;
      return;
    }

    const activeIdentitiesMap = typeof identitiesMap !== 'undefined' ? identitiesMap : {};
    const currentIdentities = customIdentities ? (
      Array.isArray(customIdentities)
        ? Object.fromEntries(customIdentities.flatMap(it => [[getAccountId(it.name), it], [it.name, it]]))
        : customIdentities
    ) : activeIdentitiesMap;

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
      const isResetSupported = ['codex-1', 'codex-2', 'codex-3', 'codex-4'].includes(accountId);
      const creditInfo = resetStatus[accountId] || {};

      const isValidCredit = typeof validCreditCount === 'function' ? validCreditCount(creditInfo.availableCount) : (Number.isSafeInteger(creditInfo.availableCount) && creditInfo.availableCount >= 0);
      let resetBtnHtml;
      if (!isResetSupported) {
        resetBtnHtml = `<button class="btn-reset" disabled data-account-id="${safeAccountId}" aria-label="${safeName} 리셋" title="${safeName} 리셋">리셋 (미지원)</button><span class="reset-expiry">미지원 계정</span>`;
      } else if (creditInfo.availableCount === 0) {
        resetBtnHtml = `<button class="btn-reset" disabled data-account-id="${safeAccountId}" aria-label="${safeName} 리셋" title="${safeName} 리셋">리셋 (0개)</button><span class="reset-expiry">보유 없음 · 리셋 불가</span>`;
      } else if (isValidCredit) {
        const expiresText = creditInfo.expiresAt ? ` · 만료 ${escapeHtml(new Date(creditInfo.expiresAt).toLocaleString('ko-KR'))}` : ' · 만료 알 수 없음';
        resetBtnHtml = `<button class="btn-reset" data-account-id="${safeAccountId}" aria-label="${safeName} 리셋" title="${safeName} 리셋">리셋 (${creditInfo.availableCount}개)</button><span class="reset-expiry">${expiresText}</span>`;
      } else {
        const countText = ` (${creditText(creditInfo.availableCount)})`;
        const expiresText = creditInfo.expiresAt ? ` · 만료 ${escapeHtml(new Date(creditInfo.expiresAt).toLocaleString('ko-KR'))}` : ' · 만료 알 수 없음';
        resetBtnHtml = `<button class="btn-reset" data-account-id="${safeAccountId}" aria-label="${safeName} 리셋" title="${safeName} 리셋">리셋${countText}</button><span class="reset-expiry">${expiresText}</span>`;
      }

      const identity = currentIdentities[accountId] || currentIdentities[acc.name] || null;
      let identityLineHtml = '';
      let isMismatch = false;
      if (identity) {
        let loggedInText = '로그인: 확인 불가';
        if (identity.match !== 'unknown' && identity.loggedInEmail) {
          loggedInText = `로그인: ${escapeHtml(identity.loggedInEmail)}`;
        }
        identityLineHtml = `<div class="account-identity-line">${loggedInText}</div>`;
        if (identity.match === 'mismatch') {
          isMismatch = true;
          const expEmail = escapeHtml(identity.expectedEmail || '');
          identityLineHtml += `<div class="account-identity-warning">⚠ 로그인된 계정이 설정과 다름 (설정: ${expEmail}) — 다시 로그인 필요</div>`;
        }
      }

      const showReloginBtn = acc.status === 'error' || acc.credentialLoaded === false || isMismatch;
      const expectedEmailAttr = identity?.expectedEmail ? ` data-expected-email="${escapeHtml(identity.expectedEmail)}"` : '';
      const reloginBtnHtml = showReloginBtn
        ? `<button class="btn-relogin-slot" data-relogin-accountid="${escapeHtml(acc.accountId || acc.name)}"${expectedEmailAttr} aria-label="${safeName} 다시 로그인" title="${safeName} 다시 로그인">다시 로그인</button>`
        : '';

      return `
        <div class="account-card ${isRouted ? 'routed' : ''}" data-account-id="${safeAccountId}">
          <div class="card-header">
            <div class="account-title-group">
              <div class="account-name">${safeName}</div>
              ${isRouted ? '<span class="routing-indicator">● 현재 계정</span>' : ''}
              ${identityLineHtml}
            </div>
            <div class="card-header-actions">
              <span class="badge ${escapeHtml(statusBadgeClass)}">${safeStatus} (P${safePriority})</span>
            </div>
          </div>
          <div class="card-actions">
            ${resetBtnHtml}
            ${reloginBtnHtml}
            <button class="btn-remove-slot" data-slot-accountid="${escapeHtml(acc.accountId || acc.name)}" aria-label="${safeName} 제거" title="${safeName} 제거">제거</button>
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


  // --- Slot management (add / remove) ---
  const btnAddSlot = document.getElementById('btn-add-slot');
  const slotAddModal = document.getElementById('slot-add-modal');
  const slotAddState = document.getElementById('slot-add-state');
  const slotAddUrlWrap = document.getElementById('slot-add-url-wrap');
  const slotAddUrl = document.getElementById('slot-add-url');
  const slotAddError = document.getElementById('slot-add-error');
  const slotAddSuccess = document.getElementById('slot-add-success');
  const slotAddBtnCancel = document.getElementById('slot-add-btn-cancel');
  const slotAddBtnClose = document.getElementById('slot-add-btn-close');

  const slotRemoveModal = document.getElementById('slot-remove-modal');
  const slotRemoveAccountName = document.getElementById('slot-remove-account-name');
  const slotRemoveError = document.getElementById('slot-remove-error');
  const slotRemoveSuccess = document.getElementById('slot-remove-success');
  const slotRemoveBtnConfirm = document.getElementById('slot-remove-btn-confirm');
  const slotRemoveBtnCancel = document.getElementById('slot-remove-btn-cancel');
  const slotRemoveBtnClose = document.getElementById('slot-remove-btn-close');
  const slotPendingBanner = document.getElementById('slot-pending-banner');
  const slotPendingList = document.getElementById('slot-pending-list');

  let currentSlotId = null;
  let slotPollTimer = null;
  let slotRemoveTarget = null;
  let slotAddGeneration = 0;
  const slotPendingRetryInFlight = new Set();

  function resetSlotAddModal() {
    slotAddState.textContent = '로그인을 시작하는 중...';
    slotAddState.classList.remove('hidden');
    slotAddUrlWrap.classList.add('hidden');
    slotAddError.classList.add('hidden');
    slotAddSuccess.classList.add('hidden');
    const hintEl = document.getElementById('slot-relogin-hint');
    if (hintEl) hintEl.classList.add('hidden');
  }

  function stopSlotPoll() {
    if (slotPollTimer) { clearInterval(slotPollTimer); slotPollTimer = null; }
  }

  async function openSlotAddModal() {
    if (!slotAddModal || !slotAddModal.classList.contains('hidden')) return;
    if (btnAddSlot) btnAddSlot.disabled = true;
    const gen = ++slotAddGeneration;
    resetSlotAddModal();
    slotAddModal.classList.remove('hidden');

    try {
      const res = await fetch('/api/slots/login/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Slot-Manage': '1' },
        body: '{}',
        signal: AbortSignal.timeout(5000),
      });
      const data = await res.json().catch(() => null);
      if (gen !== slotAddGeneration) { if (data && data.ok && data.slotId) cancelSlotSession(data.slotId); return; }
      if (!res.ok || !data || !data.ok) {
        slotAddState.classList.add('hidden');
        slotAddError.textContent = `로그인 시작 실패: ${data && data.error ? data.error : `HTTP ${res.status}`}`;
        slotAddError.classList.remove('hidden');
        return;
      }
      currentSlotId = data.slotId;
      pollSlotLogin(gen);
      slotPollTimer = setInterval(() => pollSlotLogin(gen), 1500);
    } catch (err) {
      if (gen !== slotAddGeneration) return;
      slotAddState.classList.add('hidden');
      slotAddError.textContent = `네트워크 오류: ${err.message}`;
      slotAddError.classList.remove('hidden');
    }
  }

  function isValidLoginUrl(url) {
    try { const u = new URL(url); return u.protocol === 'https:' && u.hostname === 'auth.openai.com' && u.pathname === '/authorize'; } catch (_) { return false; }
  }

  function safeErrorMessage(raw) {
    if (!raw || typeof raw !== 'string') return '오류가 발생했습니다.';
    return raw.replace(/(?:ey[A-Za-z0-9_-]{20,}|tc-[A-Za-z0-9_-]{20,}|Bearer\s+\S+)/g, '[REDACTED]');
  }

  async function pollSlotLogin(gen) {
    if (!currentSlotId || gen !== slotAddGeneration) return;
    let data;
    try {
      const res = await fetch(`/api/slots/status?slotId=${encodeURIComponent(currentSlotId)}`, { signal: AbortSignal.timeout(3000) });
      data = await res.json();
    } catch (_) {
      return; // transient poll failure; keep polling
    }
    if (gen !== slotAddGeneration) return;
    if (data.loginUrl && isValidLoginUrl(data.loginUrl)) {
      slotAddUrlWrap.classList.remove('hidden');
      slotAddUrl.href = data.loginUrl;
      slotAddUrl.textContent = data.loginUrl;
    }

    if (data.state === 'success') {
      stopSlotPoll();
      slotAddState.classList.add('hidden');
      slotAddSuccess.textContent = `계정이 추가되었습니다${data.account && data.account.name ? ` (${data.account.name})` : ''}.`;
      slotAddSuccess.classList.remove('hidden');
      fetchStatus();
    } else if (data.state === 'registered_reload_failed') {
      stopSlotPoll();
      slotAddState.classList.add('hidden');
      slotAddError.textContent = `계정은 등록되었지만 서버 반영 확인에 실패했습니다: ${safeErrorMessage(data.error)}`;
      slotAddError.classList.remove('hidden');
      fetchStatus();
      loadDurablePendingState();
    } else if (data.state === 'failed' || data.state === 'cancelled') {
      stopSlotPoll();
      slotAddState.classList.add('hidden');
      if (data.state === 'failed') {
        slotAddError.textContent = `로그인 실패: ${safeErrorMessage(data.error)}`;
        slotAddError.classList.remove('hidden');
      }
    } else {
      slotAddState.textContent = data.state === 'awaiting_auth' ? '브라우저에서 로그인을 완료하세요...' : '로그인을 시작하는 중...';
    }
  }

  function cancelSlotSession(slotId) {
    fetch('/api/slots/login/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Slot-Manage': '1' }, body: JSON.stringify({ slotId }), signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
  function closeSlotAddModal() {
    slotAddGeneration++;
    if (currentSlotId) {
      fetch('/api/slots/login/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Slot-Manage': '1' },
        body: JSON.stringify({ slotId: currentSlotId }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }
    stopSlotPoll();
    currentSlotId = null;
    const hintEl = document.getElementById('slot-relogin-hint');
    if (hintEl) hintEl.classList.add('hidden');
    const slotAddTitle = document.getElementById('slot-add-title');
    if (slotAddTitle) slotAddTitle.textContent = '계정 추가';
    if (slotAddModal) slotAddModal.classList.add('hidden');
    if (btnAddSlot) btnAddSlot.disabled = false;
  }

  function openSlotRemoveModal(slotName) {
    slotRemoveTarget = slotName;
    slotRemoveAccountName.textContent = slotName;
    slotRemoveError.classList.add('hidden');
    slotRemoveSuccess.classList.add('hidden');
    slotRemoveBtnConfirm.disabled = false;
    slotRemoveBtnConfirm.textContent = '제거';
    if (slotRemoveModal) slotRemoveModal.classList.remove('hidden');
  }

  function closeSlotRemoveModal() {
    slotRemoveTarget = null;
    if (slotRemoveModal) slotRemoveModal.classList.add('hidden');
  }

  async function confirmSlotRemove() {
    if (!slotRemoveTarget) return;
    slotRemoveBtnConfirm.disabled = true;
    slotRemoveBtnConfirm.textContent = '처리 중...';
    try {
      const res = await fetch('/api/slots/remove', {
        method: 'POST',
        signal: AbortSignal.timeout(60000),
        headers: { 'Content-Type': 'application/json', 'X-Slot-Manage': '1' },
        body: JSON.stringify({ accountId: slotRemoveTarget, confirm: true }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) {
        slotRemoveBtnConfirm.disabled = false;
        slotRemoveBtnConfirm.textContent = '재시도';
        slotRemoveError.textContent = safeErrorMessage((data && data.error) || `HTTP ${res.status}`);
        slotRemoveError.classList.remove('hidden');
        return;
      }
      if (data.state === 'removed') {
        slotRemoveSuccess.textContent = '계정이 제거되었습니다.';
        slotRemoveBtnConfirm.textContent = '완료';
      } else if (data.state === 'removed_reload_pending') {
        slotRemoveSuccess.textContent = `설정에서 제거했지만 서버 반영 확인에 실패했습니다: ${safeErrorMessage(data.error)}`;
        slotRemoveBtnConfirm.disabled = false;
        slotRemoveBtnConfirm.textContent = '재시도';
      } else if (data.state === 'removed_logout_failed' || data.state === 'logout_failed') {
        slotRemoveSuccess.textContent = `로그아웃 처리에 실패했습니다: ${safeErrorMessage(data.error)}`;
        slotRemoveBtnConfirm.disabled = false;
        slotRemoveBtnConfirm.textContent = '재시도';
      } else if (data.state === 'disable_reload_failed' || data.state === 'drain_timeout') {
        slotRemoveSuccess.textContent = `제거 준비 상태 보존됨: ${safeErrorMessage(data.error)}`;
        slotRemoveBtnConfirm.disabled = false;
        slotRemoveBtnConfirm.textContent = '재시도';
      } else {
        slotRemoveSuccess.textContent = '처리되었습니다.';
        slotRemoveBtnConfirm.textContent = '완료';
      }
      slotRemoveSuccess.classList.remove('hidden');
      fetchStatus();
    } catch (err) {
      slotRemoveBtnConfirm.disabled = false;
      slotRemoveBtnConfirm.textContent = '재시도';
      slotRemoveError.textContent = `네트워크 오류: ${safeErrorMessage(err.message)}`;
      slotRemoveError.classList.remove('hidden');
    }
  }

  function renderSlotPending(durable) {
    if (!slotPendingBanner || !slotPendingList) return;
    const items = [];
    for (const r of (durable.pendingRemovals || [])) items.push({ accountId: r.accountId, message: `${r.accountId} 제거 미완료 (${r.stage || 'pending'})`, error: r.error });
    for (const r of (durable.registeredReloadFailed || [])) items.push({ accountId: r.accountId, message: `${r.accountId} 로그인 등록됨, 반영 확인 실패`, error: r.error });
    slotPendingList.innerHTML = items.map(it => `<div class="slot-pending-item" data-account-id="${escapeHtml(it.accountId)}"><span>${escapeHtml(it.message)}${it.error ? ` — ${escapeHtml(safeErrorMessage(it.error))}` : ''}</span><button class="btn-slot-retry" data-account-id="${escapeHtml(it.accountId)}">재시도</button></div>`).join('');
    slotPendingBanner.classList.toggle('hidden', items.length === 0);
  }
  async function retryPendingSlot(accountId, btn) {
    if (!accountId || slotPendingRetryInFlight.has(accountId)) return;
    slotPendingRetryInFlight.add(accountId);
    if (btn) { btn.disabled = true; btn.textContent = '처리 중...'; }
    try { await fetch('/api/slots/retry', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Slot-Manage': '1' }, body: JSON.stringify({ accountId }), signal: AbortSignal.timeout(8000) }); } catch (_) {}
    slotPendingRetryInFlight.delete(accountId);
    fetchStatus();
    await loadDurablePendingState();
  }
  async function loadDurablePendingState() {
    let data;
    try { const res = await fetch('/api/slots/status', { signal: AbortSignal.timeout(3000) }); data = await res.json(); } catch (_) { return; }
    if (!data || typeof data !== 'object') return;
    renderSlotPending(data);
    const active = data.activeLogin;
    if (active && active.slotId && !['success', 'failed', 'cancelled'].includes(active.state)) resumeActiveLogin(active);
  }
  function resumeActiveLogin(active) {
    if (!slotAddModal || !slotAddModal.classList.contains('hidden')) return;
    currentSlotId = active.slotId;
    const gen = ++slotAddGeneration;
    resetSlotAddModal();
    slotAddModal.classList.remove('hidden');
    if (btnAddSlot) btnAddSlot.disabled = true;
    pollSlotLogin(gen);
    slotPollTimer = setInterval(() => pollSlotLogin(gen), 1500);
  }

  /**
   * openSlotReloginModal(accountId): open add-modal in relogin mode.
   * Reuses the same modal flow (URL link, poll, cancel, close race, recovery)
   * but calls /api/slots/relogin/start with {accountId} instead of login/start.
   */
  async function openSlotReloginModal(accountId, expectedEmail = null) {
    if (!slotAddModal || !slotAddModal.classList.contains('hidden')) return;
    if (btnAddSlot) btnAddSlot.disabled = true;
    const gen = ++slotAddGeneration;

    // Set relogin title
    const slotAddTitle = document.getElementById('slot-add-title');
    if (slotAddTitle) slotAddTitle.textContent = `${accountId} 다시 로그인`;

    resetSlotAddModal();

    const exp = expectedEmail || (typeof identitiesMap !== 'undefined' && identitiesMap ? identitiesMap[accountId]?.expectedEmail : null) || null;
    let hintEl = document.getElementById('slot-relogin-hint');
    if (!hintEl && typeof document !== 'undefined' && typeof document.createElement === 'function' && slotAddModal) {
      hintEl = document.createElement('div');
      hintEl.id = 'slot-relogin-hint';
      hintEl.className = 'slot-relogin-hint hidden';
      const modalBody = slotAddModal.querySelector ? slotAddModal.querySelector('.modal-body') : null;
      if (modalBody && typeof modalBody.insertBefore === 'function') {
        modalBody.insertBefore(hintEl, modalBody.firstChild);
      }
    }
    if (hintEl) {
      if (exp) {
        hintEl.textContent = `이 계정으로 로그인하세요: ${exp}`;
        hintEl.classList.remove('hidden');
      } else {
        hintEl.classList.add('hidden');
      }
    }

    slotAddModal.classList.remove('hidden');

    try {
      const res = await fetch('/api/slots/relogin/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Slot-Manage': '1' },
        body: JSON.stringify({ accountId }),
        signal: AbortSignal.timeout(5000),
      });
      const data = await res.json().catch(() => null);
      if (gen !== slotAddGeneration) { if (data && data.ok && data.slotId) cancelSlotSession(data.slotId); return; }
      if (!res.ok || !data || !data.ok) {
        slotAddState.classList.add('hidden');
        slotAddError.textContent = `재로그인 시작 실패: ${data && data.error ? data.error : `HTTP ${res.status}`}`;
        slotAddError.classList.remove('hidden');
        return;
      }
      currentSlotId = data.slotId;
      pollSlotLogin(gen);
      slotPollTimer = setInterval(() => pollSlotLogin(gen), 1500);
    } catch (err) {
      if (gen !== slotAddGeneration) return;
      slotAddState.classList.add('hidden');
      slotAddError.textContent = `네트워크 오류: ${err.message}`;
      slotAddError.classList.remove('hidden');
    }
  }

  if (btnAddSlot) btnAddSlot.addEventListener('click', openSlotAddModal);
  if (slotAddBtnCancel) slotAddBtnCancel.addEventListener('click', closeSlotAddModal);
  if (slotAddBtnClose) slotAddBtnClose.addEventListener('click', closeSlotAddModal);

  if (slotRemoveBtnCancel) slotRemoveBtnCancel.addEventListener('click', closeSlotRemoveModal);
  if (slotRemoveBtnClose) slotRemoveBtnClose.addEventListener('click', closeSlotRemoveModal);
  if (slotRemoveBtnConfirm) slotRemoveBtnConfirm.addEventListener('click', confirmSlotRemove);

  container.addEventListener('click', e => {
    const removeBtn = e.target.closest('.btn-remove-slot');
    if (removeBtn) {
      const slotAccountId = removeBtn.getAttribute('data-slot-accountid');
      if (slotAccountId) openSlotRemoveModal(slotAccountId);
    }
    const reloginBtn = e.target.closest('.btn-relogin-slot');
    if (reloginBtn) {
      const reloginAccountId = reloginBtn.getAttribute('data-relogin-accountid');
      const expectedEmail = reloginBtn.getAttribute('data-expected-email') || null;
      if (reloginAccountId) openSlotReloginModal(reloginAccountId, expectedEmail);
    }
  });
  if (slotPendingList) slotPendingList.addEventListener('click', e => { const btn = e.target.closest('.btn-slot-retry'); if (btn) retryPendingSlot(btn.getAttribute('data-account-id'), btn); });
  // Initial fetch and 10s auto-refresh
  fetchStatus();
  loadDurablePendingState();
  setInterval(fetchStatus, 10000);
});
