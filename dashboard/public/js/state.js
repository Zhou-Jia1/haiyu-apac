/* ═══════════════════════════════════════════════════════════════
   OpenClaw Terminal · State Manager v2.0
   Centralized global state — replaces scattered global variables
   ═══════════════════════════════════════════════════════════════ */

const AppState = (() => {
  const state = {
    latest: null,                 // last loaded stock data
    marketHubMode: 'fusion',      // current mode: fusion | cn | hk | jp | kr
    strategyLabPayload: null,
    strategyLabFocus: null,

    openClawStream: null,
    openClawSettingsCache: null,
    openClawStreamMeta: { connected: false, lastEventAt: null, error: null },

    marketHubStream: null,
    marketHubStreamMeta: { connected: false, lastEventAt: null, error: null },
    marketHubStreamSeq: 0,
    marketHubOverviewSeq: 0,
    marketHubLastByMode: {},

    alertSeen: new Set(),
    alertItems: [],
    checklistItems: [],
    alertCooldownMs: 10 * 60 * 1000,
    lastAlertAt: {},
    signalState: {},

    toastTimer: null,
  };

  function get(key) { return state[key]; }
  function set(key, val) { state[key] = val; }
  function mode() { return state.marketHubMode; }
  function setMode(m) { state.marketHubMode = m; }

  /** Shorthand: query param builder */
  function withMode(url) {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}mode=${encodeURIComponent(state.marketHubMode)}`;
  }

  function modeBody(extra = {}) {
    return JSON.stringify({ ...extra, mode: state.marketHubMode });
  }

  return { state, get, set, mode, setMode, withMode, modeBody };
})();
