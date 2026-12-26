/* ═══════════════════════════════════════════════════════════════
   OpenClaw Terminal · Strategy Lab Module v2.0
   回测、因子分析、价值引擎、研究治理
   ═══════════════════════════════════════════════════════════════ */

const StrategyLab = (() => {

  function syncTdxInputs(config = {}) {
    const nameEl = document.getElementById('strategyTdxName');
    const symbolEl = document.getElementById('strategyTdxSymbol');
    const formulaEl = document.getElementById('strategyTdxFormula');
    const scanLimitEl = document.getElementById('strategyTdxScanLimit');
    const scanSourceEl = document.getElementById('strategyTdxScanSource');
    if (nameEl && !nameEl.matches(':focus')) nameEl.value = config?.name || '';
    if (symbolEl && !symbolEl.matches(':focus')) symbolEl.value = config?.symbolInput || config?.symbol || '';
    if (formulaEl && !formulaEl.matches(':focus')) formulaEl.value = config?.formula || '';
    if (scanLimitEl && !scanLimitEl.matches(':focus')) scanLimitEl.value = cn(config?.scanLimit || 12).replace(/,/g, '');
    if (scanSourceEl && !scanSourceEl.matches(':focus')) scanSourceEl.value = config?.scanSource || 'mode';
  }

  function fmtPct(value, digits = 1) {
    const n = Number(value);
    return Number.isFinite(n) ? `${n.toFixed(digits)}%` : '-';
  }

  function signedScore(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '-';
    return `${n >= 0 ? '+' : ''}${n.toFixed(0)}`;
  }

  function normalizeReplayDate(value = '') {
    const text = String(value || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  }

  function replayInputEl() {
    return document.getElementById('strategyLabAsOf');
  }

  function currentReplayAsOf() {
    const fromInput = normalizeReplayDate(replayInputEl()?.value || '');
    if (fromInput) {
      AppState.set('strategyLabAsOf', fromInput);
      return fromInput;
    }
    const fromState = normalizeReplayDate(AppState.get('strategyLabAsOf') || '');
    return fromState;
  }

  function syncReplayInput(value = '') {
    const normalized = normalizeReplayDate(value);
    const el = replayInputEl();
    if (el && !el.matches(':focus')) el.value = normalized;
    AppState.set('strategyLabAsOf', normalized);
    return normalized;
  }

  function active() {
    const p = AppState.get('strategyLabPayload');
    const items = p?.backtests || [];
    return items.find(i => i.id === AppState.get('strategyLabFocus')) || items[0] || null;
  }

  function renderHero(p) {
    const el = document.getElementById('strategyLabHeroBox');
    if (!el) return;
    const best = (p?.backtests || [])[0];
    const deployment = p?.deploymentBoard || {};
    const bridge = p?.executionBridge || {};
    const target = bridge?.target || {};
    const bridgeWarnings = (bridge?.warnings || []).filter(Boolean);
    const blockers = (deployment?.blockers || []).filter(Boolean);
    const nextActions = (deployment?.nextActions || []).filter(Boolean).slice(0, 3);
    const replay = p?.replayContext || null;
    const marketContext = p?.marketContext || {};
    const marketDrivers = [
      ...(marketContext?.macro?.drivers || []),
      ...(marketContext?.capitalFlow?.drivers || [])
    ].filter(Boolean).slice(0, 6);
    const marketSummary = [marketContext?.macro?.summary, marketContext?.capitalFlow?.summary]
      .filter(Boolean)
      .join(' ｜ ');
    const marketRegime = [marketContext?.regime, marketContext?.combinedDelta != null ? `环境修正 ${signedScore(marketContext.combinedDelta)}` : '']
      .filter(Boolean)
      .join(' ｜ ');
    const bridgeTarget = target?.code
      ? `${escapeHtml(target.code)} ｜ ${escapeHtml(target.name || '-')}`
      : '暂无桥接标的';
    const bridgeSignal = target?.signal
      ? `${escapeHtml(target.signal)} ｜ 建议 ${fmtPct(bridge?.recommendedPosPct || 0, 0)}`
      : '等待执行桥接';
    el.innerHTML = `
      <div class="t-kicker">Research OS</div>
      <div class="t-title mt-1">${escapeHtml(marketModeLabel(p?.mode || AppState.mode()))} 策略实验室</div>
      <div class="t-copy mt-1">${escapeHtml(p?.thesis || '把经验压成可回测、可解释、可交付的策略流水线。')}</div>
      <div class="g-4 mt-2">
        ${T.factorChip('覆盖天数', cn(p?.coverageDays || 0))}
        ${T.factorChip('最佳策略', best?.name || '-')}
        ${T.factorChip('当前信号', best?.signal || '-')}
        ${T.factorChip('部署分', `${cn(deployment?.readinessScore || 0)}/100`)}
        ${T.factorChip('回放模式', replay?.enabled ? `历史 ${escapeHtml(replay.asOfDate || '-')}` : '实时')}
      </div>
      <div class="g-2 mt-2">
        ${T.boardItem('部署门槛', `${T.chip((deployment?.readinessScore || 0) >= 80 ? 'ready' : (deployment?.readinessScore || 0) >= 60 ? 'watch' : 'stale')}<br>${escapeHtml(deployment?.summary || '部署评估待生成')}<br><span class="up">实时覆盖 ${fmtPct(deployment?.liveCoveragePct || 0, 1)}</span>`)}
        ${T.boardItem('执行桥接', `${T.chip(bridge?.planReady ? 'ready' : 'watch')}<br>${escapeHtml(bridge?.summary || '执行桥接待生成')}<br>${bridgeTarget}<br><span class="t-label">${bridgeSignal}</span>`)}
      </div>
      <div class="g-2 mt-2">
        ${T.boardItem('当前阻塞', blockers.length ? blockers.map(item => `• ${escapeHtml(item)}`).join('<br>') : '暂无硬阻塞，可继续推进上线观察')}
        ${T.boardItem('下一步动作', nextActions.length ? nextActions.map(item => `• ${escapeHtml(item)}`).join('<br>') : '保持监控并继续样本外验证')}
      </div>
      ${marketSummary || marketDrivers.length ? `<div class="t-report-point mt-2"><b>宏观 / 资金背景</b><div class="t-copy mt-1">${escapeHtml(marketSummary || '已接入市场环境上下文')}</div>${marketRegime ? `<div class="t-label mt-1">${escapeHtml(marketRegime)}</div>` : ''}${marketDrivers.length ? `<div class="t-label mt-1">${marketDrivers.map(item => `• ${escapeHtml(item)}`).join('<br>')}</div>` : ''}</div>` : ''}
      ${replay?.enabled ? `<div class="t-report-point mt-2"><b>历史回放上下文</b><div class="t-copy mt-1">${escapeHtml(replay.summary || '已启用历史快照回放。')}</div></div>` : ''}
      ${bridgeWarnings.length ? `<div class="t-report-point mt-2"><b>桥接提醒</b><div class="t-copy mt-1">${bridgeWarnings.map(item => escapeHtml(item)).join('；')}</div></div>` : ''}
    `;
  }

  function renderCards(p) {
    const el = document.getElementById('strategyLabCardsBox');
    if (!el) return;
    const items = p?.backtests || [];
    const focus = AppState.get('strategyLabFocus') || items[0]?.id;
    el.innerHTML = `${T.sectionHead('策略卡片')}<div class="g-2">${items.map(i => `<div class="t-card--interactive ${i.id === focus ? 'active' : ''}" onclick="StrategyLab.focus('${escapeHtml(i.id)}')"><div class="t-label">${escapeHtml(i.style || '-')} ｜ 综合分 ${cn(i.metrics?.labScore || i.metrics?.qualityScore || 0)} ｜ 质量分 ${cn(i.metrics?.qualityScore || 0)}${i.metrics?.contextScoreDelta != null ? ` ｜ 环境修正 ${signedScore(i.metrics.contextScoreDelta)}` : ''}</div><div class="t-display mt-1" style="font-size:15px">${escapeHtml(i.name || '-')}</div><div class="t-copy mt-1">${escapeHtml(i.description || '')}</div><div class="t-label mt-1">总收益 ${i.metrics?.totalReturnPct == null ? '-' : `${Number(i.metrics.totalReturnPct).toFixed(2)}%`} ｜ 最大回撤 ${i.metrics?.maxDrawdownPct == null ? '-' : `${Number(i.metrics.maxDrawdownPct).toFixed(2)}%`} ｜ 样本外 ${i.metrics?.validationScore == null ? '-' : cn(i.metrics.validationScore)}</div>${i.contextAdjustment?.regimeSummary ? `<div class="t-label mt-1">${escapeHtml(i.contextAdjustment.regimeSummary)}</div>` : ''}</div>`).join('') || T.empty('暂无策略')}</div>`;
  }

  function renderValue(p) {
    const el = document.getElementById('strategyLabValueBox');
    if (!el) return;
    const v = p?.valueEngine || {};
    el.innerHTML = `${T.sectionHead('价值引擎')}<div class="t-label">客户说"有创造价值的可能"，核心指向：把投研经验沉淀成可持续销售的信号产品和研究服务。</div><div class="g-stack mt-2"><div class="t-card--mini"><b>产品主张</b> ${escapeHtml(v.thesis || '-')}</div><div class="t-card--mini"><b>竞争壁垒</b> ${escapeHtml(v.moat || '-')}</div><div class="t-card--mini"><b>可销售形态</b><br>${(v.monetize || []).map(i => `• ${escapeHtml(i)}`).join('<br>') || '暂无'}</div><div class="t-card--mini"><b>交付物</b><br>${(v.outputs || []).map(i => `• ${escapeHtml(i)}`).join('<br>') || '暂无'}</div></div><div class="t-report-point mt-2"><b>当前最值得做深的方向</b><div class="t-copy mt-1">${escapeHtml(v.productAngle || '-')}</div></div>`;
  }

  function renderDetail(bt) {
    const el = document.getElementById('strategyLabDetailBox');
    if (!el) return;
    if (!bt) { el.innerHTML = `${T.sectionHead('策略细节')}${T.empty('暂无')}`; return; }
    const validation = bt?.validation || null;
    const robustness = bt?.robustness || null;
    const gridSearch = bt?.gridSearch || null;
    const recentWindows = (validation?.windows || [])
      .slice(-3)
      .map(item => `窗口${cn(item.index || 0)} ｜ ${escapeHtml(item.outOfSample?.startDate || '-')} → ${escapeHtml(item.outOfSample?.endDate || '-')} ｜ 样本外 ${cn(item.outOfSample?.metrics?.qualityScore || 0)} ｜ 收益 ${fmtPct(item.outOfSample?.metrics?.totalReturnPct || 0, 2)} ｜ ${item.passed ? '通过' : '观察'}`)
      .join('<br>');
    const robustnessHtml = robustness ? `
      <div class="t-card--mini mt-2">
        <b>参数扰动验证</b>
        <div class="t-label mt-1">结论：${escapeHtml(robustness.verdict || '-')} ｜ 鲁棒分 ${cn(robustness.score || 0)} ｜ 扰动通过率 ${fmtPct(robustness.passRatePct || 0, 0)}</div>
        <div class="t-label mt-1">测试变体 ${cn(robustness.testedVariants || 0)} 个 ｜ 平均样本外 ${cn(robustness.averageValidationScore || 0)} ｜ 最差样本外 ${cn(robustness.worstValidationScore || 0)}</div>
        <div class="t-label mt-1">${(robustness.variants || []).slice(0, 4).map(item => `${escapeHtml(item.label)} ｜ 分数 ${cn(item.validationScore || 0)} ｜ 收益 ${fmtPct(item.totalReturnPct || 0, 2)}`).join('<br>') || '暂无扰动样本'}</div>
      </div>
    ` : '';
    const gridSearchHtml = gridSearch ? `
      <div class="t-card--mini mt-2">
        <b>参数网格搜索</b>
        <div class="t-label mt-1">结论：${escapeHtml(gridSearch.verdict || '-')} ｜ 网格最优 ${cn(gridSearch.bestScore || 0)} ｜ 当前排名 ${cn(gridSearch.currentRank || 1)} / ${cn(gridSearch.candidateCount || 0)}</div>
        <div class="t-label mt-1">最优参数：${escapeHtml(gridSearch.bestLabel || '-')} ｜ 提升空间 ${fmt(gridSearch.improvement || 0, 1)}</div>
        <div class="t-label mt-1">${(gridSearch.candidates || []).slice(0, 5).map(item => `${escapeHtml(item.label)} ｜ 分数 ${cn(item.score || 0)} ｜ 样本外 ${cn(item.validationScore || 0)} ｜ 收益 ${fmtPct(item.totalReturnPct || 0, 2)}`).join('<br>') || '暂无候选'}</div>
      </div>
    ` : '';
    const validationHtml = validation ? `
      <div class="t-card--mini mt-2">
        <b>${validation.windowCount > 1 ? '滚动样本外验证' : '样本内 / 样本外'}</b>
        <div class="t-label mt-1">结论：${escapeHtml(validation.verdict || '-')} ｜ 样本外分 ${cn(validation.validationScore || 0)} ｜ 一致性 ${cn(validation.consistencyScore || 0)} ｜ 稳定性 ${cn(validation.stabilityScore || 0)}</div>
        ${validation.windowCount > 1 ? `<div class="t-label mt-1">滚动窗口 ${cn(validation.windowCount || 0)} 组 ｜ 训练 ${cn(validation.trainDays || 0)} 天 ｜ 验证 ${cn(validation.testDays || 0)} 天 ｜ 通过率 ${fmtPct(validation.passRatePct || 0, 0)}</div>` : ''}
        <div class="t-label mt-1">训练区间 ${escapeHtml(validation.inSample?.startDate || '-')} → ${escapeHtml(validation.inSample?.endDate || '-')} ｜ 收益 ${fmtPct(validation.inSample?.metrics?.totalReturnPct || 0, 2)} ｜ 回撤 ${fmtPct(validation.inSample?.metrics?.maxDrawdownPct || 0, 2)}</div>
        <div class="t-label mt-1">验证区间 ${escapeHtml(validation.outOfSample?.startDate || '-')} → ${escapeHtml(validation.outOfSample?.endDate || '-')} ｜ 收益 ${fmtPct(validation.outOfSample?.metrics?.totalReturnPct || 0, 2)} ｜ 回撤 ${fmtPct(validation.outOfSample?.metrics?.maxDrawdownPct || 0, 2)}</div>
        ${recentWindows ? `<div class="t-label mt-1"><b>最近窗口</b><br>${recentWindows}</div>` : ''}
      </div>
    ` : '';
    el.innerHTML = `${T.sectionHead('策略细节')}<div class="t-label">${escapeHtml(bt.edge || '')}</div>${T.metricGrid([
      { label:'环境后综合分', value: cn(bt.metrics?.labScore || bt.metrics?.qualityScore || 0) },
      { label:'基准综合分', value: bt.metrics?.baseLabScore == null ? '-' : cn(bt.metrics.baseLabScore) },
      { label:'环境修正', value: bt.metrics?.contextScoreDelta == null ? '-' : signedScore(bt.metrics.contextScoreDelta), cls: Number(bt.metrics?.contextScoreDelta || 0) >= 0 ? 'up' : 'down' },
      { label:'样本外', value: bt.metrics?.validationScore == null ? '-' : cn(bt.metrics.validationScore) },
      { label:'总收益', value: bt.metrics?.totalReturnPct == null ? '-' : `${Number(bt.metrics.totalReturnPct).toFixed(2)}%` },
      { label:'年化', value: bt.metrics?.annualizedReturnPct == null ? '-' : `${Number(bt.metrics.annualizedReturnPct).toFixed(2)}%` },
      { label:'最大回撤', value: bt.metrics?.maxDrawdownPct == null ? '-' : `${Number(bt.metrics.maxDrawdownPct).toFixed(2)}%`, cls: Number(bt.metrics?.maxDrawdownPct || 0) >= -8 ? 'up' : 'down' },
      { label:'Sharpe', value: bt.metrics?.sharpe == null ? '-' : Number(bt.metrics.sharpe).toFixed(2) },
      { label:'胜率', value: bt.metrics?.winRatePct == null ? '-' : `${Number(bt.metrics.winRatePct).toFixed(1)}%` },
      { label:'利润因子', value: bt.metrics?.profitFactor == null ? '-' : Number(bt.metrics.profitFactor).toFixed(2) },
      { label:'鲁棒分', value: bt.metrics?.robustnessScore == null ? '-' : cn(bt.metrics.robustnessScore) },
      { label:'网格最优', value: bt.metrics?.gridScore == null ? '-' : cn(bt.metrics.gridScore) }
    ])}${bt.contextAdjustment?.summary ? `<div class="t-card--mini mt-2"><b>环境修正说明</b><div class="t-label mt-1">${escapeHtml(bt.contextAdjustment.summary)}</div>${bt.contextAdjustment.drivers?.length ? `<div class="t-copy mt-1">${bt.contextAdjustment.drivers.map(item => `• ${escapeHtml(item)}`).join('<br>')}</div>` : ''}</div>` : ''}${validationHtml}${robustnessHtml}${gridSearchHtml}<div class="g-4 mt-2">${(bt.factors || []).map(i => T.factorChip(i.label, i.value)).join('') || T.empty('暂无因子')}</div>`;
  }

  function renderOps(p) {
    const el = document.getElementById('strategyLabOpsBox');
    if (!el) return;
    const ops = p?.researchOps || {};
    const exportPack = p?.exportPack || {};
    const replay = p?.replayContext || null;
    const normalizeText = (value) => {
      if (value == null) return '';
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      if (Array.isArray(value)) return value.map(normalizeText).filter(Boolean).join(' / ');
      if (typeof value === 'object') {
        const pick = [value.name, value.title, value.status, value.note, value.summary]
          .map(item => (item == null ? '' : String(item).trim()))
          .filter(Boolean);
        if (pick.length) return pick.join(' ｜ ');
        try {
          return JSON.stringify(value);
        } catch {
          return String(value);
        }
      }
      return String(value);
    };
    const queueHtml = (ops.queue || []).map(item => {
      if (!item || typeof item !== 'object') {
        return `<div class="t-card--mini mb-1">${escapeHtml(normalizeText(item) || '-')}</div>`;
      }
      return `<div class="t-card--mini mb-1"><div><b>${escapeHtml(normalizeText(item.name) || '未命名任务')}</b> <span class="t-label">[${escapeHtml(normalizeText(item.status) || '待定')}]</span></div><div class="t-label mt-1">${escapeHtml(normalizeText(item.note) || '暂无说明')}</div></div>`;
    }).join('');
    const questions = (ops.questions || [])
      .map(item => normalizeText(item))
      .filter(Boolean)
      .map(item => `<div class="t-label mt-1">• ${escapeHtml(item)}</div>`)
      .join('');
    const cadence = normalizeText(ops.cadence);
    const summary = normalizeText(ops.summary) || `已建立 ${(ops.queue || []).length} 条研究队列，准备交付 ${(ops.deliveryAssets || []).slice(0, 2).join(' / ') || '研究包'}。`;
    const deliveryAssets = (ops.deliveryAssets || [])
      .map(item => normalizeText(item))
      .filter(Boolean)
      .map(item => `<div class="t-label mt-1">• ${escapeHtml(item)}</div>`)
      .join('');
    const exportPreview = normalizeText(exportPack.preview);
    el.innerHTML = `
      ${T.sectionHead('研究治理')}
      <div class="t-label">${escapeHtml(summary)}</div>
      ${replay?.enabled ? `<div class="t-label mt-1">历史回放：${escapeHtml(replay.asOfDate || '-')} ｜ ${escapeHtml(replay.summary || '已接入历史快照')}</div>` : ''}
      ${cadence ? `<div class="t-label mt-1">节奏：${escapeHtml(cadence)}</div>` : ''}
      ${questions ? `<div class="mt-2">${questions}</div>` : ''}
      ${deliveryAssets ? `<div class="t-card--mini mt-2"><b>交付物</b>${deliveryAssets}</div>` : ''}
      ${exportPreview ? `<div class="t-card--mini mt-2"><b>研究包预览</b><div class="t-label mt-1">${escapeHtml(exportPreview)}</div></div>` : ''}
      ${queueHtml ? `<div class="mt-2">${queueHtml}</div>` : ''}
    `;
  }

  function renderTdx(p) {
    const el = document.getElementById('strategyLabTdxBox');
    const st = document.getElementById('strategyLabTdxStatus');
    if (!el) return;
    const config = p?.tdxFormulaConfig || {};
    const tdx = (p?.backtests || []).find(item => item?.runtime?.tdx) || null;
    const scan = p?.tdxUniverseScan || tdx?.runtime?.scan || null;
    const replay = p?.replayContext || null;
    const scanSource = config?.scanSource === 'watchlist'
      ? '自选池'
      : (config?.scanSource === 'tdx' ? '通达信BLK' : '模式样本');
    syncTdxInputs(config);
    if (st) {
      if (config?.lastError) st.textContent = `通达信公式失败：${config.lastError}`;
      else if (tdx) st.textContent = `通达信公式已运行 ｜ ${replay?.enabled ? `历史 ${replay.asOfDate} ｜ ` : ''}${tdx.runtime?.symbolNormalized || '-'} ｜ ${tdx.signal} ｜ 扫描 ${cn(scan?.successCount || 0)} / ${cn(scan?.universeSize || 0)}`;
      else st.textContent = config?.formula ? '通达信公式待运行' : '待命';
    }
    if (!config?.formula && !tdx) {
      el.innerHTML = '未配置通达信公式';
      return;
    }
    const outputs = Object.entries(tdx?.runtime?.latestOutputs || {})
      .slice(0, 6)
      .map(([name, value]) => `• ${escapeHtml(name)} = ${escapeHtml(value == null ? '-' : String(value))}`)
      .join('<br>');
    const warnings = (tdx?.runtime?.warnings || []).map(item => `• ${escapeHtml(item)}`).join('<br>');
    const validation = tdx?.validation || null;
    const robustness = tdx?.robustness || null;
    const gridSearch = tdx?.gridSearch || null;
    const validationWindows = (validation?.windows || [])
      .slice(-3)
      .map(item => `• 窗口${cn(item.index || 0)} ｜ ${escapeHtml(item.outOfSample?.startDate || '-')} → ${escapeHtml(item.outOfSample?.endDate || '-')} ｜ 样本外 ${cn(item.outOfSample?.metrics?.qualityScore || 0)} ｜ ${item.passed ? '通过' : '观察'}`)
      .join('<br>');
    const robustnessVariants = (robustness?.variants || [])
      .slice(0, 4)
      .map(item => `• ${escapeHtml(item.label || '-')} ｜ 鲁棒样本外 ${cn(item.validationScore || 0)} ｜ 收益 ${fmtPct(item.totalReturnPct || 0, 2)}`)
      .join('<br>');
    const gridCandidates = (gridSearch?.candidates || [])
      .slice(0, 5)
      .map(item => `• ${escapeHtml(item.label || '-')} ｜ 网格分 ${cn(item.score || 0)} ｜ 样本外 ${cn(item.validationScore || 0)} ｜ 收益 ${fmtPct(item.totalReturnPct || 0, 2)}`)
      .join('<br>');
    const activeSignals = (scan?.activeSignals || []).slice(0, 5)
      .map(item => `• ${escapeHtml(item.symbol)} ${escapeHtml(item.name)} ｜ ${escapeHtml(item.signal || '-')} ｜ 综合分 ${cn(item.labScore || 0)} ｜ 胜率 ${fmtPct(item.winRatePct || 0, 1)}`)
      .join('<br>');
    const scanLeaders = (scan?.leaders || []).slice(0, 5)
      .map(item => `• ${escapeHtml(item.symbol)} ${escapeHtml(item.name)} ｜ ${escapeHtml(item.board || '-')} ｜ 综合分 ${cn(item.labScore || 0)} ｜ 样本外 ${cn(item.validationScore || 0)}`)
      .join('<br>');
    const scanErrors = (scan?.errors || []).slice(0, 3)
      .map(item => `• ${escapeHtml(item.symbol || '-')} ｜ ${escapeHtml(item.error || 'scan failed')}`)
      .join('<br>');
    el.innerHTML = `
      <div><b>${escapeHtml(config?.name || tdx?.name || '通达信自定义公式')}</b></div>
      <div class="t-label mt-1">标的：${escapeHtml(config?.symbol || tdx?.runtime?.symbolNormalized || '-')} ｜ 状态：${escapeHtml(tdx?.signal || (config?.lastError ? '失败' : '待运行'))}</div>
      ${replay?.enabled ? `<div class="t-label mt-1">历史回放：${escapeHtml(replay.asOfDate || '-')} ｜ ${escapeHtml(replay.summary || '已接入历史快照')}</div>` : ''}
      <div class="t-label mt-1">扫描来源：${escapeHtml(scanSource)} ｜ 扫描样本数 ${cn(config?.scanLimit || 12)}</div>
      <div class="t-label mt-1">综合分 ${cn(tdx?.metrics?.labScore || tdx?.metrics?.qualityScore || 0)} ｜ 命中率 ${fmtPct(tdx?.metrics?.winRatePct || 0)} ｜ 交易 ${cn(tdx?.metrics?.tradeCount || 0)} 笔 ｜ 质量分 ${cn(tdx?.metrics?.qualityScore || 0)} ｜ 鲁棒分 ${tdx?.metrics?.robustnessScore == null ? '-' : cn(tdx.metrics.robustnessScore)} ｜ 网格最优 ${tdx?.metrics?.gridScore == null ? '-' : cn(tdx.metrics.gridScore)}</div>
      ${validation ? `<div class="t-label mt-1">样本外：${escapeHtml(validation.verdict || '-')} ｜ 分数 ${cn(validation.validationScore || 0)} ｜ 验证收益 ${fmtPct(validation.outOfSample?.metrics?.totalReturnPct || 0, 2)} ｜ 稳定性 ${cn(validation.stabilityScore || 0)}</div>` : ''}
      ${robustness ? `<div class="t-label mt-1">参数扰动：${escapeHtml(robustness.verdict || '-')} ｜ 鲁棒分 ${cn(robustness.score || 0)} ｜ 通过率 ${fmtPct(robustness.passRatePct || 0, 0)}</div>` : ''}
      ${gridSearch ? `<div class="t-label mt-1">参数网格：${escapeHtml(gridSearch.verdict || '-')} ｜ 当前排名 ${cn(gridSearch.currentRank || 1)} / ${cn(gridSearch.candidateCount || 0)} ｜ 最优参数 ${escapeHtml(gridSearch.bestLabel || '-')}</div>` : ''}
      ${validation?.windowCount > 1 ? `<div class="t-label mt-1">滚动窗口 ${cn(validation.windowCount || 0)} 组 ｜ 通过率 ${fmtPct(validation.passRatePct || 0, 0)} ｜ 平均样本外 ${cn(validation.averageOutQuality || 0)}</div>` : ''}
      ${scan ? `<div class="t-label mt-1">批量扫描：${cn(scan.successCount || 0)} / ${cn(scan.universeSize || 0)} ｜ 当前激活 ${cn(scan.activeCount || 0)} ｜ 平均综合分 ${fmt(scan.averageLabScore || 0, 1)}</div>` : ''}
      ${outputs ? `<div class="t-label mt-2"><b>最新输出</b><br>${outputs}</div>` : ''}
      ${validationWindows ? `<div class="t-label mt-2"><b>滚动窗口</b><br>${validationWindows}</div>` : ''}
      ${robustnessVariants ? `<div class="t-label mt-2"><b>参数扰动样本</b><br>${robustnessVariants}</div>` : ''}
      ${gridCandidates ? `<div class="t-label mt-2"><b>网格候选</b><br>${gridCandidates}</div>` : ''}
      ${activeSignals ? `<div class="t-label mt-2"><b>当前激活样本</b><br>${activeSignals}</div>` : ''}
      ${scanLeaders ? `<div class="t-label mt-2"><b>扫描领先样本</b><br>${scanLeaders}</div>` : ''}
      ${scanErrors ? `<div class="t-label mt-2"><b>扫描异常</b><br>${scanErrors}</div>` : ''}
      ${warnings ? `<div class="t-label mt-2"><b>执行提醒</b><br>${warnings}</div>` : ''}
    `;
  }

  function renderTrades(bt) {
    const el = document.getElementById('strategyLabTradeBox');
    if (!el) return;
    el.innerHTML = `${T.sectionHead('最近交易片段')}${(bt?.trades || []).map(i => T.tradeRow(i)).join('') || T.empty('暂无交易片段')}`;
  }

  function render(p) {
    AppState.set('strategyLabPayload', p || null);
    if (!p) { const st = document.getElementById('strategyLabStatus'); if (st) st.textContent = '策略实验室暂无数据'; return; }
    syncReplayInput(p?.replayContext?.asOfDate || '');
    const pill = document.getElementById('strategyLabModePill');
    if (pill) pill.textContent = marketModeLabel(p.mode || AppState.mode());
    if (!(p.backtests || []).some(i => i.id === AppState.get('strategyLabFocus')))
      AppState.set('strategyLabFocus', p.backtests?.[0]?.id || null);
    const bt = active();
    renderHero(p); renderCards(p); renderValue(p); renderDetail(bt);
    renderOps(p); renderTdx(p); renderTrades(bt);
    Charts.renderEquity(bt); Charts.renderScoreChart(p.backtests);
    if (Charts.resizeAll) requestAnimationFrame(() => Charts.resizeAll());
  }

  function focus(id) {
    AppState.set('strategyLabFocus', id);
    const p = AppState.get('strategyLabPayload');
    if (p) render(p);
  }

  async function load(force = false) {
    const asOf = currentReplayAsOf();
    const st = document.getElementById('strategyLabStatus');
    if (st) st.textContent = `${marketModeLabel(AppState.mode())} 策略实验室加载中${asOf ? ` ｜ 历史 ${asOf}` : ''}...`;
    try {
      const j = await API.strategyLabSummary(AppState.mode(), force, asOf);
      if (!j.ok) { if (st) st.textContent = `加载失败：${j.error}`; return; }
      render(j.strategyLab);
      if (st) st.textContent = `${marketModeLabel(AppState.mode())} ｜ ${j.strategyLab?.strategyCount || 0} 套策略 ｜ 截至 ${j.strategyLab?.asOf || '-'}${j.strategyLab?.replayContext?.enabled ? ` ｜ 历史回放 ${j.strategyLab.replayContext.asOfDate}` : ' ｜ 实时'}`;
    } catch (e) { if (st) st.textContent = `加载失败：${e.message}`; }
  }

  async function runTdx() {
    const statusEl = document.getElementById('strategyLabTdxStatus');
    const name = document.getElementById('strategyTdxName')?.value.trim() || '';
    const symbol = document.getElementById('strategyTdxSymbol')?.value.trim() || '';
    const formula = document.getElementById('strategyTdxFormula')?.value.trim() || '';
    const scanLimit = Number(document.getElementById('strategyTdxScanLimit')?.value || 12);
    const scanSource = document.getElementById('strategyTdxScanSource')?.value || 'mode';
    const asOf = currentReplayAsOf();
    if (!symbol) { Toast.show('请输入通达信代码', true); return; }
    if (!formula) { Toast.show('请输入通达信公式', true); return; }
    if (statusEl) statusEl.textContent = `通达信公式运行中${asOf ? ` ｜ 历史 ${asOf}` : ''}...`;
    try {
      const j = await API.saveStrategyTdx(AppState.mode(), { name, symbol, formula, enabled: true, scanLimit, scanEnabled: true, scanSource, asOf });
      if (!j.ok) {
        if (statusEl) statusEl.textContent = `运行失败：${j.error}`;
        Toast.show(`运行失败：${j.error}`, true);
        return;
      }
      render(j.strategyLab);
      Toast.show(`通达信公式已接入策略实验室${asOf ? `（历史 ${asOf}）` : ''}并完成批量扫描`);
    } catch (e) {
      if (statusEl) statusEl.textContent = `运行失败：${e.message}`;
      Toast.show(`运行失败：${e.message}`, true);
    }
  }

  async function syncTdx() {
    const statusEl = document.getElementById('strategyLabTdxStatus');
    const asOf = currentReplayAsOf();
    if (asOf) {
      if (statusEl) statusEl.textContent = `历史回放 ${asOf} 不支持同步到通达信`;
      Toast.show('历史回放模式下不支持同步到通达信', true);
      return;
    }
    if (statusEl) statusEl.textContent = '通达信同步中...';
    try {
      const j = await API.syncStrategyTdx(AppState.mode());
      if (!j.ok) {
        if (statusEl) statusEl.textContent = `同步失败：${j.error}`;
        Toast.show(`同步失败：${j.error}`, true);
        return;
      }
      render(j.strategyLab);
      if (statusEl) statusEl.textContent = `已同步到通达信 ｜ ${j.result?.format || '-'} ｜ ${cn(j.result?.count || 0)} 条`;
      Toast.show(`通达信已同步 ${cn(j.result?.count || 0)} 条公式信号`);
    } catch (e) {
      if (statusEl) statusEl.textContent = `同步失败：${e.message}`;
      Toast.show(`同步失败：${e.message}`, true);
    }
  }

  async function clearTdx() {
    const statusEl = document.getElementById('strategyLabTdxStatus');
    const asOf = currentReplayAsOf();
    if (statusEl) statusEl.textContent = '清除中...';
    try {
      const j = await API.clearStrategyTdx(AppState.mode(), asOf);
      if (!j.ok) {
        if (statusEl) statusEl.textContent = `清除失败：${j.error}`;
        Toast.show(`清除失败：${j.error}`, true);
        return;
      }
      render(j.strategyLab);
      Toast.show(`通达信公式已清除${asOf ? `（历史 ${asOf}）` : ''}`);
    } catch (e) {
      if (statusEl) statusEl.textContent = `清除失败：${e.message}`;
      Toast.show(`清除失败：${e.message}`, true);
    }
  }

  async function exportPack() {
    try {
      const asOf = currentReplayAsOf();
      const j = await API.exportStrategyPack(AppState.mode(), asOf);
      if (j.ok) Toast.show('研究包已导出');
      else Toast.show(`导出失败：${j.error}`, true);
    } catch (e) { Toast.show(`导出失败：${e.message}`, true); }
  }

  async function clearReplay() {
    syncReplayInput('');
    await load(true);
  }

  return { load, focus, render, exportPack, runTdx, syncTdx, clearTdx, clearReplay };
})();
