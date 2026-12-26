'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {once}=require('node:events'),express=require('express'),Database=require('better-sqlite3');
const {createMarketDataStore}=require('../lib/market-data-store');
const {createMarketDataCenter}=require('../lib/market-data-center');
const {createResearchSource}=require('../lib/market-data-source');
const {createAiProvider}=require('../lib/ai-provider');
const {createResearchTasks}=require('../lib/v5-tasks');
const {createShadowDesk}=require('../lib/shadow-desk');
const {createShadowLedger}=require('../lib/shadow-ledger');
const {registerShadowRoutes}=require('../server/routes/shadow');

// Exercise live-mode formats through actual adapters and separate stores. Only
// the market/model transports are doubles. HTTP stays on an ephemeral loopback
// port, and no environment file, real server instance or provider credential is read.
test('frozen live research -> audited HTTP report -> first strictly later, confirmed open, with zero new model requests',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'apac-shadow-forward-'));
  const dbs=['market','research','shadow'].map(n=>new Database(path.join(dir,n+'.sqlite')));
  const [md,rd,sd]=dbs;
  let clock=Date.parse('2026-11-18T10:25:00Z'), historyRequests=0,seedRequests=0,shadowRequests=0;
  const bars=['2026-11-17','2026-11-18'],now=()=>clock;
  const store=createMarketDataStore({db:md,dataMode:'live',now});
  const market=createResearchSource({dataMode:'live',now,chart:async(symbol,interval)=>{
    assert.equal(symbol,'0700.HK');assert.equal(interval,'1d');historyRequests++;
    return {meta:{symbol,currency:'HKD',exchangeName:'HKG',instrumentType:'EQUITY',dataGranularity:'1d'},
      timestamp:bars.map(d=>Date.parse(d+'T02:00:00Z')/1000),indicators:{quote:[{
        open:bars.map((_,i)=>100+i),high:bars.map((_,i)=>110+i),low:bars.map((_,i)=>90+i),
        close:bars.map((_,i)=>105+i),volume:bars.map(()=>1000)}]}};
  }});
  const center=createMarketDataCenter({dataMode:'live',market,store,now,atomic:fn=>md.transaction(fn).immediate()});
  const sync=(mode,symbol,key)=>center.mutate('sync',{mode,symbol,kind:'history'},key);
  const analysis={summary:'样本仅供研究；下一根可信日线出现前不模拟成交。',recommendation:'RESEARCH_ENTRY',
    confidence:50,bullCase:['样本内收高'],bearCase:['样本量有限'],invalidation:['下行需复核'],citations:['history']};
  const fixtureToken=require('node:crypto').randomUUID(); // Ephemeral input for the injected, offline transport only.
  const fixtureAi=createAiProvider({now,config:{enabled:true,baseUrl:'https://archived-fixture.invalid/v1',
    model:'archived-fixture',protocol:'chat-completions',apiKey:fixtureToken},fetch:async()=>{
      seedRequests++;
      return new Response(JSON.stringify({id:'archived-reply',model:'archived-fixture',created:Math.floor(now()/1000),
        choices:[{message:{content:JSON.stringify(analysis)}}]}),{headers:{'Content-Type':'application/json'}});
    }});
  let archive=createResearchTasks({db:rd,dataMode:'live',ai:fixtureAi,now});
  let desk,server;
  t.after(async()=>{
    if(server)await new Promise(resolve=>server.close(resolve));
    if(desk)await desk.close();
    await center.drain();archive.close();
    for(const db of dbs)db.close();
    fs.rmSync(dir,{recursive:true,force:true});
  });
  assert.equal((await sync('hk','00700','offline-pre-scan')).status,200);
  const prior=archive.enqueue({kind:'ai',mode:'hk',symbol:'00700',idempotencyKey:'archived-request',
    params:{question:'日线能核验什么？'},snapshots:[center.detail('hk','00700')]});
  await archive.drain();assert.equal(archive.get(prior.id).status,'succeeded');assert.equal(seedRequests,1);
  archive.close();
  archive=createResearchTasks({db:rd,dataMode:'live',now,
    ai:{analyze:()=>{shadowRequests++;throw Error('shadow path must not request a model');}}});
  const makeDesk=()=>createShadowDesk({db:sd,dataMode:'live',ledger:createShadowLedger({db:sd,dataMode:'live'}),
    members:()=>[{symbol:'00700',note:'do-not-copy-watchlist-note'}],sync,
    candidates:archive.shadowCandidates,getInputs:archive.getInputs,now,autoTick:false});
  desk=makeDesk();
  const app=express();app.use(express.json());
  // The separate session-guard HTTP suite checks authentication; here requests
  // exercise the real report serialization, input retrieval, and scan handler.
  const deskProxy=new Proxy({},{get:(_,key)=>desk[key]});
  registerShadowRoutes(app,{desk:deskProxy,dataMode:'live',interactive:(_req,_res,next)=>next()});
  server=app.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port+'/api/v5/shadow';
  async function api(route,body,key) {
    const res=await fetch(base+route,body?{method:'POST',headers:{'content-type':'application/json','idempotency-key':key},
      body:JSON.stringify(body)}:undefined);
    const envelope=await res.json();assert.equal(res.status,200,JSON.stringify(envelope));
    assert.equal(envelope.ok,true);return envelope.data;
  }
  async function scan(date){
    clock=Date.parse(date+'T10:30:00Z');return (await api('/scan',{mode:'hk'},'forward-'+date)).report;
  }
  const first=await scan('2026-11-18'), row=first.rows[0];
  assert.equal(row.qualified,true);assert.equal(row.decision.kind,'ENTRY');
  assert.equal(row.decision.taskId,prior.id);assert.equal(row.decision.snapshotId,prior.snapshotIds[0]);
  assert.ok(row.decision.warnings.includes('INTRADAY_BAR_UNCONFIRMED'));
  assert.equal(row.position.status,'PENDING_ENTRY');assert.equal(row.position.fill,null);
  assert.equal(row.benchmark.fill,null);assert.equal(row.performance.relativePct,null);
  // Reuse across an actual desk restart. The same day must return the committed
  // decision; the later changed history must never replace its frozen evidence.
  await desk.close();desk=makeDesk();const beforeReplay=historyRequests;
  assert.deepEqual(await scan(first.day),first);assert.equal(historyRequests,beforeReplay);
  bars.push('2026-11-19');
  const nov19=await scan('2026-11-19');
  assert.equal(nov19.rows[0].position.status,'PENDING_ENTRY');
  assert.equal(nov19.rows[0].position.fill,null);assert.equal(nov19.rows[0].benchmark.fill,null);
  // The Nov 19 bar was first received on Nov 19. Identical first-received
  // content is still not confirmation, even though the clock advanced.
  const nov20=await scan('2026-11-20');
  assert.equal(nov20.rows[0].position.fill,null);assert.equal(nov20.rows[0].performance.sampleCount,0);
  bars.push('2026-11-20','2026-11-23');
  const nov23=await scan('2026-11-23'), priced=nov23.rows[0];
  assert.equal(priced.position.status,'LONG');assert.equal(priced.position.fill.side,'BUY');
  assert.equal(priced.position.fill.date,'2026-11-19');assert.equal(priced.position.fill.open,102);
  assert.equal(priced.position.fill.decisionDay,first.day);
  assert.ok(priced.position.fill.price>102 && priced.position.fill.fee>0);
  assert.equal(priced.position.fill.price,priced.benchmark.fill.price);
  assert.equal(priced.performance.sampleCount,2);assert.equal(priced.performance.relativePct,0);
  const count=historyRequests, saved=(await api('/report?mode=hk&day='+first.day)).report;
  const audit=(await api('/input?mode=hk&symbol=00700&day='+first.day)).input;
  assert.deepEqual(saved,first);assert.equal(audit.detail.history.endDate,first.day);
  assert.equal(audit.detail.history.id,row.decision.historyId);assert.equal(audit.proposed.taskId,prior.id);
  const [input]=archive.getInputs(audit.proposed.taskId,{verifyHash:true});assert.equal(input.snapshotId,row.decision.snapshotId);
  assert.deepEqual(input.history.bars,audit.detail.history.bars);
  assert.doesNotMatch(JSON.stringify([saved,audit]),/do-not-copy-watchlist-note/);
  assert.equal(JSON.stringify([saved,audit]).includes(fixtureToken),false);
  assert.equal((await api('/reports?mode=hk')).reports.length,4);assert.equal(historyRequests,count);
  assert.equal(archive.list().length,1);assert.equal(shadowRequests,0);assert.equal(seedRequests,1);
});
