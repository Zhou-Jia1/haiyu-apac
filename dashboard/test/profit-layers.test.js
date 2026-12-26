'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {sessions,readUniverse}=require('../lib/profit-data');
const {defaultPolicy}=require('../lib/profit-engine');
const {poolStudy}=require('../lib/profit-cadence');
const {summarizeLayers,evaluateLayers,studyLayers,verifyBaseline,idleReasons}=require('../lib/profit-layers');
const keys=['L0','L1','L2','L3','L4'];
const range={start:1,end:16};

test('study CLI rejects parameter overrides before any download',()=>{
  const file=require('node:path').join(__dirname,'../scripts/profit-layers.js');
  const r=require('node:child_process').spawnSync(process.execPath,['--no-experimental-fetch',file,'--target=2'],{
    encoding:'utf8',windowsHide:true,timeout:5000,
  });
  assert.equal(r.status,1);
  assert.match(r.stderr,/INVALID_MODE/);
});

function example(){
  const days=sessions('2026-05-04','2026-06-30');
  const bars=days.map(date=>({date,open:100,high:100,low:100,close:100,volume:100000}));
  const layers=Object.fromEntries(keys.map(k=>[k,days.map((date,i)=>({
    date,regime:'up',targets:i?{}:{'00001':20},
  }))]));
  return {data:{days,symbols:['00001'],bars:{'00001':bars},proxy:null},layers};
}
test('no evidence is not a measured zero return',()=>{
  const s=summarizeLayers([],8);
  assert.equal(s.main.paired,0);
  assert.equal(s.main.medianDeltaPct,null);
  assert.equal(s.main.candidate.medianReturnPct,null);
  assert.equal(s.main.candidate.worstDrawdownPct,null);
});
test('explain no fills once per scheduled rebalance, excluding expiry and unscheduled days',()=>{
  const {layers}=example();
  const series=layers.L4;
  const frames=series.map(()=>({weights:{trend:20},candidates:[]}));
  for(const f of series)f.targets={};
  series[0].regime='insufficient';
  series[5].regime='highRisk';
  frames[10].weights={trend:0};
  assert.deepEqual(idleReasons(frames,series,range),{
    insufficient:1,highRisk:1,noWeight:1,noForecast:0,proposed:0,other:0});
  series[0].regime=series[5].regime='up';
  series[5].targets={'00001':20};
  assert.deepEqual(idleReasons(frames,series,range),{
    insufficient:0,highRisk:0,noWeight:1,noForecast:1,proposed:1,other:0});
});
test('the same five-day execution clock allows daily risk reduction in just one book',()=>{
  const {data,layers}=example();
  layers.L4[2].regime='highRisk';
  const w=evaluateLayers(data,layers,range);
  assert.equal(w.groups.L4.holdingDays,2);
  assert.equal(w.groups.L0.holdingDays,5);
  assert.equal(w.groups.L1.pnl,w.groups.L0.pnl);
  assert.equal(w.groups.L4.signalDays,15);
  assert.equal(w.groups.D,null);
  assert.ok(w.groups.L0.stressReturnPct<w.groups.L0.returnPct);
  assert.equal(w.comparable,true);
  layers.L3[1].date=data.days[2];
  assert.throws(()=>evaluateLayers(data,layers,range),/CLOCK_MISMATCH/);
});
test('no signal is different from a valid cash tie, including phase-specific denominators',()=>{
  const {data,layers}=example();
  for(const series of Object.values(layers))for(const f of series)f.targets={};
  for(const f of layers.L2)f.regime='insufficient';
  const w=evaluateLayers(data,layers,range);
  const s=summarizeLayers([w],8);
  assert.equal(w.groups.L2.usable,false);
  assert.equal(s.common,0);
  assert.deepEqual(s.steps.map(p=>p.paired),[1,0,0,1]);
  assert.equal(s.main.cashTies,1);
  assert.equal(s.main.ties,1);
  assert.equal(s.main.candidate.positive,0);
  assert.equal(s.main.candidate.met,0);
});
test('a missing held quote or unresolved liquidation excludes a pair, not the whole row',()=>{
  const {data,layers}=example();
  for(const f of layers.L4)f.targets={};
  data.bars['00001'][4].volume=null;
  const w=evaluateLayers(data,layers,range);
  assert.ok(!w.comparable&&w.groups.L4.usable);
  assert.equal(w.deltaPct,null);
  assert.ok(w.issues.some(s=>s.includes('L0')));
  assert.equal(summarizeLayers([w],8).main.paired,0);
  for(const f of layers.L0)f.targets={'00001':20};
  data.bars['00001'].splice(17);
  assert.equal(evaluateLayers(data,layers,range).groups.L0.state,'EXITING');
});
test('pair metrics count actual settlement, wins and stress on their own denominators',()=>{
  const group=x=>({usable:true,returnPct:x,drawdownPct:2,fillCount:2,stressReturnPct:x>0?x-0.5:null});
  const rows=[8,2,-1,0].map(x=>({groups:{L0:group(1),L1:group(2),L2:group(3),L3:group(4),L4:group(x)}}));
  const {main,common}=summarizeLayers(rows,8);
  assert.equal(common,4);
  assert.equal(main.wins,2);
  assert.equal(main.losses,2);
  assert.equal(main.candidate.positive,2);
  assert.equal(main.candidate.met,1);
  assert.equal(main.candidate.stressPaired,2);
  assert.equal(main.candidate.stressPositive,2);
  assert.equal(main.medianDeltaPct,0);
});
test('same input must reproduce the old five-day books, and later quotes cannot affect earlier rows',async()=>{
  const data=await readUniverse({dataMode:'demo',now:()=>Date.parse('2026-12-12T11:00Z')});
  const baseline=poolStudy(data,data.symbols);
  const p=studyLayers(data,data.symbols,defaultPolicy);
  assert.equal(verifyBaseline(p,baseline),true);
  assert.equal(p.digest,baseline.digest);
  assert.equal(p.windows[0].groups.L0.pnl,baseline.windows[0].B5.pnl);
  assert.equal(p.windows[1].groups.C.pnl,baseline.windows[1].C.pnl);
  assert.equal(verifyBaseline(p,{...baseline,digest:'revised'}),false);
  baseline.windows[0].B5.pnl++;
  assert.throws(()=>verifyBaseline(p,baseline),/BASELINE_DRIFT/);
  for(const bar of data.bars[data.symbols[0]])if(bar.date>data.days[154]){
    bar.high*=4;bar.close*=4;
  }
  assert.deepEqual(studyLayers(data,data.symbols).windows[0],p.windows[0]);
});
