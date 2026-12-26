'use strict';
const reportDesign = require('./profit-report-design');
// Generate one offline, script-free document. All links stay in the report.
const finite=Number.isFinite;
const dash='—';
const esc=value=>String(value??dash).replace(/[<>&"']/g,c=>({
  '<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&#39;'
})[c]);
const fmt=digits=>new Intl.NumberFormat('zh-CN',{minimumFractionDigits:digits,maximumFractionDigits:digits});
const money=fmt(2),rate=fmt(3),number=fmt(4);
const pct=x=>finite(x)?money.format(x)+'%':dash;
const amount=x=>finite(x)?money.format(x):dash;
const quotient=(n,d)=>finite(n)&&finite(d)&&d>0?`${n} / ${d}`:dash;
function signed(x,unit='%',detailed=false){
  if(!finite(x))return dash;
  const threshold=detailed ? .0005 : .005;
  if(Math.abs(x)<threshold)return (detailed?'0.000':'0.00')+unit;
  return `<span class="${x>0?'pos':'neg'}">${x>0?'+':'−'}${(detailed?rate:money).format(Math.abs(x))}${unit}</span>`;
}
const cash=x=>signed(x,'');
const labels={B:'原版',S:'只换股',T:'只调时机',X:'组合',C:'等权持有',D:'02800'};
const groups=['B','S','T','X'];
const exits={EXPIRY:'到期结算',TARGET:'收益触线',LOSS:'亏损触线'};
const regimes={up:'上行',down:'下行',range:'震荡',highRisk:'退出',insufficient:'资料不足'};
const verdict={passed:'满足研究筛选',failed:'未通过',insufficient:'证据不足'};
const reasons={PAIRS:'可比不足 9 窗',MODEL_BUYS:'模型实际买入不足 5 窗',STRESS_MISSING:'压力复算缺失',
  NET:'平均净收益未转正',STRESS:'双倍成本后未转正',MEAN_DELTA:'平均差不为正',MEDIAN_DELTA:'差值中位数不为正',
  BEST_WINDOW:'去掉最好一窗后未转正',DRAWDOWN:'最差回撤超过 10%'};
const periodNames={earlier:'独立历史复验',holdout:'旧期诊断 · 2022–2023',diagnostic:'旧期诊断 · 2024–2026'};
const label=k=>`<b>${k}</b> ${labels[k]}`;
const table=(caption,head,rows,kind='')=>`<div class="scroll ${kind}" role="region" aria-label="${esc(caption)}" tabindex="0">
<table><caption>${esc(caption)}</caption><thead><tr>${head.map(x=>`<th scope="col">${x}</th>`).join('')}</tr></thead><tbody>${rows.join('\n')}</tbody></table></div>`;
const tr=(cells,kind='')=>`<tr${kind?` class="${kind}"`:''}><th scope="row">${cells[0]}</th>${cells.slice(1).map(x=>`<td>${x}</td>`).join('')}</tr>`;
const winId=(id,p,i)=>`${id}-${p.size}-${i+1}`;
const winNo=i=>String(i+1).padStart(2,'0');
const field=(name,value)=>`<div><dt>${name}</dt><dd>${value}</dd></div>`;
const mean=xs=>xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:null;
const pnlName=g=>g?.complete?signed(g.returnPct):dash;

function ribbon(p,id){
  if(!p.windows.length)return '';
  return `<div class="strip">${p.windows.map((w,i)=>{
    const v=w.comparable?w.groups.X.returnPct:null;
    const kind=v===null?'gap':v>0?'up':v<0?'down':'flat';
    const h=v===null?0:Math.min(50,Math.max(2,Math.abs(v)/8*50));
    const text=esc(`${w.start} · ${v===null?'不可比':v>0&&v<0.005?'小幅盈利':pct(v)}`);
    return `<a href="#${winId(id,p,i)}" class="bar ${kind}" title="${text}" aria-label="${text}">
      <span><i style="height:${h.toFixed(2)}%"></i></span><b>${winNo(i)}</b></a>`;
  }).join('')}</div>`;
}
function overview(p,id){
  const {main:c,gate,total}=p.summary,m=c.candidate;
  const missing=p.windows.filter(w=>!w.comparable);
  const losses=missing.filter(w=>finite(w.groups.X.pnl)&&w.groups.X.pnl<0).length;
  const active=id==='earlier';
  return `<article class="overview" id="${id}-pool-${p.size}">
    <div class="line"><h3>${p.size===12?'原池':'扩展池'} · ${p.size} 只</h3>
    <span>可用 ${p.source.availableSymbols} 只　可比 ${quotient(c.paired,total)} 窗</span></div>
    ${c.paired?`<div class="headline"><div><small>组合组 · 平均每窗净盈亏</small>
      <strong>${cash(m.meanPnl)}</strong> 港元</div>
      <div class="right"><small>原版 → 组合 · 平均收益</small>
      <b>${signed(c.base.meanReturnPct,'%',true)} → ${signed(m.meanReturnPct,'%',true)}</b></div></div>`
      :'<p>无可比窗口</p>'}
    ${ribbon(p,id)}
    <dl class="readouts">
      ${field('实际盈利',quotient(m.positive,c.paired))}
      ${field('结算达 8%',quotient(m.met,c.paired))}
      ${field('最差回撤',pct(m.worstDrawdownPct))}
      ${field('双倍成本 · 均值',signed(m.stressMeanPct,'%',true))}
      ${field('去掉最好一窗',signed(m.withoutBestPct,'%',true))}
      ${field('模型买入窗',quotient(m.modelWindows,c.paired))}
    </dl>
    <div class="summary-note">相对原版：${c.wins} 胜 · ${c.ties} 平 · ${c.losses} 负，收益差中位数 ${signed(c.medianDeltaPct,'')} 个百分点。</div>
    ${active?`<p class="gate"><b>${esc(verdict[gate.status])}</b>${gate.reasons.length?' · '+gate.reasons.map(x=>esc(reasons[x])).join('；'):'，仍须前瞻验证'}</p>`:''}
    ${missing.length?`<p class="notice">${missing.length} 窗不计入主比较，其中 ${losses} 窗组合账面为负。${p.windows.map((w,i)=>w.comparable?'':`<a href="#${winId(id,p,i)}">${esc(w.start)}</a>`).join(' ')}</p>`:''}
    <a class="jump" href="#${id}-ledger-${p.size}">核对逐窗账本 ↓</a>
  </article>`;
}

function sharedEffects(windows){
  const common=windows.filter(w=>groups.every(k=>w.groups[k].usable));
  const [b,s,t,x]=groups.map(k=>mean(common.map(w=>w.groups[k].returnPct)));
  const changed=common.filter(w=>w.decisions.some(({targets,stopped,fallback})=>
    !fallback&&!stopped.includes('T')&&!stopped.includes('X')&&
    Object.keys({...targets.T,...targets.X}).some(k=>targets.T[k]!==targets.X[k])));
  const wins=changed.filter(w=>w.groups.X.returnPct>w.groups.T.returnPct).length;
  const losses=changed.filter(w=>w.groups.X.returnPct<w.groups.T.returnPct).length;
  return {n:common.length,byGroup:[b,s,t,x],changed:changed.length,wins,losses,
    stock:common.length?((s-b)+(x-t))/2:null,
    timing:common.length?((t-b)+(x-s))/2:null};
}
function decomposition(p){
  const {main,effects,interaction}=p.summary;
  const {n,stock,timing,byGroup,changed,wins,losses}=sharedEffects(p.windows);
  const rows=p.windows.filter(w=>w.comparable);
  const avg=key=>mean(rows.map(w=>w.groups.X.audit.summary[key]));
  const perArm=[main,...effects].map(c=>tr([`${c.to} − ${c.from}`,c.paired,
    `${c.wins} / ${c.ties} / ${c.losses}`,c.cashTies,signed(c.meanDeltaPct,'',true),
    signed(c.medianDeltaPct,'',true),signed(c.candidate.meanReturnPct,'%',true),
    quotient(c.candidate.positive,c.paired),signed(c.candidate.stressMeanPct,'%',true)]));
  return `<h4>${p.size} 只 · 四组共同可比 ${n} 窗</h4>
    ${n?`<p>同窗平均收益：${groups.map((k,i)=>`${label(k)} ${signed(byGroup[i],'%',true)}`).join('　')}</p>
      <p>对两种加入顺序取平均：换股 ${signed(stock,'',true)}，调时机 ${signed(timing,'',true)} 个百分点。交互差 ${signed(interaction.meanDeltaPct,'',true)} 个百分点，已平分到两项，不再另加。</p>
      <p>固定新时机（X 对 T）：换股改变目标 ${quotient(changed,n)} 窗，其中 ${wins} 胜、${changed-wins-losses} 平、${losses} 负。只看双方仍在运行且模型未回退的计划日。参与排序不代表改变目标，更不代表盈利。</p>`:''}
    ${rows.length?`<p>组合组在 ${rows.length} 个主比较窗中，平均每窗价格盈亏 ${cash(avg('pricePnl'))} 港元，交易费 ${amount(avg('fees'))}，滑点 ${amount(avg('slippage'))}。</p>`:''}
    ${table('逐对比较 · 收益差单位为百分点，右三列对应减号左边的组',
      ['比较','可比窗','胜 / 平 / 负','现金平局','平均差','差中位数','平均收益','盈利窗','双倍成本均值'],perArm)}
    <p class="quiet">双倍成本只对有压力结果的窗口取均值。主比较覆盖 ${quotient(main.candidate.stressPaired,main.paired)} 窗。</p>`;
}


function trades(k,g){
  const a=g.audit;
  if(!a)return `<p>${label(k)} · 未清算，不作完整归因。</p>`;
  const s=a.summary;
  if(!a.lots.length)return `<p>${label(k)} · 无成交。</p>`;
  const lines=a.lots.map(l=>tr([esc(l.symbol),cash(l.netPnl),esc(l.buyDate),esc(l.sellDate),
    cash(l.pricePnl),amount(l.fees+l.slippage),cash(l.proxyPnl),cash(l.relativePnl),
    cash(l.earlyBuy),cash(l.lateBuy),cash(l.lateSell),number.format(l.qty),
    number.format(l.buyOpen),number.format(l.sellOpen),esc(l.buyDay),esc(l.sellDay),
    l.exitKind==='EXIT'?esc(exits[g.trigger?.reason]??'结算退出'):'策略或风险'],'lot'));
  return `<details class="trades"><summary>${label(k)} · ${a.lots.length} 条买卖配对　${cash(s.netPnl)} 港元${g.usable?'':' · 仅供核对'}</summary>
    <p>首次买入 ${esc(s.firstBuy)}，距最早可买开盘 ${s.entryLag} 个交易日，期间 02800 ${signed(s.missedProxyPct)}。按逐笔相同进出日和买入金额，代理价格盈亏 ${cash(s.proxyPnl)} 港元，持股相对差 ${cash(s.relativePnl)} 港元。</p>
    ${table('按数量先进先出配对 · 横向查看逐笔费用和替代时点',
      ['股票','净盈亏','买入日','卖出日','价格盈亏','成本','同时段代理','相对差','早买 5 日','晚买 5 日','晚卖 5 日','数量','买入开盘','卖出开盘','买入决定','卖出决定','退出类别'],lines,'lot-roll')}
  </details>`;
}
function targetList(d,k){
  if(d.stopped.includes(k))return '已触线';
  const extra=k==='T'?d.extraT:k==='X'?d.extraX:[];
  const active=Object.entries(d.targets[k]);
  return active.length?active.map(([s,v])=>`${extra.includes(s)?'*':''}${esc(s)} ${pct(v)}`).join('<br>'):'无正目标';
}
function schedule(decisions){
  const rows=decisions.map(d=>tr([esc(d.day),esc(regimes[d.regime]),esc(regimes[d.timingRegime]),d.eligible,
    finite(d.breadth)?pct(100*d.breadth):dash,amount(d.proxyClose),amount(d.proxyMean),d.fallback?'回退':d.fit.dates+' 日',
    ...['B','S','T','X'].map(k=>targetList(d,k)),esc(d.asOf),esc(d.fit.lastExitDate),
    ...['trend','reversal','lowVol'].map(k=>pct(d.weights[k]))]));
  return `<details class="schedule"><summary>每五日调仓 · ${rows.length} 个计划日</summary>
    <p>* 表示原版未分配到仓位的标的。回退沿用原排序。目标不等同于成交；非调仓日仍检查风险。</p>
    ${table('计划日的信号、模型和原始子策略权重',
      ['决定日','原状态','时机状态','过线数','上涨占比','02800','20 日均线','训练','B 目标','S 目标','T 目标','X 目标','依据截至','标签截至','趋势','反转','低波动'],rows,'schedule-roll')}
  </details>`;
}
function bookRow(k,g){
  if(!g)return tr([label(k),...Array(11).fill(dash),'不可用']);
  return tr([label(k),signed(g.returnPct),cash(g.pnl),pct(g.drawdownPct),pct(g.exposurePct),
    pct(g.turnoverPct),g.fillCount,amount(g.fees),amount(g.slippage),signed(g.stressReturnPct),
    g.modelBuys??dash,esc(g.settledOn),!g.complete?'证据不足':g.usable===false?'状态不足':'完整'],k==='X'?'highlight':'');
}
function windowLine(w,p,id,i){
  const {groups:g}=w;
  return `<details class="window"><summary><span class="window-row">
    <span><b>${winNo(i)}</b>　${esc(w.start)} 至 ${esc(w.end)}</span>
    <span>${w.comparable?`B ${pnlName(g.B)}　→　X ${pnlName(g.X)}`:'不计入主比较'}</span>
    <span>${w.comparable?signed(w.deltaPct,' 个百分点'):'查看原因'}</span>
    </span></summary>
    <div class="evidence" id="${winId(id,p,i)}">
      <h4>${p.size} 只 · ${esc(w.start)} 至 ${esc(w.end)}</h4>
      ${w.issues.length?`<p class="notice">${w.issues.map(esc).join('；')}</p>`:''}
      ${table('独立账本 · 净盈亏、费用和滑点为港元，缺口账本仅展示已知信息',
        ['组别','费后收益','净盈亏','最大回撤','平均仓位','换手','成交笔数','交易费','滑点','双倍成本','新模型买入笔数','结算日','证据'],
        [...groups,'C','D'].map(k=>bookRow(k,g[k])))}
      ${schedule(w.decisions)}
      <h4>逐笔损益 · 港元</h4>
      <p>提前买入、推迟买入、推迟卖出各移动 5 个交易日，显示相对实际净损益的差额。三种假设互不相加。空白记为「—」，不可推断为零。</p>
      ${['X','B','S','T'].map(k=>trades(k,g[k])).join('\n')}
      <a href="#${id}-pool-${p.size}">回到本池总览 ↑</a>
    </div></details>`;
}


function section(t){
  const id=Object.hasOwn(periodNames,t.id)?t.id:'unknown';
  const {start,end}=t.pools[0].source;
  return `<section id="${id}">
    <div class="line title"><h2>${esc(periodNames[id])}</h2><span>${esc(start)} 至 ${esc(end)}　${t.days} 个交易日</span></div>
    <div class="legend"><span>组合组每窗收益 · 上下各 8%</span><span><b class="pos">上方 盈利</b>　<b class="neg">下方 亏损</b>　短线 零收益　斜纹 不可比</span>
    <span>点编号查看账本 ↓</span></div>
    <div class="pair">${t.pools.map(p=>overview(p,id)).join('\n')}</div>
    <details class="compare"><summary>四组对照与成本拆解</summary>
    <p>B 原版，S 只换股，T 只调时机，X 同时换股和调时机。各对分母独立，共同样本只取四组都有完整证据的窗口。差值不证明因果。</p>
    ${t.pools.map(decomposition).join('\n')}</details>
    ${t.pools.map(p=>`<div class="ledger" id="${id}-ledger-${p.size}"><div class="line">
      <h3>${p.size} 只 · ${p.windows.length} 窗账本</h3>
      <a href="#${id}-pool-${p.size}">返回总览 ↑</a></div>
      ${p.windows.map((w,i)=>windowLine(w,p,id,i)).join('\n')}
    </div>`).join('\n')}
    ${source(t)}
  </section>`;
}


function source(t){
  return `<details class="source"><summary>行情来源、缺口与校验值</summary>
  <p>社区版合成日线 · 仅沿用交易日历和证券代码，价格与成交量均为模拟值。</p>
  ${t.pools.map(p=>{
    const q=p.source;
    const count=items=>Object.values(items).reduce((s,a)=>s+a.length,0);
    const rejected=Object.entries(q.errors).map(([s,e])=>esc(s)+' '+esc(e));
    return `<p>${p.size} 只 · 股票行情覆盖 ${pct(q.coverage*100)}。含参照在内，隔离 ${count(q.quarantine)} 行，缺报 ${count(q.missing)} 行。${rejected.length?'拒收：'+rejected.join('；')+'。':''}
    ${p.matchesOriginal===true?'同期原版已核对。':p.matchesOriginal===false?'行情已修订，不能视作原批复现。':'独立历史期，没有旧版快照。'}</p>
    <code>${esc(p.digest)}</code>`;
  }).join('')}
  <p>时期摘要</p><code>${esc(t.archiveDigest)}</code></details>`;
}
function crossPage(data){
  const study=data.periods.find(t=>t.id==='earlier');
  const periods=[study,...data.periods.filter(t=>t!==study)].filter(Boolean);
  const screen=study?.screen||'insufficient';
  const bothMedians=study?.pools?.length===2&&study.pools.every(p=>
    p.summary.gate.reasons.includes('MEDIAN_DELTA'));
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>选股与时机 · 港股模拟研究 V6.3</title>
<style>${styles}
${reportDesign.reading}</style>
</head>
<body class="report-cross">
${reportDesign.mast}
<header id="top">
  <div class="container">
    <div class="line meta"><b>APAC　/　港股模拟研究　 V6.3</b><span>合成数据　·　离线示例</span></div>
    <div class="line hero"><h1>选股与时机</h1><strong>独立复验　${esc(verdict[screen])}</strong></div>
    <p>${bothMedians?'两池的收益差中位数均未转正。':'对照组合组与原版的费后表现。'}每窗独立投入 10 万港元，目标 8%，亏损线 10%。</p>
  </div>
</header>
<nav aria-label="按研究时期查阅"><div class="container">
  <a href="#earlier">2017–2021 复验</a>
  ${periods.some(t=>t.id==='holdout')?'<a href="#holdout">2022–2023 诊断</a>':''}
  ${periods.some(t=>t.id==='diagnostic')?'<a href="#diagnostic">2024–2026 诊断</a>':''}
  <a href="#rules">实验口径</a>
</div></nav>
<main class="container">
${periods.map(section).join('\n')}
<section id="rules">
  <h2>实验口径</h2>
  <h3>如何理解四组</h3>
  <p>B 使用 V6.2 完整策略。S 在同样的目标权重下换股，使用本地岭回归预测五日相对表现，不足 60 个标签日或 300 个样本时回退。T 使用原排序，根据 02800 近 20 日均线和市场上涨比例分档，最多 4 个仓位，每个 15% 或 7.5%。T 允许使用原版已过预测门槛但未获配置的股票，不能视作只改变相同股票的成交日。X 同时采用两项改进。</p>
  <p>原版已有的正仓位按权重从高到低排列，并列按股票代码升序；只在有额外名额时按原预测补选。首次执行后发现并列规则实现有误，按预登记规则纠正，同一行情复算仅改变扩展池 T 的两窗账本，B 与 X 不变。复算不算第二次独立检验。</p>
  <h3>什么才算盈利</h3>
  <p>每期独立预热 90 日，每窗 60 日决策加 5 日结算。每五日调仓，每日风控。决定日只看前一交易日及以前的数据，新单最早下个交易日开盘成交。允许分数股，每边费用 10 基点、滑点 5 基点。剩余资金不计利息。各窗本金重置，不加总、不复利、不年化。</p>
  <p>费后收益大于零才算盈利。按结算后净收益判断是否达到 8%，不以触线日替代。双倍成本按相同指令重新撮合。无有效状态、估值不完整、存在成交或估值缺口、未清算的组不参加相应比较。等权和 02800 是参照，不替代原版。</p>
  <h3>为什么看中位数和压力结果</h3>
  <p>2017–2021 年为本轮新增历史检验，其他时段已用于诊断。每池要有至少 9 个可比窗，至少 5 窗组合组有来自新排序的实际买入，且压力结果完整。还要求组合平均收益、双倍成本均值、剔除最好一窗的均值和相对原版的差值均值与中位数都为正，最差回撤不超过 10%。两池分开考核，不合并样本。</p>
  <p>逐笔替代时点只改动一端的开盘价，固定原数量并重算费用；可能违反当时资金或退出约束，不能当作可实现收益。缺价、越界或买卖顺序冲突不计算。本示例使用合成日线和本地量化模型，不能作为真实行情回测或投资依据。</p>
  <a href="#top">返回报告开头 ↑</a>
</section>
</main>
</body>
</html>
`.replace(/[ \t]+$/gm,'');
}
module.exports={crossPage,sharedEffects};

const styles=`
:root{
  --ink:#112f4a; --sea:#006a64; --rust:#a33a25; --sky:#edf3f7; --brass:#e6ad49; --white:#fff;
  --soft:color-mix(in srgb,var(--ink) 73%,var(--white));
  --line:color-mix(in srgb,var(--ink) 18%,var(--white));
  --mono:Consolas,"SFMono-Regular","Liberation Mono",monospace;
}
*{box-sizing:border-box}
body{margin:0;background:var(--sky);color:var(--ink);font:15px/1.62 "Segoe UI","Microsoft YaHei UI","PingFang SC",sans-serif;font-variant-numeric:tabular-nums}
.container{max-width:1224px;margin:auto;padding-inline:32px}
header{background:var(--ink);color:var(--white);padding-block:21px 25px}
h1,h2,h3,h4,p,dl,dd{margin:0}
h1,h2{font-family:"Microsoft YaHei UI","PingFang SC",sans-serif;line-height:1.25;letter-spacing:.01em}
h1{font-size:clamp(32px,4vw,46px)}h2{font-size:26px}h3{font-size:18px}h4{font-size:16px;margin:15px 0 6px}
a{color:var(--sea);text-underline-offset:4px}
a:focus-visible,summary:focus-visible,.scroll:focus-visible{outline:3px solid var(--brass);outline-offset:3px}
.line{display:flex;align-items:center;justify-content:space-between;gap:8px 14px;flex-wrap:wrap}
.line>span,.quiet,small,dt,caption{font-size:13px;color:var(--soft)}
.meta,.meta>span{font-size:13px;color:var(--sky)}
.hero{padding:15px 0 9px}.hero strong{color:var(--brass);font-size:18px}
nav{background:var(--white);border-bottom:1px solid var(--line)}
nav .container{display:flex;gap:10px 30px;flex-wrap:wrap}
nav a{padding-block:12px;text-decoration:none;font-weight:600;font-size:14px}
nav a:hover,.jump:hover{color:var(--ink);text-decoration:underline}
main{padding-bottom:50px}
section{padding-top:30px;scroll-margin-top:5px}
.title{margin-bottom:10px}
.legend{display:flex;align-items:center;gap:4px 20px;flex-wrap:wrap;font-size:13px;color:var(--soft);margin:12px 0}
.legend span:last-child{margin-left:auto}
.pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
.overview{padding:20px 22px 16px;background:var(--white);min-width:0;border-top:4px solid var(--ink);border-radius:0 0 10px 10px}
.headline{display:flex;justify-content:space-between;align-items:baseline;gap:5px 12px;flex-wrap:wrap;margin-top:15px}
.headline small{display:block}
.headline strong{font:700 31px/1.35 var(--mono)}
.headline b{font:600 16px/1.8 var(--mono)}
.right{text-align:right}
.pos{color:var(--sea)}.neg{color:var(--rust)}
.strip{display:flex;gap:2px;margin:16px 0 12px;isolation:isolate}
.bar{flex:1;display:block;min-width:0;text-decoration:none;text-align:center;color:var(--soft)}
.bar>span{display:block;position:relative;height:108px;background:var(--sky)}
.bar>span:before{content:"";position:absolute;left:0;right:0;top:50%;border-top:1px solid var(--line)}
.bar b{display:block;font:500 12px/2 var(--mono)}
.bar i{position:absolute;left:18%;right:18%;min-width:2px;border-radius:2px}
.up i{bottom:50%;background:var(--sea)}
.down i{top:50%;background:var(--rust)}
.flat i{top:calc(50% - 1px);height:3px!important;background:var(--ink)}
.gap>span{background:repeating-linear-gradient(135deg,var(--sky) 0px 4px,var(--line) 4px 6px)}
.bar:hover>span,.bar:focus>span{outline:2px solid var(--ink);outline-offset:-2px}
.bar:hover b,.bar:focus b{background:var(--ink);color:var(--white)}
.readouts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px 8px;padding-block:14px;border-block:1px solid var(--line)}
dd{font:600 18px/1.45 var(--mono)}
.summary-note,.gate,.notice{font-size:14px;margin-top:11px;text-wrap:pretty}
.gate{color:var(--rust)}
.notice{padding:9px 12px;border-left:3px solid var(--brass);background:color-mix(in srgb,var(--brass) 10%,var(--white));overflow-wrap:anywhere}
.notice a{white-space:nowrap;font:14px/2 var(--mono)}
.jump{display:inline-block;margin-top:12px;font-size:14px}
details{min-width:0}
summary{cursor:pointer;color:var(--ink);padding-block:14px;font-weight:600}
summary::marker{color:var(--sea)}
summary:hover{color:var(--sea)}
.compare,.ledger,.source,#rules{background:var(--white);border-radius:10px;padding:0 22px;margin-top:14px}
.compare[open],.source[open],.schedule[open],.trades[open]{padding-bottom:16px}
.compare h4:not(:first-of-type){margin-top:24px;border-top:1px solid var(--line);padding-top:16px}
.compare p,.evidence p,.source p,#rules p{margin-bottom:10px}
.ledger{padding-block:8px}
.ledger>.line{padding-block:10px}
.ledger a,.evidence p{font-size:14px}
.window,.schedule,.trades{border-top:1px solid var(--line)}
.window>summary{font-weight:400}
.window-row{display:inline-grid;width:calc(100% - 24px);grid-template-columns:1fr 1fr minmax(160px,.6fr);align-items:center;gap:4px;font-variant-numeric:tabular-nums}
.window-row>span:last-child{text-align:right}
.window-row b{font:600 14px var(--mono);color:var(--sea)}
.window[open]>summary{background:var(--sky)}
.evidence{scroll-margin-top:12px;padding:1px 10px 18px;min-width:0}
.evidence:target{box-shadow:inset 3px 0 0 var(--brass)}
.evidence>a{display:inline-block;margin-top:16px}
code{display:block;overflow-wrap:anywhere;font-size:13px;color:var(--soft);margin-bottom:14px}
#rules{padding-block:24px;line-height:1.85}
#rules h3{margin-block:18px 5px}
.scroll{overflow:auto;max-height:410px;margin:12px 0;scrollbar-color:var(--soft) var(--sky);overscroll-behavior-x:contain}
table{border-collapse:separate;border-spacing:0;width:100%;white-space:nowrap;font-size:14px}
caption{text-align:left;margin:0 0 6px;white-space:normal;max-width:calc(100vw - 88px)}
th,td{padding:8px 13px;text-align:right;border-bottom:1px solid var(--line)}
thead th{position:sticky;top:0;z-index:2;background:var(--ink);color:var(--white);font-weight:500}
tr>:first-child{position:sticky;left:0;text-align:left}
thead th:first-child{z-index:3}
tbody th{z-index:1;background:var(--white)}
tbody td{font-family:var(--mono)}
tbody tr:hover>*,.highlight>*{background:var(--sky)}
@media(max-width:1000px){
  .container{padding-inline:20px}.overview{padding-inline:15px}.pair{gap:12px}
  .headline{display:block}.right{text-align:left}.right small{display:inline;margin-right:10px}
  .window-row{grid-template-columns:1.3fr 1fr .75fr}
}
@media(max-width:800px){
  .pair{grid-template-columns:1fr}.legend span:last-child{margin-left:0}
  .window-row{grid-template-columns:1fr auto;font-size:14px}
  .window-row>span:first-child{grid-column:1/-1;font-weight:600}
}
@media(max-width:540px){
  .container{padding-inline:12px}.meta,.meta>span{font-size:12px}
  header{padding-block:16px}header p{font-size:14px}
  .hero{align-items:start;gap:4px}.hero strong{font-size:15px}
  nav .container{display:grid;grid-template-columns:1fr 1fr;gap:0 10px}
  nav a{padding-block:8px;font-size:13px}
  section{padding-top:22px}.line{gap:4px 8px}h2{font-size:22px}
  .legend{margin:8px 0 12px}.legend span{font-size:12px}
  .overview,.compare,.ledger,.source,#rules{padding-inline:12px}
  .strip{gap:1px}.bar>span{height:84px}.bar b{font-size:11px}
  .readouts{gap:10px 2px}dt{font-size:12px}dd{font-size:16px}
  .evidence{padding-inline:5px}.evidence:target{padding-left:10px}
  .summary-note,.gate,.notice,.window-row,.compare p{font-size:13px}
  .window-row{width:calc(100% - 19px)}
  th,td{padding:8px}table{font-size:13px}
}
@media(max-width:370px){.window-row{display:inline-flex;flex-wrap:wrap}.right small{display:block}.readouts{grid-template-columns:1fr 1fr}}
@media print{header,nav,.container{padding:0}header,.meta,.hero strong,.meta>span{background:white;color:var(--ink)}nav,.jump{display:none}.scroll{max-height:none}.strip{print-color-adjust:exact}}
`;
