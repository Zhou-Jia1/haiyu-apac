'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {summarizeCross,studyCross,verifyCrossBaseline,screenResearch}=require('../lib/profit-cross');
const {studyLayers}=require('../lib/profit-layers');
const {shift}=require('../lib/profit-data');
const {defaultPolicy}=require('../lib/profit-engine');

const row=(b,s,t,x)=>({groups:Object.fromEntries([b,s,t,x].map((v,i)=>['BSTX'[i],{
  usable:v!==null,returnPct:v,pnl:v*1000,fillCount:v?2:0,modelBuys:v?1:0,
  drawdownPct:v===null?null:3,stressReturnPct:v===null?null:v*.9,
}]))});
test('paired samples, empty denominators, interaction and cash ties are independent',()=>{
  const empty=summarizeCross([],8);
  assert.equal(empty.main.paired,0);
  assert.equal(empty.main.meanDeltaPct,null);
  assert.equal(empty.main.candidate.meanReturnPct,null);
  assert.equal(empty.gate.status,'insufficient');
  const a=summarizeCross([row(0,0,0,0),row(-1,1,2,8),row(2,null,2,1),row(null,1,1,1)],8);
  assert.equal(a.common,2);
  assert.equal(a.main.paired,3);
  assert.equal(a.main.wins,1);
  assert.equal(a.main.cashTies,1);
  assert.equal(a.main.ties,1);
  assert.equal(a.main.losses,1);
  assert.equal(a.main.candidate.positive,2);
  assert.equal(a.main.candidate.met,1);
  assert.equal(a.main.medianDeltaPct,0);
  assert.equal(a.main.meanDeltaPct,8/3);
  assert.deepEqual(a.effects.map(p=>[p.from,p.to,p.paired]),[
    ['B','S',2],['B','T',3],['T','X',4],['S','X',3]]);
  assert.equal(a.interaction.meanDeltaPct,2);
});
test('a single exceptional window is insufficient for a robust positive assessment',()=>{
  const a=Array.from({length:9},()=>row(-2,1,2,-1));
  a[0]=row(1,2,3,20);
  const r=summarizeCross(a,8);
  assert.ok(r.main.candidate.meanReturnPct>0&&r.main.medianDeltaPct>0);
  assert.equal(r.main.candidate.withoutBestPct,-1);
  assert.equal(r.gate.status,'failed');
  assert.ok(r.gate.reasons.includes('BEST_WINDOW'));
});
test('gate needs actual model-backed buys and complete stress evidence in both pools',()=>{
  const a=Array.from({length:9},()=>row(1,1,1,2));
  const good=summarizeCross(a,8);
  assert.equal(good.gate.status,'passed');
  assert.equal(screenResearch([{size:12,summary:good},{size:24,summary:good}]),'passed');
  assert.equal(screenResearch([{size:12,summary:good}]),'insufficient');
  a[0].groups.X.stressReturnPct=null;
  assert.equal(summarizeCross(a,8).gate.status,'insufficient');
  a[0].groups.X.stressReturnPct=1;
  a[0].groups.X.drawdownPct=10.1;
  assert.equal(summarizeCross(a,8).gate.status,'failed');
  for(const w of a.slice(0,5))w.groups.X.modelBuys=0;
  const bad=summarizeCross(a,8);
  assert.equal(bad.gate.status,'insufficient');
  assert.equal(screenResearch([{size:12,summary:good},{size:24,summary:bad}]),'insufficient');
});
function fixture(){
  const days=Array.from({length:155},(_,i)=>shift('2017-01-01',i));
  const symbols=['00001','00002','00003','00004','00005','00006','00007','00008'];
  const bars=Object.fromEntries([...symbols,'02800'].map((symbol,j)=>[symbol,days.map((date,i)=>{
    // Two declining stocks keep both classes represented when the proxy trends up.
    const open=50+(j<2?-0.08:0.08)*i+0.04*Math.sin(i+j);
    return {date,open,high:open+1,low:open-1,close:open+.1,volume:1e6};
  })]));
  return {days,symbols,bars,proxy:'02800',source:{}};
}
test('cross-study shares the L4 clock, book, decisions and verifiable buy-day provenance',()=>{
  const data=fixture(),p=studyCross(data,data.symbols,defaultPolicy);
  const reference=studyLayers(data,data.symbols,defaultPolicy);
  assert.equal(verifyCrossBaseline(p,reference),true);
  const w=p.windows[0],g=w.groups.X;
  assert.equal(w.decisions.length,12);
  assert.equal(w.decisions[0].asOf,data.days[89]);
  assert.equal(w.decisions[0].day,data.days[90]);
  assert.ok(g.modelBuys>0);
  assert.ok(g.audit.lots.length>0);
  assert.ok(g.audit.lots.every(l=>w.decisions.some(d=>!d.fallback&&d.day===l.buyDay&&d.targets.X[l.symbol]>0)));
  assert.ok(Math.abs(g.audit.summary.netPnl-g.pnl)<.01);
  assert.equal(verifyCrossBaseline(p,{...reference,digest:'new'}),false);
  reference.windows[0].groups.L4.fees+=1;
  assert.throws(()=>verifyCrossBaseline(p,reference),/BASELINE_DRIFT/);
});
test('no proxy still honours B and S but gives no timing evidence except emergency exits',()=>{
  const data=fixture();
  data.proxy=null;
  for(const s of data.symbols)for(let i=91;i<110;i++){
    const b=data.bars[s][i];
    b.close+=i%2?5:-5;
    b.high+=6;b.low-=6;
  }
  const p=studyCross(data,data.symbols);
  const w=p.windows[0];
  assert.deepEqual(w.groups.X.audit.lots,[]);
  assert.equal(w.groups.D,null);
  assert.equal(w.decisions[0].proxyMean,null);
  assert.ok(w.decisions.every(d=>!Object.keys(d.targets.T).length));
  assert.ok(w.decisions.some(d=>d.timingRegime==='highRisk'));
  assert.equal(w.groups.X.signalDays,0);
  assert.equal(w.comparable,false);
});
test('CLI refuses unknown options before any network access',()=>{
  const path=require('node:path').join(__dirname,'../scripts/profit-cross.js');
  const r=require('node:child_process').spawnSync(process.execPath,['--no-experimental-fetch',path,'--fit'],{
    encoding:'utf8',windowsHide:true,timeout:5000,
  });
  assert.equal(r.status,1);
  assert.match(r.stderr,/INVALID_MODE/);
});
