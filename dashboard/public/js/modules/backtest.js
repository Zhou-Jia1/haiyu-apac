/* ─── Backtest Center Module (Enhanced) ─── */
'use strict';
window.Backtest = (function () {
  let _strategies = [];
  let _sizers = [];
  let _stops = [];
  let _lastResult = null;
  let _chart = null;

  async function loadStrategies() {
    try {
      const r = await fetch('/api/backtest/strategies');
      const j = await r.json();
      if (j.ok) {
        _strategies = j.strategies || [];
        _sizers = j.positionSizers || [];
        _stops = j.stopRules || [];
      }
    } catch {}
  }

  function getMode() { return window.AppState?.get?.('activeMode') || 'cn'; }
  function cn(v) { return v == null ? '-' : Number(v).toLocaleString('zh-CN'); }

  function renderStrategyOptions() {
    return _strategies.map(s =>
      `<option value="${s.type}">${s.label}</option>`
    ).join('');
  }

  function renderSizerOptions() {
    return _sizers.map(s =>
      `<option value="${s.type}" ${s.type === 'full' ? 'selected' : ''}>${s.label}</option>`
    ).join('');
  }

  function renderStopOptions() {
    return _stops.map(s =>
      `<option value="${s.type}" ${s.type === 'none' ? 'selected' : ''}>${s.label}</option>`
    ).join('');
  }

  function renderParamInputs(type) {
    const s = _strategies.find(x => x.type === type);
    if (!s?.defaults) return '';
    return Object.entries(s.defaults).map(([k, v]) =>
      `<label class="t-label">${k}
        <input type="${typeof v === 'number' ? 'number' : 'text'}" id="btParam_${k}" value="${v}" class="bt-param-input"/>
      </label>`
    ).join(' ');
  }

  function renderSizerParams(type) {
    const templates = {
      fixed_fraction: { fraction: 0.3 },
      kelly: { kellyFraction: 0.5 },
      atr_risk: { riskPct: 1, atrMultiplier: 2 }
    };
    const params = templates[type];
    if (!params) return '';
    return Object.entries(params).map(([k, v]) =>
      `<label class="t-label">${k}
        <input type="number" step="0.1" id="btSizerParam_${k}" value="${v}" class="bt-param-input"/>
      </label>`
    ).join(' ');
  }

  function renderStopParams(type) {
    const templates = {
      fixed_pct: { stopLossPct: 5, takeProfitPct: 10 },
      trailing: { trailingPct: 5, takeProfitPct: 15 },
      atr_stop: { atrMultiplier: 2, takeProfitPct: 12 },
      time_stop: { maxHoldDays: 20, minProfitPct: 0, stopLossPct: 8 }
    };
    const params = templates[type];
    if (!params) return '';
    return Object.entries(params).map(([k, v]) =>
      `<label class="t-label">${k}
        <input type="number" step="0.5" id="btStopParam_${k}" value="${v}" class="bt-param-input"/>
      </label>`
    ).join(' ');
  }

  function collectParams() {
    const p = {};
    document.querySelectorAll('.bt-param-input').forEach(el => {
      if (!el.id.startsWith('btParam_')) return;
      const key = el.id.replace('btParam_', '');
      p[key] = el.type === 'number' ? Number(el.value) : el.value;
    });
    return p;
  }

  function collectSizerParams() {
    const p = {};
    document.querySelectorAll('[id^="btSizerParam_"]').forEach(el => {
      const key = el.id.replace('btSizerParam_', '');
      p[key] = Number(el.value);
    });
    return p;
  }

  function collectStopParams() {
    const p = {};
    document.querySelectorAll('[id^="btStopParam_"]').forEach(el => {
      const key = el.id.replace('btStopParam_', '');
      p[key] = Number(el.value);
    });
    return p;
  }

  async function runBacktest() {
    const symbol = (document.getElementById('btSymbol')?.value || '').trim();
    const strategy = document.getElementById('btStrategy')?.value || 'ma_cross';
    const sizer = document.getElementById('btSizer')?.value || 'full';
    const stop = document.getElementById('btStop')?.value || 'none';
    const status = document.getElementById('btStatus');
    if (!symbol) { if (status) status.textContent = '请输入股票代码'; return; }
    if (status) status.textContent = '回测运行中…';

    try {
      const r = await fetch('/api/backtest/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: getMode(), symbol, strategy,
          params: collectParams(),
          positionSizer: sizer,
          positionSizerParams: collectSizerParams(),
          stopRule: stop,
          stopRuleParams: collectStopParams(),
          source: 'manual'
        })
      });
      const j = await r.json();
      if (!j.ok) { if (status) status.textContent = `失败: ${j.error}`; return; }
      _lastResult = j;
      renderResult(j);
      if (status) status.textContent = '';
    } catch (e) {
      if (status) status.textContent = `错误: ${e.message}`;
    }
  }

  async function runAiEval() {
    const status = document.getElementById('btAiStatus');
    if (status) status.textContent = '评估中…';
    try {
      const r = await fetch('/api/backtest/ai/evaluate', { method: 'POST' });
      const j = await r.json();
      renderAiResult(j);
      if (status) status.textContent = '';
    } catch (e) {
      if (status) status.textContent = `错误: ${e.message}`;
    }
  }

  async function runAiLearn() {
    const status = document.getElementById('btAiStatus');
    if (status) status.textContent = '学习中…';
    try {
      const r = await fetch('/api/backtest/ai/learn', { method: 'POST' });
      const j = await r.json();
      if (status) status.textContent = `学习完成：新增 ${j.newInsightsCount || 0} 条要点，共 ${j.totalInsights || 0} 条`;
      if (j.insights?.length) renderLearningInsights(j.insights);
    } catch (e) {
      if (status) status.textContent = `错误: ${e.message}`;
    }
  }

  function renderResult(j) {
    const el = document.getElementById('btResultPanel');
    if (!el) return;
    const m = j.metrics || {};
    const exitHtml = m.exitReasons ? Object.entries(m.exitReasons).map(([k, v]) =>
      `<span class="t-label">${k}: ${v}</span>`
    ).join(' ') : '';
    el.innerHTML = `
      <div class="t-heading">${j.label || j.symbol} · ${j.strategyLabel || j.strategy}
        ${m.positionSizer && m.positionSizer !== 'full' ? `<span class="t-label">仓位:${m.positionSizer}</span>` : ''}
        ${m.stopRule && m.stopRule !== 'none' ? `<span class="t-label">止损:${m.stopRule}</span>` : ''}
      </div>
      <div class="bt-metrics-grid">
        <div class="bt-metric-card"><span class="bt-metric-val ${m.totalReturnPct >= 0 ? 't-up' : 't-dn'}">${cn(m.totalReturnPct)}%</span><span class="bt-metric-lbl">总收益</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val">${cn(m.annualizedReturn)}%</span><span class="bt-metric-lbl">年化</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val t-dn">${cn(m.maxDrawdownPct)}%</span><span class="bt-metric-lbl">最大回撤</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val">${m.sharpe ?? '-'}</span><span class="bt-metric-lbl">夏普</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val">${cn(m.winRate)}%</span><span class="bt-metric-lbl">胜率</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val">${m.profitFactor ?? '-'}</span><span class="bt-metric-lbl">盈亏比</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val">${m.tradeCount}</span><span class="bt-metric-lbl">交易次数</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val">${m.qualityScore}</span><span class="bt-metric-lbl">质量分</span></div>
      </div>
      <div class="bt-secondary-row">
        <span>索提诺: ${m.sortino ?? '-'}</span>
        <span>卡尔玛: ${m.calmar ?? '-'}</span>
        <span>暴露: ${cn(m.exposurePct)}%</span>
        <span>均持: ${cn(m.avgHoldDays)}天</span>
        <span>最大连亏: ${m.maxConsecLoss}</span>
        <span>佣金+税费: ¥${cn(m.totalCommission)}</span>
      </div>
      ${exitHtml ? `<div class="bt-secondary-row"><span style="font-weight:600">退出原因:</span> ${exitHtml}</div>` : ''}
      <div id="btChart" style="width:100%;height:300px;margin-top:12px"></div>
      <div class="bt-trades-title">最近交易</div>
      <table class="bt-trades-table">
        <thead><tr><th>入场</th><th>离场</th><th>持天</th><th>收益%</th><th>盈亏</th><th>退出原因</th></tr></thead>
        <tbody>${(j.trades || []).slice(0, 15).map(t => `
          <tr class="${(t.returnPct || 0) >= 0 ? 't-up-row' : 't-dn-row'}">
            <td>${t.entryDate}</td><td>${t.exitDate}</td><td>${t.holdDays}</td>
            <td>${cn(t.returnPct)}%</td><td>¥${cn(t.pnl)}</td>
            <td class="t-label">${t.exitReason || 'signal'}</td>
          </tr>`).join('')}
        </tbody>
      </table>
    `;
    renderChart(j.curve || []);
  }

  function renderChart(curve) {
    const chartDom = document.getElementById('btChart');
    if (!chartDom) return;
    if (_chart) _chart.dispose();
    _chart = echarts.init(chartDom, 'dark');
    _chart.setOption({
      tooltip: { trigger: 'axis' },
      grid: { left: 50, right: 20, top: 20, bottom: 30 },
      xAxis: { type: 'category', data: curve.map(p => p.date), axisLabel: { fontSize: 10 } },
      yAxis: [
        { type: 'value', name: '净值', axisLabel: { formatter: v => (v / 1e6).toFixed(2) + 'M' } },
        { type: 'value', name: '回撤%', max: 0, min: -30, axisLabel: { formatter: v => v + '%' } }
      ],
      series: [
        { name: '净值', type: 'line', data: curve.map(p => p.value), smooth: true, lineStyle: { width: 2, color: '#00e5ff' }, areaStyle: { color: 'rgba(0,229,255,0.08)' }, symbol: 'none' },
        { name: '回撤', type: 'line', yAxisIndex: 1, data: curve.map(p => p.drawdown), smooth: true, lineStyle: { width: 1, color: '#ff5252' }, areaStyle: { color: 'rgba(255,82,82,0.08)' }, symbol: 'none' }
      ]
    });
  }

  function renderAiResult(j) {
    const el = document.getElementById('btAiResultPanel');
    if (!el) return;
    if (!j.ok) { el.innerHTML = `<div class="t-copy">${j.message || '暂无 AI 决策记录'}</div>`; return; }
    const m = j.metrics || {};
    el.innerHTML = `
      <div class="t-heading">AI 决策回测评估</div>
      <div class="bt-metrics-grid">
        <div class="bt-metric-card"><span class="bt-metric-val">${j.totalDecisions || 0}</span><span class="bt-metric-lbl">总决策</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val">${j.paperTradeCount || 0}</span><span class="bt-metric-lbl">纸面交易</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val ${(m.totalPnl || 0) >= 0 ? 't-up' : 't-dn'}">¥${cn(m.totalPnl)}</span><span class="bt-metric-lbl">总盈亏</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val">${cn(m.winRate)}%</span><span class="bt-metric-lbl">胜率</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val">${cn(m.avgReturn)}%</span><span class="bt-metric-lbl">均收益</span></div>
        <div class="bt-metric-card"><span class="bt-metric-val">${m.winCount || 0}/${m.lossCount || 0}</span><span class="bt-metric-lbl">胜/负</span></div>
      </div>
      ${(j.symbolPerformance || []).length ? `
      <div class="bt-trades-title">标的表现</div>
      <table class="bt-trades-table"><thead><tr><th>标的</th><th>胜</th><th>负</th><th>胜率</th><th>总盈亏</th></tr></thead>
      <tbody>${j.symbolPerformance.map(s => `
        <tr><td>${s.symbol}</td><td>${s.wins}</td><td>${s.losses}</td><td>${cn(s.winRate)}%</td><td>¥${cn(s.totalPnl)}</td></tr>
      `).join('')}</tbody></table>` : ''}
    `;
  }

  function renderLearningInsights(insights) {
    const el = document.getElementById('btLearningPanel');
    if (!el) return;
    el.innerHTML = `
      <div class="t-heading">AI 学习要点</div>
      <div class="bt-insights">${insights.map(i => `
        <div class="bt-insight bt-insight--${i.severity || 'neutral'}">
          <span class="bt-insight-icon">${i.severity === 'positive' ? '✅' : i.severity === 'negative' ? '⚠️' : 'ℹ️'}</span>
          <span>${i.text}</span>
        </div>`).join('')}
      </div>
    `;
  }

  async function loadHistory() {
    try {
      const r = await fetch('/api/backtest/history');
      const j = await r.json();
      const el = document.getElementById('btHistoryPanel');
      if (!el || !j.ok) return;
      el.innerHTML = (j.history || []).slice(0, 20).map(h => `
        <div class="bt-history-item">
          <b>${h.label || h.symbol}</b> · ${h.strategyLabel || h.strategy}
          <span class="${(h.metrics?.totalReturnPct || 0) >= 0 ? 't-up' : 't-dn'}">${cn(h.metrics?.totalReturnPct)}%</span>
          <span class="t-label">${h.time?.slice(0, 16) || ''} · Q${h.metrics?.qualityScore || '-'}</span>
        </div>`).join('') || '<div class="t-copy">暂无回测记录</div>';
    } catch {}
  }

  function init() {
    loadStrategies().then(() => {
      const sel = document.getElementById('btStrategy');
      if (sel) {
        sel.innerHTML = renderStrategyOptions();
        sel.addEventListener('change', () => {
          const pp = document.getElementById('btParamsPanel');
          if (pp) pp.innerHTML = renderParamInputs(sel.value);
        });
        const pp = document.getElementById('btParamsPanel');
        if (pp) pp.innerHTML = renderParamInputs(sel.value);
      }
      // Position sizer selector
      const sizerSel = document.getElementById('btSizer');
      if (sizerSel) {
        sizerSel.innerHTML = renderSizerOptions();
        sizerSel.addEventListener('change', () => {
          const sp = document.getElementById('btSizerParamsPanel');
          if (sp) sp.innerHTML = renderSizerParams(sizerSel.value);
        });
      }
      // Stop rule selector
      const stopSel = document.getElementById('btStop');
      if (stopSel) {
        stopSel.innerHTML = renderStopOptions();
        stopSel.addEventListener('change', () => {
          const sp = document.getElementById('btStopParamsPanel');
          if (sp) sp.innerHTML = renderStopParams(stopSel.value);
        });
      }
    });
    loadHistory();
  }

  return { init, runBacktest, runAiEval, runAiLearn, loadHistory, renderParamInputs };
})();
