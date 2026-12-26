'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), fs = require('node:fs'), os = require('node:os');
const {randomUUID} = require('node:crypto');
const {start} = require('../server');

async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'apac-v5-platform-'));
  const sys = await start({dataRoot:dir, dataMode:'demo', port:0, legacy:false, warmBridge:false,...options});
  t.after(async () => { await sys.stop(); fs.rmSync(dir,{recursive:true,force:true}); });
  const base = 'http://127.0.0.1:'+sys.server.address().port;
  const cookie=(await fetch(base)).headers.get('set-cookie').split(';')[0];
  const csrf=(await (await fetch(base+'/api/decision/session',{headers:{Cookie:cookie,Referer:base+'/'}})).json()).data.csrfToken;
  async function api(url,body,key=randomUUID(),extra={}) {
    const res=await fetch(base+url,{method:body?'POST':'GET',headers:{Cookie:cookie,Origin:base,'X-CSRF-Token':csrf,'Idempotency-Key':key,'Content-Type':'application/json',...extra},...(body?{body:JSON.stringify(body)}:{})});
    return {status:res.status,...await res.json()};
  }
  async function wait(id) {
    for(let k=0;k<200;k++) {
      const r=await api('/api/v5/tasks/'+id);
      assert.equal(r.status,200,JSON.stringify(r));
      if(!['queued','running'].includes(r.data.task.status))return r.data.task;
      await new Promise(a=>setTimeout(a,25));
    }
    assert.fail('Task did not reach terminal state');
  }
  return {sys,base,api,wait};
}
test('V5 HTTP: offline dossier, protected portfolio experiment, immutable input retrieval and evidence', async t => {
  const {api,base,sys,wait}=await fixture(t);
  const instrument='/api/v5/instrument?mode=hk&symbol=00700';
  assert.equal((await fetch(base+instrument)).status,401);
  const view=await api(instrument);
  assert.equal(view.status,200,JSON.stringify(view));
  assert.equal(view.data.instrument.symbol,'00700');
  assert.deepEqual(view.data.plans,[]); // other HK draft is for 01810
  assert.deepEqual(view.data.positions,[]);
  assert.deepEqual(view.data.announcements.items,[]);
  assert.equal((await api('/api/v5/instrument?mode=fusion&symbol=00700')).status,400);
  const inputs={mode:'hk',symbol:'00700',peers:['09988'],kind:'experiment',params:{windows:[5,10,20],feeBps:5,slippageBps:5,seed:1}};
  assert.equal((await api('/api/v5/tasks',inputs,randomUUID(),{'X-CSRF-Token':''})).status,403);
  assert.equal((await api('/api/v5/tasks',inputs,'')).status,400);
  assert.equal((await api('/api/v5/tasks',{...inputs,payload:{bars:[]}})).status,400);
  assert.equal((await api('/api/v5/tasks',inputs)).status,422); // not enough data, no implicit fetch
  for(const symbol of ['00700','09988']) assert.equal((await api('/api/market-data/sync',{mode:'hk',symbol,kind:'history'})).status,200);
  const accountBefore=sys.paper.getSummary('market-hub:hk');
  const k=randomUUID();
  const r=await api('/api/v5/tasks',inputs,k);
  assert.equal(r.status,202,JSON.stringify(r));
  const task=await wait(r.data.task.id);
  assert.equal(task.status,'succeeded',JSON.stringify(task.error));
  assert.ok(task.result.comparison.length>=2);
  const repeated=await api('/api/v5/tasks',inputs,k);
  assert.equal(repeated.data.task.id,task.id);
  assert.equal((await api('/api/v5/tasks',{...inputs,params:{...inputs.params,feeBps:0}},k)).status,409);
  const snapshots=(await api('/api/v5/tasks/'+task.id+'/inputs')).data.snapshots;
  assert.equal(snapshots.length,2);
  assert.ok(snapshots.every(s=>s.history.bars.length>200));
  const promote=await api('/api/v5/tasks/'+task.id+'/evidence',{});
  assert.equal(promote.status,200,JSON.stringify(promote));
  assert.equal(promote.data.evidence.qualityStatus,'SIMULATED');
  assert.equal((await api('/api/v5/tasks/'+task.id+'/evidence',{})).data.evidence.id,promote.data.evidence.id);
  const ev=sys.ledger.getEvidence(promote.data.evidence.id);
  assert.equal(ev.sourceRef,'v5-task:'+task.id);
  assert.equal((await api('/api/decision/evidence',{mode:'hk',sourceKind:'MODEL',evidenceType:'RESEARCH',
    sourceRef:'v5-task:'+task.id,title:'伪造任务来源',qualityStatus:'FRESH',capturedAt:Date.now()})).status,403);
  assert.deepEqual(sys.paper.getSummary('market-hub:hk'),accountBefore);
  assert.equal((await api(instrument)).data.tasks[0].id,task.id);
  const job=sys.jobStore.createJob({action:'filings',input:{exchange:'HKEX'},idempotencyKey:'v5-sample-job'}).job;
  const center=(await api('/api/v5/tasks')).data;
  assert.equal(center.bridgeJobs.find(x=>x.id===job.id).status,'queued');
  assert.equal(center.bridgeJobs.find(x=>x.id===job.id).idempotencyKey,undefined);
});

test('V5 AI needs an explicit paid request, never sends demo facts or private inputs', async t=>{
  const {api}=await fixture(t);
  const request={kind:'ai',mode:'hk',symbol:'00700',question:'这些日线的限制是什么？'};
  assert.equal((await api('/api/v5/tasks',request)).status,400);
  assert.equal((await api('/api/v5/tasks',{...request,allowPaid:true,accountId:'hidden'})).status,400);
  assert.equal((await api('/api/v5/tasks',{...request,allowPaid:true})).status,422);
  assert.equal((await api('/api/v5/tasks')).data.tasks.length,0);
  for(const url of ['/api/ai/chat','/api/team/discuss','/api/openclaw/brain/autopilot/run']) {
    assert.equal((await api(url,{})).status,410);
  }
});
