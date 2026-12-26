'use strict';
const reportDesign = require('./profit-report-design');

const dash = '—';
const finite = Number.isFinite;
const escape = value => String(value ?? dash).replace(/[&<>"']/g, ch => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
})[ch]);
const decimal = new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2, maximumFractionDigits:2});
const amount = n => finite(n) ? decimal.format(n) : dash;
const pct = n => finite(n) ? amount(n)+'%' : dash;
const count = n => finite(n) ? String(n) : dash;
const ratio = (n,d) => finite(n) && finite(d) && d>0 ? n+' / '+d : dash;
function signed(n,unit='%') {
  if (!finite(n)) return dash;
  const tone = n>0 ? 'gain' : n<0 ? 'loss' : '';
  const value = n && Math.abs(n)<0.005 ? n.toPrecision(2) : amount(n);
  return `<span class="${tone}">${n>0 ? '+' : ''}${value}${unit}</span>`;
}
const cash = n => signed(finite(n) && Math.abs(n)<0.005 ? 0 : n,'');

const names = new Map([
  ['L0','原版'], ['L1','选股排序'], ['L2','市场状态'], ['L3','策略权重'], ['L4','波动控仓'],
  ['C','等权'], ['D','02800'],
]);
const name = id => escape(id)+' '+(names.get(id) || '');
const cell = (key,value) => `<span><small>${key}</small><b>${value}</b></span>`;
const warning = text => `<span class="warning">${escape(text)}</span>`;

function metrics(c) {
  const rows = [
    ['费后收益中位数',m=>signed(m.medianReturnPct)],
    ['费后盈利',m=>ratio(m.positive,c.paired)],
    ['结算达标',m=>ratio(m.met,c.paired)],
    ['最差回撤',m=>pct(m.worstDrawdownPct)],
    ['双倍成本盈利',m=>ratio(m.stressPositive,m.stressPaired)],
  ];
  return `<table class="metrics"><thead><tr><th scope="col">同窗对比</th>
    <th scope="col">${name(c.from)}</th><th scope="col">${name(c.to)}</th></tr></thead>
    <tbody>${rows.map(([key,format])=>`<tr><th scope="row">${key}</th>
      <td>${format(c.base || {})}</td><td>${format(c.candidate || {})}</td></tr>`).join('')}</tbody></table>`;
}

function score(c) {
  if (!(c.paired>0)) return '<span class="warning">无可比窗口</span>';
  return `<span class="score">${count(c.wins)} 胜 · ${count(c.ties)} 平 · ${count(c.losses)} 负
    <small>现金平局 ${count(c.cashTies)} 窗</small></span>`;
}

function mainComparison(pool) {
  const {main:c,total,common} = pool.summary;
  const bar = [c.wins,c.ties,c.losses].map(n=>`<i style="flex:${finite(n) ? n : 0}"></i>`).join('');
  return `<div class="main">
    <h3>${count(pool.size)} 只股票 <small>可用 ${count(pool.source?.availableSymbols)} 只 · 行情覆盖率 ${pct(pool.source?.coverage*100)}</small></h3>
    <p>主比较可比 ${ratio(c.paired,total)} 窗 · 五组共同可比 ${ratio(common,total)} 窗</p>
    ${c.paired>0 ? `<div class="result">
      <span><small>费后收益差中位数</small><strong>${signed(c.medianDeltaPct,'')}</strong> 个百分点</span>
      ${score(c)}</div><div class="bar" aria-hidden="true">${bar}</div>${metrics(c)}` : score(c)}
    ${pool.matchesOriginal===false ? warning('行情与 V6.1 校验值不一致，不能视作同批复现。') : ''}
  </div>`;
}

function step(c,total) {
  return `<details class="step"><summary><span class="line">
    ${cell(names.get(c.to) || '相邻层',escape(c.to)+' − '+escape(c.from))}
    ${cell('可比窗 / 全部窗',ratio(c.paired,total))}
    ${cell('差中位数 · 百分点',c.paired>0 ? signed(c.medianDeltaPct,'') : dash)}
    ${score(c)}<span class="toggle">指标</span></span></summary>
    ${c.paired>0 ? metrics(c) : '<p>两组没有共同可用的窗口，不比较收益。</p>'}</details>`;
}

function status(g) {
  if (!g) return '无数据';
  if (g.state==='EXITING') return '未清算';
  if (g.gapCount>0 || g.complete===false) return '估值不完整';
  if (g.signalDays===0) return '无信号';
  return g.state==='SETTLED' ? '已清算' : '未确认';
}

function audit(groups) {
  // Put the primary pair next to the pinned row headings on narrow screens.
  const ids = ['L0','L4','L1','L2','L3','C','D'];
  const reasons = new Map([['TARGET','止盈触发'],['LOSS','止损触发'],['EXPIRY','到期']]);
  const rows = [
    ['结算与信号',status], ['有效信号日',g=>count(g?.signalDays)],
    ['成交或估值缺口',g=>count(g?.gapCount)],
    ['费后盈亏',g=>cash(g?.pnl)], ['费后收益率',g=>signed(g?.returnPct)],
    ['最大回撤',g=>pct(g?.drawdownPct)], ['平均风险敞口',g=>pct(g?.exposurePct)],
    ['累计换手率',g=>pct(g?.turnoverPct)], ['成交笔数',g=>count(g?.fillCount)],
    ['交易费',g=>amount(g?.fees)], ['滑点',g=>amount(g?.slippage)],
    ['双倍成本收益率',g=>signed(g?.stressReturnPct)],
    ['贡献最大个股',g=>escape(g?.topSymbol)], ['该股贡献',g=>cash(g?.topPnl)],
    ['其余合计',g=>cash(g?.restPnl)],
    ['平均持有日数',g=>amount(g?.holdingDays)], ['不足 5 日卖出占比',g=>pct(g?.earlySalePct)],
    ['退出原因',g=>reasons.get(g?.trigger?.reason) || dash],
    ['触发依据收盘日',g=>escape(g?.trigger?.date)], ['退出决策日',g=>escape(g?.trigger?.day)],
    ['清算日',g=>escape(g?.settledOn)],
  ];
  return `<p class="hint">左右滑动表格可查看其余各组。</p>
    <div class="ledger" role="region" aria-label="各组账本" tabindex="0">
    <table><thead><tr><th scope="col">金额单位：港元</th>
      ${ids.map(id=>`<th scope="col">${name(id)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(([key,format])=>`<tr><th scope="row">${key}</th>
        ${ids.map(id=>`<td>${format(groups[id])}</td>`).join('')}</tr>`).join('')}</tbody>
    </table></div>`;
}

function idleReasons(idle) {
  if (!idle) return '';
  const causes = [
    ['insufficient','状态不足'], ['highRisk','高风险'], ['noWeight','无正权重'],
    ['noForecast','无过线预测'], ['proposed','有目标但无成交'], ['other','其他'],
  ];
  const rows = ['L0','L4'].filter(id=>idle[id]).map(id=>{
    const counts = idle[id];
    const items = causes.filter(([key])=>finite(counts[key]) && counts[key]>0)
      .map(([key,label])=>label+' '+counts[key]+' 次');
    return `<p><b>${name(id)}</b>：${items.join('，') || dash}</p>`;
  });
  return rows.length ? `<div class="idle"><b>零成交原因</b> · 按普通调仓日统计，每日只计一项。
    ${rows.join('')}</div>` : '';
}

function observation(w) {
  const {L0,L4,C,D} = w.groups;
  const paired = w.comparable && finite(w.deltaPct);
  const net = g => signed(g?.returnPct) + (g && (g.usable===false || g.complete===false)
    ? `<small class="loss">${status(g)}</small>` : '');
  const notes = [...(w.issues || [])];
  if (paired && L0.fillCount===0 && L4.fillCount===0) notes.unshift('L0 与 L4 双方均未成交，全现金持平。');
  if (paired && w.deltaPct>0 && L4.returnPct<0) notes.unshift('L4 跑赢 L0，仍亏损。');
  return `<details class="window"><summary>
    <span class="line">
      <span class="dates">${escape(w.start)} 至 ${escape(w.end)}<small>${count(w.days)} 个决策交易日</small></span>
      ${cell('L0 原版',net(L0))}${cell('L4 完整版',net(L4))}
      ${cell('差 · 百分点',paired ? signed(w.deltaPct,'') : '不可比')}
      ${cell('C 等权',net(C))}${cell('D 02800',net(D))}
      <span class="toggle">账本</span>
    </span>${notes.map(warning).join('')}</summary>
    <p>共同估值截止 ${escape(w.asOf)}。未清算或缺价的数值只供描述，个股贡献为组合盈亏拆分。</p>
    ${audit(w.groups)}${idleReasons(w.idle)}</details>`;
}

function sample(pool) {
  const {source:s={},symbols=[],digest} = pool;
  const rejected = Object.entries(s.errors || {}).map(([symbol,reason])=>{
    const detail = reason==='INVALID_INSTRUMENT' ? '证券类别未通过校验，' : '';
    return escape(symbol)+'（'+detail+escape(reason)+'）';
  });
  const gaps = [['missing','缺失交易日'],['quarantine','异常行隔离'],['offCalendar','日历外记录']];
  return `${rejected.length ? `<p class="warning">拒收或未取得行情，不递补：${rejected.join('、')}</p>` : ''}
    <details class="source"><summary>行情来源、缺失日期与校验值</summary>
    <p>${escape(s.name)} · ${escape(s.start)} 至 ${escape(s.end)}</p>
    <p>固定名单：${symbols.map(escape).join('、') || dash}</p>
    ${(s.notes || []).map(note=>`<p>${escape(note)}</p>`).join('')}
    ${gaps.map(([key,label])=>{
      const entries = Object.entries(s[key] || {});
      if (!entries.length) return '';
      return `<h4>${label}</h4>${entries.map(([symbol,days])=>{
        const edge = [days.includes(s.start) && '首日',days.includes(s.end) && '末日'].filter(Boolean);
        return `<p><b>${escape(symbol)}</b> · ${days.length} 日${edge.length ? '（含'+edge.join('、')+'）' : ''}：${days.map(escape).join('、')}</p>`;
      }).join('')}`;
    }).join('')}
    ${pool.matchesOriginal===true ? '<p>行情校验值与 V6.1 一致。</p>' : ''}
    <p>SHA-256：<code>${escape(digest)}</code></p></details>`;
}

function auditPool(pool) {
  const {summary,windows=[]} = pool;
  return `<article class="pool">
    <h3>${count(pool.size)} 只股票 · 逐层对照 <small>尾部余 ${count(pool.tailDays)} 个交易日，不计入比较</small></h3>
    ${sample(pool)}
    <p>各层仅与上一层比较。胜平负看本层相对上一层的费后收益差，展开可核对双方表现。</p>
    ${summary.steps.map(c=>step(c,summary.total)).join('')}
    <h4>逐窗费后收益率 <small>C 等权、D 盈富基金 02800 只作参照，不参与胜负。</small></h4>
    ${windows.map(observation).join('') || '<p class="warning">没有完整窗口。</p>'}
  </article>`;
}

function period({id,days,pools=[]},policy) {
  const first = pools[0]?.source;
  const holdout = id==='holdout';
  return `<section class="period" id="${holdout ? 'holdout' : 'diagnostic'}">
    <h2>${holdout ? '留出期' : '诊断期'} <small>${escape(first?.start)} 至 ${escape(first?.end)} · ${count(days)} 个交易日</small></h2>
    <p>${holdout ? '未用于本次选参。独立预热和训练，不带入后期权重。' : '用于核对 V6.1 原版表现。该时期已看过，不是独立盲测。'}</p>
    ${pools.length ? `<div class="overview">
      <h3>主比较 · L4 − L0 <small>逐窗计算费后收益差，再取中位数。两池分别统计。</small></h3>
      <div class="pairs">${pools.map(mainComparison).join('')}</div>
      <p>正差只表示跑赢原版，不等于盈利。盈利指费后收益大于零，结算达标要求清算后收益至少为 ${pct(policy.targetPct)}。</p>
      <p>现金平局计入平局，双方均未成交。双倍成本同时加倍交易费与滑点，分母为有压力测试结果的可比窗数。</p>
    </div>${pools.map(auditPool).join('')}` : '<p class="warning">暂无股票池样本。</p>'}
  </section>`;
}

function layersPage({version,policy:p={},periods=[]}) {
  const ordered = [...periods].sort((a,b)=>Number(b.id==='holdout')-Number(a.id==='holdout'));
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>五层收益验证 · 港股模拟研究</title>
  <style>${css}
${reportDesign.reading}</style>
</head>
<body class="report-layers">
${reportDesign.mast}
<main>
  <header>
    <div class="mast">港股模拟研究 · V${escape(version)} <span>五日调仓 · 每日风控</span></div>
    <h1>五层收益验证</h1>
    <p>依次改变选股排序、市场判断、策略权重和单股仓位。扣除交易成本后，L4 能否跑赢原版 L0？</p>
    <details><summary>查看五层规则与可比条件</summary>
      <p>L0 沿用 V6.1 五日主相位。L1 在通过预测门槛后，按原信号、费后预期和盈利概率的名次，以 50%、25%、25% 混合排序。</p>
      <p>L2 从此前 90 日中取最近 60 个有效波动率判断市场，仍要求当日覆盖至少 80%。高波动先退出，下行减半，数据不足不加仓。</p>
      <p>L3 首次有效评分直接采用原权重，此后新旧权重各半，非正权重立即归零，单策略上限 50%。L4 按 1.5% 日波动目标缩减高波动股票的仓位，不放大、不转配。</p>
      <p>各组独立持仓。每对比较都要求双方到期前至少有一个有效信号日、全窗估值完整、没有成交或估值缺口且已清算。信号日指具备有效市场状态，不保证成交。</p>
      <p>无信号、缺价或未清算的窗口照列，不计入涉及该组的比较。“—”表示缺失或不适用。各对分母可能不同，相邻层的收益差中位数不可直接相加。</p>
    </details>
  </header>
  ${ordered.map(item=>period(item,p)).join('') || '<p class="empty">暂无历史样本。</p>'}
  <footer>
    <h2>模拟口径与局限</h2>
    <p>每期前 90 个交易日预热，随后每窗 60 个决策交易日，另留 5 日结算，窗口不重叠。每组每窗独立起算 ${amount(p.capital)} 港元，不复利。</p>
    <p>每边交易费 ${count(p.feeBps)} 个基点，滑点 ${count(p.slippageBps)} 个基点。账本列出逐笔模拟成交累计的费用与滑点。采用分数股，不含分红。</p>
    <p>从首日开始每五个交易日调仓，每日风控。依据前一日收盘信息决策，新单最早于下一交易日开盘成交。止盈目标 ${pct(p.targetPct)}，亏损线 ${pct(p.lossPct)}，触线后撤单并等待可信开盘退出，到期只退出。触线不等于结算达标。</p>
    <p>以固定的现代股票名单回看，存在选样偏差，时间留出不等于真实前瞻。只用本地量化预测，未调用大模型，不据此自动晋级。历史表现不代表未来收益。</p>
  </footer>
</main>
</body>
</html>`.replace(/[ \t]+$/gm,'');
}

const css = `
:root {--ink:#132842;--muted:#476177;--wash:#edf4f7;--up:#00685f;--down:#a23943;
  --line:1px solid #ccdbe3;--num:Consolas,"Cascadia Mono",monospace;--pad:clamp(14px,4vw,46px)}
* {box-sizing:border-box}
body {margin:0;color:var(--ink);background:var(--wash);font:15px/1.65 "Segoe UI","Microsoft YaHei",sans-serif;
  font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main {max-width:1120px;margin:auto;background:white}
header,section,footer,.empty {padding:24px var(--pad)}
header {background:var(--ink);color:white}
.mast,h2,h3,h4,.result {display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:3px 10px}
h1,h2,h3,h4,p {margin:0}
h1,h2,h3,h4 {font-family:"Microsoft YaHei UI","PingFang SC",sans-serif}
h1 {font-size:clamp(26px,4vw,38px);line-height:1.3;margin:14px 0}
h2 {font-size:23px}
h3 {font-size:18px}
h4 {margin:18px 0 8px;font-size:16px}
p {margin:5px 0}
.mast,p,summary {font-size:14px}
section p,footer p,small {color:var(--muted)}
small {font:400 13px/1.55 "Segoe UI","Microsoft YaHei",sans-serif}
section+section,footer {border-top:6px solid var(--wash)}
summary {cursor:pointer;padding:11px 0}
summary:focus-visible,.ledger:focus-visible {outline:2px solid var(--up);outline-offset:2px}
header summary {padding-bottom:0;text-decoration:underline;text-underline-offset:4px}
header summary:focus-visible {outline-color:white}
header details[open] summary {padding-bottom:6px}
.overview,.pool {margin-top:20px}
.pairs {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;margin:12px 0}
.main {padding:14px 16px;background:var(--wash);border-top:3px solid var(--ink)}
.main h3 {font-size:17px}
.main p {font-size:13px}
.result {align-items:center;margin:14px 0 8px;font-size:13px}
.result small,.line small {display:block}
strong {font:700 29px/1.2 var(--num)}
.score {font-weight:600;line-height:1.75}
.result .score {text-align:right}
.bar {display:flex;height:6px;margin-bottom:9px}
.bar i:first-child {background:var(--up)}
.bar i:nth-child(2) {background:var(--muted)}
.bar i:last-child {background:var(--down)}
.gain {color:var(--up)}
.loss,.warning {color:var(--down)}
.warning {display:block;margin-top:4px;font-size:14px}
table {width:100%;border-collapse:collapse;table-layout:fixed;text-align:right}
td,th {border-bottom:var(--line);padding:6px 3px}
th {font-size:14px;font-weight:500}
th:first-child {text-align:left;width:38%}
td,.line b {font:600 15px/1.5 var(--num)}
tbody tr:last-child>* {border-bottom:0}
.source summary {color:var(--up)}
.source[open] {padding-bottom:12px}
.source p {font-size:13px}
.step,.window {border-top:var(--line)}
.step summary,.window summary {list-style:none}
.step summary::-webkit-details-marker,.window summary::-webkit-details-marker {display:none}
.step .metrics {max-width:640px;margin:8px auto 16px}
section summary:hover,section [open]>summary,thead,.ledger tr:hover>* {background:var(--wash)}
.line {display:grid;align-items:center;gap:8px;grid-template-columns:2.6fr repeat(5,1fr) auto;text-align:right}
.step .line {grid-template-columns:1fr 1fr 1fr 1.2fr auto;text-align:left}
.dates {text-align:left;font-weight:600}
.toggle {color:var(--up);text-align:right}
.toggle:after {content:" ＋"}
[open]>summary .toggle:after {content:" －"}
.ledger {overflow:auto;margin:8px 0 20px}
.ledger table {min-width:900px;border-collapse:separate;border-spacing:0}
.ledger th:first-child {width:14%;position:sticky;left:0;background:white;border-right:var(--line)}
.ledger thead th:first-child {background:var(--wash)}
.ledger td {font:14px/1.55 var(--num)}
.ledger th,.ledger td {padding:6px}
.idle {border-left:3px solid var(--muted);margin:0 0 18px;padding-left:12px;font-size:14px}
.hint {display:none}
@media screen and (max-width:990px) {
  .hint {display:block;color:var(--up);font-size:13px}
}
@media screen and (max-width:840px) {
  .pairs {grid-template-columns:100%;gap:14px}
  .line,.step .line {grid-template-columns:repeat(3,minmax(0,1fr));text-align:left}
  .dates {grid-column:1/-1}
  .step .score,.step .warning {grid-column:span 2}
  .step .score small {display:inline;margin-left:8px}
}
@media screen and (max-width:520px) {
  header,section,footer {padding-block:18px}
  h2 {font-size:20px}
  h3 {font-size:17px}
  .mast,.main p,th,td {font-size:13px}
  .main {padding:12px 9px}
  strong {font-size:24px}
  .line {gap:6px}
  .line small {font-size:12px}
  .step .score small {display:block;margin-left:0}
  .ledger table {min-width:808px}
  .ledger th,.ledger td {font-size:13px;padding:5px 3px}
}
@media print {
  @page {margin:12mm}
  body,header,.main {background:white;color:black}
  main {max-width:none}
  header,section,footer {padding:6pt 0}
  body,p,.mast,small,summary,.line b,.main p,.ledger th,.ledger td,th,td {font-size:8pt}
  h1 {font-size:18pt}
  h2,h3,h4 {font-size:12pt;break-after:avoid}
  .main {padding:4pt}
  .bar,.toggle {display:none}
  .ledger {overflow:visible}
  .ledger table {min-width:0}
  .ledger th:first-child {position:static}
  .ledger th,.ledger td {padding:2pt;font-size:7pt}
  details::details-content {content-visibility:visible;display:block}
  summary {list-style:none;break-after:avoid;padding:4pt 0}
  .window,.step,.overview {break-inside:avoid}
}`;

module.exports = {layersPage};
