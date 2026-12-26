/* ═══════════════════════════════════════════════════════════════
   OpenClaw Terminal · OpenClaw Console Module v2.0
   MCP control panel, settings, status, and agent rendering
   ═══════════════════════════════════════════════════════════════ */

const OpenClaw = (() => {
  function syncLocalState(payload) {
    const detection = payload?.localDetection || payload?.detection || payload?.openclaw?.settings?.lastLocalDetection || null;
    const connect = payload?.localConnect || payload?.access || payload?.openclaw?.settings?.lastLocalConnect || null;
    if (detection) AppState.set('openClawLocalDetectionCache', detection);
    if (connect) AppState.set('openClawLocalConnectCache', connect);
  }

  function syncBrainState(payload) {
    const brainStatus = payload?.brainStatus || payload?.openclaw?.brain?.lastStatus || null;
    const decision = payload?.decision || payload?.brainDecision || payload?.openclaw?.brain?.lastDecision || null;
    const autopilot = payload?.autopilot || payload?.brainAutopilot || payload?.openclaw?.brain?.autopilot || null;
    const localDetection = payload?.localModelDetection || payload?.openclaw?.brain?.lastLocalDetection || null;
    const localConnect = payload?.localModelConnect || payload?.openclaw?.brain?.lastLocalConnect || null;
    if (brainStatus) AppState.set('openClawBrainStatusCache', brainStatus);
    if (decision) AppState.set('openClawBrainDecisionCache', decision);
    if (autopilot) AppState.set('openClawBrainAutopilotCache', autopilot);
    if (localDetection) AppState.set('openClawBrainLocalDetectionCache', localDetection);
    if (localConnect) AppState.set('openClawBrainLocalConnectCache', localConnect);
  }

  function localLevelLabel(level = '') {
    const map = {
      full: '可完全接入',
      partial: '部分接入',
      detected: '已识别待接入',
      failed: '接入失败',
      missing: '未识别'
    };
    return map[String(level || '').trim().toLowerCase()] || '未知';
  }

  function renderLocalSection() {
    const detection = AppState.get('openClawLocalDetectionCache');
    const connect = AppState.get('openClawLocalConnectCache');
    if (!detection && !connect) {
      return `<div class="t-card--mini mt-2">${T.sectionHead('🖥 本机 OpenClaw 自动识别')}<span class="t-label">可自动识别当前机器上的 Python、bridge、任务注册表、技能目录和 TongDaXin block 路径。</span></div>`;
    }
    const taskReadyCount = Array.isArray(detection?.tasks) ? detection.tasks.filter(item => item.ready).length : 0;
    const taskCount = Array.isArray(detection?.tasks) ? detection.tasks.length : 0;
    const availableSkills = Array.isArray(detection?.availableSkills) ? detection.availableSkills.length : 0;
    const expectedSkills = Array.isArray(detection?.expectedSkills) ? detection.expectedSkills.length : 0;
    const missingRequirements = Array.isArray(detection?.missingRequirements) ? detection.missingRequirements : [];
    const nextActions = [...(Array.isArray(detection?.nextActions) ? detection.nextActions : []), ...(Array.isArray(connect?.nextActions) ? connect.nextActions : [])];
    const uniqueActions = [...new Set(nextActions.filter(Boolean))];
    const gateRows = Object.entries(connect?.gates || {}).map(([name, item]) => `<div class="mt-1"><b>${escapeHtml(name)}</b> ${T.chip(item?.ok ? 'ok' : 'error')}<br><span class="t-label">${escapeHtml(item?.detail || '-')}</span></div>`).join('');
    return `
      <div class="t-card--mini mt-2">
        ${T.sectionHead('🖥 本机 OpenClaw 自动识别')}
        识别结果：${T.chip(localLevelLabel(detection?.level || 'missing'))}
        ${connect ? ` ｜ 接入闭环：${T.chip(localLevelLabel(connect?.overall || 'partial'))}` : ''}
        <div class="t-label mt-1">工作目录：${escapeHtml(detection?.rootDir?.path || '-')}</div>
        <div class="t-label">Python：${escapeHtml(detection?.python?.probe?.executable || detection?.python?.configuredPath || '-')} ${detection?.python?.probe?.version ? `｜ ${escapeHtml(detection.python.probe.version)}` : ''}</div>
        <div class="t-label">任务 ${cn(taskReadyCount)}/${cn(taskCount)} ｜ 技能 ${cn(availableSkills)}/${cn(expectedSkills)} ｜ TongDaXin ${T.chip(detection?.tdxBlockPath?.exists ? 'ok' : 'missing')}</div>
        <div class="t-label">block 路径：${escapeHtml(detection?.tdxBlockPath?.path || '未识别')}</div>
        ${missingRequirements.length ? `<div class="mt-2"><b>缺项</b>${missingRequirements.map(item => `<div class="t-label mt-1">• ${escapeHtml(item)}</div>`).join('')}</div>` : '<div class="mt-2"><span class="t-label">本机桥接栈已识别完成。</span></div>'}
        ${gateRows ? `<div class="mt-2"><b>接入闭环</b>${gateRows}</div>` : ''}
        ${uniqueActions.length ? `<div class="mt-2"><b>下一步</b>${uniqueActions.slice(0, 8).map(item => `<div class="t-label mt-1">• ${escapeHtml(item)}</div>`).join('')}</div>` : ''}
      </div>`;
  }

  function syncControlState(payload) {
    const openclaw = payload?.openclaw || {};
    const exchange = String(openclaw.filingsExchange || '').trim().toUpperCase();
    if (exchange) {
      const exchangeEl = document.getElementById('openclawExchange');
      if (exchangeEl) exchangeEl.value = exchange;
    }
    const sourceMode = String(openclaw.newsSourceMode || payload?.headlines?.source_mode || '').trim().toLowerCase();
    if (sourceMode) {
      const sourceModeEl = document.getElementById('openclawNewsSourceMode');
      if (sourceModeEl) sourceModeEl.value = sourceMode;
    }
  }

  function setStatus(text, isErr = false) {
    const el = document.getElementById('openclawActionStatus');
    if (!el) return;
    el.textContent = text || 'OpenClaw 状态：待命';
    el.style.color = isErr ? '#fca5a5' : '#8fa2c2';
  }

  function signedDelta(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '-';
    return `${n >= 0 ? '+' : ''}${n.toFixed(0)}`;
  }

  function renderBrainEnvironment(env, title = '环境门槛') {
    if (!env || typeof env !== 'object') return '';
    return `
      <div class="mt-2">
        <b>${escapeHtml(title)}</b> ${T.chip(env.badge || env.regime || 'unknown')}
        <br><span class="t-label">${escapeHtml(env.regime || '-')} ｜ 修正 ${escapeHtml(signedDelta(env.combinedDelta || 0))}</span>
        <br><span class="t-label">${escapeHtml(env.guidance || env.summary || '-')}</span>
      </div>`;
  }

  function renderStatusBox(payload) {
    const box = document.getElementById('openclawStatusBox');
    if (!box) return;
    const status = payload?.status || {}, health = payload?.health || payload?.openclaw?.ops?.lastHealth || {};
    const servers = status.servers || {};
    const rows = Object.entries(servers).map(([name, info]) => {
      const probe = health?.servers?.[name] || {};
      const tools = (probe.tools || info.tools || []).join('、') || '无';
      return T.serverRow({ name, status: probe.status || (info.ok ? 'ok' : 'down'), latency: probe.latency_ms, tools });
    }).join('');
    const last = payload?.openclaw?.bridge || {};
    box.innerHTML = `
      ${T.sectionHead('🧠 MCP 运行状态')}
      Provider：${escapeHtml(status.provider || '-')}<br>
      Python：${escapeHtml(payload.python || '-')}<br>
      总体：${T.chip(health.overall_status || 'idle')} ｜ Server ${cn(health.summary?.healthy_servers || 0)}/${cn(health.summary?.total_servers || 0)}<br>
      上次动作：${escapeHtml(last.lastAction || '-')} ｜ 状态：${escapeHtml(last.lastStatus || '-')}<br>
      <span class="t-label">最近错误：${escapeHtml(last.lastError || '无')}</span>
      <div class="mt-2">${rows || T.empty('暂无 server 信息')}</div>`;
  }

  function renderHealthBox(health) {
    const box = document.getElementById('openclawHealthBox');
    if (!box) return;
    const datasets = health?.data_health?.datasets || {};
    const rows = Object.values(datasets).map(i => `<div class="mt-2"><b>${escapeHtml(i.name || '-')}</b> ${T.chip(i.status || 'missing')}<br><span class="t-label">age ${escapeHtml(formatAge(i.age_seconds))} ｜ last ${escapeHtml(i.last_at || '-')} ｜ ${escapeHtml(i.detail || '-')}</span></div>`).join('');
    box.innerHTML = `${T.sectionHead('🛰 健康概览')}检查时间：${escapeHtml(health?.checked_at || '-')}<br>数据新鲜度：${cn(health?.summary?.fresh_datasets || 0)}/${cn(health?.summary?.total_datasets || 0)} ｜ 失败 skills ${cn(health?.summary?.failing_skills || 0)}<div class="mt-2">${rows || T.empty('暂无数据健康信息')}</div>`;
  }

  function renderSkillsBox(health) {
    const box = document.getElementById('openclawSkillsBox');
    if (!box) return;
    const items = health?.skills?.items || {};
    const rows = Object.values(items).map(i => `<div class="mt-2"><b>${escapeHtml(i.name || '-')}</b> ${T.chip(i.status || 'idle')}<br><span class="t-label">run ${cn(i.run_count || 0)} ｜ fail ${cn(i.fail_count || 0)} ｜ age ${escapeHtml(formatAge(i.age_seconds))}</span><br><span class="t-label">last ${escapeHtml(i.last_run_at || '-')} ${i.duration_ms != null ? `｜ ${fmt(i.duration_ms, 0)}ms` : ''}</span>${i.error ? `<br><span class="t-label" style="color:#fca5a5">error: ${escapeHtml(i.error)}</span>` : ''}</div>`).join('');
    box.innerHTML = `${T.sectionHead('🧩 Skills 状态')}active ${cn(health?.summary?.active_skills || 0)} / total ${cn(health?.summary?.total_skills || 0)}<div class="scroll-y mt-2">${rows || T.empty('暂无 skill 记录')}</div>`;
  }

  function renderProviderBox(health) {
    const box = document.getElementById('openclawProviderBox');
    if (!box) return;
    const r = health?.provider_readiness || {};
    const capLabels = { quotes_live:'实时行情', cn_sectors_live:'中国板块', cn_trends_live:'中国趋势', apac_sectors_full:'APAC 板块矩阵', apac_trends_full:'APAC 趋势引擎', news_pipeline_live:'新闻管线', news_browser_search:'浏览器新闻搜索', filings_pipeline_live:'公告管线' };
    const credLabels = { env_file:'.env', tushare:'Tushare', finnhub:'Finnhub', alpha_vantage:'Alpha Vantage', news_feeds:'News feeds', browser_news:'Browser news', filings_feeds:'Filings feeds', symbol_map:'Symbol map' };
    const caps = Object.entries(r.capabilities || {}).map(([k, i]) => `<div class="t-card--mini" style="text-align:center"><span class="t-label">${escapeHtml(capLabels[k] || k)}</span><div class="mt-1">${T.chip(i?.status || 'unknown')}</div><span class="t-label mt-1" style="display:block">${escapeHtml(i?.detail || '-')}</span></div>`).join('');
    const creds = Object.entries(r.credentials || {}).map(([k, i]) => `<div class="mt-2"><b>${escapeHtml(credLabels[k] || k)}</b> ${T.chip(i?.status || 'missing')}<br><span class="t-label">${escapeHtml(i?.detail || '-')}</span></div>`).join('');
    const actions = (r.next_actions || []).map(i => `<div class="t-label mt-1">• ${escapeHtml(i)}</div>`).join('');
    box.innerHTML = `${T.sectionHead('🔌 官方直连接入诊断')}模式：${T.chip(r.mode_status || r.mode || 'unknown')} ｜ provider ${escapeHtml(formatProviderLabel(r.mode || '-'))} ｜ 新闻源 ${escapeHtml(r.news_source_mode || 'hybrid')} ｜ .env ${T.chip(r.env_file_exists ? 'configured' : 'missing')}<div class="g-4 mt-2">${caps || T.empty('暂无能力诊断')}</div><div class="g-2 mt-2"><div><b>配置项</b><div class="scroll-y mt-1">${creds || T.empty('暂无')}</div></div><div><b>运行时覆盖</b><div class="scroll-y mt-1">${T.empty('等待 overview')}</div></div></div><div class="mt-2"><b>下一步</b>${actions || '<span class="t-label">当前接入项已满足基础要求</span>'}</div>`;
  }

  function renderSettingsBox(settings) {
    const box = document.getElementById('openclawSettingsBox');
    if (!box) return;
    box.innerHTML = `
      ${T.sectionHead('旧版接入配置 · 只读')}
      <div class="t-label">Provider：${escapeHtml(settings?.provider || '未知')}。旧版配置写入、模型测试和自动执行已关闭。</div>
      ${renderLocalSection()}`;
  }

  function renderConnectivityBox(connectivity) {
    const box = document.getElementById('openclawConnectivityBox');
    if (!box) return;
    if (!connectivity) { box.textContent = '暂无历史连通性记录'; return; }
    const labels = { mcp:'MCP bridge', market:'Market overview', alltick:'AllTick WS', news:'News pipeline', ops:'Ops health' };
    const rows = Object.entries(connectivity.checks || {}).map(([k, i]) => `<div class="mt-2"><b>${escapeHtml(labels[k] || k)}</b> ${T.chip(i?.ok ? 'ok' : 'error')}<br><span class="t-label">${i?.error ? `error: ${escapeHtml(i.error)}` : '—'}</span></div>`).join('');
    box.innerHTML = `${T.sectionHead('🧪 连通性测试')}总体：${T.chip(connectivity.overall || 'unknown')} ｜ provider ${escapeHtml(formatProviderLabel(connectivity.provider || '-'))}<br><span class="t-label">tested ${escapeHtml(connectivity.testedAt || '-')} ｜ duration ${connectivity.durationMs == null ? '-' : `${cn(connectivity.durationMs)}ms`}</span><div class="mt-2">${rows || T.empty('暂无测试结果')}</div>`;
  }

  function renderAgentBox(agent) {
    const box = document.getElementById('openclawAgentBox');
    if (!box) return;
    if (!agent) { box.textContent = '暂无 Agent 历史记录'; return; }
    const steps = (agent.steps || []).map(s => `<div class="mt-2"><b>${escapeHtml(s.name || '-')}</b> ${T.chip(s.status || 'unknown')}<br><span class="t-label">${escapeHtml(s.detail || '-')}</span></div>`).join('');
    let extra = '';
    if (agent.task === 'idea-review' && agent.idea_review) {
      const ir = agent.idea_review;
      extra = `<div class="mt-2"><b>${escapeHtml(ir.symbol || '-')}</b> ｜ ${T.chip(ir.stance || 'unknown')} ｜ score ${cn(ir.score || 0)}<br><span class="t-label">${escapeHtml(ir.summary || '-')}</span>${(ir.actionPlan || []).map(i => `<div class="t-label mt-1">• ${escapeHtml(i)}</div>`).join('')}</div>`;
    }
    box.innerHTML = `${T.sectionHead('🤖 OpenClaw Agent')}任务：${escapeHtml(agent.task || '-')} ｜ 技能：${escapeHtml(agent.skill || '-')} ｜ ${T.chip(agent.status || 'unknown')}<br><span class="t-label">started ${escapeHtml(agent.startedAt || '-')} ｜ duration ${agent.durationMs == null ? '-' : `${cn(agent.durationMs)}ms`}</span><div class="mt-2">${escapeHtml(agent.summary || '暂无摘要')}</div>${extra}<div class="scroll-y mt-2">${steps || T.empty('暂无执行步骤')}</div>`;
  }

  function renderBrainBox(brainStatus) {
    const box = document.getElementById('openclawBrainBox');
    if (!box) return;
    const status = brainStatus || AppState.get('openClawBrainStatusCache');
    if (!status) {
      box.textContent = '暂无历史模型状态';
      return;
    }
    const requirements = Array.isArray(status.requirements) ? status.requirements : [];
    const actions = Array.isArray(status.allowedActionSpecs) ? status.allowedActionSpecs : [];
    const providerCheck = status.providerCheck || null;
    box.innerHTML = `
      ${T.sectionHead('🧠 旧版模型状态记录（已停用）')}
      状态：${T.chip(status.ready ? 'ready' : 'pending')} ｜ 角色 ${T.chip(status.roleLabel || status.role || '操作员')} ｜ provider ${escapeHtml(status.provider || 'mock')} ${status.model ? `｜ model ${escapeHtml(status.model)}` : ''}<br>
      <span class="t-label">base ${escapeHtml(status.baseUrl || '-')} ｜ autoExecute ${T.chip(status.autoExecute ? 'on' : 'off')} ｜ 动作 ${cn(actions.length)} 个 ｜ 最后状态 ${escapeHtml(status.lastStatusAt || '-')}</span>
      <div class="mt-2">${escapeHtml(status.summary || '暂无摘要')}</div>
      ${renderBrainEnvironment(status.environment, `当前环境（${status.environment?.modeLabel || status.environment?.mode || '-'})`)}
      ${providerCheck ? `<div class="mt-2"><b>连通性</b> ${T.chip(providerCheck.ok ? 'ok' : 'error')}<br><span class="t-label">${escapeHtml(providerCheck.detail || '-')}</span></div>` : ''}
      <div class="mt-2"><b>动作白名单</b>${actions.length ? actions.map(item => `<div class="t-label mt-1">• ${escapeHtml(item.name)} ｜ ${escapeHtml(item.description || '-')}</div>`).join('') : '<div class="t-label mt-1">暂无白名单动作</div>'}</div>
      <div class="mt-2"><b>待补项</b>${requirements.length ? requirements.map(item => `<div class="t-label mt-1">• ${escapeHtml(item)}</div>`).join('') : '<div class="t-label mt-1">无历史缺项。</div>'}</div>
      ${status.lastError ? `<div class="mt-2"><span class="t-label" style="color:#fca5a5">last error: ${escapeHtml(status.lastError)}</span></div>` : ''}`;
  }

  function renderBrainDecisionBox(decision) {
    const box = document.getElementById('openclawBrainDecisionBox');
    if (!box) return;
    const current = decision || AppState.get('openClawBrainDecisionCache');
    if (!current) {
      box.textContent = '暂无历史模型决策';
      return;
    }
    const actions = Array.isArray(current.actions) ? current.actions : [];
    const guards = Array.isArray(current.actionGuards) ? current.actionGuards : [];
    const execution = Array.isArray(current.execution) ? current.execution : [];
    const executionMap = new Map(execution.map(item => [item.name, item]));
    const guardMap = new Map(guards.map(item => [item.name, item]));
    box.innerHTML = `
      ${T.sectionHead('🎛 历史模型决策')}
      模式：${escapeHtml(current.mode || '-')} ｜ ${T.chip(current.stance || '观察')} ｜ priority ${T.chip(current.priority || 'medium')} ｜ execute ${T.chip(current.executeRequested ? 'on' : 'off')}<br>
      <span class="t-label">provider ${escapeHtml(current.provider || '-')} ${current.model ? `｜ ${escapeHtml(current.model)}` : ''} ｜ finished ${escapeHtml(current.finishedAt || '-')} ｜ ${current.durationMs == null ? '-' : `${cn(current.durationMs)}ms`}</span>
      <div class="mt-2"><b>摘要</b><div class="t-label mt-1">${escapeHtml(current.summary || '-')}</div></div>
      <div class="mt-2"><b>最终结论</b><div class="t-label mt-1">${escapeHtml(current.finalOpinion || '-')}</div></div>
      ${renderBrainEnvironment(current.environment, '本轮环境')}
      <div class="mt-2"><b>动作序列</b>${actions.length ? actions.map(item => {
        const result = executionMap.get(item.name);
        const guard = guardMap.get(item.name);
        const state = result
          ? (result.blocked ? 'blocked' : (result.ok ? 'ok' : 'error'))
          : (guard?.status || 'plan');
        const detail = result?.detail || guard?.detail || '';
        return `<div class="mt-1"><b>${escapeHtml(item.name)}</b> ${T.chip(state)}<br><span class="t-label">${escapeHtml(item.reason || '-')}</span>${detail ? `<br><span class="t-label">${escapeHtml(detail)}</span>` : ''}</div>`;
      }).join('') : '<div class="t-label mt-1">本轮没有必要动作。</div>'}</div>`;
  }

  function renderBrainAutopilotBox(autopilot) {
    const box = document.getElementById('openclawBrainAutopilotBox');
    if (!box) return;
    const current = autopilot || AppState.get('openClawBrainAutopilotCache');
    if (!current) {
      box.textContent = '暂无历史轮询记录';
      return;
    }
    const runtime = current.runtimeModeLabel || current.runtimeMode || current.modeLabel || current.mode || '-';
    box.innerHTML = `
      ${T.sectionHead('旧版模型轮询历史（已停用）')}
      状态：${T.chip(current.status || 'stopped')} ｜ 模式 ${escapeHtml(current.modeLabel || current.mode || '-')} ｜ 实际运行 ${escapeHtml(runtime)}<br>
      <span class="t-label">interval ${cn(current.intervalSec || 180)}s ｜ ${current.marketHoursOnly === false ? '全天' : '仅盘中'} ｜ execute ${T.chip(current.execute ? 'on' : 'off')}</span>
      ${renderBrainEnvironment(current.environment, '调度环境')}
      <div class="mt-2"><b>本轮目标</b><div class="t-label mt-1">${escapeHtml(current.objective || '未指定')}</div></div>
      ${current.symbol ? `<div class="t-label mt-1">symbol: ${escapeHtml(current.symbol)}</div>` : ''}
      ${current.query ? `<div class="t-label mt-1">query: ${escapeHtml(current.query)}</div>` : ''}
      <div class="t-label mt-1">执行门槛：${escapeHtml(current.executeGate || '按动作白名单执行')}</div>
      <div class="mt-2"><b>最近结果</b><div class="t-label mt-1">${escapeHtml(current.lastDecisionSummary || current.lastSkippedReason || '暂无')}</div></div>
      ${current.lastError ? `<div class="mt-2"><span class="t-label" style="color:#fca5a5">last error: ${escapeHtml(current.lastError)}</span></div>` : ''}
      <div class="t-label mt-1">last run ${escapeHtml(current.lastRunAt || '-')} ｜ trigger ${escapeHtml(current.lastTrigger || '-')}</div>`;
  }

  function renderMarketBox(snapshot) {
    const box = document.getElementById('openclawMarketBox');
    if (!box) return;
    if (!snapshot?.quotes?.length) { box.textContent = 'APAC 市场快照待生成...'; return; }
    const quotes = snapshot.quotes.map(x => T.metric(x.display_name || x.symbol, `<span class="${(x.change_percent||0)>=0?'up':'down'}">${fmt(x.change_percent)}%</span><br><span class="t-label">${fmt(x.price)} ${escapeHtml(x.currency || '')}</span>`)).join('');
    box.innerHTML = `${T.sectionHead('🌏 APAC 市场快照')}区域：${escapeHtml(snapshot.region || 'apac')} ｜ ${T.chip(snapshot.coverage || 'unknown')} ｜ 上涨 ${cn(snapshot.advancers || 0)} ｜ 下跌 ${cn(snapshot.decliners || 0)}<div class="g-4 mt-2">${quotes}</div>`;
  }

  function renderTrendBox(trends) {
    const box = document.getElementById('openclawTrendBox');
    if (!box) return;
    const signals = trends?.signals || [];
    if (!signals.length) { box.textContent = '趋势引擎待生成...'; return; }
    box.innerHTML = `${T.sectionHead('📈 趋势引擎')}${T.chip(trends.coverage || 'unknown')} ｜ 最强：${escapeHtml(trends?.strongest?.market_name || '-')} ｜ 最弱：${escapeHtml(trends?.weakest?.market_name || '-')}<div class="scroll-y mt-2">${signals.map(i => `<div style="margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid #20304f"><b>${escapeHtml(i.market_name || '-')}</b> ${T.chip(i.direction || 'unknown')} ${T.chip(i.regime || 'unknown')}<br><span class="t-label">breadth ${cn(i.breadth)} ｜ momentum ${cn(i.momentum)} ｜ vol ${i.volume_ratio == null ? '-' : fmt(i.volume_ratio, 2)}x</span><br><span class="t-label">${escapeHtml(i.narrative || '-')}</span></div>`).join('')}</div>`;
  }

  function renderSectorBox(sectors) {
    const box = document.getElementById('openclawSectorBox');
    if (!box) return;
    const boards = sectors?.boards || [];
    if (!boards.length) { box.textContent = 'APAC 板块热区待生成...'; return; }
    box.innerHTML = `${T.sectionHead('🧱 APAC 板块热区')}${T.chip(sectors.coverage || 'unknown')} ｜ board ${cn(sectors.board_count || boards.length)}<div class="scroll-y mt-2">${boards.map(b => `<div class="mb-2"><b>${escapeHtml(b.market_name || '-')}</b><div class="g-4 mt-1">${(b.sectors || []).map(s => T.heatCell({ name: s.name, changePct: s.change_percent, turnover: s.turnover_bn, leader: (s.leaders || []).slice(0, 2).join(' / ') })).join('')}</div></div>`).join('')}</div>`;
  }

  function renderNewsBox(headlines) {
    const box = document.getElementById('openclawNewsBox');
    if (!box) return;
    const list = headlines?.headlines || [];
    if (!list.length) { box.textContent = 'APAC 新闻流待生成...'; return; }
    const modeLabel = headlines?.source_mode ? ` ｜ 模式 ${escapeHtml(headlines.source_mode)}` : '';
    box.innerHTML = `${T.sectionHead('📰 OpenClaw 新闻流', `共 ${cn(headlines.count || list.length)} 条${modeLabel}`)}${list.slice(0, 6).map(i => `<div class="mb-2"><b>${escapeHtml(i.headline || i.title || '未命名')}</b><br><span class="t-label">${escapeHtml(i.source || '未知来源')} ｜ ${escapeHtml(i.summary || '暂无摘要')}</span></div>`).join('')}`;
  }

  function renderReportBox(pkg) {
    const box = document.getElementById('openclawReportBox');
    if (!box) return;
    const report = pkg?.report || pkg?.package?.report;
    const quality = pkg?.quality || pkg?.package?.quality;
    if (!report) { box.textContent = '亚太收评待生成...'; return; }
    box.innerHTML = `${T.sectionHead('📝 亚太收评')}${escapeHtml(report.title || '-')} ｜ 质检 ${fmt(quality?.score || 0, 1)} 分<div class="scroll-y mt-2">${nl2br(report.markdown || '')}</div>`;
  }

  function renderStreamBox(payload) {
    const box = document.getElementById('openclawStreamBox');
    if (!box) return;
    const stream = payload?.openclaw?.stream || {};
    const meta = AppState.get('openClawStreamMeta');
    box.innerHTML = `${T.sectionHead('📡 实时流状态')}连接：${T.chip(meta.connected ? 'ok' : 'down')} ｜ 间隔 ${cn(stream.intervalMs || 500)}ms<br><span class="t-label">last event ${escapeHtml(meta.lastEventAt || stream.lastEventAt || '-')}</span><br><span class="t-label">subscribers ${cn(stream.subscribers || 0)}</span>${meta.error ? `<div class="t-label mt-1">error: ${escapeHtml(meta.error)}</div>` : ''}`;
  }

  /* ── Apply full payload ─────────────────────────────────────── */
  function applyPayload(payload) {
    if (!payload) return;
    syncControlState(payload);
    syncLocalState(payload);
    syncBrainState(payload);
    if (payload.settings) renderSettingsBox(payload.settings);
    if (payload.status || payload.health) renderStatusBox(payload);
    const health = payload.health || payload?.openclaw?.ops?.lastHealth;
    if (health) { renderHealthBox(health); renderProviderBox(health); renderSkillsBox(health); }
    renderAgentBox(payload.agent || payload.openclaw?.agent?.lastResult || null);
    renderBrainBox(payload.brainStatus || payload?.openclaw?.brain?.lastStatus || null);
    renderBrainDecisionBox(payload.decision || payload?.openclaw?.brain?.lastDecision || null);
    renderBrainAutopilotBox(payload.autopilot || payload?.openclaw?.brain?.autopilot || null);
    renderConnectivityBox(payload.connectivity || payload.openclaw?.settings?.lastConnectivityTest || null);
    const overview = payload.openclaw?.lastMarketOverview || payload.overview || payload.market_overview || null;
    if (overview?.snapshot || payload.snapshot) renderMarketBox(overview?.snapshot || payload.snapshot);
    if (overview?.sectors) renderSectorBox(overview.sectors);
    if (overview?.trends) renderTrendBox(overview.trends);
    if (payload.headlines || payload.openclaw?.lastHeadlines) renderNewsBox(payload.headlines || payload.openclaw.lastHeadlines);
    if (payload.package || payload.openclaw?.lastClosePackage) renderReportBox(payload.package || payload.openclaw.lastClosePackage);
    renderStreamBox(payload);
  }

  /* ── Actions ────────────────────────────────────────────────── */
  async function loadStatus(opts = {}) {
    if (!opts.silent) setStatus('OpenClaw：检查 MCP 状态中...');
    const j = await API.openclawStatus();
    if (!j.ok) { if (!opts.silent) setStatus(`状态失败：${j.error}`, true); return; }
    applyPayload(j);
    if (!opts.silent) setStatus('OpenClaw：MCP 状态正常');
  }

  async function loadSettings(opts = {}) {
    if (!opts.silent) setStatus('读取配置中...');
    const j = await API.openclawSettings();
    if (!j.ok) { if (!opts.silent) setStatus(`配置读取失败：${j.error}`, true); return; }
    applyPayload(j);
    if (!opts.silent) setStatus('配置已载入');
  }

  async function runSnapshot() {
    setStatus('拉取 APAC 快照中...');
    const j = await API.openclawSnapshot({ region: 'apac' });
    if (!j.ok) { setStatus(`快照失败：${j.error}`, true); return; }
    applyPayload(j);
    setStatus('APAC 快照更新完成');
  }

  async function runHeadlines() {
    setStatus('拉取新闻流...');
    const exchange = document.getElementById('openclawExchange')?.value || 'HKEX';
    const query = document.getElementById('openclawQuery')?.value || '';
    const sourceMode = document.getElementById('openclawNewsSourceMode')?.value || 'hybrid';
    const j = await API.openclawHeadlines({ region: 'apac', limit: 14, exchange, query, sourceMode });
    if (!j.ok) { setStatus(`新闻拉取失败：${j.error}`, true); return; }
    applyPayload(j);
    setStatus(`新闻流已更新（${sourceMode}）`);
  }

  async function runClosePackage() {
    setStatus('生成收评并同步...');
    const houseView = document.getElementById('openclawHouseView')?.value || '';
    const sourceMode = document.getElementById('openclawNewsSourceMode')?.value || 'hybrid';
    const j = await API.openclawClosePackage({ houseView, sourceMode });
    if (!j.ok) { setStatus(`收评失败：${j.error}`, true); return; }
    applyPayload(j);
    setStatus('收评已生成并同步到前端');
  }

  return {
    applyPayload, loadStatus, loadSettings, runSnapshot, runHeadlines, runClosePackage
  };
})();
