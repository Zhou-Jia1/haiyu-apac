'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { evaluateRiskScenario } = require('./risk-scenario');

const { DEFAULT_POLICY } = require('./decision-management');
const SESSION_ONLY = new Set([
  'RUN_RISK_PREFLIGHT','CREATE_PAPER_PREVIEW','CONFIRM_EXECUTION',
  'RECONCILE_EXECUTION','RELEASE_STALE_EXECUTION','CREATE_CLOSE_REVIEW',
  'ADD_REVIEW_REVISION','FINALIZE_CLOSE_REVIEW','TRANSITION_PLAN'
]);
const BEARER_ALLOWED = new Set(['PROMOTE_BRIDGE_EVIDENCE','CREATE_PLAN','ADD_PLAN_REVISION']);
const COMMANDS = new Set([
  'PROMOTE_BRIDGE_EVIDENCE','CREATE_PLAN','ADD_PLAN_REVISION','TRANSITION_PLAN',
  'RUN_RISK_PREFLIGHT','CREATE_PAPER_PREVIEW','CONFIRM_EXECUTION',
  'RECONCILE_EXECUTION','RELEASE_STALE_EXECUTION','CREATE_CLOSE_REVIEW',
  'ADD_REVIEW_REVISION','FINALIZE_CLOSE_REVIEW'
]);

function workflowError(code,message,retryable=false,extra={}) {
  const error=new Error(message); error.code=code; error.retryable=retryable;
  Object.assign(error,extra); return error;
}

function canonicalJson(value) {
  if(Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if(value && typeof value==='object') return `{${Object.keys(value).filter((key)=>value[key]!==undefined).sort().map((key)=>`${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value===undefined?null:value);
}

function sha256(value) {
  return crypto.createHash('sha256').update(typeof value==='string'?value:canonicalJson(value)).digest('hex');
}

function object(value,field) {
  if(!value || typeof value!=='object' || Array.isArray(value)) throw workflowError('INVALID_ARGUMENT',`${field} must be an object`);
  return value;
}

function actorView(value) {
  const actor=object(value,'actor');
  const id=String(actor.id || '').trim(); const type=String(actor.type || '').trim().toUpperCase();
  const auth=String(actor.auth || '').trim().toUpperCase();
  if(!id || !['USER','AI_INTERNAL','SYSTEM_RECOVERY'].includes(type)) throw workflowError('ACTOR_FORBIDDEN','trusted actor context is required');
  return Object.freeze({ id,type,auth,scopes:Array.isArray(actor.scopes)?[...actor.scopes]:[] });
}

function authorize(actor,type) {
  if(!COMMANDS.has(type)) throw workflowError('INVALID_COMMAND','unsupported DecisionWorkflow command');
  if(actor.type==='AI_INTERNAL') {
    if(type!=='CREATE_PLAN') throw workflowError('ACTOR_FORBIDDEN','AI may only create DRAFT plans');
    return;
  }
  if(actor.type!=='USER') throw workflowError('ACTOR_FORBIDDEN','actor cannot execute interactive commands');
  if(actor.auth==='SESSION') return;
  if(actor.auth==='BEARER' && BEARER_ALLOWED.has(type)) return;
  if(SESSION_ONLY.has(type) || actor.auth==='BEARER') throw workflowError('INTERACTIVE_SESSION_REQUIRED','command requires an interactive desktop session');
  throw workflowError('ACTOR_FORBIDDEN','actor is not authorized for this command');
}

function currentRevision(plan) {
  const revision=Array.isArray(plan?.revisions)?plan.revisions.at(-1):null;
  if(!revision || revision.revision_no!==plan.currentRevisionNo) throw workflowError('DATA_INTEGRITY_ERROR','current plan revision is missing');
  return revision;
}

function e6ToAmount(value) { return Number(value)/1_000_000; }

function stableClientOrderId(commandId) {
  return `decision-${sha256(commandId).slice(0,32)}`;
}

function createDecisionWorkflow(options = {}) {
  const {
    decisionLedger,paperTrading,bridgeJobStore,quoteProvider,fxProvider,instrumentProvider,
    initialCashProvider,buildTrustedPaperOrderInput,collectValuationInputs
  }=options;
  if(!decisionLedger || !paperTrading || !bridgeJobStore) throw new Error('DecisionWorkflow requires Decision, Paper, and Bridge adapters');
  if(typeof buildTrustedPaperOrderInput!=='function' || typeof collectValuationInputs!=='function') throw new Error('DecisionWorkflow requires trusted quote and valuation builders');
  const now=typeof options.now==='function'?options.now:()=>Date.now();
  const evidenceDir=path.resolve(options.evidenceDir || path.join(path.dirname(decisionLedger.dbPath),'decision-evidence'));
  fs.mkdirSync(evidenceDir,{ recursive:true });

  function ensurePolicy(mode,actorId) {
    const existing=decisionLedger.getLatestRiskPolicy(mode,'desktop-balanced');
    if(existing) return existing;
    return decisionLedger.createRiskPolicyVersion({
      idempotencyKey:`default-risk-policy-${mode}`,mode,policyName:'desktop-balanced',
      policy:DEFAULT_POLICY,actor:actorId
    }).riskPolicy;
  }

  const needsReconciliation=plan=>plan.executions?.some(e=>
    ['OUTCOME_UNKNOWN','RECONCILIATION_REQUIRED','CONFIRMING'].includes(e.status));

  function allowedCommands(plan) {
    if(!plan) return ['CREATE_PLAN','PROMOTE_BRIDGE_EVIDENCE'];
    if(needsReconciliation(plan)) return ['PROMOTE_BRIDGE_EVIDENCE','RECONCILE_EXECUTION'];
    const commands=['PROMOTE_BRIDGE_EVIDENCE'];
    if(['DRAFT','RISK_PENDING','READY'].includes(plan.status)) commands.push('ADD_PLAN_REVISION');
    if(plan.status==='DRAFT') commands.push('TRANSITION_PLAN');
    if(['DRAFT','RISK_PENDING','READY','ACTIVE'].includes(plan.status)) commands.push('RUN_RISK_PREFLIGHT');
    const latestExecution=Array.isArray(plan.executions)?plan.executions[0]:null;
    const latestPreflight=Array.isArray(plan.riskPreflights)?plan.riskPreflights[0]:null;
    const usable=['PASS','WARN'].includes(latestPreflight?.effectiveStatus) && latestPreflight.expires_at>now();
    if(latestExecution?.status==='PREVIEWED') {
      if(usable && latestExecution.riskPreflightId===latestPreflight.id) commands.push('CONFIRM_EXECUTION');
      commands.push('RELEASE_STALE_EXECUTION');
    } else if(usable && ['RISK_PENDING','READY','ACTIVE'].includes(plan.status)
      && latestExecution?.riskPreflightId!==latestPreflight.id) commands.push('CREATE_PAPER_PREVIEW');
    if(plan.status==='REVIEW_PENDING') commands.push('CREATE_CLOSE_REVIEW');
    return [...new Set(commands)];
  }

  function effectivePreflight(row,account) {
    let result=null;
    try { result=typeof row.result_json==='string'?JSON.parse(row.result_json):row.result; } catch {}
    const policy=decisionLedger.getRiskPolicyVersion(row.risk_policy_version_id);
    const latest=decisionLedger.getLatestRiskPolicy(policy.mode,policy.policy_name);
    let effectiveStatus=row.status;
    if(latest?.id!==policy.id) effectiveStatus='POLICY_STALE';
    else if(row.expires_at<=now()) effectiveStatus='EXPIRED';
    else if(!account || account.accountEntityId!==row.account_entity_id || account.version!==row.account_version) effectiveStatus='ACCOUNT_STALE';
    else if(account.valuationVersion!==row.valuation_version) effectiveStatus='VALUATION_STALE';
    return { ...row,effectiveStatus,result };
  }

  // Time: O(p + h + b), Space: O(p + h + b), where each collection is cursor/batch bounded.
  function getSnapshot(input = {}) {
    const actor=actorView(input.actor);
    const mode=String(input.mode || 'cn').trim().toLowerCase();
    const workflow=input.workflowId
      ? decisionLedger.getWorkflowRun(input.workflowId,actor.id)
      : decisionLedger.findWorkflowRun({ actorId:actor.id,planId:input.planId,mode });
    const planLimit=Math.min(50,Math.max(1,Number(input.limit)||50));
    const plans=decisionLedger.listPlans({ mode,before:input.planCursor,limit:planLimit });
    const selectedPlanId=input.planId || workflow?.planId || plans[0]?.id || null;
    const selectedPlan=selectedPlanId?decisionLedger.getPlan(selectedPlanId):null;
    const account=selectedPlan?paperTrading.getSummary(selectedPlan.accountAlias):null;
    if(selectedPlan) {
      selectedPlan.riskPreflights=selectedPlan.riskPreflights.map(row=>effectivePreflight(row,account));
      selectedPlan.allowedCommands=allowedCommands(selectedPlan);
    }
    const snapshot={
      serverTime:now(),mode,workflow,account,
      plans:{ items:plans,nextCursor:plans.length===planLimit?plans.at(-1).updatedAt:null },
      selectedPlan,evidenceInbox:bridgeJobStore.listSucceededJobs(50),
      recoveryItems:decisionLedger.listRecoveryItems({ limit:50 }),
      weeklyAnalytics:decisionLedger.getWeeklyAnalytics({ mode })
    };
    const snapshotVersion=sha256(snapshot);
    return { snapshot,snapshotVersion,etag:`W/\"cockpit:${mode}:${snapshotVersion}\"` };
  }

  function persistArtifact(snapshot) {
    if(snapshot.artifactBytes<=64*1024) return { payload:snapshot.payload,payloadRef:null };
    const fileName=`${snapshot.artifactSha256}.json`; const target=path.join(evidenceDir,fileName);
    if(!fs.existsSync(target)) {
      const temp=`${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(temp,snapshot.raw,{ encoding:'utf8',flag:'wx' });
      try { fs.renameSync(temp,target); }
      catch(error) {
        try { fs.unlinkSync(temp); } catch {}
        if(!fs.existsSync(target)) throw error;
      }
    }
    return { payload:undefined,payloadRef:path.relative(path.dirname(decisionLedger.dbPath),target).replace(/\\/g,'/') };
  }

  async function runRiskPreflight(command,payload,actor,expectedVersion) {
    const plan=decisionLedger.getPlan(command.planId); const revision=currentRevision(plan);
    if(needsReconciliation(plan)) throw workflowError('PLAN_NOT_EXECUTABLE','请先核验当前计划的成交结果');
    const actionRole=String(payload.actionRole || '').trim().toUpperCase();
    const side=['ENTRY','ADD'].includes(actionRole)?'BUY':'SELL';
    const orderInput=await buildTrustedPaperOrderInput({
      mode:plan.mode,symbol:plan.symbol,side,
      shares:payload.shares ?? revision.target_shares ?? 0,
      budget:payload.budget ?? (revision.budget_e6==null?0:e6ToAmount(revision.budget_e6)),
      clientOrderId:stableClientOrderId(`risk:${command.id}`),note:payload.note,
      paperTrading,quoteProvider,fxProvider,instrumentProvider,initialCashProvider
    });
    const estimate=paperTrading.estimateOrder(orderInput); const summary=paperTrading.getSummary(orderInput.accountId);
    const valuationInputs=await collectValuationInputs({ summary,mode:plan.mode,quoteProvider,fxProvider });
    const valuation=paperTrading.valueAccount(orderInput.accountId,{ ...valuationInputs,persist:true });
    const policyRow=ensurePolicy(plan.mode,actor.id); const policy={ id:policyRow.id,...JSON.parse(policyRow.policy_json) };
    const scenario=evaluateRiskScenario({
      account:summary,valuation:{ ...valuation,coverageBps:Math.round(valuation.coveragePct*100) },
      order:estimate.riskInput,planRevision:{ stopPriceE6:revision.stop_price_e6 },policy,actionRole
    });
    const expiryCandidates=[now()+5000,Number(orderInput.quote.capturedAt)+5000];
    if(orderInput.fxQuote) expiryCandidates.push(Number(orderInput.fxQuote.capturedAt)+60000);
    const status=scenario.result==='ALLOW'?'PASS':(scenario.result==='INCONCLUSIVE'?'PARTIAL':'BLOCK');
    return decisionLedger.createRiskPreflight({
      idempotencyKey:`${command.id}:risk`,idempotencyRequest:{ planId:plan.id,expectedVersion,actionRole,shares:payload.shares??null,budget:payload.budget??null },
      planId:plan.id,planRevisionId:revision.id,riskPolicyVersionId:policyRow.id,
      accountAlias:orderInput.accountId,accountEntityId:valuation.accountEntityId,
      accountVersion:valuation.accountVersion,valuationVersion:valuation.valuationVersion,
      actionRole,orderIntentSha256:estimate.riskInput.economicIntentSha256,status,
      coverageBps:scenario.coverageBps,equity:e6ToAmount(scenario.metrics.equityE6),
      cash:e6ToAmount(scenario.metrics.cashE6),projectedCash:e6ToAmount(scenario.metrics.projectedCashE6),
      projectedExposureBps:scenario.metrics.projectedGrossExposureBps,
      projectedPositionBps:scenario.metrics.projectedPositionBps,
      estimatedFee:e6ToAmount(scenario.metrics.estimatedFeeE6),
      estimatedSlippage:e6ToAmount(scenario.metrics.estimatedSlippageE6),
      quotedAt:valuation.quotedAt ?? orderInput.quote.capturedAt,expiresAt:Math.min(...expiryCandidates),
      result:{ scenario,paperOrderInput:orderInput },
      inputs:{ planRevisionId:revision.id,policyVersionId:policyRow.id,valuationVersion:valuation.valuationVersion,economicIntentSha256:estimate.riskInput.economicIntentSha256 },
      expectedPlanVersion:expectedVersion,actor:actor.id
    });
  }

  function replayResource(command) {
    if(command.executionId) return { execution:decisionLedger.getExecution(command.executionId) };
    if(command.planId) return { plan:decisionLedger.getPlan(command.planId) };
    return { command };
  }

  // Time: dominated by quote/valuation providers or O(log n) indexed writes; Space: O(payload).
  async function executeCommand(input = {}) {
    const actor=actorView(input.actor); const type=String(input.type || '').trim().toUpperCase(); authorize(actor,type);
    const payload=object(input.payload || {},'payload');
    const workflow=decisionLedger.getWorkflowRun(input.workflowId,actor.id);
    const targetId=input.targetId==null?null:String(input.targetId).trim();
    const expectedVersion=input.expectedVersion==null?null:Number(input.expectedVersion);
    if(expectedVersion!==null && (!Number.isSafeInteger(expectedVersion) || expectedVersion<0)) throw workflowError('INVALID_ARGUMENT','expectedVersion is invalid');
    const safeRequest=type==='CONFIRM_EXECUTION'
      ? { confirmationTokenSha256:sha256(String(payload.confirmationToken || '')) }
      : payload;
    const begin=decisionLedger.beginWorkflowCommand({
      workflowId:workflow.id,actorId:actor.id,commandId:input.commandId,
      commandType:type,idempotencyKey:input.idempotencyKey,targetId,request:safeRequest,
      planId:['CREATE_PLAN','PROMOTE_BRIDGE_EVIDENCE'].includes(type)?workflow.planId:(type.includes('PLAN')||type==='RUN_RISK_PREFLIGHT'?targetId:workflow.planId),
      executionId:['CONFIRM_EXECUTION','RECONCILE_EXECUTION','RELEASE_STALE_EXECUTION'].includes(type)?targetId:null,
      expiresAt:now()+5*60*1000
    });
    if(begin.idempotencyReplayed) {
      if(begin.command.status==='SUCCEEDED') {
        if(type==='CREATE_PAPER_PREVIEW') throw workflowError('CAPABILITY_NOT_REPLAYABLE','confirmation capability is not replayable',false,{ remediation:'RELEASE_AND_REPREFLIGHT',executionId:begin.command.executionId });
        return { command:begin.command,resource:replayResource(begin.command),idempotencyReplayed:true };
      }
      if(begin.command.status==='OUTCOME_UNKNOWN') throw workflowError('COMMAND_OUTCOME_UNKNOWN','command outcome requires reconciliation',false,{ remediation:'RECONCILE_EXECUTION',executionId:begin.command.executionId });
      if(begin.command.status==='STARTED') throw workflowError('COMMAND_IN_PROGRESS','command is already in progress',true,{ remediation:'REFRESH_SNAPSHOT' });
      if(begin.command.recoveryPolicy==='RECONCILE_ONLY') {
        throw workflowError('COMMAND_OUTCOME_UNKNOWN','reconcile-only command cannot be submitted again',false,{
          remediation:'RECONCILE_EXECUTION',executionId:begin.command.executionId
        });
      }
    }
    const command=begin.command;
    try {
      let result;
      if(type==='PROMOTE_BRIDGE_EVIDENCE') {
        const verified=bridgeJobStore.getVerifiedResultSnapshot(targetId,{ expectedMode:workflow.mode });
        const stored=persistArtifact(verified);
        result=decisionLedger.promoteVerifiedEvidence({
          idempotencyKey:`${command.id}:promote`,verified:{ ...verified,...stored,raw:undefined },
          mode:workflow.mode,evidenceType:payload.evidenceType,title:payload.title,
          summary:payload.summary,artifactKey:payload.artifactKey || 'result',
          coverageBps:payload.coverageBps ?? 10000,validUntil:payload.validUntil,actor:actor.id
        });
        decisionLedger.resolveWorkflowCommand({ commandId:command.id,actorId:actor.id,status:'SUCCEEDED',evidenceId:result.id,recovery:{ remediation:'CREATE_PLAN',evidenceId:result.id } });
      } else if(type==='CREATE_PLAN') {
        result=decisionLedger.createPlan({ ...payload,idempotencyKey:`${command.id}:create-plan`,createdBy:actor.id });
        decisionLedger.attachWorkflowPlan({ workflowId:workflow.id,planId:result.id,actorId:actor.id });
        decisionLedger.resolveWorkflowCommand({ commandId:command.id,actorId:actor.id,status:'SUCCEEDED',planId:result.id,recovery:{ remediation:'EDIT_OR_SUBMIT_PLAN',planId:result.id } });
      } else if(type==='ADD_PLAN_REVISION') {
        result=decisionLedger.addPlanRevision({ planId:targetId,revision:payload.revision,expectedVersion,idempotencyKey:`${command.id}:revision` });
        decisionLedger.resolveWorkflowCommand({ commandId:command.id,actorId:actor.id,status:'SUCCEEDED',planId:targetId,recovery:{ remediation:'RUN_RISK_PREFLIGHT',planId:targetId } });
      } else if(type==='TRANSITION_PLAN') {
        result=decisionLedger.transitionPlan({ planId:targetId,toState:payload.toState,reason:payload.reason,expectedVersion,idempotencyKey:`${command.id}:transition`,actor:actor.id });
        decisionLedger.resolveWorkflowCommand({ commandId:command.id,actorId:actor.id,status:'SUCCEEDED',planId:targetId,recovery:{ remediation:'REFRESH_SNAPSHOT',planId:targetId } });
      } else if(type==='RUN_RISK_PREFLIGHT') {
        result=await runRiskPreflight({ ...command,planId:targetId },payload,actor,expectedVersion);
        decisionLedger.resolveWorkflowCommand({ commandId:command.id,actorId:actor.id,status:'SUCCEEDED',planId:targetId,recovery:{ remediation:result.riskPreflight.status==='BLOCK'?'EDIT_PLAN':'CREATE_PAPER_PREVIEW',riskPreflightId:result.id } });
      } else if(type==='CREATE_PAPER_PREVIEW') {
        const preflight=decisionLedger.getRiskPreflight(targetId); const plan=decisionLedger.getPlan(preflight.plan_id);
        if(plan.version!==expectedVersion) throw workflowError('VERSION_CONFLICT','plan version changed before Paper preview');
        const frozenInput=preflight.result?.paperOrderInput;
        if(!frozenInput || typeof frozenInput!=='object') throw workflowError('DATA_INTEGRITY_ERROR','risk preflight has no frozen Paper input');
        const orderInput={ ...frozenInput,clientOrderId:stableClientOrderId(command.id) };
        const estimate=paperTrading.estimateOrder(orderInput);
        if(estimate.riskInput.economicIntentSha256!==preflight.order_intent_sha256) throw workflowError('BINDING_MISMATCH','frozen Paper order no longer matches risk preflight');
        const preview=paperTrading.previewDecisionOrder({
          ...orderInput,
          decisionPreparation:{ workflowCommandId:command.id,riskPreflightId:preflight.id,expectedPlanVersion:expectedVersion,actor:actor.id }
        });
        const completed=decisionLedger.getWorkflowCommand(command.id,actor.id);
        result={ preview,execution:decisionLedger.getExecution(completed.executionId) };
      } else if(type==='CONFIRM_EXECUTION') {
        const execution=decisionLedger.getExecution(targetId);
        if(execution.version!==expectedVersion) throw workflowError('VERSION_CONFLICT','execution version changed before confirmation');
        const order=paperTrading.confirmDecisionOrder({
          confirmationToken:payload.confirmationToken,expectedAccountVersion:execution.expectedAccountVersion,
          expectedExecutionId:execution.id,workflowCommandId:command.id
        });
        result={ order,execution:decisionLedger.getExecution(execution.id) };
      } else if(type==='RECONCILE_EXECUTION') {
        const execution=decisionLedger.getExecution(targetId);
        if(execution.version!==expectedVersion) throw workflowError('VERSION_CONFLICT','execution version changed before reconciliation');
        const order=paperTrading.getOrderByClientId(execution.accountAlias,execution.clientOrderId);
        if(order && order.decisionIntentSha256!==execution.paperRequestSha256) throw workflowError('DATA_INTEGRITY_ERROR','Paper order intent does not match Decision execution');
        result=order?decisionLedger.reconcile({
          idempotencyKey:`${command.id}:reconcile`,executionId:execution.id,expectedVersion,
          paperOrderId:order.id,clientOrderId:order.clientOrderId,accountEntityId:order.accountEntityId,
          paperOrderVersion:order.version,orderSnapshot:order,actor:actor.id
        }):decisionLedger.reconcile({
          idempotencyKey:`${command.id}:reconcile`,executionId:execution.id,expectedVersion,
          errorCode:'PAPER_ORDER_NOT_FOUND',errorMessage:'no Paper order matches the frozen clientOrderId',actor:actor.id
        });
        decisionLedger.resolveWorkflowCommand({ commandId:command.id,actorId:actor.id,status:order?'SUCCEEDED':'OUTCOME_UNKNOWN',executionId:execution.id,recovery:{ remediation:order?'NONE':'MANUAL_REVIEW',executionId:execution.id } });
      } else if(type==='RELEASE_STALE_EXECUTION') {
        result=decisionLedger.releaseStaleExecution({ idempotencyKey:`${command.id}:release`,executionId:targetId,expectedVersion,actor:actor.id });
        decisionLedger.resolveWorkflowCommand({ commandId:command.id,actorId:actor.id,status:'SUCCEEDED',executionId:targetId,recovery:{ remediation:'RUN_RISK_PREFLIGHT',planId:workflow.planId } });
      } else if(type==='CREATE_CLOSE_REVIEW') {
        const plan=decisionLedger.getPlan(targetId);
        const account=paperTrading.getSummary(plan.accountAlias);
        if(!account) throw workflowError('DATA_INTEGRITY_ERROR','Paper account for review is missing');
        result=decisionLedger.createCloseReview({
          planId:targetId,episodeId:payload.episodeId,accountEntityId:account.accountEntityId,
          accountVersion:account.version,valuationVersion:account.valuationVersion,
          expectedPlanVersion:expectedVersion,idempotencyKey:`${command.id}:review`,actor:actor.id
        });
        decisionLedger.resolveWorkflowCommand({ commandId:command.id,actorId:actor.id,status:'SUCCEEDED',planId:targetId,recovery:{ remediation:'ADD_REVIEW_REVISION',reviewId:result.id } });
      } else if(type==='ADD_REVIEW_REVISION') {
        const revision=payload.revision && typeof payload.revision==='object'?payload.revision:payload;
        result=decisionLedger.addReviewRevision({
          reviewId:targetId,summary:revision.summary,lessons:revision.lessons,
          expectedVersion,idempotencyKey:`${command.id}:review-revision`,actor:actor.id
        });
        decisionLedger.resolveWorkflowCommand({ commandId:command.id,actorId:actor.id,status:'SUCCEEDED',recovery:{ remediation:'FINALIZE_CLOSE_REVIEW',reviewId:targetId } });
      } else if(type==='FINALIZE_CLOSE_REVIEW') {
        const facts=decisionLedger.deriveCloseReviewFacts(targetId);
        const plan=decisionLedger.getPlan(facts.planId);
        const account=paperTrading.getSummary(facts.accountEntityId) || paperTrading.getSummary(plan.accountAlias);
        if(!account) throw workflowError('DATA_INTEGRITY_ERROR','Paper account for review is missing');
        result=decisionLedger.finalizeReview({
          reviewId:targetId,expectedVersion,outcome:facts.outcome,
          realizedPnl:e6ToAmount(facts.realizedPnlE6),fees:e6ToAmount(facts.feesE6),
          slippage:e6ToAmount(facts.slippageE6),holdingMs:facts.holdingMs,
          accountVersion:account.version,valuationVersion:account.valuationVersion,
          calculation:{ source:'paper-fills-v1',paperOrderIds:facts.paperOrderIds },
          attributions:Array.isArray(payload.attributions)?payload.attributions:[],
          idempotencyKey:`${command.id}:finalize`,actor:actor.id
        });
        decisionLedger.resolveWorkflowCommand({ commandId:command.id,actorId:actor.id,status:'SUCCEEDED',planId:result.plan.id,recovery:{ remediation:'NONE',reviewId:targetId } });
      }
      return { command:decisionLedger.getWorkflowCommand(command.id,actor.id),resource:result,idempotencyReplayed:false };
    } catch(error) {
      try {
        const current=decisionLedger.getWorkflowCommand(command.id,actor.id);
        if(current.status==='STARTED') decisionLedger.resolveWorkflowCommand({
          commandId:command.id,actorId:actor.id,status:'FAILED',errorCode:String(error.code || 'COMMAND_FAILED').slice(0,64),
          errorMessage:String(error.message || 'command failed').slice(0,500),recovery:{ remediation:type==='CREATE_PAPER_PREVIEW'||type==='CONFIRM_EXECUTION'?'RELEASE_AND_REPREFLIGHT':'RETRY_SAME_IDEMPOTENCY_KEY' }
        });
      } catch {}
      throw error;
    }
  }

  function recover(input = {}) {
    const actor=actorView(input.actor);
    if(actor.type!=='USER' || actor.auth!=='SESSION') throw workflowError('INTERACTIVE_SESSION_REQUIRED','recovery requires an interactive desktop session');
    if(input.action==='RELEASE_AND_REPREFLIGHT') return executeCommand({
      actor,workflowId:input.workflowId,commandId:input.commandId,type:'RELEASE_STALE_EXECUTION',
      targetId:input.executionId,expectedVersion:input.expectedVersion,payload:{},idempotencyKey:input.idempotencyKey
    });
    if(input.action==='RECONCILE') return executeCommand({
      actor,workflowId:input.workflowId,commandId:input.commandId,type:'RECONCILE_EXECUTION',
      targetId:input.executionId,expectedVersion:input.expectedVersion,payload:{},idempotencyKey:input.idempotencyKey
    });
    throw workflowError('INVALID_ARGUMENT','recovery action must be RECONCILE or RELEASE_AND_REPREFLIGHT');
  }

  return {
    getSnapshot,executeCommand,recover,
    authorizeCommand:(actor,type)=>authorize(actorView(actor),String(type || '').trim().toUpperCase()),
    sweepRecoverable:(limit=100)=>decisionLedger.recoverDecisionOrphans({ limit,actor:'system-recovery' })
  };
}

module.exports={ createDecisionWorkflow,workflowError,sha256 };
