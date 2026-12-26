'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createHash}=require('node:crypto'),{mkdtempSync,rmSync}=require('node:fs'),{tmpdir}=require('node:os'),path=require('node:path');
const Database=require('better-sqlite3');
const {createAutopilotDesk}=require('../lib/autopilot-desk');
const {getCatalog,demoDetail}=require('../lib/autopilot-catalog');
const {resolveStock}=require('../lib/market-data-source');
const weekday=(_,day)=>![0,6].includes(new Date(day).getUTCDay()),DAY=86400000;
const identity={host:'opencode.ai',model:'isolated-fixture',protocol:'chat-completions'};
const policy={mode:'hk',capital:100000,lossPct:15,maxDays:50,singlePct:50,grossPct:90,turnoverPct:150,feeBps:5,slippageBps:10};
const auth={scheduled:true,allowMarket:true,allowPaid:true,dailyLimit:1,totalLimit:20,provider:identity};
const say=(i,weights={})=>({summary:'本地测试比较候选及持有现金。',counterargument:'过往价格不能保证收益。',
  targets:Object.entries(weights).map(([symbol,weightPct])=>({symbol,weightPct,citations:[i.facts.find(f=>f.symbol===symbol).snapshotId],reason:'以冻结日线验证仓位。'})),
  model:identity.model,reportedModel:identity.model,usage:null,cost:null});
function harness(t,opts={}){
  let at=Date.parse('2026-11-20T19:00:00+08:00'),seq=0,reads=0,calls=0,db,desk;
  const symbols=getCatalog('hk','live').symbols,cal=opts.calendar||weekday;
  const p={...identity,configured:true},dataMode=opts.dataMode||'live';
  const dir=mkdtempSync(path.join(tmpdir(),'autopilot-ledger-test-')),file=path.join(dir,'isolated.db');
  function detail(mode,symbol){
    const instr={...resolveStock(mode,symbol),origin:'verified'},base=Date.parse('2026-10-01');
    const end=Date.parse(new Date(at+8*3600000).toISOString().slice(0,10)),bars=[];
    for(let d=end;bars.length<30;d-=DAY){
      const date=new Date(d).toISOString().slice(0,10);if(!weekday(mode,date))continue;
      const i=symbols.indexOf(symbol),trend=1+(12-i)*(d-base)/DAY/3000,raw=(100+Math.max(0,i))*trend;
      const row=opts.bar?.(symbol,date,raw)||{};
      const open=row.open??raw,close=row.close??raw;
      bars.unshift({date,open,high:Math.max(open,close)*1.01,low:Math.min(open,close)*.99,close,volume:row.volume??500000});
    }
    const source='Yahoo',interval='1d',priceBasis='provider-ohlc',id=createHash('sha256').update(JSON.stringify([instr.id,source,interval,priceBasis,bars])).digest('hex');
    return {instrument:instr,dataMode:'live',history:{id,source,interval,priceBasis,returnedProviderSymbol:instr.providerSymbol,
      receivedAt:at,bars,count:bars.length,startDate:bars[0].date,endDate:bars.at(-1).date,missingVolumeCount:0}};
  }
  const api={p,symbols,detail,get desk(){return desk;},get db(){return db;},get at(){return at;},get reads(){return reads;},get calls(){return calls;},
    time(d,clock='19:00'){at=Date.parse(d+'T'+clock+':00+08:00');},
    async day(d,clock){api.time(d,clock);await desk.tick();},
    key:()=>('command_key_'+(++seq)),create(changes={}){return desk.create({...policy,...changes},api.key()).id;},
    authorize(id,changes={}){return desk.change(id,'authorize',{...auth,...changes},api.key());},
    start(id,targetPct=50){return desk.change(id,'start',{targetPct},api.key());},
    async reboot(){await desk.close();db.close();boot();}};
  function boot(){db=new Database(file);desk=createAutopilotDesk({db,dataMode,calendar:cal,catalogFor:opts.catalogFor,now:()=>at,autoTick:false,
    read:async(m,s,permit)=>{reads++;assert.equal(permit(),true);return opts.read?opts.read(m,s,api):dataMode==='demo'?demoDetail(m,s,at):detail(m,s);},
    readCached:opts.readCached?(m,s)=>opts.readCached(m,s,api):undefined,model:{status:()=>p,
      propose:async i=>{calls++;if(dataMode==='demo')throw Error('demo must never call a model');return opts.model?opts.model(i,api):say(i);}}});}
  boot();t.after(async()=>{await desk.close();db.close();rmSync(dir,{recursive:true,force:true});});return api;
}
test('local read contention does not consume the authorized daily scan or model slot',async t=>{
  let busy=true;
  const h=harness(t,{read(m,s,api){
    if(busy&&s===api.symbols[4])throw Object.assign(new Error('fixture'),{code:'CENTER_BUSY'});
    return api.detail(m,s);
  }});
  const id=h.create();h.authorize(id);h.start(id);
  await h.desk.tick();
  assert.equal(h.calls,0);
  assert.equal(h.desk.account(id).rounds[0].reason,'CENTER_BUSY');
  assert.equal(h.desk.account(id).used.total,0);
  busy=false;
  await h.day('2026-11-20','19:01');
  assert.equal(h.calls,1);
  assert.equal(h.desk.account(id).rounds[0].report.checkedCount,12);
  await h.desk.tick();
  assert.equal(h.calls,1);
});
test('cold account: strict policy/identity, no stock inputs, idempotency, read-only views and one goal at a time',async t=>{
  const h=harness(t),d=h.desk,id=h.create();
  assert.equal(d.account(id).state,'IDLE');assert.equal(d.account(id).auth.totalLimit,0);assert.equal(h.reads+h.calls,0);
  assert.throws(()=>h.start(id),{code:'AUTH_CHANGED'});assert.throws(()=>h.create({brokerPassword:'x'}),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>h.authorize(id,{provider:{...identity,model:'other'}}),{code:'AUTH_CHANGED'});
  h.authorize(id);const key=h.key(),g=d.change(id,'start',{targetPct:10},key).goal;
  assert.equal(d.change(id,'start',{targetPct:10},key).goal.id,g.id);assert.throws(()=>d.change(id,'start',{targetPct:11},key),{code:'IDEMPOTENCY_CONFLICT'});
  assert.throws(()=>h.start(id),{code:'AUTOPILOT_CONFLICT'});assert.throws(()=>d.change(id,'start',{targetPct:10,symbols:[]},h.key()),{code:'INVALID_ARGUMENT'});
  d.status();d.list();d.account(id);assert.equal(h.reads+h.calls,0);
  await Promise.all([d.tick(),d.tick()]);const a=d.account(id),r=a.rounds[0];
  assert.equal(r.status,'HOLD',JSON.stringify(r));assert.equal(r.reason,'CHOSE_NO_CHANGE');assert.equal(r.selected.length,8);assert.equal(r.report.catalogCount,12);
  assert.equal(a.goal.book.orders.length,0);assert.equal(a.goal.baselineSymbols.length,8);assert.equal(r.decisionAt,h.at);assert.equal(h.calls,1);
  await d.tick();d.account(id);assert.equal(h.reads,12);assert.equal(h.calls,1);
  d.change(id,'end',{},h.key());const newGoal=h.start(id);assert.equal(newGoal.goal.config.capital,policy.capital);
  await d.tick();assert.equal(h.calls,1);assert.equal(d.account(id).rounds[0].reason,'ACCOUNT_DAY_ALREADY_USED');
});
function unlimited(a){
  return {...auth,quotaMode:'unlimited',dailyLimit:null,totalLimit:null,expectedVersion:a.auth.version,
    expectedGoalId:['RUNNING','PAUSED'].includes(a.state)?a.goal.id:null};
}
function preserve(a){
  return {scheduled:true,allowMarket:true,allowPaid:true,provider:identity,quotaMode:'preserve',
    expectedVersion:a.auth.version,expectedGoalId:['RUNNING','PAUSED'].includes(a.state)?a.goal.id:null};
}
const legacyOff={scheduled:true,allowMarket:true,allowPaid:false,provider:null,dailyLimit:0,totalLimit:0};
const allOff={...legacyOff,scheduled:false,allowMarket:false};
// Older ledgers can contain grants that current commands must not create.
function loadLegacyGrant(h,id,changes){
  const current=h.desk.account(id);
  h.db.prepare('UPDATE ap_accounts SET auth=? WHERE id=?').run(
    JSON.stringify({...auth,...changes,version:current.auth.version+1}),id);
  return h.desk.account(id);
}
test('legacy first authorization and tighter limits are replayable but cannot restore revoked permissions',async t=>{
  const h=harness(t),id=h.create(),firstKey=h.key(),cutKey=h.key();
  const submit=(value,key=h.key())=>h.desk.change(id,'authorize',value,key);
  const first=submit(auth,firstKey),cut={...auth,totalLimit:3};
  assert.equal(first.auth.version,1);assert.deepEqual(submit(auth,firstKey),first);
  const lowered=submit(cut,cutKey);
  assert.equal(lowered.auth.totalLimit,3);assert.deepEqual(submit(cut,cutKey),lowered);
  assert.throws(()=>submit(auth,cutKey),{code:'IDEMPOTENCY_CONFLICT'});
  for(const old of [auth,cut,{...auth,allowMarket:false}])
    assert.throws(()=>submit(old),{code:'AUTH_CHANGED',httpStatus:409});
  const noMarket=submit({...cut,allowMarket:false});
  assert.throws(()=>submit({...cut,totalLimit:1}),{code:'AUTH_CHANGED'});
  assert.throws(()=>submit(legacyOff),{code:'AUTH_CHANGED'});
  assert.deepEqual(h.desk.account(id),noMarket);
  const revoked=submit(allOff);
  await h.reboot();
  for(const stale of [auth,cut,legacyOff,{...legacyOff,scheduled:false},{...legacyOff,allowMarket:false}])
    assert.throws(()=>submit(stale),{code:'AUTH_CHANGED',httpStatus:409});
  assert.deepEqual(submit(auth,firstKey),revoked);assert.deepEqual(submit(cut,cutKey),revoked);
  assert.equal(submit(unlimited(revoked)).callPolicy.mode,'unlimited');
});
test('legacy requests cannot downgrade unlimited or switch providers, but may revoke all permissions',t=>{
  const h=harness(t),id=h.create(),first=h.authorize(id),other={...identity,model:'other-model'};
  h.p.model=other.model;
  assert.throws(()=>h.authorize(id,{provider:other,totalLimit:1}),{code:'AUTH_CHANGED'});
  h.p.model=identity.model;
  const upgraded=h.authorize(id,unlimited(first));
  assert.throws(()=>h.authorize(id,{totalLimit:1}),{code:'AUTH_CHANGED'});
  assert.throws(()=>h.authorize(id,{scheduled:false}),{code:'AUTH_CHANGED'});
  assert.deepEqual(h.desk.account(id),upgraded);
  h.p.configured=false;
  assert.equal(h.authorize(id,allOff).callPolicy.mode,'off');
});
test('legacy requests cannot reset damaged grants or claim a false first authorization',t=>{
  const h=harness(t),id=h.create(),blank=h.desk.account(id).auth;
  const write=h.db.prepare('UPDATE ap_accounts SET auth=? WHERE id=?');
  function reject(current){
    write.run(JSON.stringify(current),id);
    for(const old of [auth,allOff])assert.throws(()=>h.authorize(id,old),{code:'AUTH_CHANGED',httpStatus:409});
    assert.deepEqual(h.desk.account(id).auth,current);
  }
  for(const patch of [{scheduled:true},{allowMarket:true},{allowPaid:true},{extra:true},{version:-1}])reject({...blank,...patch});
  write.run(JSON.stringify(blank),id);h.authorize(id);const revoked=h.authorize(id,allOff);
  reject(blank);
  reject({...auth,version:2,totalLimit:0});
  reject({...auth,version:Number.MAX_SAFE_INTEGER});
  write.run(JSON.stringify(revoked.auth),id);h.authorize(id,unlimited(revoked));h.start(id);
  reject(blank);
});
test('preserve keeps server limits, the frozen ceiling, and idempotency across revocation',async t=>{
  const h=harness(t),id=h.create();
  h.authorize(id,{totalLimit:1});h.start(id);await h.desk.tick();
  assert.throws(()=>h.authorize(id,{totalLimit:7}),{code:'AUTH_CHANGED'});
  const previous=loadLegacyGrant(h,id,{totalLimit:7}),body={...preserve(previous),scheduled:false},key=h.key();
  const submit=(value,k=h.key())=>h.desk.change(id,'authorize',value,k);
  const saved=submit(body,key);
  assert.deepEqual(saved.auth,{...previous.auth,scheduled:false,version:previous.auth.version+1});
  assert.deepEqual(saved.callPolicy,{mode:'limited',dailyLimit:1,totalLimit:1});
  assert.equal(saved.state,'PAUSED');assert.deepEqual(saved.goal.frozenAuth,previous.goal.frozenAuth);
  assert.deepEqual(saved.used,previous.used);assert.deepEqual(submit(body,key),saved);
  assert.throws(()=>submit({...body,scheduled:true},key),{code:'IDEMPOTENCY_CONFLICT'});
  assert.throws(()=>submit(body),{code:'AUTH_CHANGED'});
  const stale=preserve(saved);
  assert.throws(()=>h.authorize(id,legacyOff),{code:'AUTH_CHANGED'});
  const revoked=h.authorize(id,{...guardedOff(saved),scheduled:false});
  await h.reboot();
  assert.throws(()=>submit(stale),{code:'AUTH_CHANGED'});
  assert.throws(()=>submit(preserve(revoked)),{code:'AUTH_CHANGED'});
  assert.deepEqual(submit(body,key),revoked);
  assert.deepEqual(h.desk.account(id),revoked);assert.equal(h.calls,1);
});
test('preserve compares an exact goal even when start has not changed the account version',t=>{
  const h=harness(t),id=h.create(),submit=body=>h.desk.change(id,'authorize',body,h.key());
  const idle=h.authorize(id,{totalLimit:13});
  const saved=submit({...preserve(idle),allowMarket:false});
  assert.deepEqual(saved.auth,{...idle.auth,allowMarket:false,version:idle.auth.version+1});
  const ready=submit(preserve(saved)),first=h.start(id);
  assert.equal(first.auth.version,ready.auth.version);
  assert.throws(()=>submit(preserve(ready)),{code:'AUTH_CHANGED'});
  h.desk.change(id,'end',{},h.key());const current=h.start(id);
  assert.throws(()=>submit({...preserve(current),expectedGoalId:first.goal.id}),{code:'AUTH_CHANGED'});
  assert.deepEqual(h.desk.account(id),current);
});
test('preserve cannot create, switch, upgrade, repair or override paid authorization',t=>{
  const h=harness(t),id=h.create(),submit=body=>h.desk.change(id,'authorize',body,h.key());
  assert.throws(()=>submit(preserve(h.desk.account(id))),{code:'AUTH_CHANGED'});
  const limited=h.authorize(id),body=preserve(limited);
  for(const field of Object.keys(body)){
    const copy={...body};delete copy[field];
    assert.throws(()=>submit(copy),{code:'INVALID_ARGUMENT'},field);
  }
  for(const patch of [{dailyLimit:1},{totalLimit:999},{allowPaid:false},{allowMarket:1},{scheduled:'true'},
    {provider:{...identity,configured:true}},{provider:{model:identity.model}},{unlimitedGoalId:null}])
    assert.throws(()=>submit({...body,...patch}),{code:'INVALID_ARGUMENT'});
  for(const expectedVersion of [null,'1',1.5,0,Number.MAX_SAFE_INTEGER+1])
    assert.throws(()=>submit({...body,expectedVersion}),{code:'AUTH_CHANGED'});
  h.p.configured=false;assert.throws(()=>submit(body),{code:'AUTH_CHANGED'});
  h.p.configured=true;h.p.model='another-model';
  assert.throws(()=>submit(body),{code:'AUTH_CHANGED'});
  assert.throws(()=>submit({...body,provider:{...identity,model:h.p.model}}),{code:'AUTH_CHANGED'});
  h.p.model=identity.model;assert.deepEqual(h.desk.account(id),limited);
  const unbounded=submit(unlimited(limited));
  assert.throws(()=>submit(preserve(unbounded)),{code:'AUTH_CHANGED'});
  assert.deepEqual(h.desk.account(id),unbounded);
  assert.throws(()=>h.authorize(id),{code:'AUTH_CHANGED'});
  const broken=loadLegacyGrant(h,id,{totalLimit:0});
  assert.throws(()=>submit(preserve(broken)),{code:'AUTH_CHANGED'});
  assert.deepEqual(h.desk.account(id),broken);
});
function guardedOff(a){
  return {scheduled:true,allowMarket:true,allowPaid:false,dailyLimit:0,totalLimit:0,provider:null,
    expectedVersion:a.auth.version,expectedGoalId:['RUNNING','PAUSED'].includes(a.state)?a.goal.id:null};
}
test('guarded off cannot restore scheduling or market permission from an older page',async t=>{
  const h=harness(t),id=h.create();
  h.authorize(id);const running=h.start(id),stale=guardedOff(running),key=h.key();
  const allOff={...stale,scheduled:false,allowMarket:false};
  const saved=h.desk.change(id,'authorize',allOff,key);
  assert.equal(saved.state,'PAUSED');
  assert.deepEqual(saved.auth,{scheduled:false,allowMarket:false,allowPaid:false,dailyLimit:0,totalLimit:0,
    provider:null,version:running.auth.version+1});
  await h.reboot();
  assert.throws(()=>h.authorize(id,stale),{code:'AUTH_CHANGED',httpStatus:409});
  assert.deepEqual(h.desk.change(id,'authorize',allOff,key),saved);
  assert.throws(()=>h.desk.change(id,'authorize',stale,key),{code:'IDEMPOTENCY_CONFLICT'});
  assert.deepEqual(h.desk.account(id),saved);await h.desk.tick();assert.equal(h.reads+h.calls,0);
});
test('guarded off requires a matching snapshot and cannot accept paid or mixed payloads',t=>{
  const h=harness(t),id=h.create(),idle=h.authorize(id),body=guardedOff(idle);
  const submit=v=>h.desk.change(id,'authorize',v,h.key());
  for(const field of Object.keys(body)){
    const copy={...body};delete copy[field];
    assert.throws(()=>submit(copy),{code:'INVALID_ARGUMENT'},field);
  }
  for(const patch of [{quotaMode:'off'},{scheduled:1},{allowMarket:'false'},{provider:identity},{dailyLimit:1},
    {totalLimit:null},{allowPaid:true},{...auth},{allowPaid:false,quotaMode:'unlimited'}])
    assert.throws(()=>submit({...body,...patch}),{code:'INVALID_ARGUMENT'});
  for(const expectedVersion of [null,'1',1.5,0,Number.MAX_SAFE_INTEGER+1])
    assert.throws(()=>submit({...body,expectedVersion}),{code:'AUTH_CHANGED'});
  const running=h.start(id);
  assert.equal(running.auth.version,idle.auth.version);
  assert.throws(()=>submit(body),{code:'AUTH_CHANGED'});
  assert.throws(()=>submit({...body,expectedGoalId:'other'}),{code:'AUTH_CHANGED'});
  assert.deepEqual(h.desk.account(id),running);
});
test('guarded off works for a new account or broken grant without a configured or matching model',t=>{
  const h=harness(t),id=h.create();
  const initial=h.authorize(id,guardedOff(h.desk.account(id)));
  assert.equal(initial.callPolicy.mode,'off');assert.equal(initial.auth.version,1);
  assert.throws(()=>h.authorize(id),{code:'AUTH_CHANGED'});
  h.authorize(id,unlimited(initial));const active=h.start(id);
  h.authorize(id,unlimited(active));alterBinding(h,id,missingGoal);
  const broken=h.desk.account(id);assert.equal(broken.callPolicy.mode,'invalid');
  h.p.model='different-model';h.p.configured=false;
  const saved=h.authorize(id,guardedOff(broken));
  assert.equal(saved.state,'PAUSED');assert.equal(saved.callPolicy.mode,'off');
  assert.deepEqual(saved.goal.frozenAuth,active.goal.frozenAuth);
  assert.deepEqual(saved.auth,{...initial.auth,version:broken.auth.version+1});
});
test('guarded off keeps demo rules independent of model authorization',async t=>{
  const h=harness(t,{dataMode:'demo',calendar:require('../lib/autopilot-calendar').tradingSession}),id=h.create();
  h.authorize(id,guardedOff(h.desk.account(id)));const active=h.start(id);
  const saved=h.authorize(id,guardedOff(active));
  assert.equal(saved.state,'RUNNING');assert.equal(saved.callPolicy.mode,'off');
  await h.desk.tick();assert.equal(h.calls,0);assert.equal(h.desk.account(id).rounds[0].status,'APPLIED');
});
test('a 1/1 legacy grant still blocks the next trading day even if the account limit is raised',async t=>{
  const h=harness(t),id=h.create();
  h.authorize(id,{totalLimit:1});h.start(id);await h.desk.tick();
  assert.deepEqual(h.desk.account(id).used,{today:1,total:1});
  assert.throws(()=>h.authorize(id,{totalLimit:5}),{code:'AUTH_CHANGED'});
  loadLegacyGrant(h,id,{totalLimit:5});
  await h.day('2026-11-23');
  const a=h.desk.account(id);
  assert.equal(a.rounds[0].reason,'CALL_BUDGET_EXHAUSTED');assert.equal(h.calls,1);
  assert.deepEqual(a.callPolicy,{mode:'limited',dailyLimit:1,totalLimit:1});
});
test('explicit uncapped upgrade preserves the original grant and receipt',async t=>{
  const h=harness(t),id=h.create();
  h.authorize(id,{totalLimit:1});h.start(id);await h.desk.tick();
  const a=h.desk.account(id),key=h.key(),body=unlimited(a);
  const saved=h.desk.change(id,'authorize',body,key);
  assert.deepEqual(saved.callPolicy,{mode:'unlimited',dailyLimit:null,totalLimit:null});
  assert.deepEqual(h.desk.list()[0].callPolicy,saved.callPolicy);
  assert.deepEqual(saved.auth,{...auth,quotaMode:'unlimited',dailyLimit:null,totalLimit:null,
    unlimitedGoalId:a.goal.id,version:a.auth.version+1});
  assert.deepEqual(saved.goal,a.goal);assert.deepEqual(saved.rounds,a.rounds);assert.deepEqual(saved.used,a.used);
  assert.equal(h.desk.change(id,'authorize',body,key).auth.version,saved.auth.version);
  assert.throws(()=>h.desk.change(id,'authorize',{...body,scheduled:false},key),{code:'IDEMPOTENCY_CONFLICT'});
  await h.reboot();await h.desk.tick();assert.equal(h.calls,1);
  await h.day('2026-11-23');assert.equal(h.calls,2);
  const next=h.desk.account(id);
  assert.deepEqual(next.used,{today:1,total:2});
  assert.deepEqual(next.goal.frozenAuth,a.goal.frozenAuth);
  assert.deepEqual(next.rounds.at(-1),a.rounds[0]);
});
test('unlimited consent requires all fields, exact nulls, strict booleans and a complete live provider',t=>{
  const h=harness(t),id=h.create(),a=h.desk.account(id),body=unlimited(a);
  const submit=v=>h.desk.change(id,'authorize',v,h.key());
  for(const field of Object.keys(body)){
    const copy={...body};delete copy[field];
    assert.throws(()=>submit(copy),{code:'INVALID_ARGUMENT'},field);
  }
  for(const patch of [{quotaMode:'unknown'},{dailyLimit:0},{totalLimit:3},{allowPaid:false},{allowPaid:1},
    {scheduled:'true'},{allowMarket:1},{unlimitedGoalId:null},{provider:{...identity,extra:true}},{provider:{model:identity.model}}]){
    assert.throws(()=>submit({...body,...patch}),{code:'INVALID_ARGUMENT'},JSON.stringify(patch));
  }
  for(const provider of [{...identity,host:'other.invalid'},{...identity,protocol:'responses'},{...identity,model:'other'}])
    assert.throws(()=>submit({...body,provider}),{code:'AUTH_CHANGED'});
  h.p.configured=false;
  assert.throws(()=>submit(body),{code:'AUTH_CHANGED'});
  assert.deepEqual(h.desk.account(id),a);assert.equal(h.calls,0);
});
test('unlimited consent compares the version, active goal and original model within the command',t=>{
  const h=harness(t),id=h.create(),first=unlimited(h.desk.account(id));
  const submit=(v,key=h.key())=>h.desk.change(id,'authorize',v,key);
  assert.throws(()=>submit({...first,expectedGoalId:'other'}),{code:'AUTH_CHANGED'});
  h.authorize(id);const running=h.start(id),body=unlimited(running),key=h.key();
  for(const expectedVersion of [0,null,'1',1.1,Number.MAX_SAFE_INTEGER+1])
    assert.throws(()=>submit({...body,expectedVersion},key),{code:'AUTH_CHANGED'});
  for(const expectedGoalId of [null,'other',42])
    assert.throws(()=>submit({...body,expectedGoalId},key),{code:'AUTH_CHANGED'});
  h.p.model='another-approved-provider';
  assert.throws(()=>submit({...body,provider:{...identity,model:h.p.model}},key),{code:'AUTH_CHANGED'});
  assert.deepEqual(h.desk.account(id),running);
  h.p.model=identity.model;
  const paused=h.desk.change(id,'pause',{},h.key());
  assert.throws(()=>submit(body,key),{code:'AUTH_CHANGED'});
  const saved=submit(unlimited(paused),key);
  assert.equal(saved.state,'PAUSED');assert.equal(saved.auth.unlimitedGoalId,paused.goal.id);
  assert.equal(saved.callPolicy.mode,'unlimited');
  h.desk.change(id,'end',{},h.key());
  const next=h.start(id);
  assert.notEqual(next.goal.id,running.goal.id);
  assert.equal(next.callPolicy.mode,'unlimited');
  assert.deepEqual(next.goal.frozenAuth,next.auth);
  assert.throws(()=>submit({...unlimited(next),expectedGoalId:running.goal.id}),{code:'AUTH_CHANGED'});
});
test('a new account is off until explicit consent and paid revocation removes the binding',async t=>{
  const h=harness(t),id=h.create(),a=h.desk.account(id);
  assert.deepEqual(a.callPolicy,{mode:'off',dailyLimit:0,totalLimit:0});
  assert.throws(()=>h.start(id),{code:'AUTH_CHANGED'});
  const saved=h.authorize(id,unlimited(a));
  assert.equal(saved.auth.unlimitedGoalId,null);assert.equal(saved.callPolicy.mode,'unlimited');
  const started=h.start(id);
  assert.equal(started.callPolicy.mode,'unlimited');assert.deepEqual(started.goal.frozenAuth,saved.auth);
  await h.desk.tick();assert.equal(h.calls,1);
  const revoked=h.authorize(id,{allowPaid:false,dailyLimit:0,totalLimit:0,provider:null});
  assert.equal(revoked.state,'PAUSED');assert.equal(revoked.callPolicy.mode,'off');
  assert.ok(!Object.hasOwn(revoked.auth,'unlimitedGoalId'));
  assert.throws(()=>h.desk.change(id,'resume',{},h.key()),{code:'AUTH_CHANGED'});
  await h.day('2026-11-23');assert.equal(h.calls,1);
  assert.throws(()=>h.authorize(id,{totalLimit:1}),{code:'AUTH_CHANGED'});
  const renewed=h.authorize(id,unlimited(revoked));
  assert.equal(renewed.callPolicy.mode,'unlimited');
  assert.throws(()=>h.authorize(id,{totalLimit:1}),{code:'AUTH_CHANGED'});
  const limited=loadLegacyGrant(h,id,{totalLimit:1});
  assert.deepEqual(limited.callPolicy,{mode:'limited',dailyLimit:1,totalLimit:1});
  h.desk.change(id,'resume',{},h.key());await h.day('2026-11-24');
  assert.equal(h.desk.account(id).rounds[0].reason,'CALL_BUDGET_EXHAUSTED');assert.equal(h.calls,1);
});
test('an exit in progress cannot be bound or dispatch even if future goals are uncapped',async t=>{
  const h=harness(t,{model:i=>say(i,{'00001':25})}),id=h.create();
  h.authorize(id,{totalLimit:1});h.start(id);await h.desk.tick();await h.day('2026-11-24');
  const exiting=h.desk.change(id,'end',{},h.key());
  assert.equal(exiting.state,'EXIT_PENDING');
  assert.throws(()=>h.authorize(id,{...unlimited(exiting),expectedGoalId:exiting.goal.id}),{code:'AUTH_CHANGED'});
  const saved=h.authorize(id,unlimited(exiting));
  assert.equal(saved.auth.unlimitedGoalId,null);assert.deepEqual(saved.goal,exiting.goal);
  await h.day('2026-11-25');assert.equal(h.calls,1);
});
test('autonomous daily progress: target on confirmed close, wait past decision, partial future exits; next goal inherits actual cash and spent calls',async t=>{
  const A='00001';const h=harness(t,{model:(i,h)=>say(i,h.calls===1?{[A]:25}:{}),bar:(s,d,raw)=>{
    if(s!==A)return;
    if(d==='2026-11-24')return {open:raw,close:raw*1.8};
    if(d==='2026-11-26')return {open:raw*1.3,close:raw*1.3,volume:30};
    if(d>='2026-11-27')return {open:raw*1.4,close:raw*1.4};
  }}),id=h.create();h.authorize(id,{totalLimit:3});h.start(id,8);await h.desk.tick();
  const baseline=h.desk.account(id).goal.baselineSymbols;
  await h.day('2026-11-23');assert.equal(h.desk.account(id).goal.book.fills.length,0);
  await h.day('2026-11-24');let a=h.desk.account(id);
  assert.equal(a.goal.book.fills[0].date,'2026-11-23');assert.ok(a.goal.book.positions[A].qty>30);
  await h.day('2026-11-25');a=h.desk.account(id);assert.equal(a.state,'EXIT_PENDING');assert.deepEqual(a.goal.book.trigger.reasons,['TARGET']);assert.equal(h.calls,3);
  assert.deepEqual(a.goal.baselineSymbols,baseline);const triggerPct=a.goal.book.trigger.netReturnPct;
  await h.day('2026-11-26','12:00');await h.day('2026-11-26');assert.equal(h.desk.account(id).state,'EXIT_PENDING');
  await h.day('2026-11-27','12:00');
  await h.day('2026-11-27');a=h.desk.account(id);assert.equal(a.state,'EXIT_PENDING');
  assert.equal(a.goal.book.fills.at(-1).qty,30);assert.equal(a.goal.book.fills.at(-1).reason,'PARTIAL_AVAILABLE_VOLUME');
  const before=a.goal.book.fills.length;await h.reboot();await h.desk.tick();assert.equal(h.desk.account(id).goal.book.fills.length,before);
  await h.day('2026-11-30');a=h.desk.account(id);assert.equal(a.state,'SETTLED');assert.ok(a.cash>policy.capital);assert.notEqual(a.goal.book.settlement.netReturnPct,triggerPct);
  const next=h.start(id);assert.equal(next.goal.config.capital,a.cash);assert.equal(next.used.total,3);
  await h.desk.tick();assert.equal(h.calls,3);assert.equal(h.desk.account(id).rounds[0].reason,'CALL_BUDGET_EXHAUSTED');
});
test('rotating scan retains retired holdings but forbids increasing them; comparison portfolio remains frozen',async t=>{
  let retired=false;const A='00001',C='09988';
  const h=harness(t,{catalogFor:(m,dm)=>{const c=getCatalog(m,dm);if(retired&&c.supported){c.symbols=c.symbols.map(s=>s===A?C:s);c.members=c.symbols.map(symbol=>({symbol,name:symbol}));c.version+='-changed';}return c;},
    bar:(s,d,raw)=>s===C&&d>='2026-11-24'?{close:2*raw}:undefined,
    model:(i,h)=>h.calls===1?say(i,{[A]:25}):h.calls===4?say(i,{[A]:35}):h.calls===5?say(i,{[A]:0,[C]:15}):say(i)});
  const id=h.create();h.authorize(id);h.start(id);await h.desk.tick();
  const baseline=h.desk.account(id).goal.baselineSymbols;
  await h.day('2026-11-23');await h.day('2026-11-24');assert.ok(h.desk.account(id).goal.book.positions[A]);
  retired=true;await h.day('2026-11-25');let a=h.desk.account(id),r=a.rounds[0];
  assert.ok(r.selected.includes(A)&&r.selected.includes(C));assert.ok(!r.eligible.includes(A));assert.equal(r.reason,'INELIGIBLE_NEW_EXPOSURE');
  await h.day('2026-11-26');r=h.desk.account(id).rounds[0];assert.equal(r.status,'APPLIED');
  await h.day('2026-11-27');await h.day('2026-11-30');a=h.desk.account(id);assert.ok(!a.goal.book.positions[A]);assert.ok(a.goal.book.positions[C]);
  assert.deepEqual(a.goal.baselineSymbols,baseline);assert.deepEqual(a.rounds.at(-1).report.catalogSymbols,getCatalog('hk','live').symbols);
});
test('a storage abort after dispatch rolls back the proposed order but never refunds or resends the slot',async t=>{
  const h=harness(t,{model:i=>say(i,{'00001':25})}),id=h.create();
  h.authorize(id,{totalLimit:1});h.start(id);
  h.db.exec(`CREATE TEMP TRIGGER fail_after_book BEFORE UPDATE ON ap_accounts
    WHEN EXISTS(SELECT 1 FROM ap_rounds WHERE account=NEW.id AND status='SENT')
    BEGIN SELECT RAISE(ABORT,'fixture'); END`);
  await h.desk.tick();
  const failed=h.desk.account(id);
  await h.reboot();await h.desk.tick();
  const restarted=h.desk.account(id);
  await h.day('2026-11-24');
  const advanced=h.desk.account(id);
  for(const a of [failed,restarted,advanced]){
    assert.deepEqual(a.goal.book.orders,[]);
    assert.deepEqual(a.goal.book.fills,[]);
    assert.deepEqual(a.goal.book.positions,{});
    assert.equal(a.cash,policy.capital);assert.equal(a.goal.book.cash,a.cash);
    assert.equal(a.goal.book.reservedCash,0);assert.equal(a.used.total,1);
    const round=a.rounds.find(r=>r.day==='2026-11-20');
    assert.equal(round.status,'UNKNOWN');assert.equal(round.reason,'SQLITE_CONSTRAINT_TRIGGER');
    assert.equal(round.proposal,null);assert.equal(round.receipt,null);
  }
  assert.equal(advanced.rounds[0].reason,'CALL_BUDGET_EXHAUSTED');
  assert.equal(h.calls,1);
});
for(const clock of ['12:00','19:00']) test(`catalog removal before the ${clock} pass cancels only pending strategy buys and releases cash`,async t=>{
  let retired=false;
  const A='00001',h=harness(t,{
    catalogFor:(m,dm)=>{
      const c=getCatalog(m,dm);
      if(retired&&c.supported){
        c.version+='-retired';c.symbols=c.symbols.filter(s=>s!==A);c.members=c.members.filter(s=>s.symbol!==A);
      }
      return c;
    },
    readCached:(m,s,api)=>api.detail(m,s),model:(i,api)=>say(i,api.calls===1?{[A]:25}:{})
  }),id=h.create();
  h.authorize(id);h.start(id);await h.desk.tick();await h.day('2026-11-23');
  const initial=h.desk.account(id).goal;
  assert.equal(initial.book.orders[0].status,'PENDING');assert.ok(initial.book.reservedCash>0);
  retired=true;await h.reboot();await h.day('2026-11-24',clock);
  const b=h.desk.account(id).goal.book;
  assert.equal(b.orders[0].status,'CANCELLED');assert.equal(b.orders[0].reason,'REMOVED_FROM_CATALOG');
  assert.equal(b.reservedCash,0);assert.equal(b.availableCash,policy.capital);
  assert.deepEqual(b.fills,[]);assert.ok(b.benchmark.positions[A]?.qty>0);
  await h.day('2026-11-24','19:00');
  const final=h.desk.account(id).goal;
  // A cancelled order alone must not consume a mandatory shortlist place.
  assert.ok(!h.desk.account(id).rounds[0].selected.includes(A));
  assert.deepEqual(final.baselineSymbols,initial.baselineSymbols);
  assert.deepEqual(final.book.fills,[]);assert.deepEqual(final.book.benchmark.fills,b.benchmark.fills);
  assert.equal(h.calls,3);
});
test('invalid catalog cannot authorize a cached buy even when it still contains the symbol',async t=>{
  let invalid=false;
  const h=harness(t,{
    catalogFor:(m,dm)=>{const c=getCatalog(m,dm);if(invalid)c.dataMode='demo';return c;},
    readCached:(m,s,api)=>api.detail(m,s),model:i=>say(i,{'00001':25})
  }),id=h.create();
  h.authorize(id);h.start(id);await h.desk.tick();
  invalid=true;await h.day('2026-11-24','12:00');
  const b=h.desk.account(id).goal.book;
  assert.equal(b.orders[0].reason,'CATALOG_UNAVAILABLE');assert.equal(b.reservedCash,0);
  assert.deepEqual(b.fills,[]);assert.ok(b.benchmark.positions['00001']?.qty>0);
  assert.equal(h.calls,1);
});
for(const weight of [25,1e-8]) test(`catalog changes during dispatch cannot authorize a newly retired buy at ${weight}%`,async t=>{
  let retired=false;
  const h=harness(t,{
    catalogFor:(m,dm)=>{const c=getCatalog(m,dm);if(retired)c.symbols=c.symbols.filter(s=>s!=='00001');return c;},
    model:i=>{retired=true;return say(i,{'00001':weight});}
  }),id=h.create();
  h.authorize(id);h.start(id);await h.desk.tick();
  const a=h.desk.account(id);
  assert.equal(a.rounds[0].status,'REJECTED');assert.equal(a.rounds[0].reason,'INELIGIBLE_NEW_EXPOSURE');
  assert.deepEqual(a.goal.book.orders,[]);assert.equal(a.used.total,1);
});
test('provider timeout/uncertain restart consumes the slot, caps and provider identity survive restart',async t=>{
  const h=harness(t,{model:()=>{throw Object.assign(Error('fixture timeout'),{code:'AI_TIMEOUT'});}}),id=h.create();h.authorize(id,{totalLimit:1});h.start(id);
  await h.desk.tick();assert.equal(h.desk.account(id).rounds[0].status,'UNKNOWN');assert.equal(h.calls,1);
  // Simulate loss of the process after reservation but before receipt persistence.
  h.db.prepare("UPDATE ap_rounds SET status='SENT',reason=NULL").run();
  await h.reboot();await h.desk.tick();let r=h.desk.account(id).rounds[0];
  assert.equal(r.status,'UNKNOWN');assert.equal(r.reason,'INTERRUPTED_NO_RESEND');assert.equal(h.calls,1);
  await h.day('2026-11-23');assert.equal(h.desk.account(id).rounds[0].reason,'CALL_BUDGET_EXHAUSTED');assert.equal(h.calls,1);
  h.p.model='different-identity';await h.day('2026-11-24');r=h.desk.account(id).rounds[0];assert.equal(r.reason,'PROVIDER_AUTH_CHANGED');assert.equal(h.calls,1);
});
for(const uncapped of [false,true])test(`in-flight revoke before response cannot apply even after reauthorizing; separate market withdrawal stops subsequent reads (initially uncapped=${uncapped})`,async t=>{
  let release,began;const sent=new Promise(resolve=>{began=resolve;});
  const h=harness(t,{model:async i=>{began();await new Promise(resolve=>{release=resolve;});return say(i,{[i.config.symbols[0]]:20});}});
  const id=h.create();h.authorize(id,uncapped?unlimited(h.desk.account(id)):{});h.start(id);const pending=h.desk.tick();await sent;
  try{
    h.authorize(id,{allowPaid:false,dailyLimit:0,totalLimit:0,provider:null});assert.equal(h.desk.account(id).state,'PAUSED');
    assert.throws(()=>h.authorize(id),{code:'AUTH_CHANGED'});
    h.authorize(id,unlimited(h.desk.account(id)));h.desk.change(id,'resume',{},h.key());
  }finally{release();await pending;}
  const a=h.desk.account(id);assert.equal(a.rounds[0].reason,'STALE_AUTHORIZATION_OR_DATE');assert.equal(a.goal.book.orders.length,0);assert.equal(a.used.total,1);
  assert.throws(()=>h.authorize(id,{allowMarket:false}),{code:'AUTH_CHANGED'});
  h.authorize(id,{...unlimited(a),allowMarket:false});const n=h.reads;await h.day('2026-11-23');assert.equal(h.reads,n);assert.equal(h.calls,1);
});
test('unlimited timeout spends a durable slot; a new day still needs the original provider',async t=>{
  const h=harness(t,{model:()=>{throw Object.assign(Error('fixture timeout'),{code:'AI_TIMEOUT'});}}),id=h.create();
  h.authorize(id,unlimited(h.desk.account(id)));h.start(id);await h.desk.tick();
  const timeout=h.desk.account(id).rounds[0];
  assert.equal(timeout.status,'UNKNOWN');assert.equal(timeout.reason,'AI_TIMEOUT');
  await h.reboot();await h.desk.tick();assert.equal(h.calls,1);
  h.p.model='different-identity';await h.day('2026-11-23');
  assert.equal(h.desk.account(id).rounds[0].reason,'PROVIDER_AUTH_CHANGED');assert.equal(h.calls,1);
  h.p.model=identity.model;await h.day('2026-11-24');assert.equal(h.calls,2);
  const a=h.desk.account(id);
  assert.deepEqual(a.used,{total:2,today:1});assert.deepEqual(a.rounds.at(-1),timeout);
});
test('an invalid binding cannot masquerade as inherited unlimited consent',t=>{
  const h=harness(t),id=h.create();
  const {auth:grant}=h.authorize(id,unlimited(h.desk.account(id)));
  const broken={...grant,unlimitedGoalId:'goal_'+'-'.repeat(36)};
  h.db.prepare('UPDATE ap_accounts SET auth=? WHERE id=?').run(JSON.stringify(broken),id);
  assert.equal(h.desk.account(id).callPolicy.mode,'invalid');
});
const missingGoal='goal_00000000-0000-4000-8000-000000000000';
function alterBinding(h,id,binding){
  h.db.prepare("UPDATE ap_accounts SET auth=json_set(auth,'$.unlimitedGoalId',?) WHERE id=?").run(binding,id);
}
for(const scenario of ['missing','foreign'])test(`a ${scenario} binding cannot authorize a first paid goal`,async t=>{
  const h=harness(t),id=h.create(),other=h.create();
  h.authorize(other);const prior=h.start(other);
  h.desk.change(other,'end',{},h.key());
  h.authorize(id,unlimited(h.desk.account(id)));
  alterBinding(h,id,scenario==='foreign'?prior.goal.id:missingGoal);
  const before=h.desk.account(id);
  assert.equal(before.callPolicy.mode,'invalid');
  assert.deepEqual(h.desk.list().find(a=>a.id===id).callPolicy,before.callPolicy);
  assert.throws(()=>h.start(id),{code:'AUTH_CHANGED'});
  await h.desk.tick();assert.equal(h.calls,0);assert.deepEqual(h.desk.account(id),before);
});
test('ending a limited goal does not launder its incorrect unlimited binding into a new snapshot',t=>{
  const h=harness(t),id=h.create();
  h.authorize(id);const earlier=h.start(id);
  h.desk.change(id,'end',{},h.key());
  const limited=h.start(id);
  h.authorize(id,unlimited(limited));
  for(const binding of [missingGoal,earlier.goal.id]){
    alterBinding(h,id,binding);
    assert.equal(h.desk.account(id).callPolicy.mode,'invalid');
  }
  const ended=h.desk.change(id,'end',{},h.key());
  assert.equal(ended.state,'SETTLED');assert.equal(ended.callPolicy.mode,'invalid');
  assert.throws(()=>h.start(id),{code:'AUTH_CHANGED'});
});
for(const scenario of ['missing','foreign','different provider','different version'])test(`a successor rechecks its ${scenario} source before dispatch or resume`,async t=>{
  const h=harness(t),id=h.create(),other=h.create();
  h.authorize(id);const first=h.start(id);
  h.authorize(id,unlimited(first));h.desk.change(id,'end',{},h.key());
  const next=h.start(id);
  assert.equal(next.callPolicy.mode,'unlimited');assert.equal(next.goal.frozenAuth.unlimitedGoalId,first.goal.id);
  await h.desk.tick();assert.equal(h.calls,1);
  if(scenario==='missing')h.db.prepare("UPDATE ap_goals SET id=? WHERE id=?").run(missingGoal,first.goal.id);
  if(scenario==='foreign')h.db.prepare('UPDATE ap_goals SET account=? WHERE id=?').run(other,first.goal.id);
  if(scenario==='different provider')h.db.prepare("UPDATE ap_goals SET body=json_set(body,'$.authorization.provider.model','unrelated') WHERE id=?").run(first.goal.id);
  if(scenario==='different version')h.db.prepare("UPDATE ap_goals SET body=json_set(body,'$.authorization.version',?) WHERE id=?").run(next.goal.frozenAuth.version,first.goal.id);
  await h.reboot();await h.day('2026-11-23');
  const a=h.desk.account(id);
  assert.equal(h.calls,1);assert.equal(a.callPolicy.mode,'invalid');
  assert.equal(a.rounds[0].reason,'NO_MODEL_AUTHORIZATION');assert.deepEqual(a.used,{today:0,total:1});
  const paused=h.desk.change(id,'pause',{},h.key());
  assert.throws(()=>h.desk.change(id,'resume',{},h.key()),{code:'AUTH_CHANGED'});
  assert.throws(()=>h.authorize(id,unlimited(paused)),{code:'AUTH_CHANGED'});
  assert.deepEqual(h.desk.account(id),paused);
});
test('ending an incompatible goal preserves a valid limited grant explicitly made for a different model',t=>{
  const h=harness(t),id=h.create();
  h.authorize(id);h.start(id);
  h.p.model='different-approved-model';
  const provider={...identity,model:h.p.model};
  assert.throws(()=>h.authorize(id,{provider}),{code:'AUTH_CHANGED'});
  h.desk.change(id,'pause',{},h.key());
  const paused=loadLegacyGrant(h,id,{provider});
  assert.equal(paused.state,'PAUSED');assert.equal(paused.callPolicy.mode,'invalid');
  assert.throws(()=>h.desk.change(id,'resume',{},h.key()),{code:'AUTH_CHANGED'});
  const ended=h.desk.change(id,'end',{},h.key());
  assert.equal(ended.callPolicy.mode,'limited');
  assert.deepEqual(h.start(id).goal.frozenAuth.provider,provider);
});
for(const op of ['pause','end'])test(`the ${op} version bump cannot revive a broken same-version exception`,async t=>{
  const h=harness(t),id=h.create();
  h.authorize(id);const first=h.start(id);
  h.authorize(id,unlimited(first));
  h.db.prepare("UPDATE ap_accounts SET auth=json_set(auth,'$.version',?) WHERE id=?").run(first.auth.version,id);
  const broken=h.desk.account(id);
  assert.equal(broken.callPolicy.mode,'invalid');
  const saved=h.desk.change(id,op,{},h.key());
  assert.equal(saved.state,op==='pause'?'PAUSED':'SETTLED');
  assert.equal(saved.auth.version,broken.auth.version+1);assert.equal(saved.callPolicy.mode,'invalid');
  assert.deepEqual(saved.goal.frozenAuth,first.goal.frozenAuth);
  await h.reboot();
  const restart=()=>op==='pause'?h.desk.change(id,'resume',{},h.key()):h.start(id);
  assert.throws(restart,{code:'AUTH_CHANGED'});
  await h.desk.tick();assert.equal(h.calls,0);
  const refreshed=h.authorize(id,unlimited(saved));
  assert.equal(refreshed.callPolicy.mode,'unlimited');
  assert.equal(restart().state,'RUNNING');
  await h.day('2026-11-23');assert.equal(h.calls,1);
});
for(const broken of [true,false])test(`automatic expiry does not renew or discard consent (broken=${broken})`,async t=>{
  const h=harness(t),id=h.create({maxDays:1});
  h.authorize(id,{totalLimit:1});const first=h.start(id);
  const upgraded=h.authorize(id,unlimited(first));
  if(broken)alterBinding(h,id,null);
  const expected=broken?'invalid':'unlimited';
  assert.equal(h.desk.account(id).callPolicy.mode,expected);
  await h.day('2026-11-23','12:00');
  const expired=h.desk.account(id);
  assert.equal(expired.state,'SETTLED');assert.deepEqual(expired.goal.book.trigger.reasons,['EXPIRY']);
  assert.deepEqual(expired.goal.frozenAuth,first.goal.frozenAuth);
  assert.equal(expired.callPolicy.mode,expected);assert.equal(h.calls,0);
  await h.reboot();
  const recovered=h.desk.account(id);
  assert.equal(recovered.callPolicy.mode,expected);
  if(broken){
    assert.throws(()=>h.start(id),{code:'AUTH_CHANGED'});
    h.authorize(id,unlimited(recovered));
  }else assert.deepEqual(recovered.auth,upgraded.auth);
  const next=h.start(id);
  assert.equal(next.callPolicy.mode,'unlimited');assert.notEqual(next.goal.id,first.goal.id);
  await h.day('2026-11-23');assert.equal(h.calls,1);
});
for(const reason of ['TARGET','LOSS'])test(`automatic ${reason} still exits without reviving a lost goal binding`,async t=>{
  const symbol='00001',h=harness(t,{readCached:(m,s,api)=>api.detail(m,s),model:i=>say(i,{[symbol]:40}),
    bar:(s,d,raw)=>s===symbol&&d>='2026-11-24'?{close:raw*(reason==='TARGET'?1.8:.4)}:undefined});
  const id=h.create({lossPct:10});
  h.authorize(id,{totalLimit:1});h.start(id,8);await h.desk.tick();
  await h.day('2026-11-23');await h.day('2026-11-24');
  assert.ok(h.desk.account(id).goal.book.positions[symbol]);
  if(reason==='LOSS')h.desk.change(id,'pause',{},h.key());
  h.authorize(id,unlimited(h.desk.account(id)));alterBinding(h,id,null);
  assert.equal(h.desk.account(id).callPolicy.mode,'invalid');
  await h.day('2026-11-25',reason==='TARGET'?'19:00':'12:00');
  const locked=h.desk.account(id);
  assert.equal(locked.state,'EXIT_PENDING');assert.deepEqual(locked.goal.book.trigger.reasons,[reason]);
  assert.equal(locked.callPolicy.mode,'invalid');
  await h.reboot();await h.day('2026-11-27','12:00');
  assert.equal(h.desk.account(id).state,'SETTLED');assert.equal(h.calls,1);
  assert.throws(()=>h.start(id),{code:'AUTH_CHANGED'});
});
for(const badLink of ['foreign','body ID','missing','empty','cleared'])test(`bad latest link (${badLink}) cannot stop another account's schedule or expiry`,async t=>{
  const h=harness(t),healthy=h.create({maxDays:1}),broken=h.create();
  h.authorize(healthy,unlimited(h.desk.account(healthy)));const other=h.start(healthy);
  h.authorize(broken,unlimited(h.desk.account(broken)));const initial=h.start(broken);
  if(badLink==='body ID')h.db.prepare("UPDATE ap_goals SET body=json_set(body,'$.id',?) WHERE id=?").run(other.goal.id,initial.goal.id);
  else h.db.prepare('UPDATE ap_accounts SET latest=? WHERE id=?').run({foreign:other.goal.id,empty:'',missing:missingGoal,cleared:null}[badLink],broken);
  const before=h.db.prepare('SELECT * FROM ap_accounts WHERE id=?').get(broken);
  assert.throws(()=>h.desk.account(broken),{code:'AUTH_CHANGED'});
  assert.throws(()=>h.start(broken),{code:'AUTH_CHANGED'});
  assert.throws(()=>h.authorize(broken),{code:'AUTH_CHANGED'});
  await h.desk.tick();
  assert.equal(h.calls,1);assert.equal(h.desk.account(healthy).used.total,1);
  const [ok,bad]=h.desk.list();
  assert.equal(ok.id,healthy);assert.equal(ok.state,'RUNNING');
  assert.equal(bad.id,broken);assert.equal(bad.state,'INVALID');assert.equal(bad.callPolicy.mode,'invalid');
  assert.ok(!JSON.stringify(bad).includes(other.goal.id));
  await h.day('2026-11-23','12:00');
  assert.equal(h.desk.account(healthy).state,'SETTLED');
  assert.deepEqual(h.db.prepare('SELECT * FROM ap_accounts WHERE id=?').get(broken),before);
  assert.equal(h.db.prepare('SELECT COUNT(*) FROM ap_rounds WHERE account=?').pluck().get(broken),0);
});
test('an unrelated bad latest link cannot strand an exit already pending at restart',async t=>{
  const h=harness(t,{readCached:(m,s,api)=>api.detail(m,s),model:i=>say(i,{'00001':35})});
  const id=h.create();h.authorize(id,{totalLimit:1});h.start(id);
  await h.desk.tick();await h.day('2026-11-23');await h.day('2026-11-24');
  const exiting=h.desk.change(id,'end',{},h.key());
  assert.equal(exiting.state,'EXIT_PENDING');
  const broken=h.create();
  h.db.prepare('UPDATE ap_accounts SET latest=? WHERE id=?').run(exiting.goal.id,broken);
  await h.reboot();await h.day('2026-11-27','12:00');
  const settled=h.desk.account(id);
  assert.equal(settled.state,'SETTLED');assert.ok(settled.goal.book.fills.some(f=>f.side==='SELL'));
  assert.equal(h.calls,1);
});
test('model cooldown blocks the next unlimited account without spending a paid slot',async t=>{
  const h=harness(t,{model:(_input,api)=>{throw Object.assign(Error('fixture rate limit'),{code:'AI_RATE_LIMITED',retryAt:api.at+60000});}});
  const first=h.create(),second=h.create();
  for(const id of [first,second]){h.authorize(id,unlimited(h.desk.account(id)));h.start(id);}
  await h.desk.tick();
  const a=h.desk.account(first),b=h.desk.account(second);
  assert.equal(h.calls,1);assert.equal(a.rounds[0].reason,'AI_RATE_LIMITED');assert.equal(a.used.total,1);
  assert.equal(b.rounds[0].reason,'PROVIDER_RATE_LIMITED');assert.deepEqual(b.used,{today:0,total:0});
});
test('malformed or unbound paid grants never authorize a new dispatch',async t=>{
  const h=harness(t),id=h.create();
  h.authorize(id);const started=h.start(id),body=unlimited(started);
  const grant=h.authorize(id,body).auth;
  const setAuth=h.db.prepare('UPDATE ap_accounts SET auth=? WHERE id=?');
  for(const patch of [{unlimitedGoalId:null},{unlimitedGoalId:missingGoal},{unlimitedGoalId:undefined},
    {quotaMode:undefined},{quotaMode:'unknown'},{dailyLimit:undefined},{totalLimit:undefined},{dailyLimit:0},
    {totalLimit:1},{allowPaid:1},{version:undefined},{expectedVersion:1}]){
    setAuth.run(JSON.stringify({...grant,...patch}),id);
    assert.equal(h.desk.account(id).callPolicy.mode,'invalid',JSON.stringify(patch));
  }
  await h.desk.tick();
  assert.equal(h.desk.account(id).rounds[0].reason,'NO_MODEL_AUTHORIZATION');assert.equal(h.calls,0);
  setAuth.run(JSON.stringify(grant),id);
  const g=JSON.parse(h.db.prepare('SELECT body FROM ap_goals WHERE id=?').get(started.goal.id).body);
  for(const authorization of [null,{...g.authorization,totalLimit:0},{...g.authorization,allowPaid:false},{...g.authorization,version:grant.version+1},
    {...g.authorization,dailyLimit:null,totalLimit:null},{...g.authorization,provider:{model:identity.model}}]){
    h.db.prepare('UPDATE ap_goals SET body=? WHERE id=?').run(JSON.stringify({...g,authorization}),g.id);
    const a=h.desk.account(id);
    assert.equal(a.callPolicy.mode,'invalid');
    assert.throws(()=>h.authorize(id,unlimited(a)),{code:'AUTH_CHANGED'});
  }
  await h.day('2026-11-23');assert.equal(h.calls,0);assert.equal(h.desk.account(id).used.total,0);
});
test('revocation during first market read checks callback per request and blocks fresh requests and new exposure',async t=>{
  let release,began;const first=new Promise(resolve=>{began=resolve;});
  const h=harness(t,{read:async(m,s,api)=>{began();await new Promise(resolve=>{release=resolve;});return api.detail(m,s);}});
  const id=h.create();h.authorize(id);h.start(id);const pending=h.desk.tick();await first;
  h.authorize(id,{allowMarket:false});release();await pending;const a=h.desk.account(id);
  assert.equal(h.reads,1);assert.equal(h.calls,0);assert.equal(a.state,'PAUSED');assert.ok(a.rounds[0].report.uncheckedCount>=11);assert.equal(a.goal.book.orders.length,0);
});
test('paused and network-revoked account still exits on local cached loss mark and liquidates from trusted subsequent opens',async t=>{
  const A='00001',h=harness(t,{readCached:(m,s,api)=>api.detail(m,s),model:(i,h)=>say(i,h.calls===1?{[A]:40}:{}),
    bar:(s,d,raw)=>s===A&&d>='2026-11-24'?{close:raw*.4}:undefined});
  const id=h.create({lossPct:10});h.authorize(id);h.start(id);await h.desk.tick();await h.day('2026-11-23');await h.day('2026-11-24');
  assert.ok(h.desk.account(id).goal.book.positions[A]);
  h.authorize(id,{allowMarket:false,allowPaid:false,totalLimit:0,dailyLimit:0,provider:null});const n=h.reads;
  await h.day('2026-11-25','12:00');let a=h.desk.account(id);assert.equal(a.state,'EXIT_PENDING');assert.deepEqual(a.goal.book.trigger.reasons,['LOSS']);
  await h.day('2026-11-27','12:00');a=h.desk.account(id);assert.equal(a.state,'SETTLED');assert.equal(h.reads,n);assert.equal(h.calls,3);
});
test('expired/offline startup records missed days, cannot catch up or send; missing quotes do not fabricate liquidation',async t=>{
  let noPrice=false;const A='00001',h=harness(t,{model:(i,h)=>say(i,h.calls===1?{[A]:20}:{}),
    read:(m,s,api)=>{if(noPrice)throw Object.assign(Error('no data'),{code:'PROVIDER_UNAVAILABLE'});return api.detail(m,s);}});
  const id=h.create({maxDays:6});h.authorize(id);h.start(id);await h.desk.tick();await h.day('2026-11-23');await h.day('2026-11-24');
  h.desk.change(id,'pause',{},h.key());const count=h.calls;noPrice=true;
  await h.reboot();await h.day('2026-11-28','00:15');let a=h.desk.account(id);
  assert.equal(a.state,'EXIT_PENDING');assert.ok(a.goal.book.trigger.reasons.includes('EXPIRY'));assert.ok(a.rounds.some(r=>r.day==='2026-11-25'&&r.status==='MISSED'));assert.equal(a.goal.book.settlement,null);
  assert.equal(a.goal.book.trigger.at,h.at);assert.equal(a.goal.book.trigger.netReturnPct,null);assert.equal(h.calls,count);
  await h.day('2026-11-30');a=h.desk.account(id);assert.equal(a.state,'EXIT_PENDING');assert.equal(a.goal.book.settlement,null);
  noPrice=false;await h.day('2026-12-01');assert.equal(h.desk.account(id).state,'SETTLED');assert.equal(h.calls,count);
});
test('midday recovery, after-midnight miss, unavailable calendar and revised history never backfill a decision',async t=>{
  let badCalendar=false,revise=false;const h=harness(t,{calendar:(m,d)=>badCalendar&&d==='2026-11-25'?null:weekday(m,d),
    bar:(_,d,raw)=>revise&&d==='2026-11-17'?{close:raw*1.05}:undefined});
  const id=h.create();h.authorize(id);h.start(id);await h.desk.tick();await h.reboot();
  await h.day('2026-11-23','12:00');assert.equal(h.calls,1);await h.reboot();
  await h.day('2026-11-24','00:15');assert.equal(h.calls,1);assert.equal(h.desk.account(id).rounds.find(r=>r.day==='2026-11-23').status,'MISSED');
  revise=true;await h.day('2026-11-24');let r=h.desk.account(id).rounds[0];assert.equal(h.calls,1);assert.equal(r.report.rejectedCount,12);assert.equal(r.report.rejected[0].reason,'MARKET_HISTORY_REVISED');
  badCalendar=true;await h.day('2026-11-25');r=h.desk.account(id).rounds[0];assert.equal(r.reason,'CALENDAR_UNAVAILABLE');assert.equal(h.calls,1);
});
test('demo uses only labeled local sample rule, no model identity, no paid slot and no account-name/server supplied securities',async t=>{
  const h=harness(t,{dataMode:'demo',calendar:require('../lib/autopilot-calendar').tradingSession}),id=h.create();assert.equal(h.desk.status().provider.configured,false);
  assert.throws(()=>h.authorize(id),{code:'AUTH_CHANGED'});
  h.authorize(id,{allowPaid:false,totalLimit:0,dailyLimit:0,provider:null});h.start(id);await h.desk.tick();
  const a=h.desk.account(id);assert.equal(h.calls,0);assert.equal(a.used.total,0);assert.equal(a.rounds[0].proposal.generationStatus,'demo-local-rule');assert.equal(a.rounds[0].status,'APPLIED');
});
test('small observed volume caps ordinary and baseline fills separately, even with ample cash',async t=>{
  const A='00001',h=harness(t,{model:(i,h)=>say(i,h.calls===1?{[A]:30}:{}),bar:(s,d)=>s===A&&d==='2026-11-23'?{volume:1}:undefined}),id=h.create();
  h.authorize(id);h.start(id);await h.desk.tick();await h.day('2026-11-23');await h.day('2026-11-24');
  const b=h.desk.account(id).goal.book;
  for(const a of [b,b.benchmark]){
    const f=a.fills.find(f=>f.symbol===A);assert.equal(f.qty,1);assert.equal(f.reason,'PARTIAL_AVAILABLE_VOLUME');assert.ok(a.cash>=0);
    assert.ok(!a.orders.some(o=>o.symbol===A&&o.status==='PENDING'));
  }
});
test('pause before first executable open cancels strategy buys but leaves independent benchmark invested as frozen',async t=>{
  const h=harness(t,{model:i=>say(i,{[i.config.symbols[0]]:10})}),id=h.create();h.authorize(id);h.start(id);await h.desk.tick();
  let a=h.desk.change(id,'pause',{},h.key());assert.equal(a.goal.book.orders[0].status,'CANCELLED');
  assert.equal(a.goal.book.benchmark.orders.filter(o=>o.status==='PENDING').length,8);
  const frozen=a.goal.baselineSymbols;await h.day('2026-11-23','12:00');await h.day('2026-11-23');await h.day('2026-11-24');
  a=h.desk.account(id);assert.equal(a.state,'PAUSED');assert.equal(a.goal.book.fills.length,0);
  assert.deepEqual(Object.keys(a.goal.book.benchmark.positions).sort(),[...frozen].sort());assert.equal(h.calls,1);
});
test('on reboot a historical target crossing may be valued but cannot fire an order on a price already reversed',async t=>{
  const A='00001',h=harness(t,{model:(i,h)=>say(i,h.calls===1?{[A]:25}:{}),bar:(s,d,raw)=>s===A&&d==='2026-11-23'?{open:raw,close:raw*1.8}:undefined}),id=h.create();
  h.authorize(id);h.start(id,8);await h.desk.tick();await h.reboot();await h.day('2026-11-25');
  const a=h.desk.account(id),b=a.goal.book;assert.equal(b.fills[0].date,'2026-11-23');assert.equal(a.state,'RUNNING');assert.equal(b.trigger,null);
  assert.ok(b.valuations.some(v=>v.marketDay==='2026-11-23'&&v.netReturnPct>8));assert.ok(b.netReturnPct<8);
  assert.equal(a.rounds.filter(r=>r.status==='MISSED').length,2);assert.ok(!b.orders.some(o=>o.kind==='EXIT'));assert.equal(h.calls,2);
});
for(const uncapped of [false,true])test(`effective market date is deduplicated across a restart and a second goal (uncapped=${uncapped})`,async t=>{
  let closed=false;
  const h=harness(t,{calendar:(m,d)=>closed&&d==='2026-11-20'?false:weekday(m,d),read:(m,s,api)=>{
    const detail=api.detail(m,s);
    if(closed){
      const hist=detail.history;hist.bars=hist.bars.filter(b=>b.date!=='2026-11-20');hist.count=hist.bars.length;
      hist.id=createHash('sha256').update(JSON.stringify([detail.instrument.id,hist.source,hist.interval,hist.priceBasis,hist.bars])).digest('hex');
    }
    return detail;
  }}),id=h.create();h.authorize(id,uncapped?unlimited(h.desk.account(id)):{});h.start(id);await h.desk.tick();assert.equal(h.calls,1);
  h.desk.change(id,'end',{},h.key());h.start(id);await h.reboot();closed=true;await h.day('2026-11-23');
  const a=h.desk.account(id);assert.equal(a.rounds[0].asOf,'2026-11-19');assert.equal(a.rounds[0].reason,'NO_NEW_MARKET_DAY');assert.equal(h.calls,1);assert.equal(a.used.total,1);
});
test('real demoDetail Friday start reaches Monday opening fill unattended while the demo rule waits for its filed order',async t=>{
  const h=harness(t,{dataMode:'demo',calendar:require('../lib/autopilot-calendar').tradingSession});
  const id=h.create();h.authorize(id,{allowPaid:false,totalLimit:0,dailyLimit:0,provider:null});h.start(id);
  await h.desk.tick();const original=h.desk.account(id).goal.book.orders[0];
  await h.day('2026-11-23');let a=h.desk.account(id);
  assert.equal(a.rounds[0].status,'HOLD');assert.equal(a.goal.book.orders.length,1);assert.deepEqual(a.goal.book.orders[0],original);
  await h.day('2026-11-24');a=h.desk.account(id);
  assert.equal(a.goal.book.fills[0].orderId,original.id);assert.equal(a.goal.book.fills[0].decisionAt,original.decisionAt);
  assert.equal(a.goal.book.fills[0].date,'2026-11-23');assert.ok(a.goal.book.positions[original.symbol].qty>0);assert.equal(h.calls,0);
});
test('live reaffirmation preserves original quantity, budget and executable date across restart; a changed weight really replaces the other order',async t=>{
  const A='00001',B='00002',h=harness(t,{model:(i,h)=>say(i,h.calls===1?{[A]:25,[B]:20}:h.calls===2?{[A]:25,[B]:15}:{})});
  const id=h.create();h.authorize(id);h.start(id);await h.desk.tick();
  const original=h.desk.account(id).goal.book.orders,first=original.find(o=>o.symbol===A),other=original.find(o=>o.symbol===B);
  await h.reboot();await h.day('2026-11-23');let a=h.desk.account(id);
  assert.deepEqual(a.goal.book.orders.find(o=>o.id===first.id),first);
  assert.deepEqual(a.rounds[0].retainedOrders,[first.id]);
  assert.equal(a.goal.book.orders.find(o=>o.id===other.id).reason,'SUPERSEDED');
  const revised=a.goal.book.orders.find(o=>o.symbol===B&&o.status==='PENDING');assert.notEqual(revised.id,other.id);assert.equal(revised.weightPct,15);assert.equal(revised.decisionDay,'2026-11-23');
  await h.day('2026-11-24');a=h.desk.account(id);assert.equal(a.goal.book.fills.find(f=>f.symbol===A).date,'2026-11-23');assert.ok(!a.goal.book.fills.some(f=>f.symbol===B));
  await h.day('2026-11-25');a=h.desk.account(id);assert.equal(a.goal.book.fills.find(f=>f.symbol===B).orderId,revised.id);
});
test('explicit zero cancels an unfilled full-capital buy while the account still has no shares',async t=>{
  const A='00001',h=harness(t,{model:(i,h)=>say(i,h.calls===1?{[A]:100}:h.calls===2?{[A]:0}:{})});
  const id=h.create({singlePct:100,grossPct:100});h.authorize(id);h.start(id);await h.desk.tick();assert.ok(h.desk.account(id).goal.book.reservedCash>99999);
  await h.day('2026-11-23');await h.day('2026-11-24');const b=h.desk.account(id).goal.book;
  assert.equal(b.orders.length,1);assert.equal(b.orders[0].status,'CANCELLED');assert.equal(b.fills.length,0);assert.equal(b.reservedCash,0);assert.equal(b.availableCash,policy.capital);
});

test('autopilot can authorize only the pinned Astra identity and never reuses a different alias',t=>{
  const h=harness(t),id=h.create();
  const a={host:'responses.example.invalid',model:'your-responses-model',protocol:'responses'};
  Object.assign(h.p,a);
  assert.equal(h.desk.status().provider.configured,true);
  h.authorize(id,{provider:a});
  h.start(id);
  assert.deepEqual(h.desk.account(id).goal.frozenAuth.provider,a);
  for(const change of [{host:identity.host,protocol:identity.protocol},{model:'different-fixture-model'},{host:'other.invalid'},{protocol:'chat-completions'}]){
    Object.assign(h.p,a,change);
    assert.equal(h.desk.status().provider.configured,false);
  }
  assert.equal(h.calls,0);
});
