'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs');
const os=require('os');
const path=require('path');
const Database=require('better-sqlite3');
const { createDecisionLedger }=require('../lib/decision-ledger');
const { createPaperTrading }=require('../lib/paper-trading');
const { createBridgeJobStore }=require('../lib/bridge-job-store');
const { createDecisionWorkflow }=require('../lib/decision-workflow');

function fixture(options={}) {
  let clock=1_900_000_000_000;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'decision-workflow-'));
  const dbPath=path.join(dir,'paper.db');
  const ledger=createDecisionLedger({ dbPath,now:()=>clock });
  const participant=ledger.createPaperParticipant();
  const paper=createPaperTrading({
    dbPath,now:()=>clock,maxQuoteAgeMs:5000,confirmationTtlMs:5000,
    decisionParticipant:options.failAfterBind?{
      ...participant,
      bindPreview(input) { participant.bindPreview(input); throw new Error('fault after preview binding'); }
    }:participant
  });
  return {
    dir,dbPath,ledger,paper,now:()=>clock,advance:(ms)=>{clock+=ms;},
    close(){ paper.close();ledger.close();fs.rmSync(dir,{ recursive:true,force:true }); }
  };
}

function setupPreflight(item,suffix='01',evidenceIds=[]) {
  const orderInput={
    accountId:'market-hub:cn',initialCash:100000,currency:'CNY',clientOrderId:`workflow-risk-${suffix}`,
    market:'CN',symbol:'600000',side:'BUY',shares:100,lotSize:100,tickSize:0.01,
    tradeCurrency:'CNY',slippageModel:'research-zero-v0',feeModelVersion:'research-zero-v0',
    quote:{ price:10,currency:'CNY',capturedAt:item.now(),source:'mock',providerSymbol:'600000' }
  };
  const estimate=item.paper.estimateOrder(orderInput);
  const policy=item.ledger.createRiskPolicyVersion({
    idempotencyKey:`workflow-policy-${suffix}`,mode:'cn',policyName:`workflow-${suffix}`,policy:{ maxPositionBps:3000 }
  }).riskPolicy;
  const plan=item.ledger.createPlan({
    idempotencyKey:`workflow-plan-${suffix}`,mode:'cn',accountAlias:'market-hub:cn',market:'CN',symbol:'600000',side:'BUY',
    revision:{ thesis:'Atomic Decision preview',targetShares:100,currency:'CNY',maxSlippageBps:10,evidenceIds }
  });
  const preflight=item.ledger.createRiskPreflight({
    idempotencyKey:`workflow-risk-${suffix}`,planId:plan.id,planRevisionId:plan.revision.id,
    riskPolicyVersionId:policy.id,accountAlias:'market-hub:cn',accountEntityId:estimate.riskInput.accountEntityId,
    accountVersion:estimate.riskInput.accountVersion,valuationVersion:0,actionRole:'ENTRY',
    orderIntentSha256:estimate.riskInput.economicIntentSha256,status:'PASS',coverageBps:10000,
    equity:100000,cash:100000,projectedCash:99000,projectedExposureBps:100,projectedPositionBps:100,
    estimatedFee:0,estimatedSlippage:0,quotedAt:item.now(),expiresAt:item.now()+5000,
    result:{ paperOrderInput:orderInput },expectedPlanVersion:plan.plan.version
  });
  return { orderInput,plan,preflight };
}

test('workflow checkpoint uses CAS and rejects sensitive capability data',()=>{
  const item=fixture();
  try {
    const workflow=item.ledger.createWorkflowRun({
      idempotencyKey:'workflow-create-0001',actorId:'desktop-user',mode:'cn',checkpoint:{ selectedEvidenceIds:[] }
    }).workflow;
    const updated=item.ledger.checkpointWorkflowRun({
      idempotencyKey:'workflow-checkpoint-0001',workflowId:workflow.id,actorId:'desktop-user',
      expectedVersion:workflow.version,currentStage:'PLAN',checkpoint:{ draft:{ symbol:'600000' } }
    }).workflow;
    assert.equal(updated.version,1);
    assert.throws(()=>item.ledger.checkpointWorkflowRun({
      idempotencyKey:'workflow-checkpoint-0002',workflowId:workflow.id,actorId:'desktop-user',
      expectedVersion:updated.version,currentStage:'PREVIEW',checkpoint:{ confirmationToken:'secret' }
    }),(error)=>error.code==='SENSITIVE_DATA_REJECTED');
  } finally { item.close(); }
});

test('reopening a plan after workflow expiry creates a fresh run and preserves the old audit state',()=>{
  const item=fixture();try{
    const plan=item.ledger.createPlan({idempotencyKey:'expired-workflow-plan',mode:'cn',accountAlias:'market-hub:cn',market:'CN',symbol:'600000',side:'BUY',revision:{thesis:'恢复过期研究会话',targetShares:100,currency:'CNY',maxSlippageBps:20,evidenceIds:[]}});
    const previous=item.ledger.createWorkflowRun({idempotencyKey:'expired-workflow-first',actorId:'desktop-user',mode:'cn',planId:plan.id,expiresAt:item.now()+1000}).workflow;
    item.advance(1001);
    const current=item.ledger.createWorkflowRun({idempotencyKey:'expired-workflow-second',actorId:'desktop-user',mode:'cn',planId:plan.id}).workflow;
    assert.notEqual(current.id,previous.id);assert.equal(current.status,'ACTIVE');assert.equal(item.ledger.getWorkflowRun(previous.id).status,'EXPIRED');
    assert.equal(item.ledger.getPlan(plan.id).status,'DRAFT');
  }finally{item.close();}
});

test('atomic Paper preview and confirmation finish workflow commands in the caller-owned transaction',()=>{
  const item=fixture();
  try {
    const { orderInput,preflight }=setupPreflight(item,'atomic');
    const workflow=item.ledger.createWorkflowRun({
      idempotencyKey:'workflow-create-atomic',actorId:'desktop-user',mode:'cn',planId:preflight.plan.id
    }).workflow;
    const previewCommand=item.ledger.beginWorkflowCommand({
      workflowId:workflow.id,actorId:'desktop-user',commandId:'command-preview-atomic',
      commandType:'CREATE_PAPER_PREVIEW',idempotencyKey:'command-preview-key-atomic',
      targetId:preflight.id,request:{ riskPreflightId:preflight.id },planId:preflight.plan.id
    }).command;
    const preview=item.paper.previewDecisionOrder({
      ...orderInput,clientOrderId:'workflow-order-atomic',
      decisionPreparation:{
        workflowCommandId:previewCommand.id,riskPreflightId:preflight.id,
        expectedPlanVersion:preflight.plan.version,actor:'desktop-user'
      }
    });
    const completedPreview=item.ledger.getWorkflowCommand(previewCommand.id,'desktop-user');
    assert.equal(completedPreview.status,'SUCCEEDED');
    const execution=item.ledger.getExecution(completedPreview.executionId);
    assert.equal(execution.status,'PREVIEWED');
    const confirmCommand=item.ledger.beginWorkflowCommand({
      workflowId:workflow.id,actorId:'desktop-user',commandId:'command-confirm-atomic',
      commandType:'CONFIRM_EXECUTION',idempotencyKey:'command-confirm-key-atomic',
      targetId:execution.id,request:{ confirmationTokenSha256:'a'.repeat(64) },
      planId:preflight.plan.id,executionId:execution.id
    }).command;
    const order=item.paper.confirmDecisionOrder({
      confirmationToken:preview.confirmationToken,expectedAccountVersion:execution.expectedAccountVersion
    });
    assert.equal(order.executionOrigin,'DECISION');
    assert.equal(item.ledger.getWorkflowCommand(confirmCommand.id,'desktop-user').status,'SUCCEEDED');
    assert.equal(item.ledger.getExecution(execution.id).status,'BOUND');
    const next=item.paper.valueAccount(orderInput.accountId,{persist:true});
    assert.equal(next.valuationVersion,1);
    const replay=item.paper.confirmDecisionOrder({
      confirmationToken:preview.confirmationToken,expectedAccountVersion:execution.expectedAccountVersion
    });
    assert.equal(replay.id,order.id);
    assert.equal(replay.idempotencyReplayed,true);
    const verify=new Database(item.dbPath,{ readonly:true });
    const serialized=JSON.stringify(verify.prepare('SELECT * FROM decision_workflow_commands').all());
    assert.equal(serialized.includes(preview.confirmationToken),false);
    assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM decision_reservations').get().count,1);
    assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM paper_orders').get().count,1);
    verify.close();
  } finally { item.close(); }
});

test('fault after preview binding rolls Reservation, Execution, Paper confirmation and binding back together',()=>{
  const item=fixture({ failAfterBind:true });
  try {
    const { orderInput,preflight }=setupPreflight(item,'rollback');
    const workflow=item.ledger.createWorkflowRun({
      idempotencyKey:'workflow-create-rollback',actorId:'desktop-user',mode:'cn',planId:preflight.plan.id
    }).workflow;
    const command=item.ledger.beginWorkflowCommand({
      workflowId:workflow.id,actorId:'desktop-user',commandId:'command-preview-rollback',
      commandType:'CREATE_PAPER_PREVIEW',idempotencyKey:'command-preview-key-rollback',
      targetId:preflight.id,request:{ riskPreflightId:preflight.id },planId:preflight.plan.id
    }).command;
    assert.throws(()=>item.paper.previewDecisionOrder({
      ...orderInput,clientOrderId:'workflow-order-rollback',
      decisionPreparation:{ workflowCommandId:command.id,riskPreflightId:preflight.id,expectedPlanVersion:preflight.plan.version,actor:'desktop-user' }
    }),/fault after preview binding/);
    const verify=new Database(item.dbPath,{ readonly:true });
    for(const table of ['decision_reservations','decision_execution_links','decision_confirmation_bindings','paper_confirmations']) {
      assert.equal(verify.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,0,table);
    }
    assert.equal(verify.prepare('SELECT status FROM decision_workflow_commands WHERE id=?').get(command.id).status,'STARTED');
    assert.equal(verify.prepare('SELECT status FROM decision_plans WHERE id=?').get(preflight.plan.id).status,'RISK_PENDING');
    verify.close();
  } finally { item.close(); }
});

for(const change of ['policy','valuation']) {
  for(const stage of ['preview','confirm']) test(`superseded ${change} blocks atomic ${stage} without changing cash, orders or reservations`,()=>{
    const item=fixture();
    try {
      const suffix=`stale-${change}-${stage}`;
      const { orderInput,preflight }=setupPreflight(item,suffix);
      const run=item.ledger.createWorkflowRun({ idempotencyKey:`run-${suffix}`,actorId:'desktop-user',mode:'cn',planId:preflight.plan.id }).workflow;
      const command=item.ledger.beginWorkflowCommand({ workflowId:run.id,actorId:'desktop-user',commandId:`command-${suffix}`,commandType:'CREATE_PAPER_PREVIEW',idempotencyKey:`command-key-${suffix}`,targetId:preflight.id,request:{},planId:preflight.plan.id }).command;
      const makePreview=()=>item.paper.previewDecisionOrder({ ...orderInput,decisionPreparation:{ workflowCommandId:command.id,riskPreflightId:preflight.id,expectedPlanVersion:preflight.plan.version,actor:'desktop-user' } });
      const preview=stage==='confirm'?makePreview():null;
      if(change==='policy') {
        item.ledger.createRiskPolicyVersion({ idempotencyKey:`policy-new-${suffix}`,mode:'cn',policyName:`workflow-${suffix}`,policy:{ maxPositionBps:1000 } });
      } else {
        const valuation=item.paper.valueAccount(orderInput.accountId,{persist:true});
        assert.equal(valuation.accountVersion,preflight.riskPreflight.account_version);
        assert.equal(valuation.valuationVersion,preflight.riskPreflight.valuation_version+1);
      }
      const code=change==='policy'?'RISK_POLICY_STALE':'RISK_PREFLIGHT_STALE';
      if(stage==='preview') assert.throws(makePreview,{ code });
      else assert.throws(()=>item.paper.confirmDecisionOrder({ confirmationToken:preview.confirmationToken,expectedAccountVersion:0 }),{ code });
      const verify=new Database(item.dbPath,{ readonly:true });
      try {
        for(const table of ['paper_orders','paper_fills','paper_positions','decision_order_bindings']) {
          assert.equal(verify.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,0,table);
        }
        assert.equal(verify.prepare('SELECT cash_e6 FROM paper_accounts').get().cash_e6,100000*1000000);
        assert.equal(verify.prepare('SELECT available_e6 FROM paper_cash_balances').get().available_e6,100000*1000000);
        for(const table of ['paper_confirmations','decision_execution_links','decision_reservations']) {
          const expected=table==='decision_reservations'?'ACTIVE':'PREVIEWED';
          assert.deepEqual(verify.prepare(`SELECT status FROM ${table}`).pluck().all(),preview?[expected]:[],table);
        }
      } finally { verify.close(); }
    } finally { item.close(); }
  });
}

test('revoked evidence blocks BUY preview/confirmation atomically but never blocks a reducing EXIT',()=>{
  for(const stage of ['preview','confirm','exit']) {
    const item=fixture();
    try {
      const suffix=`evidence-${stage}`;
      const evidence=item.ledger.registerEvidence({ idempotencyKey:`ev-${suffix}`,mode:'cn',evidenceType:'RESEARCH',sourceKind:'MODEL',sourceRef:suffix,title:'未核验的研究观点',qualityStatus:'AI_UNVERIFIED',coverageBps:10000,capturedAt:item.now() });
      const { orderInput,preflight }=setupPreflight(item,suffix,[evidence.id]);
      const run=item.ledger.createWorkflowRun({ idempotencyKey:`run-${suffix}`,actorId:'desktop-user',mode:'cn',planId:preflight.plan.id }).workflow;
      function previewRisk(risk,input,key) {
        const command=item.ledger.beginWorkflowCommand({ workflowId:run.id,actorId:'desktop-user',commandId:`command-${key}`,commandType:'CREATE_PAPER_PREVIEW',idempotencyKey:`command-key-${key}`,targetId:risk.id,request:{},planId:risk.plan.id }).command;
        return item.paper.previewDecisionOrder({ ...input,decisionPreparation:{ workflowCommandId:command.id,riskPreflightId:risk.id,expectedPlanVersion:risk.plan.version,actor:'desktop-user' } });
      }
      const preview=stage==='preview'?null:previewRisk(preflight,orderInput,suffix);
      if(stage==='exit') item.paper.confirmDecisionOrder({ confirmationToken:preview.confirmationToken,expectedAccountVersion:0 });
      item.ledger.revokeEvidence({ evidenceId:evidence.id,expectedVersion:0,reason:'撤销来源',idempotencyKey:`revoke-${suffix}` });
      if(stage==='preview') assert.throws(()=>previewRisk(preflight,orderInput,suffix),{ code:'EVIDENCE_INACTIVE' });
      if(stage==='confirm') assert.throws(()=>item.paper.confirmDecisionOrder({ confirmationToken:preview.confirmationToken,expectedAccountVersion:0 }),{ code:'EVIDENCE_INACTIVE' });
      if(stage==='exit') {
        const input={ ...orderInput,side:'SELL',clientOrderId:'revoked-evidence-exit' };
        const estimate=item.paper.estimateOrder(input);
        const plan=item.ledger.getPlan(preflight.plan.id);
        const risk=item.ledger.createRiskPreflight({ idempotencyKey:'exit-revoked-risk',planId:plan.id,planRevisionId:plan.revisions[0].id,riskPolicyVersionId:preflight.riskPreflight.risk_policy_version_id,accountAlias:plan.accountAlias,accountEntityId:estimate.riskInput.accountEntityId,accountVersion:1,valuationVersion:0,actionRole:'EXIT',orderIntentSha256:estimate.riskInput.economicIntentSha256,status:'PASS',coverageBps:10000,equity:100000,cash:99000,projectedCash:100000,projectedExposureBps:0,projectedPositionBps:0,estimatedFee:0,estimatedSlippage:0,quotedAt:item.now(),expiresAt:item.now()+5000,result:{} });
        const sell=previewRisk(risk,input,'evidence-exit-sell');
        assert.equal(item.paper.confirmDecisionOrder({ confirmationToken:sell.confirmationToken,expectedAccountVersion:1 }).side,'SELL');
      }
      const verify=new Database(item.dbPath,{ readonly:true });
      try {
        assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM paper_orders').get().n,stage==='exit'?2:0);
        if(stage!=='exit') assert.equal(verify.prepare('SELECT cash_e6 FROM paper_accounts').get().cash_e6,100000*1000000);
      } finally { verify.close(); }
    } finally { item.close(); }
  }
});

test('recovery sweep expires a lost preview once and returns the plan to re-preflight',()=>{
  const item=fixture();
  try {
    const { orderInput,preflight }=setupPreflight(item,'recovery');
    const workflow=item.ledger.createWorkflowRun({
      idempotencyKey:'workflow-create-recovery',actorId:'desktop-user',mode:'cn',planId:preflight.plan.id
    }).workflow;
    const command=item.ledger.beginWorkflowCommand({
      workflowId:workflow.id,actorId:'desktop-user',commandId:'command-preview-recovery',
      commandType:'CREATE_PAPER_PREVIEW',idempotencyKey:'command-preview-key-recovery',
      targetId:preflight.id,request:{ riskPreflightId:preflight.id },planId:preflight.plan.id
    }).command;
    item.paper.previewDecisionOrder({
      ...orderInput,clientOrderId:'workflow-order-recovery',
      decisionPreparation:{ workflowCommandId:command.id,riskPreflightId:preflight.id,expectedPlanVersion:preflight.plan.version,actor:'desktop-user' }
    });
    const execution=item.ledger.getExecution(item.ledger.getWorkflowCommand(command.id,'desktop-user').executionId);
    item.advance(5001);
    const first=item.ledger.recoverDecisionOrphans({ limit:10,actor:'system-recovery' });
    const second=item.ledger.recoverDecisionOrphans({ limit:10,actor:'system-recovery' });
    assert.equal(first.recovered,1);
    assert.equal(second.recovered,0);
    assert.equal(item.ledger.getExecution(execution.id).status,'EXPIRED');
    assert.equal(item.ledger.getPlan(preflight.plan.id).status,'RISK_PENDING');
    const verify=new Database(item.dbPath,{ readonly:true });
    assert.equal(verify.prepare('SELECT status FROM decision_reservations WHERE id=?').get(execution.reservationId).status,'EXPIRED');
    assert.equal(verify.prepare("SELECT COUNT(*) AS count FROM decision_audit_events WHERE aggregate_id=? AND event_type='EXECUTION_EXPIRED'").get(execution.id).count,1);
    verify.close();
  } finally { item.close(); }
});

function workflowTabs(t) {
  const item=fixture();
  const bridge=createBridgeJobStore({ dbPath:path.join(item.dir,'bridge-tabs.db'),now:item.now });
  t.after(()=>{bridge.close();item.close();});
  const service=createDecisionWorkflow({
    decisionLedger:item.ledger,paperTrading:item.paper,bridgeJobStore:bridge,now:item.now,
    buildTrustedPaperOrderInput:async()=>{throw new Error('unexpected quote');},
    collectValuationInputs:async()=>({ quotes:[],fxQuotes:[] })
  });
  const actor={ id:'desktop-user',type:'USER',auth:'SESSION' };
  function tab(suffix) {
    const {preflight}=setupPreflight(item,suffix);
    const planId=preflight.plan.id;
    const workflowId=item.ledger.createWorkflowRun({
      idempotencyKey:`workflow-${suffix}`,actorId:actor.id,mode:'cn',planId
    }).workflow.id;
    const command=(type,targetId,expectedVersion,payload)=>service.executeCommand({
      actor,workflowId,type,targetId,expectedVersion,payload,
      commandId:`command-${type}-${suffix}`,idempotencyKey:`key-${type}-${suffix}`
    });
    return {
      planId,workflowId,
      snapshot:()=>service.getSnapshot({actor,workflowId,planId,mode:'cn'}).snapshot.selectedPlan,
      preview:async()=> (await command('CREATE_PAPER_PREVIEW',preflight.id,preflight.plan.version,{})).resource,
      confirm:(execution,confirmationToken)=>command('CONFIRM_EXECUTION',execution.id,execution.version,{confirmationToken})
    };
  }
  return {item,tab,service};
}

test('two Cockpit GETs never sweep another plan, its preview, command or audit trail',async t=>{
  const {item,tab,service}=workflowTabs(t);
  const selected=tab('read-only'),other=tab('stale-preview');
  const {execution}=await other.preview();
  const pending=item.ledger.beginWorkflowCommand({
    workflowId:other.workflowId,actorId:'desktop-user',commandType:'RUN_RISK_PREFLIGHT',
    commandId:'started-elsewhere',idempotencyKey:'pending-in-another-tab',planId:other.planId,
    targetId:other.planId,expiresAt:item.now()+3000
  }).command;
  item.advance(5001);
  const app=require('express')();
  require('../server/routes/decision').registerDecisionRoutes(app,{
    decisionLedger:item.ledger,paperTrading:item.paper,decisionWorkflow:service,
    quoteProvider:async()=>{throw new Error('unexpected quote');},mutationGuard:(_req,_res,next)=>next()
  });
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const db=new Database(item.dbPath,{readonly:true});
  try {
    const readState=()=>({
      execution:item.ledger.getExecution(execution.id).status,
      plan:item.ledger.getPlan(other.planId).status,
      command:item.ledger.getWorkflowCommand(pending.id).status,
      confirmation:db.prepare('SELECT status FROM paper_confirmations').pluck().get(),
      reservation:db.prepare('SELECT status FROM decision_reservations').pluck().get(),
      audit:db.prepare('SELECT COUNT(*) FROM decision_audit_events').pluck().get(),
      dataVersion:db.pragma('data_version',{simple:true})
    });
    const before=readState();
    for(let n=0;n<2;n++){
      const response=await fetch(`http://127.0.0.1:${server.address().port}/api/decision/cockpit?mode=cn&workflowId=${selected.workflowId}&planId=${selected.planId}`);
      assert.equal(response.status,200);
      assert.equal((await response.json()).data.snapshot.selectedPlan.id,selected.planId);
      assert.deepEqual(readState(),before);
    }
    assert.equal(service.sweepRecoverable().recovered,2);
    const after=readState();
    assert.equal(after.execution,'EXPIRED');assert.equal(after.command,'FAILED');
    assert.equal(after.plan,'RISK_PENDING');assert.equal(after.audit,before.audit+1);
  } finally {db.close();await new Promise(resolve=>server.close(resolve));}
});

for(const [errorCode,status] of [['PAPER_OUTCOME_UNKNOWN','OUTCOME_UNKNOWN'],['PAPER_ORDER_NOT_FOUND','RECONCILIATION_REQUIRED']]) {
  test(`sweeps preserve ${status} and its active reservation beyond preview expiry`,async t=>{
    const {item,tab,service}=workflowTabs(t);
    const plan=tab('manual-review');
    const {execution}=await plan.preview();
    item.ledger.reconcile({executionId:execution.id,expectedVersion:execution.version,errorCode,idempotencyKey:'unresolved-outcome'});
    const unresolved=item.ledger.getExecution(execution.id);
    assert.equal(unresolved.status,status);
    item.advance(5001);
    const db=new Database(item.dbPath,{readonly:true});
    try {
      const audits=db.prepare('SELECT COUNT(*) FROM decision_audit_events').pluck();
      const before=audits.get();
      for(let n=0;n<2;n++){
        assert.deepEqual(service.sweepRecoverable(),{recovered:0,items:[]});
        assert.deepEqual(item.ledger.getExecution(execution.id),unresolved);
        assert.equal(db.prepare('SELECT status FROM decision_reservations').pluck().get(),'ACTIVE');
        assert.equal(db.prepare('SELECT status FROM paper_confirmations').pluck().get(),'PREVIEWED');
        assert.equal(audits.get(),before);
        const snapshot=plan.snapshot();
        assert.equal(snapshot.status,'PREVIEWED');
        assert.ok(snapshot.allowedCommands.includes('RECONCILE_EXECUTION'));
        assert.ok(!snapshot.allowedCommands.includes('RUN_RISK_PREFLIGHT'));
      }
    } finally {db.close();}
  });
}

test('an unresolved addition locks its active plan, including other valid previews, but not other plans',async t=>{
  const {item,tab,service}=workflowTabs(t);
  const plan=tab('active-review');
  const first=await plan.preview();
  await plan.confirm(first.execution,first.preview.confirmationToken);
  item.advance(1);
  const active=item.ledger.getPlan(plan.planId),prior=active.riskPreflights[0];
  const input=prior.result.paperOrderInput,estimate=item.paper.estimateOrder(input);
  const add=key=>item.ledger.createRiskPreflight({
    idempotencyKey:key,planId:active.id,planRevisionId:prior.plan_revision_id,riskPolicyVersionId:prior.risk_policy_version_id,
    accountAlias:active.accountAlias,accountEntityId:prior.account_entity_id,accountVersion:estimate.riskInput.accountVersion,
    valuationVersion:0,actionRole:'ADD',orderIntentSha256:estimate.riskInput.economicIntentSha256,
    status:'PASS',coverageBps:10000,equity:100000,cash:99000,projectedCash:98000,projectedExposureBps:200,
    projectedPositionBps:200,estimatedFee:0,estimatedSlippage:0,quotedAt:item.now(),expiresAt:item.now()+5000,
    inputs:{snapshot:key},result:{paperOrderInput:input},expectedPlanVersion:active.version
  });
  const run=(commandId,type,targetId)=>service.executeCommand({
    actor:{id:'desktop-user',type:'USER',auth:'SESSION'},workflowId:plan.workflowId,
    commandId,type,targetId,expectedVersion:active.version,idempotencyKey:`key-${commandId}`,payload:{actionRole:'ADD'}
  });
  const risk=add('risk-add-first'),unused=add('risk-add-unused');
  const {execution}=(await run('preview-add','CREATE_PAPER_PREVIEW',risk.id)).resource;
  item.ledger.reconcile({executionId:execution.id,expectedVersion:execution.version,idempotencyKey:'unknown-add'});
  const snapshot=plan.snapshot();
  assert.equal(snapshot.status,'ACTIVE');
  assert.ok(snapshot.allowedCommands.includes('RECONCILE_EXECUTION'));
  assert.ok(!snapshot.allowedCommands.includes('RUN_RISK_PREFLIGHT'));
  await assert.rejects(run('retry-add','RUN_RISK_PREFLIGHT',active.id),{code:'PLAN_NOT_EXECUTABLE'});
  await assert.rejects(run('preview-other-risk','CREATE_PAPER_PREVIEW',unused.id),{code:'PLAN_NOT_EXECUTABLE'});
  assert.throws(()=>add('retry-preflight'),{code:'PLAN_NOT_EXECUTABLE'});
  assert.throws(()=>item.ledger.reservePreflight({riskPreflightId:unused.id,reservedCash:1000,expiresAt:item.now()+1000,idempotencyKey:'unused-reserve'}),{code:'PLAN_NOT_EXECUTABLE'});
  assert.equal((await tab('unrelated').preview()).execution.status,'PREVIEWED');
});

for(const replay of [false,true]) test(`cross-tab token cannot ${replay?'replay':'commit'} another execution at the same preview version`,async t=>{
  const {item,tab}=workflowTabs(t);
  const left=tab('tab-left'),right=tab('tab-right');
  const l=await left.preview(),r=await right.preview();
  assert.equal(l.execution.expectedAccountVersion,r.execution.expectedAccountVersion);
  assert.notEqual(l.execution.id,r.execution.id);
  if(replay) await right.confirm(r.execution,r.preview.confirmationToken);
  const before=item.paper.getSummary('market-hub:cn');
  await assert.rejects(left.confirm(l.execution,r.preview.confirmationToken),{code:'BINDING_MISMATCH'});
  assert.deepEqual(item.paper.getSummary('market-hub:cn'),before);
  assert.equal(item.ledger.getExecution(l.execution.id).status,'PREVIEWED');
  assert.equal(item.ledger.getExecution(r.execution.id).status,replay?'BOUND':'PREVIEWED');
  assert.equal(item.ledger.getWorkflowCommand('command-CONFIRM_EXECUTION-tab-left').status,'FAILED');
  const db=new Database(item.dbPath,{readonly:true});
  try {
    assert.equal(db.prepare("SELECT COUNT(*) FROM decision_reservations WHERE status='ACTIVE'").pluck().get(),replay?1:2);
    assert.equal(db.prepare('SELECT COUNT(*) FROM paper_fills').pluck().get(),replay?1:0);
  } finally { db.close(); }
});

test('a matching workflow read of an already bound order completes only its own command',async t=>{
  const {item,tab}=workflowTabs(t);
  const plan=tab('bound-workflow-replay');
  const {preview,execution}=await plan.preview();
  const original=item.paper.confirmDecisionOrder({
    confirmationToken:preview.confirmationToken,expectedExecutionId:execution.id
  });
  const bound=item.ledger.getExecution(execution.id);
  const read=await plan.confirm(bound,preview.confirmationToken);
  assert.equal(read.command.status,'SUCCEEDED');
  assert.equal(read.resource.order.id,original.id);
  assert.equal(read.resource.order.idempotencyReplayed,true);
  assert.equal(item.paper.getSummary('market-hub:cn').orders.length,1);
  assert.equal(plan.snapshot().riskPreflights[0].effectiveStatus,'ACCOUNT_STALE');
});

test('a named workflow command must be active for this execution before Paper may commit',async t=>{
  const {item,tab}=workflowTabs(t);
  const plan=tab('missing-confirm-command');
  const {preview,execution}=await plan.preview();
  assert.throws(()=>item.paper.confirmDecisionOrder({
    confirmationToken:preview.confirmationToken,expectedExecutionId:execution.id,
    workflowCommandId:'command-not-started'
  }),{code:'BINDING_MISMATCH'});
  assert.equal(item.ledger.getExecution(execution.id).status,'PREVIEWED');
  assert.deepEqual(item.paper.getSummary('market-hub:cn').orders,[]);
  assert.equal((await plan.confirm(execution,preview.confirmationToken)).command.status,'SUCCEEDED');
});

for(const previewed of [false,true]) test(`a persisted revaluation disables ${previewed?'confirmation':'preview'} in the snapshot`,async t=>{
  const {item,tab}=workflowTabs(t);
  const plan=tab('snapshot-valuation');
  if(previewed) await plan.preview();
  const action=previewed?'CONFIRM_EXECUTION':'CREATE_PAPER_PREVIEW';
  assert.ok(plan.snapshot().allowedCommands.includes(action));
  item.paper.valueAccount('market-hub:cn',{persist:true});
  const snapshot=plan.snapshot();
  assert.equal(snapshot.riskPreflights[0].status,'PASS');
  assert.equal(snapshot.riskPreflights[0].effectiveStatus,'VALUATION_STALE');
  assert.ok(!snapshot.allowedCommands.includes(action));
  assert.ok(snapshot.allowedCommands.includes(previewed?'RELEASE_STALE_EXECUTION':'RUN_RISK_PREFLIGHT'));
});

test('a failed confirmation command is reconcile-only and never resubmits on idempotent replay',async()=>{
  const item=fixture();
  const bridge=createBridgeJobStore({ dbPath:path.join(item.dir,'bridge-reconcile-only.db'),now:item.now });
  try {
    const { preflight }=setupPreflight(item,'reconcile-only');
    const service=createDecisionWorkflow({
      decisionLedger:item.ledger,paperTrading:item.paper,bridgeJobStore:bridge,now:item.now,
      buildTrustedPaperOrderInput:async()=>{ throw new Error('not used'); },
      collectValuationInputs:async()=>({ quotes:[],fxQuotes:[] })
    });
    const actor={ id:'desktop-user',type:'USER',auth:'SESSION',scopes:[] };
    const run=item.ledger.createWorkflowRun({
      idempotencyKey:'workflow-create-reconcile-only',actorId:actor.id,mode:'cn',planId:preflight.plan.id
    }).workflow;
    const preview=await service.executeCommand({
      actor,workflowId:run.id,commandId:'command-preview-reconcile-only',type:'CREATE_PAPER_PREVIEW',
      targetId:preflight.id,expectedVersion:preflight.plan.version,
      idempotencyKey:'command-preview-key-reconcile-only',payload:{}
    });
    const confirmation={
      actor,workflowId:run.id,commandId:'command-confirm-reconcile-only',type:'CONFIRM_EXECUTION',
      targetId:preview.resource.execution.id,expectedVersion:preview.resource.execution.version,
      idempotencyKey:'command-confirm-key-reconcile-only',payload:{ confirmationToken:preview.resource.preview.confirmationToken }
    };
    item.advance(5001);
    await assert.rejects(()=>service.executeCommand(confirmation),(error)=>error.code==='CONFIRMATION_EXPIRED');
    await assert.rejects(()=>service.executeCommand(confirmation),(error)=>error.code==='COMMAND_OUTCOME_UNKNOWN' && error.remediation==='RECONCILE_EXECUTION');
    assert.equal(item.paper.getSummary('market-hub:cn').orders.length,0);
    assert.equal(item.ledger.getWorkflowCommand(confirmation.commandId,actor.id).attemptCount,1);
  } finally {
    bridge.close();
    item.close();
  }
});

test('DecisionWorkflow drives create-plan, risk, atomic preview, confirm and snapshot as one command surface',async()=>{
  const item=fixture();
  const bridge=createBridgeJobStore({ dbPath:path.join(item.dir,'bridge.db'),now:item.now });
  try {
    const workflow=createDecisionWorkflow({
      decisionLedger:item.ledger,paperTrading:item.paper,bridgeJobStore:bridge,now:item.now,
      quoteProvider:async()=>({}),fxProvider:async()=>null,instrumentProvider:()=>({}),initialCashProvider:()=>100000,
      buildTrustedPaperOrderInput:async(input)=>({
        accountId:`market-hub:${input.mode}`,initialCash:100000,currency:'CNY',clientOrderId:input.clientOrderId,
        market:'CN',symbol:input.symbol,side:input.side,shares:input.shares,
        ...(Number(input.budget)>0?{ budget:input.budget }:{}),
        lotSize:100,tickSize:0.01,tradeCurrency:'CNY',slippageModel:'research-zero-v0',feeModelVersion:'research-zero-v0',
        quote:{ price:10,currency:'CNY',capturedAt:item.now(),source:'workflow-test',providerSymbol:input.symbol }
      }),
      collectValuationInputs:async()=>({ quotes:[],fxQuotes:[] })
    });
    const actor={ id:'desktop-user',type:'USER',auth:'SESSION',scopes:[] };
    const run=item.ledger.createWorkflowRun({
      idempotencyKey:'workflow-surface-create',actorId:actor.id,mode:'cn'
    }).workflow;
    const created=await workflow.executeCommand({
      actor,workflowId:run.id,commandId:'command-create-plan-surface',type:'CREATE_PLAN',
      idempotencyKey:'command-create-plan-key',payload:{
        mode:'cn',accountAlias:'market-hub:cn',market:'CN',symbol:'600000',side:'BUY',
        revision:{ thesis:'Cockpit command surface',targetShares:100,currency:'CNY',stopPrice:9,maxSlippageBps:20,evidenceIds:[] }
      }
    });
    assert.equal(created.command.status,'SUCCEEDED');
    const plan=created.resource.plan;
    const risk=await workflow.executeCommand({
      actor,workflowId:run.id,commandId:'command-risk-surface',type:'RUN_RISK_PREFLIGHT',
      targetId:plan.id,expectedVersion:plan.version,idempotencyKey:'command-risk-surface-key',
      payload:{ actionRole:'ENTRY',shares:100 }
    });
    assert.equal(risk.resource.riskPreflight.status,'PASS');
    const preview=await workflow.executeCommand({
      actor,workflowId:run.id,commandId:'command-preview-surface',type:'CREATE_PAPER_PREVIEW',
      targetId:risk.resource.id,expectedVersion:risk.resource.plan.version,
      idempotencyKey:'command-preview-surface-key',payload:{}
    });
    assert.ok(preview.resource.preview.confirmationToken);
    assert.equal(preview.resource.execution.status,'PREVIEWED');
    const confirmed=await workflow.executeCommand({
      actor,workflowId:run.id,commandId:'command-confirm-surface',type:'CONFIRM_EXECUTION',
      targetId:preview.resource.execution.id,expectedVersion:preview.resource.execution.version,
      idempotencyKey:'command-confirm-surface-key',payload:{ confirmationToken:preview.resource.preview.confirmationToken }
    });
    assert.equal(confirmed.resource.execution.status,'BOUND');
    const snapshot=workflow.getSnapshot({ actor,mode:'cn',workflowId:run.id,planId:plan.id });
    assert.equal(snapshot.snapshot.selectedPlan.status,'ACTIVE');
    assert.equal(snapshot.snapshot.selectedPlan.allowedCommands.includes('RUN_RISK_PREFLIGHT'),true);
    await assert.rejects(()=>workflow.executeCommand({
      actor:{ id:'local-api-user',type:'USER',auth:'BEARER',scopes:['decision:read'] },
      workflowId:run.id,commandId:'command-bearer-preview',type:'CREATE_PAPER_PREVIEW',
      targetId:risk.resource.id,expectedVersion:risk.resource.plan.version,
      idempotencyKey:'command-bearer-preview-key',payload:{}
    }),(error)=>error.code==='INTERACTIVE_SESSION_REQUIRED');
  } finally {
    bridge.close();
    item.close();
  }
});
