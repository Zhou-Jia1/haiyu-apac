/* ═══════════════════════════════════════════════════════════════
   OpenClaw Terminal · Market Hub Module v2.0
   Mode-switching rendering engine for the "市场总览" tab
   ═══════════════════════════════════════════════════════════════ */

const MarketHub = (() => {
  let overviewRequestSeq = 0;
  let sectorCache = [];

  function normalizeReplayDate(value = '') {
    const text = String(value || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  }

  function replayInputEl() {
    return document.getElementById('marketHubAsOf');
  }

  function currentReplayAsOf() {
    const fromInput = normalizeReplayDate(replayInputEl()?.value || '');
    if (fromInput) {
      AppState.set('marketHubAsOf', fromInput);
      return fromInput;
    }
    return normalizeReplayDate(AppState.get('marketHubAsOf') || '');
  }

  function syncReplayInput(value = '') {
    const normalized = normalizeReplayDate(value);
    const el = replayInputEl();
    if (el && !el.matches(':focus')) el.value = normalized;
    AppState.set('marketHubAsOf', normalized);
    return normalized;
  }

  function overviewCacheKey(mode, asOf = '') {
    return `${String(mode || AppState.mode()).trim().toLowerCase()}::${normalizeReplayDate(asOf) || 'live'}`;
  }

  function replayStatusText(asOf = '') {
    return normalizeReplayDate(asOf) ? `历史回放 ${normalizeReplayDate(asOf)}` : '实时';
  }

  function ensureLiveMode(actionLabel = '该操作') {
    const asOf = currentReplayAsOf();
    if (!asOf) return '';
    const st = document.getElementById('marketHubStatus');
    const msg = `历史回放 ${asOf} 下不支持${actionLabel}`;
    if (st) st.textContent = msg;
    Toast.show(msg, true);
    return asOf;
  }

  function normalizeLeaderSymbol(raw = '') {
    const v = String(raw || '').trim().toUpperCase();
    if (!v) return '';
    const cn = v.match(/^(\d{6})\.(SS|SZ)$/);
    if (cn) return cn[1];
    if (/^\d{1,4}\.HK$/.test(v)) {
      const digits = (v.split('.')[0] || '').padStart(4, '0');
      return `${digits}.HK`;
    }
    if (/^\d{4}\.T$/.test(v)) return v;
    if (/^\d{6}\.(KS|KQ)$/.test(v)) return v;
    return v;
  }

  function inferModeFromSymbol(symbol = '') {
    const v = String(symbol || '').trim().toUpperCase();
    if (/^\d{6}$/.test(v)) return 'cn';
    if (/^(?:\d{4}\.HK|\^HSI)$/.test(v)) return 'hk';
    if (/^(?:\d{4}\.T|\^N225)$/.test(v)) return 'jp';
    if (/^(?:\d{6}\.(KS|KQ)|\^KS11|\^KQ11)$/.test(v)) return 'kr';
    return AppState.mode();
  }

  function signedNumberText(value, digits = 2, suffix = '') {
    const n = Number(value);
    if (!Number.isFinite(n)) return '-';
    return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}${suffix}`;
  }

  function formatAmountHuman(value, digits = 2) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '-';
    const abs = Math.abs(n);
    if (abs >= 1e8) return `${signedNumberText(n / 1e8, digits, '亿')}`;
    if (abs >= 1e4) return `${signedNumberText(n / 1e4, digits, '万')}`;
    return `${signedNumberText(n, 0)}`;
  }

  function buildSparkline(points = [], limit = 24) {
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

  function renderAssetMiniCards(items = []) {
    return items.map(item => {
      const cls = Number(item?.change_pct || 0) >= 0 ? 'up' : 'down';
      return `<div class="t-card--mini">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
          <b>${escapeHtml(item?.label || item?.name || item?.id || '-')}</b>
          <span class="${cls}">${signedNumberText(item?.change_pct, 2, '%')}</span>
        </div>
        <div class="t-label mt-1">价格 ${item?.price == null ? '-' : cn(item.price)} ｜ ${escapeHtml(buildSparkline(item?.points || []))}</div>
      </div>`;
    }).join('');
  }

  function renderLoadingState(mode, reason = '模式数据切换中...') {
    const label = marketModeLabel(mode || AppState.mode());
    const hero = document.getElementById('marketHubHero');
    if (hero) {
      hero.innerHTML = `
        <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:flex-start">
          <div>
            <div class="t-label">当前模式</div>
            <div class="t-display" style="font-size:22px;margin-top:4px">${escapeHtml(label)}</div>
            <div class="t-label mt-1">切换中 ｜ 等待新快照</div>
          </div>
          <div style="max-width:760px">
            <div class="t-display" style="font-size:16px">${escapeHtml(reason)}</div>
            <div class="t-copy mt-1">旧模式数据已冻结，不再回写。</div>
          </div>
        </div>`;
    }
    const cards = document.getElementById('marketHubHeroCards');
    if (cards) cards.innerHTML = '';
    if (typeof Charts !== 'undefined' && Charts.renderTrends) {
      Charts.renderTrends([]);
    }
    const ids = [
      'marketHubSectorBox',
      'marketHubMacroBox',
      'marketHubCapitalFlowBox',
      'marketHubNewsDigestBox',
      'marketHubWorkspaceBox',
      'marketHubQuantBox',
      'marketHubPaperBox',
      'marketHubAlertCenterBox',
      'marketHubAttributionBox',
      'marketHubDeliveryBox',
      'marketHubConnectorBox',
      'marketHubReportBox',
      'marketHubStreamBox'
    ];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) el.innerHTML = `<div class="t-label">${escapeHtml(label)} ${escapeHtml(reason)}</div>`;
    }
  }

  function renderHero(p) {
    const el = document.getElementById('marketHubHero');
    if (!el) return;
    const q = p?.quant || {}, r = p?.report || {};
    const replay = p?.replayContext || null;
    el.innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:flex-start">
        <div>
          <div class="t-label">当前模式</div>
          <div class="t-display" style="font-size:22px;margin-top:4px">${escapeHtml(marketModeLabel(p?.mode || AppState.mode()))}</div>
          <div class="t-label mt-1">${escapeHtml(p?.label || '')} ｜ ${escapeHtml(p?.snapshot?.market_status || '观察中')} ｜ ${escapeHtml(p?.snapshot?.source || '-')}</div>
          <div class="t-label mt-1">${escapeHtml(replay?.enabled ? `历史回放 ${replay.asOfDate || '-'} ｜ 快照 ${replay.marketHubDate || '-'}` : '实时模式')}</div>
        </div>
        <div style="max-width:760px">
          <div class="t-display" style="font-size:16px">${escapeHtml(r.title || '市场总览生成中')}</div>
          <div class="t-copy mt-1">${escapeHtml(r.summary || q.suggestion || '等待模式快照')}</div>
          <div class="t-label mt-1">AI 量化 ${q.score == null ? '-' : q.score + '/100'} ｜ ${escapeHtml(q.stance || '-')} ｜ 更新 ${escapeHtml(p?.updatedAt || '-')}</div>
        </div>
      </div>`;
  }

  function renderHeroCards(p) {
    const el = document.getElementById('marketHubHeroCards');
    if (!el) return;
    const cards = p?.snapshot?.cards || [];
    el.innerHTML = cards.slice(0, 6).map(i => T.heroCard({
      market: i.market || 'APAC', name: i.name || '-',
      changePct: i.change_pct, price: i.price,
      extra: i.top_line || i.stance || ''
    })).join('') || T.empty('暂无模式卡片');
  }

  function renderSectors(p) {
    const el = document.getElementById('marketHubSectorBox');
    if (!el) return;
    const sectors = p?.sectors || [], leaders = p?.snapshot?.leaders || [];
    sectorCache = sectors;
    el.innerHTML = `
      ${T.sectionHead('📦 板块热区', `当前模式强弱分布 ｜ ${cn(sectors.length)} 条 ｜ 点击卡片可联动龙头`)}
      <div class="g-4">${sectors.map((i, idx) => {
        const pctRaw = Number(i.change_pct);
        const hasPct = Number.isFinite(pctRaw);
        const cls = !hasPct ? 't-heat--flat' : (pctRaw >= 0.6 ? 't-heat--pos' : pctRaw <= -0.6 ? 't-heat--neg' : 't-heat--flat');
        const pctLabel = hasPct ? `${pctRaw.toFixed(2)}%` : '-';
        const pctClass = !hasPct ? 't-label' : (pctRaw >= 0 ? 'up' : 'down');
        const label = i.region ? `${i.region} · ${i.name}` : i.name;
        return `<div class="t-heat ${cls} t-card--interactive" style="cursor:pointer" onclick="MarketHub.pickSector(${idx})"><div style="display:flex;justify-content:space-between;gap:8px"><b>${escapeHtml(label || '-')}</b><span class="${pctClass}">${pctLabel}</span></div><div class="t-label mt-1">龙头：${escapeHtml(i.leader || '暂无')}</div></div>`;
      }).join('') || T.empty('暂无板块')}</div>
      ${leaders.length ? `<div class="t-heading mt-3" style="font-size:12px">龙头跟踪</div><div class="g-3 mt-1">${leaders.slice(0, 6).map(i =>
        `<div class="t-card--mini"><b>${escapeHtml(i.name || i.code || '-')}</b><div class="t-label">${escapeHtml(i.code || '-')} ｜ ${i.change_pct == null ? '-' : `${Number(i.change_pct).toFixed(2)}%`}</div></div>`
      ).join('')}</div>` : ''}`;
  }

  async function pickSector(index) {
    const item = sectorCache?.[Number(index)] || null;
    if (!item) {
      Toast.show('板块数据不存在', true);
      return;
    }
    // Try to find a valid symbol from members
    let symbol = '';
    const members = item.members || [];
    for (const m of members) {
      const s = normalizeLeaderSymbol(m?.symbol || m?.realtime_symbol || '');
      if (s) { symbol = s; break; }
    }
    // Fallback: try leaderCode field from server
    if (!symbol && item.leaderCode) {
      symbol = normalizeLeaderSymbol(item.leaderCode);
    }
    // Fallback: try to extract code from leader text (e.g. "华银电力 600744 +2.3%")
    if (!symbol && item.leader) {
      const codeMatch = String(item.leader).match(/(\d{6})/);
      if (codeMatch) symbol = normalizeLeaderSymbol(codeMatch[1]);
    }
    if (!symbol) {
      Toast.show(`板块「${item.name || '-'}」暂无可联动龙头代码`, true);
      return;
    }
    Toast.show(`正在联动 ${item.name || ''} 龙头 ${symbol}...`);
    const targetMode = inferModeFromSymbol(symbol);
    if (targetMode && targetMode !== AppState.mode() && typeof switchMarketMode === 'function') {
      switchMarketMode(targetMode);
    }
    const codeInput = document.getElementById('code');
    if (codeInput) codeInput.value = symbol;
    if (typeof loadData === 'function') await loadData();
    const addRet = await API.addWatch(AppState.mode(), symbol, 'observe');
    if (!addRet?.ok) {
      Toast.show(`已联动 ${symbol}，加入自选失败：${addRet?.error || '未知错误'}`, true);
      return;
    }
    if (typeof Watchlist !== 'undefined' && Watchlist.load) Watchlist.load();
    Toast.show(`已联动 ${symbol} 并加入观察自选`);
  }

  function renderMacro(p) {
    const el = document.getElementById('marketHubMacroBox');
    if (!el) return;
    const macro = p?.macro || {};
    const assets = Array.isArray(macro.assets) ? macro.assets.filter(item => item && !item.error) : [];
    const inflation = Array.isArray(macro.inflation) ? macro.inflation : [];
    const riskAssets = assets.filter(item => ['risk', 'rate'].includes(item.category));
    const commodityAssets = assets.filter(item => ['metal', 'energy'].includes(item.category));
    const inflationLines = inflation.map(item => {
      const value = Number(item?.value);
      const text = Number.isFinite(value) ? `${signedNumberText(value, 2)}${escapeHtml(item?.unit || '')}` : '-';
      return `${escapeHtml(item?.label || '-')} ｜ ${text}${item?.date ? ` ｜ ${escapeHtml(item.date)}` : ''}`;
    }).join('<br>');
    const dxy = assets.find(item => item.id === 'dxy') || null;
    const vix = assets.find(item => item.id === 'vix') || null;
    const us10y = assets.find(item => item.id === 'us10y') || null;
    const cpi = inflation.find(item => item.id === 'cpi') || null;
    el.innerHTML = `
      ${T.sectionHead('🌐 宏观资产 / 通胀面板', macro?.updatedAt ? new Date(macro.updatedAt).toLocaleTimeString() : '待更新')}
      ${T.metricGrid([
        { label: '美元指数', value: dxy?.price == null ? '-' : cn(dxy.price), cls: Number(dxy?.change_pct || 0) >= 0 ? 'up' : 'down' },
        { label: 'VIX', value: vix?.price == null ? '-' : cn(vix.price), cls: Number(vix?.change_pct || 0) >= 0 ? 'down' : 'up' },
        { label: '美债10Y', value: us10y?.price == null ? '-' : `${fmt(us10y.price, 2)}%`, cls: Number(us10y?.change_pct || 0) >= 0 ? 'down' : 'up' },
        { label: '美国CPI同比', value: cpi?.value == null ? '-' : `${fmt(cpi.value, 2)}%`, cls: Number(cpi?.value || 0) >= 3 ? 'down' : 'up' }
      ])}
      <div class="g-2 mt-2">
        <div class="t-card--mini">
          <b>美元 / 波动 / 利率</b>
          <div class="g-stack mt-1">${renderAssetMiniCards(riskAssets) || T.empty('暂无风险资产走势')}</div>
        </div>
        <div class="t-card--mini">
          <b>贵金属 / 能源走势</b>
          <div class="g-stack mt-1">${renderAssetMiniCards(commodityAssets) || T.empty('暂无大宗走势')}</div>
        </div>
      </div>
      ${T.boardItem('通胀指标', inflationLines || '暂无通胀指标')}
      ${T.boardItem('宏观结论', escapeHtml(macro.summary || '暂无宏观结论'))}
    `;
  }

  function renderCapitalFlow(p) {
    const el = document.getElementById('marketHubCapitalFlowBox');
    if (!el) return;
    const flow = p?.capitalFlow || {};
    const institution = flow?.institution || {};
    const hotMoney = flow?.hotMoney || {};
    const sectors = Array.isArray(flow?.sectorFlow?.leaders) ? flow.sectorFlow.leaders : [];
    const mainLeaders = Array.isArray(flow?.sectorFlow?.mainLeaderStocks) ? flow.sectorFlow.mainLeaderStocks : [];
    const futures = flow?.futures || {};
    const contracts = Array.isArray(futures?.contracts) ? futures.contracts : [];
    const institutionSummary = institution?.ok
      ? `买 ${formatAmountHuman(institution.buyTotal)} ｜ 卖 ${formatAmountHuman(institution.sellTotal)} ｜ 净 ${formatAmountHuman(institution.netTotal)}<br>${(institution.topStocks || []).slice(0, 5).map(item => `${escapeHtml(item.code || '-')} ${escapeHtml(item.name || '')} ｜ 净 ${formatAmountHuman(item.netAmount)} ｜ ${escapeHtml(item.reason || '龙虎榜')}`).join('<br>') || '暂无个股明细'}`
      : '暂无机构龙虎榜统计';
    const hotMoneySummary = hotMoney?.ok
      ? `买 ${formatAmountHuman(hotMoney.buyTotal)} ｜ 卖 ${formatAmountHuman(hotMoney.sellTotal)} ｜ 净 ${formatAmountHuman(hotMoney.netTotal)}<br>${(hotMoney.groups || []).slice(0, 6).map(item => `${escapeHtml(item.label || '-')} ｜ 买 ${formatAmountHuman(item.buyAmount)} ｜ 卖 ${formatAmountHuman(item.sellAmount)} ｜ 净 ${formatAmountHuman(item.netAmount)}`).join('<br>') || '暂无活跃游资'}`
      : '暂无游资席位统计';
    const sectorSummary = sectors.length
      ? sectors.slice(0, 8).map(item => `${escapeHtml(item.name || '-')} ｜ 主力 ${formatAmountHuman(item.mainNetInflow)} ｜ ${signedNumberText(item.changePct, 2, '%')} ｜ 龙头 ${escapeHtml(item.leader || '-')}`).join('<br>')
      : '暂无行业主力流入';
    const futuresSummary = contracts.length
      ? contracts.map(item => `${escapeHtml(item.var || '-')} ${escapeHtml(item.contract || '')} ｜ 多 ${cn(item.longChange || 0)} ｜ 空 ${cn(item.shortChange || 0)} ｜ 净偏 ${cn(item.netBias || 0)}`).join('<br>')
      : '暂无股指期货持仓变化';
    const futuresStatus = flow?.tradeDate || futures?.tradeDate || '待更新';
    el.innerHTML = `
      ${T.sectionHead('🏦 A股资金 / 股指期货', futuresStatus)}
      ${T.metricGrid([
        { label: '机构买卖差', value: formatAmountHuman(institution.netTotal), cls: Number(institution.netTotal || 0) >= 0 ? 'up' : 'down' },
        { label: '游资买卖差', value: formatAmountHuman(hotMoney.netTotal), cls: Number(hotMoney.netTotal || 0) >= 0 ? 'up' : 'down' },
        { label: '板块主力净流入', value: formatAmountHuman(flow?.sectorFlow?.topSectorNetSum), cls: Number(flow?.sectorFlow?.topSectorNetSum || 0) >= 0 ? 'up' : 'down' },
        { label: '期指净偏', value: futures?.netBias == null ? '-' : cn(futures.netBias), cls: Number(futures?.netBias || 0) >= 0 ? 'up' : 'down' }
      ])}
      <div class="g-2 mt-2">
        ${T.boardItem('机构席位统计', institutionSummary)}
        ${T.boardItem('活跃游资统计', hotMoneySummary)}
      </div>
      <div class="g-2 mt-2">
        ${T.boardItem('主力流入热区', sectorSummary)}
        ${T.boardItem('股指期货多空增减', futuresSummary)}
      </div>
      ${mainLeaders.length ? T.boardItem('主力净占比靠前个股', mainLeaders.slice(0, 6).map(item => `${escapeHtml(item.code || '-')} ${escapeHtml(item.name || '')} ｜ 主力净占比 ${signedNumberText(item.mainNetPct, 2, '%')} ｜ ${escapeHtml(item.board || '-')}`).join('<br>')) : ''}
      ${T.boardItem('资金结论', escapeHtml(flow.summary || '暂无资金结论'))}
    `;
  }

  function renderQuant(p) {
    const el = document.getElementById('marketHubQuantBox');
    if (!el) return;
    const q = p?.quant || {};
    el.innerHTML = `
      ${T.sectionHead('🧠 AI 自动量化', q.stance || '-')}
      ${T.metricGrid([
        { label: '量化分数', value: q.score == null ? '-' : `${q.score}/100` },
        { label: '当前立场', value: escapeHtml(q.stance || '-') },
        { label: '板块宽度', value: q.breadth ? `${q.breadth.up}:${q.breadth.down}` : '-' },
        { label: '新闻情绪', value: q.sentiment == null ? '-' : String(q.sentiment) }
      ])}
      <div class="t-copy mt-2">${escapeHtml(q.suggestion || '等待量化结论')}</div>
      <div class="mt-2">${(q.triggers || []).map(i => `<div class="t-report-point" style="padding:8px 10px;margin-top:6px">${escapeHtml(i)}</div>`).join('') || T.empty('暂无触发条件')}</div>`;
  }

  function renderNews(p) {
    const el = document.getElementById('marketHubNewsDigestBox');
    if (!el) return;
    const groups = p?.news || [];
    const meta = p?.newsMeta || {};
    const status = meta.error
      ? `新闻源错误：${meta.error}`
      : meta.warning
        ? meta.warning
        : `${cn(groups.length)} 组`;
    el.innerHTML = `${T.sectionHead('📰 财经新闻 / 利好利空摘要', status)}<div class="mt-1">${groups.map(g => T.newsBlock(g)).join('') || T.empty('暂无新闻')}</div>`;
  }

  function renderWorkspace(p) {
    const el = document.getElementById('marketHubWorkspaceBox');
    if (!el) return;
    const ws = p?.workspace || {}, prof = ws.profile || {};
    el.innerHTML = `
      ${T.sectionHead('🗂 模式系统说明')}
      <div class="t-label">切换模式后，系统关注的数据、模拟规则和量化因子一起切换。</div>
      <div class="g-2 mt-2">
        ${T.boardItem('必看数据', (prof.keyData || []).map(i => `• ${escapeHtml(i)}`).join('<br>') || '暂无')}
        ${T.boardItem('量化因子', (prof.quant || []).map(i => `• ${escapeHtml(i)}`).join('<br>') || '暂无')}
      </div>
      ${T.boardItem('模式模拟规则', `基准资金 ${cn(prof.simulation?.baseCapital || 0)} ｜ lot ${cn(ws.paper?.lotSize || prof.simulation?.lotSize || 0)}<br>${escapeHtml(prof.simulation?.fee || '-')}<br>${escapeHtml(prof.simulation?.notes || '')}`)}`;
  }

  function renderPaperSummary(el, summary, mode) {
    const positions = Array.isArray(summary?.positions) ? summary.positions : [];
    const orders = Array.isArray(summary?.orders) ? summary.orders : [];
    const valuation = summary?.liveValuation || summary?.valuation || null;
    el.innerHTML = `
      ${T.sectionHead('模式模拟交易', 'Paper v3')}
      <div class="t-copy mt-1">快捷入口只预填订单；成交前会冻结行情、汇率、滑点、费用和账户版本，并在模拟交易页显式确认。</div>
      <div class="form-grid mt-2">
        <label class="form-field form-field--wide">证券代码<input id="marketHubPaperSymbol" placeholder="${mode === 'cn' ? '例如 600000' : '例如 0700.HK / 7203.T / 005930.KS'}"/></label>
        <label class="form-field">买入预算<input id="marketHubPaperBudget" type="number" min="0" value="10000"/></label>
        <label class="form-field">卖出股数<input id="marketHubPaperShares" type="number" min="0" step="1" value="100"/></label>
      </div>
      <div class="trade-actions">
        <button onclick="MarketHub.paperOrder('BUY')">去预览买入</button>
        <button class="btn-ghost" onclick="MarketHub.paperOrder('SELL')">去预览卖出</button>
      </div>
      ${T.metricGrid([
        { label: '现金', value: cn(summary?.cash ?? summary?.initialCash ?? 100000) },
        { label: '盯市持仓', value: valuation ? cn(valuation.marketValue) : '-' },
        { label: '总资产', value: valuation ? cn(valuation.equity) : '-' },
        { label: '估值覆盖', value: valuation ? `${fmt(valuation.coveragePct)}% · ${escapeHtml(valuation.status || '')}` : '未估值' },
        { label: '账户版本', value: cn(summary?.version || 0) },
        { label: '最近成交', value: cn(orders.length) }
      ])}
      ${T.boardItem('当前持仓', positions.map(item => `${escapeHtml(item.symbol)} ｜ ${cn(item.shares)} 股 ｜ 均价 ${fmt(item.avgCost)} ${escapeHtml(item.tradeCurrency || '')}`).join('<br>') || '暂无 Paper v3 持仓')}
      ${T.boardItem('最近成交', orders.slice(0, 5).map(item => `${escapeHtml(item.side)} ${escapeHtml(item.symbol)} ${cn(item.shares)} @ ${fmt(item.executionPrice || item.price)} ｜ 费用 ${cn(item.fees || 0)}`).join('<br>') || '暂无 Paper v3 成交')}`;
  }

  function renderPaper(p) {
    const el = document.getElementById('marketHubPaperBox');
    if (!el) return;
    const mode = AppState.mode();
    el.innerHTML = `${T.sectionHead('模式模拟交易', 'Paper v3')}<div class="t-copy mt-1">正在读取统一账本与盯市估值...</div>`;
    void API.paperValuation(mode).then(async (valuationResult) => {
      const result = await API.paperAccount(mode);
      if (AppState.mode() !== mode || !document.body.contains(el)) return;
      const summary = result.ok ? result.data?.summary : null;
      if (summary && valuationResult.ok) summary.liveValuation = valuationResult.data?.valuation;
      renderPaperSummary(el, summary, mode);
    });
  }

  function renderConnector(p) {
    const el = document.getElementById('marketHubConnectorBox');
    if (!el) return;
    const c = p?.workspace?.connectors || {}, tdx = c.tdx || {};
    const dispatches = Array.isArray(tdx.recentDispatches) ? tdx.recentDispatches : [];
    el.innerHTML = `
      ${T.sectionHead('🔌 盯盘软件桥接', `观察池 ${cn(c.universeCount || 0)} ｜ 最近派发 ${cn(dispatches.length)}`)}
      <div class="t-label">当前优先做最稳的文件桥接。通达信 blocknew / TXT 导出。</div>
      ${T.boardItem('TongDaXin', `模式：${tdx.direct_sync ? '直接 blk 同步' : 'TXT 导出'}<br>目标目录：${escapeHtml(tdx.target_dir || '-')}<br>${escapeHtml(tdx.note || '')}`)}
      ${T.boardItem('最近桥接', dispatches.slice(0, 4).map(item => `${escapeHtml(item.time ? new Date(item.time).toLocaleString() : '-')} ｜ ${escapeHtml(item.action || '-')} ｜ ${escapeHtml(item.filePath || item.code || '-')}`).join('<br>') || '暂无桥接记录')}
      <div class="g-inline mt-2"><button onclick="MarketHub.syncTdx()">同步当前模式到通达信</button></div>`;
  }

  function renderAlert(p) {
    const el = document.getElementById('marketHubAlertCenterBox');
    if (!el) return;
    const alerts = p?.workspace?.alertCenter || {};
    const items = Array.isArray(alerts.items) ? alerts.items : [];
    const activeItems = items.filter(item => String(item.status || 'open') !== 'resolved');
    const rules = Array.isArray(alerts.rules) ? alerts.rules : [];
    el.innerHTML = `
      ${T.sectionHead('🚨 模式告警中心', `待处理 ${cn(alerts.activeCount || 0)} ｜ 高优先 ${cn(alerts.criticalCount || 0)}`)}
      ${T.metricGrid([
        { label: '待处理', value: cn(alerts.activeCount || 0), cls: Number(alerts.activeCount || 0) > 0 ? 'down' : 'up' },
        { label: '已确认', value: cn(alerts.acknowledgedCount || 0) },
        { label: '监控规则', value: cn(rules.length) },
        { label: '最近扫描', value: escapeHtml(alerts.lastRunAt ? new Date(alerts.lastRunAt).toLocaleTimeString() : '-') }
      ])}
      ${T.boardItem('告警结论', escapeHtml(alerts.summary || '默认阈值跟踪'))}
      ${T.boardItem('当前触发', activeItems.slice(0, 4).map(item => {
        const level = item.severity === 'critical' ? '高危' : item.severity === 'high' ? '高' : '观察';
        return `[${level}] ${escapeHtml(item.title || '-')}${item.detail ? ` ｜ ${escapeHtml(item.detail)}` : ''}`;
      }).join('<br>') || '当前没有未处理告警')}
      ${T.boardItem('监控规则', rules.slice(0, 4).map(item => `${escapeHtml(item.title || '-')} ｜ ${escapeHtml(item.status || '监控')} ｜ ${escapeHtml(item.detail || '-')}`).join('<br>') || '暂无规则')}`;
  }

  function renderAttribution(p) {
    const el = document.getElementById('marketHubAttributionBox');
    if (!el) return;
    const attr = p?.workspace?.executionAttribution || {};
    const pipeline = Array.isArray(attr.pipeline) ? attr.pipeline : [];
    const recent = Array.isArray(attr.recent) ? attr.recent : [];
    const metrics = attr.metrics || {};
    el.innerHTML = `
      ${T.sectionHead('📊 执行归因', `纪律分 ${cn(metrics.disciplineScore || 0)}`)}
      ${T.metricGrid([
        { label: '计划→纸面', value: `${fmt(metrics.planToPaperPct || 0)}%` },
        { label: '计划→复盘', value: `${fmt(metrics.planToReviewPct || 0)}%` },
        { label: '浮动盈亏', value: cn(metrics.floatingPnl || 0), cls: Number(metrics.floatingPnl || 0) >= 0 ? 'up' : 'down' },
        { label: '已实现盈亏', value: cn(metrics.realizedPnl || 0), cls: Number(metrics.realizedPnl || 0) >= 0 ? 'up' : 'down' }
      ])}
      ${T.boardItem('归因摘要', escapeHtml(attr.summary || '等待执行数据积累'))}
      ${T.boardItem('执行漏斗', pipeline.map(item => `${escapeHtml(item.label || '-')} ${cn(item.value || 0)} ｜ ${escapeHtml(item.note || '-')}`).join('<br>') || '暂无漏斗数据')}
      ${T.boardItem('最近流水', recent.slice(0, 5).map(item => {
        const parts = [
          item.time ? new Date(item.time).toLocaleString() : '-',
          item.type || '-',
          item.code || '',
          item.action || '',
          item.note || ''
        ].filter(Boolean);
        return escapeHtml(parts.join(' ｜ '));
      }).join('<br>') || '暂无流水')}`;
  }

  function renderDelivery(p) {
    const el = document.getElementById('marketHubDeliveryBox');
    if (!el) return;
    const delivery = p?.workspace?.deliveryCenter || {};
    const recent = Array.isArray(delivery.recent) ? delivery.recent : [];
    const packages = Array.isArray(delivery.packages) ? delivery.packages : [];
    el.innerHTML = `
      ${T.sectionHead('📦 交付中心', `${escapeHtml(delivery.lastDispatchAt ? new Date(delivery.lastDispatchAt).toLocaleString() : '未派发')}`)}
      ${T.metricGrid([
        { label: '客户简报', value: cn(delivery.briefCount || 0) },
        { label: '执行报告', value: cn(delivery.reportCount || 0) },
        { label: 'Nightly', value: cn(delivery.packageCount || 0) },
        { label: '归档包', value: cn(packages.length) }
      ])}
      ${T.boardItem('交付摘要', escapeHtml(delivery.summary || '暂无交付记录'))}
      ${T.boardItem('最近 Package', packages.slice(0, 4).map(item => {
        const title = item.reportTitle || item.id || '-';
        const meta = [item.snapshotStatus || '', item.generatedAt ? new Date(item.generatedAt).toLocaleString() : ''].filter(Boolean).join(' ｜ ');
        return `${escapeHtml(title)}${meta ? ` ｜ ${escapeHtml(meta)}` : ''}`;
      }).join('<br>') || '暂无归档 package')}
      ${T.boardItem('最近派发', recent.slice(0, 5).map(item => `${escapeHtml(item.time ? new Date(item.time).toLocaleString() : '-')} ｜ ${escapeHtml(item.action || '-')} ｜ ${escapeHtml(item.filePath || item.name || '-')}`).join('<br>') || '暂无派发记录')}
      <div class="g-inline mt-2">
        <button onclick="MarketHub.exportExecutionReport()">导出执行报告</button>
        <button class="btn-ghost" onclick="MarketHub.exportClientBrief()">导出客户简报</button>
        <button class="btn-ghost" onclick="MarketHub.archiveClientBrief()">归档简报</button>
        <button class="btn-ghost" onclick="MarketHub.archiveNightlyPackage()">归档 Nightly</button>
      </div>`;
  }

  function renderReport(p) {
    const el = document.getElementById('marketHubReportBox');
    if (!el) return;
    const r = p?.report || {};
    el.innerHTML = `
      ${T.sectionHead('📝 今晚日报草稿')}
      <div class="t-display mt-1" style="font-size:15px">${escapeHtml(r.title || '等待生成')}</div>
      ${(r.points || []).map(pt => T.reportPoint(pt)).join('') || T.empty('暂无日报')}`;
  }

  function renderStreamBox(meta = {}) {
    const el = document.getElementById('marketHubStreamBox');
    if (!el) return;
    if (meta?.replayContext?.enabled) {
      el.innerHTML = `
      ${T.sectionHead('📡 模式实时流', `历史回放 ${escapeHtml(meta.replayContext.asOfDate || '-')}`)}
      <div class="t-label">当前页面固定在历史快照，不订阅实时推送。</div>
      <div class="t-copy mt-1">${escapeHtml(meta.replayContext.summary || '已启用历史回放。')}</div>
      <div class="t-label mt-1">市场快照 ${escapeHtml(meta.replayContext.marketHubDate || '-')} ｜ 新闻 ${escapeHtml(meta.replayContext.headlinesDate || '-')}</div>`;
      return;
    }
    const sm = AppState.get('marketHubStreamMeta');
    el.innerHTML = `
      ${T.sectionHead('📡 模式实时流')}
      连接：${T.chip(sm.connected ? 'ok' : 'down')} ｜ 模式 ${escapeHtml(marketModeLabel(AppState.mode()))}<br>
      <span class="t-label">last event ${escapeHtml(sm.lastEventAt || meta.lastEventAt || '-')}</span><br>
      <span class="t-label">订阅 ${escapeHtml(String(meta.subscribers ?? '-'))} ｜ 推送 ${escapeHtml(String(meta.intervalMs ?? 2000))}ms</span><br>
      <span class="t-label">AllTick ${T.chip(meta.alltickConnected ? 'ok' : (meta.alltickError ? 'partial' : 'watch'))} ｜ last tick ${escapeHtml(meta.alltickLastMessageAt || '-')}</span>
      ${sm.error ? `<div class="t-label mt-1">error: ${escapeHtml(sm.error)}</div>` : ''}`;
  }

  function renderBanner(p) {
    const el = document.getElementById('globalModeBanner');
    if (!el) return;
    const prof = p?.workspace?.profile || {};
    const replay = p?.replayContext?.enabled ? ` ｜ 历史回放 ${escapeHtml(p?.replayContext?.asOfDate || '-')}` : '';
    el.innerHTML = `<b>当前系统模式：${escapeHtml(marketModeLabel(p?.mode || AppState.mode()))}</b><span class="t-label" style="margin-left:8px">${escapeHtml(p?.snapshot?.market_status || '观察中')} ｜ ${escapeHtml(prof.simulation?.notes || '')}${replay}</span>`;
  }

  /* ── Apply full payload ─────────────────────────────────────── */
  function applyPayload(response, options = {}) {
    const p = response?.payload;
    if (!p) return false;
    const incomingMode = String(p.mode || options.mode || '').trim().toLowerCase() || AppState.mode();
    if (incomingMode !== AppState.mode()) return false;
    const replayAsOf = normalizeReplayDate(p?.replayContext?.asOfDate || options.asOf || '');
    syncReplayInput(replayAsOf);
    const cacheKey = overviewCacheKey(incomingMode, replayAsOf);
    const cached = AppState.get('marketHubLastByMode') || {};
    AppState.set('marketHubLastByMode', { ...cached, [cacheKey]: response });
    const pill = document.getElementById('marketModePill');
    if (pill) pill.textContent = marketModeLabel(p.mode || AppState.mode());
    const st = document.getElementById('marketHubStatus');
    if (st) st.textContent = `${marketModeLabel(p.mode || AppState.mode())} ｜ ${replayStatusText(replayAsOf)} ｜ ${p.snapshot?.market_status || '观察中'} ｜ ${p.updatedAt ? new Date(p.updatedAt).toLocaleTimeString() : '待更新'}`;

    renderBanner(p);
    renderHero(p);
    renderHeroCards(p);
    Charts.renderTrends(p.trends || []);
    renderSectors(p);
    renderMacro(p);
    renderCapitalFlow(p);
    renderNews(p);
    renderQuant(p);
    renderWorkspace(p);
    renderPaper(p);
    renderConnector(p);
    renderAlert(p);
    renderAttribution(p);
    renderDelivery(p);
    renderReport(p);
    renderStreamBox({
      lastEventAt: response?.marketHub?.stream?.lastEventAt,
      subscribers: response?.marketHub?.stream?.subscribers,
      intervalMs: response?.marketHub?.stream?.intervalMs,
      alltickConnected: response?.alltick?.connected,
      alltickLastMessageAt: response?.alltick?.lastMessageAt,
      alltickError: response?.alltick?.lastError,
      replayContext: p?.replayContext || null
    });
    return true;
  }

  /* ── Load Overview ──────────────────────────────────────────── */
  async function loadOverview(force = false) {
    const requestMode = AppState.mode();
    const asOf = currentReplayAsOf();
    const reqSeq = ++overviewRequestSeq;
    AppState.set('marketHubOverviewSeq', reqSeq);
    const perModeCache = AppState.get('marketHubLastByMode') || {};
    const cached = perModeCache[overviewCacheKey(requestMode, asOf)];
    const st = document.getElementById('marketHubStatus');
    if (st) st.textContent = `${marketModeLabel(requestMode)} 加载中... ｜ ${replayStatusText(asOf)}`;
    if (cached) {
      applyPayload(cached, { mode: requestMode, source: 'memory-cache', asOf });
      if (st) st.textContent = `${marketModeLabel(requestMode)} 缓存已加载，正在刷新... ｜ ${replayStatusText(asOf)}`;
    } else {
      renderLoadingState(requestMode, asOf ? `历史回放 ${asOf} 加载中...` : '模式数据切换中...');
    }
    const j = await API.marketOverview(requestMode, force, asOf);
    if (reqSeq !== AppState.get('marketHubOverviewSeq')) return;
    if (requestMode !== AppState.mode()) return;
    if (!j.ok) {
      if (cached) {
        applyPayload(cached, { mode: requestMode, source: 'memory-cache-fallback', asOf });
        if (st) st.textContent = `刷新超时，已保留上一版数据：${j.error || '未知错误'} ｜ ${replayStatusText(asOf)}`;
      } else {
        if (st) st.textContent = `模式加载失败：${j.error || '未知错误'} ｜ ${replayStatusText(asOf)}`;
        renderLoadingState(requestMode, `加载失败：${j.error || '未知错误'}`);
      }
      return;
    }
    applyPayload(j, { mode: requestMode, asOf });
  }

  async function runReport() {
    if (ensureLiveMode('生成今晚日报')) return;
    const st = document.getElementById('marketHubStatus');
    if (st) st.textContent = '正在生成今晚日报...';
    const j = await API.marketReport(AppState.mode());
    if (!j.ok) { if (st) st.textContent = `日报失败：${j.error || '未知错误'}`; return; }
    await loadOverview(true);
    if (st) st.textContent = `今晚日报已更新：${marketModeLabel(AppState.mode())}`;
  }

  async function paperOrder(side) {
    if (ensureLiveMode(`模拟${side === 'BUY' ? '买入' : '卖出'}`)) return;
    const symbol = document.getElementById('marketHubPaperSymbol')?.value.trim() || '';
    const budget = Number(document.getElementById('marketHubPaperBudget')?.value || 0);
    const shares = Number(document.getElementById('marketHubPaperShares')?.value || 0);
    if (!symbol) { Toast.show('请先输入模拟交易代码', true); return; }
    const activated = UIShell.activateTab('sim');
    if (activated !== 'sim') {
      Toast.show('嵌入工作台只展示市场页，请在完整工作台中预览订单', true);
      return;
    }
    const symbolInput = document.getElementById('simCode');
    const budgetInput = document.getElementById('simBudget');
    const sharesInput = document.getElementById('simSellShares');
    if (symbolInput) symbolInput.value = symbol;
    if (budgetInput && budget > 0) budgetInput.value = String(budget);
    if (sharesInput && shares > 0) sharesInput.value = String(shares);
    Toast.show('订单已预填，请核对后生成预览');
    await (side === 'BUY' ? Simulator.buy() : Simulator.sell());
  }

  async function syncTdx() {
    if (ensureLiveMode('同步到通达信')) return;
    const st = document.getElementById('marketHubStatus');
    if (st) st.textContent = '正在导出到通达信...';
    const j = await API.tdxSync(AppState.mode());
    if (!j.ok) { if (st) st.textContent = `桥接失败：${j.error}`; return; }
    await loadOverview(true);
    if (st) st.textContent = `桥接完成：${j.result?.format || '-'} → ${j.result?.filePath || '-'}`;
  }

  function exportExecutionReport() {
    API.exportExecutionReport(AppState.mode(), currentReplayAsOf());
    Toast.show('执行报告导出已触发');
  }

  function exportClientBrief() {
    API.exportClientBrief(AppState.mode(), currentReplayAsOf());
    Toast.show('客户简报导出已触发');
  }

  async function archiveClientBrief() {
    if (ensureLiveMode('归档客户简报')) return;
    const st = document.getElementById('marketHubStatus');
    if (st) st.textContent = '正在归档客户简报...';
    const j = await API.archiveClientBrief(AppState.mode());
    if (!j.ok) {
      if (st) st.textContent = `客户简报归档失败：${j.error || '未知错误'}`;
      Toast.show(`客户简报归档失败：${j.error || '未知错误'}`, true);
      return;
    }
    await loadOverview(true);
    if (st) st.textContent = `客户简报已归档：${j.filePath || '-'}`;
    Toast.show('客户简报已归档');
  }

  async function archiveNightlyPackage() {
    if (ensureLiveMode('归档 Nightly Package')) return;
    const st = document.getElementById('marketHubStatus');
    if (st) st.textContent = '正在归档 Nightly Package...';
    const j = await API.archiveNightlyPackage(AppState.mode());
    if (!j.ok) {
      if (st) st.textContent = `Nightly Package 归档失败：${j.error || '未知错误'}`;
      Toast.show(`Nightly Package 归档失败：${j.error || '未知错误'}`, true);
      return;
    }
    await loadOverview(true);
    if (st) st.textContent = `Nightly Package 已归档：${j.packageDir || j.packageId || '-'}`;
    Toast.show('Nightly Package 已归档');
  }

  async function clearReplay() {
    syncReplayInput('');
    await loadOverview(true);
  }

  return {
    loadOverview,
    runReport,
    paperOrder,
    syncTdx,
    exportExecutionReport,
    exportClientBrief,
    archiveClientBrief,
    archiveNightlyPackage,
    clearReplay,
    applyPayload,
    renderLoadingState,
    pickSector
  };
})();
