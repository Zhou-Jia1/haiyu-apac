'use strict';
const {isDeepStrictEqual}=require('node:util');
const {defaultPolicy}=require('./profit-engine');
const {prices,poolInfo,runWindow,windows,median,rebalance}=require('./profit-cadence');
const {quantSeries}=require('./profit-quant');
const {layerSeries}=require('./profit-layer-signals');
const {crossSeries}=require('./profit-cross-signals');
const {auditLots}=require('./profit-lots');
const keys=['B','S','T','X'];
const mean=xs=>xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:null;

function metrics(books,target){
  const returns=books.map(b=>b.returnPct);
  const stress=books.map(b=>b.stressReturnPct).filter(Number.isFinite);
  return {
    positive:returns.filter(v=>v>0).length,met:returns.filter(v=>v+1e-9>=target).length,
    meanReturnPct:mean(returns),medianReturnPct:median(returns),meanPnl:mean(books.map(b=>b.pnl)),
    worstDrawdownPct:books.length?Math.max(...books.map(b=>b.drawdownPct)):null,
    stressMeanPct:mean(stress),stressPaired:stress.length,stressPositive:stress.filter(v=>v>0).length,
    withoutBestPct:mean([...returns].sort((a,b)=>b-a).slice(1)),
    traded:books.filter(b=>b.fillCount>0).length,
    modelWindows:books.filter(b=>b.fillCount>0&&b.modelBuys>0).length,
  };
}
function differences(deltas){
  return {paired:deltas.length,meanDeltaPct:mean(deltas),medianDeltaPct:median(deltas),
    wins:deltas.filter(x=>x>0).length,ties:deltas.filter(x=>x===0).length,losses:deltas.filter(x=>x<0).length};
}
function gate(main){
  const g=main.candidate,reasons=[];
  if(main.paired<9)reasons.push('PAIRS');
  if(g.modelWindows<5)reasons.push('MODEL_BUYS');
  if(g.stressPaired!==main.paired)reasons.push('STRESS_MISSING');
  if(reasons.length)return {status:'insufficient',reasons};
  if(!(g.meanReturnPct>0))reasons.push('NET');
  if(!(g.stressMeanPct>0))reasons.push('STRESS');
  if(!(main.meanDeltaPct>0))reasons.push('MEAN_DELTA');
  if(!(main.medianDeltaPct>0))reasons.push('MEDIAN_DELTA');
  if(!(g.withoutBestPct>0))reasons.push('BEST_WINDOW');
  if(!(g.worstDrawdownPct<=10))reasons.push('DRAWDOWN');
  return {status:reasons.length?'failed':'passed',reasons};
}
function screenResearch(pools){
  const states=[12,24].map(size=>pools.find(p=>p.size===size)?.summary?.gate?.status);
  if(states.some(s=>!s||s==='insufficient'))return 'insufficient';
  return states.every(s=>s==='passed')?'passed':'failed';
}
function summarizeCross(rows,target){
  const all=rows.map(w=>w.groups);
  const same=all.filter(g=>keys.every(k=>g[k].usable));
  function compare(from,to){
    const pairs=all.filter(g=>g[from].usable&&g[to].usable);
    return {from,to,...differences(pairs.map(g=>g[to].returnPct-g[from].returnPct)),
      cashTies:pairs.filter(g=>!g[from].fillCount&&!g[to].fillCount).length,
      base:metrics(pairs.map(g=>g[from]),target),candidate:metrics(pairs.map(g=>g[to]),target)};
  }
  const main=compare('B','X');
  const interaction=differences(same.map(({B,S,T,X})=>X.returnPct-T.returnPct-S.returnPct+B.returnPct));
  return {total:all.length,common:same.length,main,gate:gate(main),interaction,
    effects:[compare('B','S'),compare('B','T'),compare('T','X'),compare('S','X')]};
}

function decisionsFor(data,frames,series,range,books){
  const decisions=[];
  for(let i=range.start;i<range.end;i++){
    if(!rebalance(i-range.start,0))continue;
    const f=frames[i-1],b=series.B[i-1],t=series.T[i-1],x=series.X[i-1],day=data.days[i];
    const stopped=keys.filter(k=>books[k].trigger&&day>=books[k].trigger.day);
    decisions.push({day,asOf:f.date,regime:b.regime,timingRegime:t.regime,breadth:f.breadth,
      proxyClose:t.close,proxyMean:t.mean,weights:f.weights,eligible:b.eligible,
      fit:x.fit,fallback:x.fallback,extraT:t.extra,extraX:x.extra,stopped,
      targets:Object.fromEntries(keys.map(k=>[k,series[k][i-1].targets]))});
  }
  return decisions;
}
// A fitted score or a proposal is not a fill. Match the original order date,
// including delayed fills, to a scheduled decision that actually used S1.
function describeRun(key,run,decisions,ctx){
  const {result,signalDays,book}=run;
  const useModel=key==='S'||key==='X';
  const modelBuys=useModel?book.fills.filter(f=>f.side==='buy'&&decisions.some(d=>
    !d.fallback&&!d.stopped.includes(key)&&d.day===f.day&&d.targets[key][f.symbol]>0)).length:0;
  const audit=auditLots(book,ctx);
  return {...result,signalDays,usable:result.complete&&signalDays>0,modelBuys,audit};
}
function studyCross(data,symbols,policy=defaultPolicy){
  const subset={...data,symbols},quotes=prices(subset);
  const frames=quantSeries({...subset,policy});
  const {L4}=layerSeries(frames,policy);
  const series=crossSeries(frames,L4,quotes,policy,data.proxy,symbols.length);
  const plans=keys.map(label=>({label,frames:series[label],phase:0}));
  const rows=windows(data.days.length).map(range=>{
    const {runs,C,D,...row}=runWindow(subset,plans,range,policy,quotes,{trace:true});
    const books=Object.fromEntries(keys.map((k,j)=>[k,runs[j].book]));
    const decisions=decisionsFor(data,frames,series,range,books);
    const ctx={...range,days:data.days,quotes,proxy:data.proxy};
    const groups={};
    for(const [i,k] of keys.entries()){
      const run=runs[i];
      // Emergency risk exits still happen without an index, but that does
      // not establish timing evidence. Exclude expiry just as runWindow does.
      if(k==='T'||k==='X')run.signalDays=series[k].slice(range.start-1,range.end-1)
        .filter(f=>f.regime!=='insufficient'&&Number.isFinite(f.mean)).length;
      const g=describeRun(k,run,decisions,ctx);
      groups[k]=g;
      if(!g.signalDays)row.issues.push(k+' 到期前无有效市场状态');
      if(!g.complete&&!g.gapCount&&g.state==='SETTLED')row.issues.push(k+' 估值不完整');
    }
    const comparable=groups.B.usable&&groups.X.usable;
    return {...row,groups:{...groups,C,D},decisions,comparable,
      deltaPct:comparable?groups.X.returnPct-groups.B.returnPct:null};
  });
  return {...poolInfo(subset,quotes),windows:rows,summary:summarizeCross(rows,policy.targetPct)};
}

function verifyCrossBaseline(pool,previous){
  if(pool.digest!==previous.digest)return false;
  const ok=pool.windows.length===previous.windows.length&&pool.windows.every((w,i)=>{
    const old=previous.windows[i];
    const {audit,modelBuys,...book}=w.groups.B;
    return w.start===old.start&&w.end===old.end&&isDeepStrictEqual(book,old.groups.L4);
  });
  if(!ok)throw Error('BASELINE_DRIFT');
  return true;
}
module.exports={studyCross,summarizeCross,verifyCrossBaseline,screenResearch};
