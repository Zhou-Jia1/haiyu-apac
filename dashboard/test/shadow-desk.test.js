'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const Database=require('better-sqlite3');
const {createShadowDesk}=require('../lib/shadow-desk');
const {start}=require('../server');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');

test('schedule defaults off, missing a slot never backfills, one explicit slot scans each market once', async t=>{
  const db=new Database(':memory:'); let at=Date.parse('2026-11-18T10:29:00Z'), scans=0;
  const reports=new Map();
  const deps={db,dataMode:'live',now:()=>at,autoTick:false,members:()=>{scans++;return []},
    ledger:{tracked:()=>[],getDay:(m,d)=>reports.get(m+d),record:r=>{reports.set(r.mode+r.day,r);return r;}},
    sync:()=>assert.fail(),candidates:()=>assert.fail(),getInputs:()=>assert.fail()};
  let desk=createShadowDesk(deps);
  t.after(async()=>{await desk.close();db.close()});
  assert.equal(desk.status().schedule.enabled,false);
  await desk.tick();assert.equal(scans,0);
  desk.schedule(true,'switch-1');await desk.close();
  at+=70_000;desk=createShadowDesk(deps);
  await desk.tick();assert.equal(scans,0);assert.ok(desk.status().schedule.lastMissed);
  at=Date.parse('2026-11-19T10:30:04Z');await Promise.all([desk.tick(),desk.tick()]);
  assert.equal(scans,4);await desk.tick();assert.equal(scans,4);
  assert.equal(desk.status().schedule.lastSweep.state,'completed');
  assert.equal(desk.status().schedule.lastSweep.completedMarkets.length,4);
  desk.schedule(false,'switch-2');desk.schedule(true,'switch-1');
  assert.equal(desk.status().schedule.enabled,false,'old command cannot re-enable a stopped schedule');
});

test('stopping a scheduled sweep in flight leaves a visible incomplete run and sends no later syncs',async t=>{
  const db=new Database(':memory:');let at=Date.parse('2026-11-18T10:29:00Z');
  let started,release,calls=0,commits=0;
  const first=new Promise(run=>{started=run;});
  const desk=createShadowDesk({db,dataMode:'demo',now:()=>at,autoTick:false,
    members:()=>[{symbol:'600000'},{symbol:'600001'}],ledger:{tracked:()=>[],getDay:()=>null,record:()=>{commits++;}},
    sync:async()=>{calls++;started();await new Promise(run=>{release=run;});return {body:{ok:false,error:{code:'CENTER_BUSY'}}};}});
  t.after(async()=>{await desk.close();db.close();});
  desk.schedule(true,'schedule-on-1');at+=60000;
  const running=desk.tick();await first;desk.schedule(false,'schedule-off-2');release();await running;
  assert.equal(commits,0);assert.equal(calls,1);
  assert.deepEqual(desk.status().schedule.lastSweep.completedMarkets,[]);
  assert.equal(desk.status().schedule.lastSweep.state,'incomplete');
});

test('session protected shadow scan is idempotent, per-mode isolated and never calls external AI or changes Paper',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'apac-shadow-http-'));
  let aiCalls=0;
  const system=await start({dataRoot:dir,dataMode:'demo',port:0,warmBridge:false,legacy:false,
    aiFetch:()=>{aiCalls++;throw Error('forbidden');}, aiConfig:{enabled:true,baseUrl:'https://fixture.invalid',model:'fixture',apiKey:'fixture'}});
  let db;t.after(async()=>{if(db?.open)db.close();await system.stop();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+system.server.address().port;
  const cookie=(await fetch(base)).headers.get('set-cookie').split(';')[0];
  const token=(await (await fetch(base+'/api/decision/session',{headers:{cookie,referer:base+'/'}})).json()).data.csrfToken;
  const url='/api/v5/shadow', headers={cookie,origin:base,'X-CSRF-Token':token,'Content-Type':'application/json'};
  const post=(p,b,k,extra={})=>fetch(base+p,{method:'POST',headers:{...headers,'Idempotency-Key':k,...extra},body:JSON.stringify(b)});
  const get=async p=>(await fetch(base+url+p,{headers})).json();
  assert.equal((await fetch(base+url+'/status')).status,401);
  assert.equal((await get('/status')).data.schedule.enabled,false);
  const tableNames=['paper_accounts','paper_cash_balances','paper_positions','paper_orders','paper_fills','paper_ledger','decision_audit_events'];
  db=new Database(path.join(dir,'paper_trading.db'),{readonly:true});
  const accounts=()=>tableNames.map(n=>db.prepare('SELECT * FROM '+n+' ORDER BY rowid').raw().all());
  const before=accounts();
  assert.equal((await post(url+'/scan',{mode:'hk'},'no-token-1',{'X-CSRF-Token':''})).status,403);
  assert.equal((await post(url+'/scan',{mode:'hk',accountId:'a'},'illegal-params')).status,400);
  assert.equal((await post(url+'/schedule',{enabled:true},'')).status,400);
  const empty=(await (await post(url+'/scan',{mode:'cn'},'empty-scan')).json()).data.report;
  assert.equal(empty.rows.length,0);
  assert.equal((await post('/api/workbench/watchlist',{mode:'hk',symbol:'00700'},'test-add-shadow')).status,201);
  const req=()=>post(url+'/scan',{mode:'hk'},'scan-once');
  const [a,b]=await Promise.all([req(),req()].map(async p=>(await (await p).json()).data.report));
  assert.deepEqual(a,b);assert.equal(a.rows.length,1);assert.equal(a.rows[0].symbol,'00700');
  assert.ok(['ABSTAIN','BLOCKED'].includes(a.rows[0].decision.kind));assert.equal(a.summary.observed,0);
  assert.equal((await post(url+'/scan',{mode:'cn'},'scan-once')).status,409);
  assert.equal((await get('/reports?mode=hk')).data.reports.length,1);
  const frozen=(await get('/input?mode=hk&symbol=00700&day='+a.day)).data.input;
  assert.ok(frozen.detail.history.bars.length>0);
  assert.deepEqual((await get('/report?mode=hk&day='+a.day)).data.report,a);
  assert.equal((await get('/reports?mode=bad')).ok,false);
  assert.deepEqual(accounts(),before);db.close();assert.equal(aiCalls,0);
});
