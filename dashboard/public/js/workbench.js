"use strict";
(() => {
  const state = {
    tab: "market",
    mode: window.DecisionShell?.marketPreference() || "cn",
    workspace: null,
    plan: null,
    planAccount: null,
    run: null,
    capability: null,
    executionNotice: null,
    charts: [],
    queueFilter: "active",
    watch: [],
    watchView: "watchlist",
    watchFilter: { q: "", group: "", tag: "" },
    evidenceFilter: { q: "", sourceKind: "", state: "ACTIVE" },
    planFilter: { q: "", status: "", archived: "false" },
    evidenceOffset: 0,
    planOffset: 0,
    evidencePage: null,
    planPage: null,
    managedWatch: [],
    managedPlans: [],
    evidence: [],
    management: null,
    backtest: null,
    jobs: [],
  };
  let operationPending = false;
  const hasFeatureShell = document.querySelectorAll("[data-feature]").length > 0;
  const waitingNotice = "暂未确认本机权限，请刷新后重试。";
  const readOnlyNotice = "只读演示：可以浏览研究记录，不能保存、建账、同步行情或启动任务。";
  function showFusionPolicy(policy = state.fusionPolicy) {
    if (!policy) return;
    state.fusionPolicy = policy;
    if (!$("#previewNotice")) {
      const notice = document.createElement("div");
      notice.id = "previewNotice";
      notice.className = "alert info";
      $("#pageError").before(notice);
    }
    const schedule = policy.scheduledDesks?.includes("autopilot")
      ? " 仅模拟托管开启定时检查，独立目标任务和收益验证需手动推进。"
      : policy.backgroundScheduling === false ? " 本实例已关闭后台定时推进。" : "";
    $("#previewNotice").textContent = (policy.readOnly ? readOnlyNotice : "独立工作台：研究与任务需按授权操作。") + schedule;
  }
  let csrf = "";
  let csrfPromise = null;
  let workspaceVersion = 0, statusVersion = 0, workspaceMode = null;
  let readyVersion = 0, draftVersion = null;
  const controlVersions = new WeakMap();
  let marketDataCenter = null, marketDataEnabled = false, queueEvents = null;
  let latestQueue = null, queueMode = null;
  let shadowDesk = null, mandateDesk = null;
  const isLocalTab = (tab = state.tab) => ["market-data","shadow","mandates"].includes(tab);
  const currentVisit = () => {
    const version = workspaceVersion, mode = state.mode, tab = state.tab;
    return () => version === workspaceVersion && mode === state.mode && tab === state.tab;
  };
  const pageReady = () => readyVersion === workspaceVersion &&
    (isLocalTab() || workspaceMode === state.mode && !!state.workspace);
  const writeBlock = () => state.fusionPolicy?.readOnly || state.health?.fusionPolicy?.readOnly
    ? readOnlyNotice : hasFeatureShell && (!state.health || !pageReady()) ? waitingNotice : "";
  const writeActions = new Set(["create-plan", "watch-add", "watch-edit", "watch-remove", "queue-ack", "queue-snooze",
    "evidence-revoke", "plan-archive", "plan-cancel", "revise", "risk", "preview", "release", "confirm",
    "reconcile", "review-episode", "bridge-job", "news", "promote", "ai-draft", "ai-check", "attach-evidence",
    "online", "online-history"]);
  const writeControls = [
    ...Array.from(writeActions, name => 'button[data-action="' + name + '"]'),
    ":is(#riskPolicyForm,#journalForm,#backtestForm,#tdxForm,#aiResearchForm,#planForm) button:not([type=button])",
    "[data-md-action=sync]", "#mdVerify button", "[data-research] button[type=submit]",
    "[data-v5]:is([data-v5=draft],[data-v5=bind],[data-v5=cancel],[data-v5=promote])",
    "[data-mn]:not([data-mn=refresh],[data-mn=cancel])", "[data-mn-form] button[type=submit]",
    "[data-shadow]:is([data-shadow=scan],[data-shadow=consent],[data-shadow=enable],[data-shadow=disable])",
  ].join(",");
  // The three local desks replace their subtrees independently of render().
  // Only unlock controls that were enabled before this policy lock.
  function applyWritePolicy() {
    if (pageReady()) {
      for (const el of document.querySelectorAll("#pageContent form, #pageContent [data-action]"))
        if (!controlVersions.has(el)) controlVersions.set(el, workspaceVersion);
    }
    const reason = writeBlock();
    if (!reason) {
      for (const b of document.querySelectorAll("[data-policy-lock]")) {
        b.disabled = false;
        b.title = b.dataset.policyLock;
        delete b.dataset.policyLock;
      }
      return;
    }
    for (const b of document.querySelectorAll(writeControls)) {
      if (!b.disabled) b.dataset.policyLock = b.title;
      if (b.dataset.policyLock !== undefined) {
        b.disabled = true;
        b.title = reason;
      }
    }
  }
  const hasDeskRoute = (tab) => tab === "shadow" || tab === "mandates";
  function deskRoute() {
    const [tab, query] = location.hash.slice(1).split("?");
    if (!hasDeskRoute(tab)) return { tab: location.hash.slice(1) || "market" };
    const params = new URLSearchParams(query);
    const mode = params.get("mode"), day = params.get("day"), symbol = params.get("symbol");
    return { tab, mode: ["cn","hk","jp","kr","fusion"].includes(mode) ? mode : null,
      day: /^\d{4}-\d{2}-\d{2}$/.test(day || "") ? day : null, symbol: symbol?.slice(0, 32), id: params.get("id")?.slice(0,128) };
  }
  function deskUrl(tab, params) {
    const allowed = tab === "mandates" ? {mode:params.mode,day:params.day} : params;
    const query = new URLSearchParams(Object.entries(allowed).filter(([,v]) => v));
    return "#" + tab + (query.size ? "?" + query : "");
  }
  const shadowUrl = (params) => deskUrl("shadow",params);
  const managementRenderVersions = { research: 0, plans: 0, risk: 0 };
  const $ = (selector) => document.querySelector(selector);
  const esc = (value) =>
    String(value ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const number = (value, digits = 2) =>
    value == null || !Number.isFinite(Number(value))
      ? "—"
      : Number(value).toLocaleString("zh-CN", {
          minimumFractionDigits: digits,
          maximumFractionDigits: digits,
        });
  const signed = (value) =>
    value == null ? "—" : `${Number(value) >= 0 ? "+" : ""}${number(value)}%`;
  const mood = value => value > 0 ? "positive" : value < 0 ? "negative" : "neutral";
  const id = (prefix) => `${prefix}-${crypto.randomUUID()}`;
  const etag = (entity) => `W/"${entity.id}:${entity.version}"`;
  const zones = {
    market:"markets", macro:"markets", flow:"markets", "market-data":"markets",
    watch:"markets", now:"spark", openclaw:"spark", daily:"spark", sim:"layers",
    shadow:"layers", mandates:"layers", risk:"shield", review:"history", lab:"lab", evolution:"lab",
  };
  const names = {
    market:["市场行情", "按标的查看日线、报价来源与样本覆盖。"],
    macro:["亚太指数与汇率", "指数按各交易所本地时间记录，执行时另核验汇率。"],
    flow:["板块广度", "只比较样本内的上涨比例与平均涨跌幅，不能据此推断资金净流入。"],
    watch:["自选研究池", "管理关注标的和研究证据。加入自选不会生成订单。"],
    now:["信号观察", "按有报价样本的涨跌幅排序，缺少涨跌幅的标的排在末尾。"],
    daily:["决策队列", "查看计划变动、过期证据、执行异常和待复盘事项。"],
    sim:["决策驾驶舱", "选定计划后核对风险与预览。模拟成交需要单独确认。"],
    risk:["风险边界", "对照当前账户与市场限额。修改规则后，原预检会失效。"],
    review:["成交复盘", "汇总近七天已关闭的复盘，逐笔核对模拟成交。"],
    lab:["策略回测", "单标的历史回测、滚动验证与通达信公式。"],
    evolution:["改进日志", "记录偏离计划的动作与下一次要验证的假设。"],
    openclaw:["AI 研究", "先查看已保存的研究，运行新分析可能产生费用。"],
    shadow:["影子盘日报", "按交易日对照 AI 判断与同一标的的买入持有表现。"],
    mandates:["目标模拟账户", "设置独立本金、目标、亏损线与期限，逐日核对执行结果。"],
    "market-data":["行情数据中心", "查询本地证券与上次同步的快照。同步与核验须手动发起。"],
  };
  const labels = {
    DEMO: "演示",
    FRESH: "有效快照",
    STALE: "过期 / 盘后快照",
    UNAVAILABLE: "不可用",
    AI_UNVERIFIED: "AI 意见 · 未独立核验",
    DRAFT: "草稿",
    CANCELLED: "已取消",
    REVOKED: "已撤销",
    VERIFIED: "已验证",
    UNVERIFIED: "未验证",
    RISK_PENDING: "待预检",
    READY: "可预览",
    PREVIEWED: "待确认",
    ACTIVE: "持仓中",
    REVIEW_PENDING: "待复盘",
    CLOSED: "已关闭",
    EXPIRED: "已失效",
    ACCOUNT_STALE: "账户已变化，请重新预检",
    VALUATION_STALE: "估值已变化，请重新预检",
    POLICY_STALE: "风控规则已变化，请重新预检",
    BOUND: "已绑定",
    OUTCOME_UNKNOWN: "结果未知",
    CONFIRMING: "确认中",
    RECONCILIATION_REQUIRED: "需人工核验",
    MANUAL_REVIEW: "需人工核验",
    PASS: "通过",
    BLOCK: "阻断",
    PARTIAL: "信息不足",
    WARN: "需注意",
    OPEN: "待处理",
    ACKNOWLEDGED: "已知晓",
    SNOOZED: "已延后",
    RESOLVED: "已解除",
    SUPERSEDED: "版本已替代",
  };
  function badge(value, text = labels[value] || value) {
    const style = ["PASS", "BOUND", "ACTIVE", "FRESH"].includes(value)
      ? "teal"
      : ["BLOCK", "OUTCOME_UNKNOWN", "RECONCILIATION_REQUIRED", "MANUAL_REVIEW"].includes(value)
        ? "red"
        : ["EXPIRED", "WARN", "PREVIEWED", "RISK_PENDING", "DEMO"].includes(
              value,
            )
          ? "amber"
          : "blue";
    return `<span class="badge ${style}">${esc(text)}</span>`;
  }
  function evidenceStateBadge(value) {
    return badge(value, { ACTIVE: "有效", EXPIRED: "已过期", REVOKED: "已撤销" }[value] || value);
  }
  function empty(title, description = "") {
    return `<div class="empty"><div class="empty-icon">${window.DecisionShell?.ic("scan",24) || ""}</div><strong>${esc(title)}</strong><p>${esc(description)}</p></div>`;
  }
  function panel(title, body, meta = "") {
    return `<section class="panel"><div class="panel-header"><h2>${esc(title)}</h2><small>${meta}</small></div>${body}</section>`;
  }
  function fact(label, value) {
    return `<div class="fact-row"><span>${esc(label)}</span><strong>${value}</strong></div>`;
  }
  function toast(message, error = false) {
    const node = document.createElement("div");
    node.className = "toast" + (error ? " error" : "");
    node.textContent = message;
    $("#toasts").append(node);
    setTimeout(() => node.remove(), 6500);
  }
  async function session() {
    if (csrf) return csrf;
    if (!csrfPromise)
      csrfPromise = fetch("/api/decision/session", { cache: "no-store" })
        .then((r) => r.json())
        .then((body) => {
          if (!body.ok)
            throw new Error(body.error?.message || "本机会话不可用");
          csrf = body.data.csrfToken;
          return csrf;
        })
        .finally(() => {
          csrfPromise = null;
        });
    return csrfPromise;
  }
  async function api(url, { method = "GET", data, entity, key, selectionCurrent } = {}) {
    const current = currentVisit();
    const assertWritable = () => {
      if (!current() || (selectionCurrent && !selectionCurrent())) throw Error("页面或标的已切换，请重新核对。");
      const reason = writeBlock();
      if (reason) throw Error(reason);
    };
    const headers = { "Content-Type": "application/json" };
    if (method !== "GET") {
      assertWritable();
      headers["X-CSRF-Token"] = await session();
      assertWritable();
      headers["Idempotency-Key"] = key || id("request");
      if (entity) headers["If-Match"] = etag(entity);
    }
    const response = await fetch(url, {
      method,
      headers,
      body: data === undefined ? undefined : JSON.stringify(data),
      cache: "no-store",
      signal: AbortSignal.timeout(url.startsWith("/api/ai/") ? 75000 : 45000),
    });
    const payload = await response.json();
    if (method !== "GET" && !current()) throw Error("已离开操作页面，请刷新原记录核对结果。");
    if (!response.ok || payload.ok === false) {
      const error = new Error(
        payload.error?.message || payload.error || "请求失败",
      );
      Object.assign(error, payload.error || {});
      error.httpStatus = response.status;
      throw error;
    }
    return payload.data ?? payload;
  }
  // An unavailable auxiliary panel must not hide independent evidence.
  // Never use this for permissions, account identity, writes or execution.
  async function optionalRead(url) {
    try { return await api(url); }
    catch (error) {
      if (error.httpStatus === 401 || error.httpStatus === 403) throw error;
      return null;
    }
  }
  const managementQuery = (filters = {}, mode = state.mode) =>
    new URLSearchParams({ mode, ...filters }).toString();
  function setMode(mode) {
    if (state.mode !== mode) {
      clearInstrumentTarget();
      Object.assign(state, {workspace:null, plan:null, planAccount:null, run:null, capability:null,
        riskPolicy:null, executionNotice:null, promotedEvidence:null, aiResult:null, aiRecords:[],
        managedWatch:[], managedPlans:[], evidence:[], reviewable:[], watch:[], jobs:[], focus:null});
      workspaceMode = null;
      state.evidenceOffset = 0;
      state.planOffset = 0;
      state.backtest = null;
      state.evidencePage = null;
      state.planPage = null;
      managementRenderVersions.research++;
      managementRenderVersions.plans++;
      managementRenderVersions.risk++;
    }
    state.mode = mode;
  }
  function beginManagementRender(kind) {
    const version = ++managementRenderVersions[kind];
    const current = currentVisit(), watchView = state.watchView;
    return () => managementRenderVersions[kind] === version &&
      current() &&
      (kind !== "research" || state.watchView === watchView);
  }
  function pageMetadata(result, offset) {
    const integer = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;
    const count = result.items?.length || 0;
    return {
      total: integer(result.total, count),
      limit: Math.max(1, integer(result.limit, 100)),
      offset: integer(result.offset, offset),
      count,
      nextOffset: Number.isSafeInteger(result.nextOffset) && result.nextOffset > offset ? result.nextOffset : null,
    };
  }
  function pagination(kind, page) {
    const range = page.count ? ` · 第 ${page.offset + 1}–${page.offset + page.count} 条` : " · 当前页暂无结果";
    return `<nav class="management-pagination" aria-label="${kind === "evidence" ? "证据" : "计划"}分页"><span role="status">共 ${esc(page.total)} 条${esc(range)}</span><div><button type="button" class="button secondary small" data-action="management-page" data-kind="${kind}" data-direction="previous" ${page.offset > 0 ? "" : "disabled"}>上一页</button><button type="button" class="button secondary small" data-action="management-page" data-kind="${kind}" data-direction="next" ${page.nextOffset === null ? "disabled" : ""}>下一页</button></div></nav>`;
  }
  const dateTime = (value) => value ? new Date(value).toLocaleString("zh-CN") : "未设置";
  function options(values, selected, allLabel = "全部") {
    return `<option value="">${esc(allLabel)}</option>${[...new Set(values.filter(Boolean))].map((value) => `<option value="${esc(value)}" ${value === selected ? "selected" : ""}>${esc(labels[value] || value)}</option>`).join("")}`;
  }
  function managementError(error) {
    if (error.code === "VERSION_CONFLICT" || error.httpStatus === 412)
      return "版本已变化，请刷新后核对，再重新保存。";
    return error.message || "保存失败，请检查输入后重试。";
  }
  function showManagement(kind, title, body, { entity = null, save = "保存", disabled = false } = {}) {
    state.management = { kind, entity, version: workspaceVersion };
    $("#managementTitle").textContent = title;
    $("#managementBody").innerHTML = body;
    $("#managementError").hidden = true;
    const button = $("#managementSave");
    button.textContent = save;
    button.hidden = !save;
    button.disabled = disabled || (kind !== "plan-compare" && !!writeBlock());
    if (!$("#managementDialog").open) $("#managementDialog").showModal();
  }
  const reasonField = (label = "操作理由") => `<label class="wide">${esc(label)}<textarea name="reason" rows="3" maxlength="1000" required placeholder="记录这次调整的原因"></textarea></label>`;
  function percentToBps(value) {
    const text = String(value).trim();
    if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(text))
      throw new Error("比例须为 0–100 的百分数，最多两位小数");
    const [whole, decimals = ""] = text.split(".");
    const bps = Number(whole) * 100 + Number(decimals.padEnd(2, "0"));
    if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10000)
      throw new Error("比例须在 0%–100% 之间");
    return bps;
  }
  const riskFields = [
    ["maxGrossExposureBps", "总风险敞口上限"],
    ["maxPositionBps", "单标的上限"],
    ["maxMarketBps", "单市场上限"],
    ["maxCurrencyBps", "单币种上限"],
    ["minCashBps", "最低现金比例"],
    ["maxPlannedLossBps", "计划损失上限"],
  ];
  function disposeCharts() {
    state.charts.forEach((chart) => chart.dispose());
    state.charts = [];
  }
  function chartColors() {
    const styles = getComputedStyle(document.documentElement);
    const color = key => styles.getPropertyValue("--hy-" + key).trim();
    const line = color("blue");
    return {
      grid: { left: 14, right: 17, top: 16, bottom: 37, containLabel: true },
      dataZoom: [
        {type:"inside", zoomOnMouseWheel:"ctrl", moveOnMouseMove:false},
        {type:"slider", height:13, bottom:4, borderColor:color("line"), fillerColor:color("soft"),
          dataBackground:{lineStyle:{color:line},areaStyle:{color:line}},textStyle:{color:color("muted")}},
      ],
      tooltip: {trigger:"axis",confine:true,renderMode:"richText",backgroundColor:color("paper"),
        borderColor:color("line"),textStyle:{color:color("ink"),fontSize:12}},
      xAxis: {axisLine:{lineStyle:{color:color("line")}},axisTick:{show:false},
        axisLabel:{color:color("muted"),fontSize:11,hideOverlap:true}},
      yAxis: {axisLabel:{color:color("muted"),fontSize:11},
        splitLine:{lineStyle:{color:color("line"),type:"dashed"}}},
      series: [{
        lineStyle:{color:line,width:2},itemStyle:{color:line},
        areaStyle:{color:new echarts.graphic.LinearGradient(0,0,0,1,[
          {offset:0,color:line+"44"},{offset:1,color:line+"00"},
        ])},
      }],
    };
  }
  function lineChart(element, bars, { equity = false } = {}) {
    if (!element || !window.echarts) return;
    const chart = echarts.init(element, null, { renderer: "canvas" });
    state.charts.push(chart);
    const colors = chartColors();
    chart.setOption({
      ...colors, animation:false,backgroundColor:"transparent",
      xAxis:{...colors.xAxis,type:"category",data:bars.map(x=>x.date)},
      yAxis:{...colors.yAxis,type:"value",scale:true,splitNumber:4},
      series:[{...colors.series[0],name:equity?"组合权益":"收盘价",type:"line",
        data:bars.map(x=>x.close),showSymbol:bars.length===1}],
    });
  }
  document.addEventListener("hy-theme", () => {
    for (const chart of state.charts) chart.setOption(chartColors());
  });
  function updateClock() {
    marketDataCenter?.refreshFreshness();
    const now = new Date();
    $("#clock").textContent =
      new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      }).format(now) + " CST";
    if (state.capability && $("#confirmCountdown")) {
      const until = confirmationDeadline(state.capability);
      const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      $("#confirmCountdown").textContent = seconds
        ? `确认窗口剩余 ${seconds} 秒（同时受行情有效期限制）`
        : "确认窗口已过期，请释放预览并重新预检";
      if (!seconds) {
        state.capability = null;
        const button = document.querySelector('[data-action="confirm"]');
        if (button) button.disabled = true;
      }
    }
  }
  function accountAmounts(account) {
    const emptyBook = Array.isArray(account?.positions) && account.positions.length === 0;
    const mark = account?.valuation;
    const valuation = mark && mark.accountVersion === account.version ? mark : null;
    const cash = Number.isFinite(account?.cash) ? account.cash : null;
    // The paper ledger sums only priced positions. Its PARTIAL subtotal is not NAV.
    const incomplete = !!valuation && !emptyBook && (
      valuation.coveragePct !== 100 || !["FRESH","STALE"].includes(valuation.status) ||
      !!valuation.missingSymbols?.length || !Number.isFinite(valuation.equity) || !Number.isFinite(valuation.marketValue)
    );
    const equity = incomplete ? null : Number.isFinite(valuation?.equity) ? valuation.equity : emptyBook ? cash : null;
    const marketValue = incomplete ? null : Number.isFinite(valuation?.marketValue) ? valuation.marketValue : emptyBook ? 0 : null;
    return { cash, equity, marketValue, coverage: valuation?.coveragePct,
      cashShare: cash !== null && equity > 0 ? 100 * cash / equity : null,
      status: incomplete ? "估值不完整 · 待核验" : valuation?.status || "暂无本版本估值" };
  }
  function renderStrip() {
    const w = state.workspace;
    if (!w || isLocalTab()) return;
    $("#dataStatus").textContent =
      w.fusionPolicy?.readOnly ? "只读演示" : w.dataMode === "demo" ? "演示数据" : w.local ? "本机快照" : "联网行情";
    $("#dataStatus").classList.toggle("live", w.dataMode === "live");
    $("#marketStrip").innerHTML = Object.entries(w.market.markets)
      .map(([mode, profile]) => {
        const parts = new Intl.DateTimeFormat("en-US", {
          timeZone: profile.timezone,
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
          weekday: "short",
        }).formatToParts(new Date());
        const values = Object.fromEntries(parts.map((x) => [x.type, x.value]));
        const minutes = Number(values.hour) * 60 + Number(values.minute);
        const weekend = ["Sat", "Sun"].includes(values.weekday);
        const start = mode === "jp" || mode === "kr" ? 540 : 570;
        const end =
          mode === "hk" ? 960 : mode === "kr" || mode === "jp" ? 930 : 900;
        const lunch =
          mode === "cn"
            ? minutes >= 690 && minutes < 780
            : mode === "hk"
              ? minutes >= 720 && minutes < 780
              : mode === "jp"
                ? minutes >= 690 && minutes < 750
                : false;
        const phase = weekend
          ? "周末休市"
          : minutes < start
            ? "盘前"
            : minutes >= end
              ? "盘后"
              : lunch
                ? "午间休市"
                : "交易时段（估算）";
        return `<div class="market-session"><b>${esc(profile.market)}</b><span class="session-value">${values.hour}:${values.minute}</span><span>${phase}</span><small>${esc(profile.currency)}</small></div>`;
      })
      .join("");
    $("#updatedAt").textContent =
      `读取时间 ${new Date(w.market.generatedAt).toLocaleTimeString("zh-CN")}`;
    $("#queueCount").textContent = w.queue.counts.open;
    $("#watchCount").textContent = state.watch.length;
    const a = w.account, amounts = accountAmounts(a);
    $("#accountStrip").innerHTML = [
      [
        "模拟总权益",
        number(amounts.equity),
        a ? "CNY · " + amounts.status : "未创建模拟账户",
      ],
      ["可用现金", number(amounts.cash), "CNY · 手动模拟账户"],
      ["持仓市值", number(amounts.marketValue), Array.isArray(a?.positions) ? a.positions.length + " 个标的" : "暂无持仓记录"],
      [
        "已实现盈亏",
        number(w.analytics?.realizedPnlE6 == null ? null : w.analytics.realizedPnlE6 / 1000000),
        w.analytics ? "近七天已关闭复盘" : "周统计暂不可用",
      ],
      [
        "待处理事项",
        String(w.queue.counts.open),
        "P0 " + w.queue.counts.p0 + " · 事项持续可见",
      ],
    ]
      .map(
        ([label, value, sub]) =>
          `<div class="account-metric"><label>${label}</label><strong>${value}</strong><small>${esc(sub)}</small></div>`,
      )
      .join("");
    $("#footerStatus").textContent =
      `BRIDGE ${w.system.bridge?.lifecycle || "未就绪"} · 本机记录`;
  }
  function queueCard(item) {
    return `<article class="queue-item p${item.priority}"><div class="queue-top"><span class="${item.priority === 0 ? "negative" : item.priority === 1 ? "amber-text" : ""}">P${item.priority} · ${item.priority === 0 ? "必须检查" : item.priority === 1 ? "今日处理" : "可复查"}</span>${badge(item.status)}</div><div class="queue-title">${esc(item.title)}</div><p>${esc(item.detail)}</p><div class="queue-actions"><button class="button small secondary" data-action="queue-open" data-plan="${esc(item.planId)}">打开计划 ↗</button>${item.status === "OPEN" ? `<button class="text-button" data-action="queue-ack" data-id="${esc(item.id)}">已知晓</button>` : ""}${item.priority > 0 && item.status !== "SNOOZED" ? `<button class="text-button" data-action="queue-snooze" data-id="${esc(item.id)}">延后 1 小时</button>` : ""}</div><span class="queue-meta">${esc(item.source)} · ${new Date(item.observedAt).toLocaleString("zh-CN")}</span></article>`;
  }
  function queueRail() {
    const q = state.workspace.queue;
    return `<aside class="stack" data-decision-rail><section class="panel"><div class="queue-header"><h2>今日决策队列</h2><span class="badge amber">${q.counts.open} 待处理</span></div><p class="queue-caption">查看未延后的最近四条事项。</p>${
      q.unavailable ? queueList(q) : q.items
        .filter((x) => x.status !== "SNOOZED")
        .slice(0, 4)
        .map(queueCard)
        .join("") ||
      empty(
        "暂无需要处理的事项",
        "新计划、过期证据、执行异常和复盘会自动进入这里。",
      )
    }<div class="panel-body"><button class="text-button" data-tab="daily">查看完整队列 →</button></div></section></aside>`;
  }
  function quoteTable(quotes) {
    return `<div class="table-scroll"><table><thead><tr><th>证券 / 市场</th><th>最新价</th><th>涨跌幅</th><th>数据状态</th><th></th></tr></thead><tbody>${quotes.map((q) => `<tr><td><strong>${esc(q.name || q.symbol)}</strong><small class="symbol">${esc(q.symbol)} · ${esc(q.mode?.toUpperCase() || q.market)}</small></td><td class="mono">${number(q.price)} <small>${esc(q.currency || "")}</small></td><td class="mono ${mood(q.changePct)}">${signed(q.changePct)}</td><td>${badge(q.quality || "UNAVAILABLE")}<small class="symbol">${esc(q.source || "来源不可用")} · ${q.capturedAt ? new Date(q.capturedAt).toLocaleString("zh-CN") : "无行情时间"}</small></td><td><button class="text-button" data-action="inspect" data-symbol="${esc(q.symbol)}" data-mode="${esc(q.mode)}">研究 ↗</button><button class="text-button" data-action="watch-add" data-symbol="${esc(q.symbol)}" data-mode="${esc(q.mode)}" aria-label="添加 ${esc(q.name)} 到研究池">＋</button></td></tr>`).join("")}</tbody></table></div>`;
  }
  function drawFocus(days = state.chartDays || 90) {
    const root = $("#focusChart");
    if (!root || !state.focusBars?.length) return;
    disposeCharts();
    state.chartDays = days;
    const bars = state.focusBars.slice(-days);
    for (const button of document.querySelectorAll('[data-action="range"]')) {
      button.disabled = false;
      button.setAttribute("aria-pressed",String(Number(button.dataset.days)===days));
    }
    $("#chartDates").textContent = `${bars[0].date} — ${bars.at(-1).date} · ${bars.length} 条日线`;
    root.textContent = "";
    lineChart(root,bars);
  }
  async function renderMarket(online = false) {
    const w = state.workspace, m = w.market;
    const quote = m.quotes.find(q=>sameInstrument(q,state.focus)) ||
      m.quotes.find(q=>q.price!=null || q.history?.bars?.length) || m.quotes[0];
    state.focus = quote;
    state.focusBars = null;
    const prices = m.quotes.filter(q=>q.price!=null);
    const focus = quote ? `<header class="ws-quote">
      <div><h2>${esc(quote.name || quote.symbol)} ${badge(quote.quality || "UNAVAILABLE")}</h2>
        <p>${esc(quote.symbol)} · ${esc(quote.currency || "")} · ${esc(quote.source || m.source)}</p></div>
      <div class="ws-price"><strong>${number(quote.price)}</strong><span class="${mood(quote.changePct)}">${signed(quote.changePct)}</span></div>
    </header>
    <div class="ws-period">
      <span id="chartDates">日线收盘价</span>
      <div role="group" aria-label="显示最近多少条日线">${[20,60,90].map(days=>
        `<button class="text-button" data-action="range" data-days="${days}" disabled>${days} 日</button>`).join("")}</div>
    </div>
    <div id="focusChart" class="chart" aria-label="收盘价走势"><div class="loading-state">读取日线…</div></div>
    <footer class="ws-period">
      <span>${quote.capturedAt ? "报价时间 "+esc(dateTime(quote.capturedAt)) : "尚无报价时间"}</span>
      <button class="text-button" data-action="inspect" data-mode="${esc(quote.mode)}" data-symbol="${esc(quote.symbol)}">带入策略回测 →</button>
    </footer>` : empty("暂无行情样本", m.error || "请检查本机数据源，或手动获取行情。");
    const pickers = m.quotes.map((q,i)=>`<button type="button" class="ws-ticker" data-action="choose-quote"
      data-index="${i}" aria-pressed="${q===quote}"><span>${esc(q.name||q.symbol)}<small>${esc(q.symbol)} · ${esc(q.currency)}</small></span>
      <span>${number(q.price)}<small class="${mood(q.changePct)}">${q.changePct==null?esc(labels[q.quality]||q.quality):signed(q.changePct)}</small></span></button>`).join("");
    $("#pageContent").innerHTML = `<div class="ws-market">
      <section class="panel ws-chart-panel">${focus}</section>
      ${panel("行情样本",`<div class="ws-pickers">${pickers||empty("暂无可选标的")}</div>`,
        `有报价 ${prices.length} / ${m.quotes.length} · 覆盖 ${m.coverage}%`)}
    </div><div class="layout section-gap">
      ${panel("报价与来源",m.quotes.length?quoteTable(m.quotes):empty("暂无报价"),
        w.local?"各市场取本地目录前 4 项":esc(m.source))}
      ${queueRail()}</div>`;
    showFusionPolicy();
    if (!quote) return;
    const root = $("#focusChart");
    let history = quote.history;
    const current = () => root === $("#focusChart") && state.workspace===w && state.tab==="market" && state.focus===quote;
    try {
      if (!history && (w.dataMode==="demo" || online)) {
        history = await api("/api/research/history?" + new URLSearchParams({mode:quote.mode,symbol:quote.symbol}));
        if (!current()) return;
        quote.history = history;
      }
      if (!history?.bars?.length) {
        root.innerHTML = empty("暂无日线记录",w.local?"可在数据中心选择该标的，手动同步日线。":"暂时没有可绘制的收盘价。") +
          (w.dataMode==="live" && !state.fusionPolicy?.readOnly ? '<button class="button secondary small" data-action="online-history">联网读取该标的日线</button>' : "");
        return;
      }
      state.focusBars = history.bars;
      drawFocus();
    } catch (e) {
      if (current()) root.innerHTML = empty("历史数据暂不可用", e.message);
    }
  }
  async function renderMacro() {
    const w = state.workspace;
    $("#pageContent").innerHTML =
      `<div class="index-grid">${w.market.indexes.map((x) => `<div class="index-card"><label>${esc(x.index)} · ${esc(x.market)}</label><strong>${number(x.value)}</strong><small class="${mood(x.changePct)}">${signed(x.changePct)} · ${esc(labels[x.quality] || x.quality)}</small></div>`).join("")}</div><div class="two-columns">${panel(
        "跨市场时区",
        `<div class="panel-body">${Object.values(w.market.markets)
          .map((x) =>
            fact(
              x.label,
              `${esc(x.timezone)} <span class="badge">${esc(x.currency)}</span>`,
            ),
          )
          .join(
            "",
          )}<p class="source-line">时段按当地工作日估算；实际开休市以交易所及 Provider 时间戳为准。</p></div>`,
      )}${panel("汇率与执行约束", `<div class="panel-body">${fact("账户基准币种", "CNY")}${fact("境外标的", "成交冻结 FX 快照")}${fact("汇率缺失", "阻断预览")}${fact("组合估值不完整", "新增风险保持关闭")}<p class="source-line">演示模式的汇率为固定教学参数；实时模式读取来源报价并验证新鲜度。</p></div>`)}</div>`;
  }
  function renderFlow() {
    const sectors = new Map();
    for (const q of state.workspace.market.quotes) {
      const key = q.sector || "未分类";
      const v = sectors.get(key) || { count:0, up:0, sum:0, observed:0, fresh:true };
      v.count++;
      if (Number.isFinite(q.changePct)) {
        v.observed++;
        v.up += Number(q.changePct>0);
        v.sum += q.changePct;
        if (q.quality!=="FRESH" || q.stale) v.fresh = false;
      }
      sectors.set(key,v);
    }
    const rows = Array.from(sectors,([name,v])=>{
      const avg = v.observed ? v.sum/v.observed : null;
      const status = !v.observed ? "UNAVAILABLE" : state.workspace.dataMode==="demo" ? "DEMO" :
        v.observed !== v.count ? "PARTIAL" : v.fresh ? "FRESH" : "STALE";
      return `<tr><td>${esc(name)}</td><td>${v.count}</td><td>${v.observed ? `<span class="ws-momentum">
        <meter min="0" max="${v.observed}" value="${v.up}" aria-label="上涨样本比例"></meter>${v.up} / ${v.observed}
      </span>`:"—"}</td><td class="${mood(avg)}">${signed(avg)}</td><td>${badge(status)}</td></tr>`;
    }).join("");
    $("#pageContent").innerHTML = panel("板块样本广度",`<div class="table-scroll"><table>
      <thead><tr><th>板块</th><th>观察样本</th><th>上涨 / 有涨跌记录</th><th>平均涨跌幅</th><th>口径</th></tr></thead>
      <tbody>${rows}</tbody></table></div><div class="panel-body"><p class="muted">
      只统计有涨跌幅记录的标的。${state.workspace.local?"本地快照未提供涨跌幅和板块分类，未作推算。":"样本价格变化不代表全市场净流入。"}
      </p></div>`);
  }
  async function renderWatch(online = false) {
    const isCurrent = beginManagementRender("research");
    const subnav = `<div class="management-tabs" role="group" aria-label="研究子视图"><button class="button ${state.watchView === "watchlist" ? "primary" : "secondary"} small" data-action="watch-view" data-view="watchlist" aria-pressed="${state.watchView === "watchlist"}">自选池</button><button class="button ${state.watchView === "evidence" ? "primary" : "secondary"} small" data-action="watch-view" data-view="evidence" aria-pressed="${state.watchView === "evidence"}">统一证据库</button></div>`;
    if (state.watchView === "evidence") return renderEvidence(subnav, isCurrent);
    const result = await api(`/api/workbench/watchlist?${managementQuery(state.watchFilter)}`);
    if (!isCurrent()) return;
    const items = result.items || [];
    state.managedWatch = items;
    const quotes = await Promise.allSettled(
      items.map((q) => state.workspace?.dataMode === "live" && !online
        ? localQuote(q) : api(
          `/api/research/quote?mode=${q.mode}&symbol=${encodeURIComponent(q.symbol)}`,
        ),
      ),
    );
    if (!isCurrent()) return;
    $("#pageContent").innerHTML = panel(
      "自选研究池",
      `<div class="panel-body">${subnav}<form id="watchFilterForm" class="management-filters"><label class="filter-search">搜索代码 / 备注<input name="q" type="search" value="${esc(state.watchFilter.q)}" placeholder="证券代码、标签或研究备注"></label><label>分组<select name="group">${options([...(result.groups || []), state.watchFilter.group], state.watchFilter.group, "全部分组")}</select></label><label>标签<select name="tag">${options([...(result.tags || []), state.watchFilter.tag], state.watchFilter.tag, "全部标签")}</select></label><button type="submit" class="button secondary">筛选</button></form></div>${items.length ? `<div class="table-scroll"><table><thead><tr><th>证券 / 行情</th><th>分组 / 标签</th><th>研究备注</th><th>管理</th></tr></thead><tbody>${items.map((item, i) => {
        const quote = quotes[i].status === "fulfilled" ? quotes[i].value : { quality: "UNAVAILABLE" };
        return `<tr><td><strong>${esc(quote.name || item.symbol)}</strong><small class="symbol">${esc(item.symbol)} · ${esc(item.mode.toUpperCase())}</small><small>${number(quote.price)} ${esc(quote.currency || "")} · ${badge(quote.quality || "UNAVAILABLE")}</small><small>${esc(quote.source || "来源不可用")} · ${esc(dateTime(quote.capturedAt))}</small></td><td>${esc(item.groupName || "未分组")}<div class="tag-list">${(item.tags || []).map((tag) => `<span class="badge">${esc(tag)}</span>`).join("")}</div></td><td class="management-note">${esc(item.notes || "尚未记录")}</td><td><div class="queue-actions"><button class="text-button" data-action="inspect" data-symbol="${esc(item.symbol)}" data-mode="${esc(item.mode)}">研究 ↗</button>${state.health?.features?.includes("shadow-desk-v1") ? `<a class="text-button" href="${esc(shadowUrl({mode:item.mode,symbol:item.symbol}))}">影子日报 ↗</a>` : ""}<button class="text-button" data-action="watch-edit" data-id="${esc(item.id)}">编辑</button><button class="text-button negative" data-action="watch-remove" data-id="${esc(item.id)}">移除</button></div></td></tr>`;
      }).join("")}</tbody></table></div>` : empty("没有匹配的自选标的", "调整筛选，或在市场样本中点击 ＋ 加入研究池。")}`,
    );
  }
  async function renderEvidence(subnav, isCurrent = beginManagementRender("research")) {
    const offset = state.evidenceOffset;
    const result = await api(`/api/decision/manage/evidence?${managementQuery({ ...state.evidenceFilter, limit: 100, offset })}`);
    if (!isCurrent()) return;
    state.evidence = result.items || [];
    state.evidencePage = pageMetadata(result, offset);
    const f = state.evidenceFilter;
    $("#pageContent").innerHTML = panel("统一证据库", `<div class="panel-body">${subnav}<form id="evidenceFilterForm" class="management-filters"><label class="filter-search">搜索证据<input name="q" type="search" value="${esc(f.q)}" placeholder="标题、摘要或来源"></label><label>来源类别<select name="sourceKind">${options(["BRIDGE", "MODEL", "USER", "MANUAL", "AI", ...state.evidence.map((x) => x.sourceKind), f.sourceKind], f.sourceKind, "全部来源")}</select></label><label>有效状态<select name="state">${["ACTIVE", "EXPIRED", "REVOKED", "ALL"].map((value) => `<option value="${value}" ${f.state === value ? "selected" : ""}>${({ ACTIVE: "有效", EXPIRED: "已过期", REVOKED: "已撤销", ALL: "全部状态" })[value]}</option>`).join("")}</select></label><button type="submit" class="button secondary">筛选</button></form><p class="form-help">质量结论来自证据本身；有效不代表已独立核验。撤销会保留历史记录。</p></div>${state.evidence.length ? `<div class="evidence-grid">${state.evidence.map((item) => `<article class="evidence-card"><div class="queue-top"><span>${esc(item.sourceKind)} · ${esc(item.evidenceType)}</span>${evidenceStateBadge(item.state)}</div><h3>${esc(item.title)}</h3><p class="management-note">${esc(item.summary || "尚无摘要")}</p><div class="tag-list">${badge(item.qualityStatus)}<span class="badge">覆盖 ${number(item.coverageBps / 100)}%</span></div><small class="source-line">有效至 ${esc(dateTime(item.validUntil))}</small><div class="form-actions"><button class="button secondary small" data-action="evidence-detail" data-id="${esc(item.id)}">详情与绑定</button><button class="text-button negative" data-action="evidence-revoke" data-id="${esc(item.id)}" ${item.state === "REVOKED" ? "disabled" : ""}>撤销</button></div></article>`).join("")}</div>` : empty("没有匹配的证据", "调整筛选，或在 AI 与 Bridge 页导入研究结果。")}${pagination("evidence", state.evidencePage)}`);
  }
  async function openEvidence(evidenceId) {
    const { evidence } = await api(`/api/decision/manage/evidence/${encodeURIComponent(evidenceId)}`);
    const scoped = String(evidence.sourceRef || "").startsWith("v5-task:");
    const symbol = evidence.symbol || evidence.payload?.symbol;
    const scope = scoped ? (await api("/api/v5/instrument?" + new URLSearchParams({mode:evidence.mode,symbol:symbol || ""}))) : null;
    if (scoped && !sameInstrument(scope?.instrument,{mode:evidence.mode,symbol})) throw Error("无法核对此证据的证券身份。");
    const { items } = scoped ? {items:scope.plans} : await api(`/api/decision/manage/plans?${managementQuery({ archived: "false" }, evidence.mode)}`);
    const matches = (p) => !scoped || window.matchesDeskRecord(scope.instrument,p);
    const recent = (items || []).filter((plan) => !plan.archived && matches(plan) && ["DRAFT", "RISK_PENDING", "READY"].includes(plan.status));
    const selected = state.plan;
    if (selected?.mode === evidence.mode && matches(selected) && selected.allowedCommands?.includes("ADD_PLAN_REVISION"))
      recent.push({ ...selected, thesis: selected.revisions?.at(-1)?.thesis || "" });
    const plans = [...new Map(recent.map((plan) => [plan.id, plan])).values()];
    const canBind = evidence.state === "ACTIVE" && plans.length > 0;
    showManagement("evidence-bind", evidence.title || "证据详情", `<div class="management-facts">${fact("质量 / 有效状态", badge(evidence.qualityStatus) + " " + evidenceStateBadge(evidence.state))}${fact("来源类别", esc(evidence.sourceKind))}${fact("来源引用", esc(evidence.sourceRef))}${fact("采集时间", esc(dateTime(evidence.capturedAt)))}${fact("有效期", esc(dateTime(evidence.validUntil)))}${fact("覆盖率", number(evidence.coverageBps / 100) + "%")}${fact("证据版本", "v" + esc(evidence.version))}</div><p class="thesis section-gap">${esc(evidence.summary || "暂无摘要")}</p><h3 class="section-gap">关联计划摘要</h3>${(evidence.linkedPlans || []).map((plan) => `<div class="fact-row"><span>${esc(plan.symbol)} · ${esc(plan.id)}</span><strong>${badge(plan.status)} 修订 ${esc(plan.revisionNo)}</strong></div>`).join("") || '<p class="form-help">尚未关联计划。</p>'}<details class="section-gap"><summary>查看原始载荷</summary><pre>${esc(JSON.stringify(evidence.payload ?? {}, null, 2))}</pre></details><div class="form-grid section-gap"><label class="wide">绑定到可修订计划<select name="planId" required ${canBind ? "" : "disabled"}>${plans.map((plan) => `<option value="${esc(plan.id)}" ${state.plan?.id === plan.id ? "selected" : ""}>${esc(plan.symbol)} · ${esc(labels[plan.status] || plan.status)} · ${esc(String(plan.thesis || "").slice(0, 70))}</option>`).join("")}</select></label></div><p class="form-help">${canBind ? "绑定将创建不可变的新修订，并使已有风险预检失效。证据质量不会因此改变。" : "最近候选中暂无可绑定计划，或证据已失效；只有有效证据可绑定到可修订计划。"}</p><p class="form-help">列出最近候选与当前所选计划；更多请在驾驶舱搜索并选择计划后回来绑定。</p>`, { entity: evidence, save: "通过新修订绑定", disabled: !canBind });
    if (scoped) Object.assign(state.management,{instrument:scope.instrument,planIds:new Set(plans.map(p=>p.id))});
  }
  function renderNow() {
    const quotes = [...state.workspace.market.quotes]
      .filter((q) => q.price !== null)
      .sort((a, b) => (b.changePct ?? -Infinity) - (a.changePct ?? -Infinity));
    $("#pageContent").innerHTML =
      `<div class="alert info">${state.workspace.local?"本地快照不含涨跌幅，以下仅列出有报价的标的。":"样本按涨跌幅排序，可带入回测验证。"}</div>${panel("样本观察排序", quoteTable(quotes))}`;
  }
  let dailyRequest = 0;
  async function renderDaily(includeHistory = false) {
    const current = currentVisit(), request = ++dailyRequest;
    const isolated = !!state.health?.fusionPolicy;
    const history = includeHistory === true;
    state.queueFilter = history ? "history" : "active";
    const q = isolated || history
      ? await api(`/api/decision-queue?mode=${state.mode}&history=${history ? "1" : "0"}`)
      : window.DecisionReads.queueFor(state.mode, latestQueue);
    if (!current() || request !== dailyRequest) return;
    state.workspace.queue = q;
    renderStrip();
    $("#pageContent").innerHTML =
      `<div class="filter-row">
        <button class="button ${history ? "secondary" : "primary"} small" data-action="queue-active">当前事项 ${esc(q.counts.open)}</button>
        <button class="button ${history ? "primary" : "secondary"} small" data-action="queue-history">${isolated ? "含历史记录" : "刷新队列并查看历史"}</button>
        <button class="button secondary small" data-action="notifications">启用本机提醒</button>
      </div><div class="queue-full">${queueList(q)}</div>`;
  }
  function queueList(queue) {
    if (queue.unavailable) return empty("队列快照暂不可用","连接恢复后会自动更新，也可手动刷新。");
    return queue.items.map(queueCard).join("") || empty("当前队列已清空", "完成事项后，底层事实解除会自动收敛。");
  }
  async function ensureRun(plan, requestedMode = state.mode) {
    return (
      await api("/api/decision/cockpit/workflows", {
        method: "POST",
        data: {
          mode:
            plan?.mode || (requestedMode === "fusion" ? "cn" : requestedMode),
          ...(plan ? { planId: plan.id } : {}),
        },
      })
    ).workflow;
  }
  async function command(type, target, payload = {}, entity = null) {
    if (!state.run) state.run = await ensureRun(state.plan);
    const result = await api("/api/decision/cockpit/commands", {
      method: "POST",
      key: id(type.toLowerCase()),
      entity,
      data: {
        commandId: id("command"),
        workflowId: state.run.id,
        type,
        ...(target ? { targetId: target } : {}),
        payload,
      },
    });
    // Confirmations need a targeted snapshot read; other commands must not announce an ambiguous result.
    if (type !== "CONFIRM_EXECUTION" && result.command &&
        (result.command.status !== "SUCCEEDED" || requiresManualReview(result.command)))
      throw Error("操作结果未知，请刷新核验，不要重复提交。");
    return result;
  }
  const requiresManualReview = (command) =>
    command?.status === "MANUAL_REVIEW" || command?.recovery?.remediation === "MANUAL_REVIEW";
  const sameInstrument = (a,b) => a && b && a.mode === b.mode && a.symbol === b.symbol;
  function confirmationDeadline(cap) {
    return Math.min(cap.preview.expiresAt, cap.preview.order.quoteCapturedAt + 5000,
      state.plan?.riskPreflights?.[0]?.expires_at ?? Infinity);
  }
  function validRisk(risk) {
    const account = state.planAccount;
    return risk && ["PASS", "WARN"].includes(risk.effectiveStatus || risk.status) &&
      risk.expires_at > Date.now() &&
      (!risk.account_entity_id || (account?.accountEntityId === risk.account_entity_id &&
        account.version === risk.account_version && account.valuationVersion === risk.valuation_version));
  }
  const needsReconciliation = (e) => ["OUTCOME_UNKNOWN", "RECONCILIATION_REQUIRED"].includes(e?.status);
  function hasPendingExecution(plan) {
    const execution = plan?.executions?.[0];
    return needsReconciliation(execution) || ["PREVIEWED", "CONFIRMING"].includes(execution?.status);
  }
  function canPreflight(plan) {
    return !hasPendingExecution(plan) && plan?.allowedCommands?.includes("RUN_RISK_PREFLIGHT");
  }
  function canPreview(plan) {
    const risk = plan?.riskPreflights?.[0], execution = plan?.executions?.[0];
    return validRisk(risk) && !hasPendingExecution(plan) && execution?.riskPreflightId !== risk.id &&
      plan.allowedCommands?.includes("CREATE_PAPER_PREVIEW");
  }
  function currentPreview(cap) {
    const plan = state.plan, execution = plan?.executions?.[0];
    return cap?.preview?.confirmationToken && cap.preview.order &&
      execution?.status === "PREVIEWED" && plan.id === execution.planId &&
      execution.id === cap.execution?.id && execution.version === cap.execution.version &&
      validRisk(plan.riskPreflights?.[0]) && execution.riskPreflightId === plan.riskPreflights[0].id &&
      plan.allowedCommands?.includes("CONFIRM_EXECUTION") && Date.now() < confirmationDeadline(cap);
  }
  // Reading a plan, including after a lost reply, must not start a new workflow.
  async function readCockpit(plan, isCurrent = () => true) {
    const params = new URLSearchParams({ mode: plan.mode, planId: plan.id });
    const { snapshot } = await api(`/api/decision/cockpit?${params}`);
    if (!isCurrent()) return false;
    if (snapshot.selectedPlan?.id !== plan.id || !sameInstrument(plan, snapshot.selectedPlan))
      throw Error("驾驶舱返回了不同计划，已停止交接。");
    const run = snapshot.workflow;
    state.run = run?.planId === plan.id && run.status === "ACTIVE" &&
      (run.expiresAt == null || run.expiresAt > (snapshot.serverTime ?? Date.now())) ? run : null;
    state.plan = snapshot.selectedPlan;
    state.planAccount = snapshot.account;
    state.evidenceInbox = snapshot.evidenceInbox || [];
    if (!currentPreview(state.capability)) state.capability = null;
    return true;
  }
  async function loadPlan(planId, isCurrent = () => true, expected = null) {
    if (!isCurrent()) return false;
    if (!planId) {
      state.plan = null;
      state.run = null;
      state.capability = null;
      return true;
    }
    const { plan } = await api(
      `/api/decision/plans/${encodeURIComponent(planId)}`,
    );
    if (!isCurrent()) return false;
    if (plan?.id !== planId || (expected && !sameInstrument(expected,plan))) throw Error("计划身份不匹配，请重新选择。");
    return readCockpit(plan, isCurrent);
  }
  function planStatus() {
    const p = state.plan;
    if (!p) return 0;
    const e = p.executions?.[0];
    if (["REVIEW_PENDING", "CLOSED"].includes(p.status)) return 6;
    if (needsReconciliation(e)) return 4;
    if (e?.status === "PREVIEWED") return state.capability ? 4 : 3;
    if (p.status === "ACTIVE") return 5;
    if (p.riskPreflights?.length) return 2;
    return 1;
  }
  function executionMessage(execution) {
    if (!execution) return "";
    if (state.executionNotice?.id === execution.id && !["BOUND", "EXPIRED"].includes(execution.status))
      return state.executionNotice.message;
    if (execution.status === "PREVIEWED" && !state.capability)
      return "一次性确认已失效。请释放当前预览后重新预检。";
    if (execution.status === "EXPIRED" && execution.riskPreflightId === state.plan?.riskPreflights?.[0]?.id)
      return execution.error?.code === "CAPABILITY_LOST" ? "预览已释放，请重新预检。" : "旧预览已失效，请重新预检。";
    if (needsReconciliation(execution))
      return execution.status === "RECONCILIATION_REQUIRED"
        ? "未找到对应成交，需人工核验。请按冻结订单号核对，不要重复下单。"
        : "成交结果未知，请核验成交结果，不要重复下单。";
    if (execution.status === "CONFIRMING") return "正在确认，请刷新核对结果，不要重复下单。";
    return "";
  }
  function executionControls(plan, execution) {
    const allowRelease = ["PREVIEWED", "PREVIEW_FAILED"].includes(execution?.status);
    return `<div class="form-actions">
      <button class="button primary" data-action="risk" ${canPreflight(plan) ? "" : "disabled"}>运行风险预检</button>
      <button class="button secondary" data-action="preview" ${canPreview(plan) ? "" : "disabled"}>冻结 Paper 预览</button>
      ${allowRelease && !state.capability ? '<button class="text-button" data-action="release">释放当前预览</button>' : ""}
      ${needsReconciliation(execution) ? '<button class="button danger" data-action="reconcile">核验成交结果</button>' : ""}
    </div>`;
  }
  function confirmationHtml() {
    const cap = state.capability;
    if (!cap) return "";
    const order = cap.preview.order;
    return `<div class="confirm-panel" id="decisionConfirmCard"><div class="eyebrow">EXPLICIT CONFIRMATION</div><h3>确认这笔模拟交易</h3>${fact("证券 / 方向", `${esc(order.symbol)} / ${order.side === "BUY" ? "买入" : "卖出"}`)}${fact("成交数量", number(order.shares, 0) + " 股")}${fact("预计成交价", number(order.executionPrice) + " " + esc(order.tradeCurrency))}${fact("本币现金影响", number(order.baseAmount) + " " + esc(order.baseCurrency))}${fact("费用 / 滑点", number(order.fees) + " / " + number(order.slippage) + " " + esc(order.tradeCurrency))}${fact("来源 / FX", esc(order.quoteSource) + " / " + number(order.fx?.rate, 6))}<p class="source-line" id="confirmCountdown">确认能力有效至 ${new Date(confirmationDeadline(cap)).toLocaleTimeString("zh-CN")}</p><button class="button primary" data-action="confirm">确认模拟成交</button><button class="text-button" data-action="release">取消并释放</button></div>`;
  }
  async function renderCockpit() {
    const isCurrent = beginManagementRender("plans");
    const offset = state.planOffset;
    const listing = await api(`/api/decision/manage/plans?${managementQuery({ ...state.planFilter, limit: 100, offset })}`);
    if (!isCurrent()) return;
    const plans = listing.items || [];
    state.managedPlans = plans;
    state.planPage = pageMetadata(listing, offset);
    const target = state.instrumentTarget;
    if (target && target.mode === state.mode && state.planFilter.q === target.id) {
      await loadPlan(target.id, isCurrent, target);
    } else if (!state.plan || !plans.some((p) => p.id === state.plan.id))
      await loadPlan(plans[0]?.id, isCurrent);
    else await loadPlan(state.plan.id, isCurrent);
    if (!isCurrent()) return;
    paintCockpit();
  }
  function paintCockpit() {
    const plans = state.managedPlans;
    const p = state.plan,
      e = p?.executions?.[0],
      r = p?.riskPreflights?.[0];
    const revision = p?.revisions?.at(-1);
    const stage = planStatus();
    const riskStatus = r?.effectiveStatus || r?.status;
    const riskLabel = ["PASS", "WARN"].includes(riskStatus) && !validRisk(r) ? "EXPIRED" : riskStatus;
    const message = executionMessage(e);
    const recovery = message ? esc(message + (e?.clientOrderId ? " 订单号：" + e.clientOrderId : "")) : "";
    $("#pageContent").innerHTML =
      `<div class="stepper" id="decisionSteps">${["证据", "计划", "风险", "预览", "确认", "持仓", "复盘"].map((label, i) => `<div class="step ${i === stage ? "active" : i < stage ? "done" : ""}"><i>${i + 1}</i>${label}</div>`).join("")}</div>${recovery ? `<div class="alert" id="decisionRecovery">${recovery}</div>` : '<div id="decisionRecovery" hidden></div>'}<div class="layout"><div class="stack">${panel("决策计划", `<div class="panel-body"><div id="decisionPlanList" class="plan-list">${plans.map((plan) => `<button class="plan-choice ${p?.id === plan.id ? "selected" : ""}" data-action="select-plan" data-id="${esc(plan.id)}"><div><strong>${esc(plan.symbol)} <small>${esc(plan.mode.toUpperCase())}</small></strong>${badge(plan.status)}</div><p>修订 ${plan.currentRevisionNo} · v${plan.version} · ${new Date(plan.updatedAt).toLocaleString("zh-CN")}</p></button>`).join("") || empty("创建第一个决策计划", "先写观点与失效条件。")}</div></div>`)}${p ? panel("计划与风险预演", `<div class="panel-body"><div class="thesis">${esc(revision?.thesis)}</div><div class="source-line">计划 ${esc(p.id)} · 修订 ${p.currentRevisionNo}</div><div class="form-grid section-gap"><label>执行角色<select id="actionRole"><option value="${p.status === "ACTIVE" ? "ADD" : "ENTRY"}">${p.status === "ACTIVE" ? "增加仓位 ADD" : "首次建仓 ENTRY"}</option><option value="REDUCE">减少仓位 REDUCE</option><option value="EXIT">结束周期 EXIT</option></select></label><label>数量（股）<input id="riskShares" type="number" min="1" step="1" value="${esc(revision?.target_shares || 100)}"></label></div><div id="decisionRiskCard" class="section-gap">${fact("风险结论", r ? badge(riskLabel) : "尚未预检")}${fact("数据覆盖率", r ? number(r.coverage_bps / 100, 0) + "%" : "—")}${fact("预检有效至", r ? new Date(r.expires_at).toLocaleTimeString("zh-CN") : "—")}${fact("执行状态", e ? badge(e.status) : "尚未创建")}${r?.result?.scenario?.reasons ? `<pre>${esc(JSON.stringify(r.result.scenario.reasons, null, 2))}</pre>` : ""}</div>${executionControls(p, e)}${confirmationHtml()}</div>`, badge(p.status)) : ""}</div><aside class="stack">${panel("当前计划事实", p ? `<div class="panel-body">${fact("标的", esc(p.symbol))}${fact("币种", esc(revision?.currency))}${fact("计划数量", number(revision?.target_shares, 0))}${fact("失效价", revision?.stop_price_e6 ? number(revision.stop_price_e6 / 1000000) : "未设置")}${fact("证据数量", String(p.revisions?.at(-1)?.evidenceIds?.length || 0))}${fact("乐观锁版本", "v" + p.version)}<button class="text-button section-gap" data-action="revise">修订当前观点 →</button></div>` : empty("尚未选择计划"))}${panel("可信研究证据", `<div class="panel-body"><p class="muted">Bridge 成功作业须验证摘要后才能进入 Evidence。当前 ${state.evidenceInbox?.length || 0} 份成功作业。</p><button class="text-button section-gap" data-tab="openclaw">运行研究并导入证据 →</button></div>`)}</aside></div>`;
    const list = $("#decisionPlanList");
    const f = state.planFilter;
    list.insertAdjacentHTML("beforebegin", `${pagination("plans", state.planPage)}<form id="planFilterForm" class="management-filters plan-filters"><label class="filter-search">搜索代码 / 观点<input name="q" type="search" value="${esc(f.q)}" placeholder="证券代码或核心论点"></label><label>计划状态<select name="status">${options(["DRAFT", "RISK_PENDING", "READY", "PREVIEWED", "ACTIVE", "REVIEW_PENDING", "CLOSED", "CANCELLED", "EXPIRED"], f.status, "全部状态")}</select></label><label>归档范围<select name="archived">${[["false", "未归档"], ["true", "仅归档"], ["all", "全部"]].map(([value, text]) => `<option value="${value}" ${f.archived === value ? "selected" : ""}>${text}</option>`).join("")}</select></label><button type="submit" class="button secondary">筛选</button></form>`);
    list.innerHTML = plans.map((plan) => {
      const blocked = archiveBlockedReason(plan);
      return `<article class="managed-plan"><button class="plan-choice ${p?.id === plan.id ? "selected" : ""}" data-action="select-plan" data-id="${esc(plan.id)}"><div><strong>${esc(plan.symbol)} <small>${esc(plan.mode.toUpperCase())}</small></strong>${badge(plan.status)}</div><p class="management-note">${esc(plan.thesis || "暂无观点摘要")}</p><p>修订 ${esc(plan.currentRevisionNo)} · v${esc(plan.version)} · ${esc(dateTime(plan.updatedAt))}${plan.archived ? " · 已归档" : ""}</p></button><div class="managed-plan-actions"><button class="text-button" data-action="plan-compare" data-id="${esc(plan.id)}" ${plan.currentRevisionNo < 2 ? 'disabled title="至少有两次修订才能比较"' : ""}>修订比较</button><button class="text-button" data-action="plan-archive" data-id="${esc(plan.id)}" ${blocked ? `disabled title="${esc(blocked)}"` : ""}>${plan.archived ? "恢复" : "归档"}</button>${blocked ? `<small>${esc(blocked)}</small>` : ""}</div></article>`;
    }).join("") || empty("没有匹配的计划", "调整搜索、状态或归档范围，或创建新的决策草稿。");
    if (p) {
      const reviseButton = document.querySelector('[data-action="revise"]');
      if (reviseButton) {
        reviseButton.disabled = !p.allowedCommands?.includes("ADD_PLAN_REVISION");
        reviseButton.title = reviseButton.disabled ? "当前状态不可修订；请先释放预览或处理现有执行" : "修订后旧预检将失效";
        reviseButton.insertAdjacentHTML("afterend", `<button class="text-button negative section-gap" data-action="plan-cancel" ${p.status === "DRAFT" && p.allowedCommands?.includes("TRANSITION_PLAN") ? "" : 'disabled title="只有草稿可取消；其他状态请完成原有工作流"'}>取消草稿</button>`);
      }
    }
    if (r && r.expires_at > Date.now() && $("#actionRole"))
      $("#actionRole").value = r.action_role;
  }
  function archiveBlockedReason(plan) {
    if (plan.archived) return "";
    if (!["CLOSED", "CANCELLED", "EXPIRED"].includes(plan.status))
      return "只有已关闭、已取消或已失效计划可归档 / 恢复";
    if (plan.episodes?.some((episode) => episode.status === "OPEN") ||
      plan.executions?.some((execution) => ["PREVIEWED", "CONFIRMING", "OUTCOME_UNKNOWN", "RECONCILIATION_REQUIRED"].includes(execution.status)) ||
      state.workspace.account?.positions.some((position) => position.symbol === plan.symbol &&
        String(position.market || position.mode || "").toUpperCase() === String(plan.market || plan.mode || "").toUpperCase() && Number(position.shares) > 0))
      return "仍有持仓或未决执行，请先在原工作流中处理";
    return "";
  }
  async function openPlanCompare(planId) {
    const { plan } = await api(`/api/decision/plans/${encodeURIComponent(planId)}`);
    const revisions = plan.revisions || [];
    if (revisions.length < 2) throw new Error("至少有两次修订才能比较");
    const last = plan.currentRevisionNo;
    showManagement("plan-compare", `${plan.symbol} · 修订比较`, `<div class="form-grid"><label>比较起点<select name="from">${revisions.map((revision) => `<option value="${esc(revision.revision_no)}" ${revision.revision_no === last - 1 ? "selected" : ""}>修订 ${esc(revision.revision_no)}</option>`).join("")}</select></label><label>比较终点<select name="to">${revisions.map((revision) => `<option value="${esc(revision.revision_no)}" ${revision.revision_no === last ? "selected" : ""}>修订 ${esc(revision.revision_no)}</option>`).join("")}</select></label></div><div id="revisionComparison" class="section-gap"></div>`, { entity: plan, save: "比较修订" });
    await compareRevisions(plan.id, last - 1, last);
  }
  async function openRevisionDialog() {
    const plan = state.plan;
    if (!plan?.allowedCommands?.includes("ADD_PLAN_REVISION"))
      throw new Error("当前计划不可修订，请先释放预览或处理现有执行");
    const revision = plan.revisions.at(-1);
    const evidenceIds = revision.evidenceIds || [];
    const details = await Promise.allSettled(evidenceIds.map((evidenceId) =>
      api(`/api/decision/manage/evidence/${encodeURIComponent(evidenceId)}`)));
    const evidenceOptions = evidenceIds.map((evidenceId, index) => {
      const item = details[index].status === "fulfilled" ? details[index].value.evidence : null;
      return `<label class="evidence-option"><input type="checkbox" name="evidenceIds" value="${esc(evidenceId)}" checked><span>${esc(item?.title || evidenceId)}<small>${esc(evidenceId)} · ${item ? `${evidenceStateBadge(item.state)} ${badge(item.qualityStatus)}` : "详情暂不可用，保留原引用"}</small></span></label>`;
    }).join("");
    showManagement("plan-revise", `${plan.symbol} · 修订计划`, `<div class="form-grid"><label class="wide">核心论点<textarea name="thesis" rows="4" maxlength="4000" required>${esc(revision.thesis)}</textarea></label><label>目标股数<input name="shares" type="number" min="1" step="1" value="${esc(revision.target_shares)}" placeholder="留空则保留预算式计划"></label><label>失效价 / 止损参考<input name="stopPrice" type="number" min="0" step="any" value="${esc(revision.stop_price_e6 == null ? "" : revision.stop_price_e6 / 1000000)}" placeholder="留空清除此参考价"></label><label>最大滑点（bps）<input name="maxSlippageBps" type="number" min="0" max="10000" step="1" required value="${esc(revision.max_slippage_bps)}"></label><div class="wide"><h3>当前关联证据</h3><div class="evidence-options section-gap">${evidenceOptions || '<p class="form-help">当前修订没有关联证据。</p>'}</div></div>${reasonField("修订理由")}</div><p class="form-help">取消勾选可移除失效引用。保存仅创建新修订，不删除证据或历史；预算、入场区间和止盈参数保持不变，已有预检将失效。</p>`, { entity: plan, save: "保存计划新修订" });
  }
  function revisionDifferenceValue(value, field) {
    if (value == null) return "未设置";
    if (typeof field === "string" && field.endsWith("_e6") && typeof value === "number") return String(value / 1000000);
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  }
  async function compareRevisions(planId, from, to) {
    const result = await api(`/api/decision/manage/plans/${encodeURIComponent(planId)}/compare?${new URLSearchParams({ from, to })}`);
    const display = revisionDifferenceValue;
    const names = { thesis: "核心论点", target_shares: "目标股数", budget_e6: "预算（原币）", currency: "币种", entry_min_e6: "入场下限（原币）", entry_max_e6: "入场上限（原币）", stop_price_e6: "失效参考价（原币）", take_price_e6: "止盈参考价（原币）", max_slippage_bps: "最大滑点（bps）", change_reason: "修订理由" };
    $("#revisionComparison").innerHTML = `<p class="form-help">修订 ${esc(from)} → ${esc(to)}，只读比较不会修改计划。价格与预算按修订币种显示。</p>${result.changes?.length ? `<div class="table-scroll"><table class="comparison-table"><thead><tr><th>字段</th><th>调整前</th><th>调整后</th></tr></thead><tbody>${result.changes.map((change) => `<tr><td>${esc(names[change.field] || change.field)}</td><td>${esc(display(change.before, change.field))}</td><td>${esc(display(change.after, change.field))}</td></tr>`).join("")}</tbody></table></div>` : '<p class="form-help">这两次修订没有字段变化。</p>'}<h3 class="section-gap">证据变更</h3>${fact("新增证据", esc((result.evidenceAdded || []).map(display).join("、") || "无"))}${fact("移除证据", esc((result.evidenceRemoved || []).map(display).join("、") || "无"))}`;
  }
  async function renderRisk() {
    const isCurrent = beginManagementRender("risk");
    const policyMode = state.mode === "fusion" ? "cn" : state.mode;
    const result = await api(`/api/decision/manage/risk-policy?${managementQuery({}, policyMode)}`);
    if (!isCurrent()) return;
    if (result.policy?.id !== `risk:${policyMode}`)
      throw new Error("风险配置与当前市场不一致，请刷新后重试");
    state.riskPolicy = result.policy;
    const account = state.workspace.account, amounts = accountAmounts(account);
    const policyEditor = `<div class="panel-body"><form id="riskPolicyForm"><div class="form-grid">${riskFields.map(([key, label]) => `<label>${label}（%）<input name="${key}" type="number" min="0" max="100" step="0.01" required value="${esc(Number(state.riskPolicy.policy[key]) / 100)}"></label>`).join("")}${reasonField("调整理由")}</div><p class="form-help">${state.mode === "fusion" ? "亚太全景下编辑沪深 A 股策略；切换市场可编辑对应策略。" : "策略按当前市场生效。"}提交整数基点，1% = 100 bps。保存会使旧预检失效；已有待确认预览须先释放，不会改变冻结交易。</p><div id="riskPolicyError" class="alert error section-gap" role="alert" hidden></div><div class="form-actions"><button class="button primary" type="submit">保存风险边界新版本</button><button class="button secondary" type="button" data-action="risk-history">查看版本历史</button><button class="text-button" type="button" data-tab="sim">进入驾驶舱 →</button></div></form></div>`;
    const positions = !Array.isArray(account?.positions) ? empty("暂无持仓记录") : account.positions.length
      ? `<div class="table-scroll"><table><thead><tr><th>证券</th><th>市场</th><th>数量</th><th>平均成本</th><th>币种</th></tr></thead><tbody>${account.positions.map((position) => `<tr><td>${esc(position.symbol)}</td><td>${esc(position.market)}</td><td class="mono">${number(position.shares, 0)}</td><td class="mono">${number(position.avgCost)}</td><td>${esc(position.tradeCurrency)}</td></tr>`).join("")}</tbody></table></div>`
      : empty("当前账户暂无持仓", "在驾驶舱完成显式确认后，持仓与现金会原子更新。");
    const metric = (value, unit) => Number.isFinite(value) ? number(value) + unit : "—";
    const accountFacts = !account ? empty("未创建模拟账户", "查看此页不会创建账户或记录估值。") :
      `<div class="panel-body">${fact("估值状态", badge(amounts.status))}
        ${fact("估值覆盖率", metric(amounts.coverage, "%"))}
        ${fact("总权益", metric(amounts.equity, " CNY"))}
        ${fact("仓位市值", metric(amounts.marketValue, " CNY"))}
        ${fact("现金占比", metric(amounts.cashShare, "%"))}
        ${fact("账户版本", "v" + esc(account.version))}</div>`;
    $("#pageContent").innerHTML = `<div class="ws-risk"><div class="stack">${panel("账户风险事实", accountFacts)}
      ${panel("持仓与执行来源", positions)}</div>
      ${panel("当前风险边界", policyEditor, `${esc(policyMode.toUpperCase())} · v${esc(state.riskPolicy.version)}`)}</div>`;
  }

  const reviewTime = value => {
    if (value == null || value === "") return "—";
    const date = new Date(value);
    return Number.isFinite(date.getTime())
      ? date.toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})
      : "—";
  };
  function reviewOrders(orders) {
    if (!orders?.length) return empty("暂无模拟成交");
    const money = value => number(typeof value === "string" && !value.trim() ? null : value);
    return `<div class="table-scroll"><table aria-label="模拟成交记录"><thead><tr>
      <th>成交时间 · 北京</th><th>证券</th><th>方向</th><th>数量</th><th>成交价</th><th>币种</th><th>来源</th><th>费用</th>
      </tr></thead><tbody>${orders.map(o => `<tr>
      <td class="mono">${reviewTime(o.createdAt)}</td>
      <td>${esc(o.symbol || "—")}</td>
      <td>${o.side === "BUY" ? "买入" : o.side === "SELL" ? "卖出" : esc(o.side || "—")}</td>
      <td class="mono">${number(o.shares,0)}</td>
      <td class="mono">${money(o.executionPrice ?? o.price)}</td>
      <td>${esc(o.tradeCurrency || "—")}</td>
      <td>${o.executionOrigin ? badge(o.executionOrigin) : "—"}</td>
      <td class="mono">${money(o.fees ?? o.fee)}</td></tr>`).join("")}</tbody></table></div>`;
  }
  function reviewMetrics(analytics) {
    if (!analytics) return empty("周统计暂不可用","仍可查阅下方持仓周期和模拟成交。");
    const amount = value => number(value == null ? null : value / 1000000);
    return `<div class="result-metrics">
      <div><label>已关闭复盘</label><strong>${number(analytics.closedCount,0)}</strong></div>
      <div><label>已实现盈亏</label><strong>${amount(analytics.realizedPnlE6)}</strong></div>
      <div><label>成交费用</label><strong>${amount(analytics.feesE6)}</strong></div>
      <div><label>滑点成本</label><strong>${amount(analytics.slippageE6)}</strong></div>
    </div>`;
  }
  async function renderReview() {
    const current = currentVisit();
    const analytics = state.workspace.analytics;
    const plans = state.workspace.plans;
    const details = await Promise.all(
      plans
        .slice(0, 25)
        .map((p) => api(`/api/decision/plans/${p.id}`).then((x) => x.plan)),
    );
    if (!current()) return;
    const reviewable = details.flatMap((p) =>
      p.episodes
        .filter(
          (e) =>
            e.status === "CLOSED" &&
            !p.reviews.some(
              (r) => r.episode_id === e.id && r.status === "CLOSED",
            ),
        )
        .map((e) => ({ p, e })),
    );
    state.reviewable = reviewable;
    $("#pageContent").innerHTML =
      `${reviewMetrics(analytics)}<div class="ws-review">${panel("待完成的持仓周期", reviewable.length ? `<div class="panel-body">${reviewable.map(({ p, e }, i) => `<div class="fact-row"><span>${esc(p.symbol)} · ${reviewTime(e.closed_at)}</span><button class="button secondary small" data-action="review-episode" data-index="${i}">填写复盘</button></div>`).join("")}</div>` : empty("暂无待复盘周期", "在驾驶舱选择 EXIT 并确认卖出后，这里会出现可复盘的周期。"))}${panel("模拟成交记录", reviewOrders(state.workspace.account?.orders))}</div>`;
  }
  async function renderLab() {
    const strategies = state.workspace.strategies;
    const inputs = `<form id="backtestForm" class="panel-body"><div class="form-grid"><label>证券代码<input name="symbol" value="${state.mode === "hk" ? "00700" : state.mode === "jp" ? "7203.T" : state.mode === "kr" ? "005930.KS" : "600000"}" required></label><label>策略<select name="type" id="strategyType">${strategies.map((s) => `<option value="${esc(s.id)}">${esc(s.label)}</option>`).join("")}</select></label><label class="wide">策略参数（JSON）<textarea name="params" id="strategyParams" rows="3" class="code-area">${esc(JSON.stringify(strategies[0]?.defaults || {}, null, 2))}</textarea></label></div><div class="form-actions"><button type="submit" class="button primary">运行历史回测与滚动验证</button><span class="muted">${state.workspace.dataMode==="live"?"运行时联网读取日线":"演示行情"}</span></div></form>`;
    const formula = `<form id="tdxForm" class="panel-body"><label class="muted">公式<textarea name="formula" class="code-area">MA5:=MA(CLOSE,5);\nMA20:=MA(CLOSE,20);\nXG:CROSS(MA5,MA20);</textarea></label><div class="form-actions"><button class="button secondary" type="submit">解析并执行公式</button><small>使用上方证券与当前市场的历史日线，实时模式会联网</small></div><pre id="tdxResult" class="section-gap"></pre></form>`;
    const output = state.backtest ? backtestResultHtml(state.backtest) :
      panel("滚动验证",`<div class="ws-lab-empty">
        ${empty("还没有回测结果","选择标的与策略，手动运行后查看权益曲线、回撤、成交和滚动验证。")}
        <footer>${fact("验证对象", "单一证券 · 历史日线")}${fact("执行范围","研究日志 · 不产生订单")}</footer>
      </div>`);
    $("#pageContent").innerHTML = `<div class="ws-analysis">
      ${panel("策略设置",inputs,esc(profiles[state.mode]?.label || "沪深 A 股"))}
      <div id="backtestResult" aria-live="polite">${output}</div>
    </div><div class="section-gap">${panel("通达信公式研究",formula)}</div>`;
    if (state.backtest) renderBacktestChart(state.backtest);
  }
  function backtestResultHtml(result) {
    const m = result.metrics || {};
    return panel(
      "回测结果",
      `<div class="panel-body"><div class="result-metrics">${[
        ["区间收益", m.totalReturnPct, "%"],
        ["最大回撤", m.maxDrawdownPct, "%"],
        ["Sharpe", m.sharpeRatio ?? m.sharpe, ""],
        ["交易数量", m.totalTrades ?? result.trades?.length, ""],
      ]
        .map(
          ([label, value, suffix]) =>
            `<div><label>${label}</label><strong>${number(value)}${suffix}</strong></div>`,
        )
        .join(
          "",
        )}</div><div id="backtestChart" class="chart"></div>${fact("滚动验证", esc(result.validation?.verdict || result.validation?.error || "样本不足"))}${fact("数据来源", esc(result.source) + " / " + esc(result.dataMode))}<p class="source-line">${esc(result.symbol)} · ${esc(result.type)} · 回测结果保存在本机研究日志。</p></div>`,
    );
  }
  function renderBacktestChart(result) {
    const values = result.curve || result.equityCurve || [];
    if (Array.isArray(values) && values.length)
      lineChart(
        $("#backtestChart"),
        values.map((x, i) => ({
          date: x.date || String(i),
          close: x.equity ?? x.value ?? x.totalEquity ?? 0,
        })),
        { equity: true },
      );
  }
  async function renderEvolution() {
    const current = currentVisit();
    const result = await api("/api/workbench/journal");
    if (!current()) return;
    $("#pageContent").innerHTML =
      `<div class="two-columns">${panel("个人纪律观察", `<div class="panel-body">${fact("已关闭周期", String(result.analytics.closedCount))}${fact("模式评价", result.analytics.closedCount < 20 ? "数据积累期（至少 20 个关闭周期）" : "可开始分组复查")}${fact("反馈口径", "记录 → 验证 → 调整")}<p class="form-help">记录哪些判断被证伪、哪些动作没有按计划执行。小样本不生成确定性的能力或收益评分。</p></div>`)}${panel("写下一条改进", `<form class="panel-body" id="journalForm"><textarea name="content" rows="4" maxlength="8000" required placeholder="下一次，只改变一件什么事？"></textarea><div class="form-actions"><button class="button primary" type="submit">保存改进记录</button></div></form>`)}</div><div class="section-gap">${panel("研究与改进日志", result.notes.length ? result.notes.map((n) => `<div class="note-item"><small>${new Date(n.created_at).toLocaleString("zh-CN")} · ${esc(n.kind)}</small><p>${esc(n.kind === "backtest" ? "已保存一次策略回测，可在策略实验室重新验证。" : n.content)}</p></div>`).join("") : empty("还没有改进记录"))}</div>`;
  }

  function aiResultHtml(item) {
    if (!item)
      return empty(
        "尚无真实模型研究结果",
        "手动运行后在这里查看；上游失败不会生成替代结论。",
      );
    const a = item.analysis;
    return `<article class="note-item"><div class="queue-top"><strong>${esc(profiles[item.mode].label)} · ${esc(item.symbol)} · ${esc(item.model)}</strong>${badge("AI_UNVERIFIED")}</div><p>${esc(a.summary)}</p>${fact("研究意见", esc({ OBSERVE: "保持观察", RESEARCH_ENTRY: "研究建仓可能性", RESEARCH_EXIT: "研究减仓可能性" }[a.recommendation]))}${fact("模型主观确信度", number(a.confidence, 0) + "%（不是预测胜率）")}<div class="two-columns"><div><h3>支持论据</h3><ul>${a.bullCase.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div><div><h3>反向风险</h3><ul>${a.bearCase.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div></div><h3>失效条件</h3><ul>${a.invalidation.map((x) => `<li>${esc(x)}</li>`).join("")}</ul><p class="source-line">来源：${esc(item.facts.quote.source)} · 行情时间 ${new Date(item.facts.quote.capturedAt).toLocaleString("zh-CN")} · ${esc(item.facts.quote.quality)}；历史截止 ${esc(item.facts.history.asOf)}；模型生成 ${new Date(item.generatedAt).toLocaleString("zh-CN")}</p><p class="form-help">${esc(item.warning)}</p><button class="button secondary section-gap" data-action="ai-draft" data-id="${esc(item.id)}">载入决策草稿（不下单）</button></article>`;
  }
  const defaultSymbol = mode => ({cn:"600000",hk:"00700",jp:"7203.T",kr:"005930.KS"})[mode] || "600000";
  // The research list is shared by all markets. The combined workspace's
  // input follows its existing default (CN); a saved record cannot switch it.
  const researchMode = () => state.mode === "fusion" ? "cn" : state.mode;
  function sameResearchMarket(item) {
    return item?.mode === researchMode() && typeof item.symbol === "string" && !!item.symbol;
  }
  async function researchRecord(id) {
    const current = currentVisit();
    const expected = state.aiResult?.id === id ? state.aiResult : state.aiRecords?.find(item=>item.id===id);
    if (!id || !sameResearchMarket(expected)) throw Error("研究记录与当前市场不符，请切换市场后重新打开。");
    const item = expected === state.aiResult ? expected :
      await api("/api/ai/research/" + encodeURIComponent(id));
    if (!current() || item?.id !== id || !sameInstrument(item,expected) || !sameResearchMarket(item))
      throw Error("研究标的发生变化，请刷新后重试。");
    return item;
  }
  function aiPanel(status, items, available) {
    const label = status.unavailable ? "模型状态暂不可用" : !status.configured
      ? "尚未配置真实模型"
      : status.busy
        ? "正在生成"
        : status.lastError
          ? "上游调用失败"
          : status.verified
            ? "实际生成已验证"
            : "已配置，实际生成待验证";
    const current = sameResearchMarket(state.aiResult) ? state.aiResult : items[0];
    const symbol = current?.symbol || defaultSymbol(researchMode());
    const inputs = `<div class="panel-body">
      <form id="aiResearchForm"><label>${esc(profiles[researchMode()].label)} · 研究证券代码<input name="symbol" value="${esc(symbol)}" required maxlength="32"></label><label class="section-gap">研究问题<textarea name="question" rows="4" maxlength="2000" required>基于来源快照，分析机会、风险和观点失效条件。若数据已过期，请说明限制。</textarea></label><div class="form-actions"><button class="button primary" type="submit" ${!status.configured || state.aiBusy || state.workspace.dataMode !== "live" ? "disabled" : ""}>运行真实 AI 分析</button></div><p class="form-help">仅发送所选标的的公开报价、历史统计和问题至 ${esc(status.endpointHost || "配置服务")}，不发送账户明细。模型调用可能收费；仅手动执行，失败不自动重试。</p></form>
      ${status.lastError ? `<div class="alert error section-gap">${esc(status.lastError.message)}${status.retryAt > Date.now() ? ` 等待至 ${new Date(status.retryAt).toLocaleTimeString("zh-CN")} 后可手动重试。` : ""}</div>` : ""}
      <details class="ws-model" id="modelInfo"><summary>模型与连接 · ${esc(label)}</summary>
        ${fact("模型 / 协议", esc(status.model || "未设置") + " / " + esc(status.protocol))}${fact("服务地址", esc(status.endpointHost || "未设置"))}${fact("模型列表检查", status.modelsCheckedAt ? new Date(status.modelsCheckedAt).toLocaleString("zh-CN") : "尚未检查")}<button class="text-button section-gap" data-action="ai-check" ${status.configured ? "" : "disabled"}>检查模型连接（不生成分析）</button>
      </details>
    </div>`;
    const results = `<div id="aiResults" aria-live="polite">${available || current
      ? aiResultHtml(current) : empty("研究记录暂不可用","请稍后刷新，尚无法核对历史报告。")}</div>
      ${items.length ? `<details class="ws-saved"><summary>已保存的研究（${items.length}）</summary>
        ${items.slice(0,10).map(x=>`<button class="text-button" data-action="ai-open" data-id="${esc(x.id)}">${esc(x.symbol)} · ${dateTime(x.generatedAt)}</button>`).join("<br>")}
      </details>` : ""}`;
    return `<div class="ws-analysis">${panel("研究问题",inputs,esc(status.model || label))}
      ${panel("研究结果",results, current?"待人工复核":"本机记录")}</div>`;
  }
  function updateFeatures(health) {
    showFusionPolicy(health.fusionPolicy);
    window.DecisionShell?.setHealth(health);
    const features = new Set(Array.isArray(health.features) ? health.features : []);
    document.querySelectorAll("[data-feature]").forEach(link => {
      link.hidden = !features.has(link.dataset.feature);
    });
    marketDataEnabled = features.has("market-data-center");
    $("#marketViews").hidden = !marketDataEnabled;
    return features;
  }
  async function renderSystem() {
    const current = currentVisit();
    const health = await api("/api/health");
    if (!current()) return;
    const features = updateFeatures(health);
    const historyLinks = [
      features.has("team") && '<a class="button secondary" href="/team-discuss.html" target="_blank" rel="noopener">查看团队讨论历史</a>',
      features.has("knowledge") && '<a class="button secondary" href="/knowledge-base.html" target="_blank" rel="noopener">打开知识库</a>',
    ].filter(Boolean).join("");
    const [connection, research, recovery, jobs] = await Promise.all([
      optionalRead("/api/ai/status"),
      optionalRead("/api/ai/research"),
      optionalRead("/api/workbench/recovery-report"),
      optionalRead("/api/workbench/jobs"),
    ]);
    if (!current()) return;
    const w = state.workspace;
    const aiStatus = connection ?? {configured:false, unavailable:true};
    state.aiStatus = aiStatus;
    state.aiRecords = (research?.items || []).filter(sameResearchMarket);
    const savedJobs = jobs?.jobs || [];
    state.jobs = [...savedJobs, ...state.jobs.filter(job=>!savedJobs.some(saved=>saved.id === job.id))];
    $("#pageContent").innerHTML =
      `${aiPanel(aiStatus, state.aiRecords, Array.isArray(research?.items))}<div class="system-grid section-gap">${[
        {
          icon: "⇄",
          title: "Bridge 常驻能力",
          text: `${health.bridge?.workers?.filter((x) => x.ready).length ?? "—"} / ${health.bridge?.workers?.length ?? "—"} 个研究进程就绪。任务需手动发起。`,
        },
        {
          icon: "◇",
          title: "原子模拟账本",
          text: "Paper v3 与 Decision 共库；资金、持仓、订单绑定和审计共同提交。",
        },
        {
          icon: "≡",
          title: "本地决策队列",
          text: "事件稳定去重、确认知晓、延期唤醒、版本替代与自动解除。",
        },
      ]
        .map(
          (x) =>
            `<section class="system-card"><span class="system-icon">${x.icon}</span><h3>${x.title}</h3><p>${x.text}</p></section>`,
        )
        .join(
          "",
        )}</div><div class="two-columns section-gap">${panel("研究作业", `<div class="panel-body"><p class="muted">作业由常驻 Python Worker 执行，结果持久化后可验证并提升为决策证据。</p><div class="form-actions"><button class="button primary" data-action="bridge-job">运行市场研究</button><button class="button secondary" data-action="news">读取新闻研究</button></div>${state.promotedEvidence ? `<div class="alert info">已验证 Evidence：${esc(state.promotedEvidence.id)}<br><button class="text-button" data-action="attach-evidence">绑定到当前可修订计划 →</button></div>` : ""}${jobs ? "" : '<p class="form-help">作业列表暂不可用，可能仅显示本次打开的记录。</p>'}<div id="jobList" class="section-gap">${state.jobs.map(jobHtml).join("") || '<span class="muted">尚未创建本次会话的研究作业。</span>'}</div><div id="newsList" class="section-gap"></div></div>`)}${panel("恢复与数据状态", `<div class="panel-body">${fact("系统版本", health.version ? esc("V" + String(health.version).replace(/^v/i, "")) : "V5")}${fact("数据模式", badge(w.dataMode === "demo" ? "DEMO" : "LIVE"))}${fact("恢复来源", esc(recovery?.source || "暂不可用"))}${fact("AI 接入边界", "手动研究，不自动下单")}<p class="form-help">演示与实时使用独立账本目录。实时启动：<code>APAC_DATA_MODE=live</code>；行情与 FX 过期时保持阻断。</p>${historyLinks ? `<div class="form-actions">${historyLinks}</div>` : ""}</div>`)}</div>`;
  }
  function jobHtml(job) {
    return `<div class="note-item"><div class="queue-top"><strong>${esc(job.action)}</strong>${badge(job.status)}</div><p class="mono">${esc(job.id)}</p>${job.status === "succeeded" ? `<button class="text-button" data-action="promote" data-id="${esc(job.id)}">验证并提升为 Evidence →</button>` : job.status === "queued" || job.status === "running" ? `<button class="text-button" data-action="poll-job" data-id="${esc(job.id)}">刷新状态 ↻</button>` : `<small>${esc(job.error?.message || "作业已结束")}</small>`}</div>`;
  }
  // These are the market-service and backtest-engine definitions, not sample prices.
  // Without the legacy overview endpoint we still need times and editable strategy defaults.
  const profiles = {
    cn:{market:"CN",lot:100,label:"沪深 A 股",currency:"CNY",timezone:"Asia/Shanghai",index:"上证指数"},
    hk:{market:"HK",lot:100,label:"香港市场",currency:"HKD",timezone:"Asia/Hong_Kong",index:"恒生指数"},
    jp:{market:"JP",lot:100,label:"日本市场",currency:"JPY",timezone:"Asia/Tokyo",index:"日经 225"},
    kr:{market:"KR",lot:1,label:"韩国市场",currency:"KRW",timezone:"Asia/Seoul",index:"KOSPI"},
  };
  const strategyDefaults = [
    ["ma_cross","均线交叉",{fastPeriod:5,slowPeriod:20,maType:"sma"}],
    ["breakout","通道突破",{period:20,exitPeriod:10}],
    ["momentum_rsi","RSI 动量",{period:14,overbought:70,oversold:30}],
    ["macd_divergence","MACD 策略",{fast:12,slow:26,signal:9}],
    ["kdj_cross","KDJ 金叉",{period:9,kSmooth:3,dSmooth:3}],
    ["bollinger_band","布林带策略",{period:20,width:2}],
    ["turtle","海龟交易系统",{entryPeriod:20,exitPeriod:10,atrPeriod:20,riskPct:1}],
    ["custom_js","自定义 JS 表达式",{entryExpr:"",exitExpr:""}],
  ].map(([id,label,defaults]) => ({id,label,defaults}));
  const localQuote = item => window.DecisionReads.quote(item,"live",api);
  async function localMarket(mode,health) {
    const indexes = Object.values(profiles).map(profile=>({...profile,value:null,quality:"UNAVAILABLE"}));
    const result = {markets:profiles,indexes,source:health.dataMode === "demo" ? "本机演示 · 每个市场最多 4 项" : "本机快照",quotes:[],coverage:0,generatedAt:Date.now()};
    if (!health.features?.includes("market-data-center")) return result;
    const modes = mode==="fusion" ? Object.keys(profiles) : [mode];
    try {
      const pages = await Promise.all(modes.map(m=>api(`/api/market-data/catalog?mode=${m}&limit=4`)));
      if (pages.some(page=>page.dataMode !== health.dataMode)) throw Error("目录与行情模式不符。");
      const items = pages.flatMap((page,i)=>page.items.filter(item=>item.mode===modes[i]));
      result.quotes = await Promise.all(items.map(item=>window.DecisionReads.quote(item,health.dataMode,api).catch(()=>
        ({...item,price:null,quality:"UNAVAILABLE",source:"无法读取快照"}))));
      if (items.length) result.coverage = Math.round(100*result.quotes.filter(q=>q.price!=null).length/items.length);
    } catch {
      result.error = "本地证券目录读取失败，请稍后刷新或前往数据中心查看。";
    }
    return result;
  }
  // /api/workspace can contact providers and mark an account. Keep ordinary browsing on
  // snapshot endpoints; an explicit online request only covers that one refresh.
  async function localWorkspace(mode, health) {
    const scope = mode === "fusion" ? "" : "?mode="+mode;
    const [account, weekly, {plans}, queue, market] = await Promise.all([
      api("/api/paper/accounts/"+(mode==="fusion"?"cn":mode)).then(r=>r.summary).catch(error=>{
        if (error.code === "ACCOUNT_NOT_FOUND") return null;
        throw error;
      }),
      optionalRead("/api/decision/analytics/weekly"+scope),
      api("/api/decision/plans"+scope),
      health.fusionPolicy ? api("/api/decision-queue?mode="+mode) : null,
      localMarket(mode,health),
    ]);
    return {mode,account,analytics:weekly?.analytics,plans,queue:queue ?? window.DecisionReads.queueFor(mode,latestQueue),market,strategies:strategyDefaults,
      system:health,dataMode:health.dataMode,fusionPolicy:health.fusionPolicy,local:health.dataMode === "live"};
  }
  async function readHealth() {
    const current = currentVisit();
    const health = await api("/api/health");
    if (!current()) return;
    if (!["live","demo"].includes(health.dataMode)) throw Error("无法确认数据模式，请刷新后重试。");
    state.health = health;
    updateFeatures(health);
    applyWritePolicy();
    return health;
  }

  function searchIndex() {
    const shell = window.DecisionShell;
    const current = currentVisit();
    if (state.tab === "market-data") {
      return Array.from(document.querySelectorAll("#mdCatalog [data-md-action=select]"),btn=>({
        title:btn.querySelector("strong")?.textContent || btn.dataset.symbol,
        meta:btn.dataset.symbol+" · "+profiles[btn.dataset.mode]?.label,
        run:()=>{shell.close();if (current() && btn.isConnected) btn.click();},
      }));
    }
    if (!state.workspace || isLocalTab() || state.mode!==workspaceMode) return [];
    return state.workspace.market.quotes.map(q=>({
      icon:"markets", title:(q.name || q.symbol)+" · "+q.symbol, meta:profiles[q.mode]?.label || q.mode,
      run:()=>{
        shell.close();
        if (operationPending || !current() || !pageReady()) return;
        state.focus = q;
        navigate("market").catch(e=>toast(e.message,true));
      },
    }));
  }
  function expandTools(expanded) {
    const toggle = $("#allTools");
    toggle.ariaExpanded = String(expanded);
    toggle.textContent = expanded ? "收起工具" : "全部工具";
    $("#nav").classList.toggle("expanded",expanded);
  }
  $("#allTools").addEventListener("click",()=>{
    expandTools($("#allTools").ariaExpanded !== "true");
  });
  $("#nav").addEventListener("keydown",event=>{
    if (event.key==="Escape" && $("#allTools").ariaExpanded==="true") {
      expandTools(false);
      $("#allTools").focus();
    }
  });
  function routeShell() {
    const center = state.tab === "market-data", shadow = state.tab === "shadow", mandates = state.tab === "mandates", local = isLocalTab();
    const [heading,subtitle] = names[state.tab];
    document.title = heading+" · 海隅亚太交易台";
    $(".ws-desk").dataset.view = state.tab;
    $("#heading").textContent = heading;
    $("#pageSubtitle").textContent = subtitle;
    window.DecisionShell?.select(zones[state.tab]);
    const nav = $(".ws-links");
    for (const link of document.querySelectorAll("#deskLinks [data-groups]"))
      link.classList.toggle("other-group",!link.dataset.groups.split(" ").includes(zones[state.tab]));
    for (const item of document.querySelectorAll("#nav .nav-item, #nav a[href^='#']")) {
      const active = (item.dataset.tab || item.hash?.slice(1)) === state.tab;
      item.classList.toggle("active",active);
      item.ariaCurrent = active?"page":null;
      if (active && !item.hidden && nav.scrollWidth>nav.clientWidth) {
        nav.scrollLeft = item.offsetLeft - (nav.clientWidth-item.offsetWidth)/2;
      }
    }
    $("#marketViews").hidden = !center && !marketDataEnabled;
    $("#marketDataContent").hidden = !center;
    $("#shadowContent").hidden = !shadow;
    $("#mandatesContent").hidden = !mandates;
    $("#pageContent").hidden = local;
    $("#accountStrip").hidden = local;
    $("#marketStrip").hidden = local;
    $(".heading-actions").hidden = local;
    const online = $('[data-action="online"]');
    const demo = state.health?.dataMode === "demo" && !state.health.fusionPolicy;
    online.hidden = local || (!demo && state.health?.dataMode !== "live") ||
      !!state.fusionPolicy?.readOnly || !["market","macro","flow","watch","now"].includes(state.tab);
    online.textContent = demo ? "更新演示行情与估值" : "联网获取行情";
    for (const button of document.querySelectorAll("#modeSwitch [data-mode]")) {
      const active = button.dataset.mode===state.mode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed",String(active));
    }
    if (local || queueMode !== state.mode) {
      queueEvents?.close();
      queueEvents = null;
      latestQueue = null;
      queueMode = state.mode;
    }
    if (local) {
      $("#dataStatus").classList.remove("live");
      $("#dataStatus").textContent = mandates ? "独立模拟账本" : shadow ? "本地影子账本" : "本地快照";
      $("#updatedAt").textContent = mandates ? "查看账户不调用模型" : shadow ? "查看日报不联网" : "只读浏览 · 不自动同步";
      $("#footerStatus").textContent = mandates ? "目标账户" : shadow ? "影子账本" : "行情数据中心";
    } else if (!queueEvents && typeof EventSource !== "undefined") {
      queueEvents = new EventSource("/api/events?mode=" + queueMode);
      queueEvents.onmessage = updateQueue;
    }
  }
  async function loadMarketView() {
    const v = ++statusVersion, local = state.tab === "market-data", root = $("#marketDataContent");
    if (local) {
      marketDataCenter?.leave();
      root.innerHTML = '<p class="panel-body muted">正在打开本机数据中心…</p>';
    }
    try {
      const status = await api("/api/market-data/status");
      if (statusVersion !== v) return;
      marketDataEnabled = status.enabled === true;
      routeShell();
      if (!local) return;
      if (!marketDataEnabled) {
        root.innerHTML = empty("数据中心已关闭", "可返回在线概览；已保存的研究数据不会删除。");
        return;
      }
      marketDataCenter ||= window.createMarketDataCenter({ root, api, esc, handoff: instrumentHandoff });
      return await marketDataCenter.enter(state.mode, status.dataMode);
    } catch (error) {
      if (statusVersion !== v) return;
      if (local) root.innerHTML = empty("无法打开本机数据中心", error.message);
    }
  }
  async function render(online = false) {
    if (!state.workspace || isLocalTab()) return;
    const current = currentVisit();
    disposeCharts();
    routeShell();
    renderStrip();
    const renderers = {
      market: renderMarket,
      macro: renderMacro,
      flow: renderFlow,
      watch: renderWatch,
      now: renderNow,
      daily: () => renderDaily(),
      sim: renderCockpit,
      risk: renderRisk,
      review: renderReview,
      lab: renderLab,
      evolution: renderEvolution,
      openclaw: renderSystem,
    };
    await renderers[state.tab](online);
    if (!current()) return;
    readyVersion = workspaceVersion;
    showFusionPolicy();
    applyWritePolicy();
  }
  function beginVisit() {
    ++workspaceVersion;
    ++statusVersion;
    disposeCharts();
    for (const selector of ["#planDialog","#managementDialog"]) {
      const dialog = $(selector);
      if (dialog.open) dialog.close();
    }
    draftVersion = null;
    state.management = null;
    resetDraftSource();
    $("#planForm").reset?.();
    $("#managementBody").innerHTML = "";
    if (state.tab !== "sim") state.capability = null;
    $("#pageContent").innerHTML = '<p class="loading-state">正在读取工作台…</p>';
    $("#accountStrip").innerHTML = "";
    $("#marketStrip").textContent = "";
    $("#queueCount").textContent = $("#watchCount").textContent = "—";
    $("#dataStatus").textContent = "正在连接";
    $("#updatedAt").textContent = "等待本机记录";
    $("#footerStatus").textContent = "本机工作区";
    $("#pageError").hidden = true;
    routeShell();
    applyWritePolicy();
    return currentVisit();
  }
  function loadError(error) {
    state.workspace = null;
    workspaceMode = null;
    state.capability = null;
    disposeCharts();
    $("#pageContent").innerHTML = "";
    $("#accountStrip").innerHTML = "";
    $("#marketStrip").textContent = "";
    $("#dataStatus").textContent = "读取失败";
    $("#updatedAt").textContent = "尚未更新";
    const market = $('#modeSwitch [aria-pressed="true"]')?.textContent || profiles[state.mode]?.label || "亚太全景";
    $("#pageError").textContent = market + " · " + names[state.tab][0] + "读取失败：" + error.message + " 请刷新重试。";
    $("#pageError").hidden = false;
    applyWritePolicy();
  }
  async function refresh(online = false) {
    state.workspace = null;
    workspaceMode = null;
    const current = beginVisit();
    if (isLocalTab()) {
      readyVersion = workspaceVersion;
      if (hasFeatureShell) {
        state.health = null;
        applyWritePolicy();
        readHealth().catch(() => {
          if (!current()) return;
          $("#pageError").textContent = waitingNotice + " 仍可查阅本地记录。";
          $("#pageError").hidden = false;
          applyWritePolicy();
        });
      }
    }
    if (state.tab === "shadow") {
      shadowDesk ||= window.createShadowDesk({
        root: $("#shadowContent"), api, esc,
        select: (params) => { if (state.tab === "shadow") history.replaceState(null, "", shadowUrl(params)); },
      });
      return shadowDesk.enter(state.mode, deskRoute());
    }
    if (state.tab === "mandates") {
      mandateDesk ||= window.createMandateDesk({
        root: $("#mandatesContent"), api, esc,
        select: (params) => { if (state.tab === "mandates") history.replaceState(null, "", deskUrl("mandates",params)); },
      });
      // Accept previously saved links, but consume the private task ID before
      // waiting for a single ledger request. Only market/date stay in the URL.
      const route = deskRoute();
      history.replaceState(null, "", location.pathname + deskUrl("mandates",route));
      return mandateDesk.enter(state.mode, route);
    }
    if (state.tab === "market-data") return loadMarketView();
    if (state.tab === "market" && !state.health) void loadMarketView();
    const requestedMode = state.mode;
    try {
      const health = state.health || await readHealth();
      if (!current()) return;
      const [workspace, watch] = await Promise.all([
        (health.dataMode === "demo" && health.fusionPolicy) || online ? api(`/api/workspace?mode=${requestedMode}`) : localWorkspace(requestedMode,health),
        api("/api/workbench/watchlist"),
      ]);
      if (!current()) return;
      if (workspace.mode && workspace.mode !== requestedMode) throw Error("返回的工作区与所选市场不匹配。");
      workspaceMode = requestedMode;
      state.workspace = workspace;
      showFusionPolicy(workspace.fusionPolicy);
      state.watch = watch.items;
      document
        .querySelectorAll("#modeSwitch [data-mode]")
        .forEach((b) =>
          b.classList.toggle("active", b.dataset.mode === state.mode),
        );
      $("#pageError").hidden = true;
      await render(online);
    } catch (error) {
      if (current()) loadError(error);
    }
  }
  async function navigate(tab) {
    if (!Object.hasOwn(names, tab)) return;
    if (isLocalTab() || isLocalTab(tab)) {
      marketDataCenter?.leave();
      shadowDesk?.leave();
      mandateDesk?.leave();
    }
    state.tab = tab;
    expandTools(false);
    $("#pageError").hidden = true;
    if (!hasDeskRoute(tab) || deskRoute().tab !== tab) history.replaceState(null, "", "#" + tab);
    if (isLocalTab(tab) || !state.workspace || workspaceMode !== state.mode) return refresh();
    const current = beginVisit();
    if (tab === "market") void loadMarketView();
    try { await render(); }
    catch (error) { if (current()) loadError(error); }
  }
  function clearInstrumentTarget() {
    if (state.instrumentTarget && state.planFilter.q === state.instrumentTarget.id) state.planFilter = {q:"",status:"",archived:"false"};
    state.instrumentTarget = null;
  }
  function setInstrumentTarget(plan) {
    state.capability = null;
    state.run = null;
    state.plan = null;
    setMode(plan.mode);
    state.instrumentTarget = {id:plan.id, mode:plan.mode, symbol:plan.symbol};
    state.planFilter = {q:plan.id,status:"",archived:"all"};
    state.planOffset = 0;
  }
  function resetDraftSource() {
    state.draftSource = null;
    state.draftEvidenceIds = [];
    $("#draftResearchSource").hidden = true;
    const form = $("#planForm");
    if (form.mode) form.mode.disabled = false;
    if (form.symbol) form.symbol.readOnly = false;
  }
  function showDraft() {
    draftVersion = workspaceVersion;
    $("#planDialog").showModal();
  }
  async function instrumentHandoff({action,instrument,plan,evidence,isCurrent}) {
    if (state.tab !== "market-data" || !isCurrent() || (evidence && !sameInstrument(evidence,instrument))) throw Error("所选标的已变化。");
    if (action !== "cockpit" && writeBlock()) throw Error(writeBlock());
    if (action === "draft") {
      const form = $("#planForm");
      form.reset();
      resetDraftSource();
      state.draftSource = { ...instrument, isCurrent };
      state.draftEvidenceIds = evidence ? [evidence.id] : [];
      form.mode.value = instrument.mode; form.mode.disabled = true;
      form.symbol.value = instrument.symbol; form.symbol.readOnly = true;
      form.shares.value = profiles[instrument.mode].lot;
      form.thesis.value = (evidence?.summary || "").slice(0,4000);
      const src = $("#draftResearchSource");
      src.textContent = evidence ? "已携带研究证据：" + evidence.id + " · " + evidence.qualityStatus : "草稿标的：" + instrument.symbol + " · 未选择证据";
      src.hidden = false;
      showDraft(); return;
    }
    if (!window.matchesDeskRecord(instrument,plan)) throw Error("计划与当前标的不匹配。");
    if (action === "cockpit") {
      setInstrumentTarget(plan);
      return navigate("sim");
    }
    if (action === "bind" && evidence) {
      const {evidence:detail} = await api("/api/decision/manage/evidence/" + encodeURIComponent(evidence.id));
      if (!isCurrent()) return;
      if (detail?.id !== evidence.id || detail.mode !== instrument.mode || detail.state !== "ACTIVE") throw Error("证据不可用，不能绑定。");
      showManagement("instrument-bind", "绑定到 " + instrument.symbol + " 的计划？", `<p>证据：${esc(detail.title)} · ${esc(evidence.id)}</p><p>计划：${esc(plan.thesis || plan.symbol)} · ${esc(plan.id)}</p><p class="form-help">绑定将新增计划修订并使原预检失效。不会进行风险预检、预览或模拟成交。</p>`,{entity:{...detail,symbol:instrument.symbol},save:"确认绑定并进入驾驶舱"});
      Object.assign(state.management,{plan,instrument,isCurrent});
    }
  }
  async function executePaperAction(action) {
    const plan = state.plan, execution = plan?.executions?.[0], cap = state.capability;
    state.capability = null;
    $("#decisionConfirmCard")?.remove();
    if (action === "confirm" && !currentPreview(cap)) {
      paintCockpit();
      throw Error("预览已失效或版本已变化，请刷新核对后重新预检。");
    }
    if (!execution || (action === "reconcile" && !needsReconciliation(execution)) ||
        (action === "release" && !["PREVIEWED", "EXPIRED", "PREVIEW_FAILED"].includes(execution.status)))
      throw Error("执行状态已变化，请刷新后核对。");
    let result, failure;
    try {
      if (action === "confirm") {
        result = await command("CONFIRM_EXECUTION", execution.id,
          { confirmationToken: cap.preview.confirmationToken }, execution);
      } else {
        if (!state.run) state.run = await ensureRun(plan);
        result = await api(`/api/decision/cockpit/executions/${encodeURIComponent(execution.id)}/recover`, {
          method: "POST", entity: execution, data: {
            action: action === "release" ? "RELEASE_AND_REPREFLIGHT" : "RECONCILE",
            workflowId: state.run.id, commandId: id("recover"),
          },
        });
      }
    } catch (error) {
      failure = error;
    }
    const outcome = result?.command, fact = result?.resource?.execution;
    const manual = requiresManualReview(outcome);
    const released = action === "release";
    if (!manual && outcome?.status === "SUCCEEDED" && fact?.id === execution.id &&
        fact.status === (released ? "EXPIRED" : "BOUND")) {
      state.executionNotice = null;
      toast(released ? "预览已释放，请重新预检" : action === "confirm" ? "Decision 模拟成交已完成" : "成交事实核验已完成");
      return refresh();
    }
    // A lost POST response is not permission to issue another command, including RECONCILE.
    let observed;
    try {
      await readCockpit(plan);
      observed = state.plan.executions?.find(item => item.id === execution.id);
    } catch {
      // Keep the last known facts and a visible warning if even the read failed.
    }
    if (observed) {
      const listed = state.managedPlans.find(item => item.id === plan.id);
      if (listed) {
        const { status, version, updatedAt } = state.plan;
        Object.assign(listed, { status, version, updatedAt });
      }
      // /api/workspace marks the account again. Use the existing snapshot instead.
      if (state.planAccount?.accountEntityId && state.planAccount.accountEntityId === state.workspace.account?.accountEntityId) {
        state.workspace.account = state.planAccount;
        renderStrip();
      }
    }
    const bound = failure && observed?.status === "BOUND";
    let message;
    if (bound) message = "已从账本查到这笔模拟成交，订单已绑定。";
    else if (manual || observed?.status === "RECONCILIATION_REQUIRED")
      message = "成交结果未知，需人工核验。请核对冻结订单号，不要重复下单。";
    else if (released) message = "预览释放结果尚未确认，请刷新后核对。";
    else if (observed?.status === "EXPIRED" || outcome?.status === "EXPIRED" ||
      ["VERSION_CONFLICT", "RISK_PREFLIGHT_STALE", "CONFIRMATION_EXPIRED", "CAPABILITY_NOT_REPLAYABLE",
        "WORKFLOW_EXPIRED", "QUOTE_STALE", "FX_RATE_STALE", "PLAN_REVISION_STALE", "RISK_POLICY_STALE"].includes(failure?.code))
      message = "预览已失效或版本已变化，请核对记录，释放旧预览后重新预检。";
    else message = "成交结果未知，未重发确认。请刷新核对成交记录，不要重复下单。";
    state.executionNotice = bound ? null : { id: execution.id, message };
    paintCockpit();
    toast(message, !bound);
  }
  async function act(action, button) {
    if (action === "online") {
      if (state.health?.dataMode === "demo" && !state.health.fusionPolicy) {
        if (window.confirm("将刷新演示行情与决策队列，并创建或更新本机模拟账户估值。继续吗？")) return refresh(true);
        return;
      }
      if (state.health?.dataMode !== "live" || state.fusionPolicy?.readOnly) return;
      const extra = state.fusionPolicy ? "" : " 非隔离实例还会创建或更新模拟账户估值。";
      if (window.confirm("本次将联网读取行情与指数，可能向行情源发送证券代码。"+extra+" 继续吗？"))
        return refresh(true);
      return;
    }
    if (action === "range") return drawFocus(Number(button.dataset.days));
    if (action === "online-history" && state.tab==="market" && !state.fusionPolicy?.readOnly)
      return renderMarket(true);
    if (action === "choose-quote" && state.tab==="market") {
      const quote = state.workspace.market.quotes[Number(button.dataset.index)];
      if (!quote || quote===state.focus) return;
      state.focus = quote;
      disposeCharts();
      await renderMarket();
      $("#pageContent").querySelector('[aria-pressed="true"].ws-ticker')?.focus({preventScroll:true});
      return;
    }
    if (action === "refresh") return refresh();
    if (action === "system") return navigate("openclaw");
    if (action === "close-dialog") return $("#planDialog").close();
    if (action === "management-close") return $("#managementDialog").close();
    if (action === "management-page") {
      const kind = button.dataset.kind;
      if (!["evidence", "plans"].includes(kind)) return;
      const page = kind === "evidence" ? state.evidencePage : state.planPage;
      if (!page) return;
      let offset;
      if (button.dataset.direction === "previous" && page.offset > 0)
        offset = Math.max(0, page.offset - page.limit);
      else if (button.dataset.direction === "next" && page.nextOffset !== null)
        offset = page.nextOffset;
      else return;
      if (kind === "evidence") {
        state.evidenceOffset = offset;
        return renderWatch();
      }
      state.planOffset = offset;
      state.capability = null;
      return renderCockpit();
    }
    if (action === "watch-view") {
      state.watchView = button.dataset.view === "evidence" ? "evidence" : "watchlist";
      return renderWatch();
    }
    if (action === "watch-edit" || action === "watch-remove") {
      const item = state.managedWatch.find((entry) => entry.id === button.dataset.id);
      if (!item) throw new Error("自选已变化，请刷新后重试");
      if (action === "watch-remove") {
        showManagement("watch-remove", `移除 ${item.symbol}？`, `<p>将从自选池移除此标的；历史证据与决策计划不会删除。</p><p class="source-line">${esc(item.mode.toUpperCase())} · ${esc(item.symbol)} · v${esc(item.version)}</p>`, { entity: item, save: "确认移除" });
      } else {
        showManagement("watch-edit", `${item.symbol} · 研究记录`, `<div class="form-grid"><label class="wide">分组<input name="groupName" maxlength="64" value="${esc(item.groupName)}" placeholder="如：长期观察"></label><label class="wide">标签<input name="tags" maxlength="1000" value="${esc((item.tags || []).join("，"))}" placeholder="逗号分隔，最多 12 个标签，每个 32 字以内"></label><label class="wide">研究备注<textarea name="notes" rows="5" maxlength="4000">${esc(item.notes)}</textarea></label></div><p class="form-help">记录研究问题，不会产生订单或修改决策计划。</p>`, { entity: item, save: "保存研究记录" });
      }
      return;
    }
    if (action === "evidence-detail") return openEvidence(button.dataset.id);
    if (action === "evidence-revoke") {
      const item = state.evidence.find((entry) => entry.id === button.dataset.id);
      if (!item || item.state === "REVOKED") throw new Error("证据已变化，请刷新后重试");
      showManagement("evidence-revoke", "撤销研究证据", `<p>撤销「${esc(item.title)}」不会删除历史。关联计划仍保留原证据引用，后续风险评估会检查有效性。</p><div class="form-grid section-gap">${reasonField("撤销理由")}</div>`, { entity: item, save: "确认撤销" });
      return;
    }
    if (action === "risk-history") {
      showManagement("risk-history", "风险边界版本历史", (state.riskPolicy.history || []).map((entry) => `<article class="risk-history-entry"><div class="queue-top"><strong>v${esc(entry.version)}</strong><small>${esc(dateTime(entry.createdAt))} · ${esc(entry.createdBy)}</small></div>${riskFields.map(([key, label]) => fact(label, number(entry.policy[key] / 100) + "%")).join("")}<p class="management-note source-line">理由：${esc(entry.reason || "初始策略")}</p></article>`).join("") || empty("尚无自定义版本", "保存新的风险边界后，历史版本和调整理由会保留在这里。"), { save: "" });
      return;
    }
    if (action === "plan-compare") return openPlanCompare(button.dataset.id);
    if (action === "plan-archive") {
      const plan = state.managedPlans.find((entry) => entry.id === button.dataset.id);
      if (!plan) throw new Error("计划已变化，请刷新后重试");
      const blocked = archiveBlockedReason(plan);
      if (blocked) throw new Error(blocked);
      showManagement("plan-archive", `${plan.archived ? "恢复" : "归档"} ${plan.symbol}`, `<p>${plan.archived ? "恢复后可在未归档列表查看，不改变持仓、执行或计划状态。" : "归档只整理列表，不删除交易、证据和复盘记录；服务端仍会核对持仓及未决执行。"}</p><div class="form-grid section-gap">${reasonField()}</div>`, { entity: plan, save: plan.archived ? "确认恢复" : "确认归档" });
      return;
    }
    if (action === "plan-cancel") {
      const plan = state.plan;
      if (!plan || plan.status !== "DRAFT" || !plan.allowedCommands?.includes("TRANSITION_PLAN"))
        throw new Error("只有草稿可通过原工作流取消");
      showManagement("plan-cancel", `取消 ${plan.symbol} 草稿？`, `<p>取消后不再可执行，现有研究与修订记录会保留。</p><div class="form-grid section-gap">${reasonField("取消理由")}</div>`, { entity: plan, save: "确认取消草稿" });
      return;
    }
    if (action === "create-plan") {
      const form = $("#planForm");
      form.reset();
      resetDraftSource();
      form.mode.value = state.mode === "fusion" ? "cn" : state.mode;
      form.symbol.value = defaultSymbol(form.mode.value);
      form.shares.value = profiles[form.mode.value].lot;
      showDraft();
      return;
    }
    if (action === "select-plan" || action === "queue-open") {
      const current = currentVisit();
      const id = button.dataset.id || button.dataset.plan;
      if (!id) throw Error("找不到指定计划，已停止交接。");
      clearInstrumentTarget();
      state.capability = null;
      if (!await loadPlan(id, current) || !current()) return;
      if (action === "queue-open") {
        // A same-market filter can also hide the requested plan. Pin this
        // exact identity as for a handoff from the instrument workspace.
        setInstrumentTarget(state.plan);
      }
      return navigate("sim");
    }
    if (action === "watch-add") {
      await api("/api/workbench/watchlist", {
        method: "POST",
        data: { mode: button.dataset.mode, symbol: button.dataset.symbol },
      });
      toast("已加入自选研究池");
      return refresh();
    }
    if (action === "inspect") {
      setMode(button.dataset.mode);
      await navigate("lab");
      const f = $("#backtestForm");
      if (f) f.symbol.value = button.dataset.symbol;
      return;
    }
    if (action === "queue-active" || action === "queue-history") {
      return renderDaily(action === "queue-history");
    }
    if (action === "queue-ack" || action === "queue-snooze") {
      const item = state.workspace.queue.items.find(
        (x) => x.id === button.dataset.id,
      );
      if (!item) return;
      await api(`/api/decision-queue/${item.id}/actions`, {
        method: "POST",
        entity: item,
        data: {
          action: action === "queue-ack" ? "ACKNOWLEDGE" : "SNOOZE",
          ...(action === "queue-snooze" ? { until: Date.now() + 3600000 } : {}),
        },
      });
      toast(
        action === "queue-ack"
          ? "已确认知晓；事项保留到事实解除"
          : "已延后 1 小时",
      );
      return refresh();
    }
    if (action === "notifications") {
      if (!("Notification" in window))
        return toast("当前浏览器不支持系统提醒", true);
      const permission = await Notification.requestPermission();
      state.notifications = permission === "granted";
      return toast(
        state.notifications ? "已启用本次会话 P0 提醒" : "浏览器未授予通知权限",
      );
    }
    if (action === "risk") {
      if (!canPreflight(state.plan)) throw Error("当前计划不能预检，请先核对现有执行。");
      const shares = Number($("#riskShares").value);
      if (!Number.isSafeInteger(shares) || shares <= 0)
        throw new Error("请输入正整数股数");
      state.capability = null;
      await command(
        "RUN_RISK_PREFLIGHT",
        state.plan.id,
        { actionRole: $("#actionRole").value, shares },
        state.plan,
      );
      toast("风险预检已完成");
      return renderCockpit();
    }
    if (action === "preview") {
      const p = state.plan,
        r = p.riskPreflights[0];
      if (!canPreview(p)) throw new Error("请先核对现有执行并重新预检。");
      const result = await command("CREATE_PAPER_PREVIEW", r.id, {}, p);
      state.capability = result.resource;
      toast("Paper 预览已冻结，请显式确认");
      return renderCockpit();
    }
    if (["confirm", "release", "reconcile"].includes(action)) return executePaperAction(action);
    if (action === "revise") return openRevisionDialog();
    if (action === "review-episode") {
      const { p, e } = state.reviewable[Number(button.dataset.index)];
      await loadPlan(p.id);
      const summary = prompt("本次决策的总结");
      if (!summary?.trim()) return;
      const lessons = prompt("下一次的具体改进") || "保留决策事实，继续观察";
      let review = state.plan.reviews.find((r) => r.episode_id === e.id);
      if (!review) {
        const created = await command(
          "CREATE_CLOSE_REVIEW",
          p.id,
          { episodeId: e.id },
          state.plan,
        );
        review = created.resource.review;
      }
      const revised = await command(
        "ADD_REVIEW_REVISION",
        review.id,
        { summary, lessons },
        review,
      );
      await command(
        "FINALIZE_CLOSE_REVIEW",
        review.id,
        { attributions: [] },
        revised.resource.review,
      );
      toast("复盘已按成交事实定稿");
      return refresh();
    }
    if (action === "ai-check") {
      await api("/api/ai/check", { method: "POST", data: {} });
      toast("已核对模型列表，真实生成仍需单独验证");
      return renderSystem();
    }
    if (action === "ai-open") {
      state.aiResult = await researchRecord(button.dataset.id);
      return renderSystem();
    }
    if (action === "ai-draft") {
      resetDraftSource();
      const item = await researchRecord(button.dataset.id);
      const form = $("#planForm");
      form.reset();
      form.mode.value = item.mode;
      form.mode.disabled = true;
      form.symbol.value = item.symbol;
      form.symbol.readOnly = true;
      state.draftSource = {mode:item.mode,symbol:item.symbol,tab:"openclaw",isCurrent:currentVisit()};
      const source = $("#draftResearchSource");
      source.textContent = "来自 " + profiles[item.mode].label + " · " + item.symbol + " 的研究记录，标的已锁定。";
      source.hidden = false;
      form.shares.value = profiles[item.mode].lot;
      form.stopPrice.value = "";
      form.validDays.value = "1";
      form.thesis.value = [
        item.analysis.summary,
        "支持：" + item.analysis.bullCase.join("；"),
        "风险：" + item.analysis.bearCase.join("；"),
        "失效条件：" + item.analysis.invalidation.join("；"),
        "AI 研究意见未独立核验；行情时间：" +
          new Date(item.facts.quote.capturedAt).toISOString(),
      ]
        .join("\n")
        .slice(0, 4000);
      state.draftEvidenceIds = item.evidenceId ? [item.evidenceId] : [];
      showDraft();
      return;
    }
    if (action === "bridge-job") {
      const result = await api("/api/bridge/jobs", {
        method: "POST",
        data: {
          action: "market_overview",
          input: {
            region: "apac",
            mode: state.mode === "fusion" ? "cn" : state.mode,
          },
          deadlineMs: 60000,
        },
      });
      state.jobs.unshift(result.job);
      toast("研究作业已入队");
      await renderSystem();
      const current = currentVisit();
      setTimeout(() => pollJob(result.job.id,current).catch(() => {}), 1500);
      return;
    }
    if (action === "poll-job") return pollJob(button.dataset.id);
    if (action === "promote") {
      if (!state.plan) await loadPlan(state.workspace.plans[0]?.id);
      if (!state.run) state.run = await ensureRun(state.plan);
      const result = await command(
        "PROMOTE_BRIDGE_EVIDENCE",
        button.dataset.id,
        {
          evidenceType: "MARKET_RESEARCH",
          title: "Bridge 市场研究快照",
          summary: "来源、作业状态与 SHA-256 已由服务端验证",
          validUntil: Date.now() + 24 * 3600000,
        },
      );
      state.promotedEvidence = result.resource;
      toast("已验证并写入不可变 Evidence，可绑定到可修订计划");
      return renderSystem();
    }
    if (action === "attach-evidence") {
      if (!state.plan || !state.promotedEvidence)
        throw new Error("先选择一个可修订计划，并提升研究证据");
      await loadPlan(state.plan.id);
      const revision = state.plan.revisions.at(-1);
      await command(
        "ADD_PLAN_REVISION",
        state.plan.id,
        {
          revision: {
            thesis: revision.thesis,
            targetShares: revision.target_shares,
            currency: revision.currency,
            stopPrice: revision.stop_price_e6
              ? revision.stop_price_e6 / 1000000
              : undefined,
            maxSlippageBps: revision.max_slippage_bps,
            evidenceIds: [
              ...new Set([
                ...(revision.evidenceIds || []),
                state.promotedEvidence.id,
              ]),
            ],
            changeReason: "绑定已验证 Bridge 证据",
          },
        },
        state.plan,
      );
      state.capability = null;
      toast("证据已通过新修订绑定到计划");
      return refresh();
    }
    if (action === "news") {
      const result = await api(`/api/research/news?mode=${state.mode}`);
      const articles = findArticles(result);
      $("#newsList").innerHTML = articles.length
        ? articles
            .slice(0, 8)
            .map(
              (x) =>
                `<div class="note-item"><strong>${esc(x.title || x.headline || "研究记录")}</strong><p>${esc(x.summary || x.description || x.source || "")}</p></div>`,
            )
            .join("")
        : `<pre>${esc(JSON.stringify(result, null, 2).slice(0, 5000))}</pre>`;
      return;
    }
  }
  async function bindManagedEvidence(item, planId, expected = null, isCurrent = () => true, instrument = null) {
    if (item.state !== "ACTIVE") throw new Error("只有有效证据可绑定，请刷新核对证据状态");
    if (!planId) throw new Error("请选择一个可修订计划");
    if (!await loadPlan(planId, isCurrent, expected) || !isCurrent()) throw Error("当前选择已变化，请重新核对。");
    if (instrument ? !window.matchesDeskRecord(instrument,state.plan) : state.plan.mode !== item.mode || (item.symbol && state.plan.symbol !== item.symbol)) throw Error("证据与所选计划不是同一标的。");
    if (!state.plan.allowedCommands?.includes("ADD_PLAN_REVISION"))
      throw new Error("计划当前不可修订；请先释放预览或处理现有执行");
    const revision = state.plan.revisions.at(-1);
    if ((revision.evidenceIds || []).includes(item.id))
      throw new Error("当前修订已经绑定此证据，无需重复绑定");
    const money = (key) => revision[key] == null ? undefined : revision[key] / 1000000;
    await command("ADD_PLAN_REVISION", state.plan.id, {
      revision: {
        thesis: revision.thesis,
        targetShares: revision.target_shares,
        currency: revision.currency,
        budget: money("budget_e6"),
        entryMin: money("entry_min_e6"),
        entryMax: money("entry_max_e6"),
        stopPrice: money("stop_price_e6"),
        takePrice: money("take_price_e6"),
        maxSlippageBps: revision.max_slippage_bps,
        evidenceIds: [...(revision.evidenceIds || []), item.id],
        changeReason: "通过统一证据库绑定研究证据；质量状态保持不变",
      },
    }, state.plan);
    state.capability = null;
  }
  function preservedRevision(revision, changes) {
    const money = (key) => revision[key] == null ? undefined : revision[key] / 1000000;
    return {
      thesis: revision.thesis,
      targetShares: revision.target_shares,
      currency: revision.currency,
      budget: money("budget_e6"),
      entryMin: money("entry_min_e6"),
      entryMax: money("entry_max_e6"),
      stopPrice: money("stop_price_e6"),
      takePrice: money("take_price_e6"),
      maxSlippageBps: revision.max_slippage_bps,
      evidenceIds: revision.evidenceIds || [],
      ...changes,
    };
  }
  async function submitManagement(form) {
    const context = state.management;
    if (!context || context.version !== workspaceVersion || !$("#managementDialog").open)
      throw new Error("管理会话已关闭，请重新打开");
    const item = context.entity;
    const data = new FormData(form);
    if (context.kind === "plan-compare")
      return compareRevisions(item.id, data.get("from"), data.get("to"));
    if (context.kind === "watch-edit" || context.kind === "watch-remove") {
      const path = `/api/workbench/watchlist/${encodeURIComponent(item.mode)}/${encodeURIComponent(item.symbol)}`;
      const tags = [...new Set(String(data.get("tags") || "").split(/[,，]/).map((tag) => tag.trim()).filter(Boolean))];
      if (tags.length > 12 || tags.some((tag) => tag.length > 32))
        throw new Error("最多设置 12 个标签，每个标签不超过 32 个字");
      await api(path, {
        method: context.kind === "watch-edit" ? "PUT" : "DELETE",
        entity: item,
        ...(context.kind === "watch-edit" ? { data: {
          groupName: String(data.get("groupName") || "").trim(),
          tags,
          notes: String(data.get("notes") || ""),
        } } : {}),
      });
    } else if (context.kind === "instrument-bind") {
      if (!context.isCurrent() || state.tab !== "market-data") throw Error("当前标的已变化，请重新选择。");
      await bindManagedEvidence(item,context.plan.id,context.plan,context.isCurrent,context.instrument);
      $("#managementDialog").close();
      setInstrumentTarget(context.plan);
      toast("研究证据已通过新修订绑定");
      return navigate("sim");
    } else if (context.kind === "evidence-bind") {
      const planId = data.get("planId");
      if (context.planIds && !context.planIds.has(planId)) throw Error("请选择与该证据匹配的计划。");
      await bindManagedEvidence(item,planId,null,()=>true,context.instrument);
    } else if (context.kind === "plan-revise") {
      if (!item.allowedCommands?.includes("ADD_PLAN_REVISION"))
        throw new Error("当前计划不可修订，请刷新后核对");
      const reason = String(data.get("reason") || "").trim();
      const thesis = String(data.get("thesis") || "").trim();
      if (!reason || !thesis) throw new Error("请填写核心论点和修订理由");
      const sharesText = String(data.get("shares") || "").trim();
      const targetShares = sharesText ? Number(sharesText) : null;
      if (sharesText && (!Number.isSafeInteger(targetShares) || targetShares < 1))
        throw new Error("目标股数须为正整数，或留空使用原预算");
      const stopText = String(data.get("stopPrice") || "").trim();
      const stopPrice = stopText ? Number(stopText) : undefined;
      if (stopText && (!Number.isFinite(stopPrice) || stopPrice <= 0))
        throw new Error("失效价须大于零，或留空清除");
      const maxSlippageBps = Number(data.get("maxSlippageBps"));
      if (!Number.isSafeInteger(maxSlippageBps) || maxSlippageBps < 0 || maxSlippageBps > 10000)
        throw new Error("最大滑点须为 0–10000 的整数基点");
      const revision = item.revisions.at(-1);
      const currentIds = new Set(revision.evidenceIds || []);
      const evidenceIds = [...new Set(data.getAll("evidenceIds"))];
      if (evidenceIds.some((evidenceId) => !currentIds.has(evidenceId)))
        throw new Error("证据引用已变化，请重新打开计划修订");
      await command("ADD_PLAN_REVISION", item.id, { revision: preservedRevision(revision, {
        thesis, targetShares, stopPrice, maxSlippageBps, evidenceIds, changeReason: reason,
      }) }, item);
      state.capability = null;
    } else {
      const reason = String(data.get("reason") || "").trim();
      if (!reason) throw new Error("请填写操作理由");
      if (context.kind === "evidence-revoke") {
        await api(`/api/decision/manage/evidence/${encodeURIComponent(item.id)}/revoke`, {
          method: "POST", entity: item, data: { reason },
        });
        state.capability = null;
      } else if (context.kind === "plan-archive") {
        const plan = item;
        await api(`/api/decision/manage/plans/${encodeURIComponent(plan.id)}/archive`, {
          method: "POST",
          entity: { id: plan.id, version: plan.managementVersion },
          data: { archived: !plan.archived, reason },
        });
      } else if (context.kind === "plan-cancel") {
        await command("TRANSITION_PLAN", item.id, { toState: "CANCELLED", reason }, item);
        state.capability = null;
      } else throw new Error("当前对话框没有可保存的操作");
    }
    $("#managementDialog").close();
    toast(({ "watch-edit": "研究记录已保存", "watch-remove": "已从自选池移除", "evidence-bind": "证据已通过新修订绑定，旧预检已失效", "evidence-revoke": "证据已撤销，历史引用保留", "plan-archive": item.archived ? "计划已恢复" : "计划已归档", "plan-cancel": "草稿已取消", "plan-revise": "计划新修订已保存，旧预检已失效" })[context.kind]);
    await refresh();
  }
  function findArticles(value) {
    if (Array.isArray(value)) return value;
    if (!value || typeof value !== "object") return [];
    for (const key of ["headlines", "items", "articles", "data", "result"]) {
      const found = findArticles(value[key]);
      if (found.length) return found;
    }
    return [];
  }
  async function pollJob(jobId, current = currentVisit()) {
    if (!current() || state.tab !== "openclaw") return;
    const { job } = await api(`/api/bridge/jobs/${jobId}`);
    if (!current()) return;
    const i = state.jobs.findIndex((x) => x.id === jobId);
    if (i >= 0) state.jobs[i] = job;
    if (state.tab === "openclaw" && $("#jobList"))
      $("#jobList").innerHTML = state.jobs.map(jobHtml).join("");
    applyWritePolicy();
    if (["queued", "running"].includes(job.status))
      setTimeout(() => pollJob(jobId,current).catch(() => {}), 2000);
  }
  document.addEventListener("click", async (event) => {
    if (operationPending) return;
    const modeButton = event.target.closest("#modeSwitch [data-mode]");
    if (modeButton) {
      setMode(modeButton.dataset.mode);
      window.DecisionShell?.marketPreference(state.mode);
      if (hasDeskRoute(state.tab)) history.replaceState(null, "", deskUrl(state.tab,{mode:state.mode}));
      state.plan = null;
      state.run = null;
      state.capability = null;
      document
        .querySelectorAll("#modeSwitch [data-mode]")
        .forEach((b) => b.classList.toggle("active", b === modeButton));
      return refresh();
    }
    const tabButton = event.target.closest("[data-tab]");
    if (tabButton)
      return navigate(tabButton.dataset.tab).catch((e) =>
        toast(e.message, true),
      );
    const mdButton = event.target.closest("[data-md-action]");
    if (mdButton && state.tab === "market-data" && !mdButton.disabled)
      return marketDataCenter?.action(mdButton.dataset);
    const button = event.target.closest("[data-action]");
    if (!button || button.disabled) return;
    if (button.dataset.action === "refresh") return refresh();
    if (button.closest?.("#pageContent") && (!pageReady() || controlVersions.get(button) !== workspaceVersion)) return;
    if (writeActions.has(button.dataset.action) && (writeBlock() || isLocalTab())) return;
    button.disabled = true;
    operationPending = true;
    const navigationButtons = [
      ...document.querySelectorAll("#nav button,#modeSwitch button"),
    ];
    navigationButtons.forEach((button) => (button.disabled = true));
    if (button.dataset.action === "risk") {
      const previewButton = document.querySelector('[data-action="preview"]');
      if (previewButton) previewButton.disabled = true;
    }
    try {
      await act(button.dataset.action, button);
    } catch (error) {
      toast(managementError(error), true);
      if (
        [
          "RISK_PREFLIGHT_STALE",
          "CONFIRMATION_EXPIRED",
          "CAPABILITY_NOT_REPLAYABLE",
        ].includes(error.code)
      )
        await refresh();
    } finally {
      button.disabled = button.dataset.action === "confirm";
      operationPending = false;
      navigationButtons.forEach((button) => (button.disabled = false));
      applyWritePolicy();
    }
  });
  document.addEventListener("change", (event) => {
    if (event.target === $("#planForm").mode && $("#planDialog").open) {
      $("#planForm").symbol.value = defaultSymbol(event.target.value);
      $("#planForm").shares.value = profiles[event.target.value].lot;
      state.draftEvidenceIds = [];
    }
    if (event.target.id === "strategyType") {
      if (state.tab !== "lab" || !pageReady()) return;
      const strategy = state.workspace.strategies.find(
        (x) => x.id === event.target.value,
      );
      $("#strategyParams").value = JSON.stringify(
        strategy?.defaults || {},
        null,
        2,
      );
    }
  });
  document.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (operationPending) return;
    const form = event.target;
    if (form.id === "mdSearch" || form.id === "mdVerify")
      return state.tab === "market-data" ? marketDataCenter?.submit(form) : undefined;
    if (form.id === "planForm") {
      if (!$("#planDialog").open || draftVersion !== workspaceVersion || writeBlock()) return;
    } else if (form.id === "managementForm") {
      if (!$("#managementDialog").open || state.management?.version !== workspaceVersion) return;
    } else if (hasFeatureShell && (!pageReady() || controlVersions.get(form) !== workspaceVersion)) return;
    const submit = form.querySelector("[type=submit]");
    const originalDisabled = submit?.disabled;
    if (originalDisabled) return;
    if (submit) submit.disabled = true;
    operationPending = true;
    const navigationButtons = [...document.querySelectorAll("#nav button,#modeSwitch button")];
    navigationButtons.forEach((button) => (button.disabled = true));
    try {
      if (["watchFilterForm", "evidenceFilterForm", "planFilterForm"].includes(form.id)) {
        const filters = Object.fromEntries(new FormData(form));
        if (form.id === "watchFilterForm") state.watchFilter = filters;
        if (form.id === "evidenceFilterForm") {
          state.evidenceFilter = filters;
          state.evidenceOffset = 0;
        }
        if (form.id === "planFilterForm") {
          clearInstrumentTarget();
          state.planFilter = filters;
          state.planOffset = 0;
          state.capability = null;
        }
        return form.id === "planFilterForm" ? await renderCockpit() : await renderWatch();
      }
      if (form.id === "managementForm") {
        $("#managementError").hidden = true;
        return await submitManagement(form);
      }
      if (form.id === "riskPolicyForm") {
        const policyMode = /^risk:(cn|hk|jp|kr)$/.exec(state.riskPolicy?.id || "")?.[1];
        if (state.tab !== "risk" || !policyMode || policyMode !== (state.mode === "fusion" ? "cn" : state.mode))
          throw new Error("风险配置不属于当前市场或当前页面，请刷新后核对再保存");
        const data = new FormData(form);
        const reason = String(data.get("reason") || "").trim();
        if (!reason) throw new Error("请填写调整理由");
        const policy = Object.fromEntries(riskFields.map(([key]) => [key, percentToBps(data.get(key))]));
        await api("/api/decision/manage/risk-policy", {
          method: "POST", entity: state.riskPolicy,
          data: { mode: policyMode, policy, reason },
        });
        state.capability = null;
        toast("风险边界新版本已保存，请重新预检");
        return await refresh();
      }
      if (form.id === "planForm") {
        const data = new FormData(form);
        const draft = state.draftSource;
        const mode = draft ? form.mode.value : data.get("mode");
        const symbol = String(data.get("symbol")).trim().toUpperCase();
        if (draft && (!draft.isCurrent() || !sameInstrument(draft,{mode,symbol}) || state.tab !== (draft.tab || "market-data"))) throw Error("草稿来源或标的已变化，请重新打开。");
        const market = { cn: "CN", hk: "HK", jp: "JP", kr: "KR" }[mode];
        const currency = { cn: "CNY", hk: "HKD", jp: "JPY", kr: "KRW" }[mode];
        const run = await ensureRun(null, mode);
        state.run = run;
        const stop = Number(data.get("stopPrice"));
        const result = await command("CREATE_PLAN", null, {
          mode,
          market,
          symbol,
          accountAlias: `market-hub:${mode}`,
          side: "BUY",
          validUntil: Date.now() + Number(data.get("validDays")) * 86400000,
          revision: {
            thesis: String(data.get("thesis")).trim(),
            targetShares: Number(data.get("shares")),
            currency,
            maxSlippageBps: 20,
            evidenceIds: state.draftEvidenceIds || [],
            ...(stop > 0 ? { stopPrice: stop } : {}),
          },
        });
        $("#planDialog").close();
        if (draft) {
          resetDraftSource();
          setInstrumentTarget(result.resource.plan);
          toast("决策草稿已创建");
          return await navigate("sim");
        }
        clearInstrumentTarget();
        setMode(mode);
        state.tab = "sim";
        history.replaceState(null, "", "#sim");
        state.plan = result.resource.plan;
        toast("决策草稿已创建");
        await refresh();
      }
      if (form.id === "aiResearchForm") {
        if (state.aiBusy) throw new Error("已有分析正在运行");
        state.aiBusy = true;
        try {
          const data = new FormData(form);
          state.aiResult = await api("/api/ai/research", {
            method: "POST",
            data: {
              mode: state.mode === "fusion" ? "cn" : state.mode,
              symbol: data.get("symbol"),
              question: data.get("question"),
            },
          });
          toast("真实模型研究已保存，结果仍需人工核验");
        } finally {
          state.aiBusy = false;
          if (state.tab === "openclaw") await renderSystem();
        }
      }
      if (form.id === "backtestForm") {
        const data = new FormData(form);
        state.backtest = await api("/api/research/backtest", {
          method: "POST",
          data: {
            mode: state.mode === "fusion" ? "cn" : state.mode,
            symbol: data.get("symbol"),
            type: data.get("type"),
            params: JSON.parse(data.get("params") || "{}"),
          },
        });
        disposeCharts();
        $("#backtestResult").innerHTML = backtestResultHtml(state.backtest);
        renderBacktestChart(state.backtest);
        toast("回测与滚动验证已完成");
      }
      if (form.id === "tdxForm") {
        const result = await api("/api/research/tdx", {
          method: "POST",
          data: {
            mode: state.mode === "fusion" ? "cn" : state.mode,
            symbol: $("#backtestForm").symbol.value,
            formula: new FormData(form).get("formula"),
          },
        });
        $("#tdxResult").textContent = JSON.stringify(result, null, 2).slice(
          0,
          7000,
        );
      }
      if (form.id === "journalForm") {
        await api("/api/workbench/journal", {
          method: "POST",
          data: { content: new FormData(form).get("content") },
        });
        toast("改进记录已保存");
        await renderEvolution();
      }
    } catch (error) {
      const message = managementError(error);
      const errorNode = form.id === "managementForm" ? $("#managementError") : form.id === "riskPolicyForm" ? $("#riskPolicyError") : null;
      if (errorNode) {
        errorNode.textContent = message;
        errorNode.hidden = false;
      }
      toast(message, true);
    } finally {
      if (submit) submit.disabled = originalDisabled || false;
      operationPending = false;
      navigationButtons.forEach((button) => (button.disabled = false));
      applyWritePolicy();
    }
  });
  $("#managementDialog").addEventListener("cancel", (event) => {
    if (operationPending) event.preventDefault();
  });
  $("#planDialog").addEventListener("cancel", (event) => {
    if (operationPending) event.preventDefault();
  });
  document.addEventListener("keydown", (event) => {
    if (operationPending || document.querySelector("dialog[open]")) return;
    if (event.target.matches("input,textarea,select")) return;
    if (["1", "2", "3"].includes(event.key))
      navigate({ 1: "market", 2: "sim", 3: "lab" }[event.key]).catch((e) =>
        toast(e.message, true),
      );
  });
  window.addEventListener("resize", () =>
    state.charts.forEach((chart) => chart.resize()),
  );
  window.addEventListener("hashchange", () => {
    const route = deskRoute(), tab = route.tab;
    if (operationPending) {
      history.replaceState(null, "", "#" + state.tab);
      return;
    }
    if (hasDeskRoute(tab) && route.mode) setMode(route.mode);
    if (Object.hasOwn(names, tab) && (tab !== state.tab || hasDeskRoute(tab))) return navigate(tab).catch((e) => toast(e.message, true));
  });
  updateClock();
  setInterval(updateClock, 1000);
  const initialRoute = deskRoute();
  state.tab = Object.hasOwn(names, initialRoute.tab) ? initialRoute.tab : "market";
  if (hasDeskRoute(state.tab) && initialRoute.mode) setMode(initialRoute.mode);
  window.DecisionShell?.setIndex(searchIndex);
  if (hasFeatureShell) {
    const policyObserver = new MutationObserver(() => { if (writeBlock()) applyWritePolicy(); });
    for (const selector of ["#pageContent","#marketDataContent","#shadowContent","#mandatesContent"])
      policyObserver.observe($(selector), {childList:true,subtree:true});
  }
  refresh();

  function syncQueueControls(queue) {
    const daily = state.tab === "daily" && state.queueFilter === "active";
    const selector = daily ? ".queue-full" : state.tab === "market" ? "[data-decision-rail]" : null;
    const view = selector && $(selector);
    if (!view) return;
    const focused = view.contains(document.activeElement) ? document.activeElement.closest("button") : null;
    if (daily) {
      const active = $('[data-action="queue-active"]');
      if (active) active.textContent = `当前事项 ${queue.counts.open}`;
      view.innerHTML = queueList(queue);
    } else {
      view.outerHTML = queueRail();
    }
    // A push can arrive well after the original visit has enabled its controls.
    // Enrol only the new DOM in this visit and reapply the read-only restrictions.
    applyWritePolicy();
    if (!focused) return;
    const next = $(selector);
    const equivalent = Array.from(next.querySelectorAll("button")).find(button =>
      ["action","id","plan","tab"].every(key => button.dataset[key] === focused.dataset[key]));
    if (equivalent && !equivalent.disabled) equivalent.focus({preventScroll:true});
    else {
      next.tabIndex = -1;
      next.focus({preventScroll:true});
    }
  }
  function updateQueue(event) {
    if (event.currentTarget !== queueEvents) return;
    let update;
    try { update = JSON.parse(event.data); } catch { return; }
    if (update?.type !== "queue" || !Array.isArray(update.items)) return;
    latestQueue = update;
    if (!state.workspace || isLocalTab()) return;
    const previous = state.workspace.queue;
    const queue = window.DecisionReads.queueFor(state.mode,update);
    state.workspace.queue = queue;
    renderStrip();
    if (previous.unavailable || JSON.stringify(previous.items) !== JSON.stringify(queue.items))
      syncQueueControls(queue);
    if (state.notifications && !previous.unavailable) {
      const oldIds = new Set(previous.items.filter(i => i.priority === 0).map(i => i.id));
      for (const item of queue.items)
        if (item.priority === 0 && !oldIds.has(item.id))
          new Notification("有一项决策事项需要检查", {
            body: "打开本地决策队列查看详情。", tag:item.id,
          });
    }
  }
})();
