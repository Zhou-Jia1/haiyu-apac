'use strict';

// Ex-post price diagnostics. Never feed a shifted price into signal construction.
const sum=(rows,k)=>rows.reduce((s,r)=>s+r[k],0);
const positive=n=>Number.isFinite(n)&&n>0;
const shifts=['earlyBuy','lateBuy','lateSell'];
function openAt(quotes,i,symbol){
  const q=quotes[i]?.[symbol];
  return q&&!q.suspended&&positive(q.open)&&positive(q.volume)?q.open:null;
}
function proxyReturn(quotes,proxy,start,end){
  if(!proxy)return null;
  const a=openAt(quotes,start,proxy),b=openAt(quotes,end,proxy);
  return a&&b?b/a-1:null;
}
function measure(buy,sell,qty,entry,exit,ctx){
  const {quotes,start,end,proxy,policy}=ctx;
  const {symbol}=buy;
  const fees=qty*(buy.fee/buy.qty+sell.fee/sell.qty);
  const slippage=qty*(buy.slippage/buy.qty+sell.slippage/sell.qty);
  const pricePnl=qty*(sell.open-buy.open);
  const proxyMove=proxyReturn(quotes,proxy,entry,exit);
  const proxyPnl=proxyMove===null?null:qty*buy.open*proxyMove;
  const fee=policy.feeBps/1e4,slip=policy.slippageBps/1e4;
  function change(i,side){
    // Keeping the other leg fixed also cancels its charges in the difference.
    if(i<start+1||i>end+5||(side==='buy'?i>=exit:i<=entry))return null;
    const price=openAt(quotes,i,symbol);
    if(price===null)return null;
    return side==='buy'?qty*(buy.open-price)*(1+slip)*(1+fee):
      qty*(price-sell.open)*(1-slip)*(1-fee);
  }
  return {symbol,qty,buyDay:buy.day,buyDate:buy.date,buyOpen:buy.open,
    sellDay:sell.day,sellDate:sell.date,sellOpen:sell.open,exitKind:sell.kind,
    pricePnl,fees,slippage,netPnl:pricePnl-fees-slippage,proxyPnl,
    relativePnl:proxyPnl===null?null:pricePnl-proxyPnl,
    earlyBuy:change(entry-5,'buy'),lateBuy:change(entry+5,'buy'),lateSell:change(exit+5,'sell')};
}
function summarizeLots(lots){
  const covered=lots.filter(l=>Number.isFinite(l.proxyPnl));
  const full=lots.length>0&&covered.length===lots.length;
  const results={};
  for(const key of shifts){
    const subset=lots.filter(l=>Number.isFinite(l[key]));
    results[key]={measured:subset.length,better:subset.filter(l=>l[key]>0).length,
      delta:subset.length?sum(subset,key):null};
  }
  return {trades:lots.length,pricePnl:sum(lots,'pricePnl'),fees:sum(lots,'fees'),
    slippage:sum(lots,'slippage'),netPnl:sum(lots,'netPnl'),proxyLots:covered.length,
    proxyPnl:full?sum(covered,'proxyPnl'):null,relativePnl:full?sum(covered,'relativePnl'):null,
    shifts:results};
}
function auditLots(book,context){
  if(book.state!=='SETTLED')return null;
  const {days,quotes,start,end,proxy}=context;
  const ctx={...context,policy:book.policy};
  const indices=new Map(days.map((d,i)=>[d,i])),queues=new Map(),lots=[];
  let first=null,previous=start;
  for(const f of book.fills){
    const i=indices.get(f.date);
    if(!Number.isInteger(i)||i<=start||i>end+5||i<previous||!(f.day<f.date)||
       !positive(f.qty)||!positive(f.open))throw Error('LOT_EXECUTION_ORDER');
    previous=i;
    if(!queues.has(f.symbol))queues.set(f.symbol,[]);
    const q=queues.get(f.symbol);
    if(f.side==='buy'){
      if(first===null)first=i;
      q.push({f,i,left:f.qty});
      continue;
    }
    if(f.side!=='sell')throw Error('LOT_SIDE');
    let left=f.qty;
    while(left>1e-9){
      const lot=q[0];
      if(!lot||lot.i>=i)throw Error('UNMATCHED_SALE');
      const qty=Math.min(left,lot.left);
      lots.push(measure(lot.f,f,qty,lot.i,i,ctx));
      lot.left-=qty;left-=qty;
      if(lot.left<=1e-9)q.shift();
    }
  }
  if([...queues.values()].some(q=>q.length))throw Error('UNMATCHED_BUY');
  const summary=summarizeLots(lots);
  const agrees=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=0.01;
  if(!agrees(summary.netPnl,book.netNav-book.policy.capital)||
     !agrees(summary.fees,book.fees)||!agrees(summary.slippage,book.slippage)){
    throw Error('LOT_PNL_MISMATCH');
  }
  const move=first===null?null:proxyReturn(quotes,proxy,start+1,first);
  return {lots,summary:{...summary,firstBuy:first===null?null:days[first],
    entryLag:first===null?null:first-start-1,missedProxyPct:move===null?null:100*move}};
}
module.exports={auditLots,summarizeLots};
