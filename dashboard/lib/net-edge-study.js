'use strict';
const {hash}=require('./profit-data');
const {quantSeries}=require('./profit-quant');
const {layerSeries}=require('./profit-layer-signals');
const {runPath}=require('./net-edge-path');
const {ledger,createAuditor,attribution}=require('./net-edge-audit');

const policy=Object.freeze({capital:100000,singlePct:25,grossPct:90,turnoverPct:50,feeBps:10,slippageBps:5});
const names=['N','B','C','D'];
const byGroup=fn=>Object.fromEntries(names.map(name=>[name,fn(name)]));
const active=name=>name==='N'||name==='B';
const sum=values=>values.reduce((n,x)=>n+x,0);
function median(values){
  if(!values.length)return null;
  const sorted=values.sort((a,b)=>a-b),mid=sorted.length>>1;
  return sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2;
}

function leader(contributions){
  const pairs=Object.entries(contributions??{}).filter(([,v])=>Number.isFinite(v)&&v>0);
  return pairs.sort(([s,a],[t,b])=>b-a||s.localeCompare(t))[0]?.[0]??null;
}

const valued=p=>Number.isFinite(p?.nav)&&Number.isFinite(p.drawdownPct);
function verifyDrawdown(state,curve,book,calendarComplete){
  let complete=state.complete&&calendarComplete&&book.valuationComplete;
  for(const point of curve){
    if(!Number.isFinite(point?.nav)){complete=false;continue;}
    state.peak=Math.max(state.peak,point.nav);
    const drawdown=100*(1-point.nav/state.peak);
    if(!Number.isFinite(drawdown)||point.drawdownPct!==drawdown)complete=false;
    state.maximum=Math.max(state.maximum,drawdown);
  }
  state.complete=complete&&book.maxDrawdownPct===state.maximum&&book.observedMaxDrawdownPct===state.maximum;
  return {valuationComplete:state.complete,comparable:book.comparable&&state.complete,
    maxDrawdownPct:state.complete?state.maximum:null,observedMaxDrawdownPct:state.maximum};
}

function exposure(curve){
  const valid=curve.filter(valued).map(p=>p.exposurePct).filter(Number.isFinite);
  const counts=curve.filter(Boolean).map(p=>Object.keys(p.positions).length);
  return {days:curve.length,validDays:valid.length,missingDays:curve.length-valid.length,
    investedDays:counts.filter(n=>n>0).length,maxPositions:Math.max(0,...counts),
    meanPct:valid.length?sum(valid)/valid.length:null,maxPct:valid.length?Math.max(...valid):null};
}

// Reconstruct scheduled reviews from the same confirmed close clock as
// decide(). A risk veto, unavailable NAV or locked exit is not a rebalance.
function reviews(book,start,days,signals){
  const checks=[];
  if(active(book.group)){
    for(let i=start;i<days.length&&(!book.trigger||days[i]<book.trigger.day);i+=5){
      const {date,regime,targets}=signals[i-1];
      const nav=i===start?book.initial:book.curve.find(p=>p?.date===date&&p.confirmedOn===days[i])?.nav;
      const checked=Number.isFinite(nav)&&['up','down','range'].includes(regime);
      const positives=checked?Object.values(targets).filter(v=>v>0).length:0;
      checks.push({day:days[i],date,regime,targets,checked,positives});
    }
  }
  return {checks,scheduledChecks:checks.length,checkCount:checks.filter(x=>x.checked).length,
    positiveChecks:checks.filter(x=>x.positives).length,positiveTargets:sum(checks.map(x=>x.positives))};
}

function difference({N,B,C,D}){
  const pair=g=>({
    net:Number.isFinite(N.net)&&Number.isFinite(g.net)?N.net-g.net:null,
    returnPp:Number.isFinite(N.returnPct)&&Number.isFinite(g.returnPct)?N.returnPct-g.returnPct:null,
  });
  return {...pair(B),gross:N.gross!==null&&B.gross!==null?N.gross-B.gross:null,
    savedFee:B.fee-N.fee,savedSlippage:B.slippage-N.slippage,savedCost:B.cost-N.cost,
    vsC:pair(C),vsD:pair(D)};
}

function performance(books){
  const traded=books.filter(g=>g.fillCount>0);
  let longestLosingStreak=0,streak=0;
  for(const g of books){
    streak=g.net<0?streak+1:0;
    longestLosingStreak=Math.max(streak,longestLosingStreak);
  }
  return {wins:books.filter(g=>g.net>0).length,flat:books.filter(g=>g.net===0).length,
    losses:books.filter(g=>g.net<0).length,longestLosingStreak,
    medianNet:median(books.map(g=>g.net)),medianReturnPct:median(books.map(g=>g.returnPct)),
    tradedRounds:traded.length,tradedWins:traded.filter(g=>g.net>0).length,
    tradedLosses:traded.filter(g=>g.net<0).length,tradedFlat:traded.filter(g=>g.net===0).length,
    tradedNet:sum(traded.map(g=>g.net)),grossPositiveNetNegative:traded.filter(g=>g.gross>0&&g.net<0).length,
    targetTriggers:books.filter(g=>g.trigger?.reason==='TARGET').length,
    lossTriggers:books.filter(g=>g.trigger?.reason==='LOSS').length,
    targetsMet:books.filter(g=>g.targetMet).length};
}

// All gaps are reported. A known, unfunded ordinary buy is an observed
// outcome, not an unknown price. Never apply that exception to a benchmark.
function blocksEvidence(book,gap){
  if(!active(book.group)||gap.kind!=='STRATEGY'||
      !['INSUFFICIENT_CASH','EXPOSURE_LIMIT'].includes(gap.reason))return true;
  return !book.orders.some(o=>o.side==='buy'&&o.kind===gap.kind&&o.symbol===gap.symbol&&o.decision===gap.decision);
}

function groupSummary(rounds,name,{complete,multiplier},detailed){
  const books=rounds.map(r=>r.groups[name]),last=books.at(-1);
  const settled=rounds.filter(r=>r.complete).map(r=>r.groups[name]);
  const fills=books.flatMap(b=>b.fills);
  const gaps=rounds.flatMap(r=>r.groups[name].gaps.map(g=>({...g,start:r.start})));
  const totals=ledger({initial:policy.capital,final:complete?last.final:null,fills},multiplier);
  const combined=field=>sum(books.map(g=>g[field]));
  const continuous=books.every((g,i)=>g.initial===(i?books[i-1].final:policy.capital));
  const reconciled=totals.reconciled&&continuous&&books.every(g=>g.reconciled);
  return {...totals,complete,reconciled,...performance(settled),gaps,gapCount:gaps.length,
    evidenceGapCount:gaps.filter(g=>g.blocksEvidence).length,calendarComplete:complete&&books.every(b=>b.calendarComplete),
    cleanRounds:books.filter(b=>b.complete&&!b.gaps.length).length,
    comparable:complete&&books.every(g=>g.comparable),
    valuationComplete:!!last?.valuationComplete,positions:last?.positions??{},pending:last?.pending??[],
    maxDrawdownPct:complete?last.maxDrawdownPct:null,observedMaxDrawdownPct:last?.observedMaxDrawdownPct??null,
    exposure:exposure(books.flatMap(g=>g.curve)),scheduledChecks:combined('scheduledChecks'),
    checkCount:combined('checkCount'),positiveChecks:combined('positiveChecks'),positiveTargets:combined('positiveTargets'),
    ...(detailed?{attribution:attribution(fills)}:{})};
}

function periods(settled){
  return [[2017,2021],[2022,2023],[2024,2026]].map(([first,last])=>{
    const rows=settled.filter(r=>{
      const year=Number(r.settledOn.slice(0,4));
      return year>=first&&year<=last;
    });
    const groups=byGroup(name=>{
      const books=rows.map(r=>r.groups[name]);
      const initial=books[0]?.initial??null,final=books.at(-1)?.final??null;
      const net=books.length?sum(books.map(g=>g.net)):null;
      return {initial,final,net,returnPct:initial>0?100*net/initial:null,...performance(books)};
    });
    return {label:first+'–'+last,rounds:rows.length,groups};
  });
}

function summarizePath(data,signals,path,{detailed=true}={}){
  const {days}=data,{offset,multiplier,tailDays,unfinished,complete}=path;
  const audit=detailed?createAuditor(data,multiplier):null;
  // Recheck the daily evidence, independently of the simulator's flags. A
  // lost mark invalidates this group's full-path peak from here onward.
  const drawdowns=byGroup(()=>({peak:policy.capital,maximum:0,complete:true}));
  const rounds=path.rounds.map((r,index)=>{
    const start=days.indexOf(r.start);
    const end=r.complete?days.indexOf(r.settledOn):days.length-1;
    const expectedStart=index?path.rounds[index-1].settledOn:days[120+offset];
    const groups=byGroup(name=>{
      const book=r.groups[name];
      const fills=detailed?book.fills.map(f=>({...f,audit:audit(f,active(name))})):book.fills;
      const gaps=book.gaps.map(g=>({...g,blocksEvidence:blocksEvidence(book,g)}));
      // Materialize sparse holes so Array.every cannot skip a missing day.
      const curve=Array.from(book.curve);
      const calendarComplete=r.start===expectedStart&&start>=0&&end>start&&curve.length===end-start&&
        curve.every((p,i)=>p?.date===days[start+i]&&p.confirmedOn===days[start+i+1]);
      const drawdown=verifyDrawdown(drawdowns[name],curve,book,calendarComplete);
      return {...book,curve,fills,gaps,calendarComplete,...drawdown,...ledger(book,multiplier),
        ...reviews(book,start,days,signals),exposure:exposure(curve)};
    });
    const comparable=r.comparable&&names.every(n=>groups[n].comparable);
    const clean=r.complete&&names.every(n=>groups[n].complete&&!groups[n].gaps.length);
    const paired=r.complete&&comparable&&names.every(n=>groups[n].complete&&groups[n].reconciled&&
      !groups[n].gaps.some(g=>g.blocksEvidence));
    return {...r,groups,comparable,clean,paired,difference:difference(groups)};
  });
  const comparable=path.comparable&&rounds.every(r=>r.comparable);
  const groups=byGroup(n=>groupSummary(rounds,n,path,detailed));
  const settled=rounds.filter(r=>r.complete),segments=periods(settled);
  const start=rounds[0]?.start??null,settledOn=settled.at(-1)?.settledOn??null;
  const expectedDays=complete?days.indexOf(settledOn)-days.indexOf(start):null;
  const cleanRounds=settled.filter(r=>r.clean).length,pairedRounds=settled.filter(r=>r.paired).length;
  const evidenceComplete=complete&&comparable&&pairedRounds===rounds.length&&names.every(n=>
    groups[n].reconciled&&groups[n].exposure.validDays===expectedDays&&groups[n].exposure.days===expectedDays);
  const cash={initial:policy.capital,final:policy.capital,net:0,returnPct:0,maxDrawdownPct:0};
  return {offset,multiplier,start,settledOn,tailDays,unfinished,complete,comparable,expectedDays,
    completedRounds:settled.length,cleanRounds,pairedRounds,evidenceComplete,
    groups,segments,difference:difference(groups),cash,...(detailed?{rounds,tail:path.tail}:{})};
}

function diagnose({main,origins,stress,excluded,removedSymbol}){
  const missing=[],failed=[];
  function evidence(path,label){
    if(!path){missing.push(label+'：路径缺失');return;}
    if(!path.complete||!path.completedRounds)missing.push(label+'：共同清算不完整');
    if(!path.comparable||path.pairedRounds!==path.completedRounds)
      missing.push(label+'：四组未能全程有效配对');
    for(const name of names){
      const g=path.groups[name],prefix=label+' '+name+'：';
      if(!g?.complete||!Number.isFinite(g.net)||!Number.isFinite(g.returnPct))missing.push(prefix+'缺完整结算');
      if(!g?.reconciled)missing.push(prefix+'缺完整费用或对账未通过');
      const gaps=g?.evidenceGapCount??g?.gapCount;
      if(gaps)missing.push(prefix+'证据缺口 '+gaps+' 处');
      if(!g?.valuationComplete||g.calendarComplete===false||!Number.isFinite(g.maxDrawdownPct)||!g.exposure?.days||
          g.exposure.validDays!==g.exposure.days||path.expectedDays!=null&&g.exposure.days!==path.expectedDays)
        missing.push(prefix+'估值或回撤证据不完整');
    }
    if(!path.evidenceComplete&&!missing.some(m=>m.startsWith(label)))missing.push(label+'：证据不完整');
  }
  const {N,B}=main.groups;
  if(main.completedRounds<60)missing.push('主路径共同结清不足 60 轮');
  for(const name of ['N','B'])if(main.groups[name].tradedRounds<12)missing.push(name+' 交易不足 12 轮');
  evidence(main,'主路径');
  const byOffset=new Map(origins.map(p=>[p.offset,p]));
  if(origins.length!==5||!byOffset.has(0))missing.push('缺少五个指定起点');
  for(let offset=1;offset<=4;offset++)evidence(byOffset.get(offset),'偏移 '+offset);
  evidence(stress,'双倍摩擦');
  if(removedSymbol)evidence(excluded,'剔除 '+removedSymbol);
  else if(Number.isFinite(N.net))failed.push('没有可剔除的正贡献股，集中度条件不满足');
  else missing.push('未结清，不能确定头号正贡献股');

  // An unavailable measure is never a zero. Keep adverse observations even
  // when gaps elsewhere preclude a passing or failing historical verdict.
  const profitable=(net,label)=>{
    if(Number.isFinite(net)&&net<=0)failed.push(label+' N 费后未盈利');
  };
  profitable(N.net,'主路径');
  for(const name of ['B','C','D']){
    const other=main.groups[name].returnPct;
    if(Number.isFinite(N.returnPct)&&Number.isFinite(other)&&N.returnPct<=other)
      failed.push('N 费后收益率未严格超过 '+name);
  }
  if(main.segments.length!==3)missing.push('缺少三段结算证据');
  for(const s of main.segments){
    if(!s.rounds||!Number.isFinite(s.groups.N.net))missing.push(s.label+' 缺少共同结算');
    else profitable(s.groups.N.net,s.label);
  }
  const nets=[N.net,...[1,2,3,4].map(i=>byOffset.get(i)?.groups.N.net)];
  const profitableOrigins=nets.filter(n=>Number.isFinite(n)&&n>0).length;
  const knownOrigins=nets.filter(Number.isFinite).length;
  if(profitableOrigins+5-knownOrigins<4)failed.push('五个起点中 N 盈利不足 4 个');
  profitable(stress?.groups.N.net,'双倍摩擦');
  if(removedSymbol)profitable(excluded?.groups.N.net,'剔除 '+removedSymbol);
  if([N.maxDrawdownPct,B.maxDrawdownPct].every(Number.isFinite)&&N.maxDrawdownPct>B.maxDrawdownPct)
    failed.push('N 全程最大回撤高于 B');
  return {status:missing.length?'不足':failed.length?'未通过':'历史筛选通过',
    missing,failed,profitableOrigins,knownOrigins};
}

// Both pools train on the registered market inputs only, never caller events.
const train=({days,symbols,bars})=>layerSeries(quantSeries({days,symbols,bars,policy}),policy).L4;
function study(data){
  const {days,symbols,bars,proxy,source,digest}=data;
  const input={source,digest,marketDigest:hash([days,symbols,bars,proxy]),symbols,proxy,days:days.length};
  const signals=train(data);
  const main=summarizePath(data,signals,runPath(data,signals));
  const {rounds,tail,...primary}=main;
  const windowKey=r=>r.start+'|'+r.settledOn;
  const windows=new Set(rounds.filter(r=>r.complete).map(windowKey));
  const origins=[{...primary,sharedWindowsWithMain:windows.size}];
  const compact=(pool,frames,path)=>summarizePath(pool,frames,path,{detailed:false});
  for(const offset of [1,2,3,4]){
    const path=runPath(data,signals,{offset});
    const sharedWindowsWithMain=path.rounds.filter(r=>r.complete&&windows.has(windowKey(r))).length;
    origins.push({...compact(data,signals,path),sharedWindowsWithMain});
  }
  const stress=compact(data,signals,runPath(data,signals,{multiplier:2}));
  const removedSymbol=leader(main.groups.N.contributions);
  let excluded=null;
  if(removedSymbol){
    const reduced=symbols.filter(s=>s!==removedSymbol);
    const pool={days,symbols:reduced,bars:Object.fromEntries([...reduced,proxy].map(s=>[s,bars[s]])),proxy};
    const retrained=train(pool);
    excluded=compact(pool,retrained,runPath(pool,retrained));
  }
  const result={input,policy,main,origins,stress,removedSymbol,excluded};
  return {...result,verdict:diagnose(result)};
}

module.exports={study,leader,summarizePath,diagnose};
