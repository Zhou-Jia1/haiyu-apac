'use strict';
// Companion study only: no scheduler, credentials, account or order routes.
const {quantSeries}=require('./profit-quant');
const {newBook,markDay,decide}=require('./profit-book');
const {defaultPolicy}=require('./profit-engine');
const {report}=require('./profit-report');
const {hash}=require('./profit-data');

const phases=[0,1,2,3,4];
const rebalance=(offset,phase)=>offset>=phase&&(offset-phase)%5===0;
const windows=n=>Array.from({length:Math.max(0,Math.floor((n-90)/65))},(_,i)=>({start:90+i*65,end:149+i*65}));
const sum=values=>values.reduce((a,b)=>a+b,0);
const mean=values=>values.length?sum(values)/values.length:null;
function median(values){
  if(!values.length)return null;
  const x=[...values].sort((a,b)=>a-b),n=x.length;
  return (x[Math.floor((n-1)/2)]+x[Math.floor(n/2)])/2;
}
function prices(data){
  const index=new Map(data.days.map(d=>[d,{}]));
  for(const symbol of [...data.symbols,data.proxy].filter(Boolean)){
    for(const row of data.bars[symbol]||[]){
      const quotes=index.get(row.date);
      if(quotes){
        if(quotes[symbol])throw Error('DUPLICATE_QUOTE');
        quotes[symbol]=row;
      }
    }
  }
  return [...index.values()];
}
// FIFO lots weighted by pre-slippage buy value. Never count a still-open lot
// as a closed round trip, and never turn a no-trade window into a zero-day hold.
function holdingPeriod(book,days){
  if(book.state!=='SETTLED'||!book.fills.length)return null;
  const lots=new Map(),index=new Map(days.map((d,i)=>[d,i]));
  let amount=0,weighted=0,early=0;
  for(const f of book.fills){
    const i=index.get(f.date);
    if(!Number.isInteger(i)||f.date<=f.day)throw Error('EXECUTION_ORDER');
    if(!lots.has(f.symbol))lots.set(f.symbol,[]);
    const queue=lots.get(f.symbol);
    if(f.side==='buy'){queue.push({i,open:f.open,qty:f.qty});continue;}
    let left=f.qty;
    while(left>1e-9){
      const lot=queue[0];
      if(!lot)throw Error('SELL_WITHOUT_BUY');
      const q=Math.min(left,lot.qty),v=q*lot.open;
      amount+=v;weighted+=(i-lot.i)*v;
      if(i-lot.i<5)early+=v;
      left-=q;lot.qty-=q;
      if(lot.qty<=1e-9)queue.shift();
    }
  }
  return amount>0?{holdingDays:weighted/amount,earlySalePct:100*early/amount}:null;
}
function describe(book,days,start,end){
  if(!book)return null;
  const startDay=days[start],endDate=days[end];
  const g=report({books:{B:book},kind:'history',startDay,endDate}).groups.B;
  const points=book.curve.filter(v=>v.date>=startDay&&v.date<=endDate);
  const priced=points.length===end-start+1&&points.every(p=>Number.isFinite(p.marketValue)&&p.nav>0);
  const top=g.attribution.at(-1);
  const complete=priced&&g.state==='SETTLED'&&!g.gapCount&&Number.isFinite(g.pnl);
  if(g.pnl!=null&&Math.abs(sum(g.attribution.map(v=>v.tradePnl))-g.pnl)>0.001)
    throw Error('ATTRIBUTION_MISMATCH');
  const stress=book.stress;
  return {state:g.state,complete,settledOn:g.settledOn,trigger:g.trigger,returnPct:g.returnPct,
    pnl:g.pnl,drawdownPct:g.drawdownPct,gapCount:g.gapCount,
    exposurePct:priced?mean(points.map(p=>100*p.marketValue/p.nav)):null,
    turnoverPct:g.turnoverPct,fillCount:g.fillCount,fees:g.fees,slippage:g.slippage,
    holdingDays:null,earlySalePct:null,...holdingPeriod(book,days),
    stressReturnPct:stress.state==='SETTLED'&&!stress.gaps.length?g.stressReturnPct:null,
    topSymbol:top?.symbol??null,topPnl:top?.tradePnl??null,
    restPnl:top?.tradePnl!=null&&g.pnl!=null?g.pnl-top.tradePnl:null};
}

// Score all matured forecasts, not just winners or the current training buffer.
// A decision at i knows i-1, enters no earlier than i+1 and exits at i+6.
function diagnostics(frames,quotes,start,end,p){
  const ratio=(1-p.feeBps/1e4)*(1-p.slippageBps/1e4)/((1+p.slippageBps/1e4)*(1+p.feeBps/1e4));
  let n=0,brier=0,mae=0,profitable=0,skipped=0;
  for(let i=start;i+6<=end;i++)for(const c of frames[i-1].candidates){
    const a=quotes[i+1][c.symbol],b=quotes[i+6][c.symbol];
    if(!Number.isFinite(c.expectedPct)||!Number.isFinite(c.probability)||!(a?.volume>0&&b?.volume>0)){
      skipped++;continue;
    }
    const gross=b.open/a.open,win=Number(gross*ratio>1);
    n++;profitable+=win;
    brier+=(c.probability-win)**2;mae+=Math.abs(100*(gross-1)-c.expectedPct);
  }
  return {n,skipped,profitable,brier:n?brier/n:null,maePct:n?mae/n:null,constantBrier:n?0.25:null};
}
// Both studies use this same settlement clock. Each plan owns its book; a
// missing phase means daily orders, phase 0 means every fifth session.
function runWindow(data,plans,{start,end},p=defaultPolicy,quotes=prices(data),{trace=false}={}){
  const {days,symbols,proxy}=data;
  if(start<1||end<=start||end+5>=days.length)throw Error('INCOMPLETE_WINDOW');
  const active=plans.map(({frames,phase})=>({frames,phase,book:newBook(p,'B'),signalDays:0}));
  const opening=symbols.filter(s=>quotes[start-1][s]?.volume>0);
  const C=opening.length?newBook(p,'C'):null;
  const D=proxy&&quotes[start-1][proxy]?.volume>0?newBook(p,'D'):null;
  const equal=Object.fromEntries(opening.map(s=>[s,100/opening.length]));
  const books=[...active.map(a=>a.book),C,D].filter(Boolean);
  let asOf;
  for(let i=start;i<=end+6;i++){
    asOf=days[i-1];
    for(const b of books)markDay(b,{date:asOf,quotes:quotes[i-1]});
    if(i<=end){
      const day=days[i],exitReason=i===end?'EXPIRY':null;
      for(const a of active){
        const f=a.frames[i-1];
        if(f?.date!==asOf)throw Error('CLOCK_MISMATCH');
        if(!exitReason&&f.regime!=='insufficient')a.signalDays++;
        const due=a.phase===undefined||rebalance(i-start,a.phase);
        decide(a.book,{day,exitReason,regime:f.regime,
          eligible:Object.keys(f.targets).filter(s=>f.targets[s]>0),
          targets:due&&f.regime!=='insufficient'?f.targets:null});
      }
      if(C)decide(C,{day,exitReason,targets:equal});
      if(D)decide(D,{day,exitReason,targets:{[proxy]:100}});
    }
    if(i>end&&books.every(b=>b.state==='SETTLED'&&b.stress.state==='SETTLED'))break;
  }
  const describeBook=b=>describe(b,days,start,end);
  const issues=[];
  if(!C||opening.length<symbols.length)issues.push('开局等权可买 '+opening.length+'/'+symbols.length+' 只');
  if(!D)issues.push('缺市场代理');
  for(const [name,b] of [...active.map((a,j)=>[plans[j].label,a.book]),['等权',C],['市场代理',D]]){
    if(!name||!b)continue;
    if(b.gaps.length)issues.push(name+'有 '+b.gaps.length+' 项价格缺口');
    if(b.state!=='SETTLED')issues.push(name+'未清算');
  }
  return {start:days[start],end:days[end],days:end-start+1,asOf,issues,
    C:describeBook(C),D:describeBook(D),
    runs:active.map(a=>({result:describeBook(a.book),signalDays:a.signalDays,
      ...(trace?{book:a.book}:{})}))};
}
function evaluate(data,frames,{start,end},p=defaultPolicy,quotes=prices(data)){
  const plans=[{frames,label:'每日'},...phases.map(phase=>({frames,phase,label:phase===0?'五日':null}))];
  const {runs,...row}=runWindow(data,plans,{start,end},p,quotes);
  const [{result:daily,signalDays},...slow]=runs;
  const variants=slow.map(a=>a.result),main=variants[0],{issues}=row;
  if(!signalDays)issues.push('到期前无可用市场状态，不计胜负');
  const comparable=signalDays>0&&main.complete&&daily.complete;
  return {...row,signalDays,comparable,B:daily,B5:main,phases:variants,
    deltaPct:comparable?main.returnPct-daily.returnPct:null,forecast:diagnostics(frames,quotes,start,end,p)};
}

function statistics(rows){
  const pairs=rows.filter(w=>w.comparable);
  const count=fn=>pairs.filter(fn).length;
  const worst=k=>pairs.length?Math.max(...pairs.map(w=>w[k].drawdownPct)):null;
  const byPhase=phases.map(i=>rows.filter(w=>w.signalDays>0&&w.B.complete&&w.phases[i].complete));
  return {total:rows.length,paired:pairs.length,wins:count(w=>w.deltaPct>0),
    ties:count(w=>w.deltaPct===0),cashTies:count(w=>!w.B.fillCount&&!w.B5.fillCount),
    positiveB:count(w=>w.B.returnPct>0),positiveB5:count(w=>w.B5.returnPct>0),
    medianDeltaPct:median(pairs.map(w=>w.deltaPct)),
    worstDrawdownB:worst('B'),worstDrawdownB5:worst('B5'),
    phaseWins:byPhase.map((group,i)=>group.filter(w=>w.phases[i].returnPct>w.B.returnPct).length),
    phasePaired:byPhase.map(group=>group.length)};
}
function poolInfo(data,quotes){
  const {days,symbols}=data;
  const count=sum(quotes.map(row=>symbols.filter(s=>row[s]?.volume>0).length));
  const pick=map=>Object.fromEntries(Object.entries(map||{}).filter(([s])=>symbols.includes(s)||s==='02800'));
  const source={...data.source,coverage:count/(days.length*symbols.length),
    availableSymbols:symbols.filter(s=>quotes.some(row=>row[s]?.volume>0)).length,
    offCalendar:pick(data.source.offCalendar),
    quarantine:pick(data.source.quarantine),errors:pick(data.source.errors),missing:pick(data.source.missing)};
  return {size:symbols.length,symbols,digest:hash([symbols,days,quotes]),source,
    tailDays:Math.max(0,days.length-90-65*windows(days.length).length)};
}
function poolStudy(data,symbols,policy=defaultPolicy){
  const subset={...data,symbols},quotes=prices(subset);
  const frames=quantSeries({...subset,policy});
  const rows=windows(data.days.length).map(window=>evaluate(subset,frames,window,policy,quotes));
  return {...poolInfo(subset,quotes),windows:rows,summary:statistics(rows)};
}
function shortStudy(data,policy=defaultPolicy){
  if(data.days[0]!=='2026-01-02'||data.days.at(-1)!=='2026-12-11')throw Error('SHORT_HISTORY_CHANGED');
  const frames=quantSeries({...data,policy}),quotes=prices(data);
  const intervals=[['2026-05-12','2026-07-31'],['2026-08-06','2026-12-04']];
  const rows=intervals.map(([a,b])=>evaluate(data,frames,
    {start:data.days.indexOf(a),end:data.days.indexOf(b)},policy,quotes));
  return {digest:data.digest,source:data.source,windows:rows};
}
module.exports={windows,rebalance,evaluate,statistics,shortStudy,poolStudy,runWindow,prices,poolInfo,median};
