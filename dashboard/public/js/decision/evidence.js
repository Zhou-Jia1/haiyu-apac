(() => {
  'use strict';
  if(!window.DecisionShell)return;

  const {esc,number,ic,markets}=window.DecisionShell;
  const {why,states,budget,dispatchRules}=window.DecisionRecord;
  const list=x=>Array.isArray(x)?x:[];
  const raw=n=>Number.isFinite(n)?n.toLocaleString('zh-CN',{maximumFractionDigits:8}):'—';
  const pct=n=>Number.isFinite(n)?number(n)+'%':'—';
  const money=(n,c='')=>Number.isFinite(n)?(number(n)+' '+c).trim():'—';
  const signed=(n,percent=false,digits=2)=>Number.isFinite(n)?(n>0?'+':'')+number(n,digits)+(percent?'%':''):'—';
  const tone=n=>n>0?'hy-up':n<0?'hy-down':'';
  const short=day=>day?.slice(5).replace('-','.')||'—';
  function stamp(at,full=true){
    if(!Number.isFinite(at)||at<=0)return '未记录';
    const local=new Date(at+28800000);
    return Number.isFinite(local.valueOf())?local.toISOString().replace('T',' ').slice(full?0:11,16):'未记录';
  }
  const name=a=>(markets[a?.policy?.mode]||'本机')+'模拟账户';
  const position=b=>Object.entries(b?.positions||{}).filter(([,p])=>p?.qty>0);
  const facts=items=>`<dl class="do-facts">${items.map(([k,v])=>`<div><dt>${esc(k)}</dt><dd>${esc(v==null||v===''?'—':v)}</dd></div>`).join('')}</dl>`;
  const item=(text,cls='')=>`<p class="do-prose ${cls}">${esc(text)}</p>`;
  const section=(title,body)=>`<section class="do-block"><h3>${esc(title)}</h3>${body}</section>`;
  const table=(headers,rows,empty)=>rows.length?`<div class="do-twrap" tabindex="0" role="region" aria-label="${esc(headers[0])}明细"><table class="do-table"><thead><tr>${headers.map(h=>`<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(cells=>`<tr>${cells.map(v=>`<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`:item(empty);
  function btn(action,title,value='',icon='right',cls='do-text'){
    return `<button type="button" class="${cls}" data-account-action="${action}" data-value="${esc(value)}">${esc(title)}${icon?ic(icon,15):''}</button>`;
  }
  function days(b,day){
    return {orders:list(b.orders).filter(o=>o.decisionDay===day),fills:list(b.fills).filter(f=>f.date===day)};
  }
  const status=o=>o.result||(o.status==='UNKNOWN'&&o.reason==='AI_TIMEOUT'?why(o.reason):
    [o.status,o.reason].filter(Boolean).map(why).join(' · '))||'未记录';
  const cost=receipt=>Number.isFinite(receipt?.cost?.amount)?raw(receipt.cost.amount)+' '+(receipt.cost.currency||'币种未知'):'服务方未报告';
  const fillsTable=(b,rows)=>table(['开盘日','标的 / 方向','成交数量','模拟成交价','委托日','手续费 / 滑点'],rows.map(f=>[
    f.date,f.symbol+' · '+why(f.side),raw(f.qty),number(f.price),f.decisionDay||list(b.orders).find(o=>o.id===f.orderId)?.decisionDay||'—',number(f.fee)+' / '+number(f.slippage)
  ]),'未记录该日的开盘成交。');
  const ordersTable=rows=>table(['委托日','标的 / 方向','委托 / 已成交','处理结果'],rows.map(o=>[
    o.decisionDay,o.symbol+' · '+why(o.side),raw(o.qty)+' / '+raw(o.filledQty??0),status(o)
  ]),'未记录该日的新委托。');
  function links(symbols){
    const values=[...new Set(list(symbols).filter(Boolean))];
    return values.length?`<div class="do-chips">${values.map(code=>btn('stock',code,code,'','do-chip')).join('')}</div>`:'';
  }


  function evidence(c,r){
    const {b,currency}=c;
    const q=r.report,p=r.proposal,m=r.receipt;
    const demo=p?.generationStatus==='demo-local-rule';
    const {orders,fills}=days(b,r.day);
    const chosen=list(r.selected??q?.selected);
    let html=item(status(r),'do-important')+facts([
      ['记录所属日',r.day],['行情截止日',r.asOf||q?.asOf||'未确认'],
      ['记录时间 · 北京',stamp(r.at)],['决定时间 · 北京',stamp(r.decisionAt)]
    ]);
    html+=section('扫描与候选',q?
      facts([['目录 / 已检查',raw(q.catalogCount)+' / '+raw(q.checkedCount)],['合格 / 入围',raw(q.eligibleCount)+' / '+(Array.isArray(r.selected??q.selected)?raw(chosen.length):'未记录')],
        ['排除 / 未检查',raw(q.rejectedCount)+' / '+raw(q.uncheckedCount)],['生效日',q.effectiveDate]])+
      links(chosen)+table(['入围标的','入围依据'],list(q.selection).map(x=>[x.symbol,why(x.reason)]),'未记录入围依据。')+
      `<details><summary>查看排名、排除和未检查项</summary>${item('目录版本：'+(q.catalogVersion||'未记录'))}
      ${table(['排名','标的','近 20 日收益'],list(q.ranking).map(x=>[x.rank,x.symbol,pct(x.return20dPct)]),'无已记录排名。')}
      ${table(['排除标的','排除原因'],list(q.rejected).map(x=>[x.symbol,why(x.reason)]),'无已记录排除项。')}
      ${table(['未检查标的','原因'],list(q.unchecked).map(x=>[x.symbol,why(x.reason)]),'无已记录未检查项。')}
      ${table(['合格未入围','原因'],list(q.notSelected).map(x=>[x.symbol,why(x.reason)]),'无已记录的合格未入围项。')}
      ${list(q.outsideCatalog).length?table(['目录外保留','核验结果'],q.outsideCatalog.map(x=>[x.symbol,x.reason?why(x.reason):x.status==='checked'?'已检查':'未确认'])):''}
      ${list(q.requiredUnavailable).length?item('必需行情缺失：'+q.requiredUnavailable.join('、')):''}</details>`:
      item('没有扫描报告。检查和入围数量均未记录。'));
    html+=section(demo?'本地演示规则 · 非 AI':'模型提案与反向理由',p?
      item(p.summary||'未记录提案摘要。')+item('反向理由：'+(p.counterargument||'未记录'))+
      table(['标的','目标仓位','取舍理由'],list(p.targets).map(x=>[x.symbol,pct(x.weightPct),x.reason]),
        Array.isArray(p.targets)?'没有要求调整的标的，不代表清仓。':'未记录目标仓位，无法判断是否要求调整。'):
      item('未记录可用提案。'+why(r.reason||r.status)+'。'));
    html+=section('风控与执行',facts([['轮次处理',status(r)],['保留原委托',Array.isArray(r.retainedOrders)?r.retainedOrders.length+' 笔':'未记录']])+
      item('提案与成交分开记录。未单独回报的风控步骤不推断为通过。')+ordersTable(orders)+fillsTable(b,fills));
    if(!demo)html+=section('调用回执',m?
      facts([['请求模型',m.model],['回报模型',m.reportedModel||'未报告'],['模型费用',cost(m)],['证券计价币种',currency]])+item('模型费用独立列示，不计入证券净收益。'):
      item('没有模型回执，无法据此推算费用。'));
    return html;
  }
  function dayDetail(c,day){
    const {b,v,currency}=c;
    const {orders,fills}=days(b,day);
    const round=v.rounds.find(r=>r.day===day);
    return facts([['收盘净值',money(v.points.find(p=>p.day===day)?.nav,currency)],['交易日期',day]])+
      section('当日模拟开盘成交',fillsTable(b,fills))+section('当日登记委托',ordersTable(orders))+
      section('当日决策记录',round?item(status(round))+btn('round','查看当日依据',day):item('已载入记录中未找到该日决策。'));
  }


  function related(r){
    const report=r.report||{};
    const rows=['ranking','selection','notSelected','rejected','unchecked','outsideCatalog'].flatMap(key=>list(report[key]));
    return new Set([...list(r.selected??report.selected),...list(report.requiredUnavailable),
      ...[...rows,...list(r.proposal?.targets)].map(x=>x.symbol)].filter(Boolean));
  }

  function stock(c,symbol){
    const {b,v,currency}=c;
    const holding=position(b).find(([s])=>s===symbol)?.[1];
    const matches=v.rounds.filter(r=>related(r).has(symbol));
    const orders=list(b.orders).filter(o=>o.symbol===symbol).reverse();
    const fills=list(b.fills).filter(f=>f.symbol===symbol).reverse();
    return (holding?facts([['持仓数量',raw(holding.qty)],['估值收盘',money(holding.close,currency)],
      ['市值',money(holding.marketValue,currency)],['占净值',v.nav===null?'待核验':pct(holding.weightPct)]]):item('本轮当前未持有该标的。'))+
      section('模拟委托',orders.length?ordersTable(orders):item('本轮无相关委托。'))+
      section('模拟成交',fills.length?fillsTable(b,fills):item('本轮无相关成交。'))+
      section('关联决策',matches.length?roundLinks(matches):item('本轮没有可定位的记录。'));
  }
  function roundLinks(rows){
    return `<div class="hy-choices">${rows.map(r=>`<button data-account-action="round" data-value="${esc(r.day)}">${ic('history',16)}<b>${esc(r.day)}</b><small>${esc(status(r))}</small>${ic('right',15)}</button>`).join('')}</div>`;
  }
  function permission(c){
    const {a,s}=c,limit=budget(a,s),auth=a?.auth||{};
    const yes=v=>v===true?'已授权':v===false?'未授权':'未报告';
    return facts([['服务定时检查',limit.scheduled===null?'未报告':limit.scheduled?'已开启':'已关闭'],
      ['账户定时 / 读取行情',yes(auth.scheduled)+' / '+yes(auth.allowMarket)],
      ['模型调用',yes(auth.allowPaid)],['已授权模型',auth.provider?.model||'无'],
      ['授权身份与配置',limit.enabled?'匹配':s?.dataMode==='demo'?'演示模式':'未确认或不可用'],
      ...(limit.enabled&&!limit.unlimited?[
        ['账户已用 · 今日 / 累计',raw(a?.used?.today)+' / '+raw(a?.used?.total)],
        ['今日剩余次数',raw(limit.today)],['账户累计剩余次数',raw(limit.total)]
      ]:[['模型用量',limit.usage]])])+(s?.dataMode==='live'?item(dispatchRules):'');
  }
  function protection(c){
    const {a,b,v,currency}=c,cf=a.goal?.config||a.policy;
    const t=b.trigger,delta=v.returnPct!=null&&Number.isFinite(cf.lossPct)?v.returnPct+cf.lossPct:null;
    return facts([['本轮本金',money(v.capital,currency)],['收益目标',pct(cf.targetPct)],['亏损线',signed(-cf.lossPct,true)],
      ['距离亏损线',delta==null?'待核验':delta>0?number(delta)+' 个百分点':'已触及'],
      ['单票 / 总仓位上限',pct(cf.singlePct)+' / '+pct(cf.grossPct)],['单日换手上限',pct(cf.turnoverPct)],
      ['手续费 / 滑点',raw(cf.feeBps)+' / '+raw(cf.slippageBps)+' 基点'],['当地截止日',cf.endDate]])+
      section('触发与结算',t?facts([
        ['触发条件',list(t.reasons).map(why).join('、')],['触发时间 · 北京',stamp(t.at)],
        ['触发净值',money(t.nav,currency)],['最终净值',v.settled?money(v.nav,currency):'尚未结算'],
        ['结算差额原因',v.settled?why(b.settlement?.reason):'待平仓后确认']
      ]):item('未记录退出触发。达到目标、触及亏损线或到期时，先取消未成交委托，再等待可信开盘价模拟平仓。'))+
      section('本轮执行成本',facts([['证券手续费',money(b.fees,currency)],['模拟滑点',money(b.slippage,currency)],
        ['可用现金',money(b.availableCash,currency)],['已预留现金',money(b.reservedCash,currency)]]));
  }
  window.DecisionEvidence={related,list,raw,pct,money,signed,tone,short,stamp,name,position,facts,item,section,btn,days,status,links,
    evidence,dayDetail,stock,roundLinks,permission,protection};

})();
