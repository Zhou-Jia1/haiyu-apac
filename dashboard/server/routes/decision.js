'use strict';

const crypto = require('crypto');
const { evaluateRiskScenario } = require('../../lib/risk-scenario');
const {
  buildTrustedPaperOrderInput,
  collectValuationInputs,
  normalizeMode
} = require('./paper');

const STATUS_BY_CODE = Object.freeze({
  INVALID_ARGUMENT: 400,
  INVALID_COMMAND: 400,
  SENSITIVE_DATA_REJECTED: 400,
  SESSION_REQUIRED: 401,
  CSRF_REJECTED: 403,
  ORIGIN_REJECTED: 403,
  HOST_REJECTED: 403,
  ACTOR_FORBIDDEN: 403,
  WORKFLOW_FORBIDDEN: 403,
  INTERACTIVE_SESSION_REQUIRED: 403,
  PLAN_NOT_FOUND: 404,
  EXECUTION_NOT_FOUND: 404,
  REVIEW_NOT_FOUND: 404,
  RISK_PREFLIGHT_NOT_FOUND: 404,
  RISK_POLICY_NOT_FOUND: 404,
  EVIDENCE_NOT_FOUND: 404,
  EVIDENCE_INACTIVE: 422,
  REVISION_NOT_FOUND: 404,
  WATCH_ITEM_NOT_FOUND: 404,
  WORKFLOW_NOT_FOUND: 404,
  WORKFLOW_COMMAND_NOT_FOUND: 404,
  JOB_NOT_FOUND: 404,
  QUEUE_ITEM_NOT_FOUND: 404,
  QUEUE_CRITICAL_CANNOT_SNOOZE: 422,
  PROVIDER_UNAVAILABLE: 503,
  INVALID_FORMULA: 422,
  BACKTEST_FAILED: 422,
  VERSION_CONFLICT: 409,
  ARCHIVE_BLOCKED: 409,
  POLICY_CHANGE_BLOCKED: 409,
  RISK_POLICY_STALE: 409,
  IDEMPOTENCY_CONFLICT: 409,
  CONFIRMATION_REQUIRED: 409,
  CONFIRMATION_EXPIRED: 409,
  INVALID_STATE_TRANSITION: 409,
  PLAN_REVISION_STALE: 409,
  PLAN_NOT_EXECUTABLE: 409,
  PLAN_EXPIRED: 409,
  COMMAND_IN_PROGRESS: 409,
  COMMAND_OUTCOME_UNKNOWN: 409,
  CAPABILITY_NOT_REPLAYABLE: 410,
  WORKFLOW_EXPIRED: 410,
  JOB_NOT_SUCCEEDED: 422,
  ACTION_NOT_ALLOWED: 422,
  MODE_MISMATCH: 422,
  RESULT_PATH_REJECTED: 422,
  RESULT_NOT_FOUND: 422,
  RESULT_HASH_MISMATCH: 422,
  RESULT_TOO_COMPLEX: 422,
  RESULT_TOO_LARGE: 413,
  RISK_BLOCKED: 422,
  RISK_PREFLIGHT_STALE: 422,
  BINDING_MISMATCH: 422,
  QUOTE_STALE: 422,
  QUOTE_UNTRUSTED: 422,
  FX_RATE_MISSING: 422,
  FX_RATE_STALE: 422,
  FEE_MODEL_UNAVAILABLE: 422,
  DECISION_BINDING_UNAVAILABLE: 503,
  CASH_NOT_ENOUGH: 409,
  POSITION_NOT_ENOUGH: 409,
  REVIEW_FACTS_UNAVAILABLE: 422,
  DATA_INTEGRITY_ERROR: 500
});

const DEFAULT_POLICY = Object.freeze({
  maxGrossExposureBps: 8000,
  maxPositionBps: 2500,
  maxMarketBps: 6000,
  maxCurrencyBps: 6000,
  minCashBps: 1000,
  maxPlannedLossBps: 200
});

function routeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sendDecisionError(res, error, meta = {}) {
  const code = String(error?.code || 'INTERNAL_ERROR');
  const status = STATUS_BY_CODE[code] || 500;
  const suppliedRequestId = String(meta.requestId || '');
  const requestId = /^[A-Za-z0-9._:-]{1,128}$/.test(suppliedRequestId) ? suppliedRequestId : crypto.randomUUID();
  if (status >= 500) console.error(`[decision:${requestId}]`, error?.stack || error);
  return res.status(status).json({
    ok: false,
    error: {
      code,
      message: status >= 500 ? 'decision service internal error' : String(error?.message || 'decision request failed').slice(0, 500),
      retryable: Boolean(error?.retryable),
      requestId,
      remediation:error?.remediation || meta.remediation || null,
      currentEtag:error?.currentEtag || meta.currentEtag || null,
      recoverUrl:error?.recoverUrl || meta.recoverUrl || null,
      outcomeUnknown:Boolean(error?.outcomeUnknown || meta.outcomeUnknown),
      ...((error?.executionId || meta.executionId) ? { executionId:error?.executionId || meta.executionId } : {})
    }
  });
}

function exactObject(value, field, allowed, required = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw routeError('INVALID_ARGUMENT', `${field} must be an object`);
  }
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw routeError('INVALID_ARGUMENT', `${field} contains unsupported fields: ${unknown.join(', ')}`);
  for (const key of required) {
    if (value[key] === undefined || value[key] === null || value[key] === '') {
      throw routeError('INVALID_ARGUMENT', `${field}.${key} is required`);
    }
  }
  return value;
}

function idempotencyKey(req) {
  const value = String(req.headers['idempotency-key'] || '').trim();
  if (value.length < 8 || value.length > 128 || !/^[\x21-\x7E]+$/.test(value)) {
    throw routeError('INVALID_ARGUMENT', 'Idempotency-Key must be 8-128 visible ASCII characters');
  }
  return value;
}

function parseIfMatch(req, entityId, currentVersion = undefined) {
  const match = String(req.headers['if-match'] || '').trim().match(/^(?:W\/)?"([^"\s]+):(\d+)"$/);
  if (!match || match[1] !== entityId) throw routeError('VERSION_CONFLICT', 'If-Match must contain the current entity id and version');
  const version = Number(match[2]);
  if (currentVersion !== undefined && version !== currentVersion) throw routeError('VERSION_CONFLICT', 'If-Match version is stale');
  return version;
}

function actor(req) {
  return String(req.decisionActor?.id || 'local-user');
}

function actorContext(req) {
  return req.decisionActor || Object.freeze({ id:'desktop-user',type:'USER',auth:'SESSION',scopes:[] });
}

function requireInteractiveSession(req,res,next) {
  if(req.decisionActor?.type==='USER' && req.decisionActor?.auth==='SESSION') return next();
  return sendDecisionError(res,routeError('INTERACTIVE_SESSION_REQUIRED','operation requires an interactive desktop session'),{ requestId:req.decisionRequestId });
}

function stableClientOrderId(key) {
  return `decision-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
}

function e6ToAmount(value) {
  return Number(value) / 1_000_000;
}

function currentRevision(plan) {
  const revision = Array.isArray(plan.revisions) ? plan.revisions.at(-1) : null;
  if (!revision || revision.revision_no !== plan.currentRevisionNo) throw routeError('DATA_INTEGRITY_ERROR', 'current plan revision is missing');
  return revision;
}

function ensurePolicy(ledger, mode, actorId) {
  const existing = ledger.getLatestRiskPolicy(mode, 'desktop-balanced');
  if (existing) return existing;
  return ledger.createRiskPolicyVersion({
    idempotencyKey: `default-risk-policy-${mode}`,
    mode,
    policyName: 'desktop-balanced',
    policy: DEFAULT_POLICY,
    actor: actorId
  }).riskPolicy;
}

function decisionContext(executionId, plan, preflight) {
  return {
    executionId,
    planId: plan.id,
    planRevisionId: preflight.plan_revision_id,
    strategyVersionId: plan.strategyVersionId,
    riskPreflightId: preflight.id,
    actionRole: preflight.action_role,
    intentSha256: preflight.order_intent_sha256
  };
}

function registerDecisionRoutes(app, context = {}) {
  const {
    decisionLedger,
    paperTrading,
    quoteProvider,
    fxProvider,
    instrumentProvider,
    initialCashProvider,
    mutationGuard,
    sessionBootstrap,
    decisionWorkflow
  } = context;
  if (!decisionLedger || !paperTrading || typeof quoteProvider !== 'function' || typeof mutationGuard !== 'function') {
    throw new Error('decision routes require ledger, Paper, quote provider, and mutation guard');
  }

  if (typeof sessionBootstrap === 'function') app.get('/api/decision/session', sessionBootstrap);
  app.use('/api/decision', mutationGuard);

  function expectedVersionForCommand(req, type, targetId) {
    if (['ADD_PLAN_REVISION','TRANSITION_PLAN','RUN_RISK_PREFLIGHT','CREATE_CLOSE_REVIEW'].includes(type)) {
      const plan=decisionLedger.getPlan(targetId);
      return parseIfMatch(req,plan.id,plan.version);
    }
    if (type==='CREATE_PAPER_PREVIEW') {
      const preflight=decisionLedger.getRiskPreflight(targetId);
      const plan=decisionLedger.getPlan(preflight.plan_id);
      return parseIfMatch(req,plan.id,plan.version);
    }
    if (['CONFIRM_EXECUTION','RECONCILE_EXECUTION','RELEASE_STALE_EXECUTION'].includes(type)) {
      const execution=decisionLedger.getExecution(targetId);
      return parseIfMatch(req,execution.id,execution.version);
    }
    if (['ADD_REVIEW_REVISION','FINALIZE_CLOSE_REVIEW'].includes(type)) {
      const review=decisionLedger.getCloseReview(targetId);
      return parseIfMatch(req,review.id,review.version);
    }
    return null;
  }

  if (decisionWorkflow) {
    app.post('/api/decision/cockpit/workflows', mutationGuard, (req,res) => {
      try {
        exactObject(req.body,'body',['mode','planId','checkpoint'],['mode']);
        const result=decisionLedger.createWorkflowRun({
          idempotencyKey:idempotencyKey(req),actorId:actor(req),mode:req.body.mode,
          planId:req.body.planId,checkpoint:req.body.checkpoint
        });
        res.setHeader('Cache-Control','no-store');
        res.setHeader('ETag',`W/"${result.workflow.id}:${result.workflow.version}"`);
        return res.status(result.idempotencyReplayed?200:201).json({ ok:true,data:result,meta:{ requestId:req.decisionRequestId || crypto.randomUUID(),idempotencyReplayed:Boolean(result.idempotencyReplayed) } });
      } catch(error) { return sendDecisionError(res,error,{ requestId:req.decisionRequestId }); }
    });

    app.patch('/api/decision/cockpit/workflows/:workflowId/checkpoint', mutationGuard, (req,res) => {
      try {
        exactObject(req.body,'body',['currentStage','checkpoint'],['currentStage','checkpoint']);
        const workflow=decisionLedger.getWorkflowRun(req.params.workflowId,actor(req));
        const result=decisionLedger.checkpointWorkflowRun({
          workflowId:workflow.id,actorId:actor(req),expectedVersion:parseIfMatch(req,workflow.id,workflow.version),
          currentStage:req.body.currentStage,checkpoint:req.body.checkpoint,idempotencyKey:idempotencyKey(req)
        });
        res.setHeader('Cache-Control','no-store'); res.setHeader('ETag',`W/"${result.workflow.id}:${result.workflow.version}"`);
        return res.json({ ok:true,data:result,meta:{ requestId:req.decisionRequestId || crypto.randomUUID() } });
      } catch(error) { return sendDecisionError(res,error,{ requestId:req.decisionRequestId }); }
    });

    app.get('/api/decision/cockpit', mutationGuard, (req,res) => {
      try {
        const result=decisionWorkflow.getSnapshot({
          actor:actorContext(req),mode:req.query.mode,workflowId:req.query.workflowId,
          planId:req.query.planId,planCursor:req.query.planCursor,limit:req.query.limit
        });
        res.setHeader('Cache-Control','no-store'); res.setHeader('ETag',result.etag);
        return res.json({ ok:true,data:{ snapshot:result.snapshot },meta:{ requestId:req.decisionRequestId || crypto.randomUUID(),snapshotVersion:result.snapshotVersion } });
      } catch(error) { return sendDecisionError(res,error,{ requestId:req.decisionRequestId }); }
    });

    app.post('/api/decision/cockpit/commands', mutationGuard, async (req,res) => {
      try {
        exactObject(req.body,'body',['commandId','workflowId','type','targetId','payload'],['commandId','workflowId','type','payload']);
        const type=String(req.body.type || '').trim().toUpperCase(); const targetId=req.body.targetId || null;
        decisionWorkflow.authorizeCommand(actorContext(req),type);
        const expectedVersion=expectedVersionForCommand(req,type,targetId);
        const result=await decisionWorkflow.executeCommand({
          actor:actorContext(req),workflowId:req.body.workflowId,commandId:req.body.commandId,
          type,targetId,payload:req.body.payload,expectedVersion,idempotencyKey:idempotencyKey(req)
        });
        res.setHeader('Cache-Control','no-store');
        const resource=result.resource?.execution || result.resource?.plan || result.resource?.workflow;
        if(resource?.id && Number.isSafeInteger(resource.version)) res.setHeader('ETag',`W/"${resource.id}:${resource.version}"`);
        return res.status(result.idempotencyReplayed?200:201).json({
          ok:true,data:{ command:result.command,resource:result.resource,snapshotPatch:{} },
          meta:{ requestId:req.decisionRequestId || crypto.randomUUID(),idempotencyReplayed:Boolean(result.idempotencyReplayed) }
        });
      } catch(error) { return sendDecisionError(res,error,{ requestId:req.decisionRequestId }); }
    });

    app.post('/api/decision/cockpit/executions/:executionId/recover', mutationGuard, async (req,res) => {
      try {
        exactObject(req.body,'body',['action','workflowId','commandId'],['action','workflowId','commandId']);
        const execution=decisionLedger.getExecution(req.params.executionId);
        const result=await decisionWorkflow.recover({
          actor:actorContext(req),workflowId:req.body.workflowId,commandId:req.body.commandId,
          executionId:execution.id,expectedVersion:parseIfMatch(req,execution.id,execution.version),
          action:req.body.action,idempotencyKey:idempotencyKey(req)
        });
        res.setHeader('Cache-Control','no-store');
        return res.json({ ok:true,data:result,meta:{ requestId:req.decisionRequestId || crypto.randomUUID(),idempotencyReplayed:Boolean(result.idempotencyReplayed) } });
      } catch(error) { return sendDecisionError(res,error,{ requestId:req.decisionRequestId }); }
    });
  }

  app.get('/api/decision/plans', (req, res) => {
    try {
      const plans = decisionLedger.listPlans({ mode: req.query.mode, status: req.query.status, before: req.query.before, limit: req.query.limit });
      return res.json({ ok: true, data: { plans } });
    } catch (error) { return sendDecisionError(res, error); }
  });

  app.get('/api/decision/plans/:planId', (req, res) => {
    try {
      const plan = decisionLedger.getPlan(req.params.planId);
      res.setHeader('ETag', `W/"${plan.id}:${plan.version}"`);
      return res.json({ ok: true, data: { plan } });
    } catch (error) { return sendDecisionError(res, error); }
  });

  app.post('/api/decision/evidence', mutationGuard, (req, res) => {
    try {
      exactObject(req.body, 'body', ['mode','evidenceType','sourceKind','sourceRef','bridgeJobId','title','summary','contentSha256','payload','payloadRef','qualityStatus','coverageBps','capturedAt','validUntil'], ['mode','evidenceType','sourceKind','sourceRef','title','qualityStatus','capturedAt']);
      if(String(req.body.sourceKind || '').trim().toUpperCase()==='BRIDGE') throw routeError('ACTOR_FORBIDDEN','Bridge Evidence must be promoted from a verified Bridge job');
      if(/^v5-task:/i.test(String(req.body.sourceRef||'').trim())) throw routeError('ACTOR_FORBIDDEN','V5 任务证据须从已完成的任务提升');
      const result = decisionLedger.registerEvidence({ ...req.body, idempotencyKey: idempotencyKey(req), actor: actor(req) });
      return res.status(result.idempotencyReplayed ? 200 : 201).json({ ok: true, data: result });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.post('/api/decision/strategies', mutationGuard, (req, res) => {
    try {
      exactObject(req.body, 'body', ['mode','name','description'], ['mode','name']);
      const result = decisionLedger.createStrategy({ ...req.body, idempotencyKey: idempotencyKey(req), actor: actor(req) });
      return res.status(result.idempotencyReplayed ? 200 : 201).json({ ok: true, data: result });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.post('/api/decision/strategies/:strategyId/versions', mutationGuard, (req, res) => {
    try {
      exactObject(req.body, 'body', ['parameters','formulaText','datasetAsOf','validationReport','evidenceIds'], ['parameters']);
      const result = decisionLedger.createStrategyVersion({
        ...req.body,
        strategyId: req.params.strategyId,
        expectedVersion: parseIfMatch(req, req.params.strategyId),
        idempotencyKey: idempotencyKey(req),
        actor: actor(req)
      });
      return res.status(result.idempotencyReplayed ? 200 : 201).json({ ok: true, data: result });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.post('/api/decision/strategies/:strategyId/transitions', mutationGuard, requireInteractiveSession, (req, res) => {
    try {
      exactObject(req.body, 'body', ['toState','reason'], ['toState','reason']);
      const result = decisionLedger.transitionStrategy({
        ...req.body,
        strategyId: req.params.strategyId,
        expectedVersion: parseIfMatch(req, req.params.strategyId),
        idempotencyKey: idempotencyKey(req),
        actor: actor(req)
      });
      return res.json({ ok: true, data: result });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.post('/api/decision/plans', mutationGuard, (req, res) => {
    try {
      exactObject(req.body, 'body', ['mode','accountAlias','market','symbol','side','strategyVersionId','validUntil','revision'], ['mode','market','symbol','side','revision']);
      exactObject(req.body.revision, 'body.revision', ['thesis','targetShares','budget','currency','entryMin','entryMax','stopPrice','takePrice','maxSlippageBps','evidenceIds','evidenceRoles','changeReason'], ['thesis','currency']);
      const result = decisionLedger.createPlan({
        ...req.body,
        accountAlias: req.body.accountAlias || `market-hub:${normalizeMode(req.body.mode)}`,
        idempotencyKey: idempotencyKey(req),
        createdBy: actor(req)
      });
      res.setHeader('ETag', `W/"${result.plan.id}:${result.plan.version}"`);
      return res.status(result.idempotencyReplayed ? 200 : 201).json({ ok: true, data: result });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.post('/api/decision/plans/:planId/revisions', mutationGuard, (req, res) => {
    try {
      exactObject(req.body, 'body', ['revision'], ['revision']);
      exactObject(req.body.revision, 'body.revision', ['thesis','targetShares','budget','currency','entryMin','entryMax','stopPrice','takePrice','maxSlippageBps','evidenceIds','evidenceRoles','changeReason'], ['thesis','currency']);
      const result = decisionLedger.addPlanRevision({
        planId: req.params.planId,
        revision: { ...req.body.revision, createdBy: actor(req) },
        expectedVersion: parseIfMatch(req, req.params.planId),
        idempotencyKey: idempotencyKey(req)
      });
      res.setHeader('ETag', `W/"${result.plan.id}:${result.plan.version}"`);
      return res.status(result.idempotencyReplayed ? 200 : 201).json({ ok: true, data: result });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.post('/api/decision/plans/:planId/transitions', mutationGuard, requireInteractiveSession, (req, res) => {
    try {
      exactObject(req.body, 'body', ['toState','reason'], ['toState','reason']);
      const result = decisionLedger.transitionPlan({
        planId: req.params.planId,
        toState: req.body.toState,
        reason: req.body.reason,
        expectedVersion: parseIfMatch(req, req.params.planId),
        idempotencyKey: idempotencyKey(req),
        actor: actor(req)
      });
      res.setHeader('ETag', `W/"${result.plan.id}:${result.plan.version}"`);
      return res.json({ ok: true, data: result });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  // Time: O(p) valuation + O(p) pure risk projection; Space: O(p).
  app.post('/api/decision/plans/:planId/risk-preflights', mutationGuard, requireInteractiveSession, async (req, res) => {
    try {
      exactObject(req.body, 'body', ['actionRole','shares','budget','note'], ['actionRole']);
      const key = idempotencyKey(req);
      const plan = decisionLedger.getPlan(req.params.planId);
      const expectedPlanVersion = parseIfMatch(req, plan.id, plan.version);
      const revision = currentRevision(plan);
      const actionRole = String(req.body.actionRole || '').trim().toUpperCase();
      const side = ['ENTRY','ADD'].includes(actionRole) ? 'BUY' : 'SELL';
      const orderInput = await buildTrustedPaperOrderInput({
        mode: plan.mode,
        symbol: plan.symbol,
        side,
        shares: req.body.shares ?? revision.target_shares ?? 0,
        budget: req.body.budget ?? (revision.budget_e6 == null ? 0 : e6ToAmount(revision.budget_e6)),
        clientOrderId: stableClientOrderId(`risk:${key}`),
        note: req.body.note,
        paperTrading,
        quoteProvider,
        fxProvider,
        instrumentProvider,
        initialCashProvider
      });
      const estimate = paperTrading.estimateOrder(orderInput);
      const summary = paperTrading.getSummary(orderInput.accountId);
      const valuationInputs = await collectValuationInputs({ summary, mode: plan.mode, quoteProvider, fxProvider });
      const valuation = paperTrading.valueAccount(orderInput.accountId, { ...valuationInputs, persist: true });
      const policyRow = ensurePolicy(decisionLedger, plan.mode, actor(req));
      const policy = { id: policyRow.id, ...JSON.parse(policyRow.policy_json) };
      const scenario = evaluateRiskScenario({
        account: summary,
        valuation: { ...valuation, coverageBps: Math.round(valuation.coveragePct * 100) },
        order: estimate.riskInput,
        planRevision: { stopPriceE6: revision.stop_price_e6 },
        policy,
        actionRole
      });
      const expiryCandidates = [Date.now() + 5000, Number(orderInput.quote.capturedAt) + 5000];
      if (orderInput.fxQuote) expiryCandidates.push(Number(orderInput.fxQuote.capturedAt) + 60000);
      const expiresAt = Math.min(...expiryCandidates);
      const status = scenario.result === 'ALLOW' ? 'PASS' : (scenario.result === 'INCONCLUSIVE' ? 'PARTIAL' : 'BLOCK');
      const result = decisionLedger.createRiskPreflight({
        idempotencyKey: key,
        idempotencyRequest: { planId: plan.id, expectedPlanVersion, actionRole, shares: req.body.shares ?? null, budget: req.body.budget ?? null },
        planId: plan.id,
        planRevisionId: revision.id,
        riskPolicyVersionId: policyRow.id,
        accountAlias: orderInput.accountId,
        accountEntityId: valuation.accountEntityId,
        accountVersion: valuation.accountVersion,
        valuationVersion: valuation.valuationVersion,
        actionRole,
        orderIntentSha256: estimate.riskInput.economicIntentSha256,
        status,
        coverageBps: scenario.coverageBps,
        equity: e6ToAmount(scenario.metrics.equityE6),
        cash: e6ToAmount(scenario.metrics.cashE6),
        projectedCash: e6ToAmount(scenario.metrics.projectedCashE6),
        projectedExposureBps: scenario.metrics.projectedGrossExposureBps,
        projectedPositionBps: scenario.metrics.projectedPositionBps,
        estimatedFee: e6ToAmount(scenario.metrics.estimatedFeeE6),
        estimatedSlippage: e6ToAmount(scenario.metrics.estimatedSlippageE6),
        quotedAt: valuation.quotedAt ?? orderInput.quote.capturedAt,
        expiresAt,
        result: { scenario, paperOrderInput: orderInput },
        inputs: { planRevisionId: revision.id, policyVersionId: policyRow.id, valuationVersion: valuation.valuationVersion, economicIntentSha256: estimate.riskInput.economicIntentSha256 },
        expectedPlanVersion,
        actor: actor(req)
      });
      res.setHeader('ETag', `W/"${result.plan.id}:${result.plan.version}"`);
      return res.status(result.idempotencyReplayed ? 200 : 201).json({ ok: true, data: result });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.post('/api/decision/risk-preflights/:riskPreflightId/paper-preview', mutationGuard, requireInteractiveSession, (req, res) => {
    try {
      exactObject(req.body || {}, 'body', [], []);
      const key = idempotencyKey(req);
      const preflight = decisionLedger.getRiskPreflight(req.params.riskPreflightId);
      if (!['PASS','WARN'].includes(preflight.status)) throw routeError('RISK_BLOCKED', 'risk preflight does not allow execution');
      if (preflight.expires_at <= Date.now()) throw routeError('RISK_PREFLIGHT_STALE', 'risk preflight expired');
      const plan = decisionLedger.getPlan(preflight.plan_id);
      const frozenInput = preflight.result?.paperOrderInput;
      if (!frozenInput || typeof frozenInput !== 'object') throw routeError('DATA_INTEGRITY_ERROR', 'risk preflight has no frozen Paper input');
      const clientOrderId = stableClientOrderId(`execution:${key}`);
      const orderInput = { ...frozenInput, clientOrderId };
      const estimate = paperTrading.estimateOrder(orderInput);
      if (estimate.riskInput.economicIntentSha256 !== preflight.order_intent_sha256) {
        throw routeError('BINDING_MISMATCH', 'frozen Paper order no longer matches the risk preflight');
      }
      const reservation = decisionLedger.reservePreflight({
        idempotencyKey: `${key}:reserve`,
        riskPreflightId: preflight.id,
        reservedCash: orderInput.side === 'BUY' ? estimate.order.baseAmount : 0,
        reservedPositionShares: orderInput.side === 'SELL' ? estimate.order.shares : 0,
        expiresAt: preflight.expires_at,
        actor: actor(req)
      });
      const intent = decisionLedger.createExecutionIntent({
        idempotencyKey: `${key}:intent`,
        planId: plan.id,
        planRevisionId: preflight.plan_revision_id,
        riskPreflightId: preflight.id,
        reservationId: reservation.id,
        accountAlias: preflight.account_alias,
        accountEntityId: preflight.account_entity_id,
        expectedAccountVersion: preflight.account_version,
        clientOrderId,
        side: orderInput.side,
        requestedShares: estimate.order.shares,
        requestedBudget: orderInput.budget,
        paperRequest: { market: orderInput.market, symbol: orderInput.symbol, side: orderInput.side, shares: estimate.order.shares },
        intentSha256: preflight.order_intent_sha256,
        actor: actor(req)
      });
      if (intent.execution.status !== 'INTENT_CREATED') {
        throw routeError('INVALID_STATE_TRANSITION', 'Paper preview capability was already issued; query the execution before retrying');
      }
      const preview = paperTrading.previewDecisionOrder({
        ...orderInput,
        decisionContext: decisionContext(intent.id, plan, preflight)
      });
      const execution = decisionLedger.getExecution(intent.id);
      res.setHeader('ETag', `W/"${execution.id}:${execution.version}"`);
      return res.status(201).json({ ok: true, data: { execution, preview } });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.get('/api/decision/executions/:executionId', (req, res) => {
    try {
      const execution = decisionLedger.getExecution(req.params.executionId);
      res.setHeader('ETag', `W/"${execution.id}:${execution.version}"`);
      return res.json({ ok: true, data: { execution } });
    } catch (error) { return sendDecisionError(res, error); }
  });

  app.post('/api/decision/executions/:executionId/confirm', mutationGuard, requireInteractiveSession, (req, res) => {
    let committed = null;
    try {
      exactObject(req.body, 'body', ['confirmationToken'], ['confirmationToken']);
      idempotencyKey(req);
      const execution = decisionLedger.getExecution(req.params.executionId);
      parseIfMatch(req, execution.id, execution.version);
      committed = paperTrading.confirmDecisionOrder({
        confirmationToken: req.body.confirmationToken,
        expectedExecutionId: execution.id,
        expectedAccountVersion: execution.expectedAccountVersion
      });
      return res.json({ ok: true, data: { execution: decisionLedger.getExecution(execution.id), order: committed } });
    } catch (error) {
      return sendDecisionError(res, error, {
        requestId: req.decisionRequestId,
        outcomeUnknown: Boolean(committed),
        executionId: req.params.executionId
      });
    }
  });

  app.post('/api/decision/executions/:executionId/reconcile', mutationGuard, requireInteractiveSession, (req, res) => {
    try {
      exactObject(req.body || {}, 'body', [], []);
      const key = idempotencyKey(req);
      const execution = decisionLedger.getExecution(req.params.executionId);
      const expectedVersion = parseIfMatch(req, execution.id);
      if (execution.status === 'BOUND') return res.json({ ok: true, data: { execution, reconciled: true } });
      const order = paperTrading.getOrderByClientId(execution.accountAlias, execution.clientOrderId);
      const result = order
        ? decisionLedger.reconcile({
          idempotencyKey: key,
          executionId: execution.id,
          expectedVersion,
          paperOrderId: order.id,
          clientOrderId: order.clientOrderId,
          accountEntityId: order.accountEntityId,
          paperOrderVersion: order.version,
          orderSnapshot: order,
          actor: actor(req)
        })
        : decisionLedger.reconcile({
          idempotencyKey: key,
          executionId: execution.id,
          expectedVersion,
          errorCode: 'PAPER_OUTCOME_UNKNOWN',
          errorMessage: 'no Paper order is visible for the frozen clientOrderId',
          actor: actor(req)
        });
      return res.json({ ok: true, data: { ...result, reconciled: Boolean(order) } });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.post('/api/decision/plans/:planId/close-reviews', mutationGuard, requireInteractiveSession, (req, res) => {
    try {
      exactObject(req.body, 'body', ['episodeId'], ['episodeId']);
      const plan = decisionLedger.getPlan(req.params.planId);
      const expectedPlanVersion = parseIfMatch(req, plan.id, plan.version);
      const summary = paperTrading.getSummary(plan.accountAlias);
      if (!summary) throw routeError('DATA_INTEGRITY_ERROR', 'Paper account for review is missing');
      const result = decisionLedger.createCloseReview({
        idempotencyKey: idempotencyKey(req),
        planId: plan.id,
        episodeId: req.body.episodeId,
        accountEntityId: summary.accountEntityId,
        accountVersion: summary.version,
        valuationVersion: summary.valuationVersion,
        expectedPlanVersion,
        actor: actor(req)
      });
      res.setHeader('ETag', `W/"${result.review.id}:${result.review.version}"`);
      return res.status(result.idempotencyReplayed ? 200 : 201).json({ ok: true, data: result });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.post('/api/decision/close-reviews/:reviewId/revisions', mutationGuard, requireInteractiveSession, (req, res) => {
    try {
      exactObject(req.body, 'body', ['summary','lessons'], ['summary','lessons']);
      const result = decisionLedger.addReviewRevision({
        idempotencyKey: idempotencyKey(req),
        reviewId: req.params.reviewId,
        expectedVersion: parseIfMatch(req, req.params.reviewId),
        summary: req.body.summary,
        lessons: req.body.lessons,
        actor: actor(req)
      });
      res.setHeader('ETag', `W/"${result.review.id}:${result.review.version}"`);
      return res.status(result.idempotencyReplayed ? 200 : 201).json({ ok: true, data: result });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.post('/api/decision/close-reviews/:reviewId/finalize', mutationGuard, requireInteractiveSession, (req, res) => {
    try {
      exactObject(req.body || {}, 'body', ['attributions'], []);
      const facts = decisionLedger.deriveCloseReviewFacts(req.params.reviewId);
      const summary = paperTrading.getSummary(facts.accountEntityId) || paperTrading.getSummary(`market-hub:${decisionLedger.getPlan(facts.planId).mode}`);
      if (!summary) throw routeError('DATA_INTEGRITY_ERROR', 'Paper account for review is missing');
      const result = decisionLedger.finalizeReview({
        idempotencyKey: idempotencyKey(req),
        reviewId: req.params.reviewId,
        expectedVersion: parseIfMatch(req, req.params.reviewId),
        outcome: facts.outcome,
        realizedPnl: e6ToAmount(facts.realizedPnlE6),
        fees: e6ToAmount(facts.feesE6),
        slippage: e6ToAmount(facts.slippageE6),
        holdingMs: facts.holdingMs,
        accountVersion: summary.version,
        valuationVersion: summary.valuationVersion,
        calculation: { source: 'paper-fills-v1', paperOrderIds: facts.paperOrderIds },
        attributions: Array.isArray(req.body?.attributions) ? req.body.attributions : [],
        actor: actor(req)
      });
      return res.json({ ok: true, data: result });
    } catch (error) { return sendDecisionError(res, error, { requestId: req.decisionRequestId }); }
  });

  app.get('/api/decision/analytics/weekly', (req, res) => {
    try {
      const analytics = decisionLedger.getWeeklyAnalytics({ mode: req.query.mode, startAt: req.query.startAt, endAt: req.query.endAt });
      return res.json({ ok: true, data: { analytics } });
    } catch (error) { return sendDecisionError(res, error); }
  });
}

module.exports = {
  DEFAULT_POLICY,
  registerDecisionRoutes,
  sendDecisionError
};
