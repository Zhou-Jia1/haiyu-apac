'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const {
  createDecisionLedger,
  createDecisionTransactionParticipant
} = require('../lib/decision-ledger');
const { createPaperTrading } = require('../lib/paper-trading');

function fixture() {
  let clock = 1_800_000_000_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'decision-ledger-'));
  const dbPath = path.join(dir,'paper.db');
  const ledger = createDecisionLedger({ dbPath,now:()=>clock });
  return {
    ledger,dbPath,now:()=>clock,advance:(ms)=>{clock+=ms;},
    close() { ledger.close(); fs.rmSync(dir,{ recursive:true,force:true }); }
  };
}

function registerEvidence(item,key='evidence-key-0001') {
  return item.ledger.registerEvidence({
    idempotencyKey:key,mode:'cn',evidenceType:'BACKTEST',sourceKind:'BRIDGE',
    sourceRef:'bridge-job-001',title:'样本外验证',summary:'滚动样本稳定',
    qualityStatus:'FRESH',coverageBps:10000,capturedAt:item.now(),payload:{ score:82 }
  });
}

function approvedStrategy(item,evidenceId) {
  const created=item.ledger.createStrategy({ idempotencyKey:'strategy-key-0001',mode:'cn',name:'趋势策略',description:'决策闭环测试' });
  const version=item.ledger.createStrategyVersion({
    idempotencyKey:'strategy-version-key-0001',strategyId:created.id,expectedVersion:created.strategy.version,
    parameters:{ fast:5,slow:20 },datasetAsOf:item.now(),validationReport:{ pass:true },evidenceIds:[evidenceId]
  });
  let current=version.strategy;
  for(const [index,toState] of ['VALIDATING','VALIDATED','PAPER_OBSERVING'].entries()) {
    current=item.ledger.transitionStrategy({
      idempotencyKey:`strategy-transition-000${index+1}`,strategyId:created.id,
      expectedVersion:current.version,toState,reason:`transition to ${toState}`
    }).strategy;
  }
  return { strategy:current,strategyVersion:version.strategyVersion };
}

function riskPolicy(item) {
  return item.ledger.createRiskPolicyVersion({
    idempotencyKey:'risk-policy-key-0001',mode:'cn',policyName:'balanced',
    policy:{ maxPositionBps:3000,maxExposureBps:8000 }
  }).riskPolicy;
}

test('decision ledger migration, append-only records and idempotency are strict', () => {
  const item=fixture();
  try {
    const first=registerEvidence(item);
    const replay=registerEvidence(item);
    assert.equal(replay.id,first.id);
    assert.equal(replay.idempotencyReplayed,true);
    assert.throws(
      () => item.ledger.registerEvidence({
        idempotencyKey:'evidence-key-0001',mode:'cn',evidenceType:'NEWS',sourceKind:'USER',
        sourceRef:'different',title:'conflict',qualityStatus:'FRESH',coverageBps:10000,capturedAt:item.now()
      }),
      (error)=>error.code==='IDEMPOTENCY_CONFLICT'
    );
    const strategy=approvedStrategy(item,first.id);
    const verify=new Database(item.dbPath);
    assert.equal(verify.pragma('journal_mode',{ simple:true }).toLowerCase(),'wal');
    assert.equal(verify.pragma('foreign_keys',{ simple:true }),1);
    assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM decision_schema_migrations').get().count,4);
    assert.deepEqual(
      verify.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('decision_workflow_runs','decision_workflow_commands','decision_evidence_promotions') ORDER BY name`).all().map((row)=>row.name),
      ['decision_evidence_promotions','decision_workflow_commands','decision_workflow_runs']
    );
    const recoveryIndexes=new Set(verify.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'ix_decision_%'`).all().map((row)=>row.name));
    for(const name of ['ix_decision_reservation_expiry_active','ix_decision_execution_preview_expiry','ix_decision_plan_expiry_live','ix_decision_idempotency_expiry','ix_decision_evidence_validity']) assert.equal(recoveryIndexes.has(name),true,name);
    assert.deepEqual(verify.pragma('foreign_key_check'),[]);
    assert.equal(verify.pragma('quick_check',{ simple:true }),'ok');
    assert.throws(
      () => verify.prepare('UPDATE decision_evidence SET title=? WHERE id=?').run('tamper',first.id),
      /IMMUTABLE_EVIDENCE/
    );
    verify.prepare('UPDATE decision_evidence SET revoked_at=?,version=version+1 WHERE id=?').run(item.now(),first.id);
    assert.throws(
      () => verify.prepare('UPDATE decision_evidence SET revoked_at=?,version=version+1 WHERE id=?').run(item.now()+1,first.id),
      /IMMUTABLE_EVIDENCE/
    );
    assert.throws(
      () => verify.prepare('DELETE FROM decision_evidence WHERE id=?').run(first.id),
      /IMMUTABLE_EVIDENCE/
    );
    assert.throws(
      () => verify.prepare('UPDATE decision_strategy_versions SET formula_text=? WHERE id=?').run('tamper',strategy.strategyVersion.id),
      /IMMUTABLE_STRATEGY_VERSION/
    );
    assert.throws(
      () => verify.prepare('DELETE FROM decision_audit_events').run(),
      /APPEND_ONLY_AUDIT/
    );
    assert.ok(verify.prepare('SELECT COUNT(*) AS count FROM decision_audit_events').get().count>=5);
    verify.close();
  } finally { item.close(); }
});

test('plan revisions use CAS and invalidate an existing reservation', () => {
  const item=fixture();
  try {
    const evidence=registerEvidence(item);
    const { strategyVersion }=approvedStrategy(item,evidence.id);
    const policy=riskPolicy(item);
    const plan=item.ledger.createPlan({
      idempotencyKey:'plan-key-0001',mode:'cn',accountAlias:'market-hub:cn',market:'CN',
      symbol:'600000',side:'BUY',strategyVersionId:strategyVersion.id,
      revision:{ thesis:'初始观点',targetShares:100,currency:'CNY',maxSlippageBps:20,evidenceIds:[evidence.id] }
    });
    const preflight=item.ledger.createRiskPreflight({
      idempotencyKey:'preflight-key-0001',planId:plan.id,planRevisionId:plan.revision.id,
      riskPolicyVersionId:policy.id,accountAlias:'market-hub:cn',accountEntityId:'market-hub:cn@account-1',
      accountVersion:0,valuationVersion:1,actionRole:'ENTRY',orderIntentSha256:'a'.repeat(64),status:'PASS',coverageBps:10000,equity:100000,cash:100000,
      projectedCash:99000,projectedExposureBps:100,projectedPositionBps:100,
      estimatedFee:5,estimatedSlippage:1,quotedAt:item.now(),expiresAt:item.now()+5000,
      result:{ warnings:[] },expectedPlanVersion:plan.plan.version
    });
    const reservation=item.ledger.reservePreflight({
      idempotencyKey:'reservation-key-0001',riskPreflightId:preflight.id,
      reservedCash:1005,reservedPositionShares:0,expiresAt:item.now()+4000
    });
    assert.equal(reservation.plan.status,'READY');
    assert.throws(
      () => item.ledger.reservePreflight({
        idempotencyKey:'reservation-key-duplicate',riskPreflightId:preflight.id,
        reservedCash:1005,reservedPositionShares:0,expiresAt:item.now()+4000
      }),
      (error)=>error.code==='RISK_PREFLIGHT_STALE'
    );
    const revised=item.ledger.addPlanRevision({
      idempotencyKey:'plan-revision-key-0001',planId:plan.id,expectedVersion:reservation.plan.version,
      revision:{ thesis:'降低预算',targetShares:50,currency:'CNY',maxSlippageBps:10,evidenceIds:[evidence.id],changeReason:'风险下降' }
    });
    assert.equal(revised.plan.status,'DRAFT');
    const verify=new Database(item.dbPath,{ readonly:true });
    assert.equal(verify.prepare('SELECT status FROM decision_reservations WHERE id=?').get(reservation.id).status,'RELEASED');
    verify.close();
    assert.throws(
      () => item.ledger.addPlanRevision({
        idempotencyKey:'plan-revision-key-0002',planId:plan.id,expectedVersion:reservation.plan.version,
        revision:{ thesis:'stale',targetShares:10,currency:'CNY',maxSlippageBps:10,evidenceIds:[evidence.id] }
      }),
      (error)=>error.code==='VERSION_CONFLICT'
    );
    assert.throws(
      () => item.ledger.createPlan({
        idempotencyKey:'short-plan-not-supported',mode:'cn',accountAlias:'market-hub:cn',market:'CN',symbol:'600001',side:'SELL',
        revision:{ thesis:'unsupported short',targetShares:100,currency:'CNY',maxSlippageBps:10,evidenceIds:[] }
      }),
      (error)=>error.code==='INVALID_ARGUMENT'
    );
  } finally { item.close(); }
});

test('risk preflight idempotency replays the first snapshot when refreshed market data changes', () => {
  const item=fixture();
  try {
    const evidence=registerEvidence(item);
    const policy=riskPolicy(item);
    const plan=item.ledger.createPlan({
      idempotencyKey:'preflight-replay-plan',mode:'cn',accountAlias:'market-hub:cn',market:'CN',symbol:'600000',side:'BUY',
      revision:{ thesis:'风险预演幂等',targetShares:100,currency:'CNY',maxSlippageBps:10,evidenceIds:[evidence.id] }
    });
    const base={
      idempotencyKey:'preflight-replay-key',idempotencyRequest:{ planId:plan.id,expectedPlanVersion:plan.plan.version,actionRole:'ENTRY',shares:100 },
      planId:plan.id,planRevisionId:plan.revision.id,riskPolicyVersionId:policy.id,
      accountAlias:'market-hub:cn',accountEntityId:'market-hub:cn@replay',accountVersion:0,valuationVersion:1,
      actionRole:'ENTRY',orderIntentSha256:'b'.repeat(64),status:'PASS',coverageBps:10000,
      cash:100000,projectedCash:99000,projectedExposureBps:100,projectedPositionBps:100,
      estimatedFee:1,estimatedSlippage:1,quotedAt:item.now(),expiresAt:item.now()+5000,result:{ allowed:true }
    };
    const first=item.ledger.createRiskPreflight({ ...base,equity:100000 });
    const replay=item.ledger.createRiskPreflight({ ...base,equity:100100,quotedAt:item.now()+10 });
    assert.equal(replay.id,first.id);
    assert.equal(replay.idempotencyReplayed,true);
    assert.equal(replay.riskPreflight.equity_e6,100000000000);
  } finally { item.close(); }
});

test('Paper decision participant binds preview, confirmation, order and episode in the same transaction', () => {
  const item=fixture();
  let paper;
  try {
    paper=createPaperTrading({
      dbPath:item.dbPath,now:item.now,maxQuoteAgeMs:5000,
      decisionParticipant:item.ledger.createPaperParticipant()
    });
    const orderInput={
      accountId:'market-hub:cn',initialCash:100000,currency:'CNY',clientOrderId:'decision-order-0001',
      market:'CN',symbol:'600000',side:'BUY',shares:100,lotSize:100,tickSize:0.01,
      tradeCurrency:'CNY',slippageModel:'research-zero-v0',feeModelVersion:'research-zero-v0',
      quote:{ price:10,currency:'CNY',capturedAt:item.now(),source:'mock',providerSymbol:'600000' }
    };
    const estimate=paper.estimateOrder(orderInput);
    const evidence=registerEvidence(item);
    const { strategyVersion }=approvedStrategy(item,evidence.id);
    const policy=riskPolicy(item);
    const plan=item.ledger.createPlan({
      idempotencyKey:'decision-plan-0001',mode:'cn',accountAlias:'market-hub:cn',market:'CN',symbol:'600000',
      side:'BUY',strategyVersionId:strategyVersion.id,
      revision:{ thesis:'趋势突破',targetShares:100,currency:'CNY',maxSlippageBps:10,evidenceIds:[evidence.id] }
    });
    const preflight=item.ledger.createRiskPreflight({
      idempotencyKey:'decision-risk-0001',planId:plan.id,planRevisionId:plan.revision.id,
      riskPolicyVersionId:policy.id,accountAlias:'market-hub:cn',
      accountEntityId:estimate.riskInput.accountEntityId,accountVersion:estimate.riskInput.accountVersion,
      valuationVersion:0,actionRole:'ENTRY',orderIntentSha256:estimate.riskInput.economicIntentSha256,
      status:'PASS',coverageBps:10000,equity:100000,cash:100000,
      projectedCash:99000,projectedExposureBps:100,projectedPositionBps:100,
      estimatedFee:0,estimatedSlippage:0,quotedAt:item.now(),expiresAt:item.now()+5000,
      result:{ allowed:true },expectedPlanVersion:plan.plan.version
    });
    const reservation=item.ledger.reservePreflight({
      idempotencyKey:'decision-reservation-0001',riskPreflightId:preflight.id,
      reservedCash:1000,reservedPositionShares:0,expiresAt:item.now()+5000
    });
    const intent=item.ledger.createExecutionIntent({
      idempotencyKey:'decision-intent-0001',planId:plan.id,planRevisionId:plan.revision.id,
      riskPreflightId:preflight.id,reservationId:reservation.id,accountAlias:'market-hub:cn',
      accountEntityId:estimate.riskInput.accountEntityId,expectedAccountVersion:estimate.riskInput.accountVersion,
      clientOrderId:orderInput.clientOrderId,side:'BUY',requestedShares:100,
      paperRequest:{ market:'CN',symbol:'600000',side:'BUY',shares:100 },
      intentSha256:estimate.riskInput.economicIntentSha256
    });
    const context={
      executionId:intent.id,planId:plan.id,planRevisionId:plan.revision.id,
      strategyVersionId:strategyVersion.id,riskPreflightId:preflight.id,
      actionRole:'ENTRY',intentSha256:estimate.riskInput.economicIntentSha256
    };
    assert.equal(item.ledger.getRiskPreflight(preflight.id).action_role,'ENTRY');
    assert.equal(item.ledger.getRiskPolicyVersion(policy.id).id,policy.id);
    assert.equal(item.ledger.getLatestRiskPolicy('cn','balanced').id,policy.id);
    assert.throws(
      () => paper.previewDecisionOrder({ ...orderInput,decisionContext:{ ...context,actionRole:'ADD' } }),
      (error)=>error.code==='BINDING_MISMATCH'
    );
    const preview=paper.previewDecisionOrder({ ...orderInput,decisionContext:context });
    assert.equal(item.ledger.getExecution(intent.id).status,'PREVIEWED');
    assert.throws(
      () => paper.confirmOrder(preview.confirmationToken),
      (error)=>error.code==='BINDING_MISMATCH'
    );
    const order=paper.confirmDecisionOrder({
      confirmationToken:preview.confirmationToken,
      expectedAccountVersion:preview.order.accountVersion
    });
    assert.equal(order.status,'FILLED');
    const execution=item.ledger.getExecution(intent.id);
    assert.equal(execution.status,'BOUND');
    assert.equal(execution.orderBindings[0].paper_order_id,order.id);
    assert.equal(item.ledger.getPlan(plan.id).status,'ACTIVE');
    const replay=paper.confirmDecisionOrder(preview.confirmationToken);
    assert.equal(replay.id,order.id);
    assert.equal(replay.idempotencyReplayed,true);
    const exitInput={ ...orderInput,clientOrderId:'decision-order-exit-0001',side:'SELL',shares:100 };
    const exitEstimate=paper.estimateOrder(exitInput);
    const activePlan=item.ledger.getPlan(plan.id);
    const exitPreflight=item.ledger.createRiskPreflight({
      idempotencyKey:'decision-risk-exit-0001',planId:plan.id,planRevisionId:plan.revision.id,
      riskPolicyVersionId:policy.id,accountAlias:'market-hub:cn',
      accountEntityId:exitEstimate.riskInput.accountEntityId,accountVersion:exitEstimate.riskInput.accountVersion,
      valuationVersion:0,actionRole:'EXIT',orderIntentSha256:exitEstimate.riskInput.economicIntentSha256,
      status:'PASS',coverageBps:10000,equity:100000,cash:99000,projectedCash:100000,
      projectedExposureBps:0,projectedPositionBps:0,estimatedFee:0,estimatedSlippage:0,
      quotedAt:item.now(),expiresAt:item.now()+5000,result:{ allowed:true },expectedPlanVersion:activePlan.version
    });
    const exitReservation=item.ledger.reservePreflight({
      idempotencyKey:'decision-reservation-exit-0001',riskPreflightId:exitPreflight.id,
      reservedCash:0,reservedPositionShares:100,expiresAt:item.now()+5000
    });
    const exitIntent=item.ledger.createExecutionIntent({
      idempotencyKey:'decision-intent-exit-0001',planId:plan.id,planRevisionId:plan.revision.id,
      riskPreflightId:exitPreflight.id,reservationId:exitReservation.id,accountAlias:'market-hub:cn',
      accountEntityId:exitEstimate.riskInput.accountEntityId,expectedAccountVersion:exitEstimate.riskInput.accountVersion,
      clientOrderId:exitInput.clientOrderId,side:'SELL',requestedShares:100,
      paperRequest:{ market:'CN',symbol:'600000',side:'SELL',shares:100 },
      intentSha256:exitEstimate.riskInput.economicIntentSha256
    });
    const exitContext={
      executionId:exitIntent.id,planId:plan.id,planRevisionId:plan.revision.id,
      strategyVersionId:strategyVersion.id,riskPreflightId:exitPreflight.id,
      actionRole:'EXIT',intentSha256:exitEstimate.riskInput.economicIntentSha256
    };
    const exitPreview=paper.previewDecisionOrder({ ...exitInput,decisionContext:exitContext });
    assert.equal(item.ledger.getPlan(plan.id).status,'ACTIVE');
    const exitOrder=paper.confirmDecisionOrder({ confirmationToken:exitPreview.confirmationToken,expectedAccountVersion:exitPreview.order.accountVersion });
    assert.equal(exitOrder.status,'FILLED');
    assert.equal(item.ledger.getExecution(exitIntent.id).status,'BOUND');
    const verify=new Database(item.dbPath,{ readonly:true });
    const episode=verify.prepare('SELECT * FROM decision_position_episodes WHERE plan_id=?').get(plan.id);
    assert.equal(episode.status,'CLOSED');
    assert.equal(episode.net_shares,0);
    assert.equal(verify.prepare('SELECT status FROM decision_reservations WHERE id=?').get(reservation.id).status,'CONSUMED');
    verify.close();
  } finally { paper?.close(); item.close(); }
});

test('reviews are immutable revisions and weekly analytics derive from closed facts', () => {
  const item=fixture();
  try {
    const evidence=registerEvidence(item);
    const plan=item.ledger.createPlan({
      idempotencyKey:'review-plan-0001',mode:'cn',accountAlias:'market-hub:cn',market:'CN',symbol:'000001',side:'BUY',
      revision:{ thesis:'复盘计划',targetShares:100,currency:'CNY',maxSlippageBps:10,evidenceIds:[evidence.id] }
    });
    let state=plan.plan;
    for(const [index,toState] of ['RISK_PENDING','READY','PREVIEWED','ACTIVE','COMPLETED'].entries()) {
      state=item.ledger.transitionPlan({
        idempotencyKey:`review-plan-transition-${index+1}`.padEnd(16,'0'),planId:plan.id,
        expectedVersion:state.version,toState,reason:'test lifecycle'
      }).plan;
    }
    const review=item.ledger.createCloseReview({
      idempotencyKey:'review-create-0001',planId:plan.id,accountEntityId:'market-hub:cn@account-1',
      accountVersion:2,valuationVersion:3
    });
    const revision=item.ledger.addReviewRevision({
      idempotencyKey:'review-revision-0001',reviewId:review.id,expectedVersion:review.review.version,
      summary:'执行符合计划',lessons:'保持风险预算'
    });
    const closed=item.ledger.finalizeReview({
      idempotencyKey:'review-finalize-0001',reviewId:review.id,expectedVersion:revision.review.version,
      outcome:'WIN',realizedPnl:120,fees:5,slippage:2,holdingMs:3600000,
      accountVersion:2,valuationVersion:3,calculation:{ paperOrderIds:['order-1'] },
      attributions:[{ dimension:'SIGNAL',effect:'POSITIVE',contribution:100,confidenceBps:9000,detail:'趋势信号有效',evidenceId:evidence.id }]
    });
    assert.equal(closed.review.status,'CLOSED');
    assert.equal(closed.plan.status,'CLOSED');
    const analytics=item.ledger.getWeeklyAnalytics({ mode:'cn',endAt:item.now()+1 });
    assert.equal(analytics.closedCount,1);
    assert.equal(analytics.wins,1);
    assert.equal(analytics.winRateBps,10000);
    assert.equal(analytics.realizedPnlE6,120000000);
    assert.equal(analytics.dimensions[0].dimension,'SIGNAL');
    const verify=new Database(item.dbPath);
    assert.throws(
      () => verify.prepare('UPDATE decision_review_revisions SET summary=? WHERE id=?').run('tamper',revision.id),
      /IMMUTABLE_REVIEW_REVISION/
    );
    verify.close();
  } finally { item.close(); }
});

test('low-coupling participant refuses calls outside a caller-owned transaction', () => {
  const item=fixture();
  try {
    const db=new Database(item.dbPath);
    const participant=createDecisionTransactionParticipant(db,{ now:item.now });
    assert.throws(
      () => participant.bindOrder({}),
      (error)=>error.code==='TRANSACTION_REQUIRED'
    );
    db.close();
  } finally { item.close(); }
});

test('Paper confirmation rolls back cash, order, reservation and audit when decision binding fails', () => {
  const item=fixture();
  let paper;
  try {
    const participant=item.ledger.createPaperParticipant();
    paper=createPaperTrading({
      dbPath:item.dbPath,now:item.now,maxQuoteAgeMs:5000,
      decisionParticipant:{
        ...participant,
        afterConfirm(args) {
          participant.afterConfirm(args);
          throw Object.assign(new Error('injected decision audit failure'),{ code:'INJECTED_FAILURE' });
        }
      }
    });
    const orderInput={
      accountId:'market-hub:cn',initialCash:100000,currency:'CNY',clientOrderId:'decision-rollback-0001',
      market:'CN',symbol:'600000',side:'BUY',shares:100,lotSize:100,tickSize:0.01,
      tradeCurrency:'CNY',slippageModel:'research-zero-v0',feeModelVersion:'research-zero-v0',
      quote:{ price:10,currency:'CNY',capturedAt:item.now(),source:'mock',providerSymbol:'600000' }
    };
    const estimate=paper.estimateOrder(orderInput);
    const policy=riskPolicy(item);
    const plan=item.ledger.createPlan({
      idempotencyKey:'rollback-plan-0001',mode:'cn',accountAlias:'market-hub:cn',market:'CN',symbol:'600000',side:'BUY',
      revision:{ thesis:'原子回滚',targetShares:100,currency:'CNY',stopPrice:9,maxSlippageBps:10,evidenceIds:[] }
    });
    const preflight=item.ledger.createRiskPreflight({
      idempotencyKey:'rollback-risk-0001',planId:plan.id,planRevisionId:plan.revision.id,
      riskPolicyVersionId:policy.id,accountAlias:'market-hub:cn',accountEntityId:estimate.riskInput.accountEntityId,
      accountVersion:0,valuationVersion:0,actionRole:'ENTRY',orderIntentSha256:estimate.riskInput.economicIntentSha256,
      status:'PASS',coverageBps:10000,equity:100000,cash:100000,projectedCash:99000,
      projectedExposureBps:100,projectedPositionBps:100,estimatedFee:0,estimatedSlippage:0,
      quotedAt:item.now(),expiresAt:item.now()+5000,result:{ allowed:true },expectedPlanVersion:plan.plan.version
    });
    const reservation=item.ledger.reservePreflight({
      idempotencyKey:'rollback-reservation-0001',riskPreflightId:preflight.id,reservedCash:1000,
      reservedPositionShares:0,expiresAt:item.now()+5000
    });
    const intent=item.ledger.createExecutionIntent({
      idempotencyKey:'rollback-intent-0001',planId:plan.id,planRevisionId:plan.revision.id,
      riskPreflightId:preflight.id,reservationId:reservation.id,accountAlias:'market-hub:cn',
      accountEntityId:estimate.riskInput.accountEntityId,expectedAccountVersion:0,
      clientOrderId:orderInput.clientOrderId,side:'BUY',requestedShares:100,
      paperRequest:{ market:'CN',symbol:'600000',side:'BUY',shares:100 },intentSha256:estimate.riskInput.economicIntentSha256
    });
    const preview=paper.previewDecisionOrder({
      ...orderInput,
      decisionContext:{
        executionId:intent.id,planId:plan.id,planRevisionId:plan.revision.id,strategyVersionId:null,
        riskPreflightId:preflight.id,actionRole:'ENTRY',intentSha256:estimate.riskInput.economicIntentSha256
      }
    });
    assert.throws(
      () => paper.confirmDecisionOrder({ confirmationToken:preview.confirmationToken,expectedAccountVersion:0 }),
      (error)=>error.code==='INJECTED_FAILURE'
    );
    const summary=paper.getSummary('market-hub:cn');
    assert.equal(summary.version,0);
    assert.equal(summary.cash,100000);
    assert.equal(summary.positions.length,0);
    assert.equal(summary.orders.length,0);
    assert.equal(item.ledger.getExecution(intent.id).status,'PREVIEWED');
    const verify=new Database(item.dbPath,{ readonly:true });
    assert.equal(verify.prepare('SELECT status FROM decision_reservations WHERE id=?').get(reservation.id).status,'ACTIVE');
    assert.equal(verify.prepare('SELECT status FROM paper_confirmations WHERE token_hash IS NOT NULL').get().status,'PREVIEWED');
    assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM paper_orders').get().count,0);
    verify.close();
  } finally { paper?.close(); item.close(); }
});
