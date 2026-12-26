'use strict';
// The legacy book is a pure calculation, never an existing mandate or Paper account.
const {createBook,advanceBook,pauseBook,applyProposal,cancelPending}=require('./mandate-book');
const pending=b=>b.orders.filter(o=>o.status==='PENDING');
const unique=xs=>[...new Set(xs)];
const holdings=b=>Object.keys(b.positions);
const blockedBuy=(o,members)=>o.kind==='STRATEGY'&&o.side==='BUY'&&!members?.has(o.symbol);
// Project the same cancellation into shortlist selection before the online
// scan. Holdings and benchmark inputs are required regardless of membership.
const required=(b,members)=>unique([...holdings(b),...pending(b)
  .filter(o=>members===undefined||!blockedBuy(o,members)).map(o=>o.symbol)]);
const priority=(b,members)=>unique([...required(b,members),...required(b.benchmark)]);
function initial(config,at) {
  // The legacy constructor seeds a reference sleeve. We defer its actual mandate
  // until a verified shortlist exists. The strategy starts entirely in cash.
  const b=createBook({...config,symbols:['CASH']},at);
  Object.assign(b.benchmark,{orders:[],reservedCash:0,availableCash:config.capital});
  return b;
}
function bindBaseline(goal,symbols,at){
  if(goal.baselineSymbols.length||!symbols.length||goal.book.state!=='RUNNING')return;
  goal.baselineSymbols=[...symbols];goal.baselineAt=at;
  goal.book.benchmark=createBook({...goal.config,symbols},at).benchmark;
}
function pause(b,c,at,day){
  // Pausing discretionary exposure does not rewrite the independent buy-and-
  // hold comparator. An actual exit lock, not a pause, ends both mandates.
  return pauseBook(b,c,{at,day});
}
function applyTargets(b,c,{at,day,targets}){
  const working=pending(b).filter(o=>o.kind==='STRATEGY'),retainedOrders=[];
  const changes=targets.filter(t=>{
    const matches=working.filter(o=>o.symbol===t.symbol),o=matches[0];
    if(matches.length!==1||o.weightPct!==t.weightPct||!Number.isFinite(o.qty)||o.qty<=0)return true;
    const held=b.positions[t.symbol]?.qty||0,quote=b.latestBars[t.symbol];
    if(!b.complete||!quote?.traded||quote.date!==b.latestDay||!(quote.close>0))return true;
    const delta=b.nav*t.weightPct/100/quote.close-held;
    // An identical weight reaffirms the originally filed quantity and spending
    // ceiling; a fresh close does not reprice the order or move its effective
    // date. Never preserve a wrong-side order, an unaffordable-by-construction
    // BUY (missing budget), or a SELL exceeding the actual holding.
    const usable=o.side==='BUY'?delta>=1e-8&&Number.isFinite(o.budget)&&o.budget>0:
      o.side==='SELL'&&delta<=-1e-8&&o.qty<=held+1e-8&&(t.weightPct!==0||Math.abs(o.qty-held)<1e-8);
    if(!usable)return true;
    retainedOrders.push(o.id);return false;
  });
  // applyProposal includes untouched pending orders in exposure/turnover
  // checks on the remaining changes. A zero target on a still-cash BUY is a
  // real instruction: cancel it and release its reserved cash.
  return {book:applyProposal(b,c,{at,day,targets:changes}),retainedOrders,changes:changes.length};
}
function advance(goal,inputs,at,day,session,members){
  let b=goal.book;
  if(b.state==='SETTLED')return b;
  // Release reserved cash before any historical open, even on an empty scan.
  // Reductions, forced exits and the independent benchmark keep their mandate.
  cancelPending(b,o=>blockedBuy(o,members),at,members?'REMOVED_FROM_CATALOG':'CATALOG_UNAVAILABLE');
  const syms=unique([...priority(b),...Object.keys(inputs)]);
  const c={...goal.config,symbols:syms};
  const dates=new Map();
  for(const s of syms)for(const bar of inputs[s]?.bars||[]){
    if(bar.date>day||session(c.mode,bar.date)!==true)continue;
    if(!dates.has(bar.date))dates.set(bar.date,{});
    // Unknown or zero volume is never a trustworthy executable open.
    dates.get(bar.date)[s]=[{...bar,volume:bar.volume??0}];
  }
  const all=[...dates.keys()].sort(), start=goal.createdDay;
  let current=null;
  for(let i=1;i<=14;i++){
    const date=new Date(Date.parse(day)-i*86400000).toISOString().slice(0,10),v=session(c.mode,date);
    if(v===true){current=date;break;}if(v!==false)break;
  }
  const lastPre=all.filter(d=>d<start).at(-1);
  const due=all.filter(d=>(d>=start||d===lastPre)&&(!b.cursor||d>=b.cursor||
    [b,b.benchmark].some(a=>pending(a).some(o=>o.kind==='EXIT'&&d>o.decisionDay&&d>(o.afterFillDay||'')&&dates.get(d)[o.symbol]))));
  if(!due.length)return advanceBook(b,c,{at,day,bars:{}});
  for(const date of due){
    const bars=dates.get(date);
    // Each sleeve independently consumes at most the reported daily volume.
    // A remainder is the SAME exit instruction, never backdated or doubled
    // when a previously ingested bar is returned on subsequent scans.
    const partial=[];
    for(const key of ['strategy','benchmark']){
      const a=key==='strategy'?b:b.benchmark;
      for(const o of pending(a)){
        if(date<=o.decisionDay)continue;
        const volume=bars[o.symbol]?.[0]?.volume;
        if(o.afterFillDay&&date<=o.afterFillDay){o.status='WAIT_DATE';continue;}
        const maxRequested=o.qty??(o.budget/(bars[o.symbol]?.[0]?.open*(1+c.slippageBps/10000)*(1+c.feeBps/10000)));
        if(volume>0&&volume<maxRequested){
          partial.push({key,id:o.id,qty:o.qty,original:{...o}});o.qty=volume;
        }
      }
    }
    // Replay only previously filed orders at historical opens. An intervening
    // peak or trough while the machine was off is NOT a present-day exit signal.
    // Pin history and its valuation, but evaluate price triggers only on the
    // most recent confirmed exchange session. Expiry remains unconditional.
    const limits=date===current?c:{...c,targetPct:Number.MAX_VALUE,lossPct:Number.MAX_VALUE};
    b=advanceBook(b,limits,{at,day,bars});
    for(const a of [b,b.benchmark])for(const o of a.orders)if(o.status==='WAIT_DATE')o.status='PENDING';
    for(const p of partial){
      const a=p.key==='strategy'?b:b.benchmark,o=a.orders.find(o=>o.id===p.id);
      o.qty=p.qty;
      if(o.status!=='FILLED')continue;
      const f=a.fills.find(f=>f.orderId===o.id),left=a.positions[o.symbol]?.qty||0;
      if(f){f.requestedQty=p.qty;if(f.qty>=bars[o.symbol][0].volume){f.reason='PARTIAL_AVAILABLE_VOLUME';o.reason=f.reason;}}
      // A partially filled ordinary order closes; its unfilled budget is released.
      // Only the standing liquidation mandate carries the remainder forward.
      if(o.kind==='EXIT'&&left>0)a.orders.push({...p.original,id:'X'+(a.orders.length+1),qty:left,afterFillDay:date,parentOrderId:o.id});
    }
    if(b.state==='SETTLED')break;
  }
  return b.state!=='SETTLED'&&b.latestDay!==current?advanceBook(b,c,{at,day,bars:{}}):b;
}
module.exports={initial,bindBaseline,pause,applyTargets,advance,required,priority,unique};
