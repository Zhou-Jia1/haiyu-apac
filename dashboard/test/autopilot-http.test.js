'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {randomUUID}=require('node:crypto'),DB=require('better-sqlite3');
const {tradingSession}=require('../lib/autopilot-calendar');
const {createAutopilotMarket}=require('../lib/autopilot-market');
const {start}=require('../server');
const {getCatalog}=require('../lib/autopilot-catalog');
const atDay=d=>Date.parse(d+'T11:03:00Z');
const policy={mode:'hk',capital:100000,lossPct:5,maxDays:30,singlePct:50,grossPct:90,turnoverPct:120,feeBps:5,slippageBps:5};

test('HKEX calendar treats half-days as sessions and unknown calendars as unknown',()=>{
  for(const d of ['2026-11-21','2026-04-07','2026-12-25','2027-12-27'])assert.equal(tradingSession('hk',d),false);
  for(const d of ['2026-12-24','2027-02-05','2027-11-19'])assert.equal(tradingSession('hk',d),true);
  for(const d of ['2028-01-03','2026-02-30','x'])assert.equal(tradingSession('hk',d),null);
  assert.equal(tradingSession('cn','2026-11-20'),null);
});

function frozenSource(clock,metrics){
  const researchHistory=async i=>{
    metrics.history++; const day=new Date(clock()).toISOString().slice(0,10),bars=[];
    for(let t=Date.parse('2026-09-01T00:00:00Z');t<Date.parse(day+'T00:00:00Z');t+=86400000){
      const d=new Date(t).toISOString().slice(0,10);if(!tradingSession('hk',d))continue;
      const open=d>='2026-11-26'?108:100, close=d>='2026-11-24'?112:100;
      bars.push({date:d,open,high:Math.max(open,close),low:Math.min(open,close),close,volume:2000000});
    }
    return {...i,dataMode:'live',source:'Yahoo',interval:'1d',priceBasis:'provider-ohlc',receivedAt:clock(),returnedProviderSymbol:i.providerSymbol,bars};
  };
  const researchQuote=async i=>{metrics.quote++;return {...i,dataMode:'live',source:'Yahoo',receivedAt:clock(),capturedAt:clock()-1000,price:100,name:'隔离样本',returnedProviderSymbol:i.providerSymbol};};
  return {...require('../lib/market-service').createMarketService({dataMode:'demo'}),dataMode:'live',researchQuote,researchHistory};
}
test('opening isolated preview alongside a workbench does not replace its host cookie',async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'auto-session-e2e-')),systems=[];
  t.after(async()=>{try{for(const s of systems)await s.stop();}finally{fs.rmSync(tmp,{recursive:true,force:true});}});
  const jar=new Map(),origins=[];
  for(const [dir,preview] of [['original',false],['preview',true]]){
    const s=await start({port:0,dataRoot:path.join(tmp,dir),dataMode:'demo',autopilotPreviewSession:preview,
      legacy:false,warmBridge:false,aiConfig:{enabled:false},autopilotAutoTick:false,mandateAutoTick:false,shadowAutoTick:false});
    systems.push(s);const base='http://127.0.0.1:'+s.server.address().port;origins.push(base);
    const entry=await fetch(base+'/autopilot.html'),pair=entry.headers.get('set-cookie').split(';')[0].split('=');
    jar.set(pair[0],pair[1]);
  }
  assert.equal(jar.size,2);
  const cookie=[...jar].map(([k,v])=>k+'='+v).join('; ');
  for(const base of origins){
    const r=await fetch(base+'/api/v5/autopilot',{headers:{Cookie:cookie,Referer:base+'/autopilot.html'}});
    assert.equal(r.status,200);assert.equal((await r.json()).data.accounts.length,0);
  }
});
test('read-only fusion rejects explicit unlimited consent even with a valid session and CSRF token',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'auto-readonly-'));
  const s=await start({port:0,dataRoot:dir,dataMode:'demo',fusionSession:true,legacy:false,warmBridge:false,
    aiConfig:{enabled:false},autopilotAutoTick:false,mandateAutoTick:false,shadowAutoTick:false});
  t.after(async()=>{try{await s.stop();}finally{fs.rmSync(dir,{recursive:true,force:true});}});
  const base='http://127.0.0.1:'+s.server.address().port,entry=await fetch(base+'/autopilot.html');
  const cookie=entry.headers.get('set-cookie').split(';')[0];
  const csrf=(await(await fetch(base+'/api/decision/session',{headers:{cookie,referer:base+'/autopilot.html'}})).json()).data.csrfToken;
  const res=await fetch(base+'/api/v5/autopilot/accounts/fixture/authorize',{method:'POST',
    headers:{cookie,Origin:base,'X-CSRF-Token':csrf,'Idempotency-Key':randomUUID(),'Content-Type':'application/json'},
    body:JSON.stringify({scheduled:true,allowMarket:true,allowPaid:true,provider:{host:'opencode.ai',model:'fixture',protocol:'chat-completions'},
      quotaMode:'unlimited',dailyLimit:null,totalLimit:null,expectedVersion:0,expectedGoalId:null})});
  assert.equal(res.status,403);assert.equal((await res.json()).error.code,'FUSION_READ_ONLY');
  assert.deepEqual(s.autopilotDesk.list(),[]);
});
test('market adapter rechecks authority between verification and history, and shares the daily receipt',async t=>{
  const db=new DB(':memory:'),clock=()=>atDay('2026-11-23'),metrics={history:0,quote:0};
  const m=createAutopilotMarket({db,dataMode:'live',market:frozenSource(clock,metrics),now:clock});
  t.after(async()=>{await m.close();db.close();});
  await assert.rejects(m.read('hk','00005',()=>metrics.quote===0),{code:'MARKET_PERMISSION_REVOKED'});
  assert.deepEqual(metrics,{quote:1,history:0});
  const a=await m.read('hk','00005',()=>true),b=await m.read('hk','00005',()=>true);
  assert.equal(a.history.id,b.history.id);assert.deepEqual(metrics,{quote:1,history:1});
});

test('delivered demo stack: a week of scheduler intervals produces actual simulated fills without a provider',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'auto-week-e2e-'));
  let at=atDay('2026-11-20'),system;
  t.after(async()=>{try{if(system)await system.stop();}finally{fs.rmSync(dir,{recursive:true,force:true});}});
  t.mock.timers.enable({apis:['setInterval']});
  const deny=async()=>{assert.fail('demo tried to use an upstream provider');};
  system=await start({port:0,dataRoot:dir,dataMode:'demo',autopilotNow:()=>at,autopilotAutoTick:true,autopilotPreviewSession:true,
    warmBridge:false,legacy:false,aiConfig:{enabled:false},shadowAutoTick:false,mandateAutoTick:false,
    marketDataFetch:deny,aiFetch:deny,autopilotFetch:deny});
  const desk=system.autopilotDesk,account=desk.create(policy,randomUUID());
  desk.change(account.id,'authorize',{scheduled:true,allowMarket:true,allowPaid:false,dailyLimit:0,totalLimit:0,provider:null},randomUUID());
  desk.change(account.id,'start',{targetPct:50},randomUUID());
  for(const d of ['2026-11-20','2026-11-23','2026-11-24','2026-11-25','2026-11-26','2026-11-27']){
    at=atDay(d);t.mock.timers.tick(10000);
    for(let n=0;n<500;n++){await new Promise(r=>setImmediate(r));if(!desk.status().busy)break;}
    assert.equal(desk.status().busy,false);
  }
  const a=desk.account(account.id);
  assert.equal(a.used.total,0);
  assert.ok(a.goal.book.fills.some(f=>f.side==='BUY' && f.qty>0),'repeated unchanged daily instructions must not postpone an executable buy forever');
});

for (const fusion of [false,true]) test(fusion ?
  'fusion auto: adopt authorized manual account, skip Sunday, then scan, buy, exit and settle using scheduled ticks only' :
  'loopback: empty HK paper account to final cash via scheduled ticks only; no old ledger changes',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'auto-paper-e2e-'));
  let at=atDay('2026-11-23'),calls=0;const metric={history:0,quote:0},market=frozenSource(()=>at,metric);
  const aiConfig=fusion?{...require('../lib/astra-responses').ASTRA,apiKey:randomUUID()}:
    {enabled:true,baseUrl:'https://opencode.ai/inference/go/v1',model:'deepseek-v4.1-flash',protocol:'chat-completions',apiKey:randomUUID()};
  let system;
  t.after(async()=>{try{if(system)await system.stop();}finally{fs.rmSync(dir,{recursive:true,force:true});}});
  const options={dataMode:'live',dataRoot:dir,port:0,legacy:false,warmBridge:false,marketService:market,aiConfig,
    shadowAutoTick:false,mandateAutoTick:false,fusionSession:fusion,
    autopilotAutoTick:!fusion,autopilotNow:()=>at,autopilotFetch:async(_url,opts)=>{
      const sent=JSON.parse(opts.body);
      if(fusion){
        assert.equal(_url,aiConfig.baseUrl+'/responses');
        assert.equal(sent.store,false);
        assert.equal(sent.model,aiConfig.model);
      }
      const f=JSON.parse(fusion?sent.input:sent.messages[1].content).facts;
      assert.ok(f.length>0&&f.length<=8); calls++;
      const p={summary:'根据冻结收盘数据选择组合。',counterargument:'收益可能回落。',targets:calls===1?[{symbol:f[0].symbol,weightPct:40,reason:'测试该候选在组合中的贡献。',citations:[f[0].snapshotId]}]:[]};
      if(fusion)return Response.json({model:aiConfig.model,status:'completed',output:[
        {type:'message',status:'completed',role:'assistant',content:[{type:'output_text',text:JSON.stringify(p)}]}]});
      return Response.json({model:aiConfig.model,choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(p)}}]});
    }};
  function original(){
    return ['market_data.db','paper_trading.db','shadow_v1.db','goal_mandates_v1.db','workspace.db',
      'bridge_runtime.db','research_tasks.db'].map(f=>{
      const db=new DB(path.join(dir,f),{readonly:true});
      try{return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name})=>[name,db.prepare('SELECT * FROM '+name+' ORDER BY rowid').raw().all()]);}finally{db.close();}
    });
  }
  // The legacy mandate desk intentionally takes an exclusive lock. Snapshot
  // the fixtures with all services stopped instead of bypassing the lock.
  system=await start({...options,autopilotEnabled:false});await system.stop();system=null;
  const priorWorkspace=new DB(path.join(dir,'workspace.db'));
  try{priorWorkspace.prepare('INSERT INTO workspace_notes(id,kind,content,created_at) VALUES(?,?,?,?)')
    .run('original-note','research','隔离验收：旧工作台原有笔记',at);}finally{priorWorkspace.close();}
  const before=original();
  // Drive the service's installed interval, not a desk command or HTTP tick.
  t.mock.timers.enable({apis:['setInterval']});
  if(fusion)at=atDay('2026-11-22');
  system=await start(options);
  const poll=async()=>{
    t.mock.timers.tick(10000);
    for(let n=0;n<500;n++){
      await new Promise(r=>setImmediate(r));
      if(!system.autopilotDesk.status().busy)return;
    }
    assert.fail('scheduler did not finish its isolated sweep');
  };
  let root,headers;
  async function connect(){
    const base='http://127.0.0.1:'+system.server.address().port;
    root=base+'/api/v5/autopilot';
    const landing=await fetch(base+'/autopilot.html');assert.equal(landing.status,200);
    const cookie=landing.headers.get('set-cookie').split(';')[0];
    const csrf=(await(await fetch(base+'/api/decision/session',{headers:{cookie,referer:base+'/autopilot.html'}})).json()).data.csrfToken;
    headers={Cookie:cookie,Origin:base,'Content-Type':'application/json','X-CSRF-Token':csrf};
  }
  await connect();
  const request=async(p,body,key=randomUUID())=>{const r=await fetch(root+p,{method:body?'POST':'GET',headers:{...headers,'Idempotency-Key':key},...(body&&{body:JSON.stringify(body)})});const j=await r.json();assert.equal(j.ok,true,JSON.stringify(j.error));return j.data;};
  assert.notEqual((await fetch(root)).status,200);assert.deepEqual((await request('')).accounts,[]);
  const k=randomUUID(),a=(await request('/accounts',policy,k)).account;assert.equal((await request('/accounts',policy,k)).account.id,a.id);
  const id='/accounts/'+a.id;
  for(const [url,body] of [[id+'/start',{targetPct:2,symbols:['00005']}],[id+'/tick',{}],[id+'/start',{targetPct:2,open:100}]]){
    const res=await fetch(root+url,{method:'POST',headers:{...headers,'Idempotency-Key':randomUUID()},body:JSON.stringify(body)});
    assert.ok([400,404,422].includes(res.status),'untrusted execution or price input must be rejected: '+res.status);
  }
  const provider={host:new URL(aiConfig.baseUrl).host,model:aiConfig.model,protocol:aiConfig.protocol};
  const legacy={scheduled:true,allowMarket:true,allowPaid:true,dailyLimit:1,totalLimit:3,provider},legacyKey=randomUUID();
  await request(id+'/authorize',legacy,legacyKey);
  const started=(await request(id+'/start',{targetPct:2})).account;
  assert.equal(started.goal.frozenAuth.totalLimit,3);assert.deepEqual(started.goal.frozenAuth.provider,provider);
  assert.equal(calls,0);assert.equal(metric.history,0);
  if(fusion){
    await poll();
    assert.deepEqual((await request(id)).account.rounds,[]);
    await system.stop();system=null;
    system=await start({...options,fusionAutopilot:true});
    await connect();
    await poll();
    const restored=(await request(id)).account;
    assert.equal(restored.goal.id,started.goal.id);
    assert.deepEqual(restored.goal.frozenAuth,started.goal.frozenAuth);
    assert.equal(restored.rounds.length,1);
    assert.equal(restored.rounds[0].reason,'MARKET_CLOSED');
    assert.equal(calls,0);assert.equal(metric.history,0);
    at=Date.parse('2026-11-23T10:29:59Z');await poll();
    assert.equal(calls,0);assert.equal(metric.history,0);
    at=Date.parse('2026-11-23T10:30:00Z');
  }
  await poll();await poll();
  let detail=(await request(id)).account;
  assert.equal(calls,1,JSON.stringify(detail.rounds[0]?.reason));assert.equal(metric.history,getCatalog('hk','live').symbols.length);
  assert.ok(detail.goal.book.orders.some(o=>o.kind==='STRATEGY'&&o.side==='BUY'));
  if(fusion){
    const body={scheduled:true,allowMarket:true,allowPaid:true,provider,quotaMode:'unlimited',dailyLimit:null,totalLimit:null,
      expectedVersion:detail.auth.version,expectedGoalId:detail.goal.id},key=randomUUID();
    const post=csrf=>fetch(root+id+'/authorize',{method:'POST',headers:{...headers,'Idempotency-Key':randomUUID(),'X-CSRF-Token':csrf},
      body:JSON.stringify(body)});
    assert.equal((await (await post('')).json()).error.code,'CSRF_REJECTED');
    const saved=(await request(id+'/authorize',body,key)).account;
    assert.equal(saved.callPolicy.mode,'unlimited');assert.deepEqual(saved.goal,detail.goal);
    assert.deepEqual((await request('')).accounts[0].callPolicy,saved.callPolicy);
    assert.deepEqual((await request(id+'/authorize',body,key)).account.auth,saved.auth);
    const stale=await post(headers['X-CSRF-Token']);
    assert.equal(stale.status,409);assert.equal((await stale.json()).error.code,'AUTH_CHANGED');
    await poll();assert.equal(calls,1);
  }
  for(const d of ['2026-11-24','2026-11-25','2026-11-26','2026-11-27','2026-11-30']){
    at=atDay(d);await poll();
  }
  detail=(await request(id)).account;assert.equal(detail.state,'SETTLED',JSON.stringify(detail.rounds.map(x=>[x.day,x.reason])));
  const b=detail.goal.book;assert.ok(b.fills.some(x=>x.side==='BUY'));assert.ok(b.fills.some(x=>x.side==='SELL'));
  assert.ok(b.trigger.reasons.includes('TARGET'));assert.ok(b.trigger.netReturnPct>b.settlement.netReturnPct);
  if(!fusion){
    const path=id+'/authorize',cut={...legacy,totalLimit:2},cutKey=randomUUID();
    const tightened=(await request(path,cut,cutKey)).account;
    assert.deepEqual(tightened.auth,{...cut,version:detail.auth.version+1});
    assert.deepEqual((await request(path,cut,cutKey)).account,tightened);
    const body={scheduled:true,allowMarket:true,allowPaid:true,quotaMode:'preserve',
      provider,expectedVersion:tightened.auth.version,expectedGoalId:null};
    const kept=(await request(path,body)).account;
    assert.deepEqual(kept.auth,{...tightened.auth,version:tightened.auth.version+1});
    const stale={...body,expectedVersion:kept.auth.version};
    const staleOff={scheduled:true,allowMarket:true,allowPaid:false,provider:null,dailyLimit:0,totalLimit:0,
      expectedVersion:kept.auth.version,expectedGoalId:null};
    const revoked=(await request(path,{...staleOff,scheduled:false,allowMarket:false})).account;
    const oldPageCancelPaid={scheduled:true,allowMarket:true,allowPaid:false,dailyLimit:0,totalLimit:0,provider:null};
    for(const previous of [stale,staleOff,legacy,oldPageCancelPaid]){
      const res=await fetch(root+path,{method:'POST',headers:{...headers,'Idempotency-Key':randomUUID()},body:JSON.stringify(previous)});
      assert.equal(res.status,409);assert.equal((await res.json()).error.code,'AUTH_CHANGED');
    }
    assert.equal(revoked.auth.scheduled,false);assert.equal(revoked.auth.allowMarket,false);
    assert.deepEqual((await request(path,legacy,legacyKey)).account,revoked);
    assert.deepEqual((await request(path,cut,cutKey)).account,revoked);
    assert.equal(revoked.callPolicy.mode,'off');assert.deepEqual((await request(id)).account,revoked);
  }
  await system.stop();system=null;
  assert.deepEqual(original(),before);
});
