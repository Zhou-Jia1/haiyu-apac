"use strict";
// Pure presentation for immutable research output. Never interpret model text as markup.
window.createResearchResultView = function createResearchResultView(esc) {
  const num = (n) => typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("zh-CN", { maximumFractionDigits: 6 }) : "未知";
  const pct = (n) => typeof n === "number" && Number.isFinite(n) ? num(n * 100) + "%" : "未知";
  const when = (n) => n != null && Number.isFinite(new Date(n).getTime()) ? new Date(n).toLocaleString("zh-CN", {hour12:false}) : "未知";
  const facts = (pairs) => '<dl class="md-facts">' + pairs.map(([key, val]) => `<div><dt>${esc(key)}</dt><dd>${esc(val ?? "未知")}</dd></div>`).join("") + "</dl>";
  const list = (xs, empty) => xs?.length ? "<ul>" + xs.map(x => "<li>" + esc(x) + "</li>").join("") + "</ul>" : `<p class="muted">${esc(empty)}</p>`;
  const table = (caption, headers, rows) => `<div class="table-scroll v5-table" tabindex="0" aria-label="${esc(caption)}"><table><caption>${esc(caption)}</caption><thead><tr>${headers.map(h => "<th>" + esc(h) + "</th>").join("")}</tr></thead><tbody>${rows.map(row => "<tr>" + row.map(c => "<td>" + esc(c ?? "未知") + "</td>").join("") + "</tr>").join("")}</tbody></table></div>`;
  const refs = (items) => items.length ? '<ul>' + items.map(([label,id]) => `<li>${esc(label)} ${id ? `<button type="button" class="text-button" data-v5="reference" data-id="${esc(id)}">核对引用快照 →</button>` : ""}</li>`).join("") + '</ul>' : '<p class="muted">无引用。</p>';
  function ai(r) {
    const a = r.analysis || {}, u = r.usage, cost = r.cost;
    return `<p class="v5-caution">AI 观点 · 未独立核验，不是交易指令。</p>
      <p class="v5-thesis">${esc(a.summary || "未提供摘要")}</p><p class="form-help">${esc(r.generationStatus === "provider-response" ? "供应商已返回并通过结构校验" : r.generationStatus === "adapter-response" ? "注入适配器返回，不代表真实外部推理" : "生成来源未报告")} · ${esc(r.providerHost || "服务方未知")}</p>
      ${facts([["模型（请求 / 服务方报告）", [r.model || "未知", r.reportedModel || "未知"].join(" / ")],["生成时间", when(r.generatedAt) + (r.generatedAtSource === "provider" ? " · 服务方报告" : " · 本机记录")],["服务方用量（输入 / 输出 / 总 tokens）", u ? [u.inputTokens,u.outputTokens,u.totalTokens].map(num).join(" / ") : "未知"],["服务方费用", cost?.amount != null ? num(cost.amount) + " " + (cost.currency || "币种未知") : "未知"]])}
      <h4>支持理由</h4>${list(a.bullCase, "未提供支持理由")}<h4>反方理由</h4>${list(a.bearCase, "未提供反方理由")}
      <h4>失效条件</h4>${list(a.invalidation, "未提供失效条件")}<h4>缺失事实</h4>${list(r.missingFacts, "未列出；不代表数据完整")}
      <h4>引用的冻结快照</h4>${refs((r.citations || []).map(c => [[c.source, c.snapshotId, c.historyId].filter(Boolean).join(" · "),c.snapshotId]))} `;
  }
  const strategies = { buyHold: "买入持有（基准）", sma: "均线", momentum: "动量" };
  function experiment(r) {
    const m = r.manifest || {}, p = m.params || {}, s = r.stability || {}, pf = r.portfolio || {};
    const equity = pf.equity || [], trades = pf.recentTrades || [], end = equity.at(-1);
    return `<p class="v5-caution">历史回放，不是未来收益或模拟成交记录。</p>
      ${facts([["引擎 / 种子", (r.version || "未知") + " / " + num(p.seed)],["共同日期 / 预热", num(m.commonDays) + " / " + num(m.warmupDays) + " 天"],["回放区间", [m.startDate,m.endDate].map(d=>d||"未知").join(" 至 ")],["单边费用 / 滑点", num(p.feeBps) + " / " + num(p.slippageBps) + " bps"],["币种 / 价格口径", [m.currency,m.priceBasis].map(x=>x||"未知").join(" / ")]])}
      ${table("同一输入和成本下的策略对比", ["策略","窗口","总收益","较基准","最大回撤","交易次数","费用","滑点"], (r.comparison || []).map(x=>[strategies[x.strategy] || x.strategy,x.window ?? "—",pct(x.totalReturn),pct(x.excessReturn),pct(x.maxDrawdown),num(x.trades),num(x.fees),num(x.slippage)]))}
      <h4>参数稳定性</h4><p>${esc(s.description || "仅比较实际测试的参数点。")}</p>
      ${list((s.ranges || []).map(x => "容差内的已测窗口：" + (x.testedWindows || []).join("、")), "没有可报告的稳定区间")}
      <h4>组合回放</h4><p class="form-help">各标的初始等额，取已选策略的中位窗口（偶数时取较小者），不是事后最优参数。</p>${facts([["策略 / 窗口", (strategies[pf.strategy] || pf.strategy || "未知") + " / " + (pf.window ?? "未知")],["初始资金",num(pf.initialCapital)],["期末组合 / 基准", num(end?.value) + " / " + num(end?.benchmark)]])}
      ${table("期末分仓", ["标的","数量","现金","期末价值"], (pf.holdings || []).map(x=>[x.symbol,num(x.units),num(x.cash),num(x.finalValue)]))}
      <details><summary>查看净值与最近成交</summary>${table(pf.chartSampled ? "净值（抽样显示）" : "每日净值",["日期","组合","基准"],equity.map(x=>[x.date,num(x.value),num(x.benchmark)]))}
      ${table("最近成交",["标的","方向","信号日期","成交日期","价格","数量"],trades.map(x=>[x.symbol,x.side,x.signalDate,x.date,num(x.fillPrice),num(x.quantity)]))}</details>
      <h4>输入与限制</h4>${refs((m.snapshots || []).map(x=>[`${x.symbol} · 日线 ${x.historyId || x.snapshotId} · ${x.source || "来源未知"} · 排除 ${num(x.omittedDays)} 天`,x.inputSnapshotId]))}${list(r.limitations, "未提供其他限制")}`;
  }
  function inputs(snapshots) {
    return (snapshots || []).map(s => {
      const i = s.instrument || {}, h = s.history, q = s.quote;
      return `<article class="v5-snapshot" tabindex="-1" data-frozen-id="${esc(s.snapshotId)}"><h4>${esc(i.symbol)} · ${esc(i.name || i.mode)} · ${esc(s.dataMode)}</h4>
        ${facts([["冻结输入 ID",s.snapshotId],["报价 / 币种", q ? num(q.price) + " " + (q.currency || "") : "无报价"],["报价来源 / 原始时间", q ? (q.source || "未知") + " / " + when(q.capturedAt) : "无报价"],["日线快照",h?.id],["日线来源 / 区间",h ? [h.source,h.startDate,h.endDate].join(" · ") : "无日线"]])}
        <details><summary>查看冻结的原始输入（含日线）</summary><pre>${esc(JSON.stringify(s,null,2))}</pre></details></article>`;
    }).join("") || '<p class="muted">此任务未保存输入。</p>';
  }
  return { ai, experiment, inputs, when };
};
