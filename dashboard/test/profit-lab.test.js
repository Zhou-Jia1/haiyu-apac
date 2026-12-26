'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const Database=require('better-sqlite3');
const {randomUUID}=require('node:crypto');
const {readUniverse}=require('../lib/profit-data');
const {createProfitLab}=require('../lib/profit-lab');
const {replay,defaultPolicy}=require('../lib/profit-engine');
const date=day=>Date.parse(day+'T11:02:00Z');
const now=()=>date('2026-12-11');
const account={id:'example',cash:100000,policy:defaultPolicy};
const base={accountId:account.id,targetPct:8};
const author={...base,allowMarket:true,scheduled:true,model:null,callLimit:10,allowPaid:false};
function setup(t,opts={}){
  const db=new Database(':memory:');
  const lab=createProfitLab({db,dataMode:'demo',accounts:()=>[account],now,autoTick:false,...opts});
  t.after(async()=>{await lab.close();db.close();});
  return lab;
}
test('profit: historical run persists in isolation and reading or repeating a command never calls a provider',async t=>{
  const lab=setup(t);
  assert.deepEqual(lab.status().runs,[]);
  const key=randomUUID(),r=await lab.create('history',base,key);
  assert.equal(r.books.A,null);
  assert.equal(r.report.verdict,'unverified');
  assert.equal(r.mode,'history');
  assert.equal(r.books.C.state,'SETTLED');
  assert.equal(r.books.C.fills[0].date>r.decisions[0].day,true);
  assert.equal(r.id,(await lab.create('history',base,key)).id);
  assert.equal(lab.status().runs.length,1);
  assert.deepEqual(lab.get(r.id).report,r.report);
  await assert.rejects(lab.create('history',{...base,targetPct:7},key),{code:'KEY_CONFLICT'});
  await assert.rejects(lab.create('forward',{...author,scheduled:false},randomUUID()));
});
test('profit: replay omits AI and targets never affect preceding observations',async()=>{
  const sample=await readUniverse({dataMode:'demo',now});
  const one=replay(sample,{...defaultPolicy,targetPct:10});
  sample.bars[sample.symbols[0]].at(-2).close*=2;
  const two=replay(sample,{...defaultPolicy,targetPct:10});
  assert.ok(one.decisions.length>=60);
  assert.deepEqual(one.decisions.slice(0,-4),two.decisions.slice(0,-4));
  assert.equal(one.report.excess.B,null);
});
test('profit: daily forward state, no paid call in demo and no duplicate decision',async t=>{
  let at=date('2026-12-08');
  const lab=setup(t,{now:()=>at});
  const r=await lab.create('forward',author,randomUUID());
  assert.equal(r.decisions.length,0);
  await lab.tick();await lab.tick();
  const after=lab.get(r.id);
  assert.equal(after.decisions.length,1);
  assert.equal(after.valid,0);
  assert.equal(after.kind,'demo');
  const noop=randomUUID();
  await lab.advance(r.id,noop);
  at=date('2026-12-10');
  assert.equal((await lab.advance(r.id,noop)).decisions.length,1);
  await lab.tick();
  assert.equal(lab.get(r.id).decisions.length,2);
  assert.equal(lab.get(r.id).scheduled,3);
  const stopped=await lab.stop(r.id,randomUUID());
  assert.ok(['EXITING','SETTLED'].includes(stopped.state));
});

test('profit: offline sessions before manual or scheduled liquidation remain in the denominator',async t=>{
  for(const stop of [false,true]){
    let at=date('2026-12-07');
    const lab=setup(t,{now:()=>at,accounts:()=>[{...account,policy:{...account.policy,maxDays:4}}]});
    const r=await lab.create('forward',author,randomUUID());
    await lab.tick();at=date('2026-12-11');
    if(stop)await lab.stop(r.id,randomUUID());else await lab.tick();
    assert.equal(lab.get(r.id).scheduled,4);
  }
});

test('profit: AI cannot spend the reserve even if account gross cap is higher',()=>{
  const {initialize,finishDay}=require('../lib/profit-engine');
  const r=initialize(defaultPolicy,'forward','forward');r.model='sample';
  const d={day:'2026-12-11',regime:'up',targets:{'00700':10},decisionId:'fixture'};
  finishDay(r,d,{status:'REJECTED',reply:{generationStatus:'provider-response',model:'sample',reportedModel:'sample',
    summary:'提高配置。',counterargument:'仓位可能过高。',
    targets:[{symbol:'00700',citations:['f'],weightPct:25}]},
    request:{input:{facts:[{symbol:'00700',snapshotId:'f'}],portfolio:{weights:{}}}}});
  assert.equal(r.valid,0);
  assert.equal(d.aiStatus,'REJECTED');
});
