(() => {
  'use strict';
  function ripple(){
 let lines='';
 for(let i=0;i<18;i++)lines+=`<path d="M0 ${130-i*2} Q50 ${94-i*8} 105 ${100-i*3} T192 ${58-i*4} T300 ${40-i*5}" stroke="currentColor" stroke-width="1" fill="none"/>`;
 return `<svg class="do-orbit do-gold" aria-hidden="true" viewBox="0 0 255 146">${lines}</svg>`;
}

  const shell=window.DecisionShell;
  if(!shell)return;
  const {esc,ic,number,read,markets}=shell;
  const {why,states,budget,story,clock}=window.DecisionRecord;
  const {list,raw,pct,money,signed,tone,short,stamp,name,position,facts,item,section,btn,days,status,
    evidence,dayDetail,stock,roundLinks,permission,protection}=window.DecisionEvidence;
  const endpoint='/api/v5/autopilot';
  const routes={'':'home','#limits':'shield','#journal':'history','#settings':'setting'};
  const ledgerTypes={holdings:'持仓',orders:'委托',fills:'成交',rounds:'决策记录'};
  const state={version:0,ledger:'holdings',accounts:[],current:null,h:null,s:null,tab:'home',catalog:[]};
  const $=s=>document.querySelector(s);
  let main,chartOff,ticker,refreshTimer;
  const go=(href,label,icon='arrow',cls='do-btn')=>`<a class="${cls}" href="${href}">${ic(icon,16)}${esc(label)}</a>`;
  const labelState=a=>states[a?.state]||'状态待核验';
  const tag=(text,warn=false)=>`<span class="hy-pill${warn?' warn':''}">${esc(text)}</span>`;
  const cmode=s=>s?.dataMode==='live'?'本机 · 公开行情':s?.dataMode==='demo'?'演示数据':'模式待确认';
  const accountKey=a=>String(a?.id||'').slice(-6).toUpperCase();
  const accountName=a=>name(a)+(state.accounts.length>1?' · '+accountKey(a):'');
  const stockName=(a,code)=>state.catalog.find(x=>x.mode===a.policy.mode&&x.symbol===code)?.name;
  const titleFor=key=>zonesTitle[key]+' · 海隅亚太交易台';
  const zonesTitle={home:'账户总览',history:'交易复盘',shield:'风险控制',setting:'系统设置'};
  function holder(id){
    return `<section class="do-panel do-message" role="status">${ic('act',26)}<p>${esc(id)}</p></section>`;
  }


  function pageTitle(a,actions){
    const title=state.tab==='home'&&a?
      `<button data-account-action="choose" class="do-choose" aria-label="切换账户">${esc(accountName(a))}${ic('down',17)}</button>`:zonesTitle[state.tab];
    const onDesk=a&&state.tab!=='setting';
    return `<div class="do-title"><div class="do-flex"><h1>${title}</h1>${onDesk?tag(labelState(a),a.state!=='RUNNING'):''}
      ${onDesk&&state.tab!=='home'?btn('choose',accountName(a),'','down'):''}
      <span class="do-meta">${esc(cmode(state.s||state.h))}${onDesk?'　/　'+esc(a.policy.currency):''}</span></div>
      <div class="do-flex do-title-actions">${actions}</div></div>`;
  }
  function assets(c){
    const {a,v,b,currency,held}=c,config=a.goal.config;
    const progress=v.progress,done=progress!==null&&progress>=100;
    const amount=v.nav===null?'待核验':number(v.nav).replace(/\.\d\d$/,match=>`<small>${match}</small>`);
    const weight=exposure(c);
    const hasDelta=v.previousDay&&!v.settled&&v.delta!==null;
    const prior=hasDelta?(Date.parse(v.day)-Date.parse(v.previousDay)===86400000?'当日盈亏':'较 '+short(v.previousDay)+' 估值'):'当日盈亏';
    const excess=done&&v.remaining<0;
    return `<section class="do-assets" aria-label="资产与收益目标"><div class="do-bal">
      <div><div class="do-muted">账户净值 · ${esc(currency)}${v.day?'　'+esc(v.day)+(v.settled?' 已结算':' 收盘'):''}</div>
      <strong data-nav-value class="${v.nav===null?'is-pending':''}">${amount}</strong></div>
      ${btn('risk',v.settled?'已结算':held.length?'总仓位 '+pct(weight):'当前空仓','','right','do-position')}</div>
      <div class="do-split"><div><span>${esc(prior)}</span><strong class="${tone(hasDelta?v.delta:null)}">${hasDelta?signed(v.delta):'—'}</strong></div>
      <div><span>累计净收益</span><strong class="${tone(v.profit)}">${signed(v.profit)}</strong></div>
      <div><span>${excess?'已超出目标':done?'已达到目标':'距目标还差'}</span><strong>${number(excess?-v.remaining:v.remaining)}</strong></div></div>
      <div class="do-route"><div class="do-between"><span>收益进度 <b class="do-gold">${progress===null?'待核验':number(progress,1)+'%'}</b></span>
      <span>亏损线 ${signed(-config.lossPct,true)}</span></div>
      <div class="do-progress" aria-hidden="true"><i style="width:${Math.max(0,Math.min(100,progress??0))}%"></i></div>
      <div class="do-between"><span>当前 <b class="${tone(v.returnPct)}">${signed(v.returnPct,true)}</b></span>
      <span>目标 <b>${signed(config.targetPct,true)}</b></span></div></div>
      <div class="do-basis do-between"><span>本轮本金 <b>${number(v.capital)}</b></span><span>目标收益 <b>${number(v.target)}</b></span></div>
      </section>`;
  }
  function exposure(c){
    if(!c.v.nav||!c.held.every(([,p])=>Number.isFinite(p.marketValue)))return null;
    return c.held.reduce((sum,[,p])=>sum+p.marketValue,0)*100/c.v.nav;
  }
  function conclusion(c){
    const {a,s,b,r}=c;
    const now=story(a,s,r);
    const round=now.current?r:null;
    const {orders,fills}=days(b,now.day);
    const selected=round?.selected??round?.report?.selected;
    const facts=[[round?.report?.checkedCount,'检查'],[Array.isArray(selected)?selected.length:null,'入围'],
      [Array.isArray(b.orders)?orders.length:null,'新委托'],[Array.isArray(b.fills)?fills.length:null,'成交']];
    const counters=facts.map(([n,t],i)=>`<span>${i?ic('right',13):''}<b>${raw(n)}</b>${t}</span>`).join('');
    let source='今天尚未记录决策';
    if(round)source=[round.proposal?.generationStatus==='demo-local-rule'?'本地演示规则':
      round.receipt?.model||(round.status==='UNKNOWN'?'本轮记录':why(round.status)),stamp(round.decisionAt||round.at,false)].join(' · ');
    else if(r)source='上次 '+r.day+' · '+why(r.reason||r.status);
    else if(a.state==='SETTLED')source='结算于 '+stamp(b.settlement?.at);
    return `<section class="do-thesis">${ripple()}<div><div class="do-key">${ic('spark',18)}今日决策　/　${esc(short(now.day))}</div>
      <h2>${esc(now.title)}</h2><p>${esc(now.why)}</p></div>
      <div class="do-counts" aria-label="当日处理记录">${counters}</div>
      <footer><span>${esc(source)}</span>${btn('reason',round?'查看判断依据':r?'上次检查依据':'查看运行条件')}</footer></section>`;
  }


  function ledger(c){
    const {a,b,v,held,currency}=c;
    const tab=state.ledger;
    const symbol=code=>{
      const title=stockName(a,code);
      return `<button class="do-stock" data-account-action="stock" data-value="${esc(code)}">${title?`<span class="do-monogram">${esc(title[0])}</span>`:''}
        <span>${esc(title||code)}${title?`<small>${esc(code)}</small>`:''}</span></button>`;
    };
    const tabs=Object.entries(ledgerTypes).map(([id,title])=>
      `<button type="button" data-ledger="${id}" aria-pressed="${id===tab}">${title}${id==='holdings'?`<small>${held.length}</small>`:''}</button>`).join('');
    const brief=tab==='holdings'?held.length?'总仓位 '+pct(exposure(c)):'可用 '+number(b.availableCash):
      tab==='orders'?'待成交 '+list(b.orders).filter(x=>x.status==='PENDING').length+' 笔':tab==='fills'?currency:'已载入 '+v.rounds.length+' 条';
    let heads,rows,empty,help;
    if(tab==='holdings'){
      heads=['证券','持仓数量','市值（'+currency+'）','占净值'];
      rows=held.map(([s,p])=>[symbol(s),raw(p.qty),number(p.marketValue),v.nav===null?'—':pct(p.weightPct)]);
      empty='当前没有持仓';
      help=list(b.orders).some(o=>o.status==='PENDING')?'已有委托待成交，可切到「委托」查看。':'模拟成交确认后，这里会显示持仓数量和占比。';
    }else if(tab==='orders'){
      heads=['证券','委托日','方向','委托 / 已成交','当前状态'];
      rows=list(b.orders).slice().reverse().map(o=>[symbol(o.symbol),esc(o.decisionDay),esc(why(o.side)),raw(o.qty)+' / '+raw(o.filledQty),esc(status(o))]);
      empty='本轮还没有委托';help='模型提案通过风控后，实际登记的委托才会出现在这里。';
    }else if(tab==='fills'){
      heads=['证券','开盘日','方向 / 数量','模拟成交价'];
      rows=list(b.fills).slice().reverse().map(f=>[symbol(f.symbol),esc(f.date),esc(why(f.side))+' '+raw(f.qty),number(f.price)]);
      empty='本轮还没有成交';help='模拟成交按委托日之后的可信开盘价核对。';
    }else{
      heads=['记录日','行情截止','结果','依据'];
      rows=v.rounds.map(r=>[btn('round',r.day,r.day,''),esc(r.asOf||r.report?.asOf||'—'),esc(why(r.reason||r.status)),btn('round','查看',r.day)]);
      empty='本轮还没有决策记录';help='服务完成检查后，这里会记录提案、跳过或未执行的原因。';
    }
    return `<div class="do-ledger-top"><div class="do-tabs" role="group" aria-label="本轮账本">${tabs}</div><span>${esc(brief)}</span></div>
    <div data-ledger-body class="do-scroll" tabindex="0" role="region" aria-label="${ledgerTypes[tab]}">${rows.length?
      `<table class="do-table"><thead><tr>${heads.map(h=>`<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(cells=>`<tr>${cells.map(x=>`<td>${x}</td>`).join('')}</tr>`).join('')}</tbody></table>`:
      `<div class="do-empty">${ic(tab==='holdings'?'layers':'brief',27)}<strong>${empty}</strong><p>${help}</p>${tab==='holdings'&&v.rounds.length?btn('round','查看最近一次检查',v.rounds[0].day):''}</div>`}</div>`;
  }


  function trail(c){
    const {a,s,r,b}=c;
    const date=clock(a.policy.mode).day;
    const limit=budget(a,s),today=r?.day===date?r:null;
    const counts=days(b,date);
    const steps=[
      ['clock','定时检查',limit.scheduled==null?'服务未报告调度范围':limit.scheduled?
        (a.auth?.scheduled?'服务已开启 · 账户已授权':'服务已开启 · 账户未授权'):'服务调度已关闭'],
      ['scan','市场扫描',today?.report?'已检查 '+raw(today.report.checkedCount)+' 只 · 截至 '+(today.asOf||today.report.asOf||'未确认'):
        today?why(today.reason||today.status):'今日暂无扫描报告'],
      ['spark','提案与风控',today?status(today):'今日暂无决策记录'],
      ['layers','模拟执行',`今日委托 ${counts.orders.length} 笔 · 开盘成交 ${counts.fills.length} 笔`]
    ];
    return `<section class="do-panel do-trail"><ol>${steps.map(([icon,title,content])=>`<li><span>${ic(icon,14)}</span><div><h3>${title}</h3><p>${esc(content)}</p></div></li>`).join('')}</ol>
      <div class="do-between"><span>${esc(limit.usage)}</span>${btn('permission','授权与检查条件')}</div></section>`;
  }
  function footer(c){
    return `<footer class="do-footer do-between"><span>仅模拟 · ${c?.v?.day?'资产日期 '+esc(c.v.day):'净值以本轮已核实的记录为准'} · 时间为北京时间，成交日按市场当地日期</span>
      ${btn('refresh','重新读取账本','','history')}</footer>`;
  }
  function sheet(c){
    return pageTitle(c.a,btn('records','决策记录','','history','do-btn')+go('/autopilot.html','托管管理','setting'))+
      `<div class="do-spot">${conclusion(c)}${assets(c)}</div>
       <div class="do-desk"><section class="do-panel" data-asset-chart></section><section class="do-panel do-ledger">${ledger(c)}</section></div>`+
       trail(c)+footer(c);
  }
  function limits(c){
    return pageTitle(c.a,go('/workbench.html#risk','风控检查与操作','shield'))+
      `<div class="do-duo"><section class="do-panel do-read"><h2>风险边界 · ${esc(c.currency)}</h2>${protection(c)}</section>
       <section class="do-panel do-read"><h2>授权与检查</h2>${permission(c)}
       ${section('当前状态',item(story(c.a,c.s,c.r).why)+go('/autopilot.html','托管管理','setting'))}
       ${section('其他账户',item('名单目标和影子盘使用各自的本金与记录，不计入此账户的净值。')+otherDesks())}</section></div>`+footer(c);
  }
  function journal(c){
    return pageTitle(c.a,go('/workbench.html#review','研究复盘中心','history')+go('/fusion.html#desk?view=terminal','历史实验复盘','lab'))+
      `<div class="do-review"><section class="do-panel do-read"><h2>本轮记录 · ${esc(c.currency)}</h2>
      ${facts([['当前目标净收益',signed(c.v.returnPct,true)],['已确认成交',list(c.b.fills).length+' 笔'],['手续费',number(c.b.fees)],['模拟滑点',number(c.b.slippage)]])}
      ${item('选择日期核对当日开盘成交与收盘决策。点击证券代码，可查看本轮关联记录。')}</section>
      <section class="do-panel do-ledger">${ledger(c)}</section></div>`+
      `<section class="do-panel do-wide-chart" data-asset-chart></section>`+footer(c);
  }
  function otherDesks(){
    const has=f=>state.h?.features?.includes(f);
    return `<div class="do-flex">${has('goal-mandate-v1')?go('/workbench.html#mandates','名单目标','target'):''}
      ${has('shadow-desk-v1')?go('/workbench.html#shadow','影子盘','layers'):''}</div>`;
  }
  function inactive(c){
    const disabled=state.s?.enabled===false,readOnly=state.s?.fusionPolicy?.readOnly;
    const action=state.tab==='history'?go('/workbench.html#review','研究复盘中心','history')+go('/fusion.html','历史实验复盘','lab'):
      state.tab==='shield'?go('/workbench.html#risk','风控检查与操作','shield'):'';
    const text=c?'尚未启动目标':disabled?'托管账户功能未启用':'还没有模拟账户';
    const intro=disabled?'当前服务未开放自主选股账户，仍可使用已开启的研究功能。':
      readOnly?'当前服务为只读模式。可查看托管设置和历史研究，不能在这里创建或启动目标。':
      c?'账户已保存。进入托管管理，核对授权并设定本轮收益目标。':'创建模拟账户、设置资金与风险预算，再确认收益目标。自动检查需要单独授权。';
    return pageTitle(c?.a,action)+`<section class="do-spot do-start"><div class="do-thesis">${ripple()}
      <div><div class="do-key">${ic('spark')}账户准备</div><h2>${text}</h2><p>${intro}</p></div>
      <div class="do-flex">${disabled?'':go('/autopilot.html',readOnly?'查看托管设置':c?'设置收益目标':'创建模拟账户','target','do-btn primary')}${go('/fusion.html','查看历史研究','lab')}</div></div>
      <div class="do-read"><h2>${c?'当前账户':'开始前先确认'}</h2>${c?facts([['账户现金',money(c.a.cash,c.currency)],['账户币种',c.currency],['单票仓位上限',pct(c.a.policy.singlePct)],['亏损线',signed(-c.a.policy.lossPct,true)]])+item(budget(c.a,c.s).usage)+btn('permission','查看账户授权'):
        item('本金只用于本机模拟。收益目标是退出条件，不是预期收益。')+item('策略实验使用独立的历史数据，不会计入账户盈亏。')+otherDesks()}</div></section>`+footer(c);
  }


  function settings(){
    const {h,s,model:m}=state,bridge=h?.bridge,policy=h?.fusionPolicy||s?.fusionPolicy;
    const ready=list(bridge?.workers).filter(w=>w.ready).length;
    const bridgeNames=new Map([['running','运行中'],['starting','正在启动'],['stopping','正在停止'],['stopped','已停止']]);
    const scheduling=policy?.backgroundScheduling===false?'已关闭':policy?.scheduledDesks?.length?
      policy.scheduledDesks.map(key=>key==='autopilot'?'自主选股账户':key).join('、'):'服务未报告';
    const inference=m?.busy?'请求处理中':m?.lastError?'最近验证失败':
      m?.verified&&m?.lastSuccessAt&&m.lastSuccessAt>=(m.lastAttemptAt??0)?'本机已验证':'尚无有效验证记录';
    return pageTitle(null,btn('refresh','重新读取','','history','do-btn'))+
      `<div class="do-duo"><section class="do-panel do-read"><h2>本机运行环境</h2>`+
      facts([['服务版本',h?.version],['行情模式',cmode(h)],['后台调度范围',scheduling],['服务写入',policy?.readOnly==null?'未报告':policy.readOnly?'只读':'按账户权限开放'],
        ['Bridge 状态',bridgeNames.get(bridge?.lifecycle)||'未报告'],['就绪工作进程',Array.isArray(bridge?.workers)?ready+' / '+bridge.workers.length:'未报告']])+
      section('模型与调用',facts([['托管模型',s?.provider?.configured?s.provider.model:'未配置或不可用'],['研究模型',m?.model],['研究接口',m?.protocol==='responses'?'Responses':m?.protocol],
        ['研究推理状态',m?inference:'暂时无法读取'],['最近成功 · 北京',stamp(m?.lastSuccessAt)],['网关',m?.endpointHost]])+item('模型已配置不代表提案已采纳。每次托管调用的结果以账户回执为准。'))+
      `</section><section class="do-panel do-read"><h2>显示与数据</h2>`+
      item('默认深色外观。仅在本机浏览器保存主题偏好。')+btn('theme','切换到'+(document.documentElement.dataset.theme==='dark'?'浅色':'深色')+'主题','','sun','do-btn')+
      section('数据口径',item('账户总览只显示本轮策略账本。手续费和滑点按实际模拟成交计入，模型费用独立列示。未核验的净值不参与目标进度计算。')+
      item('行情带使用本地已保存的快照，不是实时推送。浏览本页不会发起模型推理、更新行情或推进交易。')+
      go('/workbench.html#market-data','查看行情质量','markets'))+
      section('研究记录',item('导出原研究工作区的周度数据和决策计划，不包含托管账户密钥。')+go('/api/workbench/export','导出研究记录','brief'))+
      `</section></div>`;
  }


  // Only display prices already present in a local book or the read-only market cache.
  function tape(c,items=[],problem=''){
    const features=state.h?.features||[],dataEnabled=features.includes('market-data-center');
    const to=dataEnabled?'/workbench.html#market-data':'/workbench.html#market';
    const bars=Object.entries(c?.b.latestBars||{}).filter(([,x])=>x?.traded&&x.date&&Number.isFinite(x.close))
      .sort(([,a],[,b])=>b.date.localeCompare(a.date)).slice(0,5);
    if(bars.length){
      items=bars.map(([code,x])=>({label:stockName(c.a,code)||code,price:x.close,currency:c.currency,date:x.date,source:'账户日线'}));
    }
    const counts=new Map();
    for(const x of state.catalog)counts.set(x.mode,(counts.get(x.mode)||0)+1);
    const origin=c?.s?.dataMode==='demo'||state.h?.dataMode==='demo'?'演示 · ':'';
    const alt=[...counts.entries()].filter(([mode])=>markets[mode]).map(([mode,n])=>
      `<a href="${to}"><span>${markets[mode]}</span><b>${n}</b><span>只在本地目录</span></a>`).join('');
    const note=problem||(dataEnabled?'暂无已保存的展示报价':'查看市场状态');
    const fallback=`<a href="${to}" class="do-tape-link">${ic('markets',15)}${esc(origin+note)} · ${dataEnabled?'行情中心':'市场行情'}${ic('right',13)}</a>`;
    ticker.innerHTML=items.length?
      items.map(({label,price,currency,date,source})=>
        `<a href="${to}"><span>${esc(label)}</span><b>${number(price)}</b><span>${esc(currency)} · ${esc(origin+source)} ${esc(date)}</span></a>`).join('')+(problem?fallback:''):
      alt+fallback;
  }

  async function cachedTape(c){
    if(Object.values(c?.b.latestBars||{}).some(x=>x?.traded&&x.date&&Number.isFinite(x.close))){
      tape(c);
      return;
    }
    if(!state.catalog.length){
      tape(c,[],state.catalogError?'目录读取失败':'');
      return;
    }
    const market=c?.a.policy?.mode||'hk';
    const entries=[...state.catalog].sort((a,b)=>Number(b.mode===market)-Number(a.mode===market)).slice(0,5);
    const version=state.version;
    let failed=false,updateFailed=false;
    const rows=await Promise.all(entries.map(async x=>{
      try{
        const data=await read('/api/market-data/detail?'+new URLSearchParams({mode:x.mode,symbol:x.symbol}));
        if(data.instrument?.symbol!==x.symbol||data.instrument.mode!==x.mode||data.dataMode!==state.h?.dataMode)
          throw Error('行情身份不一致');
        const {quote:q,history:h,attempts}=data;
        // Match freezeMarket: the current session stays incomplete even when viewed tomorrow.
        const received=h?.receivedAt;
        const cutoff=Number.isSafeInteger(received)&&received>0&&received<=Date.now()?clock(x.mode,received).day:null;
        const bar=cutoff?list(h.bars).findLast(row=>row.date<cutoff):null;
        const hasQuote=Number.isFinite(q?.price)&&Number.isFinite(q.capturedAt)&&q.capturedAt>0&&q.source;
        const hasBar=Number.isFinite(bar?.close)&&bar.date&&h.source;
        const failedSync=attempts?.quote?.ok===false||attempts?.history?.ok===false;
        if(failedSync)updateFailed=true;
        const note=failedSync?' · 最近更新失败':'';
        const identity={label:x.name||x.symbol,currency:x.currency};
        const quoteDay=hasQuote?clock(x.mode,q.capturedAt).day:'';
        if(hasBar&&(!hasQuote||bar.date>quoteDay||(bar.date===quoteDay&&q.freshness==='STALE')))
          return {...identity,price:bar.close,date:bar.date,source:h.source+' 收盘'+note};
        if(hasQuote)return {...identity,price:q.price,date:stamp(q.capturedAt)+' 北京',
          source:q.source+(q.freshness==='STALE'?' 过期快照':' 快照')+note};
      }catch{failed=true;}
    }));
    if(version!==state.version)return;
    const prices=rows.filter(Boolean);
    tape(c,prices,failed?'行情读取失败':!prices.length&&updateFailed?'最近更新失败':'');
  }
  function detail(action,value){
    const c=state.current;
    if(!c)return;
    const {a,v,r}=c;
    switch(action){
      case 'stock':return shell.show((stockName(a,value)||'证券明细')+' · '+value,stock(c,value));
      case 'day':return shell.show(value+' · 交易日核对',dayDetail(c,value));
      case 'reason':
      case 'round':{
        const row=action==='round'?v.rounds.find(x=>x.day===value):r;
        if(row)return shell.show(row.day+' · 判断依据',evidence(c,row));
        return shell.show('当前运行条件',item(story(a,c.s,r).why)+permission(c));
      }
      case 'risk':return shell.show('本轮风险与资产 · '+c.currency,protection(c)+go('/#limits','风险控制','shield'));
      case 'permission':return shell.show('授权与检查条件',permission(c)+go('/autopilot.html','托管管理','setting'));
      case 'records':return shell.show('本轮决策记录',(list(a.rounds).length>=120?
        item('本机接口只返回最近 120 条检查。下方仅列当前目标，较早记录可能未载入。'):'')+
        (v.rounds.length?roundLinks(v.rounds):item('已载入记录中没有本轮检查。')));
    }
  }


  function searchEntries(){
    const c=state.current;
    const codes=new Set(),entries=[];
    if(c){
      for(const [s] of c.held)codes.add(s);
      for(const v of [...list(c.b.orders),...list(c.b.fills)])codes.add(v.symbol);
      for(const r of c.v.rounds){
        entries.push({title:r.day+' · '+why(r.reason||r.status),meta:'本轮决策',run:()=>detail('round',r.day)});
        for(const code of window.DecisionEvidence.related(r))codes.add(code);
      }
      for(const {day} of c.v.points)entries.push({title:day,meta:'估值记录',run:()=>detail('day',day)});
    }
    const stocks=[...codes].filter(Boolean).map(s=>({title:[s,stockName(c.a,s)].filter(Boolean).join(' · '),meta:'本轮证券',run:()=>detail('stock',s)}));
    for(const x of state.catalog){
      if(x.mode===c?.a.policy?.mode&&codes.has(x.symbol))continue;
      stocks.push({title:x.symbol+' · '+x.name,meta:markets[x.mode]+' · 本地目录',
        run:()=>shell.show(x.name+' · '+x.symbol,facts([['证券代码',x.symbol],['市场',markets[x.mode]],['币种',x.currency],['交易所',x.exchange]])+go('/workbench.html#market-data','前往行情中心','markets'))});
    }
    return [...stocks,...entries];
  }
  function activate(event){
    const b=event.target.closest('[data-account-action],[data-ledger]');
    if(!b)return;
    if(b.dataset.ledger){
      if(!state.current)return;
      state.ledger=b.dataset.ledger;
      $('.do-ledger').innerHTML=ledger(state.current);
      $('.do-ledger [aria-pressed=true]').focus({preventScroll:true});
      return;
    }
    const {accountAction:key,value}=b.dataset;
    switch(key){
      case 'theme':shell.toggleTheme();return;
      case 'refresh':return refresh();
      case 'choose':return shell.show('切换账户',`<div class="hy-choices">${state.accounts.map(a=>
        `<button data-account-action="account" data-value="${esc(a.id)}">${ic(a.id===state.id?'check':'brief')}<strong>${esc(name(a))} · ${esc(accountKey(a))}</strong><small>${esc(labelState(a))}</small></button>`).join('')}</div>`);
      case 'account':{
        const entry=state.accounts.find(a=>a.id===value);
        if(!entry)return shell.show('账户已变化',item('该账户已不在当前列表中，请重新读取。')+btn('refresh','重新读取'));
        shell.close();
        if(entry)return loadAccount(entry);
        return;
      }
      default:return detail(key,value);
    }
  }
  function clean(){
    shell.close();
    chartOff?.();
    chartOff=null;
  }
  function render(){
    clean();
    const c=state.current;
    document.title=titleFor(state.tab);
    shell.select(state.tab);
    if(state.tab==='setting'){
      main.innerHTML=settings();
    }else if(state.error){
      main.innerHTML=pageTitle(null,btn('refresh','重试','','history','do-btn'))+
        `<section class="do-panel do-message" role="alert">${ic('act',28)}<h2>本机账本暂时无法读取</h2><p>请检查服务连接或刷新会话。${state.accounts.length?'也可切换账户。':''}</p>
        <div class="do-flex">${state.accounts.length?btn('choose','切换账户'):''}${go('/#settings','查看系统状态','setting')}</div></section>`;
    }else if(!c?.a.goal){
      main.innerHTML=inactive(c);
    }else{
      main.innerHTML=state.tab==='shield'?limits(c):state.tab==='history'?journal(c):sheet(c);
      const target=main.querySelector('[data-asset-chart]');
      if(target){
        const {points,capital}=c.v;
        chartOff=window.DecisionChart.mount(target,{points,capital,fills:list(c.b.fills),orders:list(c.b.orders),onDay:day=>detail('day',day)});
      }
    }
    shell.setIndex(searchEntries);
    scheduleRefresh();
  }

  function readerPosition(){
    const el=document.activeElement;
    let selector='';
    if(main.contains(el)){
      for(const key of ['data-ledger','data-plot-day','data-plot-range','data-account-action','href']){
        if(!el.hasAttribute(key))continue;
        selector=`[${key}="${CSS.escape(el.getAttribute(key))}"]`;
        if(el.hasAttribute('data-value'))selector+=`[data-value="${CSS.escape(el.dataset.value)}"]`;
        break;
      }
    }
    const panel=$('.do-scroll'),top=panel?.scrollTop,left=panel?.scrollLeft;
    const range=main.querySelector('[data-plot-range][aria-pressed=true]')?.dataset.plotRange;
    return ()=>{
      if(range&&range!=='0')main.querySelector(`[data-plot-range="${CSS.escape(range)}"]`)?.click();
      if(selector)main.querySelector(selector)?.focus({preventScroll:true});
      $('.do-scroll')?.scrollTo(left||0,top||0);
    };
  }
  function scheduleRefresh(){
    clearTimeout(refreshTimer);
    const a=state.current?.a;
    if(!a||!['RUNNING','EXIT_PENDING','PAUSED'].includes(a.state)||state.tab==='setting')return;
    refreshTimer=setTimeout(()=>{
      if(document.hidden||document.querySelector('dialog[open]')||getSelection()?.toString())return scheduleRefresh();
      void refresh(true);
    },clock(a.policy.mode).inWindow?60000:300000);
  }


  function selectAccount(){
    const rank={RUNNING:0,EXIT_PENDING:1,PAUSED:2,SETTLED:3,IDLE:4};
    return state.accounts.find(x=>x.id===state.id)||state.accounts.slice().sort((a,b)=>(rank[a.state]??9)-(rank[b.state]??9))[0];
  }
  async function loadAccount(entry,{silent=false,revision=++state.version,direct=true}={}){
    const changed=state.id!==entry?.id;
    state.id=entry?.id;
    if(!silent){
      clean();
      state.current=null;
      shell.setIndex(()=>[]);
      tape(null);
      main.innerHTML=holder('正在核对账户与本轮记录…');
    }
    if(changed)state.ledger=state.tab==='history'?'rounds':'holdings';
    try{
      const data=entry?await read(endpoint+'/accounts/'+encodeURIComponent(entry.id)):null;
      if(revision!==state.version)return;
      const a=data?.account;
      if(entry&&(!a||a.id!==entry.id||!a.policy||a.policy.mode!==entry.policy?.mode||a.policy.currency!==entry.policy.currency||
        (a.dataMode&&a.dataMode!==state.s?.dataMode)))throw Error('身份不一致');
      const book=a?.goal?.book;
      if(a?.goal&&(!a.goal.id||!a.goal.config||!book||!Array.isArray(book.orders)||!Array.isArray(book.fills)||
        !book.positions||typeof book.positions!=='object'||Array.isArray(book.positions)))throw Error('账本不完整');
      const b=book?{...book,orders:window.DecisionRecord.instructions(book.orders,book.fills)}:{};
      const v=window.DecisionAccount.snapshot(a);
      state.error=false;
      const windowKey=JSON.stringify(clock(a.policy.mode));
      if(silent&&!changed&&state.current&&JSON.stringify([state.current.a,state.current.s])===JSON.stringify([a,state.s])&&state.current.windowKey===windowKey){
        scheduleRefresh();
        return;
      }
      if(silent&&document.querySelector('dialog[open]')){scheduleRefresh();return;}
      state.current={a,b,v,s:state.s,currency:a.policy.currency,r:v.rounds[0],held:position(b),windowKey};
    }catch{
      if(revision!==state.version)return;
      if(silent&&document.querySelector('dialog[open]')){scheduleRefresh();return;}
      state.current=null;
      state.error=true;
    }
    const resume=silent?readerPosition():null;
    render();
    resume?.();
    if(direct)void cachedTape(state.current);
  }
  async function refresh(silent=false){
    const revision=++state.version;
    clearTimeout(refreshTimer);
    if(!silent){
      clean();
      state.current=null;
      shell.setIndex(()=>[]);
      main.innerHTML=holder('正在读取本机状态…');
    }
    const safe=path=>read(path).catch(()=>null);
    const health=safe('/api/health');
    const market=health.then(h=>h?.features?.includes('market-data-center')?safe('/api/market-data/catalog?mode=fusion&limit=100'):null);
    const [h,s,model]=await Promise.all([health,safe(endpoint),state.tab==='setting'?safe('/api/ai/status'):null]);
    if(revision!==state.version)return;
    if(silent&&document.querySelector('dialog[open]')){scheduleRefresh();return;}
    state.h=h;
    state.model=model;
    state.s=s;
    shell.setHealth(h);
    state.accounts=list(s?.accounts).filter(x=>x&&x.state!=='INVALID'&&typeof x.id==='string'&&/^[\w-]{1,128}$/.test(x.id));
    state.error=!s||!Array.isArray(s.accounts)||(s.accounts.length>0&&!state.accounts.length)||(h?.dataMode&&s.dataMode!==h.dataMode);
    if(state.error)state.accounts=[];
    const current=selectAccount();
    if(state.error||!current||state.tab==='setting'){
      state.current=null;
      render();
      tape(null);
    }else await loadAccount(current,{silent,revision,direct:false});
    const catalog=await market;
    if(revision!==state.version)return;
    state.catalogError=h?.features?.includes('market-data-center')&&(!catalog||catalog.dataMode!==h.dataMode);
    const fresh=list(catalog?.dataMode===h?.dataMode?catalog?.items:null);
    if(JSON.stringify(fresh)!==JSON.stringify(state.catalog)){
      state.catalog=fresh;
      if($('.do-ledger')&&!$('.do-ledger').contains(document.activeElement))$('.do-ledger').innerHTML=ledger(state.current);
    }
    void cachedTape(state.current);
  }


  function start(frame,redirectClassic){
    document.body.dataset.decision='true';
    shell.mount('home');
    shell.setAccountSource(()=>state.current?.a);
    frame.innerHTML=`<div class="do-tape"><nav aria-label="本机行情快照" id="do-tape"></nav></div><main data-overview></main>`;
    main=$('[data-overview]');
    ticker=$('#do-tape');
    function navigate(){
      if(redirectClassic())return;
      if(location.hash.startsWith('#desk?'))return location.reload();
      const allowed=Object.hasOwn(routes,location.hash)?location.hash:'';
      if(location.hash!==allowed||location.search)history.replaceState(null,'','/'+allowed);
      state.tab=routes[allowed];
      state.ledger=state.tab==='history'?'rounds':'holdings';
      shell.select(state.tab);
      window.scrollTo(0,0);
      void refresh();
    }
    document.addEventListener('click',activate);
    document.addEventListener('hy-theme',()=>{
      if(state.tab==='setting'&&$('[data-account-action=theme]')){
        main.innerHTML=settings();
        $('[data-account-action=theme]').focus({preventScroll:true});
      }
    });
    window.addEventListener('hashchange',navigate);
    window.addEventListener('pageshow',e=>{if(e.persisted)navigate();});
    navigate();
  }
  window.DecisionOverview={start};

})();
