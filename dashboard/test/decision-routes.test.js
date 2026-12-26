'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createDecisionLedger } = require('../lib/decision-ledger');
const { createPaperTrading } = require('../lib/paper-trading');
const { createBridgeJobStore } = require('../lib/bridge-job-store');
const { createDecisionWorkflow } = require('../lib/decision-workflow');
const {
  createDecisionMutationGuard,
  createDecisionSessionBootstrap
} = require('../lib/decision-mutation-guard');
const { registerDecisionRoutes } = require('../server/routes/decision');

test('decision routes enforce session/CSRF and close plan-risk-Paper-review loop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-routes-'));
  const dbPath = path.join(dir, 'paper.db');
  const ledger = createDecisionLedger({ dbPath });
  const paper = createPaperTrading({
    dbPath,
    maxQuoteAgeMs: 5000,
    decisionParticipant: ledger.createPaperParticipant()
  });
  const app = express();
  app.use(express.json());
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const guardOptions = {
    host: '127.0.0.1',
    port,
    sessionToken: 'decision-route-session-secret',
    csrfToken: 'decision-route-csrf-secret',
    cookieName: 'pipixia_session'
  };
  registerDecisionRoutes(app, {
    decisionLedger: ledger,
    paperTrading: paper,
    quoteProvider: async (_mode, symbol) => ({
      providerSymbol: symbol,
      market: 'CN',
      exchange: 'SSE',
      currency: 'CNY',
      price: 10,
      provider: 'decision-route-quote',
      capturedAt: Date.now(),
      stale: false
    }),
    instrumentProvider: () => ({ market: 'CN', tradeCurrency: 'CNY', lotSize: 100, tickSize: 0.01 }),
    initialCashProvider: () => 100000,
    mutationGuard: createDecisionMutationGuard(guardOptions),
    sessionBootstrap: createDecisionSessionBootstrap(guardOptions)
  });
  const authHeaders = {
    'content-type': 'application/json',
    origin: baseUrl,
    cookie: 'pipixia_session=decision-route-session-secret',
    'x-csrf-token': 'decision-route-csrf-secret'
  };
  const mutate = (url, key, body, moreHeaders = {}) => fetch(`${baseUrl}${url}`, {
    method: 'POST',
    headers: { ...authHeaders, 'idempotency-key': key, ...moreHeaders },
    body: JSON.stringify(body)
  });

  try {
    const sessionResponse = await fetch(`${baseUrl}/api/decision/session`, {
      headers: { origin: baseUrl, cookie: 'pipixia_session=decision-route-session-secret' }
    });
    const session = await sessionResponse.json();
    assert.equal(sessionResponse.status, 200);
    assert.equal(session.data.csrfToken, 'decision-route-csrf-secret');

    const unauthorized = await fetch(`${baseUrl}/api/decision/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'decision-unauthorized-0001' },
      body: '{}'
    });
    assert.equal(unauthorized.status, 403);

    const planResponse = await mutate('/api/decision/plans', 'decision-plan-route-0001', {
      mode: 'cn',
      market: 'CN',
      symbol: '600000',
      side: 'BUY',
      revision: {
        thesis: '端到端决策闭环',
        targetShares: 100,
        currency: 'CNY',
        stopPrice: 9,
        maxSlippageBps: 20,
        evidenceIds: []
      }
    });
    const planCreated = await planResponse.json();
    assert.equal(planResponse.status, 201);
    const planId = planCreated.data.plan.id;

    const blockedUnknownField = await mutate('/api/decision/plans', 'decision-plan-route-unknown', {
      mode: 'cn', market: 'CN', symbol: '600001', side: 'BUY', unexpected: true,
      revision: { thesis: 'invalid', targetShares: 100, currency: 'CNY' }
    });
    assert.equal(blockedUnknownField.status, 400);

    const preflightResponse = await mutate(
      `/api/decision/plans/${planId}/risk-preflights`,
      'decision-risk-route-0001',
      { actionRole: 'ENTRY', shares: 100 },
      { 'if-match': planResponse.headers.get('etag') }
    );
    const preflightPayload = await preflightResponse.json();
    assert.equal(preflightResponse.status, 201, JSON.stringify(preflightPayload));
    assert.equal(preflightPayload.data.riskPreflight.status, 'PASS', JSON.stringify(preflightPayload.data.riskPreflight));
    const preflightId = preflightPayload.data.id;

    const previewResponse = await mutate(
      `/api/decision/risk-preflights/${preflightId}/paper-preview`,
      'decision-preview-route-0001',
      {}
    );
    const previewPayload = await previewResponse.json();
    assert.equal(previewResponse.status, 201, JSON.stringify(previewPayload));
    assert.equal(previewPayload.data.preview.order.executionOrigin, 'DECISION');
    const entryExecutionId = previewPayload.data.execution.id;

    const confirmResponse = await mutate(
      `/api/decision/executions/${entryExecutionId}/confirm`,
      'decision-confirm-route-0001',
      { confirmationToken: previewPayload.data.preview.confirmationToken },
      { 'if-match': previewResponse.headers.get('etag') }
    );
    const confirmed = await confirmResponse.json();
    assert.equal(confirmResponse.status, 200, JSON.stringify(confirmed));
    assert.equal(confirmed.data.execution.status, 'BOUND');
    assert.equal(confirmed.data.order.executionOrigin, 'DECISION');

    const activePlanResponse = await fetch(`${baseUrl}/api/decision/plans/${planId}`);
    const activePlan = await activePlanResponse.json();
    assert.equal(activePlan.data.plan.status, 'ACTIVE');

    const exitRiskResponse = await mutate(
      `/api/decision/plans/${planId}/risk-preflights`,
      'decision-risk-route-exit-0001',
      { actionRole: 'EXIT', shares: 100 },
      { 'if-match': activePlanResponse.headers.get('etag') }
    );
    const exitRisk = await exitRiskResponse.json();
    assert.equal(exitRiskResponse.status, 201, JSON.stringify(exitRisk));
    assert.equal(exitRisk.data.riskPreflight.status, 'PASS');

    const exitPreviewResponse = await mutate(
      `/api/decision/risk-preflights/${exitRisk.data.id}/paper-preview`,
      'decision-preview-route-exit-0001',
      {}
    );
    const exitPreview = await exitPreviewResponse.json();
    assert.equal(exitPreviewResponse.status, 201, JSON.stringify(exitPreview));
    const exitExecutionId = exitPreview.data.execution.id;
    const mixed = await mutate(
      `/api/decision/executions/${exitExecutionId}/confirm`,
      'decision-confirm-route-wrong-tab',
      { confirmationToken: previewPayload.data.preview.confirmationToken },
      { 'if-match': exitPreviewResponse.headers.get('etag') }
    );
    assert.equal(mixed.status, 422);
    assert.equal((await mixed.json()).error.code, 'BINDING_MISMATCH');
    assert.equal(ledger.getExecution(exitExecutionId).status, 'PREVIEWED');
    const exitConfirmResponse = await mutate(
      `/api/decision/executions/${exitExecutionId}/confirm`,
      'decision-confirm-route-exit-0001',
      { confirmationToken: exitPreview.data.preview.confirmationToken },
      { 'if-match': exitPreviewResponse.headers.get('etag') }
    );
    const exitConfirmed = await exitConfirmResponse.json();
    assert.equal(exitConfirmResponse.status, 200, JSON.stringify(exitConfirmed));

    const closedEpisodePlanResponse = await fetch(`${baseUrl}/api/decision/plans/${planId}`);
    const closedEpisodePlan = await closedEpisodePlanResponse.json();
    const episode = closedEpisodePlan.data.plan.episodes[0];
    assert.equal(episode.status, 'CLOSED');

    const reviewResponse = await mutate(
      `/api/decision/plans/${planId}/close-reviews`,
      'decision-review-route-0001',
      { episodeId: episode.id },
      { 'if-match': closedEpisodePlanResponse.headers.get('etag') }
    );
    const review = await reviewResponse.json();
    assert.equal(reviewResponse.status, 201, JSON.stringify(review));

    const reviewRevisionResponse = await mutate(
      `/api/decision/close-reviews/${review.data.id}/revisions`,
      'decision-review-revision-route-0001',
      { summary: '严格按计划完成进出场', lessons: '继续保持风险预算' },
      { 'if-match': reviewResponse.headers.get('etag') }
    );
    const reviewRevision = await reviewRevisionResponse.json();
    assert.equal(reviewRevisionResponse.status, 201, JSON.stringify(reviewRevision));

    const finalizeResponse = await mutate(
      `/api/decision/close-reviews/${review.data.id}/finalize`,
      'decision-review-finalize-route-0001',
      { attributions: [{ dimension: 'EXECUTION', effect: 'NEUTRAL', confidenceBps: 8000, detail: '订单按计划成交' }] },
      { 'if-match': reviewRevisionResponse.headers.get('etag') }
    );
    const finalized = await finalizeResponse.json();
    assert.equal(finalizeResponse.status, 200, JSON.stringify(finalized));
    assert.equal(finalized.data.review.status, 'CLOSED');

    const analyticsResponse = await fetch(`${baseUrl}/api/decision/analytics/weekly?mode=cn`);
    const analytics = await analyticsResponse.json();
    assert.equal(analyticsResponse.status, 200);
    assert.equal(analytics.data.analytics.closedCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    paper.close();
    ledger.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Cockpit REST protects reads, creates DRAFT plans and rejects Bearer confirmation capabilities',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'decision-cockpit-routes-'));
  const dbPath=path.join(dir,'paper.db');
  const ledger=createDecisionLedger({ dbPath });
  const paper=createPaperTrading({ dbPath,decisionParticipant:ledger.createPaperParticipant() });
  const bridge=createBridgeJobStore({ dbPath:path.join(dir,'bridge.db') });
  const workflow=createDecisionWorkflow({
    decisionLedger:ledger,paperTrading:paper,bridgeJobStore:bridge,
    buildTrustedPaperOrderInput:async()=>{ throw new Error('not used'); },
    collectValuationInputs:async()=>({ quotes:[],fxQuotes:[] })
  });
  const app=express(); app.use(express.json());
  const server=await new Promise((resolve)=>{ const instance=app.listen(0,'127.0.0.1',()=>resolve(instance)); });
  const port=server.address().port; const baseUrl=`http://127.0.0.1:${port}`;
  const guardOptions={
    host:'127.0.0.1',port,sessionToken:'cockpit-session-secret',csrfToken:'cockpit-csrf-secret',
    bearerToken:'cockpit-bearer-secret',protectReads:true,cookieName:'pipixia_session'
  };
  registerDecisionRoutes(app,{
    decisionLedger:ledger,paperTrading:paper,decisionWorkflow:workflow,
    quoteProvider:async()=>({}),mutationGuard:createDecisionMutationGuard(guardOptions),
    sessionBootstrap:createDecisionSessionBootstrap(guardOptions)
  });
  const sessionHeaders={
    'content-type':'application/json',origin:baseUrl,cookie:'pipixia_session=cockpit-session-secret',
    'x-csrf-token':'cockpit-csrf-secret'
  };
  try {
    const unauthorized=await fetch(`${baseUrl}/api/decision/cockpit?mode=cn`);
    assert.equal(unauthorized.status,401);
    const workflowResponse=await fetch(`${baseUrl}/api/decision/cockpit/workflows`,{
      method:'POST',headers:{ ...sessionHeaders,'idempotency-key':'cockpit-workflow-route' },
      body:JSON.stringify({ mode:'cn' })
    });
    const workflowPayload=await workflowResponse.json();
    assert.equal(workflowResponse.status,201,JSON.stringify(workflowPayload));
    const workflowId=workflowPayload.data.workflow.id;
    const planResponse=await fetch(`${baseUrl}/api/decision/cockpit/commands`,{
      method:'POST',headers:{ ...sessionHeaders,'idempotency-key':'cockpit-create-plan-route' },
      body:JSON.stringify({
        commandId:'cockpit-command-create-plan',workflowId,type:'CREATE_PLAN',payload:{
          mode:'cn',accountAlias:'market-hub:cn',market:'CN',symbol:'600000',side:'BUY',
          revision:{ thesis:'Cockpit REST draft',targetShares:100,currency:'CNY',maxSlippageBps:20,evidenceIds:[] }
        }
      })
    });
    const planPayload=await planResponse.json();
    assert.equal(planResponse.status,201,JSON.stringify(planPayload));
    assert.equal(planPayload.data.resource.plan.status,'DRAFT');
    const planId=planPayload.data.resource.plan.id;
    const snapshotResponse=await fetch(`${baseUrl}/api/decision/cockpit?mode=cn&workflowId=${encodeURIComponent(workflowId)}&planId=${encodeURIComponent(planId)}`,{
      headers:{ origin:baseUrl,cookie:'pipixia_session=cockpit-session-secret' }
    });
    const snapshot=await snapshotResponse.json();
    assert.equal(snapshotResponse.status,200,JSON.stringify(snapshot));
    assert.match(snapshotResponse.headers.get('etag'),/^W\/"cockpit:cn:/);
    assert.equal(snapshotResponse.headers.get('cache-control'),'no-store');
    assert.equal(snapshot.data.snapshot.selectedPlan.status,'DRAFT');

    const forgedEvidence=await fetch(`${baseUrl}/api/decision/evidence`,{
      method:'POST',headers:{ ...sessionHeaders,'idempotency-key':'forged-bridge-evidence' },
      body:JSON.stringify({ mode:'cn',evidenceType:'NEWS',sourceKind:'BRIDGE',sourceRef:'fake',title:'fake',qualityStatus:'VERIFIED',capturedAt:Date.now() })
    });
    assert.equal(forgedEvidence.status,403);
    const bearerPreview=await fetch(`${baseUrl}/api/decision/cockpit/commands`,{
      method:'POST',headers:{
        'content-type':'application/json',authorization:'Bearer cockpit-bearer-secret',
        'idempotency-key':'bearer-preview-forbidden'
      },
      body:JSON.stringify({ commandId:'bearer-command-preview',workflowId,type:'CREATE_PAPER_PREVIEW',targetId:'risk_not_visible',payload:{} })
    });
    assert.equal(bearerPreview.status,403);
    const bearerLegacyRisk=await fetch(`${baseUrl}/api/decision/plans/${encodeURIComponent(planId)}/risk-preflights`,{
      method:'POST',headers:{
        'content-type':'application/json',authorization:'Bearer cockpit-bearer-secret',
        'idempotency-key':'bearer-legacy-risk-denied','if-match':`W/"${planId}:0"`
      },body:JSON.stringify({ actionRole:'ENTRY',shares:100 })
    });
    assert.equal(bearerLegacyRisk.status,403);
  } finally {
    await new Promise((resolve)=>server.close(resolve));
    bridge.close();paper.close();ledger.close();fs.rmSync(dir,{ recursive:true,force:true });
  }
});
