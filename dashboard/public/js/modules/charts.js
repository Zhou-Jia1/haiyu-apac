/* ═══════════════════════════════════════════════════════════════
   OpenClaw Terminal · Charts Module v2.0
   All ECharts instances managed centrally
   ═══════════════════════════════════════════════════════════════ */

const Charts = (() => {
  let chart, marketHubChart, strategyLabEquityChart, strategyLabFactorChart, winCurveChart;

  const DARK = {
    bg: 'transparent',
    axis: '#2a3b63',
    split: '#1e2b4a',
    label: '#8fa2c2',
    tooltip: { bg: 'rgba(8,15,30,.95)', border: '#29406f', text: '#d8e4ff' },
    palette: ['#60a5fa', '#f59e0b', '#34d399', '#a78bfa', '#fb7185', '#38bdf8'],
    kUp: '#ef4444', kDown: '#22c55e'
  };

  function resizeAll() {
    [chart, marketHubChart, strategyLabEquityChart, strategyLabFactorChart, winCurveChart]
      .forEach(c => {
        if (!c) return;
        try { c.resize(); } catch {}
      });
  }

  function resizeSoon(target) {
    if (!target) return;
    requestAnimationFrame(() => {
      try { target.resize(); } catch {}
    });
  }

  function init() {
    chart = echarts.init(document.getElementById('chart'));
    marketHubChart = echarts.init(document.getElementById('marketHubChart'));
    strategyLabEquityChart = echarts.init(document.getElementById('strategyLabEquityChart'));
    strategyLabFactorChart = echarts.init(document.getElementById('strategyLabFactorChart'));
    winCurveChart = echarts.init(document.getElementById('winCurve'));
    window.addEventListener('resize', resizeAll);
  }

  function baseTooltip() {
    return { trigger: 'axis', backgroundColor: DARK.tooltip.bg, borderColor: DARK.tooltip.border, textStyle: { color: DARK.tooltip.text } };
  }

  /* ── K-line Chart ───────────────────────────────────────────── */
  function renderKline(kline) {
    const lines = kline?.klines || [];
    if (!lines.length) { chart.setOption({ title: { text: '暂无K线数据', left: 'center', top: 'middle', textStyle: { color: DARK.label } } }); return; }

    const x = [], ohlc = [], vol = [], close = [];
    for (const l of lines) {
      const p = String(l).split(',');
      x.push(p[0]);
      ohlc.push([+p[1], +p[2], +p[4], +p[3]]);
      vol.push(+p[5] || 0);
      close.push(+p[2]);
    }
    const ma = n => close.map((_, i) => {
      if (i < n - 1) return null;
      let s = 0; for (let j = i - n + 1; j <= i; j++) s += close[j];
      return +(s / n).toFixed(2);
    });

    chart.setOption({
      backgroundColor: DARK.bg, animation: false,
      legend: { top: 2, textStyle: { color: DARK.label }, data: ['K线', 'MA5', 'MA10', 'MA20'] },
      axisPointer: { link: [{ xAxisIndex: [0, 1] }], label: { backgroundColor: '#1f2a44' } },
      tooltip: {
        ...baseTooltip(), axisPointer: { type: 'cross' },
        formatter: params => {
          if (!params?.length) return '';
          const p0 = params.find(p => p.seriesName === 'K线') || params[0];
          const d = p0.data || [], date = p0.axisValue || '';
          const volItem = params.find(p => p.seriesName === '成交量');
          return [
            `<b>${date}</b>`, `开盘：${d[0] ?? '-'}`, `收盘：${d[1] ?? '-'}`,
            `最低：${d[2] ?? '-'}`, `最高：${d[3] ?? '-'}`,
            `成交量：${volItem?.data != null ? Number(volItem.data).toLocaleString() : '-'}`,
            `MA5：${params.find(p => p.seriesName === 'MA5')?.data ?? '-'}`,
            `MA10：${params.find(p => p.seriesName === 'MA10')?.data ?? '-'}`,
            `MA20：${params.find(p => p.seriesName === 'MA20')?.data ?? '-'}`
          ].join('<br>');
        }
      },
      grid: [{ left: 45, right: 20, top: 28, height: '62%' }, { left: 45, right: 20, top: '74%', height: '16%' }],
      xAxis: [
        { type: 'category', data: x, boundaryGap: true, axisLine: { lineStyle: { color: DARK.axis } }, axisLabel: { color: DARK.label }, min: 'dataMin', max: 'dataMax' },
        { type: 'category', gridIndex: 1, data: x, boundaryGap: true, axisLine: { lineStyle: { color: DARK.axis } }, axisLabel: { show: false }, axisTick: { show: false }, min: 'dataMin', max: 'dataMax' }
      ],
      yAxis: [
        { scale: true, axisLine: { lineStyle: { color: DARK.axis } }, splitLine: { lineStyle: { color: DARK.split } }, axisLabel: { color: DARK.label } },
        { gridIndex: 1, scale: true, splitNumber: 2, axisLine: { lineStyle: { color: DARK.axis } }, splitLine: { show: false }, axisLabel: { color: DARK.label } }
      ],
      dataZoom: [
        { type: 'inside', xAxisIndex: [0, 1], start: 65, end: 100 },
        { show: true, type: 'slider', xAxisIndex: [0, 1], bottom: 2, height: 16, borderColor: '#27406e', fillerColor: 'rgba(63,122,255,.2)', textStyle: { color: DARK.label } }
      ],
      series: [
        { name: 'K线', type: 'candlestick', data: ohlc, itemStyle: { color: DARK.kUp, color0: DARK.kDown, borderColor: DARK.kUp, borderColor0: DARK.kDown } },
        { name: 'MA5', type: 'line', data: ma(5), smooth: true, symbol: 'none', lineStyle: { width: 1.2, color: '#f59e0b' } },
        { name: 'MA10', type: 'line', data: ma(10), smooth: true, symbol: 'none', lineStyle: { width: 1.2, color: '#60a5fa' } },
        { name: 'MA20', type: 'line', data: ma(20), smooth: true, symbol: 'none', lineStyle: { width: 1.2, color: '#a78bfa' } },
        {
          name: '成交量', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: vol,
          itemStyle: { color: params => ohlc[params.dataIndex][1] >= ohlc[params.dataIndex][0] ? 'rgba(239,68,68,.7)' : 'rgba(34,197,94,.7)' }
        }
      ]
    });
  }

  /* ── Trend lines (Market Hub) ───────────────────────────────── */
  function renderTrends(trends) {
    const inputSeries = (trends || []).filter(i => Array.isArray(i.points) && i.points.length);
    if (!inputSeries.length) { marketHubChart.setOption({ title: { text: '暂无趋势数据', left: 'center', top: 'middle', textStyle: { color: DARK.label } } }); return; }
    const times = [...new Set(inputSeries.flatMap(i => i.points.map(p => p.time)))].sort();
    const minTs = Date.parse(times[0] || '');
    const maxTs = Date.parse(times[times.length - 1] || '');
    const shortWindow = Number.isFinite(minTs) && Number.isFinite(maxTs) && (maxTs - minTs <= 4 * 60 * 60 * 1000);
    const showSeconds = shortWindow || times.length >= 40;
    const labels = times.map(t => {
      const d = new Date(t);
      return d.toLocaleTimeString([], showSeconds
        ? { hour: '2-digit', minute: '2-digit', second: '2-digit' }
        : { hour: '2-digit', minute: '2-digit' });
    });
    const normalizedSeries = inputSeries.map((item, idx) => {
      const rawMap = new Map(item.points.map(p => {
        const raw = Number(p?.value);
        const clean = Number.isFinite(raw) && raw > 0 ? raw : null;
        return [p.time, clean];
      }));
      const firstRaw = times
        .map(t => rawMap.get(t))
        .find(v => Number.isFinite(v) && v > 0);
      const baseline = Number.isFinite(firstRaw) && firstRaw > 0 ? Number(firstRaw) : null;
      const data = times.map(t => {
        const value = rawMap.get(t);
        if (!Number.isFinite(value) || !baseline) return null;
        return Number((((Number(value) / baseline) - 1) * 100).toFixed(4));
      });
      return {
        name: item.name,
        color: DARK.palette[idx % DARK.palette.length],
        baseline,
        rawMap,
        data
      };
    });
    const nearFlat = normalizedSeries.every(item => {
      const values = item.data.filter(v => Number.isFinite(Number(v)));
      if (values.length < 2) return true;
      const min = Math.min(...values);
      const max = Math.max(...values);
      return Math.abs(max - min) <= 0.03;
    });
    marketHubChart.setOption({
      backgroundColor: DARK.bg, animation: false,
      title: nearFlat
        ? {
            text: '曲线变化很小（可能处于闭市时段）',
            right: 12,
            top: 4,
            textStyle: { color: DARK.label, fontSize: 11, fontWeight: 'normal' }
          }
        : { text: '' },
      legend: { top: 4, textStyle: { color: DARK.label } },
      tooltip: {
        ...baseTooltip(),
        formatter: params => {
          if (!params?.length) return '';
          const idx = Number(params[0]?.dataIndex || 0);
          const stamp = labels[idx] || '-';
          const key = times[idx];
          const lines = [`<b>${stamp}</b>`];
          normalizedSeries.forEach(item => {
            const pct = item.data[idx];
            const raw = item.rawMap.get(key);
            const pctText = Number.isFinite(pct) ? `${pct >= 0 ? '+' : ''}${Number(pct).toFixed(3)}%` : '-';
            const rawText = Number.isFinite(raw) ? Number(raw).toLocaleString(undefined, { maximumFractionDigits: 3 }) : '-';
            lines.push(`${item.name}：${pctText} ｜ ${rawText}`);
          });
          return lines.join('<br>');
        }
      },
      grid: { left: 45, right: 24, top: 34, bottom: 26 },
      xAxis: { type: 'category', data: labels, axisLabel: { color: DARK.label }, axisLine: { lineStyle: { color: DARK.axis } } },
      yAxis: {
        type: 'value',
        scale: true,
        axisLabel: { color: DARK.label, formatter: value => `${Number(value).toFixed(2)}%` },
        splitLine: { lineStyle: { color: DARK.split } },
        axisLine: { lineStyle: { color: DARK.axis } }
      },
      series: normalizedSeries.map(item => {
        return {
          name: item.name,
          type: 'line',
          smooth: true,
          showSymbol: false,
          connectNulls: false,
          lineStyle: { width: 2, color: item.color },
          data: item.data
        };
      })
    });
  }

  /* ── Strategy Equity Curve ──────────────────────────────────── */
  function renderEquity(backtest) {
    if (!strategyLabEquityChart) return;
    const curveRaw = Array.isArray(backtest?.curve)
      ? backtest.curve
      : (Array.isArray(backtest?.equityCurve) ? backtest.equityCurve : []);
    const curve = curveRaw
      .map(item => ({
        time: item?.time || item?.date || item?.x || null,
        value: Number(item?.value ?? item?.equity ?? item?.y)
      }))
      .filter(item => item.time && Number.isFinite(item.value));
    if (!curve.length) { strategyLabEquityChart.setOption({ title: { text: '暂无策略曲线', left: 'center', top: 'middle', textStyle: { color: DARK.label } } }); return; }
    strategyLabEquityChart.setOption({
      backgroundColor: DARK.bg, animation: false, tooltip: baseTooltip(),
      grid: { left: 45, right: 20, top: 24, bottom: 28 },
      xAxis: { type: 'category', data: curve.map(i => i.time), axisLabel: { color: DARK.label }, axisLine: { lineStyle: { color: DARK.axis } } },
      yAxis: { type: 'value', scale: true, axisLabel: { color: DARK.label }, splitLine: { lineStyle: { color: DARK.split } }, axisLine: { lineStyle: { color: DARK.axis } } },
      series: [{ name: backtest?.name || '策略', type: 'line', data: curve.map(i => i.value), smooth: true, symbol: 'none', lineStyle: { width: 2, color: '#60a5fa' }, areaStyle: { color: 'rgba(96,165,250,.12)' } }]
    });
    resizeSoon(strategyLabEquityChart);
  }

  /* ── Strategy Score Bar Chart ────────────────────────────────── */
  function renderScoreChart(backtests) {
    if (!strategyLabFactorChart) return;
    if (!backtests?.length) { strategyLabFactorChart.setOption({ title: { text: '暂无评分', left: 'center', top: 'middle', textStyle: { color: DARK.label } } }); return; }
    strategyLabFactorChart.setOption({
      backgroundColor: DARK.bg, animation: false, tooltip: baseTooltip(),
      legend: { top: 4, textStyle: { color: DARK.label } },
      grid: { left: 45, right: 20, top: 32, bottom: 28 },
      xAxis: { type: 'category', data: backtests.map(i => i.name), axisLabel: { color: DARK.label }, axisLine: { lineStyle: { color: DARK.axis } } },
      yAxis: { type: 'value', axisLabel: { color: DARK.label }, splitLine: { lineStyle: { color: DARK.split } }, axisLine: { lineStyle: { color: DARK.axis } } },
      series: [
        { name: '综合分', type: 'bar', data: backtests.map(i => i.metrics?.labScore || i.metrics?.qualityScore || 0), itemStyle: { color: '#3b82f6' } },
        { name: '样本外分', type: 'bar', data: backtests.map(i => i.metrics?.validationScore || 0), itemStyle: { color: 'rgba(52,211,153,.8)' } },
        { name: '最大回撤', type: 'line', data: backtests.map(i => i.metrics?.maxDrawdownPct || 0), symbolSize: 8, lineStyle: { width: 2, color: '#f97316' } }
      ]
    });
    resizeSoon(strategyLabFactorChart);
  }

  /* ── Win Curve ──────────────────────────────────────────────── */
  function renderWinCurve(data) {
    if (!data?.length) { winCurveChart.setOption({ title: { text: '暂无胜率数据', left: 'center', top: 'middle', textStyle: { color: DARK.label } } }); return; }
    winCurveChart.setOption({
      backgroundColor: DARK.bg, animation: false, tooltip: baseTooltip(),
      grid: { left: 35, right: 12, top: 10, bottom: 20 },
      xAxis: { type: 'category', data: data.map((_, i) => i + 1), show: false },
      yAxis: { type: 'value', show: false },
      series: [{ type: 'line', data: data, smooth: true, symbol: 'none', lineStyle: { width: 2, color: '#34d399' }, areaStyle: { color: 'rgba(52,211,153,.12)' } }]
    });
  }

  return { init, resizeAll, renderKline, renderTrends, renderEquity, renderScoreChart, renderWinCurve };
})();
