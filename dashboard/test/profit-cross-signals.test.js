'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {defaultPolicy:policy}=require('../lib/profit-engine');
const {shift}=require('../lib/profit-data');
const {rankVector,relativeSeries}=require('../lib/profit-relative');
const {crossSeries}=require('../lib/profit-cross-signals');

function fixture(n=195){
  const codes=['00001','00002','00003','00004','00005'];
  const frames=[],l4=[],quotes=[];
  for(let i=0;i<n;i++){
    const date=shift('2020-01-01',i);
    const candidates=codes.map((symbol,j)=>({symbol,return5Pct:j-2,volatilityPct:1,return20Pct:10,
      volumeLogRatio:null,drawdownPct:-1,expectedNetPct:6-j,probability:0.6}));
    frames.push({date,candidates,coverage:1,breadth:0.7,weights:{trend:50,lowVol:20,reversal:30}});
    l4.push({date,regime:'up',targets:{'00002':8,'00001':17}});
    const row={'02800':{open:100+i,close:100+i,volume:1e6}};
    codes.forEach((s,j)=>{row[s]={open:100*(1+(j-2)*0.001)**i,volume:1e6};});
    quotes.push(row);
  }
  return {frames,l4,quotes};
}
const run=({frames,l4,quotes})=>crossSeries(frames,l4,quotes,policy,'02800',5);
const scores=({frames,quotes})=>relativeSeries(frames,quotes,policy,5);
test('ranks are within-date with average ties, constant and absent features neutral',()=>{
  const {frames:[{candidates:c}]}=fixture(1);
  c[0].return5Pct=c[1].return5Pct;
  c[4].volumeLogRatio=5;
  assert.deepEqual(rankVector(c).map(x=>x[0]),[-0.75,-0.75,0,0.5,1]);
  assert.ok(rankVector(c).every(v=>v.slice(1).every(x=>x===0)));
  assert.deepEqual(rankVector([c[0]]),[[0,0,0,0,0]]);
});
test('only matured exits count and a trailing window excludes exactly the expired day',()=>{
  const d=fixture(),r=scores(d);
  assert.equal(r[65].dates,59);
  assert.equal(r[65].scores,null);
  assert.equal(r[66].samples,300);
  assert.equal(r[66].lastExitDate,d.frames[66].date);
  assert.equal(r[66].lastSignalDate,d.frames[59].date);
  assert.equal(r[126].dates,120);
  assert.equal(r[127].dates,120);
  assert.equal(r[127].firstExitDate,d.frames[8].date);
  const ratio=(1-.001)*(1-.0005)/((1+.001)*(1+.0005));
  const x=[-1,-0.5,0,0.5,1];
  const xy=x.reduce((sum,v,j)=>sum+v*100*((1+(j-2)*.001)**5*ratio-1),0)/5;
  assert.ok(Math.abs(r[66].scores['00005']-xy/(.5+.01))<1e-10);
  assert.ok(r[66].scores['00001']<0);
});
test('coverage and minimum samples are separate gates, a missing open is not a flat return',()=>{
  const d=fixture(67);
  d.frames[2].coverage=.79;
  assert.equal(scores(d)[66].dates,59);
  d.frames[2].coverage=1;
  delete d.quotes[66]['00001'];
  const r=scores(d)[66];
  assert.equal(r.dates,60);
  assert.equal(r.samples,299);
  assert.equal(r.scores,null);
  delete d.quotes[66]['00002'];
  assert.equal(scores(d)[66].dates,59);
});
test('smaller eligible label sets carry the same day weight, and the 120-day window forgets old anomalies',()=>{
  const d=fixture(145),base=scores(d);
  delete d.quotes[2]['00001']; // only the entry of the very first cohort
  const r=scores(d);
  assert.equal(r[67].samples,304);
  assert.equal(r[67].dates,61);
  const cost=.999*.9995/(1.001*1.0005);
  function moments(x){
    const y=x.map(v=>100*((1+v*.002)**5*cost-1));
    const mean=y.reduce((a,b)=>a+b)/y.length;
    return [x.reduce((s,v)=>s+v*v,0)/x.length,
      x.reduce((s,v,i)=>s+v*(y[i]-mean),0)/x.length];
  }
  const [a,b]=moments([-.5,0,.5,1]);
  const [c,e]=moments([-1,-.5,0,.5,1]);
  assert.ok(Math.abs(r[67].scores['00005']-(b+60*e)/(a+60*c+.61))<1e-10);
  assert.deepEqual(r.slice(127),base.slice(127));
});
test('equal scores use symbol order and a missing proxy does not change original instructions',()=>{
  const d=fixture(70);
  for(const f of d.frames)for(const c of f.candidates)c.return5Pct=0;
  d.frames[69].candidates.reverse();
  const {B,S,X}=crossSeries(d.frames,d.l4,d.quotes,policy,null,5);
  assert.deepEqual(B[69].targets,d.l4[69].targets);
  assert.deepEqual(Object.keys(S[69].targets),['00001','00002']);
  assert.equal(X[69].regime,'insufficient');
  assert.deepEqual(X[69].targets,{});
});
test('no peek: modifying the next open or truncating future data preserves all earlier scores and targets',()=>{
  const d=fixture(112),orig=structuredClone(d);
  const out=run(d);
  assert.deepEqual(d,orig);
  d.quotes[101]['00005'].open=0.01;
  d.quotes[101]['02800'].close=1;
  const after=run(d);
  const before=run(Object.fromEntries(Object.entries(d).map(([k,a])=>[k,a.slice(0,101)])));
  for(const key of ['B','S','T','X']){
    assert.deepEqual(out[key].slice(0,101),after[key].slice(0,101));
    assert.deepEqual(before[key],out[key].slice(0,101));
  }
  assert.notDeepEqual(out.X[101],after.X[101]);
});
test('two selectors use identical slots; the fallback is visible, extra seats never bypass the forecast gate',()=>{
  const d=fixture(71);
  d.frames[69].candidates[4].probability=0.5;
  d.frames[69].candidates[3].expectedNetPct=0;
  const {B,S,T,X}=run(d);
  assert.deepEqual(B[68].targets,d.l4[68].targets);
  assert.deepEqual(S[60].targets,B[60].targets);
  assert.equal(S[60].fallback,true);
  assert.equal(S[68].fallback,false);
  assert.deepEqual(S[68].targets,{'00005':17,'00004':8});
  assert.deepEqual(T[68].targets,{'00001':15,'00002':15,'00003':15,'00004':15});
  assert.deepEqual(T[68].extra,['00003','00004']);
  assert.deepEqual(X[68].targets,{'00005':15,'00004':15,'00003':15,'00002':15});
  assert.deepEqual(X[69].targets,{'00003':15,'00002':15,'00001':15});
  for(let i=0;i<B.length;i++)for(const [a,b] of [[B,S],[T,X]]){
    assert.deepEqual(Object.values(a[i].targets).sort(),Object.values(b[i].targets).sort());
  }
});
test('equal positive L4 allocations break ties by code even at the fourth seat; only extras use forecasts',()=>{
  const d=fixture(70);
  for(const i of [60,68,69]){
    d.frames[i].candidates.find(c=>c.symbol==='00005').expectedNetPct=20;
    d.frames[i].candidates.reverse();
    d.l4[i].targets={'00001':18,'00002':16,'00003':13,'00005':11,'00004':11};
  }
  d.l4[69].targets={'00001':18,'00002':16,'00003':13};
  const {T,X}=run(d);
  assert.deepEqual(Object.keys(T[68].targets),['00001','00002','00003','00004']);
  assert.deepEqual(Object.keys(X[60].targets),Object.keys(T[68].targets));
  assert.deepEqual(T[69].extra,['00005']);
});
test('zero allocation does not manufacture eligible names; timing can recover before the slow allocator',()=>{
  const d=fixture(70);
  d.l4[68].targets={};d.l4[69].targets={};
  for(const c of d.frames[69].candidates)c.expectedNetPct=-1;
  const a=run(d);
  assert.deepEqual(a.S[68].targets,{});
  assert.equal(Object.keys(a.T[68].targets).length,4);
  assert.deepEqual(a.X[69].targets,{});
});
test('timing requires a continuous index proxy, lower band at 40%, daily emergency exit, no stale history',()=>{
  const d=fixture(100);
  d.frames[21].breadth=0.6;
  d.frames[22].breadth=0.41;
  d.frames[23].breadth=0.4;
  d.frames[24].breadth=0.4;
  d.quotes[24]['02800'].close=30;
  d.l4[25].regime='highRisk';d.l4[25].targets={};
  d.l4[26].regime='insufficient';d.l4[26].targets={};
  delete d.quotes[40]['02800'];
  d.l4[42].regime='highRisk';d.l4[42].targets={};
  const {X}=run(d);
  assert.equal(X[18].regime,'insufficient');
  assert.equal(X[21].targets['00001'],15);
  assert.equal(X[22].targets['00001'],7.5);
  assert.deepEqual(X[23].targets,{});
  assert.notEqual(X[23].regime,'highRisk');
  assert.equal(X[24].regime,'highRisk');
  assert.equal(X[25].regime,'highRisk');
  assert.equal(X[26].regime,'insufficient');
  assert.equal(X[42].regime,'highRisk');
  assert.equal(X[59].regime,'insufficient');
  assert.equal(X[60].regime,'up');
  assert.deepEqual(crossSeries([],[],[],{},null),{B:[],S:[],T:[],X:[]});
});
