"use strict";
// Allow only identities from this local catalog record, never numeric/suffix guessing.
window.matchesDeskRecord = (instrument,record) => {
  if (!instrument || !record) return false;
  const market = record.market?.toLowerCase();
  const mode = record.mode === "fusion" ? market : record.mode || market;
  return mode === instrument.mode && (!market || market === mode) &&
    [instrument.symbol,instrument.providerSymbol,...(instrument.aliases || [])].filter(Boolean).includes(record.symbol);
};
// Every mounted desk belongs to ONE directory selection. No polling or writes on mount.
window.createInstrumentDesk = function createInstrumentDesk({ root, instrument, dataMode, api, esc, handoff }) {
  const view = window.createResearchResultView(esc);
  const same = (a,b) => a && b && a.mode === b.mode && a.symbol === b.symbol;
  const statuses = { queued:"排队中", running:"运行中", succeeded:"已完成", failed:"失败", cancelled:"已取消", unknown:"结果未知" };
  const kinds = { ai:"AI 研究", experiment:"策略实验" };
  const planStates = { DRAFT:"草稿", RISK_PENDING:"待预检", READY:"就绪", PREVIEWED:"已预览", ACTIVE:"持仓中", REVIEW_PENDING:"待复盘", CLOSED:"已结束", EXPIRED:"已过期", CANCELLED:"已取消" };
  const split = (s) => String(s || "").trim().split(/[\s,，、]+/).filter(Boolean);
  let alive = true, epoch = 0, busy = false, mode = "intro", book = null, task = null, snapshots = null, feed = null, evidence = null;
  let note = "", failed = false;
  const identify = (i) => [i?.mode?.toUpperCase(),i?.symbol].filter(Boolean).join(" / ");
  const localPlans = () => (book?.plans || []).filter(p => window.matchesDeskRecord(instrument,p));
  const button = (action,label,id="",primary=false) => `<button type="button" class="button ${primary ? "primary" : "secondary"} small" data-v5="${action}" data-id="${esc(id)}" ${busy ? "disabled" : ""}>${esc(label)}</button>`;
  const row = (a,b,c="") => `<li class="v5-row"><div><strong>${esc(a)}</strong><small>${esc(b || "")}</small></div>${c}</li>`;
  const rows = (list,empty) => list.length ? `<ul class="v5-rows">${list.join("")}</ul>` : `<p class="muted">${esc(empty)}</p>`;
  const stateLabel = (x) => statuses[x] || x || "未知";
  const entry = (t) => row((kinds[t.kind] || t.kind) + " · " + identify(t), stateLabel(t.status) + " · " + view.when(t.updatedAt), button("detail","查看任务",t.id));
  const title = (s) => "<h4>" + s + "</h4>";
  const tasksURL = "/api/v5/tasks";
  const pathFor = (id) => tasksURL + "/" + encodeURIComponent(id);
  const bookURL = instrument && "/api/v5/instrument?" + new URLSearchParams({mode:instrument.mode,symbol:instrument.symbol});
  function checkBook(v) {
    if (!same(v?.instrument,instrument) || v.dataMode !== dataMode) throw Error("返回的证券或数据模式不匹配。请重新选择标的。");
    return v;
  }
  function related() {
    const plans = localPlans(), ids = new Set(plans.map(p=>p.id));
    const positions = (book.positions || []).filter(p => window.matchesDeskRecord(instrument,p));
    return title("研究任务") + rows((book.tasks || []).filter(t => same(instrument,t)).map(entry),"本标的还没有研究任务。") +
      title("决策计划") + rows(plans.map(p=>row(p.thesis || p.symbol, (planStates[p.status] || p.status) + " · " + p.id, button("cockpit","进入驾驶舱",p.id))),"尚无本标的决策计划。") +
      title("模拟持仓") + rows(positions.map(p=>row(p.symbol + " · " + p.shares + " 股", "均价 " + (p.avgCost ?? "未知") + " " + (p.tradeCurrency || ""))),"当前没有本标的模拟持仓。") +
      title("复盘") + rows((book.reviews || []).filter(r=>ids.has(r.planId)).map(r=>row(r.outcome || r.status || "复盘记录","计划 " + r.planId + " · 已实现损益 " + (r.realizedPnl ?? "未知") + " · 费用 " + (r.fees ?? "未知"),button("cockpit","查看关联计划",r.planId))),"本标的尚无复盘记录。") +
      (book.plansTruncated || book.reviewsTruncated ? '<p class="form-help">仅显示最近记录；更多历史可在驾驶舱与复盘页查看。</p>' : "") +
      title("公告") + '<p class="muted">公告源未接入；没有可核验记录。</p>';
  }
  function forms() {
    return `<details><summary>发起 AI 研究</summary><form data-research="ai" class="v5-form"><label>研究问题<textarea name="question" required maxlength="1000" rows="2" placeholder="哪些事实支持或推翻目前的判断？"></textarea></label>
      <label class="v5-check"><input name="allowPaid" type="checkbox" required>我同意发送本次冻结的行情输入和问题给模型服务方；这一次调用可能收费。</label>
      <small>不会自动重试。已发送的请求即使取消也可能产生费用。</small><button class="button secondary small" type="submit" ${busy || dataMode === "demo" ? "disabled" : ""}>同意并启动一次 AI 研究</button>${dataMode === "demo" ? '<small>演示库不调用真实模型。</small>' : ""}</form></details>
      <details><summary>运行本地策略实验</summary><form data-research="experiment" class="v5-form"><label>实验策略<select name="strategy"><option value="sma">均线</option><option value="momentum">动量</option></select></label><label>窗口（天，逗号分隔）<input name="windows" value="5,10,20" maxlength="40" required></label><label>单边费率（bps）<input name="feeBps" type="number" min="0" max="1000" step="any" value="5" required></label><label>单边滑点（bps）<input name="slippageBps" type="number" min="0" max="1000" step="any" value="5" required></label><label>随机种子<input name="seed" type="number" min="0" max="4294967295" step="1" value="1" required></label><label>组合中的其他证券（可选）<input name="peers" maxlength="120" placeholder="最多 3 个同市场代码"></label><small>先为每只股票同步日线。只回放同币种、同价格口径的共同交易日，不进行外汇折算。</small><button class="button secondary small" type="submit" ${busy ? "disabled" : ""}>运行冻结快照实验</button></form></details>`;
  }
  function result() {
    if (!task) return "";
    const inScope = same(task,instrument), done = task.status === "succeeded";
    const active = ["queued","running"].includes(task.status);
    const promotable = done && inScope && !evidence;
    const linked = evidence && same(evidence,instrument) && inScope;
    const bindable = localPlans().filter(p=>!p.archived && ["DRAFT","RISK_PENDING","READY"].includes(p.status));
    return `<h3>${esc(kinds[task.kind])} · ${esc(identify(task))}</h3>
      <p class="v5-task-meta">${esc(stateLabel(task.status))} · ${esc(task.progress ?? 0)}% · 更新于 ${esc(view.when(task.updatedAt))}<br>任务 ${esc(task.id)}</p>
      ${task.error ? `<p class="v5-caution">${esc(task.error.code)} · ${esc(task.error.message)}</p>` : ""}
      ${task.status === "unknown" ? '<p class="v5-caution">服务方可能已处理请求；未自动重发，请先核对服务方记录。</p>' : ""}
      ${task.kind === "ai" && !done ? '<p class="form-help">服务方用量：未知 · 费用：未知</p>' : ""}
      <div class="v5-actions">${button("detail","刷新状态",task.id)}${button("inputs","查看当时的冻结输入",task.id)}${active ? button("cancel","取消任务",task.id) : ""}${promotable ? button("promote","保存为研究证据",task.id) : ""}</div>
      ${task.result && done ? (task.kind === "ai" ? view.ai(task.result) : view.experiment(task.result)) : ""}
      ${snapshots ? '<h4>当时使用的输入</h4>' + view.inputs(snapshots) : ""}
      ${done && !inScope ? '<p class="form-help">如需保存或绑定，请回到该任务所属标的。</p>' : ""}
      ${linked ? `<section class="v5-evidence"><h4>已选择证据</h4><p>${esc(evidence.title)} · ${esc(evidence.qualityStatus)}<br><small>${esc(evidence.id)}</small></p>${button("draft","携带此证据新建草稿")} ${rows(bindable.map(p=>row(p.thesis || p.symbol,p.id,button("bind","绑定到此计划…",p.id))),"暂无可修订的同标的计划。")}</section>` : ""}`;
  }
  function draw() {
    if (!alive) return;
    let body = "";
    if (mode === "book" && book) body = forms() + '<div class="v5-actions">' + button("draft","新建本标的草稿") + '</div>' + related();
    if (mode === "feed" && feed) body = title("研究与实验") + rows((feed.tasks || []).map(entry),"还没有研究或实验任务。") + title("Bridge 作业（只读）") + rows((feed.bridgeJobs || []).map(b=>row(b.action || "Bridge 作业", stateLabel(b.status) + " · " + b.id)),"当前没有 Bridge 作业。");
    if (mode === "task") body = result();
    root.innerHTML = `<section class="v5-desk" aria-label="标的研究工作台"><header><div><small class="v5-kicker">${esc(identify(instrument) || "跨标的")} · 研究与决策</small><h3>标的工作台</h3></div><div class="v5-actions">${instrument ? button("book", mode === "book" ? "刷新本标的" : "打开标的工作台") : ""}${button("feed", mode === "feed" ? "刷新任务中心" : "任务中心")}</div></header>
      ${note ? `<p class="v5-note ${failed ? "v5-caution" : ""}" role="${failed ? "alert" : "status"}">${esc(note)}</p>` : ""}${body ? '<div class="v5-body">' + body + '</div>' : ""}</section>`;
  }
  function message(text,error=false) { note = text; failed = error; }
  async function act(action,id,fields) {
    if (!alive || busy) return;
    const version = ++epoch;
    const current = () => alive && epoch === version;
    const creating = action === "ai" || action === "experiment";
    const mutating = creating || ["promote","cancel","bind","cockpit","draft"].includes(action);
    // Preserve form contents on local validation failure; pay consent is consumed BEFORE a request.
    let focusSnapshot;
    try {
      let payload;
      if (creating) {
        if (!instrument || mode !== "book" || !book || !fields) return;
        payload = {kind:action,mode:instrument.mode,symbol:instrument.symbol};
        if (action === "ai") {
          if (dataMode === "demo" || fields.get("allowPaid") !== "on") throw Error("需要明确同意一次可能计费的研究请求。");
          payload.allowPaid = true;
          payload.question = String(fields.get("question") || "").trim();
          if (!payload.question) throw Error("请填写研究问题。");
        } else {
          const rawWindows = split(fields.get("windows"));
          const windows = rawWindows.map(Number);
          if (!windows.length || windows.length > 8 || windows.some(n=>!Number.isInteger(n)||n<2||n>250) || new Set(windows).size !== windows.length) throw Error("请输入 1–8 个不同的窗口，每个是 2–250 天的整数。");
          const peers = split(fields.get("peers"));
          if (peers.length > 3 || new Set([instrument.symbol,...peers]).size !== peers.length + 1) throw Error("最多添加 3 个不同的其他证券代码。");
          payload.peers = peers;
          payload.params = {strategy:fields.get("strategy"),windows,feeBps:Number(fields.get("feeBps")),slippageBps:Number(fields.get("slippageBps")),seed:Number(fields.get("seed"))};
        }
      }
      if (mutating) busy = true;
      message("正在读取或处理本次操作…");
      if (["book","feed","detail"].includes(action)) { mode = action === "detail" ? "task" : action; if (action === "detail") { task = null; snapshots = null; evidence = null; } }
      draw();
      if (creating) {
        const r = await api(tasksURL,{method:"POST",data:payload});
        if (!current()) return;
        if (!same(r.task,instrument) || r.task.kind !== action) throw Error("任务返回了不同标的或类型。请在任务中心核对。");
        task = r.task; evidence = null; snapshots = null; mode = "task";
      } else if (action === "book" && instrument) {
        const r = await api(bookURL); if (!current()) return;
        book = checkBook(r);
      } else if (action === "feed") {
        const r = await api(tasksURL); if (!current()) return; feed = r;
      } else if (action === "detail" && id) {
        const r = await api(pathFor(id)); if (!current()) return;
        if (r.task?.id !== id) throw Error("任务身份不匹配。");
        task = r.task;
      } else if (action === "inputs" && task?.id === id) {
        const r = await api(pathFor(id) + "/inputs"); if (!current()) return; snapshots = r.snapshots;
      } else if (action === "reference" && task && (task.snapshotIds || []).includes(id)) {
        if (!snapshots) { const r = await api(pathFor(task.id) + "/inputs"); if (!current()) return; snapshots = r.snapshots; }
        if (!snapshots.some(s=>s.snapshotId === id)) throw Error("这条引用的输入没有找到。");
        focusSnapshot = id;
      } else if (action === "cancel" && task?.id === id && ["running","queued"].includes(task.status)) {
        const r = await api(pathFor(id) + "/cancel",{method:"POST",data:{}}); if (!current()) return;
        if (r.task?.id !== id) throw Error("取消响应与任务不匹配，请刷新状态。");
        task = r.task;
      } else if (action === "promote" && task?.id === id && task.status === "succeeded" && same(task,instrument)) {
        const r = await api(pathFor(id) + "/evidence",{method:"POST",data:{}});
        if (!current()) return;
        if (!same(r.evidence,instrument) || !r.evidence.id) throw Error("证据身份不匹配，不能绑定。");
        evidence = r.evidence;
        const b = await api(bookURL); if (!current()) return; book = checkBook(b);
      } else if (action === "draft" && instrument && (mode === "book" || (mode === "task" && same(evidence,instrument)))) {
        await handoff({action,instrument,evidence:mode === "task" ? evidence : null,isCurrent:current});
      } else if (["bind","cockpit"].includes(action)) {
        const plan = localPlans().find(p=>p.id === id);
        if (!plan || (action === "bind" && (!same(evidence,instrument) || !same(task,instrument)))) throw Error("只能操作已核对的同市场、同标的计划。");
        await handoff({action,instrument,plan,evidence:action === "bind" ? evidence : null,isCurrent:current});
      }
      if (current()) message("");
    } catch (err) {
      if (current()) message((err.code ? err.code + " · " : "") + (err.message || "操作失败") + (creating ? " 未自动重试；再次提交前先在任务中心核对。" : ""),true);
    } finally {
      if (current()) {
        busy = false; draw();
        if (focusSnapshot) Array.from(root.querySelectorAll("[data-frozen-id]")).find(el=>el.dataset.frozenId === focusSnapshot)?.focus();
      }
    }
  }
  root.addEventListener("click", event => {
    const b = event.target.closest("[data-v5]");
    if (b && !b.disabled && root.contains(b)) { event.stopPropagation(); void act(b.dataset.v5,b.dataset.id); }
  });
  root.addEventListener("submit", event => {
    const f = event.target;
    if (f.dataset.research && root.contains(f)) { event.preventDefault(); event.stopPropagation(); void act(f.dataset.research,"",new FormData(f)); }
  });
  draw();
  return { leave() { alive = false; epoch++; } };
};
