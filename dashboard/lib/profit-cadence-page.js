'use strict';
const reportDesign = require('./profit-report-design');

const offsets = [0,1,2,3,4];
const finite = Number.isFinite;
const dash = '—';
const escape = value => String(value ?? dash).replace(/[&<>"']/g, ch => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
})[ch]);
const decimal = new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2, maximumFractionDigits:2});
const amount = x => finite(x) ? decimal.format(x) : dash;
const count = x => finite(x) ? String(x) : dash;
const pct = x => finite(x) ? amount(x)+'%' : dash;
const ratio = (n,d) => `${count(n)} / ${count(d)}`;
function signed(x, unit = '%') {
  if (!finite(x)) return dash;
  const tone = x < 0 ? 'loss' : x > 0 ? 'gain' : '';
  return `<span class="${tone}">${x > 0 ? '+' : ''}${amount(x)}${unit}</span>`;
}

function overview(pools,target) {
  if (!pools.length) return '<p class="note">未提供长历史样本，以下只列复核窗。</p>';
  const hasTies = pools.some(p=>finite(p.summary.ties));
  const row = (name,render) => `<tr><th scope="row">${name}</th>${pools.map(p =>
    `<td>${render(p.summary,p.windows)}</td>`).join('')}</tr>`;
  return `<section class="overview">
    <h2>跨期结果 <small>每窗 60 个交易日</small></h2>
    <table><thead><tr><th scope="col">固定股票池</th>${pools.map(p =>
      `<th scope="col">${count(p.size)} 只${availability(p)}</th>`).join('')}</tr></thead>
    <tbody>
      ${row('可比窗 / 全部窗',s=>ratio(s.paired,s.total))}
      ${finite(target) ? row('B5 结算达标<small>（'+pct(target)+'）</small>',(s,windows)=>
        ratio(windows.filter(w=>w.comparable && w.B5?.complete && finite(w.B5.returnPct) &&
          w.B5.returnPct+1e-9>=target).length,s.paired)) : ''}
      ${row('费后差中位数<small>（百分点）</small>',s=>s.paired ? signed(s.medianDeltaPct,'') : dash)}
      ${row('B5 跑赢 B',s=>ratio(s.wins,s.paired))}
      ${hasTies ? row('B5 持平 B',s=>ratio(s.ties,s.paired)) + row('其中双方全现金',s=>count(s.cashTies)+' 窗') : ''}
      ${row('B5 盈利',s=>ratio(s.positiveB5,s.paired))}
      ${row('B 盈利',s=>ratio(s.positiveB,s.paired))}
      ${row('B5 最差回撤',s=>pct(s.worstDrawdownB5))}
      ${row('B 最差回撤',s=>pct(s.worstDrawdownB))}
    </tbody></table>
    <p>胜负与盈利只统计可比窗。费后差为 B5 减 B，正差表示跑赢，不等于盈利。</p>
    ${hasTies ? '<p>全现金平局表示两组都未成交，不代表盈利或存在交易机会。</p>' : ''}
  </section>`;
}

function availability(batch) {
  const n = batch.source?.availableSymbols;
  return finite(n) ? `<small>可用 ${n} 只</small>` : '';
}

function status(g) {
  if (!g) return '无数据';
  if (g.state === 'EXITING') return '未清算';
  if (g.complete === false || g.gapCount > 0) return '估值不完整';
  return g.state === 'SETTLED' ? '已清算' : '未确认';
}

function returns(g) {
  if (!g) return dash;
  return signed(g.returnPct) + (g.complete === false ? `<small class="loss">${status(g)}</small>` : '');
}

function exitReason(g) {
  switch (g?.trigger?.reason) {
    case 'TARGET': return '止盈触发';
    case 'LOSS': return '止损触发';
    case 'EXPIRY': return '到期';
    default: return dash;
  }
}

function ledger(w) {
  const rows = [
    ['结算状态',status], ['估值缺口',g=>count(g?.gapCount)],
    ['费后盈亏',g=>signed(g?.pnl,'')], ['费后收益率',returns],
    ['最大回撤',g=>pct(g?.drawdownPct)], ['平均风险敞口',g=>pct(g?.exposurePct)],
    ['累计换手率',g=>pct(g?.turnoverPct)], ['成交笔数',g=>count(g?.fillCount)],
    ['交易费',g=>amount(g?.fees)], ['滑点',g=>amount(g?.slippage)],
    ['平均持有日数',g=>amount(g?.holdingDays)], ['不足 5 日卖出占比',g=>pct(g?.earlySalePct)],
    ['双倍成本收益率',g=>signed(g?.stressReturnPct)],
    ['贡献最大个股',g=>escape(g?.topSymbol)], ['该股贡献',g=>signed(g?.topPnl,'')],
    ['其余合计',g=>signed(g?.restPnl,'')],
    ['退出原因',exitReason], ['触发依据收盘日',g=>escape(g?.trigger?.date)],
    ['退出决策日',g=>escape(g?.trigger?.day)], ['清算日',g=>escape(g?.settledOn)],
  ];
  return `<table><caption>主动组合明细 · 金额单位为港元</caption>
    <thead><tr><th scope="col">指标</th><th scope="col">B 每日</th><th scope="col">B5 主相位</th></tr></thead>
    <tbody>${rows.map(([name,render]) => `<tr><th scope="row">${name}</th>
      <td>${render(w.B)}</td><td>${render(w.B5)}</td></tr>`).join('')}</tbody></table>`;
}

function phases(w) {
  return `<table><caption>五日调仓 · 改变首次调仓日</caption>
    <thead><tr><th scope="col">起始偏移</th><th scope="col">费后收益率</th><th scope="col">状态</th></tr></thead>
    <tbody>${offsets.map(i=>{
      const g = i === 0 ? w.B5 : w.phases?.[i];
      return `<tr><th scope="row">${i === 0 ? '0 · 主相位' : '偏移 '+i}</th>
        <td>${signed(g?.returnPct)}</td><td>${status(g)}</td></tr>`;
    }).join('')}</tbody></table>`;
}

function forecast(f) {
  if (!f?.n) return '<p>五日预测无有效样本。</p>';
  return `<dl>
    <div><dt>有效样本</dt><dd>${count(f.n)}</dd></div>
    <div><dt>平均绝对误差</dt><dd>${pct(f.maePct)}</dd></div>
    <div><dt>Brier 分数</dt><dd>${finite(f.brier) ? f.brier.toFixed(4) : dash}</dd></div>
    <div><dt>恒报 50% 基准</dt><dd>0.2500</dd></div>
  </dl>`;
}

function observation(w) {
  const paired = w.comparable && finite(w.deltaPct);
  const caveat = paired && w.deltaPct > 0 && w.B5?.returnPct < 0 ? '跑赢 B，仍亏损' : '';
  const cash = paired && w.B?.fillCount === 0 && w.B5?.fillCount === 0 ? '本窗双方均未成交，全现金持平。' : '';
  const signals = finite(w.signalDays) ? ' · 有效信号日 '+w.signalDays : '';
  const cell = (label,value) => `<span><small>${label}</small><b>${value}</b></span>`;
  return `<details class="window">
    <summary>
      <span class="line">
        <span class="period">${escape(w.start)} 至 ${escape(w.end)}<small>${count(w.days)} 个决策交易日${signals}</small></span>
        ${cell('B 每日',returns(w.B))}${cell('B5 五日',returns(w.B5))}
        ${cell('差 · 百分点',paired ? signed(w.deltaPct,'') : '不可比')}
        ${cell('C 等权',returns(w.C))}${cell('D 02800',returns(w.D))}
        <span class="toggle">明细</span>
      </span>
      ${[caveat,cash,...(w.issues || [])].filter(Boolean).map(issue=>`<span class="warning">${escape(issue)}</span>`).join('')}
    </summary>
    <div class="audit">
      <div>${ledger(w)}</div>
      <div>${phases(w)}
        <h3>五日预测误差</h3>${forecast(w.forecast)}
        <p>两组共用预测。Brier 分数衡量费后盈利概率的预测误差，越低越好。只计窗内已知五日结果的样本，相邻样本重叠，并不独立。</p>
        <p>共同估值截止：${escape(w.asOf)}。持有日数按交易日计算，先进先出匹配成交，按买入开盘金额加权。不足 5 日卖出占比也按金额计。</p>
        <p>双倍成本同时加倍交易费与滑点。单股贡献是原组合的盈亏拆分，不是剔除该股后的重跑结果。</p>
      </div>
    </div>
  </details>`;
}

function gaps(source) {
  const columns = [['errors','未取得行情'],['missing','缺失交易日'],['quarantine','异常行隔离'],['offCalendar','日历外记录']];
  return columns.map(([key,label])=>{
    const entries = Object.entries(source[key] || {});
    if (!entries.length) return '';
    const counts = entries.map(([symbol,value])=>{
      if (Array.isArray(value)) return escape(symbol)+'（'+value.length+' 日）';
      const reason = value === 'INVALID_INSTRUMENT' ? '证券类别未通过校验，' : '';
      return escape(symbol)+'（'+reason+escape(value)+'）';
    });
    return `<p class="warning">${label}：${counts.join('、')}</p>`;
  }).join('');
}

function sample(batch) {
  const {source = {},symbols,digest,windows = []} = batch;
  return `<p>${escape(source.name)} · ${escape(source.start)} 至 ${escape(source.end)} · 行情覆盖率 ${finite(source.coverage) ? pct(source.coverage*100) : dash}</p>
    ${batch.matchesOriginal === false ? '<p class="warning">行情与原批次校验值不一致，不能视为同批复现。</p>' : ''}
    ${batch.matchesOriginal === true ? '<p>行情校验值与原批次一致。</p>' : ''}
    ${(source.notes || []).map(note=>`<p class="note">${escape(note)}</p>`).join('')}
    ${gaps(source)}
    ${windows.map(observation).join('') || '<p class="warning">本批次没有完整窗口。</p>'}
    <details class="source"><summary>行情批次与校验值</summary>
      ${symbols?.length ? `<p>股票池：${symbols.map(escape).join('、')}</p>` : ''}
      <p>SHA-256：<code>${escape(digest)}</code></p>
    </details>`;
}

function pool(batch) {
  const s = batch.summary;
  return `<section>
    <h2>${count(batch.size)} 只股票 ${availability(batch)}<small>可比 ${ratio(s.paired,s.total)} 窗</small></h2>
    <p>各相位跑赢 B 的窗口数 / 该相位可比窗口数</p>
    <dl class="strip">${offsets.map(i=>`<div><dt>${i===0 ? '主相位' : '偏移 '+i}</dt>
      <dd>${ratio(s.phaseWins?.[i],s.phasePaired?.[i])}</dd></div>`).join('')}</dl>
    <p>尾部余 ${count(batch.tailDays)} 个交易日，不计入胜负。偏移按交易日计，不按结果改选相位。</p>
    ${sample(batch)}
  </section>`;
}

function reportPage(data) {
  const {version,asOf,short,pools = [],policy:p} = data;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>每日与五日调仓对照 · 港股模拟研究</title>
  <style>${css}
${reportDesign.reading}</style>
</head>
<body class="report-cadence">
${reportDesign.mast}
<main>
  <header>
    <div class="mast">港股模拟研究 · V${escape(version)}<span>数据截至 ${escape(asOf)}</span></div>
    <h1>每日调仓与五日调仓</h1>
    <p>B 每日调仓，B5 从首日开始每五个交易日调仓（主相位）。两组每天都检查风险和退出条件，五日调仓不保证持有满 5 日。</p>
    <p>本实验使用本地量化预测，未调用大模型，不能证明 AI 带来额外收益。每窗独立起算，不复利，不改变原策略。</p>
  </header>
  ${overview(pools,p.targetPct)}
  <section>
    <h2>${short ? '原批次复核 <small>固定 12 只</small>' : '各组读法'}</h2>
    <p>各组列示费后收益率。C 等权持有，D 持有跟踪基金 02800，不参与选股。缺价不插值，未清算或估值不完整的结果只供描述。缺失值用“—”表示。</p>
    ${short ? sample(short) : ''}
  </section>
  ${pools.length ? `<aside><h2>长历史复验</h2>
    <p>前 90 个交易日预热。此后每窗 60 个决策交易日，另留 5 日确认清算，窗口互不重叠。每窗重建组合，训练继续向前滚动。</p>
    <p>股票池按固定名单回看，并非当时成分。部分 2026 年行情已在原批次查看，不是独立盲测。</p></aside>` : ''}
  ${pools.map(pool).join('')}
  <footer>
    <h2>模拟口径</h2>
    <p>每组起始本金 ${amount(p.capital)} 港元，交易费 ${count(p.feeBps)} 个基点，滑点 ${count(p.slippageBps)} 个基点。止盈目标 ${pct(p.targetPct)}，亏损线 ${pct(p.lossPct)}。触线后仍需等待实际模拟成交，最终收益可能越过阈值。</p>
    <p>有效信号日指到期前具备足够量化输入的决策日，并不保证出现买入机会或成交。</p>
    <p>仅供历史研究，未计分红。历史表现不代表未来收益。</p>
  </footer>
</main>
</body>
</html>`.replace(/[ \t]+$/gm,'');
}

const css = `
:root {--ink:#132842;--muted:#4d647e;--paper:#fff;--wash:#f1f5f8;--up:#006b63;--down:#a33345;
  --mono:Consolas,"Cascadia Mono",monospace;--rule:1px solid #d2dfe9}
* {box-sizing:border-box}
body {margin:0;background:var(--wash);color:var(--ink);font:15px/1.65 "Segoe UI","Microsoft YaHei",sans-serif;
  font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main {max-width:1080px;margin:auto;background:var(--paper)}
header,section,aside,footer {padding:24px clamp(14px,4vw,48px)}
header {background:var(--ink);color:var(--paper)}
.mast,h2 {display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:4px 12px}
.mast {font-size:14px;letter-spacing:.04em}
h1,h2,h3,p,dl {margin:0}
h1 {font:700 clamp(26px,4vw,40px)/1.3 "Microsoft YaHei UI",sans-serif;margin:12px 0}
h2 {font-size:22px}
h3,caption {font-size:16px;text-align:left;font-weight:650;padding:10px 0}
p {margin:6px 0}
section,footer {border-bottom:var(--rule)}
section p,footer p,.note,.source {font-size:14px;color:var(--muted)}
small {font:400 13px/1.5 "Segoe UI","Microsoft YaHei",sans-serif;color:var(--muted)}
table {border-collapse:collapse;width:100%;table-layout:fixed;text-align:right}
th,td {padding:6px 9px;border-bottom:var(--rule)}
th {font-size:14px;font-weight:500}
th:first-child {text-align:left;width:38%}
thead,aside,footer,.strip {background:var(--wash)}
td,dd,.line b {font:600 15px/1.5 var(--mono)}
.overview table {margin:12px 0}
.overview thead small {display:block}
.overview tbody tr:nth-child(2) td {font-size:22px}
.loss,.warning {color:var(--down)}
.gain {color:var(--up)}
dl {display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:8px 0 14px}
dt {font-size:13px;color:var(--muted)}
dd {margin:0}
.strip {grid-template-columns:repeat(5,1fr);text-align:center;gap:0}
.strip div {padding:10px 0;border-left:var(--rule)}
.strip div:first-child {border-left:0;border-top:3px solid var(--up);padding-top:7px}
.strip div:first-child dt,.strip div:first-child dd {color:var(--up);font-weight:700}
.window {border-top:var(--rule)}
summary {cursor:pointer;padding:12px 0}
summary:focus-visible {outline:2px solid var(--up);outline-offset:2px}
summary:hover,.window[open]>summary {background:var(--wash)}
.window>summary {list-style:none}
.window>summary::-webkit-details-marker {display:none}
.line {display:grid;align-items:center;grid-template-columns:2.5fr repeat(5,1fr) auto;gap:9px;text-align:right}
.period {text-align:left;font-weight:600}
.line small {display:block}
.toggle {color:var(--up);font-size:14px;text-align:right}
.toggle:after {content:" ＋"}
[open]>summary .toggle:after {content:" －"}
.warning {display:block;font-size:14px;margin-top:4px}
.audit {display:grid;grid-template-columns:1.1fr 1fr;gap:4%;padding:8px 0 20px}
.audit>div {min-width:0}
.source {border-top:var(--rule)}
.source summary {color:var(--up)}
@media screen and (max-width:820px) {
  .line {grid-template-columns:repeat(3,minmax(0,1fr));text-align:left}
  .period {grid-column:1/-1}
  .audit {grid-template-columns:100%;gap:12px}
}
@media screen and (max-width:520px) {
  body {font-size:14px}
  section,header,footer,aside {padding-block:18px}
  h2 {font-size:19px}
  th,td {padding:6px 3px;font-size:13px}
  .overview small {display:block}
  .overview tbody tr:nth-child(2) td {font-size:18px}
  .strip dd {font-size:12px;letter-spacing:-.4px}
}
@media print {
  @page {margin:12mm}
  :root {--muted:#333;--ink:#111}
  body,header,aside,footer,thead,.strip,.window[open]>summary {background:white;color:black}
  body,th,td,dt,dd,.line b,small,.mast,section p,footer p,.source,.warning {font-size:9pt}
  main {max-width:none}
  header,section,aside,footer,summary {padding:6pt 0}
  h1 {font-size:18pt}
  h2 {font-size:14pt}
  h2,h3,caption,summary {break-after:avoid}
  details,.overview,.strip {break-inside:avoid}
  details::details-content {content-visibility:visible;display:block}
  summary {list-style:none}
  .toggle {display:none}
  .line {grid-template-columns:2.5fr repeat(5,1fr);gap:4px}
  th,td {padding:3pt}
  .audit {gap:2%;padding:0}
}`;

module.exports = {reportPage};
