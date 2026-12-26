"use strict";
(() => {
  const base = "/api/v5/autopilot";
  const markets = {cn:"沪深 A 股", hk:"港股", jp:"日股", kr:"韩股"};
  const node = typeof module === "object" && module.exports;
  const {states,why,budget,dispatchRules,conclusion,instructions,story} = node ? require("./decision/record") : window.DecisionRecord;
  const {snapshot} = node ? require("./decision/account") : window.DecisionAccount;
  const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const fmt = (n, digits=2) => Number.isFinite(n) ? n.toLocaleString("zh-CN",{maximumFractionDigits:digits}) : "—";
  const pct = n => Number.isFinite(n) ? `${fmt(n)}%` : "—";
  const money = (n, c) => Number.isFinite(n) ? `${fmt(n)} ${c || ""}`.trim() : "—";
  const stamp = t => t != null && Number.isFinite(new Date(t).getTime()) ?
    new Date(t).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})+" 北京时间" : "未记录";
  const facts = pairs => `<dl class="ap-facts">${pairs.map(([k,v])=>`<div><dt>${esc(k)}</dt><dd>${esc(v ?? "—")}</dd></div>`).join("")}</dl>`;
  const table = (headers, rows, empty) => rows.length ?
    `<div class="ap-table" tabindex="0" role="region" aria-label="${esc(headers[0])}明细"><table><thead><tr>${headers.map(h=>`<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(v=>`<td>${esc(v ?? "—")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` :
    `<p class="ap-empty">${esc(empty)}</p>`;
  const button = (action,label,style="quiet") => `<button type="button" class="ap-${style}" data-action="${action}">${esc(label)}</button>`;
  const field = (name,label,min,max,value,step="any") => `<label>${esc(label)}<input name="${name}" type="number" min="${min}" max="${max}" step="${step}" value="${esc(value)}" required></label>`;
  const marketName = mode => markets[mode] || mode || "未知市场";
  const marketOf = (s,a) => s.markets?.find(m=>m.mode===a?.policy?.mode);
  const sameProvider = (a,b) => !!a && !!b && ["host","model","protocol"].every(k=>a[k] && a[k]===b[k]);
  const providerName = p => p?.host && p.model && p.protocol ? `${p.host} / ${p.model} / ${p.protocol}` : "未配置";
  const supported = s => (s.markets || []).filter(m=>m.supported);
  const hasGoal = a => ["RUNNING","PAUSED","EXIT_PENDING"].includes(a.state);
  const route = id => `${base}/accounts/${encodeURIComponent(id)}`;
  const ordersFor = b => instructions(b.orders,b.fills) || [];
  const byDay = a => [...(a.rounds || [])].sort((x,y)=>String(y.day).localeCompare(String(x.day)) || (y.at??0)-(x.at??0));
  const limits = (s,a) => {
    const auth=a.auth || {}, issues=[];
    if (!marketOf(s,a)?.supported) issues.push("此市场没有开放的研究目录");
    if (auth.scheduled!==true) issues.push("未授权本机定时运行");
    if (auth.allowMarket!==true) issues.push("未授权定时读取行情");
    if (s.dataMode==="live") {
      const quota=budget(a,s);
      if (!quota.enabled) issues.push(quota.issue);
      else if (quota.total===0) issues.push("账户累计模型额度用尽");
      else if (!quota.unlimited && quota.total===null) issues.push("累计模型用量待核验");
    }
    return issues;
  };
  function terms(a,s) {
    const p=a.policy, auth=a.auth || {}, currency=p.currency, quota=budget(a,s);
    return facts([["市场 / 本币",`${marketName(p.mode)} / ${currency || "—"}`],["当前账户现金",money(a.cash,currency)],
      ["亏损线 / 最长期限",`−${pct(p.lossPct)} / ${fmt(p.maxDays)} 天`],["单票 / 总股票仓位",`${pct(p.singlePct)} / ${pct(p.grossPct)}`],
      ["单日换手上限",pct(p.turnoverPct)],["单边手续费 / 滑点",`${fmt(p.feeBps)} / ${fmt(p.slippageBps)} 基点`],
      ["定时运行 / 读取行情",`${auth.scheduled?"已授权":"未授权"} / ${auth.allowMarket?"已授权":"未授权"}`],
      ["已授权模型",auth.allowPaid?providerName(auth.provider):"未授权"],
      quota.enabled&&!quota.unlimited?["调用已用 / 有效限额",`今日 ${fmt(a.used?.today)} / ${fmt(quota.dailyLimit)}；账户累计 ${fmt(a.used?.total)} / ${fmt(quota.totalLimit)}`]:["模型用量",quota.usage]])+
      (s.dataMode==="live"?`<p class="ap-help">${esc(dispatchRules)}</p>`:"");
  }
  function catalogView(s) {
    return `<details><summary>查看市场开放范围与目录版本</summary>${table(["市场 / 币种","状态","研究范围 / 目录","来源 / 生效日"],
      (s.markets || []).map(m=>[`${marketName(m.mode)} / ${m.currency || "—"}`,m.supported?"已开放":"未开放",
        m.supported?[m.scope,m.catalogVersion].filter(Boolean).join(" · ") || "限本机随附目录":why(m.reason),[m.source,m.effectiveDate].filter(Boolean).join(" · ") || "—"]),"尚无市场目录。")}
      ${(s.markets || []).flatMap(m=>(m.changeLog || []).map(r=>`<p class="ap-help">${esc(marketName(m.mode))}目录变更 · ${esc(r.date)}：${esc(r.change)}</p>`)).join("")}</details>`;
  }
  function createView(s) {
    const choices=(s.markets || []).map(m=>`<option value="${esc(m.mode)}" ${m.supported?"":"disabled"}>${esc(marketName(m.mode))} · ${esc(m.currency)}${m.supported?"":"（未开放）"}</option>`);
    return `<section class="ap-panel"><h2>首次设置模拟账户</h2><p class="ap-help">单市场、本币、只做多，不使用杠杆。保存后仍未授权，不会访问行情或调用模型。</p>
      <form data-form="create"><fieldset><legend>账户资金与保护条件</legend><div class="ap-grid">
      <label>市场与币种<select name="mode" required>${choices.join("")}</select></label>
      ${field("capital","独立模拟本金（市场本币）",1,1e9,100000)}${field("lossPct","最大亏损（%，填正数）",0.01,99.99,5)}
      ${field("maxDays","每轮最长期限（自然日）",1,1095,30,1)}</div></fieldset>
      <fieldset><legend>持仓与交易成本</legend><div class="ap-grid">
      ${field("singlePct","单只股票仓位上限（%）",0.01,100,25)}${field("grossPct","总股票仓位上限（%）",0.01,100,90)}
      ${field("turnoverPct","单日换手上限（%）",0.01,200,50)}${field("feeBps","单边手续费（基点）",0,1000,5)}${field("slippageBps","单边滑点（基点）",0,1000,5)}</div></fieldset>
      <p class="ap-help">100 基点 = 1%。亏损线以本轮开始净值为基准，不是盘中止损。本版港股日历覆盖到 2027-12-31；跨出覆盖期的估值、开盘及平仓须等日历更新。</p>
      <div class="ap-actions"><button class="ap-primary" ${supported(s).length?"":"disabled"}>保存模拟账户</button>${button("cancel","取消设置")}</div></form></section>`;
  }
  const validVersion=v=>Number.isSafeInteger(v)&&v>=0&&v<Number.MAX_SAFE_INTEGER;
  function authorization(s,a) {
    const x=a.auth||{}, p=s.provider, quota=budget(a,s);
    const active=["RUNNING","PAUSED"].includes(a.state);
    const provider=s.dataMode==="live" && p?.configured===true && providerName(p)!=="未配置"?
      {host:p.host,model:p.model,protocol:p.protocol}:null;
    const existing=x.allowPaid===true, legacy=quota.enabled&&!quota.unlimited;
    const canPay=!!provider && (!existing || quota.enabled) &&
      (!active || (a.goal?.frozenAuth?.allowPaid===true && sameProvider(a.goal.frozenAuth.provider,provider)));
    const canUpgrade=canPay && validVersion(x.version);
    return {id:a.id,expectedVersion:x.version,expectedGoalId:active?a.goal.id:null,provider,existing,legacy,canPay,canUpgrade};
  }
  function authView(s,a,draft) {
    const x=a.auth || {}, live=s.dataMode==="live", p=s.provider;
    const {existing,legacy,canPay,canUpgrade}=draft;
    const consent=legacy?"允许定时调用下方指定模型（可能计费）":
      existing&&!canPay?"已有付费授权与当前配置不符，取消勾选可撤回":"允许调用指定模型，不设次数上限（可能计费）";
    return `<section class="ap-panel"><h2>账户授权</h2><p class="ap-help">变更只影响后续运行，已派发请求可能已计费。撤权不抹掉持仓或历史；缺价时等待可信行情。</p>
      <form data-form="authorize"><fieldset><legend>定时权限（可分别撤回）</legend>
        <label class="check"><input type="checkbox" name="scheduled" ${x.scheduled?"checked":""}>允许本机服务定时检查账户</label>
        <label class="check"><input type="checkbox" name="allowMarket" ${x.allowMarket?"checked":""}>允许定时读取${live?"真实行情":"本机演示行情"}</label>
        <label class="check"><input type="checkbox" name="allowPaid" ${existing?"checked":""} ${existing||canUpgrade?"":"disabled"}>${live?consent:"演示模式不调用付费模型"}</label>
        ${legacy?`<label class="check"><input type="checkbox" name="upgradeUnlimited" ${canUpgrade?"":"disabled"}>同意升级为不设次数上限（可能计费）</label>
          <p class="ap-help">原授权每日 ${fmt(x.dailyLimit)} 次、账户累计 ${fmt(x.totalLimit)} 次。不勾选升级则保留原限额；取消付费授权可撤回。</p>`:""}
        ${live&&!canUpgrade?'<p class="ap-warning">当前授权信息或模型身份无法核对，不能开通不限次调用。请核对配置并刷新。</p>':""}
      </fieldset>
      <div class="ap-cut">${facts([["当前网关",p?.host || "未配置"],["模型身份",p?.model || "未配置"],["协议",p?.protocol || "未配置"]])}
      <p class="ap-help">${live?"只发送本轮公开行情、候选和模拟账户约束，不提供其他账户或凭据。":"演示使用本地规则，不访问真实模型、不会产生模型费用。"}</p></div>
      ${live?`<p class="ap-help">${esc(dispatchRules)} 不限次授权不设本地每日、累计次数或金额上限；新目标不会重置历史用量。</p>`:""}
      <div class="ap-actions"><button class="ap-primary">保存授权</button>${button("cancel","取消更改")}</div></form></section>`;
  }
  function focusView(s,a,v,readOnly) {
    const cfg=a.goal?.config, cur=a.policy.currency, remaining=v.remaining;
    const next=story(a,s,v.rounds[0]), quota=budget(a,s);
    const hasMark=v.nav!==null, done=v.progress!==null && v.progress>=100;
    const gap=remaining<0?"已超出目标":done?"已达到目标":"距目标还差";
    const signed=n=>(n>0?"+":"")+money(n,cur);
    const auth=a.auth || {}, times=n=>n===null?"待核验":fmt(n)+" 次";
    const progress=v.progress===null?"待核验":pct(v.progress);
    const title=readOnly?"只读查看本机记录":next.title;
    const detail=readOnly?"当前环境未开放账户操作，不会调用模型或推进交易。":next.why;
    const latest=v.rounds[0];
    const prior=latest?`${latest.day} · ${why(latest.reason || latest.status)}`:"本轮暂无检查记录";
    return `<section class="ap-panel ap-command" aria-label="目标与运行条件">
      <div class="desk-focus">
        <div class="desk-goal" data-return="${v.profit>0?"up":v.profit<0?"down":"unknown"}">
          <div class="ap-bar"><h2>${cfg?"本轮目标":"自主选股账户"}</h2><span class="ap-tag">${esc(states[a.state])}</span></div>
          ${cfg?`<div class="desk-target"><strong>${esc(pct(cfg.targetPct))}</strong>
            <span>目标净收益 · ${esc(money(v.target,cur))}</span></div>
            <div class="ap-bar"><span>收益进度 ${esc(progress)}</span><span>${gap} ${remaining===null?"待核验":esc(money(Math.abs(remaining),cur))}</span></div>
            <progress aria-hidden="true" max="100" value="${Math.min(100,Math.max(0,v.progress ?? 0))}"></progress>
            ${facts([[v.settled?"结算净值":"当前净值",hasMark?money(v.nav,cur):"待核验"],["累计净收益",hasMark?signed(v.profit):"待核验"],["本轮本金",money(v.capital,cur)]])}
            <p class="ap-help">${esc(v.day?`${v.day} ${v.settled?"结算":"收盘估值"}`:"暂无已核实净值")} · 亏损线 −${esc(pct(cfg.lossPct))} · <span>截止 ${esc(cfg.endDate || "待核验")}</span></p>`:
            `<div class="desk-target"><strong>${esc(money(a.cash,cur))}</strong></div>
              <p class="ap-help">账户现金 · 尚未启动目标，不计为本轮净值。</p>`}
        </div>
        <div class="desk-next">
          <h2>下一步</h2><strong>${esc(title)}</strong><p>${esc(detail)}</p>
          <p class="ap-help">最近检查　${esc(prior)}</p>
          ${a.goal?'<nav class="desk-jumps" aria-label="本轮详情"><a href="#ledger">资金账本</a><a href="#trades">持仓与成交</a><a href="#journal">决策记录</a></nav>':""}
        </div>
      </div>
      <div class="desk-conditions">
        ${facts([["定时授权",auth.scheduled?"已授权":"未授权"],["服务调度",quota.scheduled===null?"待核验":quota.scheduled?"已开启":"已关闭"],
          ["行情读取",auth.allowMarket?"已授权":"未授权"],["模型权限",s.dataMode==="demo"?"演示规则":!auth.allowPaid?"未授权":quota.enabled?"已核对":"待核对"],
          ...(quota.enabled&&!quota.unlimited?[["今日剩余",times(quota.today)],["累计剩余",times(quota.total)]]:[])])}
        ${quota.enabled&&!quota.unlimited?"":`<p>${esc(quota.usage)}</p>`}
      </div>
    </section>`;
  }
  function policyView(s) {
    const {scheduled}=budget(null,s);
    if (s.fusionPolicy?.readOnly) return '<p class="ap-warning" id="fusion-policy">独立演示只读 · 不创建账户，不调用模型，不定时运行。</p>';
    if (scheduled===false) return '<p class="ap-warning" id="fusion-policy">后台定时推进已关闭。启动托管也不会自动选股、调仓或平仓。账户授权不会开启服务调度。</p>';
    if (scheduled===true) return `<p class="ap-help" id="fusion-policy">${s.fusionPolicy.scheduledDesks.length===1?"仅":""}模拟托管已开启定时检查。请保持本机服务运行；交易日北京时间 18:30 后核对日线、账户授权和风控条件。休市不派发模型，未通过风控不新增仓位。</p>`;
    return '<p class="ap-help" id="fusion-policy">服务未报告调度范围。账户授权不代表后台已运行。</p>';
  }
  function command(s,a,view,v=snapshot(a)) {
    const readOnly=!!s.fusionPolicy?.readOnly;
    const options=(s.accounts || []).filter(t=>t.state!=="INVALID").map(t=>`<option value="${esc(t.id)}" ${t.id===a?.id?"selected":""}>${esc(marketName(t.policy?.mode))} · ${esc(states[t.state] || t.state)} · ${esc(t.id.slice(-8))}</option>`).join("");
    const summary=s.dataMode==="live"?"真实行情模式 · 模拟成交":"演示模式 · 本机规则 / 非 AI";
    let html=`<div class="desk-line"><span class="ap-help">${esc(summary)}</span><div class="desk-picker">
      ${options?`<label>模拟账户<select data-account>${a?"":'<option value="" selected disabled>请选择账户</option>'}${options}</select></label>`:""}${button("refresh","刷新本地记录")}</div></div>`;
    if (s.accounts?.some(t=>t.state==="INVALID")) html+='<p class="ap-warning">部分账户关联异常，无法核对其授权，已停用这些账户的操作。</p>';
    if (!a && !options && s.accounts?.length) return html + policyView(s);
    if (!a && options) return html + policyView(s) +
      '<section class="ap-panel ap-command"><h2>请重新选择模拟账户</h2><p class="ap-help">未能核对之前的选择。请从上方列表确认账户，核对后再管理目标。</p></section>';
    if (!a) return html+policyView(s)+`<section class="ap-panel ap-command"><h2>还没有自主模拟账户</h2>
      <p class="ap-help">${readOnly?"此处仅展示本机已有记录。":"设定独立本金和风控条件，再授权并设置本轮目标。保存账户不会运行策略。"}</p>
      ${readOnly?"":`<div class="ap-actions">${supported(s).length?button("new","首次设置账户","primary"):"暂无已开放市场，暂不能创建账户。"}</div>`}
      ${catalogView(s)}</section>`;
    html+=focusView(s,a,v,readOnly)+policyView(s);
    const active=hasGoal(a), issues=limits(s,a);
    html+=`<section class="ap-panel" id="controls"><div class="ap-bar"><h2>${readOnly?"账户约束":"托管控制"}</h2>
      ${readOnly?"":`<div class="desk-buttons">${button("auth","管理授权")}${button("new","新建模拟账户")}</div>`}</div>`;
    if (!readOnly) {
      if (!active) html+=`<form data-form="start" class="ap-formline"><label>本轮目标净收益率（%）<input name="targetPct" type="number" min="0.01" max="1000" step="any" placeholder="例如 8" required></label>
        <button class="ap-primary" ${issues.length?"disabled":""}>开始托管</button></form><p class="ap-help">目标用于触发退出，不保证收益。仅在本机服务在线且调度开启时自动检查。</p>`;
      else if (a.state==="EXIT_PENDING") html+='<p class="ap-help">已锁定退出，等待持仓和对照组合分别完成结算。</p>';
      else html+=`<div class="ap-actions">${a.state==="RUNNING"?button("pause","暂停新增风险"):`<button type="button" class="ap-primary" data-action="resume" ${issues.length?"disabled":""}>恢复托管</button>`}
        ${button("end-review","结束并平仓","danger")}
        <span class="ap-help">暂停只限制新增风险，结束则锁定退出并等待平仓。</span></div>`;
      if (issues.length && a.state!=="EXIT_PENDING") html+=`<p class="ap-warning">${active?"后续新增风险受限":"开始前还需处理"}：${esc(issues.join("；"))}。</p>`;
    }
    html+=`<div class="desk-terms"><details ${active?"":"open"}><summary>账户约束与模型用量</summary>${terms(a,s)}</details>${catalogView(s)}</div></section>`;
    if (!readOnly && view==="end") html+=`<section class="ap-panel"><h2>确认结束本轮托管？</h2><p>将停止新提案，撤销普通待成交委托。现有持仓需等后续可信开盘才能模拟平仓。无法撤回，也不会删除历史。</p>
      <div class="ap-actions">${button("end","确认结束并平仓","danger")}${button("cancel","暂不结束")}</div></section>`;
    return html;
  }
  function ledger(a,v=snapshot(a)) {
    const g=a.goal;
    if (!g) return `<section class="ap-panel"><h2>本轮记录</h2><p class="ap-empty">尚未启动目标。保存账户和授权不会产生交易。</p></section>`;
    const b=g.book || {}, cfg=g.config || {}, cur=a.policy.currency, bm=b.benchmark || {}, baseline=g.baselineSymbols || [];
    const num=v.returnPct;
    const finalComparable=v.settled && bm.settlement, common=!v.settled && v.day && bm.complete===true && v.day===bm.valuationDay;
    const ref=finalComparable?bm.settlement.netReturnPct:common?bm.netReturnPct:null;
    const diff=baseline.length>0 && Number.isFinite(num) && Number.isFinite(ref)?num-ref:null;
    const distance=(threshold, upper) => {
      if (!Number.isFinite(num) || !Number.isFinite(threshold)) return "等待估值";
      const d=upper?threshold-num:num+threshold;
      return d>0?`${fmt(d)} 个百分点`:"已触及";
    };
    let html=`<section class="ap-panel" id="ledger"><div class="ap-bar"><h2>本轮资金账本</h2><span class="ap-tag">${esc(states[a.state] || a.state)}</span></div>
      <div class="ap-balance"><div><span>策略净收益 · 已计模拟成本</span><strong>${esc(pct(num))}</strong></div><div><span>对照候选组合 · 等权买入持有</span><strong>${esc(diff===null?"暂不可比":pct(ref))}</strong></div></div>
      ${facts([["目标 / 亏损线",`${pct(cfg.targetPct)} / −${pct(cfg.lossPct)}`],["距目标",distance(cfg.targetPct,true)],["距亏损线",distance(cfg.lossPct,false)],
        ["相对基准",diff===null?"暂不可比":Math.abs(diff)<1e-8?"与基准持平":`${diff>0?"领先":"落后"} ${fmt(Math.abs(diff))} 个百分点`],
        ["本轮起始本金",money(v.capital,cur)],[v.settled?"结算净值":"当前净值",v.nav===null?"待核验":money(v.nav,cur)],["可用 / 预留现金",`${money(b.availableCash,cur)} / ${money(b.reservedCash,cur)}`],
        [v.settled?"结算日":"估值所属日",v.day || "待核验"],["本轮启动时间",stamp(g.createdAt)],["截止日（市场当地）",cfg.endDate || "未记录"]])}
      <p class="ap-help">基准不是市场指数。按首次合格候选名单冻结，使用相同本金、成本及可成交时间。${esc(baseline.length?`冻结名单：${baseline.join("、")}。`:"尚未冻结名单。")}</p></section>`;
    if (b.trigger) html+=`<section class="ap-panel"><h2>退出与结算</h2>
      ${facts([["触发原因",(b.trigger.reasons || []).map(why).join("、") || "未记录"],["触发时间",stamp(b.trigger.at)],["触发时收益",b.trigger.netReturnPct==null?"当时缺少可信估值":pct(b.trigger.netReturnPct)],
        ["最终净收益",v.settled?pct(num):"尚未结算，等待平仓"],["结算时间",v.settled?stamp(b.settlement.at):"尚未结算"],
        ["与触发时的差额",v.settled && Number.isFinite(b.settlement?.differencePct)?`${fmt(b.settlement.differencePct)} 个百分点`:"暂不可比"],["差额原因",v.settled?why(b.settlement.reason):"后续开盘尚未全部确认"]])}</section>`;
    return html;
  }
  function activity(a,v) {
    const b=a.goal?.book; if (!b) return "";
    const cur=a.policy.currency, holdings=Object.entries(b.positions || {}).filter(([,p])=>p.qty>0), orders=ordersFor(b).reverse(), fills=[...(b.fills || [])].reverse();
    return `<section class="ap-panel" id="trades" tabindex="-1"><h2>本轮持仓与模拟成交</h2><h3>策略持仓</h3>${table(["标的","数量","估值收盘","市值","占净值"],
      holdings.map(([s,p])=>[s,fmt(p.qty,8),money(p.close,cur),money(p.marketValue,cur),v.nav===null?"—":pct(p.weightPct)]),"当前没有策略持仓。")}
      <h3>模拟委托</h3>${table(["标的","用途 / 方向","实际决定时间","数量 / 已成交","状态与原因"],orders.map(o=>[o.symbol,`${why(o.kind)} / ${why(o.side)}`,stamp(o.decisionAt),
        `${fmt(o.qty,8)} / ${fmt(o.filledQty ?? 0,8)}`,o.result]),"尚无模拟委托。")}
      <h3>已成交记录</h3>${table(["成交日（当地开盘）","标的 / 方向","成交数量","成交价","手续费 / 滑点","记录时间"],fills.map(f=>[f.date,`${f.symbol} / ${why(f.side)}`,fmt(f.qty,8),money(f.price,cur),
        `${money(f.fee,cur)} / ${money(f.slippage,cur)}`,stamp(f.recordedAt)]),"尚无模拟成交。")}</section>`;
  }
  function journal(a,index) {
    if (!a.goal) return "";
    const rounds=byDay(a);
    const latest=rounds.find(v=>v.goalId===a.goal.id), r=Number.isInteger(index) && index>=0?rounds[index]:latest;
    let html=`<section class="ap-panel" id="journal" tabindex="-1"><div class="ap-bar"><h2>每日操盘记录</h2>${rounds.length?`<label>查看记录<select data-round><option value="-1" ${r?"":"selected"}>本轮最近记录</option>${rounds.map((v,i)=>`<option value="${i}" ${v===r?"selected":""}>${v.goalId===a.goal.id?"本轮":"历史目标"} · ${esc(v.day)} · ${esc(why(v.status))}</option>`).join("")}</select></label>`:""}</div>`;
    if (!r) return html+`<p class="ap-empty">本轮还没有每日记录。查看此页只读本机账本，不会运行策略。</p></section>`;
    const current=r.goalId===a.goal.id;
    const orders=current?ordersFor(a.goal.book || {}).filter(o=>o.decisionDay===r.day):[];
    const [title,reason]=conclusion(r,{orders});
    html+=`<div class="ap-cut"><strong>${current?"本轮":"历史目标"} · ${esc(title)}</strong><p>${esc(reason)}</p></div>`;
    const q=r.report, prop=r.proposal, receipt=r.receipt, demo=prop?.generationStatus==="demo-local-rule", sel=r.selected || q?.selected || [];
    html+=facts([["记录所属日",r.day],["行情截止日",r.asOf || q?.asOf || "无已确认行情"],["轮次记录时间",stamp(r.at)],["实际决定时间",r.decisionAt?stamp(r.decisionAt):"无已记录决定"],["结果",[r.status,r.reason].filter(Boolean).map(why).join(" · ")]]);
    if (q) {
      html+=`<h3>研究覆盖</h3><p>${esc(`目录 ${fmt(q.catalogCount)} 只，已检查 ${fmt(q.checkedCount)} 只，合格 ${fmt(q.eligibleCount)} 只。检查后排除 ${fmt(q.rejectedCount)} 只；另有 ${fmt(q.uncheckedCount)} 只未检查。`)}</p>
        <p class="ap-help">${esc(`本轮目录：${q.catalogVersion || "未记录"}；生效日：${q.effectiveDate || "未记录"}。`)}排名取近 20 交易日收益，同值按代码排序；优先保留已有持仓和在途委托，比较上限为 8 只。</p>
        <p><strong>本轮备选：</strong>${esc(sel.length?sel.join("、"):"无")}<span class="ap-help">（入围不等于已派发模型或买入）</span></p>
        ${q.requiredUnavailable?.length?`<p class="ap-warning">优先标的行情不可用：${esc(q.requiredUnavailable.join("、"))}</p>`:""}
        <details><summary>查看排名、排除与未检查原因</summary>
        ${table(["比较标的","入围原因"],(q.selection || []).map(p=>[p.symbol,why(p.reason)]),"未记录入围原因。")}
        ${table(["收益排名","标的","20 日收益率"],(q.ranking || []).map(p=>[p.rank,p.symbol,pct(p.return20dPct)]),"没有已记录的合格排名。")}
        ${table(["排除标的","已检查后的原因"],(q.rejected || []).map(p=>[p.symbol,why(p.reason)]),"未记录被排除项。")}
        ${table(["未检查标的","未检查原因"],(q.unchecked || []).map(p=>[p.symbol,why(p.reason)]),"未记录未检查项。")}
        ${q.outsideCatalog?.length?table(["目录外保留标的","核验结果"],q.outsideCatalog.map(p=>[p.symbol,p.reason?why(p.reason):p.status==="checked"?"已检查":"未确认"]),""):""}</details>`;
    } else html+="<p class=\"ap-help\">本轮没有扫描报告，不记为零只合格。</p>";
    if (prop) {
      html+=`<h3>${demo?"本地演示规则判断（非 AI）":"模型判断与反向论据"}</h3>${facts([["组合判断",prop.summary],["反向论据",prop.counterargument]])}
        ${table(["比较标的","建议目标仓位","取舍理由"],(prop.targets || []).map(t=>[t.symbol,pct(t.weightPct),t.reason]),"提案没有要求调整任何标的，不等于清仓。")}<p class="ap-help">未提及的持仓不是卖出指令。提案不是成交，实际委托与成交以账本为准。</p>`;
    } else html+=`<p class="ap-help">没有可采纳的提案。${esc(why(r.reason || r.status))}；这不是 AI 选择持有现金。</p>`;
    if (receipt) html+=facts([["请求模型",receipt.model || "未记录"],["服务方回报模型",receipt.reportedModel || "服务方未报告"],["模型费用（独立于证券收益）",Number.isFinite(receipt.cost?.amount)?`${receipt.cost.amount} ${receipt.cost.currency || "币种未知"}`:"服务方未报告"]]);
    const b=a.goal.book;
    if (r.goalId===a.goal.id && b) {
      const fills=(b.fills || []).filter(f=>f.date===r.day);
      html+=`<h3>当日委托与成交</h3>
        ${table(["当日登记委托","方向","当前处理结果"],orders.map(o=>[o.symbol,why(o.side),o.result]),"账本没有记录当天登记的策略或退出委托。")}
        ${table(["当日已确认开盘成交","方向 / 数量","模拟成交价"],fills.map(f=>[f.symbol,`${why(f.side)} / ${fmt(f.qty,8)}`,money(f.price,a.policy.currency)]),"尚无已确认归属于该交易日开盘的成交。")}`;
    }
    return html+"</section>";
  }
  function createDesk({root,notice,api,shell}) {
    let status=null, account=null, view="", selectedRound=-1, busy=false, writing=false, revision=0, draft=null;
    const tell=(message,problem=false)=>{
      notice.setAttribute("role",problem?"alert":"status"); notice.setAttribute("aria-live",problem?"assertive":"polite");
      notice.className=problem?"problem":""; notice.textContent=message || "";
    };
    function showRound(index,focus) {
      const panel=root.querySelector("#journal");
      if (!panel || !account?.goal) return;
      selectedRound=index;
      // Reading history must not replace an open form or its authorization snapshot.
      panel.outerHTML=journal(account,index);
      root.querySelector(focus)?.focus();
    }
    function searchEntries() {
      if (!account?.goal || busy) return [];
      const selected=account, b=selected.goal.book || {};
      const jump=fn=>()=>{shell.close();if (!busy && selected===account) fn();};
      const positions=new Set([...Object.keys(b.positions || {}),...(b.orders || []).map(o=>o.symbol),...(b.fills || []).map(f=>f.symbol)]);
      const entries=[...positions].filter(Boolean).map(code=>({title:String(code),meta:"本轮持仓与交易",icon:"layers",
        run:jump(()=>root.querySelector("#trades")?.focus())}));
      byDay(selected).forEach((r,i)=>{
        const symbols=r.selected || r.report?.selected || [];
        if (!r.day) return;
        entries.push({title:[r.day,...symbols].join(" · "),icon:"history",
          meta:r.goalId===selected.goal.id?"本轮决策":"历史目标决策",run:jump(()=>showRound(i,"#journal"))});
      });
      return entries;
    }
    function draw(focus) {
      root.setAttribute("aria-busy",String(busy));
      if (!status || !status.enabled) {
        root.innerHTML=`<section class="ap-panel"><h2>${status?"自主模拟账户未启用":"无法读取账户"}</h2><p class="ap-help">不会启动策略或调用模型。</p>${button("refresh","重新读取")}</section>`;return;
      }
      const v=snapshot(account);
      draft=view==="auth" && account && !status.fusionPolicy?.readOnly?authorization(status,account):null;
      root.innerHTML=command(status,account,view,v)
        +(view==="create"?createView(status):draft?authView(status,account,draft):"")
        +(account?ledger(account,v)+activity(account,v)+journal(account,selectedRound):"");
      if (draft) draft.form=root.querySelector('[data-form="authorize"]');
      if (focus) root.querySelector(focus)?.focus();
    }
    function accept(t,id) {
      const expected=status.accounts?.find(x=>x.id===id);
      if (!t?.id || (id && t.id!==id) || !t.policy?.mode || !Object.hasOwn(states,t.state) ||
          (t.dataMode && t.dataMode!==status.dataMode) || (hasGoal(t) && (!t.goal?.id || !t.goal.config || !t.goal.book)) ||
          (expected && (t.policy.mode!==expected.policy?.mode || t.policy.currency!==expected.policy?.currency)))
        throw Error("账户身份或状态与请求不符，请重新读取。");
      account=t; status.accounts=[t,...(status.accounts || []).filter(x=>x.id!==t.id)]; selectedRound=-1;
    }
    async function load(id=null, all=true, handoff=null) {
      if (writing) return;
      const current=++revision;
      shell?.close();
      shell?.setIndex(()=>[]);
      account=null; view=""; draft=null;
      busy=true; root.setAttribute("aria-busy","true"); tell("正在读取本地记录…");
      root.innerHTML='<p class="ap-empty">正在核对账户与本轮记录…</p>';
      try {
        const fresh=all?await api(base):status;
        if (current!==revision) return;
        status=fresh;
        const rank={RUNNING:0,EXIT_PENDING:1,PAUSED:2,SETTLED:3,IDLE:4};
        const accounts=(status?.accounts || []).filter(t=>t.state!=="INVALID");
        const picked=handoff ? await handoff(accounts) : id!==null ? accounts.find(t=>t.id===id)
          : accounts.sort((a,b)=>(rank[a.state]??9)-(rank[b.state]??9))[0];
        if (current!==revision) return;
        if (status?.enabled && picked) {
          const data=await api(route(picked.id));
          if (current!==revision) return;
          accept(data.account,picked.id);
        }
        tell("");
      } catch(e) {if(current===revision){status=null;account=null;tell(e.message,true);}}
      finally {if(current===revision){busy=false;draw();shell?.setIndex(searchEntries);}}
    }
    async function write(action,body) {
      if (busy || !status?.enabled || status.fusionPolicy?.readOnly) return;
      const id=action==="create"?null:account?.id;
      if (action!=="create" && !id) return;
      writing=busy=true;
      const controls=Array.from(root.querySelectorAll("button:not(:disabled),input:not(:disabled),select:not(:disabled)"));
      controls.forEach(c=>{c.disabled=true;}); root.setAttribute("aria-busy","true"); tell("正在保存…");
      try {
        const out=await api(id?`${route(id)}/${action}`:`${base}/accounts`,{method:"POST",data:body});
        accept(out.account,id); view=action==="create"?"auth":"";
        tell(({create:"账户已创建。权限默认关闭，请核对后保存授权。",authorize:"已保存账户授权。",start:"本轮托管已开始。",pause:"已暂停新增风险。",resume:"已恢复托管。",end:"结束指令已记录，请核对退出与结算。"})[action]);
        draw(action==="create"?'[name="scheduled"]':'[data-account]');
      } catch(e) {
        if (action==="authorize" && e.status===409) {
          // The snapshot is stale. Do not offer a resubmit or a legacy numeric fallback.
          status=null;view="";draft=null;shell?.setIndex(()=>[]);
          tell("授权变更已被拒绝，未自动重试。请重新读取本地记录，核对账户、目标和模型。",true);
          root.innerHTML=`<section class="ap-panel"><h2>授权表单已失效</h2>${button("refresh","重新读取")}</section>`;
        } else tell(`${e.message} 未自动重试；请先刷新本地记录核对。`,true);
      }
      finally {writing=busy=false;root.setAttribute("aria-busy","false");controls.forEach(c=>{c.disabled=false;});}
    }
    root.addEventListener("change",e=>{
      if (busy) return;
      const t=e.target;
      if (t.matches("[data-account]") && status.accounts.some(x=>x.id===t.value)) void load(t.value,false);
      else if (t.matches("[data-round]")) showRound(Number(t.value),"[data-round]");
      else if (t.name==="allowPaid") {
        const upgrade=draft?.form.elements.upgradeUnlimited;
        if (upgrade) {
          if (!t.checked) upgrade.checked=false;
          upgrade.disabled=!t.checked || !draft.canUpgrade;
        }
      }
    });
    root.addEventListener("click",e=>{
      const el=e.target.closest("[data-action]"); if (!el || el.disabled || busy) return;
      const act=el.dataset.action;
      if (act==="refresh") {void load(account?.id ?? "");return;}
      if (act==="new") {view="create";draw('[name="mode"]');}
      if (act==="auth" && account) {view="auth";draw('[name="scheduled"]');}
      if (act==="cancel") {view="";draw('[data-account], [data-action="new"]');}
      if (act==="end-review" && ["RUNNING","PAUSED"].includes(account?.state)) {view="end";draw('[data-action="cancel"]');}
      if ((act==="end" && view==="end") || (act==="pause" && account?.state==="RUNNING") ||
          (act==="resume" && account?.state==="PAUSED" && !limits(status,account).length)) void write(act,{});
    });
    root.addEventListener("submit",e=>{
      const form=e.target.closest("form[data-form]"); if (!form) return;
      e.preventDefault(); if (busy || !form.reportValidity()) return;
      const f=new FormData(form), action=form.dataset.form;
      if (action==="create" && view==="create") {
        const body={mode:f.get("mode")};
        if (!supported(status).some(m=>m.mode===body.mode)) return;
        for (const k of ["capital","lossPct","maxDays","singlePct","grossPct","turnoverPct","feeBps","slippageBps"]) body[k]=Number(f.get(k));
        if (body.singlePct>body.grossPct) {tell("单只股票仓位不能高于总股票仓位。",true);return;}
        void write(action,body);
      } else if (action==="authorize" && view==="auth" && account) {
        const current=authorization(status,account);
        if (form!==draft?.form || draft.id!==current.id || draft.expectedVersion!==current.expectedVersion ||
            draft.expectedGoalId!==current.expectedGoalId || !validVersion(draft.expectedVersion)) {
          tell("授权表单已失效，请刷新账户并重新核对。",true);return;
        }
        const {provider,expectedVersion,expectedGoalId}=draft;
        const flags={scheduled:f.has("scheduled"),allowMarket:f.has("allowMarket"),expectedVersion,expectedGoalId};
        if (!f.has("allowPaid")) {
          void write(action,{...flags,allowPaid:false,dailyLimit:0,totalLimit:0,provider:null});return;
        }
        const keep=draft.legacy&&!f.has("upgradeUnlimited");
        if (!draft.canUpgrade || !current.canUpgrade || !sameProvider(provider,current.provider)) {
          tell("当前授权或模型无法核对，请刷新后重试。",true);return;
        }
        const grant=keep?{quotaMode:"preserve"}:{quotaMode:"unlimited",dailyLimit:null,totalLimit:null};
        void write(action,{...flags,allowPaid:true,provider,...grant});
      } else if (action==="start" && account && !hasGoal(account) && !limits(status,account).length)
        void write(action,{targetPct:Number(f.get("targetPct"))});
    });
    return {load};
  }
  function localApi(fetcher) {
    let token=null;
    const get=async(path,opts)=>{
      const res=await fetcher(path,{cache:"no-store",credentials:"same-origin",signal:AbortSignal.timeout(30000),...opts});
      const body=await res.json();
      if (!res.ok || body.ok===false)
        throw Object.assign(Error(body.error?.message || "本机请求失败，请重新读取。"),{status:res.status});
      return body.data;
    };
    return async (path,{method="GET",data}={})=>{
      if (method==="GET") return get(path,{method});
      if (!token) token=(await get("/api/decision/session",{method:"GET"})).csrfToken;
      if (!token) throw Error("本机会话不可用，请重新打开本机工作台。");
      try {return await get(path,{method,headers:{"Content-Type":"application/json","X-CSRF-Token":token,
        "Idempotency-Key":"autopilot-"+crypto.randomUUID()},body:JSON.stringify(data)});}
      catch(e) {token=null;throw e;}
    };
  }
  if (typeof module==="object" && module.exports) module.exports={createDesk,localApi,ledger,journal,command,limits};
  else {
    const shell=window.DecisionShell;
    void shell?.read("/api/health").then(health=>{
      shell.setHealth(health);
      for(const link of document.querySelectorAll("#desk [data-feature]"))
        link.hidden=!health.features?.includes(link.dataset.feature);
    }).catch(()=>{ /* The ledger is independent of the capability list. */ });
    void createDesk({root:document.getElementById("autopilot"),notice:document.getElementById("notice"),api:localApi(fetch),shell})
      .load(null,true,shell?.takeHandoff?.());
  }
})();
