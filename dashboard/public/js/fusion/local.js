(function () {
  'use strict';

  const has = (ctx, feature) => ctx.health?.features?.includes(feature) === true;
  function navItems(ctx) {
    if (ctx.offline) return [];
    const items = [];
    if (has(ctx, 'market-data-center'))
      items.push(['quality', '行情质量', '行情', 'market', '历史池缺口与本地目录快照']);
    if (has(ctx, 'research'))
      items.push(['intel', '情报与 AI', '情报', 'research', '研究观点、行情来源与证据有效期']);
    if (has(ctx, 'autonomous-paper-v1') || has(ctx, 'goal-mandate-v1'))
      items.push(['accounts', '模拟账户', '模拟', 'shield', '目标任务、授权额度、委托与风控']);
    items.push(['system', '系统状态', '系统', 'gear', 'Bridge、数据模式与模型验证']);
    items[0][5] = '本机记录';
    return items;
  }

  function create(ctx, read, drawer) {
    const { esc, fmt, pct, fact, grid, row, action, years } = window.FusionUI;
    const titles = new Map(navItems(ctx).map(([key, title]) => [key, title]));
    const supports = key => titles.has(key);
    const mode = ctx.health?.dataMode;
    const origin = mode === 'demo' ? '演示数据' : mode === 'live' ? '本机记录' : '本机未连接';
    const autopilot = '/api/v5/autopilot';
    const mandates = '/api/v5/mandates';
    const hasAuto = has(ctx, 'autonomous-paper-v1'), hasMandates = has(ctx, 'goal-mandate-v1');
    const market = '/api/market-data/';
    const evidenceRoot = '/api/decision/manage/evidence';
    const safeId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
    const requests = new Map();
    const list = value => Array.isArray(value) ? value : [];
    const text = value => value == null || value === '' ? '—' : String(value);
    const stamp = value => {
      if (value == null || !Number.isFinite(new Date(value).getTime())) return '—';
      return new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
    };
    const facts = pairs => `<dl class="localFacts">${pairs.map(([label, v]) => fact(label, esc(text(v)))).join('')}</dl>`;
    const note = (message, warn = false) => `<p class="note${warn ? ' warn' : ''}">${esc(message)}</p>`;
    const slot = name => `<div id="local-${name}" aria-live="polite"></div>`;
    const area = name => drawer.querySelector('#local-' + name);
    const link = (href, title) => `<a class="subtle" href="${href}">${title} →</a>`;
    const record = (i, title, hint) => `<button class="localPick" data-record="${i}" aria-pressed="false">
      <b>${esc(title)}</b><small>${esc(hint)}</small></button>`;
    const localResearch = link('/workbench.html#openclaw', '打开经典工作台的 AI 研究表单');
    const dataList = data => {
      if (!Array.isArray(data.items)) throw Error('invalid list');
      return data.items;
    };

    function leave() {
      for (const task of requests.values()) task.abort();
      requests.clear();
    }

    // Each section owns its request. Changing one selection keeps the other sections and their focus intact.
    async function load(name, label, endpoint, render, after) {
      requests.get(name)?.abort();
      const node = area(name), task = new AbortController();
      requests.set(name, task);
      node.innerHTML = note('正在读取' + label + '…');
      try {
        const data = await read(endpoint, AbortSignal.any([task.signal, AbortSignal.timeout(10000)]));
        if (task.signal.aborted) return;
        if (data.dataMode && data.dataMode !== mode) throw Error('mode mismatch');
        node.innerHTML = render(data);
        after?.(data);
      } catch {
        if (!task.signal.aborted) node.innerHTML = note(label + '读取失败，请关闭后重新打开。', true);
      } finally {
        if (requests.get(name) === task) requests.delete(name);
      }
    }

    function picker(name, items, show) {
      const parent = area(name);
      parent.onclick = event => {
        const button = event.target.closest('[data-record]');
        if (!button || !parent.contains(button)) return;
        parent.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
        button.setAttribute('aria-pressed', 'true');
        show(items[Number(button.dataset.record)], button);
      };
    }

    function scheduleNote() {
      const policy = ctx.health?.fusionPolicy;
      if (policy?.backgroundScheduling === true && policy.scheduledDesks?.includes('autopilot'))
        return note('仅模拟托管开启定时检查。交易日北京时间 18:30 后按账户授权和行情条件运行，独立目标、收益验证和其他调度均关闭。');
      if (policy?.backgroundScheduling === false)
        return note('本实例已关闭后台定时推进。账户状态和定时授权不代表正在执行。');
      return '';
    }

    function popup(key) {
      if (!supports(key)) return null;
      const content = {
        quality: () => historyQuality() + '<h3>行情中心</h3>' + slot('market') +
          slot('catalog') + slot('instrument') + link('/workbench.html#market-data', '打开行情数据中心'),
        intel: () => note('模型观点不是事实，未独立核验。证据有效不代表可信，不执行交易。', true) +
          slot('research') + localResearch,
        accounts: () => scheduleNote() + note('各账本和调用额度相互独立。选择一项查看详情，变更须在对应专页确认。') +
          (hasAuto ? '<section aria-label="自动托管"><h3>自动托管</h3>' + slot('accounts') + slot('account') +
            link('/autopilot.html', '打开模拟托管专页') + '</section>' : '') +
          (hasMandates ? '<section aria-label="独立目标任务"><h3>独立目标任务</h3>' + slot('mandates') + slot('task') +
            link('/workbench.html#mandates', '打开目标任务专页') + '</section>' : ''),
        system: () => systemInfo() + '<h3>AI 模型</h3>' +
          (has(ctx, 'research') ? slot('model') + localResearch : note(ctx.health ? 'AI 研究未启用。' : '本机未连接。')),
      };
      return { title: titles.get(key), html: `<div class="localRead">
        <div class="row wrap"><span class="pill">${origin} · 只读</span><small>时间为北京时间 · 不自动刷新</small></div>
        ${content[key]()}</div>` };
    }

    function mount(key) {
      if (!supports(key)) return;
      if (key === 'accounts') {
        if (hasAuto) load('accounts', '模拟账户', autopilot, accounts);
        if (hasMandates) load('mandates', '独立目标任务', mandates, tasks);
      }
      if (key === 'intel') load('research', 'AI 研究', '/api/ai/research', research, joinEvidence);
      if (key === 'system' && has(ctx, 'research')) load('model', '模型状态', '/api/ai/status', modelStatus);
      if (key === 'quality') {
        load('market', '行情中心状态', market + 'status', marketStatus);
        catalog(0);
      }
    }

    function systemInfo() {
      if (!ctx.health) return note('本机未连接，无法获取能力声明。请检查本机服务后重新加载页面。', true);
      const { version, bridge, fusionPolicy } = ctx.health;
      const workers = list(bridge?.workers);
      const states = new Map([['running', '运行中'], ['starting', '启动中'], ['stopping', '停止中'], ['stopped', '已停止']]);
      const runtimePolicy = [];
      if (fusionPolicy?.readOnly === true) runtimePolicy.push(['操作权限', '独立演示只读 · 不调用模型']);
      if (fusionPolicy?.readOnly === false) runtimePolicy.push(['模拟决策模型', '按任务授权调用 · 不连接券商']);
      if (typeof fusionPolicy?.backgroundScheduling === 'boolean')
        runtimePolicy.push(['后台定时推进', fusionPolicy.backgroundScheduling ? '已开启' : '已关闭']);
      return facts([
        ['工作台版本', version], ['数据模式', mode === 'demo' ? '演示' : mode === 'live' ? '真实来源 · 非实时保证' : '未知'],
        ['Bridge（页面载入时）', states.get(bridge?.lifecycle) || bridge?.lifecycle || '未报告'],
        ['就绪进程 / 全部', workers.length ? workers.filter(w => w.ready === true).length + ' / ' + workers.length : '—'],
        ['行情中心', supports('quality') ? '已启用' : '未启用'], ['自动托管入口', hasAuto ? '可用' : '未启用'],
        ['独立目标任务入口', hasMandates ? '可用' : '未启用'],
        ...runtimePolicy,
        ['显示偏好', ctx.theme === 'dark' ? '深色' : '浅色'],
      ]) + scheduleNote() + (hasMandates ? link('/workbench.html#mandates', '查看目标账户') : '') +
        link('/workbench.html', '打开经典工作台');
    }

    function modelStatus(data) {
      const { enabled, configured, endpointHost, model, protocol, modelsCheckedAt, availableModels,
        lastError, busy, lastAttemptAt, lastSuccessAt, verified } = data;
      if (enabled === false) return note('模型未启用，不会产生推理请求。');
      if (configured !== true) return note('模型未配置完整，无法验证实际推理。');
      const listed = data.configuredModelListed ?? (Array.isArray(availableModels) ? availableModels.includes(model) : null);
      const catalog = modelsCheckedAt == null || typeof listed !== 'boolean' ? '尚未检查' :
        listed ? '已列出' : '返回列表中未见该模型';
      const success = verified === true && lastSuccessAt != null && lastSuccessAt >= (lastAttemptAt ?? 0);
      const attempt = busy ? '推理中，尚无结论' : lastError ? '推理验证失败' : success ? '推理已验证' : '推理未验证';
      const failure = lastError && !busy ? note([
        lastError.httpStatus ? 'HTTP ' + lastError.httpStatus : '', lastError.code, lastError.message, stamp(lastError.at)
      ].filter(Boolean).join(' · '), true) : '';
      return facts([
        ['配置', '已配置'], ['接口', protocol === 'responses' ? 'Responses' : protocol],
        ['配置模型', model], ['网关地址', endpointHost],
        ['模型目录', catalog], ['目录检查时间', stamp(modelsCheckedAt)],
        ['本次服务启动以来', attempt], ['最近尝试', stamp(lastAttemptAt)], ['上次研究验证通过', stamp(lastSuccessAt)],
      ]) + failure + note('目录列出不代表推理成功。模型身份为第三方网关报告，无法独立核实上游版本。');
    }

    function historyQuality() {
      const total = ctx.pool.windows.length;
      const coverage = rows => rows.length + ' / ' + total + ' 窗 · ' + pct(total ? 100 * rows.length / total : null);
      return `<h3>历史研究池 · ${esc(years[ctx.state.period])} · ${esc(ctx.pool.size)} 只</h3>` +
        facts([['主比较覆盖', coverage(ctx.stats.main)], ['三方共同可比', coverage(ctx.stats.common)]]) +
        action('gaps', '核对逐窗缺口与拒收原因');
    }

    function marketStatus(status) {
      if (status.enabled === false) {
        requests.get('catalog')?.abort();
        requests.get('instrument')?.abort();
        area('catalog').replaceChildren();
        area('instrument').replaceChildren();
        return note('行情中心未启用。');
      }
      if (status.enabled !== true) throw Error('missing market status');
      return facts([['本地目录', '已启用 · 只读缓存'], ['正在同步', fmt(status.metrics?.inFlight, 0)]]);
    }

    function catalog(offset) {
      const limit = 8;
      requests.get('instrument')?.abort();
      area('instrument').replaceChildren();
      load('catalog', '本地目录', market + 'catalog?' + new URLSearchParams({ mode: 'fusion', limit, offset }), data => {
        const items = dataList(data);
        if (!items.length) return note('暂无本地证券记录。');
        picker('catalog', items, instrument => {
          const { mode, symbol } = instrument;
          if (!['cn', 'hk', 'jp', 'kr'].includes(mode) || typeof symbol !== 'string' || !symbol || symbol.length > 32) {
            requests.get('instrument')?.abort();
            area('instrument').innerHTML = note('证券身份不匹配。', true);
            return;
          }
          const url = market + 'detail?' + new URLSearchParams({ mode, symbol });
          load('instrument', '行情快照', url, data =>
            data.instrument?.mode === mode && data.instrument?.symbol === symbol
              ? quoteDetail(data) : note('证券身份不匹配，未展示快照。', true));
        });
        const total = data.total;
        const buttons = items.map((item, i) =>
          record(i, text(item.symbol) + ' · ' + text(item.name), [item.mode, item.exchange].filter(Boolean).join(' / '))).join('');
        return `<div class="localList">${buttons}</div>
          <div class="flex localPages"><small>本地目录 ${offset + 1}–${offset + items.length} / ${fmt(total, 0)}</small>
          <button class="ctl" data-page="-1" ${offset ? '' : 'disabled'}>上一页</button>
          <button class="ctl" data-page="1" ${offset + items.length < total ? '' : 'disabled'}>下一页</button></div>`;
      }, () => {
        area('catalog').querySelectorAll('[data-page]').forEach(button => {
          button.onclick = () => catalog(offset + Number(button.dataset.page) * limit);
        });
      });
    }

    function quoteDetail({ instrument, quote, history, attempts }) {
      const freshness = new Map([['FRESH', '读取时 60 秒内'], ['STALE', '已过期'], ['DEMO', '演示数据']]);
      const failures = ['quote', 'history'].map(key => {
        const item = attempts?.[key];
        if (item?.ok !== false) return '';
        return note([key === 'quote' ? '报价拒收' : '日线拒收', stamp(item.at), item.code, item.message].filter(Boolean).join(' · '), true);
      });
      return `<h3>${esc(instrument.symbol)} · 本地快照</h3>` +
        (quote ? facts([
          ['报价', text(quote.price) + ' ' + text(quote.currency)], ['读取时状态', freshness.get(quote.freshness) || '未知'],
          ['报价来源', quote.source], ['来源时点', stamp(quote.capturedAt)],
        ]) : note('暂无成功报价。')) +
        (history ? facts([
          ['日线区间', text(history.startDate) + ' 至 ' + text(history.endDate)], ['日线条数', history.count],
          ['来源 / 价格口径', text(history.source) + ' / ' + text(history.priceBasis)], ['成交量缺失条数', history.missingVolumeCount],
        ]) : note('暂无成功日线快照。')) + failures.join('');
    }

    function research(data) {
      const entries = dataList(data);
      if (!entries.length) return note('暂无已保存的 AI 研究结果。');
      entries.sort((a, b) => (b.generatedAt ?? 0) - (a.generatedAt ?? 0));
      return slot('evidence') + entries.map((item, i) => {
        const { analysis, facts: source } = item;
        const quote = source?.quote, history = source?.history;
        const opinions = new Map([['OBSERVE', '观察'], ['RESEARCH_ENTRY', '研究建仓可能性'], ['RESEARCH_EXIT', '研究减仓可能性']]);
        const extra = [['支持论据', analysis?.bullCase], ['反向风险', analysis?.bearCase], ['失效条件', analysis?.invalidation]]
          .filter(([, values]) => list(values).length).map(([label, values]) => [label, values.join('；')]);
        return `<article class="localBrief"><small>${esc(stamp(item.generatedAt))} · ${esc(item.model)}</small>
          <h3>${esc(item.mode)} · ${esc(item.symbol)}</h3><p>${esc(analysis?.summary || '暂无研究摘要。')}</p>
          ${facts([
            ['研究意见', opinions.get(analysis?.recommendation)], ['网关回报模型', item.reportedModel],
            ['报价来源', quote?.source], ['报价时点', stamp(quote?.capturedAt)],
            ['当时质量', [quote?.quality, quote?.stale === true ? '已过期' : ''].filter(Boolean).join(' · ')],
            ['历史来源 / 截止', text(history?.source) + ' / ' + text(history?.asOf)],
            ...extra,
          ])}
          ${item.evidenceId ? slot('ref-' + i) : note('未记录关联证据。')}</article>`;
      }).join('');
    }

    function joinEvidence(data) {
      if (!data.items.some(item => item.evidenceId)) return;
      if (!has(ctx, 'evidence')) {
        area('evidence').innerHTML = note('证据库未启用。');
        return;
      }
      load('evidence', '关联证据', evidenceRoot + '?sourceKind=MODEL&state=ALL&limit=100', result => {
        const refs = new Map(dataList(result).map(item => [item.id, item]));
        for (const [index, item] of data.items.entries()) {
          if (!item.evidenceId) continue;
          const name = 'ref-' + index, node = area(name);
          const match = e => e && e.id === item.evidenceId && e.mode === item.mode && e.sourceKind === 'MODEL' &&
            e.sourceRef === 'ai:' + item.id ? evidenceDetail(e) : note('未匹配到同一条研究记录的证据。');
          if (!refs.has(item.evidenceId) && result.nextOffset != null && safeId(item.evidenceId)) {
            node.innerHTML = '<button class="subtle">不在最近一页，单独核对这条证据 →</button>';
            node.querySelector('button').onclick = () => load(name, '关联证据',
              evidenceRoot + '/' + encodeURIComponent(item.evidenceId), data => match(data.evidence));
          } else node.innerHTML = match(refs.get(item.evidenceId));
        }
        return '';
      });
    }

    function evidenceDetail(e) {
      const status = e.state === 'REVOKED' || e.revokedAt != null ? '已撤销' :
        e.state === 'EXPIRED' || (e.validUntil != null && e.validUntil <= Date.now()) ? '已过期' :
          e.state === 'ACTIVE' ? '有效 · 未独立核验' : '状态未知';
      return facts([
        ['关联证据', e.id], ['处理状态', status], ['来源', text(e.sourceKind) + ' · ' + text(e.sourceRef)],
        ['证据质量', e.qualityStatus], ['采集时间', stamp(e.capturedAt)], ['有效至', stamp(e.validUntil)],
        ['覆盖率', Number.isFinite(e.coverageBps) ? pct(e.coverageBps / 100) : '—'],
      ]);
    }

    const labels = new Map(Object.entries({
      DRAFT: '草稿', NO_NEW_MARKET_DAY: '没有新交易日', INTERRUPTED: '轮次中断', SYNCING: '同步行情中',
      INTERRUPTED_NO_RESEND: '中断后未重发', AI_TIMEOUT: '模型超时，未重发', MARKET_HISTORY_REVISED: '历史行情已修订',
      AI_PROPOSAL_REJECTED: '提案未通过规则校验', STALE_AUTHORIZATION_OR_DATE: '授权或日期已变更',
      IDLE: '未托管', RUNNING: '托管中', PAUSED: '已暂停', EXIT_PENDING: '退出中', SETTLED: '已结算',
      TARGET: '达到目标', LOSS: '触及亏损线', EXPIRY: '期限届满', MANUAL: '手动结束',
      BUY: '买入', SELL: '卖出', PENDING: '待成交', FILLED: '已成交', CANCELLED: '已撤销',
      MARKET_CLOSED: '交易所休市', CALENDAR_UNAVAILABLE: '缺少可信交易日历', PROTECTION: '仅进行退出保护',
      NO_PROPOSAL: '未产生提案', HOLD: '保持组合', APPLIED: '提案已采纳', REJECTED: '已拒绝',
      FAILED: '失败', SENT: '已派发', SKIPPED: '未派发', UNKNOWN: '结果未知', MISSED: '错过运行',
      CALL_BUDGET_EXHAUSTED: '模型调用额度用尽', RISK_LOCKED: '禁止新增风险', EXIT_LOCKED: '退出已锁定',
      NO_MODEL_AUTHORIZATION: '未授权模型', NO_MARKET_AUTHORIZATION: '行情或定时权限不足',
      AI_MODEL_MISMATCH: '返回的模型身份不符', PROVIDER_AUTH_CHANGED: '模型身份与授权不符',
      INCOMPLETE_OR_STALE_MARKET: '行情不完整或已过期', UNPRICED_REQUIRED_POSITION: '持仓或委托缺价',
      CASH_BUDGET: '现金额度不足', OPEN_WEIGHT_LIMIT: '受单票仓位限制', OPEN_GROSS_LIMIT: '受总仓位限制',
      OPEN_TURNOVER_LIMIT: '受换手限制', STALE_AUTHORIZATION: '授权已变更',
    }));
    const label = value => labels.get(value) || text(value);
    const permission = value => value === true ? '已授权' : value === false ? '未授权' : '未知';
    const table = (title, headers, rows, empty) => `<h3>${esc(title)}</h3>` +
      (rows.length ? grid(headers, rows.map(values => row(values.map(value => esc(text(value))))), title) : note(empty));

    const accountHint = a => [a.policy?.mode, label(a.state), '付费调用' + permission(a.auth?.allowPaid)].join(' · ');
    function accounts(desk) {
      if (desk.enabled === false) return note('模拟账户未启用。');
      if (desk.enabled !== true || !Array.isArray(desk.accounts)) throw Error('invalid desk');
      if (!desk.accounts.length) return note('暂无模拟账户。');
      const selectable = desk.accounts.filter(item => item.state !== 'INVALID');
      if (!selectable.length) return note('账户关联异常，无法核对授权。', true);
      picker('accounts', selectable, (item, button) => {
        if (!safeId(item.id)) {
          requests.get('account')?.abort();
          area('account').innerHTML = note('账户标识不匹配。', true);
          return;
        }
        load('account', '账户详情', autopilot + '/accounts/' + encodeURIComponent(item.id), ({ account }) => {
          if (account?.id !== item.id || account.policy?.mode !== item.policy?.mode || account.dataMode !== mode)
            return note('账户身份或数据模式不匹配，未展示详情。', true);
          button.querySelector('small').textContent = accountHint(account);
          return accountDetail(account, desk);
        });
      });
      return `<div class="localList">
        ${selectable.map((a, i) => record(i, a.id, accountHint(a))).join('')}</div>`;
    }

    function accountUsage(a, desk) {
      const auth = a.auth || {};
      const { budget, dispatchRules } = window.DecisionRecord;
      const limit = budget(a, { ...desk, dataMode: mode, fusionPolicy: desk.fusionPolicy ?? ctx.health?.fusionPolicy });
      const used = (count, max) => fmt(count, 0) + ' / ' + fmt(max, 0);
      return facts([
        ['服务调度', limit.scheduled === null ? '待核验' : limit.scheduled ? '已开启' : '已关闭'],
        ['定时运行', permission(auth.scheduled)], ['行情读取', permission(auth.allowMarket)],
        ['付费模型调用', permission(auth.allowPaid)], ['账户授权模型', auth.provider?.model],
        ...(limit.dailyLimit === null ? [['模型用量', limit.usage]] : [
          ['今日已用 / 有效限额', used(a.used?.today, limit.dailyLimit)],
          ['累计已用 / 有效限额', used(a.used?.total, limit.totalLimit)],
        ]),
      ]) + (limit.dailyLimit !== null && auth.allowPaid && limit.issue ? note(limit.issue, true) : '') +
        (mode === 'live' ? note(dispatchRules) : '');
    }

    function ordersAndRisk(book, title) {
      const orders = list(book?.orders).slice().reverse();
      const trigger = book?.trigger;
      return (trigger ? note('退出触发：' + list(trigger.reasons).map(label).join('、') + ' · ' + stamp(trigger.at), true) : '') +
        table(title, ['标的', '方向', '数量 / 已成交', '状态', '原因'], orders.map(o => [
          o.symbol, label(o.side), text(o.qty) + ' / ' + text(o.filledQty), label(o.status), label(o.reason),
        ]), '暂无模拟委托。');
    }

    function accountDetail(a, desk) {
      const { goal, policy } = a;
      const history = list(a.goals);
      return `<h3>${esc(a.id)} · ${esc(label(a.state))}</h3>` + facts([
        ['模拟现金', fmt(a.cash) + ' ' + text(policy.currency)], ['本轮目标净收益率', goal ? pct(goal.config?.targetPct) : '尚未启动目标'],
        ['最大亏损幅度', pct(policy.lossPct)], ['截止日（市场当地）', goal?.config?.endDate],
      ]) + accountUsage(a, desk) + ordersAndRisk(goal?.book, '本轮模拟委托') +
        table('决策轮次与风险', ['交易日', '所属目标', '处理状态', '原因'], list(a.rounds).map(r => [
          r.day, r.goalId === goal?.id ? '本轮' : r.goalId, label(r.status), label(r.reason),
        ]), '暂无决策轮次。') +
        (history.length > 1 ? table('目标记录', ['启动时间', '净收益目标', '状态', '结算净收益'],
          history.map(g => [stamp(g.createdAt), pct(g.targetPct), label(g.state), g.state === 'SETTLED' ? pct(g.finalReturnPct) : '—'])) : '');
    }

    const taskState = state => state === 'RUNNING' ? '运行中' : label(state);
    const taskName = t => [t.config.mode, list(t.config.symbols).join('、'), taskState(t.state)].join(' · ');
    function tasks(desk) {
      if (desk.enabled === false) return note('独立目标任务未启用。');
      if (desk.enabled !== true || !Array.isArray(desk.tasks)) throw Error('invalid task list');
      if (!desk.tasks.length) return note('暂无独立目标任务。');
      picker('mandates', desk.tasks, (item, button) => {
        requests.get('round')?.abort();
        if (!safeId(item.id)) {
          requests.get('task')?.abort();
          area('task').innerHTML = note('目标任务标识不匹配。', true);
          return;
        }
        const path = mandates + '/' + encodeURIComponent(item.id);
        load('task', '目标任务详情', path, ({ task }) => {
          if (task?.id !== item.id || !task.config || task.config.mode !== item.config?.mode ||
              (task.dataMode && task.dataMode !== mode)) return note('目标任务身份不匹配。', true);
          button.querySelector('b').textContent = taskName(task);
          return taskDetail(task, path, desk.provider);
        });
      });
      const buttons = desk.tasks.map((t, i) => record(i, taskName(t),
        '目标 ' + pct(t.config.targetPct) + ' · 截止 ' + text(t.config.endDate) + ' · ' + text(t.id).slice(-8)));
      return `<div class="localList">${buttons.join('')}</div>`;
    }

    function taskDetail(task, path, provider) {
      const { config, auth = {}, used = {} } = task;
      // A paused task retains its old limits in storage but no longer permits paid calls.
      const allowance = (count, max) => fmt(count, 0) + ' / ' +
        fmt(auth.allowPaid === false || mode === 'demo' ? 0 : auth.allowPaid === true ? max : null, 0);
      const mismatch = auth.allowPaid && (!provider?.configured ||
        !['host', 'protocol', 'model'].every(key => provider[key] && provider[key] === auth.provider?.[key]));
      return `<h3>${esc(task.id)} · ${esc(taskState(task.state))}</h3>` + facts([
        ['白名单', list(config.symbols).join('、')], ['任务本金', fmt(config.capital) + ' ' + text(config.currency)],
        ['净收益目标 / 最大亏损', pct(config.targetPct) + ' / ' + pct(config.lossPct)],
        ['截止日（市场当地）', config.endDate], ['定时运行', permission(auth.scheduled)],
        ['付费模型调用', permission(auth.allowPaid)], ['授权模型', auth.provider?.model],
        ['今日已用 / 有效限额', allowance(used.today, auth.dailyLimit)],
        ['任务已用 / 有效限额', allowance(used.total, auth.totalLimit)],
      ]) + note('额度按本任务的调用次数计算。撤回授权不清除历史用量。') +
        (mismatch ? note('当前模型与授权不匹配，额度不代表可调用。', true) : '') +
        ordersAndRisk(task.book, '任务模拟委托') + taskRounds(list(task.rounds), path);
    }

    function taskRounds(rounds, path) {
      if (!rounds.length) return note('本任务暂无轮次。');
      picker('task', rounds, selected => {
        const day = selected.day;
        if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
          requests.get('round')?.abort();
          area('round').innerHTML = note('轮次日期无效。', true);
          return;
        }
        load('round', '任务轮次', path + '/round/' + day, ({ round }) => {
          if (round?.day !== day || round.at !== selected.at) return note('轮次日期或时点不匹配。', true);
          const proposal = round.proposal;
          return facts([
            ['轮次时刻', stamp(round.at)], ['行情截止', round.asOf], ['状态', label(round.status)],
            ['风险 / 处理原因', label(round.reason)], ['网关回报模型', round.reportedModel],
            ['服务方报告费用', Number.isFinite(round.cost?.amount) ? round.cost.amount + ' ' + text(round.cost.currency) : '未报告'],
            ...(proposal ? [['模型观点（非成交）', proposal.summary], ['反向论据', proposal.counterargument]] : []),
          ]);
        });
      });
      return `<h3>目标任务轮次与风险</h3><div class="localList">
        ${rounds.map((r, i) => record(i, text(r.day) + ' · ' + label(r.status), label(r.reason))).join('')}
        </div>${slot('round')}`;
    }

    return { supports, popup, mount, leave };
  }

  window.FusionLocal = { navItems, create };
})();
