/* ═══════════════════════════════════════════════════════════════
   OpenClaw Terminal · Streams Module v2.1
   SSE (Server-Sent Events) connection management + Alert Push
   ═══════════════════════════════════════════════════════════════ */

const Streams = (() => {
  let marketHubPollTimer = null;
  const _alertDedupe = new Map(); // key → timestamp

  function startMarketHubPoller() {
    if (marketHubPollTimer) clearInterval(marketHubPollTimer);
    marketHubPollTimer = setInterval(() => {
      try {
        const meta = AppState.get('marketHubStreamMeta') || {};
        if (!meta.connected && typeof MarketHub !== 'undefined') {
          MarketHub.loadOverview(false);
        }
      } catch {}
    }, 12000);
  }

  /* ── Alert Toast System ──────────────────────────────────────── */
  function ensureToastContainer() {
    let c = document.getElementById('alertToastContainer');
    if (!c) {
      c = document.createElement('div');
      c.id = 'alertToastContainer';
      c.className = 'alert-toast-container';
      document.body.appendChild(c);
    }
    return c;
  }

  function showAlertToast(alert) {
    // Dedupe: same alert within 30 minutes
    const dedupKey = alert.id || `${alert.type}:${alert.code}`;
    const now = Date.now();
    const lastShown = _alertDedupe.get(dedupKey) || 0;
    if (now - lastShown < 30 * 60 * 1000) return;
    _alertDedupe.set(dedupKey, now);

    // Clean old dedup entries
    for (const [k, t] of _alertDedupe) {
      if (now - t > 60 * 60 * 1000) _alertDedupe.delete(k);
    }

    const container = ensureToastContainer();
    const severityInput = String(alert?.severity || 'info').trim().toLowerCase();
    const severity = ['critical', 'high', 'warning', 'info'].includes(severityInput) ? severityInput : 'info';
    const severityEmoji = severity === 'critical' ? '🔴' : severity === 'high' ? '🟠' : severity === 'warning' ? '🟡' : '🔵';
    const titleText = String(alert?.title || '告警').slice(0, 240);
    const detailText = String(alert?.detail || '').slice(0, 1000);

    const toast = document.createElement('div');
    toast.className = `alert-toast alert-toast--${severity === 'high' ? 'critical' : severity}`;
    toast.style.position = 'relative';
    toast.setAttribute('role', severity === 'critical' || severity === 'high' ? 'alert' : 'status');
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'alert-toast-close';
    closeButton.setAttribute('aria-label', '关闭告警');
    closeButton.textContent = '×';
    closeButton.addEventListener('click', () => toast.remove());
    const title = document.createElement('div');
    title.className = 'alert-toast-title';
    title.textContent = `${severityEmoji} ${titleText}`;
    const detail = document.createElement('div');
    detail.className = 'alert-toast-detail';
    detail.textContent = detailText;
    toast.append(closeButton, title, detail);
    container.appendChild(toast);

    // Auto dismiss
    setTimeout(() => { if (toast.parentElement) toast.remove(); }, severity === 'critical' ? 15000 : 8000);

    // Desktop notification
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(`${severityEmoji} ${titleText}`, {
          body: detailText,
          tag: dedupKey,
          requireInteraction: severity === 'critical'
        });
      } catch {}
    }
  }

  function requestNotificationPermission() {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  }

  /* ── Market Hub SSE ─────────────────────────────────────────── */
  function initMarketHubStream() {
    const existing = AppState.get('marketHubStream');
    if (existing) { existing.close(); AppState.set('marketHubStream', null); }
    const meta = AppState.get('marketHubStreamMeta');
    meta.connected = false; meta.error = null;
    const mode = AppState.mode();
    const seq = Number(AppState.get('marketHubStreamSeq') || 0) + 1;
    AppState.set('marketHubStreamSeq', seq);
    const es = new EventSource(`/api/market-hub/stream?mode=${encodeURIComponent(mode)}`);
    AppState.set('marketHubStream', es);

    es.onopen = () => {
      if (seq !== AppState.get('marketHubStreamSeq')) return;
      meta.connected = true;
      meta.error = null;
    };
    es.onmessage = evt => {
      try {
        if (seq !== AppState.get('marketHubStreamSeq')) return;
        const data = JSON.parse(evt.data);
        const payloadMode = String(data?.payload?.mode || data?.mode || mode).trim().toLowerCase();
        if (payloadMode !== AppState.mode()) return;
        meta.lastEventAt = new Date().toISOString();

        // Handle alert events
        if (data.type === 'alert' && data.alert) {
          showAlertToast(data.alert);
        }
        // Handle alerts array in payload
        if (data.payload?.alerts?.active) {
          for (const a of data.payload.alerts.active) {
            if (a.isNew) showAlertToast(a);
          }
        }

        if (data.payload) MarketHub.applyPayload(data, { mode: payloadMode, source: 'stream' });
      } catch (e) { meta.error = e.message; }
    };
    es.onerror = () => {
      if (seq !== AppState.get('marketHubStreamSeq')) return;
      meta.connected = false; meta.error = 'stream disconnected';
      es.close();
      AppState.set('marketHubStream', null);
      setTimeout(() => {
        if (seq === AppState.get('marketHubStreamSeq')) initMarketHubStream();
      }, 4000);
    };
  }

  /* ── OpenClaw SSE ───────────────────────────────────────────── */
  function initOpenClawStream() {
    const existing = AppState.get('openClawStream');
    if (existing) { existing.close(); AppState.set('openClawStream', null); }
    const meta = AppState.get('openClawStreamMeta');
    meta.connected = false; meta.error = null;
    const es = new EventSource('/api/openclaw/stream');
    AppState.set('openClawStream', es);

    es.onopen = () => { meta.connected = true; meta.error = null; };
    es.onmessage = evt => {
      try {
        const data = JSON.parse(evt.data);
        meta.lastEventAt = new Date().toISOString();
        if (typeof OpenClaw !== 'undefined') OpenClaw.applyPayload(data);
      } catch (e) { meta.error = e.message; }
    };
    es.onerror = () => {
      meta.connected = false; meta.error = 'stream disconnected';
      es.close();
      AppState.set('openClawStream', null);
      setTimeout(() => initOpenClawStream(), 5000);
    };
  }

  function init() {
    initMarketHubStream();
    startMarketHubPoller();
    initOpenClawStream();
    requestNotificationPermission();
  }

  function reconnectMarketHub() { initMarketHubStream(true); }

  return { init, initMarketHubStream, initOpenClawStream, reconnectMarketHub, showAlertToast };
})();
