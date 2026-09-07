document.addEventListener('DOMContentLoaded', () => {
  const container = document.getElementById('account-cards-container');
  const currentRoutingEl = document.getElementById('current-routing');
  const switchThresholdEl = document.getElementById('switch-threshold');
  const lastUpdatedEl = document.getElementById('last-updated');
  const connectionStatusEl = document.getElementById('connection-status');
  const globalErrorBanner = document.getElementById('global-error-banner');
  const globalErrorText = document.getElementById('global-error-text');
  const btnRefresh = document.getElementById('btn-refresh');

  let currentData = null;

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async function fetchStatus() {
    btnRefresh.disabled = true;
    const icon = btnRefresh.querySelector('.icon-spin');
    if (icon) icon.classList.add('spinning');

    try {
      const response = await fetch('/api/status');
      if (!response.ok) {
        throw new Error(`HTTP Error ${response.status}`);
      }
      const data = await response.json();
      currentData = data;
      render(data);
    } catch (err) {
      showError(`Failed to fetch status: ${err.message}`);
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
    if (!resetTimeStr) return 'No reset scheduled';
    try {
      const resetDate = new Date(resetTimeStr);
      const now = new Date();
      const diffMs = resetDate - now;
      if (isNaN(diffMs)) return 'No reset scheduled';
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
      return 'No reset scheduled';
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
      showError(data.error || 'Upstream error response');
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
                <span class="quota-label">5-Hour Quota</span>
                <span class="quota-val">${u5h !== null ? escapeHtml(u5h.toFixed(1) + '%') : 'N/A'}</span>
              </div>
              <div class="progress-bar-container">
                <div class="progress-bar-fill ${escapeHtml(u5hClass)}" style="width: ${u5hPct}%;"></div>
              </div>
              <div class="quota-countdown">${u5hCountdown}</div>
            </div>

            <div class="quota-item">
              <div class="quota-header">
                <span class="quota-label">7-Day Quota</span>
                <span class="quota-val">${u7d !== null ? escapeHtml(u7d.toFixed(1) + '%') : 'N/A'}</span>
              </div>
              <div class="progress-bar-container">
                <div class="progress-bar-fill ${escapeHtml(u7dClass)}" style="width: ${u7dPct}%;"></div>
              </div>
              <div class="quota-countdown">${u7dCountdown}</div>
            </div>
          </div>
        `;
      }

      const safeName = escapeHtml(acc.name);
      const safeStatus = escapeHtml(acc.status);
      const safePriority = escapeHtml(acc.priority);

      return `
        <div class="account-card ${isRouted ? 'routed' : ''}">
          <div class="card-header">
            <div class="account-title-group">
              <div class="account-name">${safeName}</div>
              ${isRouted ? '<span class="routing-indicator">● ACTIVE ROUTE</span>' : ''}
            </div>
            <span class="badge ${escapeHtml(statusBadgeClass)}">${safeStatus} (P${safePriority})</span>
          </div>
          ${quotaContent}
        </div>
      `;
    }).join('');
  }

  btnRefresh.addEventListener('click', fetchStatus);

  // Initial fetch and 10s auto-refresh
  fetchStatus();
  setInterval(fetchStatus, 10000);
});
