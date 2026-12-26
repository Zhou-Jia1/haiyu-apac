'use strict';
const {execution}=require('./net-edge-cost');

const sum=xs=>xs.reduce((n,x)=>n+x,0);
const positive=x=>Number.isFinite(x)&&x>0;
const passive=b=>b.group==='C'||b.group==='D';
const trusted=(q,key)=>positive(q?.volume)&&positive(q[key]);
const forced=o=>o.kind==='RISK'||o.kind==='EXIT';
const EPS=1e-8;
const atTarget=(amount,initial)=>amount+EPS>=initial*110/100;
// Preserve the exact inventory when converting a full sale through value /
// close. Do not erase an economic residual after booking a smaller fill.
const exactSale=(qty,held)=>held-qty<=held*Number.EPSILON*8?held:qty;

function newBook(group,initial=100000,prior={}){
  return {group,initial,cash:initial,positions:{},nav:initial,marketValue:0,
    peak:prior.peak??initial,roundPeak:initial,roundDrawdownPct:0,
    observedMaxDrawdownPct:prior.observedMaxDrawdownPct??0,
    maxDrawdownPct:prior.valuationComplete===false?null:prior.observedMaxDrawdownPct??0,
    valuationComplete:prior.valuationComplete??true,benchmarkComplete:true,
    orders:[],pending:[],fills:[],gaps:[],curve:[],trigger:null,
    complete:false,comparable:false,settledOn:null,final:null,targetMet:null};
}

function submit(b,order){
  b.orders.push(order);
  b.pending.push(order);
}

function gap(b,order,date,reason){
  const {symbol,decision,kind}=order;
  b.gaps.push({symbol,decision,kind,date,reason});
  if(kind==='PASSIVE')b.benchmarkComplete=false;
}

// Fees have discontinuous minima and stamp-duty steps. Search on the all-in
// signed cash flow, never calculate a fee from the rounded display value.
function affordable(symbol,open,limit,budget,multiplier){
  if(!positive(budget))return 0;
  let lo=0,hi=Math.min(limit??Infinity,budget/open);
  if(!positive(hi))return 0;
  const fits=q=>{
    const {value,fee,cashFlow}=execution(symbol,'buy',q,open,multiplier);
    // Adding a sub-ULP principal to the minimum fee can round back to the
    // fee alone. Require the principal to fit independently as well.
    return budget>fee&&value<=budget-fee&&-cashFlow<=budget;
  };
  if(fits(hi))return hi;
  for(let i=0;i<54;i++){
    const mid=(hi+lo)/2;
    if(mid===lo||mid===hi)break;
    if(fits(mid))lo=mid;
    else hi=mid;
  }
  return lo;
}

// An older risk reduction can be delayed until a stronger limit or a full
// exit is also executable. Apply in submission order, charge one trade, and
// on a missing open keep only the forced instructions alive.
function batches(ready){
  const buys=[],sales=new Map();
  for(const order of ready){
    if(order.side==='buy'){buys.push(order);continue;}
    if(!sales.has(order.symbol))sales.set(order.symbol,[]);
    sales.get(order.symbol).push(order);
  }
  return {sales,buys};
}

function saleAllocation(orders,held){
  const sources=[];
  let left=held;
  for(const o of orders){
    const next=forced(o)?Math.min(left,o.keepQty):Math.max(0,left-o.qty);
    if(next<left)sources.push({kind:o.kind,decision:o.decision,qty:left-next});
    left=next;
  }
  const qty=exactSale(held-left,held);
  if(sources.length)sources.at(-1).qty=qty-sum(sources.slice(0,-1).map(s=>s.qty));
  return {qty,sources};
}

function buyCapacity(b,exposure){
  if(!exposure)return Infinity; // Passive groups have only a cash budget.
  let room=exposure.limit;
  for(const [s,qty] of Object.entries(b.positions)){
    const reference=exposure.marks[s];
    if(!positive(reference))return 0;
    room-=qty*reference;
  }
  return Math.max(0,room);
}

function match(b,{day,date,quotes,multiplier=1}){
  const ready=b.pending.filter(o=>o.decision<date).sort((a,c)=>
    a.decision.localeCompare(c.decision)||a.symbol.localeCompare(c.symbol));
  b.pending=b.pending.filter(o=>o.decision>=date);
  const {sales,buys}=batches(ready);
  const miss=(batch,reason)=>{
    for(const o of batch){
      gap(b,o,date,reason);
      if(forced(o))b.pending.push(o);
    }
  };
  const fill=(order,qty,open,trade,sources)=>{
    const {symbol,side}=order,held=b.positions[symbol]??0;
    const {decision,kind:origin}=sources?.at(-1)??order;
    const kind=origin==='STRATEGY'&&sources?.some(s=>s.kind==='RISK')?'MIXED':origin;
    const left=side==='sell'?held-qty:held+qty;
    if(left>0)b.positions[symbol]=left;
    else delete b.positions[symbol];
    b.cash+=trade.cashFlow;
    b.fills.push({symbol,side,decision,date,confirmedOn:day,kind,qty,open,...trade,
      ...(sources?.length>1?{sources}:{})});
  };
  // A tiny sale may cost more than it yields. Post valid credits before
  // such debits, preserving submission date and symbol order within each.
  const debits=[];
  for(const [symbol,batch] of sales){
    const {qty,sources}=saleAllocation(batch,b.positions[symbol]??0);
    if(!qty)continue;
    if(!trusted(quotes[symbol],'open')){miss(batch,'NO_OPEN');continue;}
    const {open}=quotes[symbol],trade=execution(symbol,'sell',qty,open,multiplier);
    if(trade.cashFlow<0)debits.push({batch,qty,open,trade,sources});
    else fill(batch.at(-1),qty,open,trade,sources);
  }
  for(const {batch,qty,open,trade,sources} of debits){
    if(b.cash+trade.cashFlow<0)miss(batch,'INSUFFICIENT_CASH');
    else fill(batch.at(-1),qty,open,trade,sources);
  }
  // Revalue remaining shares at the decision's closes. Failed sales supply
  // neither cash nor headroom, even if a new name opens much cheaper.
  if(buys.length){
    const capacity=buyCapacity(b,buys[0].exposure);
    const requested=sum(buys.map(o=>o.budget));
    const ratio=Math.min(1,b.cash/requested,capacity/requested);
    for(const order of buys){
      const {symbol}=order;
      if(!trusted(quotes[symbol],'open')){miss([order],'NO_OPEN');continue;}
      const {open}=quotes[symbol];
      const qty=affordable(symbol,open,order.qty===null?null:order.qty*ratio,
        Math.min(b.cash,order.budget*ratio),multiplier);
      if(!qty){miss([order],capacity<=EPS?'EXPOSURE_LIMIT':'INSUFFICIENT_CASH');continue;}
      const held=b.positions[symbol]??0;
      if(held+qty===held){miss([order],'QUANTITY_PRECISION');continue;}
      fill(order,qty,open,execution(symbol,'buy',qty,open,multiplier));
    }
  }
  // A contingent sell-all may now be redundant: its earlier buy missed, or
  // an earlier sale disposed of the entire confirmed holding.
  b.pending=b.pending.filter(o=>o.side==='buy'||b.positions[o.symbol]||
    b.pending.some(p=>p.symbol===o.symbol&&p.side==='buy'));
}

function settle(b,day){
  if(!b.trigger||b.complete||b.pending.length||Object.keys(b.positions).length)return;
  b.complete=true;
  b.comparable=b.valuationComplete&&b.benchmarkComplete;
  b.settledOn=day;
  b.final=b.cash;
  b.targetMet=atTarget(b.final,b.initial);
}

// date is the last confirmed quote session; day is the following evening.
// A fresh round reuses that evening but never duplicates the preceding mark.
function confirm(b,{day,date,quotes,first=false,multiplier=1}){
  if(!b.complete)match(b,{day,date,quotes,multiplier});
  let value=0;
  for(const [symbol,qty] of Object.entries(b.positions)){
    if(!trusted(quotes[symbol],'close')){
      b.gaps.push({date,symbol,reason:'NO_CLOSE'});
      b.valuationComplete=false;
      value=null;
    }else if(value!==null)value+=qty*quotes[symbol].close;
  }
  b.marketValue=value;
  b.nav=value===null?null:b.cash+value;
  let drawdownPct=null,exposurePct=null;
  b.roundDrawdownPct=null;
  if(b.nav!==null){
    b.peak=Math.max(b.peak,b.nav);
    b.roundPeak=Math.max(b.roundPeak,b.nav);
    drawdownPct=100*(1-b.nav/b.peak);
    b.roundDrawdownPct=100*(1-b.nav/b.roundPeak);
    b.observedMaxDrawdownPct=Math.max(b.observedMaxDrawdownPct,drawdownPct);
    exposurePct=b.nav>0?100*value/b.nav:0;
  }
  b.maxDrawdownPct=b.valuationComplete?b.observedMaxDrawdownPct:null;
  if(!first)b.curve.push({date,confirmedOn:day,cash:b.cash,marketValue:value,nav:b.nav,
    positions:{...b.positions},exposurePct,drawdownPct,roundDrawdownPct:b.roundDrawdownPct});
  settle(b,day);
}

function flatten(b,day,kind){
  // Only today's ordinary instructions may be revoked. An older order may
  // already have traded this morning, although we cannot see that bar yet.
  b.pending=b.pending.filter(o=>o.decision<day||forced(o));
  const names=new Set([...Object.keys(b.positions),...b.pending.filter(o=>o.side==='buy').map(o=>o.symbol)]);
  for(const symbol of names){
    if(b.pending.some(o=>o.symbol===symbol&&o.keepQty===0))continue;
    submit(b,{symbol,side:'sell',decision:day,kind,keepQty:0});
  }
}

function desiredValue(group,heldValue,weightPct,nav){
  if(group==='N'&&heldValue>0&&weightPct>0)return heldValue;
  return weightPct*nav/100;
}

function exposureLimit(regime,{nav,roundPeak}){
  if(regime==='highRisk')return 0;
  // Compare currency amounts: 100*(1-nav/peak) can round an exact 2.5% down.
  return regime==='down'||nav<=roundPeak*975/1000+EPS?45:90;
}

// Cap by name before scaling aggregate exposure. A forced reduction specifies
// a ceiling on remaining shares, not a second sale of unconfirmed quantities.
function risk(b,{day,quotes,multiplier=1},limitPct){
  const values={},names=Object.keys(b.positions);
  // Estimate costs only once a cap is breached, using confirmed closes.
  // Otherwise the trim itself pushes exposure just above the same limit,
  // causing an endless sequence of minimum charges even in a flat market.
  let net=b.nav;
  for(let iteration=0;iteration<32;iteration++){
    for(const s of names)values[s]=Math.min(b.positions[s]*quotes[s].close,net*.25);
    const gross=sum(Object.values(values));
    const scale=gross>0?Math.min(1,net*limitPct/100/gross):1;
    let costs=0;
    for(const s of names){
      values[s]*=scale;
      const close=quotes[s].close,qty=b.positions[s]-values[s]/close;
      if(qty*close<=EPS)continue;
      const {fee,slippage}=execution(s,'sell',qty,close,multiplier);
      costs+=fee+slippage;
    }
    const next=Math.max(0,b.nav-costs);
    if(net-next<=EPS)break;
    net=next;
  }
  for(const s of names){
    const keepQty=values[s]/quotes[s].close;
    const prior=b.pending.filter(o=>o.symbol===s&&forced(o));
    const ceiling=Math.min(b.positions[s],...prior.map(o=>o.keepQty));
    if((ceiling-keepQty)*quotes[s].close>EPS){
      submit(b,{symbol:s,side:'sell',decision:day,kind:'RISK',keepQty});
    }
    values[s]=Math.min(ceiling,keepQty)*quotes[s].close;
  }
  return {values,limit:net*limitPct/100};
}

function rebalance(b,{day,date,quotes,symbols,signal},values,limit){
  const desired={},held=sum(Object.values(values));
  for(const s of symbols){
    const weight=Math.min(25,signal.targets[s]??0);
    if(!trusted(quotes[s],'close')){
      if(weight>0)gap(b,{symbol:s,decision:day,kind:'STRATEGY'},date,'NO_REFERENCE');
      continue;
    }
    desired[s]=desiredValue(b.group,values[s]??0,weight,b.nav);
  }
  // N cannot fund an addition by trimming a retained name. Its residual
  // envelope is shared pro rata by new names only.
  const retained=b.group==='N'?sum(Object.keys(desired).filter(s=>values[s]).map(s=>desired[s])):0;
  const adjustable=sum(Object.values(desired))-retained;
  const scale=adjustable>0?Math.min(1,Math.max(0,limit-retained)/adjustable):1;
  const sells=[],buys=[];
  for(const [symbol,target] of Object.entries(desired)){
    const current=values[symbol]??0;
    const delta=target*(b.group==='N'&&current?1:scale)-current;
    if(Math.abs(delta)<=EPS)continue;
    const item={symbol,amount:Math.abs(delta),close:quotes[symbol].close};
    if(delta<0)sells.push(item);
    else if(!b.pending.some(o=>o.symbol===symbol))buys.push(item);
  }
  const budget=b.nav*.5,totalSell=sum(sells.map(o=>o.amount)),sales=Math.min(budget,totalSell);
  for(const {symbol,amount,close} of sells){
    const qty=exactSale(amount/close*(sales/totalSell),b.positions[symbol]);
    submit(b,{symbol,side:'sell',decision:day,kind:'STRATEGY',qty});
  }
  const room=Math.min(budget-sales,limit-held+sales),requested=sum(buys.map(o=>o.amount));
  if(room<=EPS||!requested)return;
  const marks=Object.fromEntries(Object.keys(b.positions).map(s=>[s,quotes[s].close]));
  const exposure={limit,marks};
  for(const {symbol,amount,close} of buys){
    const budget=amount*Math.min(1,room/requested);
    submit(b,{symbol,side:'buy',decision:day,kind:'STRATEGY',qty:budget/close,budget,exposure});
  }
}

function decide(b,context){
  if(b.complete||b.trigger)return;
  const {day,date,quotes,signal,due,first,expiry,symbols,proxy}=context;
  const active=!passive(b);
  const hit=active&&b.nav!==null?(atTarget(b.nav,b.initial)?'TARGET':b.nav<=b.initial*95/100+EPS?'LOSS':null):null;
  if(hit||expiry){
    b.trigger={day,date,nav:b.nav,reason:hit??'EXPIRY',expiry:Boolean(expiry)};
    flatten(b,day,'EXIT');
    settle(b,day);
    return;
  }
  if(!active){
    if(!first)return;
    const names=b.group==='D'?[proxy]:symbols;
    for(const symbol of names){
      const order={symbol,decision:day,side:'buy',kind:'PASSIVE',budget:b.initial/names.length,qty:null};
      if(!trusted(quotes[symbol],'close'))gap(b,order,date,'NO_REFERENCE');
      else submit(b,order);
    }
    return;
  }
  if(signal.regime==='highRisk')return flatten(b,day,'RISK');
  if(b.nav===null)return;
  const {values,limit}=risk(b,context,exposureLimit(signal.regime,b));
  if(due&&['up','down','range'].includes(signal.regime))rebalance(b,context,values,limit);
}

module.exports={newBook,confirm,decide};
