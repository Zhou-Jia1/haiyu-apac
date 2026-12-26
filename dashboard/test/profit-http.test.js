'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {start}=require('../server');
async function isolated(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'apac-profit-test-'));
  const s=await start({port:0,dataMode:'demo',dataRoot:dir,legacy:false,warmBridge:false,
    aiConfig:{enabled:false},autopilotAutoTick:false,shadowAutoTick:false,mandateAutoTick:false,
    autopilotNow:()=>Date.parse('2026-12-11T11:00Z')});
  t.after(async()=>{await s.stop();fs.rmSync(dir,{recursive:true,force:true});});
  return 'http://127.0.0.1:'+s.server.address().port;
}
test('profit: dedicated session, CSRF, no browser-generated prices or orders',async t=>{
  const base=await isolated(t),root=base+'/api/v6/profit';
  const landing=await fetch(base+'/profit.html');
  assert.equal(landing.status,200);
  assert.ok(landing.headers.get('set-cookie'));
  const cookie=landing.headers.get('set-cookie').split(';')[0];
  const headers={cookie,origin:base,referer:base+'/profit.html','Content-Type':'application/json','Idempotency-Key':randomUUID()};
  assert.notEqual((await fetch(root)).status,200);
  assert.deepEqual((await (await fetch(root,{headers})).json()).data.runs,[]);
  const post=body=>fetch(root+'/history',{method:'POST',headers,body:JSON.stringify(body)});
  const body={targetPct:8,accountId:null};
  assert.notEqual((await post(body)).status,200);
  headers['X-CSRF-Token']=(await (await fetch(base+'/api/decision/session',{headers})).json()).data.csrfToken;
  assert.equal((await post({...body,open:10})).status,400);
  const {data,ok}=await (await post(body)).json();
  assert.ok(ok);
  assert.equal(data.report.groups.C.state,'SETTLED');
  assert.equal((await (await fetch(root+'/'+data.id,{headers})).json()).data.id,data.id);
});
