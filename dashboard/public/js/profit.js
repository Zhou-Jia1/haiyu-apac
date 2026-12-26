"use strict";
(() => {
  const base = "/api/v6/profit";
  const path = id => `${base}/${encodeURIComponent(id)}`;
  const groups = {A:"AI 辅助", B:"无 AI", C:"等权持有", D:"市场参照"};
  const keys = Object.keys(groups);
  const labels = {
    RUNNING:"运行中", EXITING:"等待平仓", SETTLED:"已结算", INCOMPLETE:"记录不完整",
    unverified:"未验证", insufficient:"证据不足", failed:"本窗未通过", passed:"本窗通过",
    up:"上行", down:"下行", range:"震荡", sideways:"震荡", highRisk:"高风险", high_risk:"高风险",
    trend:"趋势", reversal:"短期反转", lowVol:"低波动",
    TARGET:"收益触线", LOSS:"亏损触线", EXPIRY:"到期", MANUAL:"手动结束",
    buy:"买入", sell:"卖出", BUY:"买入", SELL:"卖出",
    REJECTED:"已拒绝", APPLIED:"已采纳", SKIPPED:"未派发", UNKNOWN:"结果未知", TIMEOUT:"超时",
    NO_AI:"无 AI", NO_OPEN:"缺可成交开盘价", NO_CLOSE:"缺可信收盘价", OPEN_LIMIT:"开盘额度受限",
    INELIGIBLE_OR_UNPRICED:"不合格或缺价", RISK_LOCKED:"禁止增加风险",
    DEMO_NO_MODEL:"本地演示，未调用模型", MODEL_CHANGED:"未派发：模型身份变化", RISK_OR_DATA:"未派发：风险或证据约束",
    NO_CANDIDATE:"未派发：无合格候选", DAILY_LIMIT:"未派发：当日额度已用", BUDGET_EXHAUSTED:"未派发：累计额度已用完",
    SENT:"已派发", HOLD:"主动维持",
    STOPPED:"已停止", STALE:"结果过期", MISMATCH:"模型身份不符",
    RATE_LIMITED:"行情源限流", NO_HISTORY:"无可用行情", STALE_HISTORY:"行情过期",
    HISTORY_GAP:"历史日线不连续", DATA_UNAVAILABLE:"行情暂不可用",
  };
  const label = key => Object.hasOwn(labels,key) ? labels[key] : key || "—";
  const finite = Number.isFinite;
  const fmt = (value, digits = 2) => finite(value) ? value.toLocaleString("zh-CN", {maximumFractionDigits:digits}) : "—";
  const pct = value => finite(value) ? fmt(value) + "%" : "—";
  const ratio = value => finite(value) ? pct(100 * value) : "—";
  const signed = value => (value > 0 ? "+" : "") + fmt(value);
  const kind = run => run.kind === "demo" ? (run.mode === "forward" ? "演示前瞻" : "演示回放") :
    run.kind === "forward" ? "真实行情前瞻" : "公开历史回放";

  function localApi(fetcher) {
    async function send(url, options) {
      const response = await fetcher(url, {
        credentials:"same-origin", cache:"no-store", signal:AbortSignal.timeout(120000), ...options,
      });
      const result = await response.json();
      if (!response.ok || result.ok !== true) throw Error(result.error?.message || "本机请求失败。");
      return result.data;
    }
    return async (url, body) => {
      if (body === undefined) return send(url, {method:"GET"});
      const token = (await send("/api/decision/session", {method:"GET"}))?.csrfToken;
      if (!token) throw Error("本机会话不可用，请重新打开工作台。");
      return send(url, {
        method:"POST", body:JSON.stringify(body),
        headers:{"Content-Type":"application/json", "Idempotency-Key":"profit-" + crypto.randomUUID(), "X-CSRF-Token":token},
      });
    };
  }

  async function readRun(api, id) {
    const status = await api(base);
    if (!status.enabled || !status.runs?.length) return {status, run:null};
    const selected = status.runs.find(item => item.id === id) ||
      status.runs.find(item=>["RUNNING","EXITING"].includes(item.state)) || status.runs[0];
    const run = await api(path(selected.id));
    if (!run?.id || run.id !== selected.id) throw Error("返回的轮次不匹配，请刷新。");
    return {status, run};
  }

  function requestBody(status, method, fields) {
    if (!status.enabled || status.fusionPolicy?.readOnly || !["demo","live"].includes(status.dataMode)) throw Error("收益验证不可用。");
    const accountId = fields.accountId || null, targetPct = Number(fields.targetPct);
    const account = status.accounts?.find(a => a.id === accountId);
    if ((method === "forward" || accountId) && !account)
      throw Error("请选择可用的港元模拟账户。");
    if (account && (!(account.cash > 0) || account.state && !["IDLE","SETTLED"].includes(account.state)))
      throw Error("账户已在托管或余额不足。请选择空闲且有余额的账户。");
    if (!(targetPct >= 0.01 && targetPct <= 1000)) throw Error("目标净收益率应在 0.01% 至 1000% 之间。");
    if (method === "history") return {accountId,targetPct};
    if (method !== "forward" || !fields.scheduled || !fields.allowMarket) throw Error("须为本轮授权定时模拟与行情读取。");
    const live = status.dataMode === "live", model = live ? status.provider?.model : null;
    if (live && (!status.provider?.configured || !model || !fields.allowPaid)) throw Error("须为本轮授权已配置的指定模型。");
    const callLimit = Number(fields.callLimit);
    if (!Number.isInteger(callLimit) || callLimit < 1 || callLimit > 100) throw Error("调用上限应为 1–100 的整数。");
    return {accountId,targetPct,scheduled:true,allowMarket:true,allowPaid:live,model,callLimit};
  }

  function planNotice(plan, limit) {
    if (!plan) return "无法核对登记窗口的港股交易日历。";
    const {days,slots,requiredValid} = plan;
    const term = days<60 ? "，不足 60 个交易日，仅供观察" : "";
    const budget = limit<requiredValid ? "，当前调用上限不足" : "";
    return `登记窗含 ${days} 个交易日${term}。若 A 持续运行至到期，共 ${slots} 个应决策时点，90% 覆盖需至少 ${requiredValid} 次有效决策${budget}。系统不会自动增加授权。`;
  }

  function verdictFor(run) {
    const verdict = run.report?.verdict || "unverified";
    if (!["passed","failed"].includes(verdict)) return verdict;
    const {scheduled,valid} = run;
    const covered = Number.isSafeInteger(scheduled) && scheduled>0 && Number.isSafeInteger(valid) &&
      valid<=scheduled && 10*valid>=9*scheduled;
    return covered && !run.stopRequested && run.kind==="forward" ? verdict : "insufficient";
  }

  function summary(run) {
    const report = run.report || {}, {A, B} = report.groups || {};
    const compare = run.kind === "forward" && finite(A?.modelFees) && finite(A?.pnl);
    // A missing historical decision can never be reconstructed from B.
    const useB = !A && (run.kind === "history" || run.mode === "history" || run.kind === "demo" && run.mode !== "forward");
    const selected = report.days === 0 ? null : useB ? B : A;
    const diff = compare && selected && finite(B?.pnl) ? report.balanceDiff?.B : null;
    return {
      group:useB ? "B" : "A", pnl:selected?.pnl ?? null, returnPct:selected?.returnPct ?? null,
      drawdownPct:selected?.drawdownPct ?? null, gain:diff?.pnl ?? null, points:diff?.pct ?? null,
      targetMet:compare && run.state === "SETTLED" && report.settled && ["passed","failed"].includes(verdictFor(run)) ?
        report.targetMet ?? null : null,
    };
  }

  function series(books) {
    const dates = [...new Set(keys.flatMap(k => (books[k]?.curve || []).map(p => p.date)))].sort();
    const lines = {};
    for (const k of keys) {
      const points = new Map((books[k]?.curve || []).map(p => [p.date, Object.hasOwn(p,"netNav") ? p.netNav : p.nav]));
      lines[k] = dates.map(day => points.get(day) ?? null);
    }
    return {dates,lines};
  }

  if (typeof module === "object" && module.exports) {
    module.exports = {localApi,readRun,requestBody,summary,series,planNotice};
    return;
  }

  const $ = id => document.getElementById(id);
  const api = localApi(fetch), shell=window.DecisionShell;
  const form = $("create"), fields = form.elements;
  let status, run, busy = false, reading=false, revision=0;

  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (className) element.className = className;
    return element;
  }
  function set(id, text) { $(id).textContent = text ?? "—"; }
  function tell(message, problem = false) {
    $("notice").className = problem ? "problem" : "";
    $("notice").setAttribute("role", problem ? "alert" : "status");
    set("notice",message);
  }
  function table(id, columns, rows, empty) {
    const target = $(id);
    if (!rows.length) {
      target.replaceChildren(node("p",empty,"ap-empty"));
      return;
    }
    const wrapper = node("div",null,"ap-table"), view = node("table");
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role","region");
    wrapper.setAttribute("aria-label",columns[0] + "明细");
    const head = view.createTHead().insertRow(), body = view.createTBody();
    for (const name of columns) {
      const th = node("th",name);
      th.scope = "col";
      head.append(th);
    }
    for (const values of rows) {
      const row = body.insertRow();
      for (const value of values) {
        const cell = row.insertCell();
        cell.textContent = value ?? "—";
        if (cell.textContent.length > 18) cell.className = "long";
      }
    }
    wrapper.append(view);
    target.replaceChildren(wrapper);
  }

  function drawChart(books) {
    const {dates,lines} = series(books);
    const values = Object.values(lines).flat().filter(finite);
    $("chart").hidden = !values.length;
    set("chart-note",values.length ? "拖动滑块逐日核对。缺失净值留空，不插值。" : "暂无可核实净值。");
    if (!values.length) return;
    const low = Math.min(...values), high = Math.max(...values);
    const pad = Math.max((high - low) * 0.08, 0.01), bottom = low - pad, top = high + pad;
    const x = i => dates.length === 1 ? 500 : i * 1000 / (dates.length - 1);
    const y = value => 210 * (top - value) / (top - bottom);
    const chart = $("paths"), cursor = $("cursor");
    function shape(type, className, attrs) {
      const svg = document.createElementNS(chart.namespaceURI,type);
      svg.setAttribute("class",className);
      for (const [name,val] of Object.entries(attrs)) svg.setAttribute(name,val);
      chart.append(svg);
      return svg;
    }
    chart.replaceChildren();
    $("scale").replaceChildren();
    for (let i = 0; i <= 4; i++) {
      shape("line","grid",{x1:0,x2:1000,y1:i * 52.5,y2:i * 52.5});
      $("scale").append(node("span",fmt(top - i * (top - bottom) / 4)));
    }
    for (const k of [...keys].reverse()) {
      let d = "";
      lines[k].forEach((value,i) => {
        if (!finite(value)) return;
        const move = finite(lines[k][i-1]) ? "L" : "M";
        d += `${move}${x(i)},${y(value)}`;
        if (move === "M" && !finite(lines[k][i+1])) d += "h0.1";
      });
      if (d) shape("path","group-" + k,{d});
    }
    const marker = shape("line","marker",{y1:0,y2:210});
    cursor.max = dates.length - 1;
    cursor.value = cursor.max;
    cursor.disabled = dates.length < 2;
    cursor.oninput = () => {
      const i = Number(cursor.value);
      marker.setAttribute("x1",x(i));
      marker.setAttribute("x2",x(i));
      set("cursor-date",dates[i]);
      cursor.setAttribute("aria-valuetext",dates[i]);
      $("legend").replaceChildren(...keys.map(k => {
        const name = k === "A" && run.kind === "demo" ? "演示规则" : groups[k];
        const item = node("div",`${k} · ${name}`,"group-" + k);
        item.append(node("strong",fmt(lines[k][i])));
        return item;
      }));
    };
    cursor.oninput();
  }

  function drawSummary() {
    const result = summary(run), report = run.report || {}, policy = run.policy || {}, source = run.source || {};
    const group = result.group, ledger = report.days === 0 ? null : report.groups?.[group];
    const demo = run.kind === "demo", settled = run.state === "SETTLED";
    set("evidence",`${kind(run)} · ${label(run.state)}`);
    const asOf = run.asOf || report.asOf;
    set("as-of",`${source.name || "等待首批行情"} · ${asOf ? "截至 " + asOf : "暂无估值"}`);
    set("group",group + " · ");
    set("risk-group",group + " · ");
    for (const name of ["pnl","gain"]) {
      set(name,signed(result[name]));
      $(name).className = result[name] < 0 ? "negative" : result[name] > 0 ? "positive" : "";
    }
    set("rate",finite(result.pnl) ? `${settled ? "结算" : "估值"}收益率 ${pct(result.returnPct)}` :
      finite(ledger?.tradePnl) ? `仅交易盈亏 ${signed(ledger.tradePnl)}` : "暂无可核实收益");
    set("points",finite(result.points) ? signed(result.points) + " 个百分点" :
      group === "B" ? "A 无可验证决策" : demo ? "演示不作比较" : "暂无可比证据");
    set("drawdown",pct(result.drawdownPct));
    set("risk-limit","亏损线 " + (finite(policy.lossPct) ? "−" + pct(policy.lossPct) : "—"));
    const verdict = verdictFor(run);
    set("verdict",label(verdict));
    $("verdict").className = "ap-tag" + (verdict === "passed" ? "" : " ap-warning");
    const reached = result.targetMet === null ? "暂不判定" : result.targetMet ? "已达到" : "未达到";
    set("target",`A 组目标 ${pct(run.targetPct)} · ${reached}`);
    set("basis",[
      demo ? "合成行情演示，非真实 AI 决策，不计入真实统计。" :
        run.kind === "history" ? "固定名单探索，存在选样偏差。历史回放不能验证 AI 增益。" :
        `有效 AI 决策 ${fmt(run.valid)} / ${fmt(run.scheduled)} 个应决策时点。A − B 为账面差，可能来自持有现金，不代表 AI 贡献。`,
      group === "B" ? "首栏与回撤仅展示 B 组（无 AI）。" : "",
      !settled ? "未共同结算，触发退出不等于成交。" : "",
    ].join(""));
    const reasons = [...(report.reasons || [])];
    const plan = report.forwardPlan;
    if (plan && run.state==="RUNNING" && (plan.days<60 || run.callLimit<plan.requiredValid))
      reasons.push(planNotice(plan,run.callLimit));
    if (run.lastError) reasons.unshift(`${run.lastError.day}：${label(run.lastError.code)}`);
    $("reasons").replaceChildren(...reasons.map(text => node("li",text)));
    $("running").hidden = status.fusionPolicy?.readOnly || !(run.mode === "forward" || run.kind === "forward") ||
      !["RUNNING","EXITING"].includes(run.state);
    $("stop").hidden = run.state === "EXITING";
    set("next",run.state === "EXITING" ? "等待后续可信开盘，缺价或部分成交会延后结算。" :
      "港股交易日北京时间 18:30 起可推进。" + (demo ? "仅使用本地演示数据。" :
      `指定模型 ${run.model || "未记录"}，已用 ${fmt(run.attempts)} / ${fmt(run.callLimit)} 次。推进可能调用模型并计费。只查看结果请用刷新。`));
  }

  function drawBooks() {
    const report = run.report || {}, summaryGroups = report.groups || {}, books = run.books || {};
    const available = keys.filter(k => summaryGroups[k]);
    table("comparison",["账本","状态","净盈亏（港元）","净收益率","最大回撤","夏普","持仓估值","结算日"],
      keys.map(k => {
        const g = summaryGroups[k];
        const name = run.kind === "demo" && k === "A" ? "演示规则" : groups[k];
        const result = report.days === 0 ? null : g;
        return [k + " · " + name, g ? label(g.state) : k === "A" ? "无可验证决策" : "不可用",
          signed(result?.pnl),pct(result?.returnPct),pct(result?.drawdownPct),fmt(result?.sharpe),fmt(result?.marketValue),g?.settledOn];
      }));
    drawChart(books);
    const delta = (a,b) => finite(a) && finite(b) ? signed(a-b) : "—";
    table("difference",["比较","账面差（港元）","差值（百分点）","换手差（百分点）","交易费差","滑点差","模型费差"],
      keys.slice(1).map(k => {
        const a = summaryGroups.A, b = summaryGroups[k];
        const diff = run.kind === "forward" && report.days>0 && finite(a?.modelFees) && report.balanceDiff?.[k];
        return [`A − ${k}`,signed(diff?.pnl),signed(diff?.pct),delta(a?.turnoverPct,b?.turnoverPct),
          delta(a?.fees,b?.fees),delta(a?.slippage,b?.slippage),delta(a?.modelFees,b?.modelFees)];
      }));
    table("costs",["组别","交易盈亏","交易费","滑点","模型费用","双倍成本收益率","累计换手","成交笔数","成交标的"],
      (report.days === 0 ? [] : available).map(k => {
        const g = summaryGroups[k];
        const symbols = new Set((books[k]?.fills || []).map(f => f.symbol));
        return [k,signed(g.tradePnl),fmt(g.fees),fmt(g.slippage),g.modelFees === null ? "待核清" : fmt(g.modelFees),
          pct(g.stressReturnPct),pct(g.turnoverPct),fmt(g.fillCount),[...symbols].join("、") || "—"];
      }),"暂无成本记录。");
    table("attribution",["组别","标的","价格贡献","交易费","滑点","费后交易盈亏"],
      available.flatMap(k => (summaryGroups[k].attribution || []).map(row =>
        [k,row.symbol,signed(row.pricePnl),fmt(row.fees),fmt(row.slippage),signed(row.tradePnl)])),
      "暂时没有可拆分的标的交易盈亏。");
    table("orders",["组别","触发日","原因","触发净值","结算净值","待成交委托"],
      available.map(k => {
        const book = books[k], g = summaryGroups[k], trigger = book?.trigger || g.trigger;
        const pending = (book?.orders || []).map(order => `${order.symbol} ${label(order.side)}`);
        return [k,trigger?.day,label(trigger?.reason),fmt(trigger?.netNav),
          g.state === "SETTLED" ? fmt(g.netNav) : "—",pending.join("、") || "无"];
      }),"暂无委托。");
    const entries = key => keys.flatMap(k => (books[k]?.[key] || []).map(item => ({...item, k})))
      .sort((a,b) => String(b.date || b.day).localeCompare(String(a.date || a.day)));
    table("fills",["成交日","组别","标的","方向","数量","成交价","交易费","滑点","决定日"],
      entries("fills").map(f => [f.date,f.k,f.symbol,label(f.side),fmt(f.qty,8),fmt(f.price,5),fmt(f.fee),fmt(f.slippage),f.day]),
      "尚无模拟成交，未成交的委托不计入收益。");
    table("rejections",["否决 / 缺口日","组别","标的","原因"],
      [...entries("rejections"),...entries("gaps")].map(r => [r.date || r.day,r.k,r.symbol,label(r.reason)]),
      "账本没有额外的交易否决或估值缺口。");
  }

  function drawDecisions() {
    const records = [...(run.decisions || [])].reverse();
    const list = values => Object.entries(values || {}).map(([key,value]) => `${label(key)} ${pct(value)}`).join("、") || "—";
    table("decisions",["决策日","行情日","市场","AI 状态","决策 / 拒绝原因","子策略权重","量化目标仓位"],
      records.map(d => [d.day,d.asOf,label(d.regime),label(d.aiStatus)+(d.costHKD===null?" · 费用未知":""),
        label(d.reason),list(d.weights),list(d.targets)]),
      "还没有决策记录。未派发请求不代表 AI 决定持有现金。");
    table("training",["决策日","训练日数","样本","标签截止","平均绝对误差","校准误差","已评估数"],
      records.map(({day,training:t = {}}) => [day,fmt(t.dates),fmt(t.samples),t.lastExitDate,pct(t.maePct),ratio(t.ece),fmt(t.evaluated)]),
      "没有训练记录。");
    const day = $("day");
    day.replaceChildren(...records.map((record,i) => new Option(record.day,i)));
    day.parentElement.hidden = !records.length;
    day.onchange = () => {
      const record = records[day.value];
      const proposal = record?.proposal;
      set("proposal",proposal ? `模型判断：${proposal.summary || "未记录"}。反向证据：${proposal.counterargument || "未记录"}。` : "");
      table("adjustments",["AI 提议标的","目标仓位","调整理由"],
        (proposal?.targets || []).map(t => [t.symbol,pct(t.weightPct),t.reason]),proposal ? "未提出目标仓位调整。" : "");
      $("adjustments").hidden = !proposal;
      table("candidates",["标的","5 日收益","20 日收益","波动","回撤","预测净收益","盈利概率","目标仓位"],
        (record?.candidates || []).map(c => [c.symbol,pct(c.return5Pct),pct(c.return20Pct),pct(c.volatilityPct),
          pct(c.drawdownPct),pct(c.expectedNetPct),ratio(c.probability),pct(record.targets?.[c.symbol])]),
        "暂无当日候选。样本不足时不显示预测。");
    };
    day.onchange();
    table("factors",["决策日","价格","成交量","行业","财报","新闻","公告","资金流"],
      records.map(({day,factorCoverage:f = {}}) => [day,...[f.price,f.volume,f.sector,f.fundamentals,f.news,f.filing,f.flow].map(ratio)]),
      "尚无分项覆盖率。");
    const s = run.source || {}, p = run.policy || {}, report = run.report || {};
    const facts = [
      ["行情来源",s.name],["数据跨度",`${s.start || "—"} 至 ${s.end || "—"}`],["行情覆盖率",ratio(s.coverage)],
      ["市场代理",s.proxy || "不可用"],["目录版本",s.catalog],["目录生效日",s.effectiveDate],
      ["各组起始本金（港元）",fmt(p.capital)],["最长期限（自然日）",fmt(p.maxDays)],
      ["单票 / 总仓位",pct(p.singlePct) + " / " + pct(p.grossPct)],["单日换手上限",pct(p.turnoverPct)],
      ["交易费 / 滑点（基点）",fmt(p.feeBps) + " / " + fmt(p.slippageBps)],
      ["观察日数",fmt(report.days)],["有效 AI 决策覆盖率",run.kind === "forward" ? pct(report.coveragePct) : "不适用"],
      ["策略版本",run.version],["轮次编号",run.id],
      ["评估窗口",`${run.startDay || "—"} 至 ${run.endDate || "—"}`],
      ["指定模型",run.model || "未调用"],["本轮调用 / 额度",run.kind === "forward" ? fmt(run.attempts) + " / " + fmt(run.callLimit) : "不适用"],
    ];
    $("source").replaceChildren(...facts.map(([name,value]) => {
      const pair = node("div");
      pair.append(node("dt",name),node("dd",value || "—"));
      return pair;
    }));
    $("notes").replaceChildren(...(s.notes || []).map(note => node("li",note)));
  }

  // Search only what was loaded for this run. Selection never puts an account, date or query in the URL.
  function searchEntries() {
    if (busy || !run) return [];
    const current=run;
    function reveal(target,select) {
      return ()=>{
        shell.close();
        if (busy || run!==current) return;
        const container=target.closest("details");
        if (container) container.open=true;
        select?.();
        target.focus();
        target.scrollIntoView({block:"center"});
      };
    }
    const entries=[...(current.decisions || [])].reverse().map((record,index)=>({
      title:[record.day,...(record.candidates || []).map(c=>c.symbol)].join(" · "),
      meta:"本轮验证决策",icon:"history",run:reveal($("day"),()=>{
        $("day").value=String(index);
        $("day").onchange();
      })
    }));
    const symbols=new Set(keys.flatMap(k=>(current.books?.[k]?.fills || []).map(f=>f.symbol)));
    const fills=$("fills").querySelector(".ap-table");
    if (fills) for(const symbol of symbols) entries.push({title:String(symbol),meta:"本轮模拟成交",icon:"layers",run:reveal(fills)});
    return entries;
  }

  function clearConsent() {
    for (const name of ["allowPaid","allowMarket","scheduled"]) fields[name].checked = false;
  }

  function inputs() {
    return {
      accountId:fields.accountId.value, targetPct:fields.targetPct.value, callLimit:fields.callLimit.value,
      scheduled:fields.scheduled.checked, allowMarket:fields.allowMarket.checked, allowPaid:fields.allowPaid.checked,
    };
  }

  function updateSetup() {
    const forward = fields.method.value === "forward", live = status.dataMode === "live";
    const account = status.accounts?.find(a => a.id === fields.accountId.value);
    $("account").options[0].textContent = forward ? "请选择港元模拟账户" : "默认设置 · 100,000 港元";
    $("account").required = forward;
    $("consent").hidden = $("consent").disabled = !forward;
    $("paid").hidden = fields.allowPaid.disabled = !live;
    set("start",forward ? "启动前瞻模拟" : "运行历史回放");
    set("method-note",forward ? "从本轮授权后开始跟踪。不继承账户授权，不补跑错过的 AI 决策。" :
      (live ? "仅读取公开历史行情。" : "只使用本地合成日线。") + "回放 B、C、D 组，不调用模型，不补写历史 AI 决策。");
    set("model-note",live ? `指定模型：${status.provider?.model || "未配置"}。每交易日最多 1 次。次数不等于金额上限，已派发的调用可能计费。` :
      "演示仅使用本地规则，无真实模型调用或费用。每交易日最多模拟 1 次。");
    const p = account?.policy;
    set("plan-note",live && forward && account ? planNotice(account.forwardPlan,Number(fields.callLimit.value)) : "");
    set("account-note",p ? `账户现金 ${fmt(account.cash)} 港元 · 期限 ${fmt(p.maxDays)} 天 · 亏损线 ${pct(p.lossPct)} · 单票 / 总仓位 ${pct(p.singlePct)} / ${pct(p.grossPct)} · 单日换手 ${pct(p.turnoverPct)} · 交易费 / 滑点 ${fmt(p.feeBps)} / ${fmt(p.slippageBps)} 基点` : "");
    let reason = "";
    try { requestBody(status,fields.method.value,inputs()); }
    catch (error) { reason = error.message; }
    set("blocked",reason);
    $("start").disabled = !!reason;
  }

  function display() {
    const live = status.dataMode === "live", demoId = live ? "00700" : "09001";
    const readOnly = status.fusionPolicy?.readOnly === true;
    const manual = status.fusionPolicy?.backgroundScheduling === false ||
      (Array.isArray(status.fusionPolicy?.scheduledDesks) && !status.fusionPolicy.scheduledDesks.includes("profit"));
    $("fusion-policy").hidden = !readOnly && !manual;
    set("fusion-policy",readOnly ? "独立演示只读 · 不创建验证，不导入证据，不调用模型。" :
      manual ? "收益验证的后台定时推进已关闭。前瞻模拟需手动推进，错过的决定不会补做。" : "");
    $("experiment-tools").hidden = readOnly;
    set("mode",live ? "港股 / 港元模拟 · 真实行情模式" : "港股 / 港元模拟 · 演示模式");
    $("lab").hidden = !status.enabled;
    for (const id of ["pick-label","runs","export","report","compare-panel","audit"]) $(id).hidden = !run;
    $("running").hidden=true;
    if (!status.enabled) {
      tell("本机未启用收益验证。可返回自主模拟账户继续操作。");
      return;
    }
    $("setup").open = !run && !readOnly;
    $("empty").hidden = !!run;
    if (readOnly) set("empty-note","当前环境只读，可通过下方研究报告原文查看历史对照。");
    $("account").replaceChildren(new Option("",""), ...(status.accounts || []).map(a =>
      new Option(`${a.id} · ${fmt(a.cash)} 港元`,a.id)));
    form.reset();
    fields.method.value = "history";
    clearConsent();
    if (!readOnly) updateSetup();
    set("import-note",live ? "仅接收本机港股目录中的五位股票代码。" : "演示仅接受 09001–09012 的模拟标的。");
    $("events").placeholder = JSON.stringify([{symbol:demoId,source:"示例来源",kind:"sector",value:"示例行业",publishedAt:1767225600000}]);
    if (!run) return;
    $("runs").replaceChildren(...status.runs.map(item => new Option(
      `${kind(item)} · ${item.asOf || "待估值"} · ${label(item.state)} · ${item.id.slice(-6)}`,item.id)));
    $("runs").value = run.id;
    drawSummary();
    drawBooks();
    drawDecisions();
  }

  async function action(message, task, read=false) {
    if (busy && !(read && reading)) return;
    reading=read;
    const current=++revision;
    busy = true;
    $("lab").inert = true;
    $("desk").setAttribute("aria-busy","true");
    $("refresh").disabled = $("runs").disabled = $("export").disabled = true;
    tell(message);
    try {
      await task(current);
    } catch (error) {
      if (current===revision) tell(error.message || "请求未完成，请刷新核实。",true);
    } finally {
      if (current===revision) {
        busy = reading = false;
        $("lab").inert = false;
        $("desk").setAttribute("aria-busy","false");
        $("refresh").disabled = $("runs").disabled = $("export").disabled = false;
      }
    }
  }

  function load(id) {
    return action("正在读取本机记录…",async current => {
      shell?.close();
      $("lab").hidden = true;
      $("fusion-policy").hidden = true;
      try {
        const fresh=await readRun(api,id);
        if (current!==revision) return;
        ({status,run}=fresh);
        tell("");
        display();
      } catch (error) {
        if (current!==revision) return;
        status=run=null;
        $("lab").hidden = $("runs").hidden = $("pick-label").hidden = $("export").hidden = true;
        throw error;
      }
    },true);
  }

  async function write(url, data, expectedId) {
    if (!status?.enabled || status.fusionPolicy?.readOnly) return;
    await action("正在更新模拟账本，请勿重复提交…",async () => {
      clearConsent();
      updateSetup();
      try {
        const out = await api(url,data);
        if (!out?.id || (expectedId && out.id !== expectedId)) throw Error("轮次不匹配。");
        run = out;
        status.runs = [run,...status.runs.filter(item => item.id !== run.id)];
        display();
        tell("已更新本轮模拟记录。");
      } catch (error) {
        throw Error(`${error.message} 请先刷新核对本机记录，系统不会自动重发。`);
      }
    });
    if (run && !$("setup").open) $("report").focus();
    else $("notice").scrollIntoView({block:"nearest"});
  }

  $("refresh").onclick = () => load(run?.id);
  $("runs").onchange = () => load($("runs").value);
  form.oninput = event => {
    if (["method","accountId","targetPct","callLimit"].includes(event.target.name)) clearConsent();
    updateSetup();
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (busy) return;
    const method = fields.method.value;
    try { void write(base + "/" + method,requestBody(status,method,inputs())); }
    catch (error) { set("blocked",error.message); }
  };
  $("advance").onclick = () => write(path(run.id) + "/advance",{},run.id);
  $("stop").onclick = () => {
    if (!busy && window.confirm("确认结束并平仓？本轮将停止新增风险，等待后续可信开盘退出。"))
      void write(path(run.id) + "/stop",{},run.id);
  };
  $("export").onclick = () => {
    if (!run || busy) return;
    const blob = new Blob([JSON.stringify(run,null,2)],{type:"application/json"});
    const link = node("a");
    link.href = URL.createObjectURL(blob);
    link.download = "profit-" + run.id + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href),1000);
  };
  $("import-form").onsubmit = event => {
    event.preventDefault();
    if (busy || !status?.enabled || status.fusionPolicy?.readOnly) return;
    let events;
    try { events = JSON.parse($("events").value); }
    catch { set("import-result","无法读取 JSON，请检查引号、逗号与方括号。"); return; }
    if (!Array.isArray(events) || !events.length || events.length > 200) {
      set("import-result","请提供包含 1–200 条记录的 JSON 数组。");
      return;
    }
    void action("正在导入证据…",async () => {
      set("import-result","正在导入…");
      try {
        const result = await api(base + "/events",{events});
        $("events").value = "";
        set("import-result",`已导入 ${fmt(result.count)} 条证据。既有决定不变。`);
        tell("");
      } catch (error) {
        set("import-result",error.message);
        throw error;
      }
    });
  };
  shell?.setIndex(searchEntries);
  void shell?.read("/api/health").then(health=>{
    shell.setHealth(health);
    for(const link of document.querySelectorAll("#desk [data-feature]"))
      link.hidden=!health.features?.includes(link.dataset.feature);
  }).catch(()=>{ /* Keep the report usable even if capabilities are unavailable. */ });
  void load();
})();
