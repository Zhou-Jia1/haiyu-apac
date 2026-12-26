'use strict';
// Research-only transformations. No access to profiles, schedulers or account data.
const {isDeepStrictEqual}=require('node:util');
const {quantSeries}=require('./profit-quant');
const {defaultPolicy}=require('./profit-engine');
const {windows,runWindow,prices,poolInfo,median,rebalance}=require('./profit-cadence');
const {layerSeries}=require('./profit-layer-signals');

const layers=['L0','L1','L2','L3','L4'];
const reaches=(value,target)=>Number.isFinite(target)&&value+1e-9>=target;

function evaluateLayers(data,series,range,policy=defaultPolicy,quotes=prices(data)){
  const plans=layers.map(label=>({label,frames:series[label],phase:0}));
  const {runs,C,D,...row}=runWindow(data,plans,range,policy,quotes);
  const groups={};
  for(const [i,{result,signalDays}] of runs.entries()){
    const key=layers[i];
    if(!signalDays)row.issues.push(key+' 到期前无有效市场状态');
    if(!result.complete&&!result.gapCount&&result.state==='SETTLED')row.issues.push(key+' 估值不完整');
    groups[key]={...result,signalDays,usable:result.complete&&signalDays>0};
  }
  const comparable=groups.L0.usable&&groups.L4.usable;
  return {...row,groups:{...groups,C,D},comparable,
    deltaPct:comparable?groups.L4.returnPct-groups.L0.returnPct:null};
}

function metrics(books,target){
  const stress=books.filter(g=>Number.isFinite(g.stressReturnPct));
  return {
    positive:books.filter(g=>g.returnPct>0).length,
    met:books.filter(g=>reaches(g.returnPct,target)).length,
    medianReturnPct:median(books.map(g=>g.returnPct)),
    worstDrawdownPct:books.length?Math.max(...books.map(g=>g.drawdownPct)):null,
    stressPositive:stress.filter(g=>g.stressReturnPct>0).length,
    stressPaired:stress.length,
  };
}

function summarizeLayers(rows,target){
  const groups=rows.map(row=>row.groups);
  function compare(from,to){
    const pairs=groups.filter(g=>g[from].usable&&g[to].usable);
    const deltas=pairs.map(g=>g[to].returnPct-g[from].returnPct);
    return {from,to,paired:pairs.length,
      wins:deltas.filter(d=>d>0).length,ties:deltas.filter(d=>d===0).length,
      losses:deltas.filter(d=>d<0).length,
      cashTies:pairs.filter(g=>!g[from].fillCount&&!g[to].fillCount).length,
      medianDeltaPct:median(deltas),
      base:metrics(pairs.map(g=>g[from]),target),
      candidate:metrics(pairs.map(g=>g[to]),target)};
  }
  return {total:rows.length,common:groups.filter(g=>layers.every(k=>g[k].usable)).length,
    main:compare('L0','L4'),steps:layers.slice(1).map((key,i)=>compare(layers[i],key))};
}

// Descriptive only: no changes to orders or comparison denominators. For
// L0 and L4 a raw zero weight also forces the corresponding final weight to zero.
function idleReasons(frames,series,{start,end}){
  const counts={insufficient:0,highRisk:0,noWeight:0,noForecast:0,proposed:0,other:0};
  for(let i=start;i<end;i++){
    if(!rebalance(i-start,0))continue;
    const {regime,targets}=series[i-1],{weights,candidates}=frames[i-1];
    if(regime==='insufficient'||regime==='highRisk')counts[regime]++;
    else if(Object.values(targets).some(v=>v>0))counts.proposed++;
    else if(!Object.values(weights).some(v=>v>0))counts.noWeight++;
    else if(!candidates.some(c=>c.expectedNetPct>0&&c.probability>0.5))counts.noForecast++;
    else counts.other++;
  }
  return counts;
}

function studyLayers(data,symbols,policy=defaultPolicy){
  const subset={...data,symbols},quotes=prices(subset);
  // One independent fit per period and roster, never per observation window.
  const frames=quantSeries({...subset,policy});
  const series=layerSeries(frames,policy);
  const rows=windows(data.days.length).map(range=>{
    const row=evaluateLayers(subset,series,range,policy,quotes);
    const idle={};
    for(const key of ['L0','L4']){
      if(!row.groups[key].fillCount)idle[key]=idleReasons(frames,series[key],range);
    }
    return {...row,idle};
  });
  return {...poolInfo(subset,quotes),windows:rows,summary:summarizeLayers(rows,policy.targetPct)};
}

function verifyBaseline(pool,previous){
  if(pool.digest!==previous.digest)return false;
  const ok=pool.windows.length===previous.windows.length&&pool.windows.every((w,i)=>{
    const old=previous.windows[i];
    const {signalDays,usable,...book}=w.groups.L0;
    return w.start===old.start&&w.end===old.end&&signalDays===old.signalDays&&
      usable===(old.signalDays>0&&old.B5.complete)&&isDeepStrictEqual(book,old.B5);
  });
  if(!ok)throw Error('BASELINE_DRIFT');
  return true;
}

module.exports={evaluateLayers,summarizeLayers,studyLayers,verifyBaseline,idleReasons};
