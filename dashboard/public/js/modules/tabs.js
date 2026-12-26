/* ═══════════════════════════════════════════════════════════════
   OpenClaw Terminal · Tabs Module v2.0
   Smaller tab modules: watchlist, signals, review, risk, evolution
   Combined into one file for simpler loading
   ═══════════════════════════════════════════════════════════════ */

/* ── Macro Desk ──────────────────────────────────────────────── */
const MacroDesk = (() => {
  function normalizeReplayDate(value = '') {
    const text = String(value || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  }

  function replayInputEl() {
    return document.getElementById('macroDeskAsOf');
  }

  function currentReplayAsOf() {
    const fromInput = normalizeReplayDate(replayInputEl()?.value || '');
    if (fromInput) {
      AppState.set('macroDeskAsOf', fromInput);
      return fromInput;
    }
    return normalizeReplayDate(AppState.get('macroDeskAsOf') || '');
  }

  function syncReplayInput(value = '') {
    const normalized = normalizeReplayDate(value);
    const el = replayInputEl();
    if (el && !el.matches(':focus')) el.value = normalized;
    AppState.set('macroDeskAsOf', normalized);
    return normalized;
  }

  function signedText(value, digits = 2, suffix = '') {
    const n = Number(value);
    if (!Number.isFinite(n)) return '-';
    return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}${suffix}`;
  }

  function sparkline(points = [], limit = 24) {
    const values = (Array.isArray(points) ? points : [])
      .map(item => Number(item?.value))
      .filter(value => Number.isFinite(value))
      .slice(-Math.max(8, Number(limit || 24)));
    if (values.length < 2) return '····';
    const levels = '▁▂▃▄▅▆▇█';
    const min = Math.min(...values);
    const max = Math.max(...values);
    if (max === min) return '▅'.repeat(Math.min(values.length, 12));
    return values.map(value => {
      const idx = Math.max(0, Math.min(levels.length - 1, Math.round(((value - min) / (max - min)) * (levels.length - 1))));
      return levels[idx];
    }).join('');
  }

  function renderAssetCards(items = []) {
    return items.length
      ? items.map(item => `<div class="t-card--mini mb-1">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
            <b>${escapeHtml(item.label || item.name || item.id || '-')}</b>
            <span class="${Number(item.change_pct || 0) >= 0 ? 'up' : 'down'}">${signedText(item.change_pct, 2, '%')}</span>
          </div>
          <div class="t-label mt-1">价格 ${item.price == null ? '-' : cn(item.price)} ｜ ${escapeHtml(sparkline(item.points || []))}</div>
          <div class="t-copy mt-1">${escapeHtml(item.note || item.category || '市场资产')}</div>
        </div>`).join('')
      : T.empty('暂无数据');
  }

  async function load(force = false) {
    const mode = AppState.mode();
    const asOf = currentReplayAsOf();
    const statusEl = document.getElementById('macroDeskStatus');
    if (statusEl) statusEl.textContent = asOf ? `历史回放 ${asOf}` : '实时模式';
    const hero = document.getElementById('macroDeskHero');
    if (hero) hero.innerHTML = '<div class="t-label">宏观资产模块加载中...</div>';
    const j = await API.marketOverview(mode, force, asOf);
    if (!j.ok) {
      if (statusEl) statusEl.textContent = `加载失败：${j.error}`;
      if (hero) hero.innerHTML = T.empty(`宏观资产加载失败：${j.error}`);
      return;
    }
    const p = j.payload || {};
    const macro = p.macro || {};
    const replay = p.replayContext || null;
    syncReplayInput(replay?.asOfDate || asOf);
    const assets = Array.isArray(macro.assets) ? macro.assets.filter(item => item && !item.error) : [];
    const inflation = Array.isArray(macro.inflation) ? macro.inflation : [];
    const riskAssets = assets.filter(item => ['risk', 'rate'].includes(item.category));
    const commodityAssets = assets.filter(item => ['metal', 'energy'].includes(item.category));
    const dxy = assets.find(item => item.id === 'dxy') || null;
    const vix = assets.find(item => item.id === 'vix') || null;
    const us10y = assets.find(item => item.id === 'us10y') || null;
    const cpi = inflation.find(item => item.id === 'cpi') || null;
    if (hero) hero.innerHTML = `
      ${T.sectionHead('宏观环境总览', replay?.enabled ? `历史 ${escapeHtml(replay.asOfDate || '-')}` : (macro.updatedAt ? new Date(macro.updatedAt).toLocaleTimeString() : '待更新'))}
      <div class="t-copy mt-1">${escapeHtml(macro.summary || '宏观资产暂未出现同向极端共振')}</div>
      <div class="t-label mt-1">${escapeHtml(marketModeLabel(mode))} 当前会把这块直接送进策略实验室的环境修正分。</div>
    `;
    const snapshotEl = document.getElementById('macroDeskSnapshot');
    if (snapshotEl) snapshotEl.innerHTML = `${T.sectionHead('核心快照')}${T.metricGrid([
      { label: '美元指数', value: dxy?.price == null ? '-' : cn(dxy.price), cls: Number(dxy?.change_pct || 0) >= 0 ? 'up' : 'down' },
      { label: 'VIX', value: vix?.price == null ? '-' : cn(vix.price), cls: Number(vix?.change_pct || 0) >= 0 ? 'down' : 'up' },
      { label: '美债10Y', value: us10y?.price == null ? '-' : `${fmt(us10y.price, 2)}%`, cls: Number(us10y?.change_pct || 0) >= 0 ? 'down' : 'up' },
      { label: '美国CPI同比', value: cpi?.value == null ? '-' : `${fmt(cpi.value, 2)}%`, cls: Number(cpi?.value || 0) >= 3 ? 'down' : 'up' }
    ])}`;
    const inflationEl = document.getElementById('macroDeskInflation');
    if (inflationEl) inflationEl.innerHTML = `${T.sectionHead('通胀 / 预期')}${inflation.length
      ? inflation.map(item => `<div class="t-card--mini mb-1"><b>${escapeHtml(item.label || '-')}</b><div class="t-label mt-1">${item.value == null ? '-' : `${signedText(item.value, 2)}${escapeHtml(item.unit || '')}`}${item.date ? ` ｜ ${escapeHtml(item.date)}` : ''}</div></div>`).join('')
      : T.empty('暂无通胀指标')}`;
    const riskEl = document.getElementById('macroDeskRiskAssets');
    if (riskEl) riskEl.innerHTML = `${T.sectionHead('美元 / 波动 / 利率')}${renderAssetCards(riskAssets)}`;
    const commodityEl = document.getElementById('macroDeskCommodityAssets');
    if (commodityEl) commodityEl.innerHTML = `${T.sectionHead('贵金属 / 能源 / 商品')}${renderAssetCards(commodityAssets)}`;
    const driversEl = document.getElementById('macroDeskDrivers');
    if (driversEl) driversEl.innerHTML = `${T.sectionHead('环境驱动')}${(macro.drivers || []).length
      ? (macro.drivers || []).map(item => `<div class="t-card--mini mb-1">${escapeHtml(item)}</div>`).join('')
      : T.empty('暂无环境驱动')}`;
    if (statusEl) statusEl.textContent = replay?.enabled ? `历史回放 ${replay.asOfDate || '-'}` : `已更新 ${new Date().toLocaleTimeString()}`;
  }

  async function clearReplay() {
    syncReplayInput('');
    const statusEl = document.getElementById('macroDeskStatus');
    if (statusEl) statusEl.textContent = '实时模式';
    await load();
  }

  return { load, clearReplay };
})();

/* ── Capital Flow Desk ───────────────────────────────────────── */
const CapitalFlowDesk = (() => {
  function normalizeReplayDate(value = '') {
    const text = String(value || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  }

  function replayInputEl() {
    return document.getElementById('capitalFlowAsOf');
  }

  function currentReplayAsOf() {
    const fromInput = normalizeReplayDate(replayInputEl()?.value || '');
    if (fromInput) {
      AppState.set('capitalFlowAsOf', fromInput);
      return fromInput;
    }
    return normalizeReplayDate(AppState.get('capitalFlowAsOf') || '');
  }

  function syncReplayInput(value = '') {
    const normalized = normalizeReplayDate(value);
    const el = replayInputEl();
    if (el && !el.matches(':focus')) el.value = normalized;
    AppState.set('capitalFlowAsOf', normalized);
    return normalized;
  }

  function signedText(value, digits = 2, suffix = '') {
    const n = Number(value);
    if (!Number.isFinite(n)) return '-';
    return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}${suffix}`;
  }

  function amountHuman(value, digits = 2) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '-';
    const abs = Math.abs(n);
    if (abs >= 1e8) return `${signedText(n / 1e8, digits, '亿')}`;
    if (abs >= 1e4) return `${signedText(n / 1e4, digits, '万')}`;
    return `${signedText(n, 0)}`;
  }

  function renderRows(rows = [], render) {
    return rows.length ? rows.map(render).join('') : T.empty('暂无数据');
  }

  async function load(force = false) {
    const asOf = currentReplayAsOf();
    const statusEl = document.getElementById('capitalFlowStatus');
    if (statusEl) statusEl.textContent = asOf ? `历史回放 ${asOf}` : '实时模式';
    const hero = document.getElementById('capitalFlowHero');
    if (hero) hero.innerHTML = '<div class="t-label">A股资金 / 股指期货模块加载中...</div>';
    const j = await API.marketOverview('cn', force, asOf);
    if (!j.ok) {
      if (statusEl) statusEl.textContent = `加载失败：${j.error}`;
      if (hero) hero.innerHTML = T.empty(`资金模块加载失败：${j.error}`);
      return;
    }
    const p = j.payload || {};
    const flow = p.capitalFlow || {};
    const replay = p.replayContext || null;
    const institution = flow.institution || {};
    const hotMoney = flow.hotMoney || {};
    const sectorFlow = flow.sectorFlow || {};
    const futures = flow.futures || {};
    const modeNote = AppState.mode() === 'cn'
      ? '当前就是沪深A视角。'
      : `当前系统模式为 ${marketModeLabel(AppState.mode())}，但本页固定展示沪深A资金链。`;
    syncReplayInput(replay?.asOfDate || asOf);
    if (hero) hero.innerHTML = `
      ${T.sectionHead('A股资金 / 期指总览', replay?.enabled ? `历史 ${escapeHtml(replay.asOfDate || '-')}` : (flow.tradeDate || '待更新'))}
      <div class="t-copy mt-1">${escapeHtml(flow.summary || '机构 / 游资 / 股指期货暂未形成单边共振')}</div>
      <div class="t-label mt-1">${escapeHtml(modeNote)}</div>
    `;
    const snapshotEl = document.getElementById('capitalFlowSnapshot');
    if (snapshotEl) snapshotEl.innerHTML = `${T.sectionHead('核心快照')}${T.metricGrid([
      { label: '机构买卖差', value: amountHuman(institution.netTotal), cls: Number(institution.netTotal || 0) >= 0 ? 'up' : 'down' },
      { label: '游资买卖差', value: amountHuman(hotMoney.netTotal), cls: Number(hotMoney.netTotal || 0) >= 0 ? 'up' : 'down' },
      { label: '板块主力净流入', value: amountHuman(sectorFlow.topSectorNetSum), cls: Number(sectorFlow.topSectorNetSum || 0) >= 0 ? 'up' : 'down' },
      { label: '期指净偏', value: futures.netBias == null ? '-' : cn(futures.netBias), cls: Number(futures.netBias || 0) >= 0 ? 'up' : 'down' }
    ])}`;
    const leadersEl = document.getElementById('capitalFlowLeaders');
    if (leadersEl) leadersEl.innerHTML = `${T.sectionHead('主力流入热区')}${renderRows(sectorFlow.leaders || [], item => `<div class="t-card--mini mb-1">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
          <b>${escapeHtml(item.name || '-')}</b>
          <span class="${Number(item.changePct || 0) >= 0 ? 'up' : 'down'}">${signedText(item.changePct, 2, '%')}</span>
        </div>
        <div class="t-label mt-1">主力 ${amountHuman(item.mainNetInflow)} ｜ 净占比 ${signedText(item.mainNetPct, 2, '%')}</div>
        <div class="t-copy mt-1">龙头 ${escapeHtml(item.leader || '-')} ${escapeHtml(item.leaderCode || '')}</div>
      </div>`)} `;
    const institutionEl = document.getElementById('capitalFlowInstitution');
    if (institutionEl) institutionEl.innerHTML = `${T.sectionHead('机构席位')}${renderRows(institution.topStocks || [], item => `<div class="t-card--mini mb-1">
        <b>${escapeHtml(item.code || '-')} ${escapeHtml(item.name || '')}</b>
        <div class="t-label mt-1">买 ${amountHuman(item.buyAmount)} ｜ 卖 ${amountHuman(item.sellAmount)} ｜ 净 ${amountHuman(item.netAmount)}</div>
        <div class="t-copy mt-1">${escapeHtml(item.reason || '龙虎榜')} ｜ 买席位 ${cn(item.buySeatCount || 0)} ｜ 卖席位 ${cn(item.sellSeatCount || 0)}</div>
      </div>`)} `;
    const hotMoneyEl = document.getElementById('capitalFlowHotMoney');
    if (hotMoneyEl) hotMoneyEl.innerHTML = `${T.sectionHead('活跃游资')}${renderRows(hotMoney.groups || [], item => `<div class="t-card--mini mb-1">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
          <b>${escapeHtml(item.label || '-')}</b>
          <span class="${Number(item.netAmount || 0) >= 0 ? 'up' : 'down'}">${amountHuman(item.netAmount)}</span>
        </div>
        <div class="t-label mt-1">买 ${amountHuman(item.buyAmount)} ｜ 卖 ${amountHuman(item.sellAmount)}</div>
        <div class="t-copy mt-1">席位 ${escapeHtml((item.seats || []).join(' / ') || '-')}</div>
        <div class="t-label mt-1">关注 ${escapeHtml((item.focusStocks || []).join(' / ') || '-')}</div>
      </div>`)} `;
    const stocksEl = document.getElementById('capitalFlowStocks');
    if (stocksEl) stocksEl.innerHTML = `${T.sectionHead('主力净占比靠前个股')}${renderRows(sectorFlow.mainLeaderStocks || [], item => `<div class="t-card--mini mb-1">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
          <b>${escapeHtml(item.code || '-')} ${escapeHtml(item.name || '')}</b>
          <span class="${Number(item.todayChangePct || 0) >= 0 ? 'up' : 'down'}">${signedText(item.todayChangePct, 2, '%')}</span>
        </div>
        <div class="t-label mt-1">主力净占比 ${signedText(item.mainNetPct, 2, '%')} ｜ 板块 ${escapeHtml(item.board || '-')}</div>
      </div>`)} `;
    const futuresEl = document.getElementById('capitalFlowFutures');
    if (futuresEl) futuresEl.innerHTML = `${T.sectionHead('股指期货多空增减')}${renderRows(futures.contracts || [], item => `<div class="t-card--mini mb-1">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
          <b>${escapeHtml(item.var || '-')} ${escapeHtml(item.contract || '')}</b>
          <span class="${Number(item.netBias || 0) >= 0 ? 'up' : 'down'}">${cn(item.netBias || 0)}</span>
        </div>
        <div class="t-label mt-1">多 ${cn(item.longChange || 0)} ｜ 空 ${cn(item.shortChange || 0)} ｜ 总持仓 ${cn((item.longOi || 0) + (item.shortOi || 0))}</div>
        <div class="t-copy mt-1">多头龙头 ${escapeHtml(item.topLongMember || '-')} ｜ 空头龙头 ${escapeHtml(item.topShortMember || '-')}</div>
      </div>`)} `;
    const driversEl = document.getElementById('capitalFlowDrivers');
    if (driversEl) driversEl.innerHTML = `${T.sectionHead('资金环境驱动')}${(flow.drivers || []).length
      ? (flow.drivers || []).map(item => `<div class="t-card--mini mb-1">${escapeHtml(item)}</div>`).join('')
      : T.empty('暂无资金驱动')}`;
    if (statusEl) statusEl.textContent = replay?.enabled ? `历史回放 ${replay.asOfDate || '-'}` : `已更新 ${new Date().toLocaleTimeString()}`;
  }

  async function clearReplay() {
    syncReplayInput('');
    const statusEl = document.getElementById('capitalFlowStatus');
    if (statusEl) statusEl.textContent = '实时模式';
    await load();
  }

  return { load, clearReplay };
})();

/* ── Watchlist ────────────────────────────────────────────────── */
const Watchlist = (() => {
  function renderRows(rows = []) {
    const el = document.getElementById('watchListBox');
    if (!el) return;
    const sorted = [...rows].sort((a, b) => Number(b.changePct || -999) - Number(a.changePct || -999));
    el.innerHTML = sorted.length
      ? sorted.map(i => {
          const code = encodeURIComponent(i.code || '');
          const market = marketModeLabel(i.market || AppState.mode());
          const status = i.stale ? '缓存' : '实时';
          return `<div class="t-card--mini mb-1">
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
              <b>${escapeHtml(i.code || '-')} ${escapeHtml(i.name || '')}</b>
              <span class="${Number(i.changePct || 0) >= 0 ? 'up' : 'down'}">${fmt(i.changePct)}%</span>
            </div>
            <div class="t-label mt-1">${escapeHtml(i.group || 'observe')} ｜ ${market} ｜ ${status} ｜ 价格 ${fmt(i.price)}</div>
            <button class="btn-ghost" style="padding:2px 6px;margin-top:6px" onclick="Watchlist.remove(decodeURIComponent('${code}'))">移除</button>
          </div>`;
        }).join('')
      : T.empty('暂无自选');
  }

  async function load() {
    const sort = document.getElementById('watchSort')?.value || 'default';
    const j = await API.watchlist(AppState.mode(), sort);
    if (!j.ok) {
      const el = document.getElementById('watchListBox');
      if (el) el.innerHTML = T.empty(`自选加载失败：${j.error}`);
      Toast.show(`自选加载失败：${j.error}`, true);
      return;
    }
    renderRows(j.rows || []);
  }

  async function add() {
    const code = document.getElementById('watchCode')?.value.trim();
    const group = document.getElementById('watchGroup')?.value || 'observe';
    if (!code) return;
    const j = await API.addWatch(AppState.mode(), code, group);
    if (!j.ok) {
      Toast.show(`加入失败：${j.error}`, true);
      return;
    }
    document.getElementById('watchCode').value = '';
    Toast.show('已加入自选');
    load();
  }

  async function remove(code) {
    const j = await API.removeWatch(AppState.mode(), code);
    if (!j.ok) {
      Toast.show(`移除失败：${j.error}`, true);
      return;
    }
    Toast.show('已移除');
    load();
  }

  async function batchAdd() {
    const raw = document.getElementById('watchBatch')?.value.trim();
    if (!raw) return;
    const codes = raw.split(/[,，\s]+/).filter(Boolean);
    const group = document.getElementById('watchGroup')?.value || 'observe';
    const j = await API.batchAddWatch(AppState.mode(), codes, group);
    if (!j.ok) {
      Toast.show(`批量导入失败：${j.error}`, true);
      return;
    }
    document.getElementById('watchBatch').value = '';
    Toast.show(`已导入 ${codes.length} 条`);
    load();
  }

  async function cleanup() {
    const j = await API.cleanupWatch(AppState.mode());
    if (!j.ok) {
      Toast.show(`整理失败：${j.error}`, true);
      return;
    }
    Toast.show('已整理去重');
    load();
  }

  async function loadNews() {
    const st = document.getElementById('newsStatus');
    if (st) st.textContent = '加载中...';
    const j = await API.watchNews(AppState.mode());
    const el = document.getElementById('watchNewsBox');
    if (!el) return;
    if (!j.ok) {
      el.innerHTML = T.empty(`新闻加载失败：${j.error}`);
      if (st) st.textContent = '加载失败';
      return;
    }
    const rows = j.rows || [];
    const note = j.warning
      ? `<div class="t-label mb-1">${escapeHtml(j.warning)}</div>`
      : '';
    el.innerHTML = `${note}${rows.length ? rows.map(row => {
      const items = Array.isArray(row.items) ? row.items : [];
      return `<div class="t-news mb-1">
        <div style="display:flex;justify-content:space-between;gap:8px">
          <b>${escapeHtml(row.code || '-')}</b>
          <span class="t-label">${cn(items.length)} 条</span>
        </div>
        ${items.length
          ? items.map(item => `<div class="t-copy mt-1">• ${item.url ? `<a href="${escapeHtml(item.url)}" target="_blank" rel="noopener">${escapeHtml(item.title || '-')}</a>` : escapeHtml(item.title || '-') }<div class="t-label">${escapeHtml(item.noticeDate || '')} ${escapeHtml(item.displayTime || '')}</div></div>`).join('')
          : `<div class="t-label mt-1">${escapeHtml(row.error || row.warning || '暂无相关新闻')}</div>`}
      </div>`;
    }).join('') : T.empty('暂无新闻')}`;
    if (st) st.textContent = j.stale ? `已回退缓存 (${rows.length} 只)` : `新闻已更新 (${rows.length} 只)`;
  }

  async function exportJson() {
    const j = await API.watchlistExport(AppState.mode());
    if (!j.ok) {
      Toast.show(`导出失败：${j.error}`, true);
      return;
    }
    const payload = {
      mode: j.mode || AppState.mode(),
      exportedAt: new Date().toISOString(),
      watchlist: j.watchlist || [],
      watchGroups: j.watchGroups || {}
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `watchlist-${payload.mode}-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    Toast.show('已导出 JSON');
  }

  async function importPayload(parsed) {
    const watchlist = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.watchlist) ? parsed.watchlist : []);
    const watchGroups = parsed?.watchGroups && typeof parsed.watchGroups === 'object'
      ? parsed.watchGroups
      : {};
    if (!watchlist.length) {
      Toast.show('导入失败：JSON 中没有 watchlist', true);
      return;
    }
    const j = await API.watchlistImport(AppState.mode(), { watchlist, watchGroups });
    if (!j.ok) {
      Toast.show(`导入失败：${j.error}`, true);
      return;
    }
    Toast.show(`导入成功：${watchlist.length} 条`);
    load();
  }

  async function importFromTextPrompt() {
    const text = window.prompt('文件选择未弹出，请直接粘贴 JSON 内容后确定：');
    if (!text) return;
    try {
      await importPayload(JSON.parse(text));
    } catch (e) {
      Toast.show(`导入失败：${e.message}`, true);
    }
  }

  async function importWithNativePicker() {
    if (typeof window.showOpenFilePicker !== 'function') return false;
    const [fileHandle] = await window.showOpenFilePicker({
      multiple: false,
      types: [{
        description: 'JSON',
        accept: {
          'application/json': ['.json'],
          'text/json': ['.json']
        }
      }]
    });
    if (!fileHandle) return true;
    const file = await fileHandle.getFile();
    const text = await file.text();
    const parsed = JSON.parse(text);
    await importPayload(parsed);
    return true;
  }

  async function importJson() {
    try {
      const picked = await importWithNativePicker();
      if (picked) return;
    } catch (e) {
      if (e?.name === 'AbortError') return;
      Toast.show(`导入失败：${e.message}`, true);
      return;
    }
    let input = document.getElementById('watchlistJsonImportInput');
    if (!input) {
      input = document.createElement('input');
      input.type = 'file';
      input.id = 'watchlistJsonImportInput';
      input.accept = '.json,application/json';
      input.style.position = 'fixed';
      input.style.left = '-9999px';
      input.style.width = '1px';
      input.style.height = '1px';
      input.style.opacity = '0';
      input.style.pointerEvents = 'none';
      document.body.appendChild(input);
    }
    let handled = false;
    input.onchange = async () => {
      handled = true;
      const file = input.files?.[0];
      input.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        await importPayload(parsed);
      } catch (e) {
        Toast.show(`导入失败：${e.message}`, true);
      }
    };
    const fallbackPrompt = () => {
      if (!handled) importFromTextPrompt();
    };
    const focusHandler = () => setTimeout(fallbackPrompt, 20);
    window.addEventListener('focus', focusHandler, { once: true });
    try {
      if (typeof input.showPicker === 'function') input.showPicker();
      else input.click();
      setTimeout(() => {
        if (!handled && document.hasFocus()) fallbackPrompt();
      }, 1200);
    } catch {
      importFromTextPrompt();
    }
  }

  async function importTdx() {
    const files = await API.tdxConnectorFiles();
    if (!files.ok) {
      Toast.show(`读取通达信目录失败：${files.error}`, true);
      return;
    }
    const list = Array.isArray(files.files) ? files.files : [];
    if (!list.length) {
      Toast.show('当前通达信目录没有可导入的 blk/txt 文件', true);
      return;
    }
    const preview = list.slice(0, 8).map((item, index) => `${index + 1}. ${item.name}`).join('\n');
    const answer = window.prompt(`选择要导入的通达信文件，输入序号或文件名：\n${preview}`, list[0]?.name || '');
    if (!answer) return;
    const picked = /^\d+$/.test(answer.trim())
      ? list[Math.max(0, Number(answer.trim()) - 1)]
      : list.find(item => item.name === answer.trim());
    if (!picked) {
      Toast.show('未找到对应的通达信文件', true);
      return;
    }
    const group = document.getElementById('watchGroup')?.value || 'observe';
    const j = await API.tdxConnectorImport(AppState.mode(), {
      fileName: picked.name,
      group,
      replace: false
    });
    if (!j.ok) {
      Toast.show(`导入通达信失败：${j.error}`, true);
      return;
    }
    Toast.show(`已从 ${picked.name} 导入 ${cn(j.result?.importedCount || 0)} 条`);
    load();
  }

  return { load, add, remove, batchAdd, cleanup, loadNews, exportJson, importJson, importTdx };
})();

/* ── Signals (当下推荐 + 每日精选) ────────────────────────────── */
const Signals = (() => {
  const dailyCache = {};

  function normalizeReplayDate(value = '') {
    const text = String(value || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  }

  function replayInputEl() {
    return document.getElementById('nowAsOf');
  }

  function currentReplayAsOf() {
    const fromInput = normalizeReplayDate(replayInputEl()?.value || '');
    if (fromInput) {
      AppState.set('nowAsOf', fromInput);
      return fromInput;
    }
    return normalizeReplayDate(AppState.get('nowAsOf') || '');
  }

  function syncReplayInput(value = '') {
    const normalized = normalizeReplayDate(value);
    const el = replayInputEl();
    if (el && !el.matches(':focus')) el.value = normalized;
    AppState.set('nowAsOf', normalized);
    return normalized;
  }

  function setNowStatus(text) {
    const el = document.getElementById('nowStatus');
    if (!el) return;
    el.textContent = text || '实时模式';
  }

  function ensureLiveMode(actionLabel = '该操作') {
    const asOf = currentReplayAsOf();
    if (!asOf) return '';
    setNowStatus(`历史回放 ${asOf} 下不支持${actionLabel}`);
    Toast.show(`历史回放 ${asOf} 下不支持${actionLabel}`, true);
    return asOf;
  }

  function toNowRow(item = {}, idx = 0) {
    const levels = {
      attack: item.target1 || '-',
      defend: item.stopLossRef || '-',
      invalid: item.target2 || '-'
    };
    const cls = Number(item.changePct || 0) >= 0 ? 'up' : 'down';
    const envDelta = Number(item.contextScoreDelta || 0);
    const envText = item.environmentRegime
      ? `${item.environmentRegime}${Number.isFinite(envDelta) && envDelta !== 0 ? ` ｜ 修正 ${envDelta > 0 ? '+' : ''}${cn(envDelta)}` : ''}`
      : '';
    const details = [
      item.market ? `市场 ${marketModeLabel(item.market)}` : '',
      item.confidence ? `置信 ${item.confidence}` : '',
      Number.isFinite(Number(item.posPct)) ? `建议仓位 ${Number(item.posPct).toFixed(0)}%` : '',
      item.execStatus ? `执行 ${item.execStatus}` : '',
      envText
    ].filter(Boolean).join(' ｜ ');
    const notes = [
      item.entryCond ? `观察逻辑：${item.entryCond}` : '',
      item.invalidCond ? `失效条件：${item.invalidCond}` : '',
      item.action ? `执行建议：${item.action}` : '',
      item.environmentNote ? `环境判断：${item.environmentNote}` : ''
    ].filter(Boolean);
    return `<div class="t-card--mini mb-1">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
        <b>#${idx + 1} ${escapeHtml(item.code || '-')} ${escapeHtml(item.name || '')}</b>
        <span class="${cls}">${fmt(item.changePct)}%</span>
      </div>
      <div class="mt-1">${T.tag(item.signal || item.trend || '观察', (item.signal || '').includes('做多') ? 'buy' : ((item.signal || '').includes('防守') ? 'avoid' : 'watch'))}</div>
      <div class="t-label mt-1">分数 ${cn(item.score || 0)} ｜ 目标1 ${escapeHtml(levels.attack)} ｜ 防守 ${escapeHtml(levels.defend)} ｜ 目标2 ${escapeHtml(levels.invalid)}</div>
      ${details ? `<div class="t-label mt-1">${escapeHtml(details)}</div>` : ''}
      ${notes.length ? `<div class="t-copy mt-1">${notes.map(line => escapeHtml(line)).join('<br>')}</div>` : ''}
    </div>`;
  }

  function setDailyActionStatus(text, isErr = false) {
    const el = document.getElementById('dailyActionStatus');
    if (!el) return;
    el.textContent = text || '待命';
    el.style.color = isErr ? '#fca5a5' : '#8fa2c2';
  }

  function buildDailyText(j, mode = AppState.mode()) {
    const breadth = j.marketBreadth || {};
    const focus = (j.focusMarkets || []).slice(0, 3).map(item => `${item.label}${item.count}`).join('、') || '暂无';
    const actions = (j.actionItems || []).slice(0, 3).map(item => {
      const levels = [
        item.attack ? `进攻 ${fmt(item.attack)}` : '',
        item.defend ? `防守 ${fmt(item.defend)}` : '',
        item.invalid ? `失效 ${fmt(item.invalid)}` : ''
      ].filter(Boolean).join(' ｜ ');
      return `- ${item.code} ${item.name} ${fmt(item.changePct)}% ${levels}`.trim();
    });
    return [
      `【${j.date || '-'} ${marketModeLabel(mode)} 每日精选】`,
      '',
      `盘面宽度：样本 ${cn(breadth.sampleCount || 0)} ｜ 强势 ${cn(breadth.strongCount || 0)} ｜ 弱势 ${cn(breadth.weakCount || 0)} ｜ 聚焦 ${focus}`,
      ...(j.marketContext?.regime ? ['', `环境风向：${j.marketContext.regime} ｜ 修正 ${Number(j.marketContext.combinedDelta || 0) > 0 ? '+' : ''}${cn(j.marketContext.combinedDelta || 0)} ｜ ${j.marketContext.summary || '-'}`] : []),
      '',
      '强势观察',
      ...(j.topStrong || []).map(i => `- ${i.code} ${i.name} ${fmt(i.changePct)}%`),
      '',
      '弱势回避',
      ...(j.topWeak || []).map(i => `- ${i.code} ${i.name} ${fmt(i.changePct)}%`),
      '',
      '执行位参考',
      ...(actions.length ? actions : ['- 暂无']),
      '',
      `展望：${j.outlook || '-'}`,
      '',
      `总结：${j.summary || '-'}`
    ].join('\n');
  }

  function renderDailyFocusCards(list = []) {
    return list.length
      ? list.map(item => `<div class="t-card--mini">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
            <b>${escapeHtml(item.label || item.market || '-')}</b>
            <span class="${Number(item.avgChangePct || 0) >= 0 ? 'up' : 'down'}">${fmt(item.avgChangePct)}%</span>
          </div>
          <div class="t-label mt-1">强势样本 ${cn(item.count || 0)}</div>
          <div class="t-copy mt-1">${escapeHtml(item.leaderCode || '-')} ${escapeHtml(item.leaderName || '')}</div>
        </div>`).join('')
      : T.empty('暂无聚焦市场');
  }

  function renderDailyActionCards(list = [], type = 'strong') {
    const emptyText = type === 'strong' ? '暂无执行位建议' : '暂无风险回避';
    return list.length
      ? list.map(item => {
          const metaLine = [
            item.marketLabel || marketModeLabel(item.market || AppState.mode()),
            item.trend || '观察',
            Number.isFinite(Number(item.score)) && Number(item.score) > 0 ? `score ${cn(item.score)}` : ''
          ].filter(Boolean).join(' ｜ ');
          const line1 = [
            item.attack ? `进攻 ${fmt(item.attack)}` : '',
            item.defend ? `防守 ${fmt(item.defend)}` : '',
            type === 'strong' && item.invalid ? `失效 ${fmt(item.invalid)}` : '',
            type !== 'strong' && item.invalid ? `弱侧 ${fmt(item.invalid)}` : ''
          ].filter(Boolean).join(' ｜ ');
          return `<div class="t-card--mini mb-1">
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
              <b>${escapeHtml(item.code || '-')} ${escapeHtml(item.name || '')}</b>
              <span class="${Number(item.changePct || 0) >= 0 ? 'up' : 'down'}">${fmt(item.changePct)}%</span>
            </div>
            <div class="t-label mt-1">${escapeHtml(metaLine)}</div>
            <div class="t-copy mt-1">${escapeHtml(line1 || item.note || '-')}</div>
            ${item.note ? `<div class="t-label mt-1">${escapeHtml(item.note)}</div>` : ''}
          </div>`;
        }).join('')
      : T.empty(emptyText);
  }

  async function getDailyData(force = false) {
    const mode = AppState.mode();
    if (!force && dailyCache[mode]) return dailyCache[mode];
    const j = await API.dailyPicks(mode, force);
    if (j.ok) dailyCache[mode] = j;
    return j;
  }

  async function loadNow() {
    const asOf = currentReplayAsOf();
    setNowStatus(asOf ? `历史回放 ${asOf}` : '实时模式');
    const j = await API.nowPicks(AppState.mode(), asOf);
    const el = document.getElementById('nowOnly');
    if (!el) return;
    if (!j.ok) {
      setNowStatus(`加载失败：${j.error}`);
      el.innerHTML = T.empty(`加载失败：${j.error}`);
      return;
    }
    syncReplayInput(j?.replayContext?.asOfDate || asOf);
    const picks = j.picks || [];
    const replay = j.replayContext || null;
    el.innerHTML = picks.length ? picks.map((item, idx) => toNowRow(item, idx)).join('') : T.empty('等待策略触发...');
    if (j.marketContext?.regime) {
      el.innerHTML = `<div class="t-card--mini mb-2"><b>环境风向</b><div class="t-label mt-1">${escapeHtml(j.marketContext.regime)} ｜ 修正 ${escapeHtml(`${Number(j.marketContext.combinedDelta || 0) > 0 ? '+' : ''}${cn(j.marketContext.combinedDelta || 0)}`)}</div><div class="t-copy mt-1">${escapeHtml(j.marketContext.summary || '暂无环境摘要')}</div></div>${el.innerHTML}`;
    }
    if (replay?.enabled) {
      el.innerHTML = `<div class="t-label mb-2">历史回放：${escapeHtml(replay.asOfDate || '-')} ｜ ${escapeHtml(replay.summary || '已加载历史当下推荐')}</div>${el.innerHTML}`;
    }
    await refreshAlertQueue();
  }

  async function loadDaily() {
    setDailyActionStatus('每日精选加载中...');
    const el = document.getElementById('dailyOnly');
    if (!el) return;
    el.innerHTML = '<div class="t-label">正在汇总盘面宽度、聚焦市场和执行位...</div>';
    const j = await getDailyData(false);
    if (!j.ok) {
      el.innerHTML = T.empty(`加载失败：${j.error}`);
      setDailyActionStatus(`每日精选加载失败：${j.error}`, true);
      return;
    }
    const strong = j.topStrong || [];
    const weak = j.topWeak || [];
    const breadth = j.marketBreadth || {};
    const briefs = Array.isArray(j.briefs) ? j.briefs : [];
    const envLine = j.marketContext?.regime
      ? `${j.marketContext.regime} ｜ 修正 ${Number(j.marketContext.combinedDelta || 0) > 0 ? '+' : ''}${cn(j.marketContext.combinedDelta || 0)}`
      : '';
    el.innerHTML = `
      <div class="g-2 mt-2">
        <div class="t-card--mini">
          <b>盘面宽度</b>
          ${T.metricGrid([
            { label: '样本', value: cn(breadth.sampleCount || 0) },
            { label: '强势', value: cn(breadth.strongCount || 0), cls: 'up' },
            { label: '弱势', value: cn(breadth.weakCount || 0), cls: Number(breadth.weakCount || 0) > Number(breadth.strongCount || 0) ? 'down' : '' },
            { label: '中性', value: cn(breadth.neutralCount || 0) }
          ])}
        </div>
      <div class="t-card--mini">
        <b>当日结论</b>
          <div class="t-copy mt-1">${escapeHtml(j.summary || '暂无摘要')}</div>
          <div class="t-label mt-1">${escapeHtml(j.outlook || '暂无展望')}</div>
          <div class="t-label mt-1">生成时间 ${escapeHtml(j.generatedAt ? new Date(j.generatedAt).toLocaleTimeString() : '-')}</div>
        </div>
      </div>
      <div class="t-card--mini mt-2">
        <b>执行提纲</b>
        <div class="t-label mt-1">日期 ${escapeHtml(j.date || '-')}</div>
        ${envLine ? `<div class="t-label mt-1">${escapeHtml(envLine)}</div>` : ''}
        ${j.marketContext?.summary ? `<div class="t-copy mt-1">${escapeHtml(j.marketContext.summary)}</div>` : ''}
        <div class="t-copy mt-1">${briefs.map(line => `• ${escapeHtml(line)}`).join('<br>') || '暂无执行提纲'}</div>
      </div>
      <div class="mt-2">${T.sectionHead('聚焦市场', `${cn((j.focusMarkets || []).length)} 组`)}</div>
      <div class="g-2 mt-1">${renderDailyFocusCards(j.focusMarkets || [])}</div>
      <div class="g-2 mt-2">
        <div class="t-card--mini"><b>强势观察</b><div class="t-label mt-1">${strong.map(i => `${escapeHtml(i.code)} ${escapeHtml(i.name)} ${fmt(i.changePct)}%`).join('<br>') || '暂无'}</div></div>
        <div class="t-card--mini"><b>弱势回避</b><div class="t-label mt-1">${weak.map(i => `${escapeHtml(i.code)} ${escapeHtml(i.name)} ${fmt(i.changePct)}%`).join('<br>') || '暂无'}</div></div>
      </div>
      <div class="g-2 mt-2">
        <div class="t-card--mini"><b>执行位参考</b><div class="mt-1">${renderDailyActionCards(j.actionItems || [], 'strong')}</div></div>
        <div class="t-card--mini"><b>风险回避</b><div class="mt-1">${renderDailyActionCards(j.riskItems || [], 'risk')}</div></div>
      </div>`;
    setDailyActionStatus(`每日精选已加载 ${new Date().toLocaleTimeString()}`);
  }

  async function generateDaily() {
    setDailyActionStatus('重新生成今日精选中...');
    const el = document.getElementById('dailyOnly');
    if (el) el.innerHTML = '<div class="t-label">正在重新扫描候选池并生成今日精选...</div>';
    const j = await API.runDailyPicks(AppState.mode());
    if (!j.ok) {
      if (el) el.innerHTML = T.empty(`生成失败：${j.error}`);
      setDailyActionStatus(`生成失败：${j.error}`, true);
      Toast.show(`生成失败：${j.error}`, true);
      return;
    }
    dailyCache[AppState.mode()] = j;
    await loadDaily();
    setDailyActionStatus(`今日精选已生成 ${new Date().toLocaleTimeString()}`);
    Toast.show('今日精选已重新生成');
  }

  async function refreshAlertQueue() {
    const asOf = currentReplayAsOf();
    const el = document.getElementById('alertQueue');
    const checklistEl = document.getElementById('execChecklist');
    if (!el) return;
    el.innerHTML = T.empty('条件告警队列加载中...');
    if (checklistEl) checklistEl.innerHTML = '执行清单：加载中...';
    const j = await API.marketHubAlerts(AppState.mode(), asOf);
    if (!j.ok) {
      setNowStatus(`加载失败：${j.error}`);
      el.innerHTML = T.empty(`条件告警队列加载失败：${j.error}`);
      if (checklistEl) checklistEl.innerHTML = `执行清单：加载失败（${escapeHtml(j.error || '-')})`;
      return;
    }
    syncReplayInput(j?.replayContext?.asOfDate || asOf);
    const alertCenter = j.alertCenter || {};
    const replay = j.replayContext || null;
    const list = Array.isArray(alertCenter.items)
      ? alertCenter.items.filter(item => String(item.status || 'open') !== 'resolved')
      : [];
    const rules = Array.isArray(alertCenter.rules) ? alertCenter.rules : [];
    const rows = list.slice(0, 8).map(item => {
      const idEnc = encodeURIComponent(String(item.id || ''));
      const hasCode = Boolean(item.code);
      const status = String(item.status || 'open');
      const actions = [];
      if (!replay?.enabled) {
        if (status === 'open') actions.push(`<button class="btn-ghost" style="padding:2px 6px" onclick="Signals.alertAct(decodeURIComponent('${idEnc}'),'ack')">确认</button>`);
        actions.push(`<button class="btn-ghost" style="padding:2px 6px" onclick="Signals.alertAct(decodeURIComponent('${idEnc}'),'review')">记复盘</button>`);
        if (hasCode) {
          actions.push(`<button class="btn-ghost" style="padding:2px 6px" onclick="Signals.alertAct(decodeURIComponent('${idEnc}'),'plan')">入计划池</button>`);
          actions.push(`<button class="btn-ghost" style="padding:2px 6px" onclick="Signals.alertAct(decodeURIComponent('${idEnc}'),'tdx')">同步TDX</button>`);
        }
      }
      return `<div class="t-card--mini mb-1">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
          <b>${escapeHtml(item.title || '未命名告警')}</b>
          <span class="${item.severity === 'critical' ? 'down' : (item.severity === 'high' ? 'up' : 't-label')}">${escapeHtml(item.severity || 'watch')}</span>
        </div>
        <div class="t-label mt-1">${escapeHtml(item.code || '-')} ｜ ${escapeHtml(item.status || 'open')} ｜ ${escapeHtml(item.time ? new Date(item.time).toLocaleTimeString() : '-')}</div>
        <div class="t-copy mt-1">${escapeHtml(item.detail || '-')}</div>
        ${actions.length ? `<div class="g-inline mt-1">${actions.join('')}</div>` : ''}
      </div>`;
    });

    const monitoredRows = rules.slice(0, 6).map(rule => {
      const metric = Number(rule.metric);
      const threshold = Number(rule.threshold);
      const cmp = rule.comparator === 'gte'
        ? '>='
        : rule.comparator === 'lte'
          ? '<='
          : rule.comparator === 'gt'
            ? '>'
            : '<';
      return `<div class="t-card--mini mb-1">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
          <b>${escapeHtml(rule.title || '监控规则')}</b>
          <span class="t-label">${escapeHtml(rule.status || '监控')}</span>
        </div>
        <div class="t-label mt-1">${escapeHtml(rule.code || '-')} ｜ 条件：${escapeHtml(cmp)} ${Number.isFinite(threshold) ? threshold.toFixed(2) : '-'}</div>
        <div class="t-copy mt-1">当前：${Number.isFinite(metric) ? metric.toFixed(2) : '-'}</div>
      </div>`;
    });

    const headline = `未处理 ${cn(alertCenter.activeCount || 0)} ｜ 高优先 ${cn(alertCenter.criticalCount || 0)} ｜ 监控规则 ${cn(rules.length)}`;
    const body = rows.length
      ? rows.join('')
      : (monitoredRows.length
        ? `<div class="t-label mb-1">当前无触发告警，以下规则正在监控：</div>${monitoredRows.join('')}`
        : T.empty('暂无告警规则'));
    el.innerHTML = `${T.sectionHead('条件告警队列', headline)}${replay?.enabled ? `<div class="t-label mb-2">历史回放：${escapeHtml(replay.asOfDate || '-')}</div>` : ''}${body}`;

    if (checklistEl) {
      const active = list.filter(item => String(item.status || 'open') === 'open');
      const checklistRows = active.slice(0, 6).map(item => {
        return `<div class="t-card--mini mb-1"><b>${escapeHtml(item.title || '待处理告警')}</b><div class="t-label mt-1">${escapeHtml(item.code || '-')} ｜ 优先级 ${escapeHtml(item.severity || 'watch')}</div><div class="t-copy mt-1">${escapeHtml(item.detail || '')}</div></div>`;
      });
      const monitorHints = rules.slice(0, 4).map(rule => {
        const cmp = rule.comparator === 'gte'
          ? '>='
          : rule.comparator === 'lte'
            ? '<='
            : rule.comparator === 'gt'
              ? '>'
              : '<';
        const threshold = Number(rule.threshold);
        return `<div class="t-card--mini mb-1"><b>${escapeHtml(rule.title || '监控规则')}</b><div class="t-label mt-1">${escapeHtml(rule.code || '-')} ｜ 条件 ${escapeHtml(cmp)} ${Number.isFinite(threshold) ? threshold.toFixed(2) : '-'}</div></div>`;
      });
      const checklistTitle = active.length
        ? `执行清单：待执行 ${cn(active.length)} 条`
        : `执行清单：暂无待办（监控 ${cn(rules.length)} 条规则）`;
      checklistEl.innerHTML = `${T.sectionHead('执行清单', checklistTitle)}${active.length ? checklistRows.join('') : (monitorHints.length ? monitorHints.join('') : T.empty('暂无规则'))}`;
    }
  }

  async function alertAct(id, action = 'ack') {
    if (ensureLiveMode('执行告警动作')) return;
    if (!id) return;
    const mode = AppState.mode();
    const actionText = action === 'ack'
      ? '确认'
      : action === 'plan'
        ? '入计划池'
        : action === 'tdx'
          ? '同步TDX'
          : '记复盘';
    const j = action === 'ack'
      ? await API.alertAck(mode, id)
      : await API.alertAction(mode, id, action);
    if (!j.ok) {
      Toast.show(`告警动作失败：${j.error}`, true);
      return;
    }
    if (action === 'plan' && typeof Simulator !== 'undefined') Simulator.loadPlanPool();
    if (action === 'review' && typeof Review !== 'undefined') Review.load();
    await refreshAlertQueue();
    Toast.show(`告警已${actionText}`);
  }

  async function exportTxt() {
    const j = await getDailyData(true);
    if (!j.ok) {
      Toast.show(`导出失败：${j.error}`, true);
      return;
    }
    const text = buildDailyText(j);
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `daily-picks-${AppState.mode()}-${j.date || new Date().toISOString().slice(0, 10)}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    Toast.show('已导出 TXT');
  }

  async function syncDailyOpinion() {
    if (ensureLiveMode('同步到观点位')) return;
    setDailyActionStatus('同步观点位中...');
    const j = await getDailyData(true);
    if (!j.ok) {
      setDailyActionStatus(`同步失败：${j.error}`, true);
      Toast.show(`同步失败：${j.error}`, true);
      return;
    }
    const summaryLine = (j.topStrong || []).slice(0, 3).map(i => `${i.code} ${i.name}`).join('、') || '暂无强势标的';
    const opinionText = `${buildDailyText(j)}\n\n重点观察：${summaryLine}`;
    const ret = await API.postOpinion(opinionText, 'daily-package');
    if (!ret.ok) {
      setDailyActionStatus(`同步失败：${ret.error}`, true);
      Toast.show(`同步失败：${ret.error}`, true);
      return;
    }
    setDailyActionStatus(`观点位已同步 ${new Date().toLocaleTimeString()}`);
    Toast.show('每日精选已同步到观点位');
  }

  async function pushDailyNote() {
    if (ensureLiveMode('推送消息流')) return;
    setDailyActionStatus('推送消息流中...');
    const j = await getDailyData(true);
    if (!j.ok) {
      setDailyActionStatus(`推送失败：${j.error}`, true);
      Toast.show(`推送失败：${j.error}`, true);
      return;
    }
    const summaryLine = (j.topStrong || []).slice(0, 3).map(i => `${i.code} ${i.name}`).join('、') || '暂无';
    const text = `[${marketModeLabel(AppState.mode())}] 每日精选已更新：${summaryLine}。${j.summary || ''}`;
    const ret = await API.postNote(text, 'daily-package');
    if (!ret.ok) {
      setDailyActionStatus(`推送失败：${ret.error}`, true);
      Toast.show(`推送失败：${ret.error}`, true);
      return;
    }
    setDailyActionStatus(`消息流已推送 ${new Date().toLocaleTimeString()}`);
    Toast.show('每日精选已推送到消息流');
  }

  async function nextDayPlan() {
    if (ensureLiveMode('生成次日计划')) return;
    const mode = AppState.mode();
    setDailyActionStatus('生成次日计划中...');
    const daily = await getDailyData(true);
    if (!daily.ok) {
      setDailyActionStatus(`计划生成失败：${daily.error}`, true);
      Toast.show(`计划生成失败：${daily.error}`, true);
      return;
    }
    const focus = (daily.topStrong || []).slice(0, 5);
    if (!focus.length) {
      setDailyActionStatus('计划生成失败：无可用强势标的', true);
      Toast.show('计划生成失败：无可用强势标的', true);
      return;
    }
    const cands = await API.candidates(mode, 'all');
    const byCode = new Map((cands.ok ? (cands.list || []) : []).map(item => [item.code, item]));
    let added = 0;
    let failed = 0;
    let lastError = '';
    const addedCodes = [];
    for (const item of focus) {
      const matched = byCode.get(item.code) || {};
      const levels = matched.levels || {};
      const ret = await API.addPlan(mode, {
        code: item.code,
        name: item.name || matched.name || '',
        tag: matched.tag || '观察',
        attack: Number(levels.attack || 0),
        defend: Number(levels.defend || 0),
        invalid: Number(levels.invalid || 0)
      });
      if (ret.ok) {
        added += 1;
        addedCodes.push(item.code);
      } else {
        failed += 1;
        lastError = ret.error || 'unknown';
      }
    }
    if (added <= 0) {
      setDailyActionStatus(`计划生成失败：${lastError || '写入计划池失败'}`, true);
      Toast.show(`计划生成失败：${lastError || '写入计划池失败'}`, true);
      return;
    }
    await API.addReview(mode, {
      tag: '待观察',
      text: `[${marketModeLabel(mode)}] 次日计划已生成：${addedCodes.join('、')}（来源：每日精选）`
    }).catch(() => null);
    if (typeof Simulator !== 'undefined') Simulator.loadPlanPool();
    setDailyActionStatus(`次日计划已生成：${added} 条${failed ? `，失败 ${failed} 条` : ''}`);
    Toast.show(`次日计划已写入计划池 ${added} 条${failed ? `（失败 ${failed}）` : ''}`, failed > 0);
  }

  async function exportCsv() {
    const asOf = currentReplayAsOf();
    const j = await API.nowPicks(AppState.mode(), asOf);
    if (!j.ok) {
      Toast.show(`导出失败：${j.error}`, true);
      return;
    }
    const lines = ['code,name,score,changePct,signal,confidence'];
    for (const item of (j.picks || [])) {
      lines.push([
        item.code || '',
        item.name || '',
        Number(item.score || 0),
        Number(item.changePct || 0),
        item.signal || '',
        item.confidence || ''
      ].map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `now-picks-${AppState.mode()}-${asOf || new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    Toast.show('已导出 CSV');
  }

  return {
    loadNow,
    loadDaily,
    generateDaily,
    refreshAlertQueue,
    alertAct,
    exportTxt,
    exportCsv,
    syncDailyOpinion,
    pushDailyNote,
    nextDayPlan,
    clearReplay: async function clearReplay() {
      syncReplayInput('');
      setNowStatus('实时模式');
      await loadNow();
    }
  };
})();

/* ── Review (复盘中心) ────────────────────────────────────────── */
const Review = (() => {
  function normalizeReplayDate(value = '') {
    const text = String(value || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  }

  function replayInputEl() {
    return document.getElementById('reviewAsOf');
  }

  function currentReplayAsOf() {
    const fromInput = normalizeReplayDate(replayInputEl()?.value || '');
    if (fromInput) {
      AppState.set('reviewAsOf', fromInput);
      return fromInput;
    }
    return normalizeReplayDate(AppState.get('reviewAsOf') || '');
  }

  function syncReplayInput(value = '') {
    const normalized = normalizeReplayDate(value);
    const el = replayInputEl();
    if (el && !el.matches(':focus')) el.value = normalized;
    AppState.set('reviewAsOf', normalized);
    return normalized;
  }

  function renderStats(logs = []) {
    const statsEl = document.getElementById('reviewStats');
    const hitEl = document.getElementById('hitRateBox');
    if (!statsEl || !hitEl) return;
    const success = logs.filter(i => i.tag === '成功').length;
    const fail = logs.filter(i => i.tag === '失败').length;
    const pending = logs.filter(i => i.tag !== '成功' && i.tag !== '失败').length;
    const done = success + fail;
    const hitRate = done > 0 ? Number(((success / done) * 100).toFixed(1)) : 0;
    statsEl.innerHTML = `${T.sectionHead('复盘统计')}${T.metricGrid([
      { label: '总记录', value: cn(logs.length) },
      { label: '成功', value: cn(success) },
      { label: '失败', value: cn(fail) },
      { label: '待观察', value: cn(pending) }
    ])}`;
    hitEl.innerHTML = `${T.sectionHead('命中率')}${T.metricGrid([
      { label: '命中率', value: `${hitRate}%`, cls: hitRate >= 55 ? 'up' : 'down' },
      { label: '样本数', value: cn(done) },
      { label: '最近标签', value: escapeHtml(logs[0]?.tag || '-') },
      { label: '最近时间', value: escapeHtml(logs[0]?.time ? new Date(logs[0].time).toLocaleDateString() : '-') }
    ])}`;
  }

  function renderDigest(digest = {}) {
    const summaryEl = document.getElementById('reviewSummaryBox');
    const actionEl = document.getElementById('reviewActionBox');
    const focusEl = document.getElementById('reviewFocusBox');
    const timelineEl = document.getElementById('reviewTimelineBox');
    const replay = digest?.replayContext || null;
    if (summaryEl) {
      summaryEl.innerHTML = `${T.sectionHead('复盘结论')}${T.metricGrid([
        { label: '闭环样本', value: cn(digest?.stats?.closed || 0) },
        { label: '命中率', value: `${fmt(digest?.stats?.hitRate || 0)}%`, cls: Number(digest?.stats?.hitRate || 0) >= 55 ? 'up' : 'down' },
        { label: '近7日', value: `${cn(digest?.recent7?.count || 0)} / ${fmt(digest?.recent7?.hitRate || 0)}%` },
        { label: '近30日', value: `${cn(digest?.recent30?.count || 0)} / ${fmt(digest?.recent30?.hitRate || 0)}%` }
      ])}<div class="t-copy mt-2">${escapeHtml(digest?.summary || '暂无复盘结论')}</div>
      ${replay?.enabled ? `<div class="t-label mt-1">历史回放：${escapeHtml(replay.asOfDate || '-')}</div>` : ''}
      <div class="t-label mt-1">${escapeHtml(digest?.reportSummary ? `日报联动：${digest.reportSummary}` : '暂无日报联动摘要')}</div>`;
    }
    if (actionEl) {
      const actions = Array.isArray(digest?.actionItems) ? digest.actionItems : [];
      const patterns = Array.isArray(digest?.patterns) ? digest.patterns : [];
      actionEl.innerHTML = `${T.sectionHead('下一步动作')}${actions.length
        ? actions.map(item => `<div class="t-card--mini mb-1">${escapeHtml(item)}</div>`).join('')
        : T.empty('暂无动作建议')}
      <div class="mt-2">${T.sectionHead('复盘样本')}${patterns.length
        ? patterns.map(item => `<div class="t-card--mini mb-1">
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
              <b>${escapeHtml(item.label || '-')}</b>
              <span class="${item.tone === 'success' ? 'up' : (item.tone === 'danger' ? 'down' : 't-label')}">${escapeHtml(item.tone === 'success' ? '成功样本' : (item.tone === 'danger' ? '失败样本' : '观察样本'))}</span>
            </div>
            <div class="t-copy mt-1">${escapeHtml(item.text || '-')}</div>
          </div>`).join('')
        : T.empty('暂无样本摘要')}</div>`;
    }
    if (focusEl) {
      const focusCodes = Array.isArray(digest?.focusCodes) ? digest.focusCodes : [];
      const rhythm = Array.isArray(digest?.rhythm) ? digest.rhythm : [];
      focusEl.innerHTML = `${T.sectionHead('焦点代码')}${focusCodes.length
        ? focusCodes.map(item => `<div class="t-card--mini mb-1">
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
              <b>${escapeHtml(item.code || '-')}</b>
              <span class="t-label">${cn(item.count || 0)} 次</span>
            </div>
            <div class="t-label mt-1">${escapeHtml(item.lastTag || '待观察')} ｜ ${escapeHtml(item.lastTime ? new Date(item.lastTime).toLocaleString() : '-')}</div>
            <div class="t-copy mt-1">${escapeHtml(item.sampleText || '-')}</div>
          </div>`).join('')
        : T.empty('暂无焦点代码')}
      <div class="mt-2">${T.sectionHead('节奏带')}${rhythm.length
        ? `<div class="g-inline mt-1">${rhythm.map(item => `<span class="t-pill">${escapeHtml(item.code || item.tag || '-')} ｜ ${escapeHtml(item.tag || '-')}</span>`).join('')}</div>`
        : T.empty('暂无节奏记录')}</div>`;
    }
    if (timelineEl) {
      const timeline = Array.isArray(digest?.timeline) ? digest.timeline : [];
      timelineEl.innerHTML = `${T.sectionHead('复盘节奏')}${timeline.length
        ? timeline.map(item => `<div class="t-card--mini mb-1">
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
              <b>${escapeHtml(item.code || item.tag || '-')}</b>
              <span class="${tagClass(item.tag)}">${escapeHtml(item.tag || '待观察')}</span>
            </div>
            <div class="t-copy mt-1">${escapeHtml(item.text || '-')}</div>
            <div class="t-label mt-1">${escapeHtml(item.time ? new Date(item.time).toLocaleString() : '-')}</div>
          </div>`).join('')
        : T.empty('暂无复盘节奏')}</div>`;
    }
  }

  function renderWinCurve(logs = []) {
    const done = logs.filter(i => i.tag === '成功' || i.tag === '失败').reverse();
    let success = 0;
    let total = 0;
    const curve = [];
    for (const item of done) {
      total += 1;
      if (item.tag === '成功') success += 1;
      curve.push(Number((success / total * 100).toFixed(2)));
    }
    Charts.renderWinCurve(curve);
  }

  async function load() {
    const tag = document.getElementById('reviewFilter')?.value || '';
    const code = document.getElementById('reviewCodeFilter')?.value.trim() || '';
    const days = Number(document.getElementById('reviewDays')?.value || 0);
    const asOf = currentReplayAsOf();
    const statusEl = document.getElementById('reviewStatus');
    if (statusEl) statusEl.textContent = asOf ? `历史回放 ${asOf}` : '实时模式';
    const j = await API.reviews(AppState.mode(), { tag, code, days, asOf });
    if (!j.ok) {
      Toast.show(`复盘加载失败：${j.error}`, true);
      return;
    }
    syncReplayInput(j?.replayContext?.asOfDate || asOf);
    const logs = Array.isArray(j.logs) ? j.logs : [];
    const digest = j.digest || {};
    const el = document.getElementById('reviewBox');
    if (el) {
      el.innerHTML = logs.length ? logs.map(i => `<div class="t-card--mini mb-1">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
          <b>${escapeHtml(i.mode ? marketModeLabel(i.mode) : '-')}${Array.isArray(i.codes) && i.codes.length ? ` ｜ ${escapeHtml(i.codes.join(' / '))}` : (i.code ? ` ｜ ${escapeHtml(i.code)}` : '')}</b>
          <span class="${tagClass(i.tag)}">${escapeHtml(i.tag || '待观察')}</span>
        </div>
        <div class="t-copy mt-1">${escapeHtml(i.text || '')}</div>
        <div class="t-label mt-1">${i.time ? new Date(i.time).toLocaleString() : '-'}</div>
      </div>`).join('') : T.empty('暂无复盘记录');
    }
    renderStats(logs);
    renderDigest(digest);
    renderWinCurve(logs);
  }

  async function add() {
    const asOf = currentReplayAsOf();
    if (asOf) {
      const statusEl = document.getElementById('reviewStatus');
      if (statusEl) statusEl.textContent = `历史回放 ${asOf} 下不支持写入`;
      Toast.show(`历史回放 ${asOf} 下不支持写入新复盘`, true);
      return;
    }
    const text = document.getElementById('reviewInput')?.value.trim();
    const tag = document.getElementById('reviewTag')?.value || '待观察';
    const code = document.getElementById('code')?.value.trim() || '';
    if (!text) return;
    const wrapped = code ? `[${code}] ${text}` : text;
    const j = await API.addReview(AppState.mode(), { text: wrapped, tag });
    if (!j.ok) {
      Toast.show(`写入失败：${j.error}`, true);
      return;
    }
    document.getElementById('reviewInput').value = '';
    Toast.show('复盘已写入');
    load();
  }

  function exportCsv() {
    const mode = AppState.mode();
    const tag = document.getElementById('reviewFilter')?.value || '';
    const code = document.getElementById('reviewCodeFilter')?.value.trim() || '';
    const days = Number(document.getElementById('reviewDays')?.value || 0);
    const asOf = currentReplayAsOf();
    const params = new URLSearchParams({ mode });
    if (tag) params.set('tag', tag);
    if (code) params.set('code', code);
    if (days > 0) params.set('days', String(days));
    if (asOf) params.set('asOf', asOf);
    window.open(`/api/review/export.csv?${params.toString()}`, '_blank');
    Toast.show('CSV 导出已触发');
  }

  async function clearReplay() {
    syncReplayInput('');
    const statusEl = document.getElementById('reviewStatus');
    if (statusEl) statusEl.textContent = '实时模式';
    await load();
  }

  return { load, add, exportCsv, clearReplay };
})();

/* ── Risk (风控中心) ──────────────────────────────────────────── */
const Risk = (() => {
  function normalizeReplayDate(value = '') {
    const text = String(value || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  }

  function replayInputEl() {
    return document.getElementById('riskAsOf');
  }

  function currentReplayAsOf() {
    const fromInput = normalizeReplayDate(replayInputEl()?.value || '');
    if (fromInput) {
      AppState.set('riskAsOf', fromInput);
      return fromInput;
    }
    return normalizeReplayDate(AppState.get('riskAsOf') || '');
  }

  function syncReplayInput(value = '') {
    const normalized = normalizeReplayDate(value);
    const el = replayInputEl();
    if (el && !el.matches(':focus')) el.value = normalized;
    AppState.set('riskAsOf', normalized);
    return normalized;
  }

  async function load() {
    const asOf = currentReplayAsOf();
    const statusEl = document.getElementById('riskStatus');
    if (statusEl) statusEl.textContent = asOf ? `历史回放 ${asOf}` : '实时模式';
    const j = await API.riskConfig(AppState.mode(), asOf);
    const el = document.getElementById('riskBox');
    if (!el) return;
    if (!j.ok) {
      if (statusEl) statusEl.textContent = `加载失败：${j.error}`;
      el.innerHTML = T.empty(`加载失败：${j.error}`);
      return;
    }
    syncReplayInput(j?.replayContext?.asOfDate || j?.digest?.replayContext?.asOfDate || asOf);
    const r = j.risk || {};
    const d = j.digest || {};
    const s = d.snapshot || {};
    const auto = d.auto || {};
    const goals = d.goals || {};
    const warnings = Array.isArray(d.warnings) ? d.warnings : [];
    const actions = Array.isArray(d.actions) ? d.actions : [];
    const positionWatch = Array.isArray(d.positionWatch) ? d.positionWatch : [];
    const replay = d.replayContext || j.replayContext || null;
    el.innerHTML = `${T.sectionHead('当前风控参数', marketModeLabel(j.mode || AppState.mode()))}${T.metricGrid([
      { label: '风险档位', value: escapeHtml(r.mode || '平衡') },
      { label: '最大仓位', value: r.maxPositionPct != null ? `${r.maxPositionPct}%` : '-' },
      { label: '止损', value: r.stopLossPct != null ? `${r.stopLossPct}%` : '-' },
      { label: '止盈', value: r.takeProfitPct != null ? `${r.takeProfitPct}%` : '-' }
    ])}
    <div class="t-card--mini mt-2"><b>总览</b><div class="t-copy mt-1">${escapeHtml(d.summary || '暂无风控摘要')}</div><div class="t-label mt-1">${escapeHtml(r.note || '暂无备注')}</div>${replay?.enabled ? `<div class="t-label mt-1">历史回放：${escapeHtml(replay.asOfDate || '-')}</div>` : ''}</div>
    <div class="g-2 mt-2">
      <div class="t-card--mini">
        <b>执行快照</b>
        ${T.metricGrid([
          { label: '账户权益', value: cn(s.equity || 0) },
          { label: '现金占比', value: `${fmt(s.cashPct || 0)}%`, cls: Number(s.cashPct || 0) >= 35 ? 'up' : '' },
          { label: '仓位暴露', value: `${fmt(s.exposurePct || 0)}%`, cls: Number(s.exposurePct || 0) > 75 ? 'down' : '' },
          { label: '最大集中', value: `${fmt(s.concentrationPct || 0)}%`, cls: Number(s.concentrationPct || 0) > Number(r.maxPositionPct || 0) ? 'down' : 'up' },
          { label: '持仓数', value: cn(s.holdingsCount || 0) },
          { label: '计划池', value: cn(s.planPoolCount || 0) },
          { label: '闭环复盘', value: cn(s.closedReviewCount || 0) },
          { label: '待观察', value: cn(s.pendingReviewCount || 0) }
        ])}
      </div>
      <div class="t-card--mini">
        <b>自动引擎</b>
        ${T.metricGrid([
          { label: '状态', value: auto.enabled ? '开启' : '关闭', cls: auto.enabled ? 'up' : '' },
          { label: '检查间隔', value: auto.intervalMin ? `${cn(auto.intervalMin)} 分钟` : '-' },
          { label: '买入阈值', value: cn(auto.buyThreshold || 0) },
          { label: '卖出阈值', value: cn(auto.sellThreshold || 0) },
          { label: '单次预算', value: cn(auto.maxBuyBudget || 0) },
          { label: '日目标', value: goals.dailyPct ? `${fmt(goals.dailyPct)}%` : '-' },
          { label: '月目标', value: goals.monthlyPct ? `${fmt(goals.monthlyPct)}%` : '-' },
          { label: '日金额', value: cn(goals.dailyAmount || 0) }
        ])}
        <div class="t-label mt-1">${escapeHtml(auto.lastRunAt ? `最近自动检查 ${new Date(auto.lastRunAt).toLocaleString()}` : '暂无自动检查记录')}</div>
        <div class="t-copy mt-1">${escapeHtml(auto.lastAction || '暂无自动动作')}</div>
      </div>
    </div>
    <div class="g-2 mt-2">
      <div class="t-card--mini">
        <b>当前警示</b>
        <div class="mt-1">${warnings.length
          ? warnings.map(item => `<div class="t-card--mini mb-1">${escapeHtml(item)}</div>`).join('')
          : T.empty('当前没有触发新的风控警示')}</div>
        <div class="t-label mt-1">${escapeHtml(d.closeReviewAt ? `最近收盘复盘 ${new Date(d.closeReviewAt).toLocaleString()}` : '暂无收盘复盘时间')}</div>
        <div class="t-label mt-1">${escapeHtml(d.morningBriefAt ? `最近晨会简报 ${new Date(d.morningBriefAt).toLocaleString()}` : '暂无晨会简报时间')}</div>
      </div>
      <div class="t-card--mini">
        <b>下一步动作</b>
        <div class="mt-1">${actions.length
          ? actions.map(item => `<div class="t-card--mini mb-1">${escapeHtml(item)}</div>`).join('')
          : T.empty('暂无动作建议')}</div>
      </div>
    </div>
    <div class="t-card--mini mt-2">
      <b>持仓止损 / 止盈监控</b>
      <div class="mt-1">${positionWatch.length
        ? positionWatch.map(item => `<div class="t-card--mini mb-1">
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
              <b>${escapeHtml(item.code || '-')} ${escapeHtml(item.market ? `｜ ${marketModeLabel(item.market)}` : '')}</b>
              <span class="${item.status.includes('止损') ? 'down' : (item.status.includes('止盈') ? 'up' : 't-label')}">${escapeHtml(item.status || '观察')}</span>
            </div>
            <div class="t-label mt-1">仓位 ${fmt(item.weightPct || 0)}% ｜ 股数 ${cn(item.shares || 0)} ｜ 市值 ${cn(item.value || 0)}</div>
            <div class="t-copy mt-1">现价 ${fmt(item.price)} ｜ 成本 ${fmt(item.cost)} ｜ 止损 ${fmt(item.stopPx)} ｜ 止盈 ${fmt(item.takePx)} ｜ 盈亏 ${fmt(item.pnlPct)}%</div>
            <div class="t-label mt-1">距离止损 ${item.distanceToStopPct != null ? `${fmt(item.distanceToStopPct)}%` : '-'} ｜ 距离止盈 ${item.distanceToTakePct != null ? `${fmt(item.distanceToTakePct)}%` : '-'}</div>
          </div>`).join('')
        : T.empty('当前没有纸面持仓，暂无止损/止盈监控')}</div>
    </div>`;
    if (r.mode) document.getElementById('riskMode').value = r.mode;
    if (r.maxPositionPct != null) document.getElementById('maxPos').value = r.maxPositionPct;
    if (r.stopLossPct != null) document.getElementById('stopLoss').value = r.stopLossPct;
    if (r.takeProfitPct != null) document.getElementById('takeProfit').value = r.takeProfitPct;
    if (r.note) document.getElementById('riskNote').value = r.note;
  }

  async function save() {
    const asOf = currentReplayAsOf();
    if (asOf) {
      const statusEl = document.getElementById('riskStatus');
      if (statusEl) statusEl.textContent = `历史回放 ${asOf} 下不支持保存`;
      Toast.show(`历史回放 ${asOf} 下不支持修改风控参数`, true);
      return;
    }
    const j = await API.saveRisk(AppState.mode(), {
      mode: document.getElementById('riskMode')?.value || '平衡',
      maxPositionPct: Number(document.getElementById('maxPos')?.value || 0),
      stopLossPct: Number(document.getElementById('stopLoss')?.value || 0),
      takeProfitPct: Number(document.getElementById('takeProfit')?.value || 0),
      note: document.getElementById('riskNote')?.value || ''
    });
    if (!j.ok) {
      Toast.show(`保存失败：${j.error}`, true);
      return;
    }
    Toast.show('风控参数已保存');
    load();
  }

  async function clearReplay() {
    syncReplayInput('');
    const statusEl = document.getElementById('riskStatus');
    if (statusEl) statusEl.textContent = '实时模式';
    await load();
  }

  return { load, save, clearReplay };
})();

/* ── Evolution (进化引擎) ─────────────────────────────────────── */
const Evolution = (() => {
  async function load() {
    const j = await API.evolution(AppState.mode());
    if (!j.ok) {
      Toast.show(`进化引擎加载失败：${j.error}`, true);
      return;
    }
    const e = j.evolution || {};
    const improvements = Array.isArray(e.todayImprovements) ? e.todayImprovements : [];
    const learnings = Array.isArray(e.learningLogs) ? e.learningLogs : [];
    const insights = Array.isArray(e.autoInsights) ? e.autoInsights : [];
    const habits = e.habits || {};
    const snapshot = e.snapshot || {};
    const latest = learnings[0]?.time || null;

    const summary = document.getElementById('evolutionSummary');
    if (summary) summary.innerHTML = `${T.sectionHead('进化概览')}${T.metricGrid([
      { label: '规则版本', value: escapeHtml(e.ruleVersion || '-') },
      { label: '改进点数', value: cn(improvements.length) },
      { label: '学习日志', value: cn(learnings.length) },
      { label: '上次迭代', value: escapeHtml(latest ? new Date(latest).toLocaleString() : '-') }
    ])}
      <div class="g-2 mt-2">
        <div class="t-card--mini">
          <b>模式快照</b>
          <div class="t-label mt-1">复盘 ${cn(snapshot.reviewCount || 0)} ｜ 闭环 ${cn(snapshot.closedCount || 0)} ｜ 待观察 ${cn(snapshot.pendingCount || 0)}</div>
          <div class="t-copy mt-1">命中率 ${fmt(snapshot.hitRate)}% ｜ 计划池 ${cn(snapshot.planPoolCount || 0)} ｜ 自选 ${cn(snapshot.watchlistCount || 0)}</div>
          <div class="t-label mt-1">${escapeHtml(snapshot.lastReportDate ? `最新日报 ${snapshot.lastReportDate}` : '暂无日报')} ｜ ${escapeHtml(snapshot.autoEnabled ? '自动策略开启' : '自动策略关闭')}</div>
        </div>
        <div class="t-card--mini">
          <b>行为习惯</b>
          <div class="t-label mt-1">样本 ${cn(habits.totalSamples || 0)} ｜ 胜率 ${fmt(habits.winRate)}%</div>
          <div class="t-copy mt-1">观察做多 ${fmt(habits.observeLongWinRate)}% ｜ 防守打法 ${fmt(habits.defensiveWinRate)}%</div>
          <div class="t-label mt-1">${escapeHtml(habits.lastAutoRunAt ? `最近自动运行 ${new Date(habits.lastAutoRunAt).toLocaleString()}` : '暂无自动运行记录')}</div>
        </div>
      </div>`;

    const improveList = document.getElementById('improveList');
    if (improveList) improveList.innerHTML = `${T.sectionHead('改进清单')}${improvements.map(item =>
      `<div class="t-card--mini mb-1">${escapeHtml(item?.text || item)}</div>`
    ).join('') || T.empty('暂无改进点')}`;

    const insightList = document.getElementById('insightList');
    if (insightList) insightList.innerHTML = `${T.sectionHead('自动洞察')}${insights.map(item =>
      `<div class="t-card--mini mb-1">${escapeHtml(item)}</div>`
    ).join('') || T.empty('暂无自动洞察')}`;

    const learnList = document.getElementById('learningList');
    if (learnList) learnList.innerHTML = `${T.sectionHead('学习日志')}${learnings.map(item =>
      `<div class="t-card--mini mb-1">${escapeHtml(item?.text || item)}<div class="t-label">${item?.time ? new Date(item.time).toLocaleString() : ''}</div></div>`
    ).join('') || T.empty('暂无学习日志')}`;
  }

  async function saveVersion() {
    const v = document.getElementById('ruleVersion')?.value.trim();
    if (!v) return;
    const j = await API.saveRuleVersion(AppState.mode(), v);
    if (!j.ok) {
      Toast.show(`更新失败：${j.error}`, true);
      return;
    }
    document.getElementById('ruleVersion').value = '';
    Toast.show('规则版本已更新');
    load();
  }

  async function addImprovement() {
    const text = document.getElementById('improveInput')?.value.trim();
    if (!text) return;
    const j = await API.addImprovement(AppState.mode(), text);
    if (!j.ok) {
      Toast.show(`写入失败：${j.error}`, true);
      return;
    }
    document.getElementById('improveInput').value = '';
    Toast.show('改进点已记录');
    load();
  }

  async function addLearning() {
    const text = document.getElementById('learnInput')?.value.trim();
    if (!text) return;
    const j = await API.addLearning(AppState.mode(), text);
    if (!j.ok) {
      Toast.show(`写入失败：${j.error}`, true);
      return;
    }
    document.getElementById('learnInput').value = '';
    Toast.show('学习日志已记录');
    load();
  }

  return { load, saveVersion, addImprovement, addLearning };
})();

/* ── Simulator (模拟交易) ─────────────────────────────────────── */
const Simulator = (() => {
  let pendingPreview = null;
  let previewBusy = false;
  let confirmBusy = false;
  let countdownTimer = null;
  let autoRunBusy = false;
  let inputsBound = false;
  let liveCandidates = [];
  let cockpitSnapshot = null;
  let cockpitWorkflowId = '';
  let cockpitPlanId = '';
  let cockpitBusy = false;
  let pendingDecisionPreview = null;
  let decisionCountdownTimer = null;

  function createClientOrderId() {
    const random = globalThis.crypto?.randomUUID?.()
      || Array.from(globalThis.crypto?.getRandomValues?.(new Uint32Array(2)) || [Date.now(), Math.random() * 1e9], n => Math.floor(Number(n)).toString(36)).join('');
    return `ui-${Date.now().toString(36)}-${String(random).replace(/[^\x21-\x7E]/g, '').slice(0, 52)}`;
  }

  function createDecisionCommandId(prefix = 'cockpit') {
    const random = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    return `${prefix}-${String(random).replace(/[^a-zA-Z0-9:_-]/g, '').slice(0, 80)}`;
  }

  function decisionMarket(mode, symbol) {
    if (mode === 'cn') return 'CN';
    if (mode === 'hk') return 'HK';
    if (mode === 'jp') return 'JP';
    if (mode === 'kr') return 'KR';
    const normalized = String(symbol || '').toUpperCase();
    if (normalized.endsWith('.HK')) return 'HK';
    if (normalized.endsWith('.T')) return 'JP';
    if (normalized.endsWith('.KS') || normalized.endsWith('.KQ')) return 'KR';
    return 'CN';
  }

  function decisionCurrency(market) {
    return ({ CN:'CNY',HK:'HKD',JP:'JPY',KR:'KRW' })[market] || 'CNY';
  }

  function clearDecisionCountdown() {
    if (decisionCountdownTimer) window.clearInterval(decisionCountdownTimer);
    decisionCountdownTimer = null;
  }

  function setCockpitBusy(busy) {
    cockpitBusy = !!busy;
    ['dcCreatePlan','dcRunRisk','dcPreview','dcRelease','dcConfirm'].forEach((id) => {
      const button = document.getElementById(id);
      if (button) button.setAttribute('aria-busy', String(cockpitBusy));
    });
  }

  function selectedDecisionPlan() {
    return cockpitSnapshot?.selectedPlan || null;
  }

  function latestDecisionExecution(plan = selectedDecisionPlan()) {
    return Array.isArray(plan?.executions) ? plan.executions[0] || null : null;
  }

  function latestDecisionPreflight(plan = selectedDecisionPlan()) {
    return Array.isArray(plan?.riskPreflights) ? plan.riskPreflights[0] || null : null;
  }

  function setDecisionStage(stage = 'EVIDENCE') {
    const order = ['EVIDENCE','PLAN','RISK','PREVIEW','CONFIRM','POSITION','REVIEW'];
    const activeIndex = Math.max(0, order.indexOf(stage));
    document.querySelectorAll('#decisionSteps [data-stage]').forEach((node) => {
      const index = order.indexOf(node.dataset.stage);
      node.classList.toggle('is-done', index >= 0 && index < activeIndex);
      node.classList.toggle('is-active', index === activeIndex);
    });
  }

  function derivedDecisionStage(plan) {
    if (!plan) return 'EVIDENCE';
    const execution = latestDecisionExecution(plan);
    if (plan.status === 'CLOSED' || plan.status === 'REVIEW_PENDING') return 'REVIEW';
    if (plan.status === 'ACTIVE') return 'POSITION';
    if (execution?.status === 'PREVIEWED') return pendingDecisionPreview ? 'CONFIRM' : 'PREVIEW';
    if (['OUTCOME_UNKNOWN','RECONCILIATION_REQUIRED'].includes(execution?.status)) return 'CONFIRM';
    if (latestDecisionPreflight(plan)) return 'RISK';
    return 'PLAN';
  }

  function appendDecisionFact(container, label, value) {
    const row = document.createElement('div');
    row.className = 'decision-fact';
    const name = document.createElement('span');
    const content = document.createElement('strong');
    name.textContent = label;
    content.textContent = String(value ?? '-');
    row.append(name, content);
    container.appendChild(row);
  }

  function renderDecisionPlanList(snapshot) {
    const container = document.getElementById('decisionPlanList');
    if (!container) return;
    container.replaceChildren();
    const plans = Array.isArray(snapshot?.plans?.items) ? snapshot.plans.items : [];
    if (!plans.length) {
      container.textContent = '暂无 Decision 计划；从一个明确、可失效的观点开始。';
      return;
    }
    plans.forEach((plan) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `decision-plan-choice${plan.id === snapshot.selectedPlan?.id ? ' is-selected' : ''}`;
      button.dataset.decisionPlanId = plan.id;
      button.textContent = `${plan.symbol} · ${plan.status}`;
      container.appendChild(button);
    });
  }

  function renderDecisionRecovery(snapshot, plan) {
    const banner = document.getElementById('decisionRecovery');
    if (!banner) return;
    const execution = latestDecisionExecution(plan);
    const recoveryExecutions = snapshot?.recoveryItems?.executions || [];
    const currentRecovery = execution && recoveryExecutions.find((item) => item.id === execution.id);
    let message = '';
    if (execution?.status === 'PREVIEWED' && !pendingDecisionPreview) {
      message = '页面已恢复，但一次性确认能力不会被重新下发。请释放当前预览并重新运行风险预检。';
    } else if (['OUTCOME_UNKNOWN','RECONCILIATION_REQUIRED'].includes(execution?.status)) {
      message = '成交结果需要按冻结的客户订单号核验；系统不会自动再次提交订单。';
    } else if (currentRecovery?.error?.message) {
      message = currentRecovery.error.message;
    }
    banner.hidden = !message;
    banner.textContent = message;
  }

  function renderDecisionRisk(plan) {
    const container = document.getElementById('decisionRiskCard');
    if (!container) return;
    container.replaceChildren();
    if (!plan) {
      container.textContent = '选择或创建计划后运行风险预演。';
      return;
    }
    const preflight = latestDecisionPreflight(plan);
    const execution = latestDecisionExecution(plan);
    appendDecisionFact(container, '计划', `${plan.symbol} · ${plan.status}`);
    appendDecisionFact(container, '版本', `v${plan.version}`);
    appendDecisionFact(container, '风险结论', preflight?.effectiveStatus || '未预检');
    appendDecisionFact(container, '覆盖率', preflight ? `${Number(preflight.coverage_bps || 0) / 100}%` : '-');
    appendDecisionFact(container, '执行状态', execution?.status || '未创建');
    appendDecisionFact(container, '恢复策略', ['OUTCOME_UNKNOWN','RECONCILIATION_REQUIRED'].includes(execution?.status) ? '仅对账，禁止重试确认' : '正常');
  }

  function renderDecisionConfirmation() {
    const card = document.getElementById('decisionConfirmCard');
    const facts = document.getElementById('decisionConfirmFacts');
    const button = document.getElementById('dcConfirm');
    if (!card || !facts || !button) return;
    facts.replaceChildren();
    if (!pendingDecisionPreview?.confirmationToken || !pendingDecisionPreview?.preview?.order) {
      card.hidden = true;
      clearDecisionCountdown();
      return;
    }
    const order = pendingDecisionPreview.preview.order;
    appendDecisionFact(facts, '方向', order.side === 'BUY' ? '买入' : '卖出');
    appendDecisionFact(facts, '证券', order.symbol);
    appendDecisionFact(facts, '数量', `${cn(order.shares)} 股`);
    appendDecisionFact(facts, '预计成交价', `${fmt(order.executionPrice)} ${order.tradeCurrency || ''}`);
    appendDecisionFact(facts, '本币影响', `${cn(order.baseAmount)} ${order.baseCurrency || ''}`);
    card.hidden = false;
    clearDecisionCountdown();
    const label = document.getElementById('decisionConfirmCountdown');
    const tick = () => {
      const remaining = Number(pendingDecisionPreview?.preview?.expiresAt || 0) - Date.now();
      if (label) label.textContent = remaining > 0 ? `确认窗口 ${Math.ceil(remaining / 1000)} 秒` : '确认能力已过期，请释放并重新预检';
      button.disabled = cockpitBusy || remaining <= 0;
      if (remaining <= 0) clearDecisionCountdown();
    };
    tick();
    decisionCountdownTimer = window.setInterval(tick, 250);
  }

  function renderDecisionCockpit(snapshot) {
    cockpitSnapshot = snapshot;
    cockpitWorkflowId = snapshot?.workflow?.id || cockpitWorkflowId;
    cockpitPlanId = snapshot?.selectedPlan?.id || cockpitPlanId;
    const plan = snapshot?.selectedPlan || null;
    const status = document.getElementById('cockpitStatus');
    if (status) status.textContent = plan ? `${plan.symbol} · ${plan.status}` : '等待首个 DRAFT';
    const state = document.getElementById('decisionPlanState');
    if (state) state.textContent = plan?.status || 'NO PLAN';
    renderDecisionPlanList(snapshot);
    renderDecisionRisk(plan);
    renderDecisionRecovery(snapshot, plan);
    setDecisionStage(derivedDecisionStage(plan));
    renderDecisionConfirmation();
    const allowed = new Set(plan?.allowedCommands || ['CREATE_PLAN']);
    const latestExecution = latestDecisionExecution(plan);
    const createButton = document.getElementById('dcCreatePlan');
    const riskButton = document.getElementById('dcRunRisk');
    const previewButton = document.getElementById('dcPreview');
    const releaseButton = document.getElementById('dcRelease');
    if (createButton) createButton.disabled = cockpitBusy;
    if (riskButton) riskButton.disabled = cockpitBusy || !plan || !['DRAFT','RISK_PENDING','READY','ACTIVE'].includes(plan.status);
    if (previewButton) previewButton.disabled = cockpitBusy || !allowed.has('CREATE_PAPER_PREVIEW');
    if (releaseButton) releaseButton.disabled = cockpitBusy || !latestExecution || !['PREVIEWED','EXPIRED','PREVIEW_FAILED'].includes(latestExecution.status);
  }

  async function ensureDecisionWorkflow() {
    const probe = await API.decisionCockpit(AppState.mode(), cockpitWorkflowId, cockpitPlanId);
    if (probe.ok && probe.data?.snapshot?.workflow) return probe;
    if (!probe.ok && !['WORKFLOW_NOT_FOUND',''].includes(probe.errorCode)) return probe;
    const created = await API.decisionCreateWorkflow(AppState.mode(), cockpitPlanId);
    if (!created.ok) return created;
    cockpitWorkflowId = created.data?.workflow?.id || '';
    return API.decisionCockpit(AppState.mode(), cockpitWorkflowId, cockpitPlanId);
  }

  async function loadCockpit() {
    if (cockpitBusy) return;
    setCockpitBusy(true);
    try {
      const result = await ensureDecisionWorkflow();
      if (!result.ok) {
        Toast.show(`驾驶舱加载失败：${result.error}`, true);
        return;
      }
      renderDecisionCockpit(result.data?.snapshot || {});
      await loadSummary();
    } finally {
      setCockpitBusy(false);
      if (cockpitSnapshot) renderDecisionCockpit(cockpitSnapshot);
    }
  }

  async function selectDecisionPlan(planId) {
    if (!planId || cockpitBusy) return;
    cockpitPlanId = planId;
    const result = await API.decisionCockpit(AppState.mode(), cockpitWorkflowId, cockpitPlanId);
    if (!result.ok) return Toast.show(`计划加载失败：${result.error}`, true);
    renderDecisionCockpit(result.data?.snapshot || {});
  }

  async function createDecisionPlan() {
    if (cockpitBusy) return;
    const symbol = document.getElementById('dcSymbol')?.value.trim().toUpperCase() || '';
    const thesis = document.getElementById('dcThesis')?.value.trim() || '';
    const shares = Math.floor(Number(document.getElementById('dcShares')?.value || 0));
    const stopPrice = Number(document.getElementById('dcStopPrice')?.value || 0);
    if (!symbol || !thesis || !Number.isSafeInteger(shares) || shares <= 0) {
      Toast.show('请填写证券代码、决策论点和正整数目标股数', true);
      return;
    }
    setCockpitBusy(true);
    try {
      if (!cockpitWorkflowId) {
        const ready = await ensureDecisionWorkflow();
        if (!ready.ok) throw new Error(ready.error || '工作流初始化失败');
        renderDecisionCockpit(ready.data?.snapshot || {});
      }
      const market = decisionMarket(AppState.mode(), symbol);
      const result = await API.decisionCommand({
        commandId:createDecisionCommandId('create-plan'),workflowId:cockpitWorkflowId,type:'CREATE_PLAN',payload:{
          mode:AppState.mode(),accountAlias:`market-hub:${AppState.mode()}`,market,symbol,side:'BUY',
          revision:{ thesis,targetShares:shares,currency:decisionCurrency(market),maxSlippageBps:20,evidenceIds:[],...(stopPrice>0?{ stopPrice }: {}) }
        }
      });
      if (!result.ok) return Toast.show(`计划创建失败：${result.error}`, true);
      cockpitPlanId = result.data?.resource?.plan?.id || '';
      Toast.show('Decision DRAFT 已创建');
    } catch (error) {
      Toast.show(`计划创建失败：${error.message || error}`, true);
    } finally {
      setCockpitBusy(false);
      await loadCockpit();
    }
  }

  async function runDecisionRisk() {
    const plan = selectedDecisionPlan();
    if (!plan || cockpitBusy) return;
    setCockpitBusy(true);
    try {
      const shares = Math.floor(Number(document.getElementById('dcShares')?.value || 0));
      const result = await API.decisionCommand({
        commandId:createDecisionCommandId('risk'),workflowId:cockpitWorkflowId,type:'RUN_RISK_PREFLIGHT',
        targetId:plan.id,entity:plan,payload:{ actionRole:plan.status === 'ACTIVE' ? 'ADD' : 'ENTRY',shares }
      });
      Toast.show(result.ok ? '风险预演已完成' : `风险预演失败：${result.error}`, !result.ok);
    } finally {
      setCockpitBusy(false);
      await loadCockpit();
    }
  }

  async function previewDecision() {
    const plan = selectedDecisionPlan(); const preflight = latestDecisionPreflight(plan);
    if (!plan || !preflight || cockpitBusy) return;
    pendingDecisionPreview = null;
    setCockpitBusy(true);
    try {
      const result = await API.decisionCommand({
        commandId:createDecisionCommandId('preview'),workflowId:cockpitWorkflowId,type:'CREATE_PAPER_PREVIEW',
        targetId:preflight.id,entity:plan,payload:{}
      });
      if (!result.ok || !result.data?.resource?.preview?.confirmationToken) {
        Toast.show(`Paper 预览失败：${result.error || '确认能力未签发'}`, true);
        return;
      }
      pendingDecisionPreview = {
        confirmationToken:result.data.resource.preview.confirmationToken,
        preview:result.data.resource.preview,
        execution:result.data.resource.execution
      };
      renderDecisionConfirmation();
      Toast.show('Paper 预览已冻结，请显式确认');
    } finally {
      setCockpitBusy(false);
      const refreshed = await API.decisionCockpit(AppState.mode(), cockpitWorkflowId, cockpitPlanId);
      if (refreshed.ok) renderDecisionCockpit(refreshed.data?.snapshot || {});
    }
  }

  async function confirmDecision() {
    const capability = pendingDecisionPreview;
    if (!capability?.confirmationToken || cockpitBusy) return;
    setCockpitBusy(true);
    try {
      const result = await API.decisionCommand({
        commandId:createDecisionCommandId('confirm'),workflowId:cockpitWorkflowId,type:'CONFIRM_EXECUTION',
        targetId:capability.execution.id,entity:capability.execution,
        payload:{ confirmationToken:capability.confirmationToken }
      });
      Toast.show(result.ok ? 'Decision Paper 订单已成交' : `确认结果：${result.error}`, !result.ok);
    } finally {
      pendingDecisionPreview = null;
      clearDecisionCountdown();
      setCockpitBusy(false);
      await loadCockpit();
    }
  }

  async function releaseDecision() {
    const execution = pendingDecisionPreview?.execution || latestDecisionExecution();
    if (!execution || cockpitBusy) return;
    setCockpitBusy(true);
    try {
      const result = await API.decisionRecover({
        commandId:createDecisionCommandId('release'),workflowId:cockpitWorkflowId,
        execution,action:'RELEASE_AND_REPREFLIGHT'
      });
      Toast.show(result.ok ? '预览已释放，请重新运行风险预演' : `释放失败：${result.error}`, !result.ok);
    } finally {
      pendingDecisionPreview = null;
      clearDecisionCountdown();
      setCockpitBusy(false);
      await loadCockpit();
    }
  }

  function setButtonBusy(id, busy, busyText = '处理中...') {
    const button = document.getElementById(id);
    if (!button) return;
    if (!button.dataset.idleText) button.dataset.idleText = button.textContent;
    button.disabled = !!busy;
    button.setAttribute('aria-disabled', String(!!busy));
    button.textContent = busy ? busyText : button.dataset.idleText;
  }

  function setOrderInputsLocked(locked) {
    ['simCode', 'simBudget', 'simSellShares', 'simAsOf', 'simPreviewBuy', 'simPreviewSell', 'simCancelButton'].forEach((id) => {
      const element = document.getElementById(id);
      if (!element) return;
      element.disabled = !!locked;
      element.setAttribute('aria-disabled', String(!!locked));
    });
  }

  function resetConfirmButton() {
    const button = document.getElementById('simConfirmButton');
    if (!button) return;
    button.dataset.idleText = '确认模拟订单';
    button.textContent = '确认模拟订单';
    button.disabled = false;
    button.setAttribute('aria-disabled', 'false');
  }

  function updateTradeAvailability(asOf = currentReplayAsOf()) {
    const disabled = !!normalizeReplayDate(asOf);
    const panel = document.getElementById('simTradePanel');
    panel?.setAttribute('aria-disabled', String(disabled));
    ['simCode', 'simBudget', 'simSellShares', 'simPreviewBuy', 'simPreviewSell'].forEach((id) => {
      const element = document.getElementById(id);
      if (element) {
        element.disabled = disabled;
        element.setAttribute('aria-disabled', String(disabled));
      }
    });
    if (disabled) cancelPreview(false);
  }

  function clearCountdown() {
    if (countdownTimer) window.clearInterval(countdownTimer);
    countdownTimer = null;
  }

  function cancelPreview(showMessage = true) {
    pendingPreview = null;
    clearCountdown();
    const panel = document.getElementById('simConfirmPanel');
    if (panel) panel.hidden = true;
    const details = document.getElementById('simConfirmDetails');
    if (details) details.replaceChildren();
    resetConfirmButton();
    if (showMessage) Toast.show('订单预览已取消');
  }

  function startCountdown(preview) {
    clearCountdown();
    const label = document.getElementById('simConfirmCountdown');
    const safeUntil = Math.min(Number(preview.expiresAt || 0), Number(preview.order?.quoteCapturedAt || 0) + 4500);
    const tick = () => {
      if (preview.outcomeUnknown) {
        if (label) label.textContent = '成交结果未知；将按客户订单号只读核验，不会再次提交确认';
        const verifyButton = document.getElementById('simConfirmButton');
        if (verifyButton && !confirmBusy) {
          verifyButton.disabled = false;
          verifyButton.setAttribute('aria-disabled', 'false');
        }
        clearCountdown();
        return;
      }
      const remainingMs = safeUntil - Date.now();
      if (label) label.textContent = remainingMs > 0 ? `行情确认窗口 ${Math.ceil(remainingMs / 1000)} 秒` : '行情快照已过期，请重新预览';
      const button = document.getElementById('simConfirmButton');
      if (button && !confirmBusy) {
        button.disabled = remainingMs <= 0;
        button.setAttribute('aria-disabled', String(remainingMs <= 0));
      }
      if (remainingMs <= 0) clearCountdown();
    };
    tick();
    countdownTimer = window.setInterval(tick, 250);
  }

  function renderPreview(preview) {
    const panel = document.getElementById('simConfirmPanel');
    const details = document.getElementById('simConfirmDetails');
    const title = document.getElementById('simConfirmTitle');
    const status = document.getElementById('simConfirmActionStatus');
    if (!panel || !details || !preview?.order) return;
    resetConfirmButton();
    const order = preview.order;
    if (title) title.textContent = `确认模拟${order.side === 'BUY' ? '买入' : '卖出'} · ${order.symbol}`;
    details.replaceChildren();
    [
      ['方向', order.side === 'BUY' ? '买入' : '卖出'],
      ['数量', `${cn(order.shares)} 股`],
      ['交易规则', `每手 ${cn(order.lotSize)} 股 · Tick ${fmt(order.tickSize)}`],
      ['行情价', `${fmt(order.referencePrice)} ${order.tradeCurrency || ''}`],
      ['预计成交价', `${fmt(order.executionPrice)} ${order.tradeCurrency || ''}`],
      ['成交毛额', `${cn(order.grossAmount)} ${order.tradeCurrency || ''}`],
      ['费用', `${cn(order.fees)} ${order.tradeCurrency || ''}`],
      ['滑点成本', `${cn(order.slippage)} ${order.tradeCurrency || ''}`],
      ['本币现金影响', `${cn(order.baseAmount)} ${order.baseCurrency || ''}`],
      ['汇率', `${fmt(order.fx?.rate)} ${order.fx?.from || ''}/${order.fx?.to || ''}`],
      ['行情来源', order.quoteSource || '-'],
      ['费用模型', order.feeModelVersion || '-'],
      ['市场', marketModeLabel(AppState.mode())]
    ].forEach(([label, value]) => {
      const metric = document.createElement('div');
      metric.className = 'confirm-panel__metric';
      metric.textContent = `${label}：${value}`;
      details.appendChild(metric);
    });
    if (status) status.textContent = '行情、汇率、滑点、费用与账户版本已冻结；核对后再确认。';
    panel.hidden = false;
    startCountdown(preview);
    panel.scrollIntoView({ block: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }

  function bindPreviewInvalidation() {
    if (inputsBound) return;
    inputsBound = true;
    ['simCode', 'simBudget', 'simSellShares'].forEach((id) => {
      document.getElementById(id)?.addEventListener('input', () => {
        if (pendingPreview) cancelPreview(false);
      });
    });
    document.getElementById('candidateCard')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-sim-add-index]');
      if (!button) return;
      const item = liveCandidates[Number(button.dataset.simAddIndex)];
      if (!item) return;
      void addToPlan(item.code, item.name, item.tag, item.levels?.attack, item.levels?.defend, item.levels?.invalid);
    });
    document.getElementById('planPoolCard')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-sim-remove-code]');
      if (button) void removePlan(button.dataset.simRemoveCode || '');
    });
    document.getElementById('decisionPlanList')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-decision-plan-id]');
      if (button) void selectDecisionPlan(button.dataset.decisionPlanId || '');
    });
  }

  async function previewOrder(side) {
    if (ensureLiveMode(`预览模拟${side === 'BUY' ? '买入' : '卖出'}`) || previewBusy || confirmBusy) return;
    const symbol = document.getElementById('simCode')?.value.trim() || '';
    const budget = Number(document.getElementById('simBudget')?.value || 0);
    const shares = Math.floor(Number(document.getElementById('simSellShares')?.value || 0));
    if (!symbol) { Toast.show('请输入证券代码', true); return; }
    if (side === 'BUY' && (!Number.isFinite(budget) || budget <= 0)) { Toast.show('买入预算必须大于 0', true); return; }
    if (side === 'SELL' && (!Number.isSafeInteger(shares) || shares <= 0)) { Toast.show('卖出股数必须是正整数', true); return; }
    cancelPreview(false);
    previewBusy = true;
    setButtonBusy(side === 'BUY' ? 'simPreviewBuy' : 'simPreviewSell', true, '正在预览...');
    try {
      const result = await API.paperOrderPreview(AppState.mode(), { symbol, side, budget, shares }, createClientOrderId());
      if (!result.ok || !result.data?.confirmationToken) {
        Toast.show(`预览失败：${result.error || '未知错误'}`, true);
        return;
      }
      pendingPreview = result.data;
      renderPreview(pendingPreview);
    } finally {
      previewBusy = false;
      setButtonBusy(side === 'BUY' ? 'simPreviewBuy' : 'simPreviewSell', false);
    }
  }

  async function confirmPreview() {
    if (!pendingPreview?.confirmationToken || confirmBusy) return;
    const verifyingUnknownOutcome = !!pendingPreview.outcomeUnknown;
    confirmBusy = true;
    setButtonBusy('simConfirmButton', true, verifyingUnknownOutcome ? '核验中...' : '确认中...');
    setOrderInputsLocked(true);
    const status = document.getElementById('simConfirmActionStatus');
    if (status) status.textContent = verifyingUnknownOutcome
      ? '正在按客户订单号查询成交结果，不会再次提交确认。'
      : '正在提交确认；网络超时时不会自动重试。';
    try {
      const result = verifyingUnknownOutcome
        ? await API.paperOrderByClientId(AppState.mode(), pendingPreview.order?.clientOrderId)
        : await API.paperOrderConfirm(pendingPreview.confirmationToken, pendingPreview.order?.accountVersion);
      if (!result.ok) {
        if (status) status.textContent = `${verifyingUnknownOutcome ? '核验' : '确认'}未完成：${result.error}`;
        Toast.show(`${verifyingUnknownOutcome ? '核验' : '确认'}失败：${result.error}`, true);
        if (result.outcomeUnknown && pendingPreview) {
          pendingPreview.outcomeUnknown = true;
          const button = document.getElementById('simConfirmButton');
          if (button) {
            button.dataset.idleText = '核验成交结果';
            button.textContent = '核验成交结果';
          }
        }
        if (['CONFIRMATION_EXPIRED', 'QUOTE_STALE', 'CONFIRMATION_REQUIRED'].includes(result.errorCode)) cancelPreview(false);
        return;
      }
      const order = result.data?.order || {};
      pendingPreview = null;
      clearCountdown();
      document.getElementById('simConfirmPanel').hidden = true;
      Toast.show(`模拟订单已成交：${order.symbol || ''} ${cn(order.shares || 0)} 股`);
      await loadSummary();
    } finally {
      confirmBusy = false;
      setButtonBusy('simConfirmButton', false);
      setOrderInputsLocked(false);
      updateTradeAvailability(currentReplayAsOf());
      if (pendingPreview) startCountdown(pendingPreview);
    }
  }

  function normalizeReplayDate(value = '') {
    const text = String(value || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  }

  function replayInputEl() {
    return document.getElementById('simAsOf');
  }

  function currentReplayAsOf() {
    const fromInput = normalizeReplayDate(replayInputEl()?.value || '');
    if (fromInput) {
      AppState.set('simAsOf', fromInput);
      return fromInput;
    }
    return normalizeReplayDate(AppState.get('simAsOf') || '');
  }

  function syncReplayInput(value = '') {
    const normalized = normalizeReplayDate(value);
    const el = replayInputEl();
    if (el && !el.matches(':focus')) el.value = normalized;
    AppState.set('simAsOf', normalized);
    return normalized;
  }

  function ensureLiveMode(actionLabel = '该操作') {
    const asOf = currentReplayAsOf();
    if (!asOf) return '';
    const statusEl = document.getElementById('simStatus');
    if (statusEl) statusEl.textContent = `历史回放 ${asOf} 下不支持${actionLabel}`;
    Toast.show(`历史回放 ${asOf} 下不支持${actionLabel}`, true);
    return asOf;
  }

  function renderDigest(digest = {}) {
    const snapshot = digest.snapshot || {};
    const goals = digest.goals || {};
    const auto = digest.auto || {};
    const diagnostics = digest.diagnostics || {};
    const planPreview = Array.isArray(digest.planPreview) ? digest.planPreview : [];
    const warnings = Array.isArray(digest.warnings) ? digest.warnings : [];
    const actions = Array.isArray(digest.actions) ? digest.actions : [];
    const replay = digest.replayContext || null;

    const digestCard = document.getElementById('simDigestCard');
    if (digestCard) digestCard.innerHTML = `${T.sectionHead('执行摘要', digest.stage || '待命')}${T.metricGrid([
      { label: '总资产', value: cn(snapshot.equity || 0) },
      { label: '现金占比', value: `${fmt(snapshot.cashPct || 0)}%`, cls: Number(snapshot.cashPct || 0) >= 35 ? 'up' : '' },
      { label: '仓位暴露', value: `${fmt(snapshot.exposurePct || 0)}%`, cls: Number(snapshot.exposurePct || 0) > 75 ? 'down' : '' },
      { label: '建议预算', value: cn(snapshot.recommendedBudget || 0) },
      { label: '计划池', value: cn(snapshot.planCount || 0) },
      { label: '持仓数', value: cn(snapshot.holdingsCount || 0) },
      { label: '闭环成交', value: cn(snapshot.closedCount || 0) },
      { label: '胜率', value: `${fmt(snapshot.winRate || 0)}%`, cls: Number(snapshot.winRate || 0) >= 50 ? 'up' : '' }
    ])}<div class="t-copy mt-2">${escapeHtml(digest.summary || '暂无执行摘要')}</div>${replay?.enabled ? `<div class="t-label mt-1">历史回放：${escapeHtml(replay.asOfDate || '-')}</div>` : ''}`;

    const goalCard = document.getElementById('simGoalCard');
    if (goalCard) goalCard.innerHTML = `${T.sectionHead('目标进度')}${T.metricGrid([
      { label: '日目标', value: goals.dailyPct ? `${fmt(goals.dailyPct)}%` : '-' },
      { label: '月目标', value: goals.monthlyPct ? `${fmt(goals.monthlyPct)}%` : '-' },
      { label: '日金额', value: cn(goals.dailyAmount || 0) },
      { label: '已实现', value: cn(diagnostics.realizedPnl || 0), cls: Number(diagnostics.realizedPnl || 0) >= 0 ? 'up' : 'down' },
      { label: '日进度', value: goals.dailyGoalProgress != null ? `${fmt(goals.dailyGoalProgress)}%` : '-' },
      { label: '月进度', value: goals.monthlyGoalProgress != null ? `${fmt(goals.monthlyGoalProgress)}%` : '-' },
      { label: '金额进度', value: goals.amountGoalProgress != null ? `${fmt(goals.amountGoalProgress)}%` : '-' },
      { label: '卖出样本', value: cn(diagnostics.closedCount || 0) }
    ])}
      <div class="t-label mt-1">${escapeHtml(diagnostics.closeReviewAt ? `最近收盘复盘 ${new Date(diagnostics.closeReviewAt).toLocaleString()}` : '暂无收盘复盘')}</div>
      <div class="t-label mt-1">${escapeHtml(diagnostics.morningBriefAt ? `最近晨会简报 ${new Date(diagnostics.morningBriefAt).toLocaleString()}` : '暂无晨会简报')}</div>`;

    const engineCard = document.getElementById('simEngineCard');
    if (engineCard) engineCard.innerHTML = `${T.sectionHead('自动引擎', auto.enabled ? '运行中' : '手动')}${T.metricGrid([
      { label: '状态', value: auto.enabled ? '开启' : '关闭', cls: auto.enabled ? 'up' : '' },
      { label: '买入阈值', value: cn(auto.buyThreshold || 0) },
      { label: '卖出阈值', value: cn(auto.sellThreshold || 0) },
      { label: '巡检间隔', value: auto.intervalMin ? `${cn(auto.intervalMin)} 分钟` : '-' },
      { label: '单次预算', value: cn(auto.maxBuyBudget || 0) },
      { label: '行为日志', value: cn(diagnostics.behaviorCount || 0) },
      { label: '市场日志', value: cn(diagnostics.marketLogCount || 0) },
      { label: '胜利单', value: cn(diagnostics.winTrades || 0) }
    ])}
      <div class="t-label mt-1">${escapeHtml(auto.lastRunAt ? `最近自动检查 ${new Date(auto.lastRunAt).toLocaleString()}` : '暂无自动检查')}</div>
      <div class="t-copy mt-1">${escapeHtml(auto.lastAction || '暂无自动动作')}</div>`;

    const planOpsCard = document.getElementById('simPlanOpsCard');
    if (planOpsCard) planOpsCard.innerHTML = `${T.sectionHead('执行准备')}${planPreview.length
      ? planPreview.map(item => `<div class="t-card--mini mb-1">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
            <b>${escapeHtml(item.code || '-')} ${escapeHtml(item.name || '')}</b>
            <span class="${tagClass(item.tag)}">${escapeHtml(item.tag || '观察')}</span>
          </div>
          <div class="t-label mt-1">${escapeHtml(item.market ? marketModeLabel(item.market) : '-')} ｜ 进攻 ${fmt(item.attack)} ｜ 防守 ${fmt(item.defend)} ｜ 失效 ${fmt(item.invalid)}</div>
        </div>`).join('')
      : T.empty('暂无计划池候选')}
      <div class="mt-2">${T.sectionHead('警示与动作')}${warnings.length
        ? warnings.map(item => `<div class="t-card--mini mb-1">${escapeHtml(item)}</div>`).join('')
        : T.empty('当前没有新增执行警示')}
      ${actions.length
        ? actions.map(item => `<div class="t-card--mini mb-1">${escapeHtml(item)}</div>`).join('')
        : ''}</div>`;
  }

  function renderDiscipline(behaviorLogs = [], marketLogs = []) {
    const card = document.getElementById('disciplineCard');
    if (!card) return;
    card.innerHTML = `${T.sectionHead('执行纪律看板')}
      <div class="g-2">
        <div class="t-card--mini"><b>行为记录</b><div class="t-label mt-1">${behaviorLogs.slice(0, 6).map(i => `${new Date(i.time).toLocaleTimeString()} ${escapeHtml(i.text)}`).join('<br>') || '暂无'}</div></div>
        <div class="t-card--mini"><b>市场记录</b><div class="t-label mt-1">${marketLogs.slice(0, 6).map(i => `${new Date(i.time).toLocaleTimeString()} ${escapeHtml(i.text)}`).join('<br>') || '暂无'}</div></div>
      </div>`;
  }

  function renderRiskRadar(positions = [], equity = 0) {
    const card = document.getElementById('riskRadar');
    if (!card) return;
    const top = [...positions].sort((a, b) => Number(b.value || 0) - Number(a.value || 0))[0];
    const concentration = top && equity > 0 ? Number((top.value / equity * 100).toFixed(1)) : 0;
    card.innerHTML = `${T.sectionHead('持仓风险雷达')}${T.metricGrid([
      { label: '持仓数量', value: cn(positions.length) },
      { label: '最大集中度', value: `${concentration}%`, cls: concentration > 35 ? 'down' : 'up' },
      { label: '第一大持仓', value: escapeHtml(top?.code || '-') },
      { label: '监控状态', value: concentration > 35 ? '偏集中' : '可控' }
    ])}`;
  }

  async function loadSummary() {
    const asOf = currentReplayAsOf();
    const statusEl = document.getElementById('simStatus');
    if (statusEl) statusEl.textContent = asOf ? `历史回放 ${asOf}` : '正在读取 Paper v3 统一账本与盯市估值';
    const legacyResult = await API.simSummary(AppState.mode(), asOf);
    if (!legacyResult.ok) {
      if (statusEl) statusEl.textContent = `${asOf ? '历史回放' : 'Paper v3 账户'}加载失败：${legacyResult.error}`;
      Toast.show(`模拟账户加载失败：${legacyResult.error}`, true);
      return;
    }
    const j = legacyResult;
    syncReplayInput(j?.replayContext?.asOfDate || j?.digest?.replayContext?.asOfDate || asOf);
    const summary = {
      initialCapital: j.initialCapital || 0,
      cash: j.cash || 0,
      equity: j.equity || 0,
      totalPnl: j.totalPnl ?? null,
      totalPct: j.totalPct ?? null,
      dayPnl: j.dayPnl ?? null,
      dayPct: j.dayPct ?? null,
      monPnl: j.monPnl ?? null,
      monPct: j.monPct ?? null
    };
    const positions = j.positions || [];
    const trades = j.trades || [];
    const marketValue = Number(j.marketValue || 0);
    const behaviorLogs = j.behaviorLogs || [];
    const marketLogs = j.marketLogs || [];
    const digest = {
      ...(j.digest || {}),
      snapshot: {
        ...(j.digest?.snapshot || {}),
        equity: summary.equity,
        cashPct: summary.equity > 0 ? summary.cash / summary.equity * 100 : 0,
        exposurePct: summary.equity > 0 ? marketValue / summary.equity * 100 : 0,
        holdingsCount: positions.length,
        closedCount: trades.filter(item => item.side === 'SELL').length
      }
    };
    const replay = digest.replayContext || j.replayContext || null;
    AppState.set('simReplaySummaryPayload', replay?.enabled ? j : null);
    if (statusEl) statusEl.textContent = asOf
      ? `历史回放 ${asOf} · 旧账本只读快照`
      : `Paper v3 统一账本 · ${j.baseCurrency || 'CNY'} · 估值${j.valuationStatus || 'PARTIAL'} ${fmt(j.valuationCoveragePct ?? 0)}%`;
    bindPreviewInvalidation();
    updateTradeAvailability(asOf);

    const el = document.getElementById('simSummary');
    if (el) el.innerHTML = `${T.sectionHead(asOf ? '历史模拟账户概览' : 'Paper v3 账户概览', asOf ? '只读回放' : (j.baseCurrency || 'CNY'))}${T.metricGrid([
      { label: '初始资金', value: cn(summary.initialCapital) },
      { label: '现金', value: cn(summary.cash) },
      { label: '总资产', value: cn(summary.equity) },
      { label: '累计盈亏', value: summary.totalPnl == null ? '估值未完整' : `${cn(summary.totalPnl)} (${fmt(summary.totalPct)}%)`, cls: summary.totalPnl == null ? '' : (Number(summary.totalPnl) >= 0 ? 'up' : 'down') },
      { label: '持仓数', value: cn(positions.length) },
      { label: '成交数', value: cn(trades.length) }
    ])}${replay?.enabled ? `<div class="t-label mt-2">历史回放：${escapeHtml(replay.asOfDate || '-')} ｜ 旧账本快照只读，不允许提交订单。</div>` : `<div class="t-label mt-2">Paper v3 是唯一实时成交真源；估值状态 ${escapeHtml(j.valuationStatus || 'PARTIAL')}，覆盖率 ${fmt(j.valuationCoveragePct ?? 0)}%。缺失行情或汇率时保持 PARTIAL/STALE，不用成本价冒充市价。</div>`}`;

    const posEl = document.getElementById('simPositions');
    if (posEl) posEl.innerHTML = `${T.sectionHead('持仓')}${positions.length ? positions.map(i => `<div class="t-card--mini mb-1">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
        <b>${escapeHtml(i.code)} ${escapeHtml(i.market || '')}</b>
        <span class="${Number(i.pnl || 0) >= 0 ? 'up' : 'down'}">${cn(i.pnl || 0)}</span>
      </div>
      <div class="t-label">${cn(i.shares)} 股 ｜ 平均成本 ${fmt(i.cost)} ｜ ${i.price == null ? '行情缺失' : `现价 ${fmt(i.price)} ｜ 市值 ${cn(i.value)}`} ｜ ${escapeHtml(i.quoteStatus || '')}</div>
    </div>`).join('') : T.empty('暂无持仓')}`;

    const tradeEl = document.getElementById('simTrades');
    if (tradeEl) tradeEl.innerHTML = `${T.sectionHead('交易记录')}${trades.slice(0, 12).map(i => `<div class="t-card--mini mb-1">
      ${escapeHtml(i.side)} ${escapeHtml(i.code)} ${cn(i.shares)} @ ${fmt(i.price)}<div class="t-label">${new Date(i.time).toLocaleString()}${i.status ? ` ｜ ${escapeHtml(i.status)}` : ''}${i.pnl != null ? ` ｜ pnl ${cn(i.pnl)}` : ''}</div>
    </div>`).join('') || T.empty('暂无交易')}`;

    if (j.goals) {
      if (document.getElementById('goalDailyPct')) document.getElementById('goalDailyPct').value = j.goals.dailyPct ?? '';
      if (document.getElementById('goalMonthPct')) document.getElementById('goalMonthPct').value = j.goals.monthlyPct ?? '';
      if (document.getElementById('goalDailyAmt')) document.getElementById('goalDailyAmt').value = j.goals.dailyAmount ?? '';
    }
    if (digest.auto) {
      if (document.getElementById('simAutoEnabled')) document.getElementById('simAutoEnabled').checked = !!digest.auto.enabled;
      if (document.getElementById('simBuyTh')) document.getElementById('simBuyTh').value = digest.auto.buyThreshold ?? '';
      if (document.getElementById('simSellTh')) document.getElementById('simSellTh').value = digest.auto.sellThreshold ?? '';
      if (document.getElementById('simMaxBudget')) document.getElementById('simMaxBudget').value = digest.auto.maxBuyBudget ?? '';
      if (document.getElementById('simInterval')) document.getElementById('simInterval').value = digest.auto.intervalMin ?? '';
    }

    renderDigest(digest);
    renderDiscipline(behaviorLogs, marketLogs);
    renderRiskRadar(positions, summary.equity);
  }

  async function buy() {
    return previewOrder('BUY');
  }

  async function sell() {
    return previewOrder('SELL');
  }

  async function saveGoals() {
    if (ensureLiveMode('保存收益目标')) return;
    const j = await API.simGoals(AppState.mode(), {
      dailyPct: Number(document.getElementById('goalDailyPct')?.value || 0),
      monthPct: Number(document.getElementById('goalMonthPct')?.value || 0),
      dailyAmt: Number(document.getElementById('goalDailyAmt')?.value || 0)
    });
    Toast.show(j.ok ? '收益目标已保存' : `保存失败：${j.error}`, !j.ok);
    if (j.ok) loadSummary();
  }

  async function saveAuto() {
    if (ensureLiveMode('保存自动策略')) return;
    const j = await API.simAuto(AppState.mode(), {
      enabled: document.getElementById('simAutoEnabled')?.checked || false,
      buyThreshold: Number(document.getElementById('simBuyTh')?.value || 0),
      sellThreshold: Number(document.getElementById('simSellTh')?.value || 0),
      maxBuyBudget: Number(document.getElementById('simMaxBudget')?.value || 0),
      intervalMin: Number(document.getElementById('simInterval')?.value || 0)
    });
    Toast.show(j.ok ? '自动策略已保存' : `保存失败：${j.error}`, !j.ok);
    if (j.ok) loadSummary();
  }

  async function autoNow() {
    if (ensureLiveMode('执行自动决策') || autoRunBusy) return;
    autoRunBusy = true;
    setButtonBusy('simAutoNowButton', true, '执行中...');
    try {
      const j = await API.simAutoNow(AppState.mode());
      Toast.show(j.ok ? '自动决策已执行' : `失败：${j.error}`, !j.ok);
      if (j.ok) loadSummary();
    } finally {
      autoRunBusy = false;
      setButtonBusy('simAutoNowButton', false);
    }
  }

  async function closeReview() {
    if (ensureLiveMode('执行收盘复盘')) return;
    const j = await API.closeReviewNow(AppState.mode());
    Toast.show(j.ok ? '收盘复盘已执行' : `失败：${j.error}`, !j.ok);
    if (j.ok) loadSummary();
  }

  async function addLog(type) {
    if (ensureLiveMode('记录日志')) return;
    const inputId = type === 'behavior' ? 'behaviorLogInput' : 'marketLogInput';
    const text = document.getElementById(inputId)?.value.trim();
    if (!text) return;
    const j = await API.simLog(AppState.mode(), type, text);
    if (!j.ok) {
      Toast.show(`记录失败：${j.error}`, true);
      return;
    }
    document.getElementById(inputId).value = '';
    Toast.show('日志已记录');
    loadSummary();
  }

  async function loadCandidates() {
    const asOf = currentReplayAsOf();
    const filter = document.getElementById('candidateFilter')?.value || 'all';
    if (asOf) {
      const replay = await API.candidates(AppState.mode(), filter, asOf);
      const snapshot = AppState.get('simReplaySummaryPayload') || {};
      const fallbackList = Array.isArray(snapshot.candidateSnapshot) ? snapshot.candidateSnapshot : [];
      const hasReplayData = replay.ok && replay.replayContext?.enabled;
      const list = hasReplayData
        ? (replay.list || [])
        : (filter === 'all' ? fallbackList : fallbackList.filter(item => String(item?.tag || '').trim() === filter));
      const el = document.getElementById('candidateCard');
      if (el) el.innerHTML = `${T.sectionHead(`${marketModeLabel(AppState.mode())}候选榜`, `历史快照 ${asOf}`)}${list.length
        ? list.map((item, idx) => `<div class="t-card--mini mb-1">
            <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
              <b>${cn(idx + 1)}. ${escapeHtml(item.code || '-')} ${escapeHtml(item.name || '')}</b>
              <span class="${tagClass(item.tag)}">${escapeHtml(item.tag || '观察')}</span>
            </div>
            <div class="t-label mt-1">${escapeHtml(item.market ? marketModeLabel(item.market) : marketModeLabel(AppState.mode()))} ｜ 分数 ${cn(item.score || 0)}${Number.isFinite(Number(item.contextScoreDelta)) ? ` ｜ 环境修正 ${Number(item.contextScoreDelta || 0) > 0 ? '+' : ''}${cn(item.contextScoreDelta || 0)}` : ''}</div>
            <div class="t-copy mt-1">进攻 ${fmt(item?.levels?.attack)} ｜ 防守 ${fmt(item?.levels?.defend)} ｜ 失效 ${fmt(item?.levels?.invalid)}</div>
            ${item.environmentNote ? `<div class="t-label mt-1">${escapeHtml(item.environmentNote)}</div>` : ''}
          </div>`).join('')
        : T.empty(`历史回放 ${asOf} 还没有候选快照${filter !== 'all' ? `（筛选：${escapeHtml(filter)}）` : ''}`)}`;
      if (el && replay.marketContext?.regime) {
        el.innerHTML = `<div class="t-card--mini mb-2"><b>环境风向</b><div class="t-label mt-1">${escapeHtml(replay.marketContext.regime)} ｜ 修正 ${escapeHtml(`${Number(replay.marketContext.combinedDelta || 0) > 0 ? '+' : ''}${cn(replay.marketContext.combinedDelta || 0)}`)}</div><div class="t-copy mt-1">${escapeHtml(replay.marketContext.summary || '暂无环境摘要')}</div></div>${el.innerHTML}`;
      }
      if (el && hasReplayData && replay.replayContext?.summary) {
        el.innerHTML = `<div class="t-label mb-2">${escapeHtml(replay.replayContext.summary)}</div>${el.innerHTML}`;
      }
      const bc = document.getElementById('battleCard');
      const leader = list[0] || null;
      if (bc) bc.innerHTML = leader
        ? `<b>📌 历史作战卡</b><br>主看：${escapeHtml(leader.code)} ${escapeHtml(leader.name || '')} <span class="${tagClass(leader.tag)}">${escapeHtml(leader.tag || '观察')}</span><br>进攻：${leader?.levels?.attack || '-'} ｜ 防守：${leader?.levels?.defend || '-'} ｜ 失效：${leader?.levels?.invalid || '-' }${leader.environmentRegime ? `<br>环境：${escapeHtml(leader.environmentRegime)}${Number.isFinite(Number(leader.contextScoreDelta)) ? ` ｜ 修正 ${leader.contextScoreDelta > 0 ? '+' : ''}${cn(leader.contextScoreDelta)}` : ''}` : ''}`
        : `<b>📌 历史作战卡</b><br>历史回放 ${escapeHtml(asOf)} 下没有保留候选快照。`;
      return;
    }
    const j = await API.candidates(AppState.mode(), filter);
    if (!j.ok) {
      Toast.show(`候选加载失败：${j.error}`, true);
      return;
    }
    const list = j.list || [];
    liveCandidates = list;
    const el = document.getElementById('candidateCard');
    if (el) el.innerHTML = `${T.sectionHead(`${marketModeLabel(AppState.mode())}候选榜`)}${list.map((i, idx) => T.pickItem({
      rank: idx + 1, code: i.code, name: i.name, tag: i.tag, score: i.score, chgPct: i.chgPct,
      levels: i.levels || {},
      details: [
        i.market ? marketModeLabel(i.market) : marketModeLabel(AppState.mode()),
        Number.isFinite(Number(i.contextScoreDelta)) ? `环境修正 ${Number(i.contextScoreDelta || 0) > 0 ? '+' : ''}${cn(i.contextScoreDelta || 0)}` : '',
        i.environmentRegime || '',
        i.positionHint ? `建议仓位 ${i.positionHint}` : ''
      ].filter(Boolean).join(' ｜ '),
      note: i.environmentNote || '',
      addIndex: idx
    })).join('') || T.empty('暂无候选')}`;
    if (el && j.marketContext?.regime) {
      el.innerHTML = `<div class="t-card--mini mb-2"><b>环境风向</b><div class="t-label mt-1">${escapeHtml(j.marketContext.regime)} ｜ 修正 ${escapeHtml(`${Number(j.marketContext.combinedDelta || 0) > 0 ? '+' : ''}${cn(j.marketContext.combinedDelta || 0)}`)}</div><div class="t-copy mt-1">${escapeHtml(j.marketContext.summary || '暂无环境摘要')}</div></div>${el.innerHTML}`;
    }

    const t = list.find(x => x.tag === '可买') || list[0];
    const bc = document.getElementById('battleCard');
    if (bc && t) {
      const pos = t.positionHint || (t.tag === '可买' ? '15%~25%' : (t.tag === '观察' ? '5%~10%' : '0%'));
      bc.innerHTML = `<b>📌 明日作战卡</b><br>主看：${escapeHtml(t.code)} ${escapeHtml(t.name)} <span class="${tagClass(t.tag)}">${escapeHtml(t.tag)}</span><br>进攻：${t.levels?.attack || '-'} ｜ 防守：${t.levels?.defend || '-'} ｜ 建议仓位：<b>${pos}</b>${t.environmentRegime ? `<br>环境：${escapeHtml(t.environmentRegime)}${Number.isFinite(Number(t.contextScoreDelta)) ? ` ｜ 修正 ${t.contextScoreDelta > 0 ? '+' : ''}${cn(t.contextScoreDelta)}` : ''}` : ''}${t.environmentNote ? `<br>${escapeHtml(t.environmentNote)}` : ''}`;
    }
  }

  async function loadPlanPool() {
    const asOf = currentReplayAsOf();
    if (asOf) {
      const snapshot = AppState.get('simReplaySummaryPayload') || {};
      const planPreview = Array.isArray(snapshot?.digest?.planPreview) ? snapshot.digest.planPreview : [];
      const el = document.getElementById('planPoolCard');
      if (el) el.innerHTML = `${T.sectionHead(`${marketModeLabel(AppState.mode())}模拟计划池`, `历史快照 ${asOf}`)}${planPreview.length
        ? planPreview.map(item => `<div class="t-card--mini mb-1">
            <b>${escapeHtml(item.code || '-')} ${escapeHtml(item.name || '')}</b>
            <span class="${tagClass(item.tag)}" style="margin-left:8px">${escapeHtml(item.tag || '观察')}</span>
            <div class="t-label mt-1">${escapeHtml(item.market ? marketModeLabel(item.market) : marketModeLabel(AppState.mode()))} ｜ 进攻 ${fmt(item.attack)} ｜ 防守 ${fmt(item.defend)} ｜ 失效 ${fmt(item.invalid)}</div>
            <div class="t-copy mt-1">${escapeHtml(item.note || '历史计划预览')}</div>
          </div>`).join('')
        : T.empty(`历史回放 ${asOf} 还没有计划预览快照`)}`;
      return;
    }
    const j = await API.simPlan(AppState.mode());
    if (!j.ok) {
      Toast.show(`计划池加载失败：${j.error}`, true);
      return;
    }
    const el = document.getElementById('planPoolCard');
    if (!el) return;
    el.innerHTML = `${T.sectionHead(`${marketModeLabel(AppState.mode())}模拟计划池`)}${(j.list || []).map(i => `<div class="t-card--mini mb-1"><b>${escapeHtml(i.code)} ${escapeHtml(i.name)}</b> <span class="t-label">${escapeHtml(i.tag)}</span><div class="t-label">进攻 ${fmt(i.attack)} ｜ 防守 ${fmt(i.defend)} ｜ 失效 ${fmt(i.invalid)}</div><button class="btn-ghost" style="padding:2px 6px;margin-top:4px" data-sim-remove-code="${escapeHtml(i.code)}">移除</button></div>`).join('') || T.empty('暂无模拟计划')}`;
  }

  async function addToPlan(code, name, tag, attack, defend, invalid) {
    if (ensureLiveMode('加入计划池')) return;
    const j = await API.addPlan(AppState.mode(), { code, name, tag, attack, defend, invalid });
    Toast.show(j.ok ? '已加入计划池' : `加入失败：${j.error}`, !j.ok);
    if (j.ok) loadPlanPool();
  }

  async function removePlan(code) {
    if (ensureLiveMode('移除计划')) return;
    const j = await API.removePlan(AppState.mode(), code);
    Toast.show(j.ok ? '已移除计划' : `移除失败：${j.error}`, !j.ok);
    if (j.ok) loadPlanPool();
  }

  async function clearReplay() {
    syncReplayInput('');
    AppState.set('simReplaySummaryPayload', null);
    const statusEl = document.getElementById('simStatus');
    if (statusEl) statusEl.textContent = '实时模式';
    await loadSummary();
    await loadCandidates();
    await loadPlanPool();
  }

  return {
    loadCockpit,selectDecisionPlan,createDecisionPlan,runDecisionRisk,previewDecision,confirmDecision,releaseDecision,
    loadSummary,buy,sell,confirmPreview,cancelPreview,saveGoals,saveAuto,autoNow,closeReview,addLog,
    loadCandidates,loadPlanPool,addToPlan,removePlan,clearReplay
  };
})();
