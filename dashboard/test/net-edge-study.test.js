'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {hash}=require('../lib/profit-data');
const {quantSeries}=require('../lib/profit-quant');
const {layerSeries}=require('../lib/profit-layer-signals');
const {runPath}=require('../lib/net-edge-path');
const {leader,study,summarizePath,diagnose}=require('../lib/net-edge-study');
const policy={capital:100000,singlePct:25,grossPct:90,turnoverPct:50,feeBps:10,slippageBps:5};
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-7,a+' != '+b);

function fixture(n=225,names=1,trend=false){
  const days=Array.from({length:n},(_,i)=>new Date(Date.UTC(2020,0,1+i)).toISOString().slice(0,10));
  const symbols=Array.from({length:names},(_,i)=>String(i+1).padStart(5,'0')),proxy='02800';
  const bars=Object.fromEntries([...symbols,proxy].map((s,j)=>[s,days.map((date,i)=>{
    const p=trend?10+i*.035+.8*Math.sin(i*.15+j):10;
    return {date,open:p,close:p,high:p,low:p,volume:1000};
  })]));
  const signals=days.map(date=>({date,regime:'up',targets:{'00001':20}}));
  return {data:{days,symbols,bars,proxy,digest:'frozen',source:{receivedAt:123}},signals};
}
const summarize=({data,signals},options)=>summarizePath(data,signals,runPath(data,signals,options));

test('the highest positive net contribution wins; a tie uses the smaller code',()=>{
  assert.equal(leader({'00002':15,'00001':15,'00003':-20}),'00001');
  assert.equal(leader({'00002':15.001,'00001':15}),'00002');
  assert.equal(leader({'00001':0}),null);
  assert.equal(leader(null),null);
});

test('original L4 is reused across five offsets and doubled execution friction; exclusion trains anew',()=>{
  const {data}=fixture(225,6,true),before=hash(data);
  const result=study(data),{input,main,origins,stress,excluded,removedSymbol}=result;
  assert.deepEqual(result.policy,policy);
  assert.equal(hash(data),before);
  assert.equal(input.digest,'frozen');
  assert.equal(input.marketDigest,hash([data.days,data.symbols,data.bars,data.proxy]));
  assert.ok(!JSON.stringify(result).includes('"bars":'));
  assert.deepEqual(origins.map(p=>p.offset),[0,1,2,3,4]);
  assert.deepEqual(origins.map(p=>p.sharedWindowsWithMain),[3,0,0,0,0]);
  const train=x=>layerSeries(quantSeries({...x,policy}),policy).L4;
  const signals=train(data);
  for(const p of [...origins,stress]){
    assert.equal(p.start,data.days[120+p.offset]);
    const expected=runPath(data,signals,p).rounds.at(-1).groups;
    assert.equal(p.groups.N.final,expected.N.final);
    assert.equal(p.groups.B.final,expected.B.final);
    assert.equal(p.rounds,undefined);
  }
  assert.equal(stress.multiplier,2);
  assert.notEqual(stress.groups.N.final,main.groups.N.final);
  assert.equal(removedSymbol,'00001');
  const reduced={...data,symbols:data.symbols.filter(s=>s!==removedSymbol)};
  const retrained=runPath(reduced,train(reduced)).rounds.at(-1).groups;
  const filtered=runPath(reduced,signals).rounds.at(-1).groups;
  assert.notEqual(retrained.N.final,filtered.N.final);
  for(const name of ['N','B','C','D'])assert.equal(excluded.groups[name].final,retrained[name].final);
  assert.equal(excluded.groups.D.final,main.groups.D.final);
  assert.equal(excluded.groups.C.contributions[removedSymbol],undefined);
  assert.equal(main.groups.N.attribution.timing.all.total,main.groups.N.fillCount);
  assert.ok(main.rounds.every(r=>r.groups.N.fills.every(f=>f.audit)));
  assert.equal(main.cash.returnPct,0);
});

test('unregistered news outside the market digest cannot alter either training run or any result',()=>{
  const {data}=fixture(225,12,true);
  const events=data.symbols.flatMap((symbol,j)=>data.days.map((date,i)=>{
    const t=Date.parse(date+'T00:00:00Z');
    return {symbol,kind:'news',source:'synthetic',publishedAt:t,receivedAt:t,value:Math.sign(Math.cos(i*.15+j+.9))};
  }));
  const base=study(data),extra=study({...data,events});
  assert.ok(base.excluded);
  assert.equal(extra.input.marketDigest,base.input.marketDigest);
  assert.deepEqual([extra.main.groups.N.final,extra.removedSymbol],[base.main.groups.N.final,base.removedSymbol]);
  assert.equal(hash(extra),hash(base));
});

test('equal 10% moves at different open prices tie against both benchmarks on every actual buy',()=>{
  const {data}=fixture(158,12,true);
  for(const [symbol,rows] of Object.entries(data.bars)){
    const prices=symbol==='00001'?[12,13.2]:[15,16.5];
    for(const [i,p] of prices.entries())Object.assign(rows[121+5*i],{open:p,close:p,high:p,low:p});
  }
  const {N,B}=study(data).main.rounds[0].groups;
  for(const group of [N,B]){
    const buys=group.fills.filter(f=>f.date===data.days[121]&&f.side==='buy');
    assert.equal(buys.length,3);
    for(const {audit:{selection:s}} of buys){
      near(s.stockPct,10);
      assert.equal(s.vsPoolPp,0);
      assert.equal(s.vsProxyPp,0);
    }
  }
});

test('empty signal path reports no positive exclusion and no active trades instead of a free pass',()=>{
  const report=study(fixture(190).data);
  assert.equal(report.removedSymbol,null);
  assert.equal(report.excluded,null);
  assert.equal(report.main.groups.N.tradedRounds,0);
  assert.equal(report.verdict.status,'不足');
  assert.ok(report.verdict.failed.some(x=>x.includes('正贡献')));
  assert.ok(report.verdict.missing.some(x=>x.includes('12')));
});

test('local no-gap counts recover; an earlier missing valuation still blocks full drawdown and pairing',()=>{
  const x=fixture(),{bars}=x.data;
  // Keep B's planned top-ups above the minimum charge to isolate NO_CLOSE.
  x.signals.forEach((f,i)=>f.targets['00001']+=i*.01);
  bars['00001'].splice(125,1);
  const p=summarize(x),{N,D}=p.groups;
  assert.equal(p.completedRounds,3);
  assert.equal(p.cleanRounds,2);
  assert.equal(p.pairedRounds,0);
  assert.equal(N.cleanRounds,2);
  assert.equal(D.cleanRounds,3);
  assert.equal(N.maxDrawdownPct,null);
  assert.ok(N.observedMaxDrawdownPct>0);
  assert.equal(N.exposure.missingDays,1);
  assert.equal(N.exposure.days,96);
  assert.equal(N.exposure.investedDays,90);
  assert.equal(N.exposure.validDays,95);
  near(N.exposure.meanPct,p.rounds.flatMap(r=>r.groups.N.curve)
    .reduce((n,point)=>n+(point.exposurePct??0),0)/95);
  assert.equal(N.gapCount,1);
  assert.equal(p.groups.N.checkCount,18);
  assert.equal(N.positiveChecks,18);
  assert.equal(N.positiveTargets,18);
  assert.equal(p.rounds[1].groups.N.comparable,false);
  assert.ok(p.rounds[0].groups.N.fills[0].audit);
  assert.equal(p.evidenceComplete,false);
});

test('a known unaffordable active buy is an execution gap, not a loss of evidence',()=>{
  const p=summarize(fixture());
  assert.ok(p.groups.B.gaps.some(g=>g.reason==='INSUFFICIENT_CASH'));
  assert.equal(p.groups.B.exposure.missingDays,0);
  assert.equal(p.cleanRounds,0);
  assert.equal(p.groups.B.evidenceGapCount,0);
  assert.equal(p.pairedRounds,3);
  assert.equal(p.evidenceComplete,true);
  const x=ready();
  x.main.cleanRounds=0;
  Object.assign(x.main.groups.B,{gapCount:2,evidenceGapCount:0});
  assert.equal(diagnose(x).status,'历史筛选通过');
});

test('only known budget or exposure limits on matched active buy instructions may be non-blocking',()=>{
  const {data,signals}=fixture(158),path=runPath(data,signals);
  const {B,C}=path.rounds[0].groups;
  const gap=B.gaps[0];
  gap.reason='EXPOSURE_LIMIT';
  const check=()=>summarizePath(data,signals,path);
  assert.equal(check().evidenceComplete,true);
  for(const reason of ['NO_OPEN','NO_REFERENCE','QUANTITY_PRECISION','UNKNOWN']){
    gap.reason=reason;
    assert.equal(check().evidenceComplete,false);
  }
  gap.reason='INSUFFICIENT_CASH';
  gap.kind='RISK';
  assert.equal(check().evidenceComplete,false);
  gap.kind='STRATEGY';
  C.gaps.push({...gap,kind:'PASSIVE'});
  assert.equal(check().evidenceComplete,false);
});

test('equal curve lengths do not hide a duplicated confirmation or a missing session',()=>{
  const {data,signals}=fixture(158);
  signals.forEach((f,i)=>f.targets['00001']+=i*.01);
  const path=runPath(data,signals);
  assert.equal(summarizePath(data,signals,path).evidenceComplete,true);
  const curve=path.rounds[0].groups.D.curve;
  curve[4]=curve[3];
  assert.equal(summarizePath(data,signals,path).evidenceComplete,false);
});

test('damaged daily evidence invalidates this and later drawdowns and pairs, never the earlier round',()=>{
  const {data,signals}=fixture();
  signals.forEach((f,i)=>f.targets['00001']+=i*.01);
  const base=runPath(data,signals);
  assert.equal(summarizePath(data,signals,base).pairedRounds,3);
  for(const mutate of [
    curve=>delete curve[5].nav,
    curve=>curve[5].nav=Infinity,
    curve=>curve[5].drawdownPct=NaN,
    curve=>curve[5].confirmedOn=curve[4].confirmedOn,
    curve=>curve.splice(5,1),
  ]){
    const path=structuredClone(base);
    mutate(path.rounds[1].groups.D.curve);
    const result=summarizePath(data,signals,path);
    assert.equal(result.evidenceComplete,false,String(mutate));
    assert.equal(result.comparable,false);
    assert.equal(result.pairedRounds,1);
    assert.equal(result.rounds[0].paired,true);
    assert.equal(result.groups.N.valuationComplete,true);
    for(const row of [result,...result.rounds.slice(1)]){
      const d=row.groups.D;
      assert.equal(row.comparable,false);
      assert.equal(d.valuationComplete,false);
      assert.equal(d.comparable,false);
      assert.equal(d.maxDrawdownPct,null);
      assert.ok(d.observedMaxDrawdownPct>0);
    }
    assert.equal(summarizePath(data,signals,path,{detailed:false}).pairedRounds,1);
  }
});

test('a missing review-day row is not replaced by the next mark, even in a sparse curve',()=>{
  const {data,signals}=fixture();
  for(const remove of [curve=>delete curve[4],curve=>curve.splice(4,1),curve=>curve[4]=null]){
    const path=runPath(data,signals);
    remove(path.rounds[0].groups.N.curve);
    const result=summarizePath(data,signals,path);
    const n=result.rounds[0].groups.N;
    assert.equal(n.checks[1].checked,false);
    assert.equal(n.checks[2].checked,true);
    assert.equal(result.groups.N.maxDrawdownPct,null);
    assert.equal(result.pairedRounds,0);
  }
});

test('full drawdown is rechecked against one continuous NAV peak even if a reported field is finite',()=>{
  const {data,signals}=fixture(),path=runPath(data,signals);
  const summary=summarizePath(data,signals,path);
  let peak=100000,max=0;
  for(const r of summary.rounds){
    for(const p of r.groups.D.curve){
      peak=Math.max(peak,p.nav);
      max=Math.max(max,(peak-p.nav)/peak*100);
    }
    near(r.groups.D.maxDrawdownPct,max);
  }
  assert.ok(max>summary.rounds[0].groups.D.maxDrawdownPct);
  for(const corrupt of [d=>d.maxDrawdownPct=0,d=>d.curve[5].drawdownPct=0]){
    const copy=structuredClone(path);
    corrupt(copy.rounds[1].groups.D);
    const result=summarizePath(data,signals,copy);
    assert.equal(result.evidenceComplete,false);
    assert.equal(result.pairedRounds,1);
    assert.equal(result.groups.D.maxDrawdownPct,null);
    near(result.groups.D.observedMaxDrawdownPct,max);
  }
});

test('incomplete common liquidation leaves full-path P&L unavailable even for an already flat group',()=>{
  const x=fixture(190);
  x.data.bars['02800'].splice(183);
  const p=summarize(x);
  assert.equal(p.completedRounds,1);
  assert.equal(p.unfinished,true);
  assert.equal(p.groups.D.net,null);
  assert.equal(p.groups.N.returnPct,null);
  assert.equal(p.groups.N.maxDrawdownPct,null);
  assert.ok(p.groups.N.observedMaxDrawdownPct>0);
  assert.equal(p.difference.net,null);
  assert.equal(p.rounds.at(-1).groups.N.complete,true);
  assert.ok(p.rounds.at(-1).groups.D.positions['02800']>0);
  assert.equal(p.groups.N.tradedRounds,1);
  near(p.segments[0].groups.N.net,p.rounds[0].groups.N.net);
});

test('common settlement year allocates each round once; gross, cost and return differences are distinct',()=>{
  const x=fixture(),{data,signals}=x;
  for(let i=0;i<data.days.length;i++){
    const date=new Date(Date.UTC(i<215?2021:2024,6,17+i)).toISOString().slice(0,10);
    signals[i].date=data.days[i]=date;
    for(const rows of Object.values(data.bars))rows[i].date=date;
  }
  data.bars['00001'][151].open=10.01;
  data.bars['00001'][161].close=16; // N exits in 2021; common settlement follows in 2022.
  const p=summarize(x);
  assert.equal(p.rounds[1].groups.N.settledOn.slice(0,4),'2021');
  assert.equal(p.rounds[1].settledOn.slice(0,4),'2022');
  assert.deepEqual(p.segments.map(s=>s.rounds),[1,1,1]);
  for(const name of ['N','B','C','D']){
    const group=p.groups[name];
    near(p.segments.reduce((n,s)=>n+s.groups[name].net,0),group.net);
    near(group.gross-group.cost,group.net);
    assert.ok(group.reconciled&&group.reconciliationError<=.01);
    assert.equal(group.wins+group.flat+group.losses,3);
    assert.equal(group.tradedRounds,3);
    assert.equal(group.tradedLosses,3);
    assert.equal(group.longestLosingStreak,3);
  }
  assert.equal(p.groups.N.grossPositiveNetNegative,1);
  assert.equal(p.groups.N.targetTriggers,1);
  assert.equal(p.groups.N.targetsMet,0);
  for(const row of [p,...p.rounds]){
    const {N,B}=row.groups,d=row.difference;
    near(d.gross+d.savedCost,d.net);
    near(d.net,N.net-B.net);
    near(d.returnPp,N.returnPct-B.returnPct);
  }
});

test('doubling friction reruns budgets, triggers and liquidation dates',()=>{
  const x=fixture(158);
  const qty=runPath(x.data,x.signals).rounds[0].groups.N.fills[0].qty;
  x.data.bars['00001'][122].close=30002/qty;
  const a=summarize(x).rounds[0].groups.N,b=summarize(x,{multiplier:2}).rounds[0].groups.N;
  assert.ok(a.fills[0].qty>b.fills[0].qty);
  assert.equal(a.trigger.reason,'TARGET');
  assert.equal(b.trigger.reason,'EXPIRY');
  assert.ok(a.settledOn<b.settledOn);
  assert.ok(a.reconciled&&b.reconciled);
});

function ready(){
  const groups=Object.fromEntries(['N','B','C','D'].map(name=>[name,{
    tradedRounds:12,net:name==='N'?3000:2000,returnPct:name==='N'?3:2,maxDrawdownPct:6,
    reconciled:true,complete:true,valuationComplete:true,gapCount:0,
    exposure:{days:1200,validDays:1200,missingDays:0},
  }]));
  const segments=['2017–2021','2022–2023','2024–2026'].map(label=>({label,rounds:20,groups:{N:{net:1000}}}));
  const main={groups,segments,complete:true,comparable:true,evidenceComplete:true,offset:0,multiplier:1,
    completedRounds:60,cleanRounds:60,pairedRounds:60};
  const origins=[0,1,2,3,4].map(offset=>({...structuredClone(main),offset}));
  origins[4].groups.N.net=origins[4].groups.N.returnPct=0;
  return {main,origins,stress:{...structuredClone(main),multiplier:2},excluded:structuredClone(main),removedSymbol:'00001'};
}

test('exactly 60 settlements, 12 active rounds, 4 winning starts and equal drawdown suffice',()=>{
  assert.equal(diagnose(ready()).status,'历史筛选通过');
  for(const name of ['B','C','D']){
    const x=ready();
    x.main.groups[name].returnPct=3;
    x.main.groups[name].net=3000;
    assert.equal(diagnose(x).status,'未通过');
  }
  for(const change of [
    x=>x.main.groups.N.maxDrawdownPct+=.0001,
    ...[0,1,2].map(i=>x=>x.main.segments[i].groups.N.net=0),
    x=>x.origins[2].groups.N.returnPct=x.origins[2].groups.N.net=0,
    x=>x.stress.groups.N.returnPct=x.stress.groups.N.net=0,
    x=>x.excluded.groups.N.returnPct=x.excluded.groups.N.net=0,
  ]){
    const x=ready();
    change(x);
    assert.equal(diagnose(x).status,'未通过');
  }
});

test('missing evidence takes precedence without hiding an observed loss or comparing a null drawdown',()=>{
  for(const change of [
    x=>x.main.completedRounds--,x=>x.main.groups.N.tradedRounds--,x=>x.main.groups.B.tradedRounds--,
    x=>x.main.pairedRounds--,x=>x.stress.groups.D.exposure.validDays--,
    x=>x.excluded.groups.C.gapCount++,x=>x.origins[3].groups.B.reconciled=false,
    x=>x.origins.pop(),x=>x.main.groups.N.maxDrawdownPct=null,
    x=>x.main.segments[0].rounds=0,
  ]){
    const x=ready();
    change(x);
    x.main.groups.N.net=x.main.groups.N.returnPct=-1;
    const v=diagnose(x);
    assert.equal(v.status,'不足',String(change));
    assert.ok(v.missing.length>0&&v.failed.length>0);
    assert.ok(!v.failed.some(f=>f.includes('回撤')));
  }
});
