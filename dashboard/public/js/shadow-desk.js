"use strict";
// Read-only unless the user invokes one of the two named write actions below.
window.createShadowDesk = function createShadowDesk({root, api, esc, select}) {
  const base = "/api/v5/shadow/";
  const markets = {cn:"沪深 A 股",hk:"港股",jp:"日股",kr:"韩股"};
  const kinds = {ENTRY:"采纳买入", EXIT:"采纳退出", OBSERVE:"主动观察", ABSTAIN:"弃权", BLOCKED:"拦截"};
  const reasons = {
    RESEARCH_ENTRY:"采纳研究的买入方向", RESEARCH_EXIT:"采纳研究的退出方向", VERIFIED_OBSERVE:"研究明确选择观察",
    NO_RESEARCH:"没有合格的本地 AI 研究", DEMO_MODE:"演示库不采纳真实模型信号", INVALID_IDENTITY:"无法核验证券身份",
    TASK_NOT_ELIGIBLE:"原研究不具备采纳条件", UNVERIFIED_PROVIDER:"未核实真实模型来源", SNAPSHOT_MISMATCH:"研究的冻结输入不匹配",
    HISTORY_VERSION_MISMATCH:"研究与本次日线版本不一致", CITATION_MISMATCH:"无法核实研究引用", SOURCE_TIME_INVALID:"来源时间无法核实",
    STALE_RESEARCH:"研究已超出有效期", STALE_HISTORY:"研究引用的日线已过期", STALE_QUOTE:"研究引用了陈旧报价",
    NO_NEW_BAR:"未收到新的已完结日线", HISTORY_REVISION:"供应商修订了历史日线，原记录保留", HISTORY_GAP:"日线缺口，暂停估值",
    UNVERIFIED_HISTORY:"未取得可信日线", DATA_MODE_MISMATCH:"数据模式不匹配", IDENTITY_MISMATCH:"证券身份不匹配",
    HISTORY_FROM_FUTURE:"日线晚于可用时点", WATCHLIST_REMOVED:"已移出自选，仅跟踪原记录", REMOVED_FROM_WATCHLIST:"已移出自选，仅跟踪原记录",
    POSITION_CONFLICT:"方向与当前影子仓位冲突", OUTDATED_HISTORY:"日线版本过时", STARTED:"已固定本金和对照起点", VALUED:"已按日线估值",
    INTRADAY_BAR_UNCONFIRMED:"当日观察值未确认收盘，不作为结算价格", SCAN_LIMIT:"本轮同步已达上限",
    AWAITING_CLOSE:"等待日线完结确认", SYNC_FAILED:"日线同步失败", UNVERIFIED_RESEARCH:"原研究记录无法核验",
    RESEARCH_OUTCOME_UNKNOWN:"原研究结果未知", RESEARCH_FAILED:"原研究未成功", RESEARCH_CANCELLED:"原研究已取消",
    RESEARCH_NOT_READY:"扫描时研究尚未完成",
  };
  const positions = {FLAT:"空仓",PENDING_ENTRY:"待买入",LONG:"持有",PENDING_EXIT:"待卖出"};
  const num = n => Number.isFinite(n) ? n.toLocaleString("zh-CN",{maximumFractionDigits:4}) : "—";
  const pct = n => Number.isFinite(n) ? num(n) + "%" : "—";
  const when = n => n != null && Number.isFinite(new Date(n).getTime())
    ? new Date(n).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false}) + " 北京时间" : "未记录";
  const why = code => reasons[code] || (code?.startsWith("SYNC_") ? "公共日线同步未成功" : code || "未记录");
  const fact = (k,v) => `<div><dt>${esc(k)}</dt><dd>${esc(v ?? "—")}</dd></div>`;
  const facts = arr => `<dl class="sh-facts">${arr.map(([k,v])=>fact(k,v)).join("")}</dl>`;
  const raw = (title,data) => `<details class="sh-raw"><summary>${esc(title)}</summary><pre>${esc(JSON.stringify(data,null,2))}</pre></details>`;
  const dayOK = d => /^\d{4}-\d{2}-\d{2}$/.test(d);
  const get = (path,q) => api(base + path + (q ? "?" + new URLSearchParams(q) : ""));
  let mode, status, reports, report, symbol, loading, consent, message, failed, attachment;
  let active = false, epoch = 0, writing = false;
  const busy = () => !!loading || writing;
  const current = v => active && epoch === v;
  const btn = (action,label,{disabled=false,primary=false}={}) => `<button type="button" data-shadow="${action}" class="button ${primary?"primary":"secondary"}" ${disabled?"disabled":""}>${esc(label)}</button>`;
  const target = () => report?.rows.find(r=>r.symbol === symbol);
  const tell = (s,err=false) => {message=s; failed=err;};
  function scheduleView() {
    const s = status.schedule, enabled = s?.enabled === true;
    return `<section class="sh-controls panel" aria-label="扫描设置"><div>
      <h2>${esc(markets[mode] || "选择市场")} <small>· ${status.dataMode === "demo" ? "演示账本" : "真实来源 · 影子账本"}</small></h2>
      <p class="muted">手动扫描读取公开日线，仅复用本机已有研究。不会调用付费模型或操作 Paper 账户。</p>
      <div class="sh-actions">${btn("scan",writing?"正在处理…":"扫描当前市场",{primary:true,disabled:busy() || status.busy || !markets[mode]})}
      ${btn("refresh","刷新本地记录",{disabled:busy()})}</div>
      ${status.busy ? '<p class="sh-hint">已有扫描在运行；稍后刷新本地记录。</p>' : ""}</div>
      <div class="sh-schedule"><h3>定时扫描 <span class="sh-state">${enabled?"已开启":"已关闭"}</span></h3>
      <p>${esc(s?.time || "18:30")} 北京时间 · 全部四个市场 · 仅本机服务运行期间</p>
      ${s?.nextAt ? `<p class="muted">下次：${esc(when(s.nextAt))}</p>` : ""}
      ${s?.lastMissed ? `<p class="sh-hint">${esc(s.lastMissed.fromDay)} 至 ${esc(s.lastMissed.throughDay)} 未运行，不补扫。</p>` : ""}
      ${["incomplete","unconfirmed"].includes(s?.lastSweep?.state) ? `<p class="sh-hint">${esc(s.lastSweep.day)} 的定时扫描${s.lastSweep.state==="unconfirmed"?"未确认完成":"未全部完成"}；不补扫。已记录市场：${esc((s.lastSweep.completedMarkets || []).map(m=>markets[m] || m).join("、") || "无")}。</p>`:""}
      ${s?.lastIssue ? `<p class="sh-hint">上次异常：${esc(s.lastIssue.day)} · ${esc(markets[s.lastIssue.mode] || s.lastIssue.mode)} · ${esc(s.lastIssue.code)}</p>` : ""}
      ${consent ? `<div class="sh-consent"><p>开启后，每天将读取四个市场自选及留存标的的公开日线。不会新建 AI 请求，也不会产生模型费用。错过不补扫，可随时关闭。</p>
        <div class="sh-actions">${btn("enable","确认开启定时扫描",{primary:true,disabled:busy()})}${btn("cancel","取消",{disabled:busy()})}</div></div>` :
      btn(enabled?"disable":"consent",enabled?"关闭定时扫描":"开启定时扫描…",{disabled:busy() || !s})}</div></section>`;
  }
  function book(label,b,currency) {
    if (!b) return `<section><h4>${esc(label)}</h4><p class="muted">尚未建立估值记录</p></section>`;
    const f = b.fill, p = b.pending, money = n => Number.isFinite(n) ? `${num(n)} ${currency || ""}`.trim() : "—";
    return `<section><h4>${esc(label)} <small>${esc(positions[b.status] || b.status)}</small></h4>${facts([
      ["初始本金",money(b.initialCapital)],["净值",money(b.nav)],["净收益率",pct(b.returnPct)],["最大回撤",pct(b.maxDrawdownPct)],
      ["持仓数量",num(b.quantity)],["现金",money(b.cash)],["估值日期",b.lastDate],
    ])}${p ? `<p class="sh-hint">${p.side === "BUY" ? "待买入" : "待卖出"} · 等待严格晚于 ${esc(p.exchangeDate || p.day)} 的首根可信日线开盘。</p>` : ""}
    ${f ? `<details class="sh-fill"><summary>影子成交 · ${esc(f.date)} ${f.side === "BUY" ? "买入" : "卖出"}</summary>${facts([
      ["开盘价",money(f.open)],["模拟成交价",money(f.price)],["成交数量",num(f.quantity)],["费用",money(f.fee)],["滑点成本",money(f.slippage)],["成交日线版本",f.historyId],
    ])}</details>` : ""}</section>`;
  }
  function auditView() {
    const r = target();
    if (!r) return `<div class="sh-empty"><h3>${symbol ? "本期没有该标的" : "本期没有跟踪标的"}</h3><p>${symbol? esc(symbol)+" · 可切换日报日期，或选择当日的其他标的。":"扫描时没有自选或留存的影子记录。"}</p></div>`;
    const d = r.decision || {}, v = r.valuation || {}, perf = r.performance || {};
    const attachmentHtml = !attachment ? "" : `<section class="sh-source" tabindex="-1" aria-label="${esc(attachment.title)}"><h4>${esc(attachment.title)}</h4>${attachment.html}</section>`;
    return `<article class="sh-detail"><header><div class="sh-kicker">当日决定 · ${esc(report.day)}</div><h3><span class="mono">${esc(r.symbol)}</span> ${esc(r.instrument?.name || "")}</h3></header>
      <p class="sh-verdict"><strong>${esc(kinds[d.kind] || d.kind)}</strong> ${esc(why(d.reason))}</p>
      ${d.summary ? `<p>${esc(d.summary)}</p>` : ""}${facts([["原因码",d.reason],["研究可用时间",when(d.availableAt)],["原任务",d.taskId],["AI 输入哈希",d.snapshotId],["核对日线",d.historyId || v.historyId],["估值状态",why(v.code)],["已发现日线修订",num(v.revisionCount)]])}
      ${(d.warnings || []).map(w=>`<p class="sh-hint">${esc(why(w))}</p>`).join("")}
      <div class="sh-actions">${btn("frozen","查看当日冻结快照",{disabled:busy()})}
      ${d.taskId ? btn("research","查看原研究",{disabled:busy()}) : ""}${d.taskId && d.snapshotId ? btn("research-input","查看 AI 冻结输入",{disabled:busy()}) : ""}</div>
      ${attachmentHtml}<h3 class="sh-subtitle">影子仓位与买入持有对照</h3>
      <p class="muted">同标的、同币种、相同成本口径。${report.assumptions ? `单边费用 ${esc(num(report.assumptions.feeBps))} bps、滑点 ${esc(num(report.assumptions.slippageBps))} bps。` : ""}估值样本 ${esc(num(perf.sampleCount))}；
      AI 覆盖率 ${esc(pct(perf.coveragePct))}（合格 ${esc(num(perf.qualifiedCount))} / 判断 ${esc(num(perf.decisionCount))}）。</p>
      <p class="sh-diff">${Number.isFinite(perf.relativePct) && perf.sampleCount > 0 ? `相对基准差异 ${esc(num(perf.relativePct))} 个百分点` : "尚无可比较结果"}</p>
      <div class="sh-books">${book("影子策略",r.position,r.currency)}${book("买入持有基准",r.benchmark,r.currency)}</div>
      <p class="form-help">以上为本币模拟记录，不合并不同币种。历史样本不代表未来表现。</p></article>`;
  }
  function reportView() {
    const datePicker = `<label class="sh-date">历史日报<select data-shadow-date ${busy() || !reports.length ? "disabled":""}>${!report?'<option value="" selected disabled>选择日期</option>':""}${reports.map(r=>`<option value="${esc(r.day)}" ${r.day===report?.day?"selected":""}>${esc(r.day)}</option>`).join("")}</select></label>`;
    if (!report) return `<section class="panel sh-empty">${reports.length ? datePicker : ""}<h2>${failed?"未能读取日报":reports.length?"请选择已留存的日报":"尚无影子盘日报"}</h2><p>${failed?"刷新本地记录，或选择已留存的日报日期。":reports.length?"仅展示当时真实记录，不补造历史决定。":"可手动扫描当前市场。只浏览本页不会扫描，也不会生成报告。"}</p></section>`;
    const s=report.summary || {};
    const rowButtons = report.rows.map(r => `<button type="button" data-shadow-symbol="${esc(r.symbol)}" aria-pressed="${r.symbol===symbol}" ${loading?"disabled":""}>
      <span><strong>${esc(r.symbol)}</strong><small>${esc(r.instrument?.name || (r.member?"自选标的":"留存记录"))}</small></span>
      <small>${r.member?"":"已移出 · "}${esc(kinds[r.decision?.kind] || r.decision?.kind)}</small></button>`).join("");
    return `<section class="sh-ledger panel"><header class="sh-ledger-head"><div><small class="sh-kicker">收盘后决策记录</small><h2>${esc(report.day)}</h2>
      <p class="muted">${esc(when(report.at))} · ${report.trigger === "scheduled" ? "定时扫描" : "手动扫描"}</p></div>${datePicker}</header>
      <dl class="sh-counts">${[["扫描标的",s.scanned],["合格 AI 研究",s.qualified],["主动观察",s.observed],["拦截",s.blocked],["待估价",s.pending]].map(([k,n])=>fact(k,num(n))).join("")}</dl>
      <p class="sh-legend">弃权 ${esc(num(s.abstained))} · 无研究不计入主动观察；待估价包含移出自选后仍跟踪的记录。</p>
      <div class="sh-body"><div class="sh-roster" role="group" aria-label="当日标的"><h3>当日标的</h3>${rowButtons || '<p class="muted">无标的</p>'}</div>${auditView()}</div></section>`;
  }
  function draw() {
    if (!active) return;
    const note = message ? `<p role="${failed?"alert":"status"}" class="sh-notice${failed?" sh-error":""}">${esc(message)}</p>` : "";
    if (!status || !status.enabled) {
      root.innerHTML = note + (loading ? '<p class="panel-body muted" role="status">正在读取本地影子账本…</p>' :
        `<section class="panel sh-empty"><h2>${status?"影子盘已关闭":"无法打开影子盘"}</h2><p>${status?"已保存的影子记录不会删除。":"请检查本机服务后再读取。"}</p>${btn("refresh","重新读取")}</section>`); return;
    }
    root.innerHTML = scheduleView() + note + (!markets[mode] ? '<p class="sh-empty">请选择上方的单一市场。不同币种不合并比较。</p>' :
      loading && !report ? '<p class="panel-body muted" role="status">正在读取本地日报…</p>' : reportView());
  }
  function setReport(r,day,preferred) {
    if (!r || r.mode !== mode || r.dataMode !== status.dataMode || !dayOK(r.day) || (day && r.day !== day) || !Array.isArray(r.rows)) throw Error("日报市场、数据模式或日期不匹配，请刷新本地记录。");
    report = r; symbol = preferred || r.rows[0]?.symbol; attachment = null;
  }
  async function readReport(day,v,preferred) {
    const r = await get("report",{mode,day});
    if (current(v)) setReport(r.report,day,preferred);
  }
  async function enter(nextMode,route={}) {
    const v=++epoch;
    active=true; mode=nextMode; status=null; reports=[]; report=null; symbol=route.symbol; attachment=null; consent=false; loading=true; tell(""); draw();
    try {
      const s=await get("status"); if (!current(v)) return; status=s;
      if (!s.enabled || !markets[mode]) return;
      const list=await get("reports",{mode}); if (!current(v)) return;
      reports=list.reports;
      const day=route.day || reports[0]?.day;
      if (day) {
        await readReport(day,v,route.symbol);
        if(current(v) && !reports.some(r=>r.day===day)) reports=[{day},...reports];
      }
    } catch(e) {if(current(v)) tell(e.message,true);}
    finally {if(current(v)){loading=false; draw();}}
  }
  const historySelection = () => ({mode,day:report?.day,symbol});
  async function getAttachment(action,row) {
    const d=row.decision;
    if (action === "frozen") {
      const {input}=await get("input",{mode,day:report.day,symbol:row.symbol});
      if (input?.mode!==mode || input?.day!==report?.day || input?.symbol!==row.symbol) throw Error("冻结记录与当日标的不匹配。");
      const h=input.detail?.history;
      return {title:"当日冻结快照",html:facts([["日线版本",h?.id],["来源",h?.source],["日线截止",h?.endDate],["接收时间",when(h?.receivedAt)]])+raw("查看当时记录与原始日线",input)};
    }
    if (!d?.taskId) throw Error("本次决定没有关联研究。");
    const url="/api/v5/tasks/"+encodeURIComponent(d.taskId);
    if (action==="research-input") {
      const {snapshots}=await api(url+"/inputs");
      const input=snapshots?.find(s=>s.snapshotId===d.snapshotId && s.instrument?.symbol===row.symbol && s.instrument?.mode===mode && s.dataMode===status?.dataMode);
      if(!input) throw Error("未找到与该决定的哈希、证券及模式匹配的 AI 输入。");
      return {title:"AI 冻结输入",html:window.createResearchResultView(esc).inputs([input])};
    }
    const {task}=await api(url);
    if (task?.id!==d.taskId || task.mode!==mode || task.symbol!==row.symbol || task.kind!=="ai") throw Error("原研究任务与该决定不匹配。");
    return {title:"原研究",html:`<p>${esc(task.result?.analysis?.summary || "当时未记录研究摘要。")}</p>`+facts([
      ["任务 ID",task.id],["任务状态",task.status],["记录时间",when(task.updatedAt)],["模型",task.result?.reportedModel || task.result?.model],
    ])+raw("查看原任务、引用及结果",task)};
  }
  async function action(a) {
    if (busy()) return;
    if (a==="refresh") return enter(mode,historySelection());
    if (!status?.enabled) return;
    if (a==="consent" || a==="cancel") {consent=a==="consent"; draw(); root.querySelector(consent?'[data-shadow="enable"]':'[data-shadow="consent"]')?.focus(); return;}
    const isWrite=["scan","enable","disable"].includes(a);
    if (isWrite && (a==="enable" && !consent || a==="disable" && !status.schedule?.enabled || a==="scan" && (!markets[mode] || status.busy))) return;
    const v=++epoch; loading=true; writing=isWrite; consent=false; tell(""); draw();
    try {
      if (a==="scan") {
        const {report:r}=await api(base+"scan",{method:"POST",data:{mode}}); if (!current(v)) return;
        const known=reports.some(x=>x.day===r?.day);
        setReport(r,null,null);
        if (!known) reports=[{day:r.day},...reports];
        select(historySelection());
        tell(known?"当日已有日报，已读取同一轮记录，未重复记账。":"已读取本轮扫描日报。");
      } else if (a==="enable" || a==="disable") {
        const {schedule}=await api(base+"schedule",{method:"POST",data:{enabled:a==="enable"}}); if(!current(v)) return;
        status={...status,schedule}; tell(schedule.enabled?"已开启定时扫描。":"已关闭定时扫描。");
      } else if (target()) {
        const result=await getAttachment(a,target());
        if (current(v)) attachment=result;
      }
    } catch(e) { if(current(v)) tell(`${e.code ? e.code+" · " : ""}${e.message}${isWrite?" 未自动重试，请刷新本地记录核对。":""}`,true); }
    finally { if(isWrite) writing=false; if(current(v)) {loading=false; draw(); if(!isWrite) root.querySelector(".sh-source")?.focus();}
      else if (active && isWrite) draw(); }
  }
  root.addEventListener("click",e=>{
    const b=e.target.closest("button");
    if (!b || b.disabled || !root.contains(b)) return;
    if (b.dataset.shadow) void action(b.dataset.shadow);
    else if (b.hasAttribute("data-shadow-symbol") && !busy()) {
      symbol=b.dataset.shadowSymbol; attachment=null; tell(""); select(historySelection()); draw();
      root.querySelector('.sh-roster [aria-pressed="true"]')?.focus();
    }
  });
  root.addEventListener("change",async e=>{
    if (!e.target.matches("[data-shadow-date]") || busy()) return;
    const day=e.target.value, preferred=symbol;
    if (!reports.some(r=>r.day===day)) return;
    const v=++epoch; loading=true; report=null; attachment=null; tell(""); draw();
    try {await readReport(day,v,preferred); if(current(v)) select(historySelection());}
    catch(err){if(current(v)) tell(err.message,true);}
    finally {if(current(v)) {loading=false; draw(); root.querySelector("[data-shadow-date]")?.focus();}}
  });
  return {enter, leave(){active=false; epoch++;}};
};
