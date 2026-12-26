"use strict";
// Browsing reads the local ledger. Only explicitly named form and button actions write.
window.createMandateDesk = function createMandateDesk({root, api, esc, select}) {
  const base = "/api/v5/mandates";
  const markets = {cn:["沪深 A 股","CNY","600000, 600519"],hk:["港股","HKD","00700, 09988"],jp:["日股","JPY","7203.T, 6758.T"],kr:["韩股","KRW","005930.KS, 000660.KS"]};
  const states = {DRAFT:"草稿",RUNNING:"运行中",PAUSED:"已暂停",EXIT_PENDING:"退出待平",SETTLED:"已结算"};
  const reasons = {TARGET:"达到收益目标",LOSS:"触及本金亏损线",EXPIRY:"任务到期",MANUAL:"人工结束",USER_END:"人工结束"};
  const orderStates = {PENDING:"待成交",FILLED:"已成交",REJECTED:"已拒绝",CANCELLED:"已撤销"};
  const stages = {STRATEGY:"组合调整",EXIT:"退出平仓",BENCHMARK:"等权基准"};
  const labels = {
    ...states, ...reasons, SYNCING:"同步行情中", SENT:"模型请求已发出", UNKNOWN:"模型结果未知", INTERRUPTED:"轮次已中断", SKIPPED:"已跳过",
    REJECTED:"提案未采纳", FAILED:"轮次失败", NO_PROPOSAL:"未发起模型提案", APPLIED:"已采纳组合提案",
    INTERRUPTED_NO_RESEND:"运行中断，未重发", WINDOW_ENDED:"已离开本轮窗口", NO_MODEL_AUTHORIZATION:"未授权模型",
    INCOMPLETE_OR_STALE_MARKET:"缺少足够、新鲜且同日的行情", NO_NEW_MARKET_DAY:"没有新的可用交易日",
    PROVIDER_AUTH_CHANGED:"网关或模型与授权不一致", CALL_BUDGET_EXHAUSTED:"请求次数用尽",
    PROVIDER_RATE_LIMITED:"模型网关仍在限流期，未占用新额度", MODEL_BUSY_NO_CALL:"本机模型正在处理其他任务，未占用新额度",
    MARKET_HISTORY_REVISED:"供应商修订了用于本任务的历史，本轮未沿用", NONOVERLAPPING_OR_OLDER_HISTORY:"行情版本滞后或无法衔接原记录",
    STALE_AUTHORIZATION_OR_DATE:"授权或日期已变更，迟到结果不再生效", AI_RESULT_UNKNOWN:"结果未知，不自动重发",
    AI_TIMEOUT:"模型超时，不自动重发", AI_PROPOSAL_REJECTED:"提案未通过规则校验", AI_MODEL_MISMATCH:"返回的模型身份不符",
    AI_RATE_LIMITED:"模型服务限流", AI_AUTH_FAILED:"网关拒绝凭据或模型权限", TRIGGER_UNPRICED:"触发时未能确认净值",
    REALIZED_AFTER_EXECUTION_COSTS_AND_OPEN_GAPS:"后续可信开盘变现，计入隔夜价差、滑点及手续费",
    OPEN_GAP_AND_EXECUTION_COSTS:"后续开盘价差与执行成本", OPEN_GAP_ONLY:"后续开盘价差", EXECUTION_COSTS_ONLY:"执行费用与滑点", NO_DIFFERENCE:"与触发净值相同",
    BELOW_UNIT:"低于可成交数量单位", CASH_BUDGET:"受预留现金限制", OPEN_WEIGHT_LIMIT:"受开盘单票仓位限制",
    OPEN_GROSS_LIMIT:"受总股票仓位限制", INCOMPLETE_OPEN_VALUATION:"无共同开盘估值",
    OPEN_TURNOVER_LIMIT:"受单日换手限制", EXIT_LOCKED:"已锁定退出", RISK_LOCKED:"禁止新增风险",
  };
  const explain = x => labels[x] || x;
  let mode, status, items = [], task, round, view, message, error, draftBase;
  let epoch = 0, active = false, loading = false, writing = false;
  const current = v => active && v === epoch;
  const busy = () => loading || writing;
  const canInterrupt = action => writing && writing.action==="run" && writing.id===task?.id && ["pause","end-review","end","cancel"].includes(action);
  const fmt = n => Number.isFinite(n) ? n.toLocaleString("zh-CN",{maximumFractionDigits:2}) : "—";
  const units = n => Number.isFinite(n) ? n.toLocaleString("zh-CN",{maximumFractionDigits:8}) : "—";
  const pct = n => Number.isFinite(n) ? fmt(n) + "%" : "—";
  const date = n => n != null && Number.isFinite(new Date(n).getTime()) ?
    new Date(n).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false}) + " 北京时间" : "未记录";
  const title = t => (t.config?.symbols || []).join(" / ") || t.id;
  const url = id => `${base}/${encodeURIComponent(id)}`;
  const row = (a,b) => `<div><dt>${esc(a)}</dt><dd>${esc(b ?? "—")}</dd></div>`;
  const facts = entries => `<dl class="mn-facts">${entries.map(([a,b])=>row(a,b)).join("")}</dl>`;
  const raw = (label,data) => `<details class="mn-raw"><summary>${esc(label)}</summary><pre>${esc(JSON.stringify(data,null,2) ?? "未记录")}</pre></details>`;
  const btn = (key,label,kind="secondary") => `<button type="button" class="button ${kind}" data-mn="${key}" ${busy()&&!canInterrupt(key)?"disabled":""}>${esc(label)}</button>`;
  const note = () => `<div class="mn-notice" role="${error?"alert":"status"}" ${message?"":"hidden"}>${esc(message || "")}</div>`;
  const tell = (m,e=false) => {message=m; error=e;};
  const market = () => markets[mode];
  const currency = () => task?.config?.currency || market()?.[1] || "";
  const money = n => Number.isFinite(n) ? `${fmt(n)} ${currency()}` : "—";
  const panel = (heading,html) => `<section class="panel mn-section"><h3>${esc(heading)}</h3>${html}</section>`;
  const table = (head,rows,empty) => rows.length ? `<div class="mn-table"><table><thead><tr>${head.map(x=>`<th scope="col">${esc(x)}</th>`).join("")}</tr></thead><tbody>${rows.map(r=>`<tr>${r.map(x=>`<td>${esc(x ?? "—")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` : `<p class="muted">${esc(empty)}</p>`;
  function formField(name,label,{type="number",min,max,step="any",value,ph}={}) {
    return `<label>${esc(label)}<input name="${name}" type="${type}" ${type==="number"?`step="${step}"`:""} ${min==null?"":`min="${min}"`} ${max==null?"":`max="${max}"`} ${value==null?"":`value="${esc(value)}"`} ${ph?`placeholder="${esc(ph)}"`:""} required></label>`;
  }
  function createView() {
    const f=(k,label,opts={})=>formField(k,label,{...opts,value:draftBase?.[k] ?? opts.value});
    return `<section class="panel mn-section"><h3>创建账户草稿 · ${esc(market()[0])}</h3><p class="muted">多只股票共享这笔本金。只做多、不加杠杆；参数和白名单按任务保存。</p>
      <form data-mn-form="create"><fieldset class="mn-form"><legend>资金与退出条件</legend>
      ${f("symbols","股票白名单（1–8 只，用逗号或空格分隔）",{type:"text",ph:market()[2]})}
      ${f("capital",`起始模拟本金（${market()[1]}）`,{min:1,max:1e9,value:100000})}
      ${f("targetPct","净收益目标（%）",{min:0.01,max:1000,value:10})}${f("lossPct","最大本金亏损（%，填正数）",{min:0.01,max:99.99,value:5})}
      ${f("endDate","结束日期（交易所当地日期，未来三年内）",{type:"date"})}</fieldset>
      <fieldset class="mn-form"><legend>仓位与成本</legend>
      ${f("singlePct","单票仓位上限（%）",{min:0.01,max:100,value:30})}${f("grossPct","总股票仓位上限（%）",{min:0.01,max:100,value:90})}
      ${f("turnoverPct","单日换手上限（%）",{min:0.01,max:200,value:50})}
      ${f("feeBps","单边费率（基点）",{min:0,max:1000,value:5})}${f("slippageBps","滑点（基点）",{min:0,max:1000,value:5})}</fieldset>
      <p class="muted">100 基点 = 1%。草稿不会执行、订阅行情或调用模型。</p>
      <div class="mn-actions"><button type="submit" class="button primary">保存草稿</button>${btn("cancel","取消")}</div></form></section>`;
  }
  function terms(t) {
    const c=t.config;
    return facts([["市场 / 币种",`${market()[0]} / ${currency()}`],["固定股票白名单",c.symbols.join("、")],["本金",money(c.capital)],["净收益目标",pct(c.targetPct)],["最大本金亏损",pct(c.lossPct)],["结束日期",c.endDate],["单票 / 总仓位上限",`${pct(c.singlePct)} / ${pct(c.grossPct)}`],["单日换手上限",pct(c.turnoverPct)],["单边费率 / 滑点",`${fmt(c.feeBps)} / ${fmt(c.slippageBps)} 基点`]]);
  }
  function authView() {
    const p=status.provider || {}, canPay=status.dataMode==="live" && p.configured===true;
    return `<section class="panel mn-section mn-review"><h3>启用前核对</h3>${terms(task)}
      <p>行情来源：${status.dataMode==="live"?"Yahoo 公开日线":"本机演示日线"}。手动轮次在北京时间 18:30 后运行，与定时检查共用当日记录。没有可核验的新收盘日就不请求模型；未确认当日收盘的数据至少滞后一日。普通委托最早于决定落库后的后续可信开盘模拟成交。</p>
      <p>允许发送的内容：任务约束、虚拟现金和仓位比例、模拟收益进度、费用假设及有限的公开行情。不含其他账户、真实持仓、凭据或自选备注。</p>
      <p>触线、到期或结束后撤销待成交策略委托，停止新请求，已有持仓等待后续可信开盘平仓。目标收益和亏损线均不保证成交。</p>
      ${facts([["模型网关",p.host || "未配置"],["模型",p.model || "未配置"],["协议",p.protocol || "未配置"]])}
      <form data-mn-form="start"><fieldset class="mn-choice"><legend>选择本任务的模型权限（默认额度为零）</legend>
        <label><input type="radio" name="policy" value="off" required> 不授权模型，仅估值与风控</label>
        <label><input type="radio" name="policy" value="hard"> 需要金额硬上限：本期不发送模型请求</label>
        <label><input type="radio" name="policy" value="paid" ${canPay?"":"disabled"}> 允许此任务调用真实模型（可能付费）</label>
        ${canPay?"":'<small>仅真实来源模式且配置了模型时可授权。</small>'}
      </fieldset>
      <div data-mn-budget hidden>${formField("totalLimit","任务总请求次数上限",{min:Math.max(1,task.used?.total || 0),max:1000,step:1})}
      <p class="muted">每日最多 1 次，每轮只请求一个组合提案。超时、结果未知或提案被拒仍占额度，不会自动重发。次数上限不是金额上限；网关可能不报告价格、币种或用量。</p></div>
      <label class="mn-check"><input type="checkbox" name="scheduled"> 允许在本机服务运行期间于北京时间 18:30 定时运行；已授权真实模型时，定时运行可消耗上述额度。</label>
      <p class="muted">可随时暂停并撤销后续模型权限；暂停不屏蔽到期与亏损保护。</p>
      <div class="mn-actions"><button type="submit" class="button primary">确认权限并启用</button>${btn("cancel","取消")}</div></form></section>`;
  }
  function ledgerView() {
    const b=task.book || {}, bm=b.benchmark || {};
    const holdings=Object.entries(b.positions || {}).filter(([,p])=>p.qty>0), valuation=b.complete===true;
    return panel("共享资金账本",facts([["净值",valuation?money(b.nav):"等待共同估值日"],["可用现金",money(b.availableCash)],["预留现金",money(b.reservedCash)],["相对本金净收益",valuation?pct(b.netReturnPct):"—"],["相对本金亏损",valuation?pct(b.lossFromCapitalPct):"—"],["相对净值峰值回撤",valuation?pct(b.drawdownPct):"—"],["共同估值日",b.valuationDay || "未取得"],["同起点等权买入持有",bm.complete===true?pct(bm.netReturnPct):"等待基准估值"],["基准净值",bm.complete===true?money(bm.nav):"—"]])
      + table(["持仓","数量","估值收盘","市值","占比"],holdings.map(([s,p])=>[s,units(p.qty),money(p.close),money(p.marketValue),pct(p.weightPct)]),"当前无模拟持仓。"))
      + panel("模拟委托与成交",table(["标的","类型","方向","决定日","委托 / 成交数量","状态 / 原因"],[...(b.orders || [])].reverse().map(o=>[o.symbol,stages[o.kind] || o.kind,o.side==="BUY"?"买入":"卖出",o.decisionDay,`${units(o.qty)} / ${units(o.filledQty)}`,[orderStates[o.status] || o.status,explain(o.reason)].filter(Boolean).join(" · ")]),"尚无模拟委托。")
        + table(["成交日","标的","方向","成交数量","价格","手续费","滑点成本"],[...(b.fills || [])].reverse().map(f=>[f.date,f.symbol,f.side==="BUY"?"买入":"卖出",units(f.qty),money(f.price),money(f.fee),money(f.slippage)]),"尚无模拟成交。") + raw("核对委托、成交及估值原始记录",{orders:b.orders,fills:b.fills,valuations:b.valuations,benchmark:bm}))
      + (b.trigger ? panel("退出记录",facts([["触发原因",(b.trigger.reasons || []).map(explain).join("、")],["触发时刻",date(b.trigger.at)],["触发净值",money(b.trigger.nav)],["触发时收益",pct(b.trigger.netReturnPct)],["最终净变现收益",b.settlement?pct(b.settlement.netReturnPct):"待平仓 / 未结算"],["收益差（百分点）",fmt(b.settlement?.differencePct)],["变现差额",money(b.settlement?.differenceAmount)],["开盘价差损益",money(b.settlement?.openGapPnl)],["平仓手续费 / 滑点",`${money(b.settlement?.exitFees)} / ${money(b.settlement?.exitSlippage)}`],["差异说明",explain(b.settlement?.reason) || "缺价、停牌或隔夜跳空可能影响最终变现结果。"]])):"");
  }
  function roundsView() {
    const list=task.rounds || [], u=task.used || {}, a=task.auth || {};
    const budget= facts([["允许真实模型",a.allowPaid?"是":"否"],["每日已占 / 上限",`${fmt(u.today)} / ${fmt(a.dailyLimit ?? 0)}`],["总计已占 / 上限",`${fmt(u.total)} / ${fmt(a.totalLimit ?? 0)}`],["定时运行",task.state==="SETTLED"?"已结束":a.scheduled?"北京时间 18:30":"未授权"]]);
    const rows=list.map(r=>`<button type="button" class="mn-round" data-mn-round="${esc(r.day)}" aria-pressed="${round?.day===r.day}"><strong>${esc(r.day)}</strong><span>${esc(explain(r.status))}${r.reason?" · "+esc(explain(r.reason)):""}</span><span>行情截止 ${esc(r.asOf || "未知")} ↗</span></button>`).join("");
    let audit="";
    if (round) {
      const usage=round.usage, cost=round.cost;
      const usageText=usage==null?"未知":`输入 ${fmt(usage.inputTokens)} / 输出 ${fmt(usage.outputTokens)} / 共 ${fmt(usage.totalTokens)}`;
      const costText=Number.isFinite(cost?.amount) ? `${cost.amount} ${cost.currency || "币种未知"}` : "未知";
      const proposal=round.proposal;
      audit=`<article class="mn-audit" tabindex="-1"><h4>${esc(round.day)} · 当轮证据</h4>${facts([["状态 / 原因",[round.status,round.reason].filter(Boolean).map(explain).join(" · ")],["轮次时刻",date(round.at)],["有效行情截止",round.asOf || "未知"],["模型回报身份",round.reportedModel || "未报告"],["已报告 tokens",usageText],["已报告费用",costText]])}
      ${proposal?facts([["组合判断",proposal.summary],["反向论据",proposal.counterargument]])+table(["标的","目标仓位","理由"],(proposal.targets || []).map(p=>[p.symbol,pct(p.weightPct),p.reason]),"未提出仓位调整。"):""}
      ${raw("冻结输入、行情来源与接收时间",round.snapshot)}${raw("模型提案与反向论据",proposal)}${raw("完整轮次记录",round)}</article>`;
    }
    return panel("运行授权与逐日证据",budget + (rows || '<p class="muted">尚无轮次。仅查看账户不会发起运行。</p>') + audit
      + raw("查看授权变更与账户事件",task.events || []));
  }
  function accountView() {
    if (!task) return "";
    const s=task.state, c=task.config;
    const buttons=[
      ...(["DRAFT","PAUSED"].includes(s)?[btn("authorize",s==="DRAFT"?"核对并启用":"核对权限并恢复","primary")]:[]),
      ...(["RUNNING","PAUSED","EXIT_PENDING"].includes(s)?[btn("run",s==="RUNNING"?"运行本轮":"更新估值与退出")]:[]),
      ...(s==="RUNNING"?[btn("pause","暂停并撤销授权")]:[]),
      ...(["RUNNING","PAUSED"].includes(s)?[btn("end-review","结束并平仓")]:[]),
      btn("copy","复制参数为新草稿")
    ].join("");
    return `<article><header class="panel mn-slip"><div class="mn-tag">${esc(market()[0])} / ${esc(currency())} · ${esc(states[s] || s)}</div><h2>${esc(title(task))}</h2>
      <dl class="mn-rails">${row("净收益目标",pct(c.targetPct))}${row("最多亏损本金",pct(c.lossPct))}${row("截止日期",c.endDate)}</dl>
      <p class="muted">最近可用行情：${esc(task.book?.latestDay || task.rounds?.find(r=>r.asOf)?.asOf || "尚无已核验日线")}</p>
      <details><summary>账户约束与任务编号</summary>${terms(task)}<p class="mono">${esc(task.id)}</p></details>
      <div class="mn-actions">${buttons}</div></header>
      ${view==="authorize"?authView():""}${view==="end"?panel("确认结束并平仓",`<p>结束将锁定退出、撤销未成交的策略委托，并在后续可信开盘逐笔模拟平仓。无法撤回；不会删除历史证据。</p><div class="mn-actions">${btn("end","确认结束并平仓","primary")}${btn("cancel","取消")}</div>`):""}
      ${ledgerView()}${roundsView()}</article>`;
  }
  function draw() {
    if (!active) return;
    if (!status || !status.enabled) {
      root.innerHTML=note() + panel(status?"目标模拟账户已关闭":loading?"正在读取本机账本…":"无法读取本机账本",loading?"":btn("refresh","重新读取")); return;
    }
    if (!market()) {root.innerHTML=note()+panel("请选择一个市场","<p>每项任务只使用一种币种。请在上方选择沪深、香港、日本或韩国市场。</p>");return;}
    const options=items.map(t=>`<option value="${esc(t.id)}" ${t.id===task?.id?"selected":""}>${esc(states[t.state] || t.state)} · ${esc(title(t))} · ${esc(t.id.slice(-8))}</option>`).join("");
    root.innerHTML=note()+`<section class="panel mn-picker"><div><span class="mn-tag">${status.dataMode==="live"?"真实行情来源":"演示来源"} · 独立模拟账本</span><h2>${esc(market()[0])}账户 <small>${items.length} 项</small></h2></div>
      ${items.length?`<label>切换任务<select data-mn-pick ${busy()?"disabled":""}>${task?"":'<option value="" disabled selected>选择任务</option>'}${options}</select></label>`:""}
      <div class="mn-actions">${btn("new","新建草稿")}${btn("refresh","刷新记录")}</div></section>`
      + (view==="create"?createView():task?accountView():panel(items.length?(loading?"正在读取账户":"请选择要查看的任务"):"尚无目标模拟账户",items.length?"":'<p class="muted">选择「新建草稿」，为一笔独立模拟本金设定白名单、目标和退出条件。不使用驾驶舱的 Paper 资金。</p>'));
    syncPolicy();
  }
  function syncPolicy() {
    const group=root.querySelector("[data-mn-budget]");
    if (!group) return;
    group.hidden=!root.querySelector('input[name="policy"][value="paid"]').checked;
    group.querySelector("input").disabled=group.hidden;
  }
  const remember = () => select({mode,day:round?.day});
  function checkTask(t,id) {
    if (!t?.id || (id && t.id!==id) || t.config?.mode!==mode || !Array.isArray(t.config.symbols)) throw Error("账户身份或市场不匹配，请刷新本地记录。");
    return t;
  }
  async function readTask(id,v,day) {
    const {task:t}=await api(url(id));
    if (!current(v)) return;
    task=checkTask(t,id); round=null; view=null;
    if (day && task.rounds?.some(r=>r.day===day)) await readRound(day,v);
    if (current(v)) remember();
  }
  async function readRound(day,v) {
    const {round:r}=await api(`${url(task.id)}/round/${encodeURIComponent(day)}`);
    if (!current(v)) return;
    if (!r || r.day!==day) throw Error("返回的轮次日期不匹配。");
    round=r; remember();
  }
  async function enter(nextMode,route={}) {
    const v=++epoch;
    active=true; mode=nextMode; status=null; items=[]; task=null; round=null; view=null; loading=true; tell(""); draw();
    try {
      const s=await api(base);
      if (!current(v)) return;
      status=s; items=(s.tasks || []).filter(x=>x.config?.mode===mode);
      if (s.enabled && market()) {
        const selected=route.id ? items.find(x=>x.id===route.id) : items.length===1 ? items[0] : null;
        if(route.id && !selected) tell("未找到指定任务，请核对市场或重新选择。",true);
        if(selected) await readTask(selected.id,v,route.day);
      }
    } catch(e) {if (current(v)) tell(e.message,true);}
    finally {if (current(v)) {loading=false; draw();}}
  }
  async function inspect(id,day) {
    if (busy()) return;
    const v=++epoch; loading=true; tell(""); round=null; if (!day) task=null; draw();
    try {if (day) await readRound(day,v); else await readTask(id,v);}
    catch(e) {if (current(v)) tell(e.message,true);}
    finally {if(current(v)){loading=false; draw(); if(day) root.querySelector(".mn-audit")?.focus();}}
  }
  async function write(action,data) {
    if (!active || (busy() && !canInterrupt(action))) return;
    const v=++epoch, id=action==="create"?null:task?.id;
    const endpoint=id?`${url(id)}/${action}`:base;
    const op={action,id};
    writing=op;
    const controls=[...root.querySelectorAll("button:not(:disabled),input:not(:disabled),select:not(:disabled)")].filter(el=>!canInterrupt(el.dataset.mn));
    controls.forEach(el=>el.disabled=true); root.setAttribute("aria-busy","true");
    tell(action==="run"?"正在运行本轮，请勿重复提交…":"正在保存…");
    const notice=root.querySelector(".mn-notice");
    notice.setAttribute("role","status"); notice.hidden=false; notice.textContent=message;
    try {
      const {task:t}=await api(endpoint,{method:"POST",data});
      if (!current(v)) return;
      task=checkTask(t,id); items=[task,...items.filter(x=>x.id!==task.id)];
      view=null; round=null; remember();
      const labels={create:"草稿已保存，尚未启用。",start:"已按本次选择启用。",run:"已读取本轮结果。",pause:"已暂停，后续模型权限已撤销。",end:"结束指令已记录；请核对退出状态。"};
      tell(labels[action]); draw();
    } catch(e) {
      if(current(v)) {tell(`${e.code?e.code+" · ":""}${e.message} 未自动重试，请刷新记录核对后再操作。`,true);
        notice.hidden=false; notice.setAttribute("role","alert"); notice.textContent=message;}
    } finally {
      if (writing!==op) return;
      writing=false; root.removeAttribute("aria-busy");
      if (current(v) && error && (action==="start" || action==="create")) {controls.forEach(el=>el.disabled=false); syncPolicy();}
      else if (active) draw();
    }
  }
  root.addEventListener("submit",e=>{
    const form=e.target.closest("[data-mn-form]");
    if (!form) return;
    e.preventDefault(); e.stopPropagation();
    if (busy() || !form.reportValidity()) return;
    const f=new FormData(form);
    if (form.dataset.mnForm==="create") {
      const config={mode,symbols:String(f.get("symbols")).trim().split(/[\s,，、;；]+/).filter(Boolean),endDate:f.get("endDate")};
      for(const k of ["capital","targetPct","lossPct","singlePct","grossPct","turnoverPct","feeBps","slippageBps"]) config[k]=Number(f.get(k));
      void write("create",config);
    } else if(form.dataset.mnForm==="start" && view==="authorize") {
      const paid=f.get("policy")==="paid", p=status.provider;
      if (paid && (!p.configured || status.dataMode!=="live")) return;
      void write("start",{allowPaid:paid,dailyLimit:paid?1:0,totalLimit:paid?Number(f.get("totalLimit")):0,
        scheduled:f.has("scheduled"),provider:paid?{host:p.host,model:p.model,protocol:p.protocol}:null});
    }
  });
  root.addEventListener("change",e=>{
    if (e.target.name==="policy") syncPolicy();
    else if (e.target.matches("[data-mn-pick]") && items.some(x=>x.id===e.target.value)) void inspect(e.target.value);
  });
  root.addEventListener("click",e=>{
    const b=e.target.closest("button");
    if (!b || b.disabled || (busy() && !canInterrupt(b.dataset.mn)) || !active) return;
    if (b.hasAttribute("data-mn-round")) {const d=b.dataset.mnRound; if(task?.rounds?.some(r=>r.day===d)) void inspect(task.id,d); return;}
    const a=b.dataset.mn;
    if (a==="refresh") {void enter(mode,{id:task?.id,day:round?.day});return;}
    if (a==="new" || a==="copy" || a==="cancel" || a==="authorize" || a==="end-review") {
      draftBase=a==="copy"?task.config:null;
      view=({new:"create",copy:"create",cancel:null,authorize:"authorize","end-review":"end"})[a]; tell(""); draw();
      root.querySelector(view==="create"?'[name="symbols"]':view==="authorize"?'[name="policy"]':view==="end"?'[data-mn="cancel"]':'[data-mn="new"]')?.focus();
    } else if ((a==="end" && view==="end") || a==="pause" || a==="run") void write(a,{});
  });
  return {enter,leave(){active=false; epoch++;}};
};
