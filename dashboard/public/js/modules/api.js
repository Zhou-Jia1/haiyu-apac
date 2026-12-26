/* ═══════════════════════════════════════════════════════════════
   OpenClaw Terminal · API Layer v2.0
   Unified fetch wrappers for all backend routes
   ═══════════════════════════════════════════════════════════════ */

const API = (() => {
  const JSON_HEADERS = { 'Content-Type': 'application/json' };
  const NETWORK_RETRY_RE = /(failed to fetch|networkerror|load failed)/i;
  const RETRY_DELAY_MS = 260;

  async function parseResponse(response) {
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const isJson = contentType.includes('application/json');
    if (isJson) {
      try {
        return await response.json();
      } catch {
        return null;
      }
    }
    try {
      const text = await response.text();
      return { ok: response.ok, text };
    } catch {
      return null;
    }
  }

  function errorPayload(response, payload, fallback = '请求失败') {
    const detail = payload?.error;
    const message = typeof detail === 'string'
      ? detail
      : detail?.message || payload?.message || `${fallback} (${response.status} ${response.statusText})`;
    return {
      ok: false,
      error: String(message),
      errorCode: typeof detail === 'object' ? String(detail?.code || '') : '',
      retryable: typeof detail === 'object' ? !!detail?.retryable : false,
      outcomeUnknown: typeof detail === 'object' ? !!detail?.outcomeUnknown : false,
      remediation: typeof detail === 'object' ? String(detail?.remediation || '') : '',
      currentEtag: typeof detail === 'object' ? String(detail?.currentEtag || '') : '',
      recoverUrl: typeof detail === 'object' ? String(detail?.recoverUrl || '') : '',
      executionId: typeof detail === 'object' ? String(detail?.executionId || '') : '',
      requestId: String(detail?.requestId || payload?.requestId || response.headers.get('x-request-id') || '')
    };
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function requestWithRetry(url, {
    method = 'GET',
    body,
    headers,
    timeoutMs = 10000,
    timeoutError = '请求超时',
    errorFallback = '请求失败',
    retries = 1
  } = {}) {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const controller = new AbortController();
      const id = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(url, {
          method,
          headers,
          body,
          signal: controller.signal
        });
        clearTimeout(id);
        const payload = await parseResponse(response);
        if (!response.ok) return errorPayload(response, payload, errorFallback);
        return payload || { ok: true };
      } catch (e) {
        clearTimeout(id);
        if (e.name === 'AbortError') return {
          ok: false,
          error: timeoutError,
          errorCode: 'TIMEOUT',
          retryable: false,
          outcomeUnknown: method !== 'GET'
        };
        const msg = String(e?.message || e || '网络错误');
        const canRetry = attempt < retries && NETWORK_RETRY_RE.test(msg);
        if (canRetry) {
          await sleep(RETRY_DELAY_MS * (attempt + 1));
          continue;
        }
        return {
          ok: false,
          error: msg,
          errorCode: 'NETWORK_ERROR',
          retryable: false,
          outcomeUnknown: method !== 'GET'
        };
      }
    }
    return { ok: false, error: '请求失败' };
  }

  async function get(url, timeoutMs = 10000) {
    return requestWithRetry(url, {
      method: 'GET',
      timeoutMs,
      timeoutError: '请求超时 (可能在等待外部数据源)',
      errorFallback: '请求失败',
      retries: 1
    });
  }

  async function post(url, body = {}, timeoutMs = 15000, options = {}) {
    const config = typeof timeoutMs === 'object' && timeoutMs !== null ? timeoutMs : options;
    const effectiveTimeout = typeof timeoutMs === 'number' ? timeoutMs : Number(config.timeoutMs || 15000);
    return requestWithRetry(url, {
      method: 'POST',
      headers: { ...JSON_HEADERS, ...(config.headers || {}) },
      body: JSON.stringify(body),
      timeoutMs: effectiveTimeout,
      timeoutError: config.timeoutError || '执行超时；服务器结果可能未知，请先刷新状态再决定是否重试',
      errorFallback: '执行失败',
      retries: Number.isInteger(config.retries) ? Math.max(0, config.retries) : 0
    });
  }

  async function del(url, timeoutMs = 10000) {
    return requestWithRetry(url, {
      method: 'DELETE',
      timeoutMs,
      timeoutError: '请求超时',
      errorFallback: '删除失败',
      retries: 0
    });
  }

  function openDownload(url) {
    window.open(url, '_blank');
    return Promise.resolve({ ok: true });
  }

  /* ── Stock Data ───────────────────────────────────────────── */
  function stockData(code) { return get(`/api/stock/${encodeURIComponent(code)}`, 18000); }

  /* ── Market Hub ───────────────────────────────────────────── */
  function marketOverview(mode, force = false, asOf = '') {
    const replay = String(asOf || '').trim();
    return get(`/api/market-hub/overview?mode=${enc(mode)}${force ? '&force=1' : ''}${replay ? `&asOf=${enc(replay)}` : ''}`, 45000);
  }
  function tdxParse(text, mode = 'fusion') {
    return post('/api/tdx/parse', { text, mode }, 12000);
  }
  function tdxBacktest(payload) {
    return post('/api/tdx/backtest', payload, 65000);
  }
  function tdxScan(payload) {
    return post('/api/tdx/scan', payload, 45000);
  }
  function marketReport(mode) { return post('/api/market-hub/report/run', { mode }); }
  function paperOrderPreview(mode, order = {}, clientOrderId = '') {
    const orderId = String(clientOrderId || '').trim();
    if (orderId.length < 8) return Promise.resolve({ ok: false, error: '订单幂等键无效', errorCode: 'INVALID_ARGUMENT', retryable: false });
    return post('/api/paper/orders/preview', {
      mode,
      symbol: order.symbol,
      side: order.side,
      budget: order.budget,
      shares: order.shares,
      note: order.note || 'desktop-ui'
    }, 15000, {
      retries: 0,
      headers: { 'Idempotency-Key': orderId }
    });
  }
  function paperOrderConfirm(confirmationToken, expectedAccountVersion) {
    return post('/api/paper/orders/confirm', { confirmationToken, expectedAccountVersion }, 15000, { retries: 0 });
  }
  function paperOrderByClientId(mode, clientOrderId) {
    return get(`/api/paper/orders/by-client-id/${enc(clientOrderId)}?mode=${enc(mode)}`, 10000);
  }
  function paperAccount(mode) {
    return get(`/api/paper/accounts/${enc(mode)}`, 10000);
  }
  function paperValuation(mode) {
    return post(`/api/paper/accounts/${enc(mode)}/valuations`, {}, 30000, { retries: 0 });
  }
  let decisionCsrfToken = '';
  async function decisionSession() {
    if (decisionCsrfToken) return { ok: true, data: { csrfToken: decisionCsrfToken } };
    const result = await get('/api/decision/session', 10000);
    if (result.ok && result.data?.csrfToken) decisionCsrfToken = String(result.data.csrfToken);
    return result;
  }
  function decisionEntityEtag(entity) {
    return entity?.id && Number.isSafeInteger(Number(entity.version))
      ? `W/"${entity.id}:${Number(entity.version)}"`
      : '';
  }
  async function decisionMutation(url, body, { idempotencyKey, etag = '', method = 'POST', timeoutMs = 30000 } = {}) {
    const session = await decisionSession();
    if (!session.ok) return session;
    const key = String(idempotencyKey || '').trim();
    if (key.length < 8) return { ok: false, error: '决策命令幂等键无效', errorCode: 'INVALID_ARGUMENT' };
    return requestWithRetry(url, {
      method,
      headers: {
        ...JSON_HEADERS,
        'Idempotency-Key': key,
        'X-CSRF-Token': decisionCsrfToken,
        ...(etag ? { 'If-Match': etag } : {})
      },
      body: JSON.stringify(body || {}),
      timeoutMs,
      timeoutError: '决策命令响应超时；请刷新驾驶舱核验事实，不要重复确认',
      errorFallback: '决策命令失败',
      retries: 0
    });
  }
  function decisionCreateWorkflow(mode, planId = '') {
    return decisionMutation('/api/decision/cockpit/workflows', {
      mode,
      ...(planId ? { planId } : {})
    }, { idempotencyKey: `cockpit-${mode}-${Date.now().toString(36)}` });
  }
  function decisionCockpit(mode, workflowId = '', planId = '') {
    const query = new URLSearchParams({ mode });
    if (workflowId) query.set('workflowId', workflowId);
    if (planId) query.set('planId', planId);
    return get(`/api/decision/cockpit?${query.toString()}`, 30000);
  }
  function decisionCommand({ commandId, workflowId, type, targetId = '', payload = {}, entity = null }) {
    return decisionMutation('/api/decision/cockpit/commands', {
      commandId, workflowId, type,
      ...(targetId ? { targetId } : {}),
      payload
    }, { idempotencyKey: commandId, etag: decisionEntityEtag(entity), timeoutMs: 45000 });
  }
  function decisionRecover({ commandId, workflowId, execution, action }) {
    return decisionMutation(`/api/decision/cockpit/executions/${enc(execution?.id)}/recover`, {
      action, workflowId, commandId
    }, { idempotencyKey: commandId, etag: decisionEntityEtag(execution), timeoutMs: 30000 });
  }
  function tdxSync(mode) { return post('/api/market-hub/connector/tdx/sync', { mode }); }
  function tdxConnectorFiles() { return get('/api/market-hub/connector/tdx/files', 15000); }
  function tdxConnectorImport(mode, payload = {}) {
    return post('/api/market-hub/connector/tdx/import', { mode, ...payload }, 30000);
  }
  function exportExecutionReport(mode, asOf = '') {
    const replay = String(asOf || '').trim();
    return openDownload(`/api/market-hub/execution/report.txt?mode=${enc(mode)}${replay ? `&asOf=${enc(replay)}` : ''}`);
  }
  function exportClientBrief(mode, asOf = '') {
    const replay = String(asOf || '').trim();
    return openDownload(`/api/market-hub/client-brief.txt?mode=${enc(mode)}${replay ? `&asOf=${enc(replay)}` : ''}`);
  }
  function archiveClientBrief(mode) {
    return post('/api/market-hub/client-brief/archive', { mode });
  }
  function archiveNightlyPackage(mode) {
    return post('/api/market-hub/nightly-package/archive', { mode });
  }

  /* ── Strategy Lab ─────────────────────────────────────────── */
  function strategyLabSummary(mode, force = false, asOf = '') {
    const replay = String(asOf || '').trim();
    return get(`/api/market-hub/strategy/summary?mode=${enc(mode)}${force ? '&force=1' : ''}${replay ? `&asOf=${enc(replay)}` : ''}`, 70000);
  }
  function strategyTdx(mode) {
    return get(`/api/market-hub/strategy/tdx?mode=${enc(mode)}`, 15000);
  }
  function saveStrategyTdx(mode, payload) {
    return post('/api/market-hub/strategy/tdx', { mode, ...payload }, 70000);
  }
  function syncStrategyTdx(mode) {
    return post('/api/market-hub/strategy/tdx/sync', { mode }, 30000);
  }
  function clearStrategyTdx(mode, asOf = '') {
    const replay = String(asOf || '').trim();
    return del(`/api/market-hub/strategy/tdx?mode=${enc(mode)}${replay ? `&asOf=${enc(replay)}` : ''}`, 20000);
  }
  function exportStrategyPack(mode, asOf = '') {
    const replay = String(asOf || '').trim();
    return openDownload(`/api/market-hub/strategy/export.txt?mode=${enc(mode)}${replay ? `&asOf=${enc(replay)}` : ''}`);
  }

  /* ── Simulator ────────────────────────────────────────────── */
  function simSummary(mode, asOf = '') {
    const replay = String(asOf || '').trim();
    return get(`/api/sim/summary?mode=${enc(mode)}${replay ? `&asOf=${enc(replay)}` : ''}`);
  }
  function simGoals(mode, goals) {
    return post('/api/sim/config', {
      mode,
      dailyPct: goals?.dailyPct,
      monthlyPct: goals?.monthPct,
      dailyAmount: goals?.dailyAmt
    });
  }
  function simAuto(mode, cfg) { return post('/api/sim/auto', { mode, ...cfg }); }
  function simAutoNow(mode) { return post('/api/sim/auto/run', { mode }); }
  function closeReviewNow(mode) { return post('/api/close-review/run', { mode }); }
  function simLog(mode, type, text) { return post('/api/sim/log', { mode, type, text }); }
  function candidates(mode, filter = '', asOf = '') {
    const tag = filter && filter !== 'all' ? `&filter=${enc(filter)}` : '';
    const replay = String(asOf || '').trim();
    return get(`/api/market/candidates?mode=${enc(mode)}${tag}${replay ? `&asOf=${enc(replay)}` : ''}`);
  }
  function simPlan(mode) { return get(`/api/sim/plan?mode=${enc(mode)}`); }
  function addPlan(mode, item) { return post('/api/sim/plan', { mode, ...item }); }
  function removePlan(mode, code) { return del(`/api/sim/plan/${enc(code)}?mode=${enc(mode)}`); }

  /* ── Watchlist ────────────────────────────────────────────── */
  function watchlist(mode, sort = 'default') { return get(`/api/watchlist?mode=${enc(mode)}&sort=${enc(sort)}`, 25000); }
  function addWatch(mode, code, group) { return post('/api/watchlist', { mode, code, group }); }
  function removeWatch(mode, code) { return del(`/api/watchlist/${enc(code)}?mode=${enc(mode)}`); }
  async function batchAddWatch(mode, codes, group) {
    const list = Array.isArray(codes) ? codes.filter(Boolean) : [];
    for (const code of list) {
      const ret = await addWatch(mode, code, group);
      if (!ret.ok) return ret;
    }
    return { ok: true };
  }
  function cleanupWatch(mode) { return post('/api/watchlist/cleanup', { mode }); }
  function watchNews(mode) { return get(`/api/news/watchlist?mode=${enc(mode)}`, 45000); }
  function watchlistExport(mode) { return get(`/api/watchlist/export?mode=${enc(mode)}`); }
  function watchlistImport(mode, payload) { return post('/api/watchlist/import', { mode, ...payload }); }

  /* ── Review ───────────────────────────────────────────────── */
  function reviews(mode, opts = {}) {
    let url = `/api/review?mode=${enc(mode)}`;
    if (opts.tag) url += `&tag=${enc(opts.tag)}`;
    if (opts.code) url += `&code=${enc(opts.code)}`;
    if (opts.days) url += `&days=${opts.days}`;
    if (opts.asOf) url += `&asOf=${enc(opts.asOf)}`;
    return get(url);
  }
  function addReview(mode, data) { return post('/api/review', { mode, ...data }); }

  /* ── Risk ─────────────────────────────────────────────────── */
  function riskConfig(mode, asOf = '') {
    const replay = String(asOf || '').trim();
    return get(`/api/risk?mode=${enc(mode)}${replay ? `&asOf=${enc(replay)}` : ''}`);
  }
  function saveRisk(mode, cfg) { return post('/api/risk', { marketMode: mode, ...cfg }); }

  /* ── Evolution ────────────────────────────────────────────── */
  function evolution(mode) { return get(`/api/evolution?mode=${enc(mode)}`); }
  function saveRuleVersion(mode, version) { return post('/api/evolution/rule-version', { mode, version }); }
  function addImprovement(mode, text) { return post('/api/evolution/improvement', { mode, text }); }
  function addLearning(mode, text) { return post('/api/evolution/log', { mode, text }); }

  /* ── Signals ──────────────────────────────────────────────── */
  function nowPicks(mode, asOf = '') {
    const replay = String(asOf || '').trim();
    return get(`/api/recommendations/now?mode=${enc(mode)}${replay ? `&asOf=${enc(replay)}` : ''}`);
  }
  function dailyPicks(mode, force = false) {
    return get(`/api/recommendations/daily?mode=${enc(mode)}${force ? '&force=1' : ''}`, 25000);
  }
  function runDailyPicks(mode) { return post('/api/recommendations/daily/run', { mode }, 30000); }

  /* ── Opinion / Notes ──────────────────────────────────────── */
  function opinion() { return get('/api/opinion'); }
  function postOpinion(text, from) { return post('/api/opinion', { text, from }); }
  function notes() { return get('/api/notes'); }
  function postNote(text, from) { return post('/api/notes', { text, from }); }

  /* ── OpenClaw ─────────────────────────────────────────────── */
  function openclawStatus(fast = false) {
    return get(`/api/openclaw/status${fast ? '?fast=1' : ''}`, fast ? 8000 : 45000);
  }
  function openclawSettings() { return get('/api/openclaw/settings'); }
  function detectLocalOpenclaw(body = {}) { return post('/api/openclaw/local/detect', body, 20000); }
  function connectLocalOpenclaw(body = {}) { return post('/api/openclaw/local/connect', body, 70000); }
  function saveOpenclawSettings(cfg) { return post('/api/openclaw/settings', cfg); }
  function testConnectivity() { return post('/api/openclaw/settings/test'); }
  function openclawBrainStatus() { return get('/api/openclaw/brain/status', 15000); }
  function detectLocalOpenclawBrain(body = {}) { return post('/api/openclaw/brain/detect-local', body, 15000); }
  function connectLocalOpenclawBrain(body = {}) { return post('/api/openclaw/brain/connect-local', body, 25000); }
  function testOpenclawBrain(body = {}) { return post('/api/openclaw/brain/test', body, 25000); }
  function runOpenclawBrain(body = {}) { return post('/api/openclaw/brain/run', body, 90000); }
  function openclawBrainAutopilot() { return get('/api/openclaw/brain/autopilot', 15000); }
  function saveOpenclawBrainAutopilot(body = {}) { return post('/api/openclaw/brain/autopilot', body, 20000); }
  function runOpenclawBrainAutopilot(body = {}) { return post('/api/openclaw/brain/autopilot/run', body, 90000); }
  function stopOpenclawBrainAutopilot() { return post('/api/openclaw/brain/autopilot/stop', {}, 15000); }
  function openclawSnapshot(body) { return post('/api/openclaw/market/snapshot', body); }
  function openclawHeadlines(body) { return post('/api/openclaw/news/headlines', body); }
  function openclawIdeaReview(body) { return post('/api/openclaw/agent/run', { task: 'idea-review', ...body }); }
  function openclawClosePackage(body) { return post('/api/openclaw/report/close', body); }

  /* ── Alerts & Ops ─────────────────────────────────────────── */
  function opsStatus() { return get('/api/openclaw/ops/status', 45000); }
  function marketHubAlerts(mode, asOf = '') {
    const replay = String(asOf || '').trim();
    return get(`/api/market-hub/alerts?mode=${enc(mode)}${replay ? `&asOf=${enc(replay)}` : ''}`, 20000);
  }
  function alertRules(mode) { return marketHubAlerts(mode); }
  function alertAck(mode, id) { return post('/api/market-hub/alerts/ack', { mode, id }, 20000); }
  function alertAction(mode, id, action) { return post('/api/market-hub/alerts/action', { mode, id, action }, 30000); }

  function enc(v) { return encodeURIComponent(v); }

  return {
    get, post, del,
    stockData,
    marketOverview, tdxParse, tdxBacktest, tdxScan, marketReport, paperOrderPreview, paperOrderConfirm, paperOrderByClientId, paperAccount, paperValuation,
    decisionSession, decisionCreateWorkflow, decisionCockpit, decisionCommand, decisionRecover, decisionEntityEtag,
    tdxSync, tdxConnectorFiles, tdxConnectorImport,
    exportExecutionReport, exportClientBrief, archiveClientBrief, archiveNightlyPackage,
    strategyLabSummary, strategyTdx, saveStrategyTdx, syncStrategyTdx, clearStrategyTdx, exportStrategyPack,
    simSummary, simGoals, simAuto, simAutoNow, closeReviewNow, simLog,
    candidates, simPlan, addPlan, removePlan,
    watchlist, addWatch, removeWatch, batchAddWatch, cleanupWatch, watchNews, watchlistExport, watchlistImport,
    reviews, addReview,
    riskConfig, saveRisk,
    evolution, saveRuleVersion, addImprovement, addLearning,
    nowPicks, dailyPicks, runDailyPicks,
    opinion, postOpinion, notes, postNote,
    openclawStatus, openclawSettings, detectLocalOpenclaw, connectLocalOpenclaw, saveOpenclawSettings, testConnectivity,
    openclawBrainStatus, detectLocalOpenclawBrain, connectLocalOpenclawBrain, testOpenclawBrain, runOpenclawBrain, openclawBrainAutopilot, saveOpenclawBrainAutopilot, runOpenclawBrainAutopilot, stopOpenclawBrainAutopilot,
    openclawSnapshot, openclawHeadlines, openclawIdeaReview, openclawClosePackage,
    opsStatus, marketHubAlerts, alertRules, alertAck, alertAction
  };
})();
