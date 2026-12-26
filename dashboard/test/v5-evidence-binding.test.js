'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const Database=require('better-sqlite3');
const {createDecisionLedger}=require('../lib/decision-ledger');
const {assertExecutionEvidenceActive}=require('../lib/decision-management');
function setup(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v5-binding-'));
  const dbPath=path.join(dir,'ledger.db'), at=1800000000000;
  const ledger=createDecisionLedger({dbPath,now:()=>at}), db=new Database(dbPath);
  t.after(()=>{db.close();ledger.close();fs.rmSync(dir,{force:true,recursive:true});});
  let n=0;
  function evidence(extra={}) {
    const id='job-'+(++n);
    return ledger.registerEvidence({mode:'hk',idempotencyKey:'register-'+id,sourceKind:'MODEL',sourceRef:'v5-task:'+id,
      evidenceType:'AI_RESEARCH',title:'模型研究',qualityStatus:'AI_UNVERIFIED',capturedAt:at,
      payload:{taskId:id,mode:'hk',symbol:'00700'},...extra});
  }
  const revision=evidenceIds=>({thesis:'观察假设',currency:'HKD',stopPrice:12,targetShares:100,evidenceIds});
  function plan(ids,extra={}) {
    return ledger.createPlan({idempotencyKey:'plan-create-'+(++n),mode:'hk',market:'HK',symbol:'00700',
      accountAlias:'market-hub:hk',side:'BUY',revision:revision(ids),...extra});
  }
  return {evidence,revision,plan,ledger,db,at};
}
test('V5 evidence is bound to canonical market and symbol on initial plans and revisions without partial writes',t=>{
  const {evidence,plan,ledger,db,revision}=setup(t);
  const a=evidence(), b=evidence({sourceKind:'EXPERIMENT',qualityStatus:'SIMULATED'});
  assert.equal(ledger.getEvidence(a.id).symbol,'00700');
  assert.equal(ledger.listEvidence().items.find(e=>e.id===b.id).symbol,'00700');
  assert.ok(plan([a.id,b.id],{symbol:'0700.HK'}).id);
  for (const identity of [{symbol:'00005'},{mode:'cn',market:'CN'},{market:'JP'},{mode:'fusion',market:'CN'}]) {
    assert.throws(()=>plan([a.id],identity),{code:'EVIDENCE_INACTIVE'});
  }
  const wrong=plan([],{symbol:'09988'});
  assert.throws(()=>ledger.addPlanRevision({planId:wrong.id,expectedVersion:0,idempotencyKey:'bad-revision',
    revision:revision([b.id])}),{code:'EVIDENCE_INACTIVE'});
  assert.equal(ledger.getPlan(wrong.id).revisions.length,1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM decision_plans').get().n,2);
});
test('preflight/preview/confirmation guard rejects historical mismatches for ENTRY and ADD but never blocks REDUCE/EXIT',t=>{
  const {evidence,plan,db,at}=setup(t);
  const v5=evidence(),legacy=evidence({sourceRef:'manual:observation',payload:{symbol:'unrelated'}});
  const wrong=plan([legacy.id],{symbol:'09988'});
  const check=role=>assertExecutionEvidenceActive(db,{plan_revision_id:wrong.revision.id,action_role:role},at);
  assert.doesNotThrow(()=>check('ENTRY'));
  // Simulate a historical bad link created before V5 eligibility checks existed.
  db.prepare("INSERT INTO decision_plan_evidence(plan_revision_id,evidence_id,role,created_at) VALUES(?,?,'THESIS',?)").run(wrong.revision.id,v5.id,at);
  for (const role of ['ENTRY','ADD']) assert.throws(()=>check(role),{code:'EVIDENCE_INACTIVE'});
  for (const role of ['REDUCE','EXIT']) assert.doesNotThrow(()=>check(role));
});
test('reserved V5 records without a coherent identity cannot turn into unrestricted legacy evidence',t=>{
  const {evidence,plan}=setup(t);
  for (const payload of [{},{taskId:'wrong',mode:'hk',symbol:'00700'},{taskId:'job-3',mode:'cn',symbol:'600000'}]) {
    const item=evidence({payload});
    assert.throws(()=>plan([item.id]),{code:'EVIDENCE_INACTIVE'});
  }
});
