'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const Database=require('better-sqlite3'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {start}=require('../server');
const date=d=>Date.parse(d+'T10:31:00Z'), cfg={mode:'hk',symbols:['00700','09988'],capital:100000,
  targetPct:3,lossPct:2,endDate:'2026-12-15',singlePct:50,grossPct:100,turnoverPct:100,feeBps:0,slippageBps:0};
const cfgModel={enabled:true,baseUrl:'https://opencode.ai/inference/go/v1',model:'deepseek-v4.1-flash',protocol:'chat-completions',apiKey:randomUUID()};
const provider={host:'opencode.ai',model:cfgModel.model,protocol:cfgModel.protocol};
const allow={allowPaid:true,dailyLimit:1,totalLimit:2,scheduled:false,provider};
async function fixture(t,opts={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'apac-mandate-http-'));
  let at=date('2026-11-18'),calls=0,syncs=0,lastInput,defer=null,thrown=null;
  const series=Object.fromEntries(cfg.symbols.map(s=>[s,new Map([['2026-11-13',[100,100]],['2026-11-16',[100,100]],['2026-11-17',[100,100]]])]));
  const marketService={...require('../lib/market-service').createMarketService({dataMode:'demo'}),dataMode:'live',researchHistory:async i=>{
    syncs++;
    return {...i,source:'Yahoo',dataMode:'live',receivedAt:at,returnedProviderSymbol:i.providerSymbol,interval:'1d',
      priceBasis:'provider-ohlc',bars:[...series[i.symbol]].map(([d,[open,close]])=>({date:d,open,close,high:Math.max(open,close),low:Math.min(open,close),volume:1000}))};}};
  async function modelFetch(_url,init){
    calls++;const facts=JSON.parse(JSON.parse(init.body).messages[1].content).facts;
    lastInput=init.body;if(defer)await defer;if(thrown)throw thrown;
    const proposal={summary:'基于现有收盘记录的模拟配置。',counterargument:'样本较少，后续价格可能偏离。',
      targets:facts.map(f=>({symbol:f.symbol,weightPct:45,reason:'仅依据该证券的冻结收盘数据。',citations:[f.snapshotId]}))};
    return Response.json({model:cfgModel.model,choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(proposal)}}],usage:{prompt_tokens:9,completion_tokens:11,total_tokens:20}});
  }
  let sys,base,headers,db;
  const boot=async()=>{
    sys=await start({dataMode:'live',dataRoot:dir,port:0,legacy:false,warmBridge:false,aiConfig:cfgModel,marketService,
      marketDataNow:()=>at,mandateNow:()=>at,mandateFetch:modelFetch,mandateAutoTick:false,...opts});
    base='http://127.0.0.1:'+sys.server.address().port;
    const cookie=(await fetch(base)).headers.get('set-cookie').split(';')[0];
    const csrf=(await (await fetch(base+'/api/decision/session',{headers:{Cookie:cookie,Referer:base+'/'}})).json()).data.csrfToken;
    headers={Cookie:cookie,Origin:base,'X-CSRF-Token':csrf,'Content-Type':'application/json'};
  };
  t.after(async()=>{if(db?.open)db.close();if(sys)await sys.stop();fs.rmSync(dir,{recursive:true,force:true});});
  await boot();db=new Database(path.join(dir,'paper_trading.db'),{readonly:true});
  function economic(){return ['paper_accounts','paper_cash_balances','paper_orders','paper_fills','paper_positions','decision_audit_events'].map(n=>db.prepare('SELECT * FROM '+n+' ORDER BY rowid').raw().all());}
  async function req(s='',body,key=randomUUID(),h={}){
    const r=await fetch(base+'/api/v5/mandates'+s,{method:body===undefined?'GET':'POST',headers:{...headers,'Idempotency-Key':key,...h},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:r.status,...await r.json()};
  }
  return {dir,economic,req,reboot:async(afterStop)=>{await sys.stop();sys=null;if(afterStop)afterStop(dir);await boot();},
    date:d=>{at=date(d);},setBar:(s,day,open,close)=>series[s].set(day,[open,close]),calls:()=>calls,syncs:()=>syncs,
    defer:p=>{defer=p;},doThrow:()=>{thrown=Error('fixture transport interrupted');},input:()=>lastInput};
}
test('one shared live-shaped mandate: single provider slot, two next-open entries, gain trigger, deferred liquidation, final cash differs',async t=>{
  const f=await fixture(t),original=f.economic();const k=randomUUID();
  const first=await f.req('',cfg,k);assert.equal(first.status,200,JSON.stringify(first));
  const id='/'+first.data.task.id;
  assert.equal((await f.req('',cfg,k)).data.task.id,first.data.task.id);
  assert.equal((await f.req('',{...cfg,capital:2000},k)).status,409);
  assert.equal((await f.req(id+'/start',allow,randomUUID(),{'X-CSRF-Token':''})).status,403);
  assert.equal((await f.req(id+'/start',{...allow,provider:{...provider,host:'wrong.invalid'}})).status,409);
  assert.equal((await f.req(id+'/start',allow)).data.task.state,'RUNNING');
  const runs=await Promise.all([f.req(id+'/run',{}),f.req(id+'/run',{})]);
  const day1=runs[0].data.task;assert.equal(day1.rounds[0].status,'APPLIED',JSON.stringify(day1.rounds[0]));
  assert.equal(day1.used.total,1);assert.equal(f.calls(),1);
  assert.equal(day1.book.fills.length,0);assert.equal(day1.book.cash,100000);
  assert.doesNotMatch(f.input(),/apiKey|reservedCash|mdt_|mandate_|createdAt|capital|fills/);
  const frozen=(await f.req(id+'/round/2026-11-18')).data.round;
  assert.equal(frozen.snapshot.facts.length,2);assert.equal(frozen.proposal.targets.length,2);
  assert.equal(frozen.snapshot.facts[0].asOf,'2026-11-17');assert.equal(frozen.usage.totalTokens,20);
  await f.reboot();assert.equal((await f.req(id+'/run',{})).data.task.used.total,1);assert.equal(f.calls(),1);
  f.date('2026-11-19');const repeated=(await f.req(id+'/run',{})).data.task;
  assert.equal(repeated.rounds[0].reason,'NO_NEW_MARKET_DAY');
  f.date('2026-11-20');for(const s of cfg.symbols)f.setBar(s,'2026-11-19',100,110);
  let task=(await f.req(id+'/run',{})).data.task;
  assert.equal(task.state,'EXIT_PENDING',JSON.stringify(task.rounds[0]));assert.ok(task.book.trigger.netReturnPct>3);
  assert.equal(task.book.fills.filter(x=>x.side==='BUY').length,2);assert.equal(f.calls(),1);
  f.date('2026-11-24');f.setBar(cfg.symbols[0],'2026-11-23',99,98);
  task=(await f.req(id+'/run',{})).data.task;assert.equal(task.state,'EXIT_PENDING');assert.equal(task.book.fills.filter(x=>x.side==='SELL').length,1);
  f.date('2026-11-25');f.setBar(cfg.symbols[1],'2026-11-24',98,98);
  task=(await f.req(id+'/run',{})).data.task;assert.equal(task.state,'SETTLED');
  assert.ok(task.book.settlement.netReturnPct<task.book.trigger.netReturnPct);
  assert.deepEqual(f.economic(),original);assert.equal(f.calls(),1);
});
test('uncertain provider response consumes allowance, cannot spend the same day twice or send a new call on exhausted budget',async t=>{
  const f=await fixture(t);f.doThrow();const id='/'+(await f.req('',cfg)).data.task.id;
  await f.req(id+'/start',{...allow,totalLimit:1});let task=(await f.req(id+'/run',{})).data.task;
  assert.equal(task.rounds[0].status,'UNKNOWN');assert.equal(task.used.total,1);await f.reboot();
  assert.equal((await f.req(id+'/run',{})).data.task.rounds[0].status,'UNKNOWN');
  f.date('2026-11-20');for(const s of cfg.symbols)f.setBar(s,'2026-11-19',100,102);
  task=(await f.req(id+'/run',{})).data.task;assert.equal(task.rounds[0].reason,'CALL_BUDGET_EXHAUSTED');assert.equal(f.calls(),1);
});
test('ending while a response is in flight atomically revokes the grant and a late model cannot create orders',async t=>{
  const f=await fixture(t),id='/'+(await f.req('',cfg)).data.task.id;await f.req(id+'/start',allow);
  let release;f.defer(new Promise(r=>{release=r;}));const pending=f.req(id+'/run',{});
  try{for(let i=0;i<100&&!f.calls();i++)await new Promise(r=>setTimeout(r,10));
    assert.equal(f.calls(),1);
    assert.equal((await f.req(id+'/end',{})).data.task.state,'SETTLED');
  }finally{release();}
  const task=(await pending).data.task;assert.equal(task.rounds[0].reason,'STALE_AUTHORIZATION_OR_DATE');
  assert.equal(task.state,'SETTLED');assert.equal(task.book.fills.length,0);
});
test('historical revisions cannot silently change saved evidence or issue a fresh call',async t=>{
  const f=await fixture(t),id='/'+(await f.req('',cfg)).data.task.id;await f.req(id+'/start',allow);
  await f.req(id+'/run',{});const record=(await f.req(id+'/round/2026-11-18')).data.round;
  f.date('2026-11-20');for(const s of cfg.symbols)f.setBar(s,'2026-11-19',100,100);
  f.setBar('00700','2026-11-17',95,95);
  const task=(await f.req(id+'/run',{})).data.task;
  assert.notEqual(task.rounds[0].status,'APPLIED');assert.equal(f.calls(),1);
  assert.equal((await f.req(id+'/round/2026-11-20')).data.round.snapshot.errors['00700'],'MARKET_HISTORY_REVISED');
  assert.deepEqual((await f.req(id+'/round/2026-11-18')).data.round,record);
});
test('process restart reconciles a persisted SENT slot as unknown without invoking the provider',async t=>{
  const f=await fixture(t),id='/'+(await f.req('',cfg)).data.task.id;
  await f.req(id+'/start',allow);f.doThrow();await f.req(id+'/run',{});
  await f.reboot(dir=>{
    const d=new Database(path.join(dir,'goal_mandates_v1.db'),{fileMustExist:true});
    try{d.prepare("UPDATE mdt_rounds SET status='SENT',reason=NULL").run();}finally{d.close();}
  });
  const r=(await f.req(id+'/run',{})).data.task;
  assert.equal(r.rounds[0].status,'UNKNOWN');assert.equal(r.rounds[0].reason,'INTERRUPTED_NO_RESEND');
  assert.equal(f.calls(),1);assert.equal(r.used.total,1);
});
test('opt-in schedule runs in the designated minute only, skips a missed slot, and a zero grant never generates',async t=>{
  const {createMandateDesk}=require('../lib/mandate-desk');
  const db=new Database(':memory:');let ts=Date.parse('2026-11-18T10:29:00Z'),syncs=0,ai=0;
  const op={db,dataMode:'live',now:()=>ts,autoTick:false,
    sync:async()=>{syncs++;return {body:{ok:false,error:{code:'PROVIDER_UNAVAILABLE'}}};},
    model:{status:()=>({configured:true,...provider}),propose:()=>{ai++;throw Error();}}};
  let desk=createMandateDesk(op);
  t.after(async()=>{await desk.close();db.close();});
  const task=desk.create(cfg,randomUUID());
  desk.change(task.id,'start',{allowPaid:false,totalLimit:0,dailyLimit:0,scheduled:true,provider:null},randomUUID());
  await desk.tick();assert.equal(syncs,0);ts+=60000;await Promise.all([desk.tick(),desk.tick()]);
  assert.equal(syncs,2);await desk.tick();assert.equal(syncs,2);assert.equal(ai,0);
  await desk.close();ts=Date.parse('2026-11-19T10:30:30Z');desk=createMandateDesk(op);
  await desk.tick();assert.equal(desk.task(task.id).rounds.length,1);assert.equal(syncs,2);
  ts+=DAY_FOR_TEST;await desk.tick();assert.equal(desk.task(task.id).rounds.length,2);
});
const DAY_FOR_TEST=86400000;
test('a queued scheduled task rechecks its grant before touching market data or spending a round',async t=>{
  const {createMandateDesk}=require('../lib/mandate-desk');
  const d=new Database(':memory:');let at=Date.parse('2026-11-18T10:28:00Z'),calls=0,release,began;
  const started=new Promise(r=>{began=r;});
  const api=createMandateDesk({db:d,dataMode:'live',now:()=>at,autoTick:false,
    sync:async()=>{calls++;if(calls===1){began();await new Promise(r=>{release=r;});}return {body:{ok:false}};},
    model:{status:()=>({configured:true,...provider}),propose:()=>assert.fail()}});
  t.after(async()=>{await api.close();d.close();});
  const waiting=api.create(cfg,randomUUID());at+=1000;const first=api.create(cfg,randomUUID());
  for(const t of [first,waiting])api.change(t.id,'start',{...allow,scheduled:true},randomUUID());
  at=Date.parse('2026-11-18T10:30:05Z');const sweep=api.tick();
  await started;try{
    api.change(waiting.id,'pause',{},randomUUID());api.change(waiting.id,'start',{...allow,scheduled:false},randomUUID());
  }finally{release();}
  await sweep;assert.equal(calls,2);assert.equal(api.task(waiting.id).rounds.length,0);assert.equal(api.task(waiting.id).used.total,0);
});
test('Tokyo and Seoul local midnight cannot consume the following Beijing close slot',async t=>{
  const {createMandateDesk}=require('../lib/mandate-desk');
  const d=new Database(':memory:');let at=Date.parse('2026-11-18T14:59:00Z');
  const api=createMandateDesk({db:d,dataMode:'demo',now:()=>at,autoTick:false,sync:async()=>({body:{ok:false}}),
    model:{status:()=>({configured:false}),propose:()=>assert.fail()}});
  t.after(async()=>{await api.close();d.close();});
  for(const [mode,symbol] of [['jp','7203.T'],['kr','005930.KS']]){
    at=Date.parse('2026-11-18T14:59:00Z');const task=api.create({...cfg,mode,symbols:[symbol]},randomUUID());
    api.change(task.id,'start',{allowPaid:false,scheduled:false,totalLimit:0,dailyLimit:0,provider:null},randomUUID());
    await api.run(task.id,randomUUID());at+=120000;
    await assert.rejects(api.run(task.id,randomUUID()),{code:'SLOT_CLOSED'});
    at=Date.parse('2026-11-19T10:30:00Z');await api.run(task.id,randomUUID());
    assert.equal(api.task(task.id).rounds.map(r=>r.day).join(','),'2026-11-19,2026-11-18');
  }
});
