'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {windows,rebalance,evaluate,statistics,poolStudy,shortStudy}=require('../lib/profit-cadence');
const {defaultPolicy,replay}=require('../lib/profit-engine');
const {sessions,readUniverse}=require('../lib/profit-data');
const days=sessions('2026-05-04','2026-06-30');
const range={start:1,end:16};
function fixture(){
  const bars=days.map(date=>({date,open:100,close:100,low:100,high:100,volume:1e6}));
  const frames=days.map((date,i)=>({date,regime:'up',targets:i?{}:{'00001':20},
    candidates:[{symbol:'00001',probability:0.75,expectedPct:1}]}));
  return {data:{days,symbols:['00001'],proxy:null,bars:{'00001':bars}},frames};
}
test('pre-registered disjoint windows include a five-day clearing buffer',()=>{
  assert.deepEqual(windows(220),[{start:90,end:149},{start:155,end:214}]);
  assert.deepEqual(windows(154),[]);
  assert.equal(rebalance(6,1),true);
  assert.equal(rebalance(5,1),false);
});
test('normal orders wait five sessions, use the same execution costs and preserve all offsets',()=>{
  const {data,frames}=fixture();
  const w=evaluate(data,frames,range);
  assert.equal(w.phases.length,5);
  assert.deepEqual(w.B5,w.phases[0]);
  assert.equal(w.phases[1].fillCount,0);
  assert.equal(w.B5.holdingDays,5);
  assert.equal(w.B.holdingDays,1);
  assert.ok(w.B5.pnl<0);
  assert.equal(w.B5.pnl,w.B.pnl);
  assert.ok(w.B5.exposurePct>w.B.exposurePct);
  assert.equal(w.forecast.n,10);
  assert.equal(w.forecast.brier,0.5625);
  assert.equal(w.forecast.maePct,1);
  assert.equal(w.D,null);
  assert.equal(w.comparable,true);
});
test('intra-cycle high risk is not ignored; a missing held quote blocks a ranked comparison',()=>{
  const {data,frames}=fixture();
  frames[2].regime='highRisk';
  assert.equal(evaluate(data,frames,range).B5.holdingDays,2);
  data.bars['00001'][3].volume=null;
  const w=evaluate(data,frames,range);
  assert.equal(w.comparable,false);
  assert.equal(w.B5.exposurePct,null);
  assert.equal(w.deltaPct,null);
  assert.equal(statistics([w]).paired,0);
});
test('a suspended exit cannot be ranked as a final account return',()=>{
  const {data,frames}=fixture();
  frames.forEach(f=>{f.targets={'00001':20};});
  data.bars['00001'].splice(17);
  const w=evaluate(data,frames,range);
  assert.equal(w.B5.state,'EXITING');
  assert.equal(w.comparable,false);
  assert.equal(w.deltaPct,null);
  assert.equal(w.B5.holdingDays,null);
});
test('pool provenance excludes rejected and off-calendar rows outside the requested cohort',()=>{
  const {data}=fixture();
  data.source={errors:{'00002':'NO_HISTORY'},offCalendar:{'00002':['2026-05-01']}};
  const subset=poolStudy(data,data.symbols);
  assert.deepEqual(subset.source.offCalendar,{});
  assert.deepEqual(subset.source.errors,{});
  assert.equal(subset.source.availableSymbols,1);
  const expanded=poolStudy(data,['00001','00002']);
  assert.equal(expanded.source.availableSymbols,1);
  assert.equal(expanded.source.coverage,0.5);
});
test('a fully priced cash pair is disclosed as a tie and not a trading win',()=>{
  const {data,frames}=fixture();
  frames[0].targets={};
  const s=statistics([evaluate(data,frames,range)]);
  assert.equal(s.cashTies,1);
  assert.equal(s.ties,1);
  assert.equal(s.positiveB5,0);
  assert.equal(s.wins,0);
});
test('no usable regime before expiry is not a zero-return pair at any offset',()=>{
  const {data,frames}=fixture();
  for(const f of frames.slice(0,range.end-1))f.regime='insufficient';
  const w=evaluate(data,frames,range);
  assert.equal(w.comparable,false);
  assert.equal(w.signalDays,0);
  assert.equal(w.deltaPct,null);
  assert.deepEqual(statistics([w]).phasePaired,[0,0,0,0,0]);
});
test('the fixed short check cannot shift its training prefix or the settlement cutoff',async()=>{
  const data=await readUniverse({dataMode:'demo',now:()=>Date.parse('2026-12-12T11:00Z')});
  for(const days of [data.days.slice(1),data.days.slice(0,-1)]){
    assert.throws(()=>shortStudy({...data,days}),/SHORT_HISTORY_CHANGED/);
  }
});
test('unchanged V6 daily replay, and no look-ahead into later windows',async()=>{
  const x=await readUniverse({dataMode:'demo',now:()=>Date.parse('2026-12-12T11:00Z')});
  const daily=replay(x,defaultPolicy);
  const audit=shortStudy(x).windows[1];
  assert.equal(audit.B.pnl,daily.report.groups.B.pnl);
  assert.equal(audit.C.pnl,daily.report.groups.C.pnl);
  const before=poolStudy(x,x.symbols);
  assert.equal(before.windows.length,2);
  assert.equal(before.tailDays,14);
  for(const row of x.bars[x.symbols[0]])if(row.date>x.days[154]){
    row.high*=3;row.close*=3;
  }
  assert.deepEqual(poolStudy(x,x.symbols).windows[0],before.windows[0]);
});
