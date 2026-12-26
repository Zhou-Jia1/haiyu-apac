"use strict";
// The center owns a separate DOM root. Only explicit sync/verify events may POST.
window.createMarketDataCenter = function createMarketDataCenter({ root, api, esc, handoff }) {
  const limit = 50;
  const markets = { fusion: "全部市场", cn: "沪深 A 股", hk: "香港", jp: "日本", kr: "韩国" };
  const origins = { seed: "内置样本", verified: "来源已核验", demo: "演示样本" };
  const freshLabels = { FRESH: "新鲜 · 60 秒内", STALE: "陈旧快照", DEMO: "演示数据" };
  const basisLabel = (basis) => ({ "demo-synthetic": "演示生成 · 非真实行情", "provider-ohlc": "供应商 OHLC · 未声明复权", unknown: "未知 · 未声明复权" })[basis] || basis;
  const get = (name, params) => api("/api/market-data/" + name + "?" + new URLSearchParams(params));
  const slot = (selector) => root.querySelector(selector);
  const time = (value) => {
    if (value == null) return "未知";
    const d = new Date(value);
    return Number.isFinite(d.getTime()) ? d.toLocaleString("zh-CN", { hour12: false, timeZoneName: "short" }) : "未知";
  };
  const price = (v) => v == null || !Number.isFinite(v) ? "未知" : v.toLocaleString("zh-CN", { maximumFractionDigits: 8 });
  const fact = (label, value) => `<div><dt>${esc(label)}</dt><dd>${esc(value ?? "未知")}</dd></div>`;
  const advice = (code = "") => {
    if (/DISK|STORAGE|DATABASE|SQLITE/.test(code)) return "请检查本机数据目录与磁盘空间，再手动重试。";
    if (/SYMBOL|INSTRUMENT|IDENTITY|CURRENCY|NOT_FOUND/.test(code)) return "请核对市场、证券代码与交易所后缀。";
    if (/TIMEOUT|NETWORK|OFFLINE/.test(code)) return "请检查网络，恢复后手动重试。";
    return "请稍后手动重试。";
  };
  const issue = (e) => `${e.code ? esc(e.code) + " · " : ""}${esc(e.message || "请求失败")} ${advice(e.code)}`;
  const attempt = (a) => a ? `<p class="md-attempt">最近成功同步：${a.lastSuccessAt != null ? esc(time(a.lastSuccessAt)) : "暂无"}</p><p class="md-attempt${a.ok ? "" : " md-warning"}">最近尝试：${esc(time(a.at))} · ${a.ok ? "成功" : "失败 · " + issue(a)}</p>` : '<p class="md-attempt">暂无同步尝试记录</p>';
  const same = (a, b) => a && b && a.mode === b.mode && a.symbol === b.symbol;
  let mode, dataMode, query = "", offset = 0, items = [], total = 0, selected = null, snapshot = null;
  let listVersion = 0, detailVersion = 0, active = false, ready = false, pending = false;
  let desk = null;
  function detachDesk() { desk?.leave(); desk = null; }
  function attachDesk(instrument) {
    const frame = slot("#instrumentDesk");
    if (frame && window.createInstrumentDesk) {
      const v = detailVersion;
      const scopedApi = (url, options) => api(url, {...options, selectionCurrent: () => isCurrent(v)});
      desk = window.createInstrumentDesk({ root: frame, instrument, api:scopedApi, esc, handoff, dataMode });
    }
  }
  const identity = (i) => `data-mode="${esc(i.mode)}" data-symbol="${esc(i.symbol)}"`;
  const isCurrent = (v) => active && detailVersion === v;
  function leave() {
    detachDesk();
    active = false;
    ready = false;
    pending = false;
    listVersion++;
    detailVersion++;
  }
  function rows() {
    if (!items.length) {
      const verify = mode === "fusion"
        ? '<p class="muted">验证新证券前，请先选择上方的具体市场。</p>'
        : `<form id="mdVerify" class="md-verify"><label for="mdSymbol">在${esc(markets[mode])}核验股票代码</label><div class="md-input-row"><input id="mdSymbol" name="symbol" maxlength="32" required placeholder="输入证券代码" value="${esc(query)}"><button type="submit" class="button secondary" ${pending ? "disabled" : ""}>验证并加入</button></div><small>手动查询行情源。成功后只加入本地目录。</small></form>`;
      return `<div class="panel-body"><p>本地目录无匹配结果（0 条）</p>${verify}</div>`;
    }
    return `<p class="md-count">匹配 ${esc(total)} 条 · 显示 ${offset + 1}–${offset + items.length}</p>
      <ul class="md-list">${items.map((i) => `<li><button type="button" data-md-action="select" ${identity(i)} aria-pressed="${Boolean(same(i, selected))}"><span><strong>${esc(i.name || i.symbol)}</strong><small>${esc(markets[i.mode])} · ${esc(i.symbol)} · ${esc(i.exchange)}</small></span><small>${esc(origins[i.origin] || i.origin)}</small></button></li>`).join("")}</ul>
      <nav class="md-pages" aria-label="证券目录分页"><button class="button secondary small" data-md-action="previous" ${offset === 0 ? "disabled" : ""}>上一页</button><button class="button secondary small" data-md-action="next" ${offset + items.length >= total ? "disabled" : ""}>下一页</button></nav>`;
  }
  function refreshFreshness() {
    const q = snapshot?.quote;
    if (!active || q?.freshness !== "FRESH" || Date.now() - new Date(q.capturedAt).getTime() <= 60000) return;
    const node = slot("#mdFreshness");
    if (node && node.textContent !== freshLabels.STALE) node.textContent = freshLabels.STALE;
  }
  function renderDetail(note = "") {
    detachDesk();
    const el = slot("#mdDetail");
    if (!selected) {
      el.innerHTML = `${note}<div class="panel-body muted">选择目录中的股票，查看本地快照。<div id="instrumentDesk"></div></div>`;
      attachDesk(null);
      return;
    }
    const i = selected, q = snapshot?.quote, h = snapshot?.history, attempts = snapshot?.attempts || {};
    const syncButton = (kind, label) => `<button type="button" class="button secondary small" data-md-action="sync" data-kind="${kind}" ${identity(i)} ${pending ? "disabled" : ""}>${label}</button>`;
    const section = (title, action, body) => `<section class="md-block"><header><h3>${title}</h3>${action}</header>${body}</section>`;
    const sourceSymbol = (value) => value.returnedProviderSymbol ? fact("来源实际返回代码", value.returnedProviderSymbol) : "";
    const quoteBody = q
      ? `<p class="md-price">${price(q.price)} <small>${esc(q.currency)}</small></p><dl class="md-facts">${fact("行情来源", q.source)}${sourceSymbol(q)}<div><dt>当前新鲜度</dt><dd id="mdFreshness">${esc(freshLabels[q.freshness] || "未知")}</dd></div>${fact("供应商原始时间", time(q.capturedAt))}${fact("快照接收时间", time(q.receivedAt))}</dl>`
      : '<p class="muted">无可用数据 · 尚无成功报价。</p>';
    const historyBody = h
      ? `<dl class="md-facts">${fact("交易日覆盖", h.startDate + " 至 " + h.endDate)}${fact("日线条数", h.count)}${fact("来源 / 周期", h.source + " / " + h.interval)}${sourceSymbol(h)}${fact("价格口径", basisLabel(h.priceBasis))}${fact("成交量未知", h.missingVolumeCount + " 条")}${fact("快照接收时间", time(h.receivedAt))}${fact("快照标识", h.id)}</dl><div class="table-scroll md-bars" tabindex="0" aria-label="历史日线表，可滚动"><table><caption>交易所本地日期 · 最近交易日在前</caption><thead><tr><th>日期</th><th>开</th><th>高</th><th>低</th><th>收</th><th>成交量</th></tr></thead><tbody>${[...h.bars].reverse().map((b) => `<tr><th scope="row">${esc(b.date)}</th>${[b.open, b.high, b.low, b.close, b.volume].map((x) => `<td>${price(x)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
      : '<p class="muted">无可用数据 · 尚无成功日线快照。</p>';
    el.innerHTML = `<div class="panel-header"><div><small>标的详情 · ${esc(origins[i.origin] || i.origin)}</small><h2>${esc(i.name || i.symbol)} <span class="md-symbol">${esc(i.symbol)}</span></h2></div></div>
      <div class="panel-body"><p class="muted">${esc(markets[i.mode])} / ${esc(i.exchange)} · 股票 · ${esc(i.currency)} · 供应商代码 ${esc(i.providerSymbol)}</p>${note}
      <div id="instrumentDesk"></div>
      ${section("上次同步的报价", syncButton("quote", "同步报价"), quoteBody + attempt(attempts.quote))}
      ${section("本地日线快照", syncButton("history", "同步日线"), historyBody + attempt(attempts.history))}
      <p class="md-footnote">仅供研究，不是实时推送或模拟成交凭证。没有可靠交易日历时，不推断停牌或缺失交易日。</p></div>`;
    if (!pending) attachDesk(i);
    refreshFreshness();
  }
  async function select(i) {
    detachDesk();
    const v = ++detailVersion;
    selected = i; snapshot = null; pending = false;
    slot("#mdCatalog").innerHTML = rows();
    slot("#mdDetail").innerHTML = '<p class="panel-body muted">正在读取所选标的的本地快照…</p>';
    try {
      const value = await get("detail", { mode: i.mode, symbol: i.symbol });
      if (!isCurrent(v)) return;
      if (!same(i, value.instrument)) throw Error("返回的证券身份不匹配，请刷新目录。");
      snapshot = value; renderDetail();
    } catch (e) {
      if (isCurrent(v)) slot("#mdDetail").innerHTML = `<div class="panel-body" role="alert">本地详情读取失败：${issue(e)}</div>`;
    }
  }
  async function list() {
    detachDesk();
    const v = ++listVersion;
    ++detailVersion; snapshot = null; items = []; ready = false; pending = false;
    slot("#mdCatalog").innerHTML = '<p class="panel-body muted">正在读取本地目录…</p>';
    slot("#mdDetail").innerHTML = '<p class="panel-body muted">等待本地目录…</p>';
    try {
      const page = await get("catalog", { mode, q: query, limit, offset });
      if (!active || listVersion !== v) return;
      items = page.items; total = page.total; offset = page.offset; ready = true;
      const match = items.find((i) => same(i, selected)) || items[0];
      if (match) return select(match);
      selected = null;
      slot("#mdCatalog").innerHTML = rows(); renderDetail();
    } catch (e) {
      if (active && listVersion === v) {
        selected = null;
        slot("#mdCatalog").innerHTML = `<div class="panel-body" role="alert">本地目录读取失败：${issue(e)}</div>`;
        renderDetail();
      }
    }
  }
  async function enter(nextMode, sourceMode) {
    if (nextMode !== mode) { query = ""; offset = 0; selected = null; }
    active = true; mode = nextMode; dataMode = sourceMode;
    root.innerHTML = `<div class="md-context"><strong>${dataMode === "demo" ? "DEMO · 演示库" : "LIVE · 真实源本地库"}</strong> 浏览只读本地记录。同步、核验和研究任务均需手动启动。</div>
      <div class="md-layout"><section class="panel"><div class="panel-header"><div><small>证券目录 · ${esc(markets[mode])}</small><h2>查找标的</h2></div></div>
      <form class="md-search" id="mdSearch"><label for="mdQuery">名称、代码或已有别名</label><div class="md-input-row"><input id="mdQuery" name="q" maxlength="100" type="search" value="${esc(query)}" placeholder="例如：腾讯、00700"><button class="button secondary" type="submit">搜索</button></div><small>内置样本与已加入的证券，不代表全市场覆盖。</small></form><div id="mdCatalog"></div></section>
      <section id="mdDetail" class="panel" aria-label="所选证券的研究数据"></section></div>`;
    return list();
  }
  async function write(action, data) {
    if (pending) return;
    const v = ++detailVersion;
    pending = true;
    if (action === "sync") renderDetail('<p role="status">正在手动同步…</p>');
    else { slot("#mdCatalog").innerHTML = rows(); slot("#mdDetail").innerHTML = '<p class="panel-body" role="status">正在向来源核验股票身份与币种…</p>'; }
    try {
      const value = await api("/api/market-data/" + action, { method: "POST", data, selectionCurrent: () => isCurrent(v) });
      if (!isCurrent(v)) return;
      if (value.instrument?.mode !== data.mode || (action === "sync" && !same(data, value.instrument))) throw Error("返回的证券身份不匹配，请刷新目录。");
      pending = false;
      if (action === "verify") {
        selected = value.instrument; query = selected.symbol; offset = 0;
        await enter(mode, dataMode); return;
      }
      snapshot = value; renderDetail('<p class="md-feedback" role="status">同步成功，已读取本机保存的记录。</p>');
    } catch (e) {
      if (!isCurrent(v)) return;
      let recoveryError;
      try {
        const value = await get("detail", { mode: data.mode, symbol: data.symbol });
        if (!isCurrent(v)) return;
        if (same(value.instrument, data)) { selected = value.instrument; snapshot = value; }
      } catch (readError) { recoveryError = readError; }
      if (!isCurrent(v)) return;
      pending = false;
      slot("#mdCatalog").innerHTML = rows();
      const readNote = recoveryError && action === "sync" ? " 本地详情未能重新读取；下方为刷新前的记录。" : "";
      renderDetail(`<p class="md-warning" role="alert">${action === "verify" ? "验证" : "同步"}失败：${issue(e)}${readNote}</p>`);
    }
  }
  async function action({ mdAction, mode: targetMode, symbol, kind }) {
    if (!active || !ready) return;
    const i = items.find((entry) => same(entry, { mode: targetMode, symbol }));
    if (mdAction === "select" && i) return select(i);
    if (mdAction === "sync" && i && same(selected, i) && snapshot && ["quote", "history"].includes(kind)) return write("sync", { mode: i.mode, symbol: i.symbol, kind });
    if (mdAction === "next" && offset + items.length < total) offset += limit;
    else if (mdAction === "previous" && offset > 0) offset = Math.max(0, offset - limit);
    else return;
    return list();
  }
  async function submit(form) {
    if (!active || !root.contains(form)) return;
    const fields = new FormData(form);
    if (form.id === "mdSearch") {
      query = String(fields.get("q") || "").trim(); offset = 0; return list();
    }
    if (form.id === "mdVerify" && ready && !items.length && mode !== "fusion") {
      const symbol = String(fields.get("symbol") || "").trim();
      if (symbol) return write("verify", { mode, symbol });
    }
  }
  return { enter, leave, action, submit, refreshFreshness };
};
