'use strict';
const {isDeepStrictEqual} = require('node:util');

const key = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
const pct = (n, total) => total ? 100 * n / total : null;
const currencies = new Set(Intl.supportedValuesOf('currency'));
const usagePresent = Symbol('verified usage in snapshot');
const hasUsage = r => r?.[usagePresent] === true || ['inputTokens', 'outputTokens', 'totalTokens']
  .some(field => Number.isSafeInteger(r?.usage?.[field]) && r.usage[field] >= 0);
const unknownBook = {goals: null, settledGoals: null, strategyOrders: null, strategyFills: null,
  benchmarkOrders: null, benchmarkFills: null, marketClosedChecks: null,
  strategyExitOrders: null, strategyExitFills: null, benchmarkExitOrders: null, benchmarkExitFills: null};

// Trusted, redacted input: attempts is a projection of reserved calls, not
// arbitrary calendar events. Supply {id, goalId, source:'live', status, reason,
// decisionVerified, receipt:{id, model, reportedModel, usage?, cost:{amount, currency,
// fxToHKD?}}}. Identifiers must be stable and unique across the submitted set;
// model names may be equality-preserving pseudonyms. decisionVerified attests
// a persisted provider proposal and application time, not a trade or a charge.
// Repeated identical records collapse; any conflicting version is unknown.
function reservations(attempts) {
  const calls = new Map(), receipts = new Map();
  const live = attempts.filter(a => a?.source === undefined || a.source === 'live');
  const reserved = new Set();
  for (const a of live) {
    if (a?.paid !== undefined && a.paid !== 1 && a.paid !== true) continue;
    // FAILED comes from SYNCING before reservation. After SENT the same
    // exception becomes UNKNOWN. An explicit paid slot outranks either label.
    if (a?.paid === undefined && ['SKIPPED', 'MISSED', 'PROTECTION', 'NO_PROPOSAL',
      'SYNCING', 'INTERRUPTED', 'FAILED'].includes(a?.status)) continue;
    if (!key(a?.id)) throw Error('INVALID_AI_REQUEST');
    reserved.add(a.id);
  }
  // A non-attempt alone is not a reservation. Once a live request claims
  // this id, examine *all* its live versions before crediting any evidence.
  for (const a of live) {
    if (!reserved.has(a.id)) continue;
    const id = a.receipt?.id;
    if (key(id)) {
      if (!receipts.has(id)) receipts.set(id, a.id);
      else if (receipts.get(id) !== a.id) receipts.set(id, null);
    }
    const prior = calls.get(a.id);
    if (!prior) calls.set(a.id, {request: a, conflict: false, goalIds: new Set([a.goalId])});
    else if (!isDeepStrictEqual(prior.request, a)) {
      prior.conflict = true;
      prior.goalIds.add(a.goalId);
    }
  }
  for (const call of calls.values()) {
    const {request: a, conflict} = call, r = a.receipt;
    const unique = !conflict && a.source === 'live' && receipts.get(r?.id) === a.id;
    call.usage = unique && hasUsage(r);
    call.received = unique && (call.usage || key(r.reportedModel) || Number.isFinite(r.cost?.amount));
    call.matched = call.received && key(r.model) && r.model === r.reportedModel;
    call.cost = call.received ? charge(r.cost) : null;
    call.status = 'unknown';
    if (conflict || ['AI_TIMEOUT', 'AI_RESULT_UNKNOWN', 'INTERNAL_ERROR', 'INTERRUPTED_NO_RESEND',
      'MARKET_CLOSED', 'MISSED_WINDOW', 'RESTART_BEFORE_DISPATCH'].includes(a.reason)) continue;
    const holdReason = ['CHOSE_NO_CHANGE', 'PENDING_ORDER_RETAINED'].includes(a.reason);
    if (a.status === 'REJECTED' && !holdReason) call.status = 'rejected';
    if (a.decisionVerified === true && call.matched) {
      // A redacted projection may omit the reason, but a supplied one must
      // agree with the persisted decision. An invoice alone is not a success.
      if (a.status === 'APPLIED' && a.reason == null) call.status = 'applied';
      if (a.status === 'HOLD' && (a.reason == null || holdReason)) call.status = 'hold';
    }
  }
  return calls;
}

// fxToHKD is HKD per currency unit, including for an explicitly free
// non-HKD receipt. Never assume a conversion rate for a foreign invoice.
function charge(cost) {
  if (!Number.isFinite(cost?.amount) || cost.amount < 0 || !currencies.has(cost.currency)) return null;
  const rate = cost.fxToHKD === undefined && cost.currency === 'HKD' ? 1 : cost.fxToHKD;
  if (!Number.isFinite(rate) || rate <= 0 || (cost.currency === 'HKD' && rate !== 1)) return null;
  const value = cost.amount * rate;
  return Number.isFinite(value) && (value > 0 || cost.amount === 0) ? value : null;
}

// Compensate when many small invoices are charged to one goal. Treat only
// arithmetic noise at the scale of the operands as zero, not sub-cent fees.
function sum(values) {
  let total = 0, error = 0;
  for (const value of values) {
    const add = value - error, next = total + add;
    error = (next - total) - add;
    total = next;
  }
  return total;
}
function difference(a, b, priorScale = 0) {
  const delta = a - b;
  return Math.abs(delta) <= 8 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b), priorScale) ? 0 : delta;
}

// The caller must attest *prospectively frozen* live legs. Each id identifies
// a distinct goal and each digest covers the corresponding immutable input,
// strategy constraints or execution rules, not just a symbol or date. Both
// tradingNetHKD figures are settled P&L net of all trading costs, excluding
// model invoices. ai.requestIds enumerates ALL reservations under ai.id,
// including refusals; control has none. Historical backtests and the embedded
// benchmark do not count. Input order identifies pairResults; no ids escape.
function comparable(ai, control) {
  if (ai?.source !== 'live-ai' || ai.usesAI !== true || ai.modelCostsIncluded !== false ||
      control?.source !== 'live-control' || control.usesAI !== false ||
      (control.requestIds !== undefined && (!Array.isArray(control.requestIds) || control.requestIds.length))) return false;
  return [ai, control].every(leg => key(leg.id) && leg.frozen === true && leg.settled === true &&
      leg.costsComplete === true && Number.isFinite(leg.tradingNetHKD) &&
      Number.isSafeInteger(leg.strategyFills) && leg.strategyFills > 0) &&
    Number.isSafeInteger(ai.startAt) && ai.startAt > 0 && ai.startAt === control.startAt &&
    Number.isFinite(ai.capitalHKD) && ai.capitalHKD > 0 && ai.capitalHKD === control.capitalHKD &&
    ['inputDigest', 'policyDigest', 'matchingDigest'].every(k => key(ai[k]) && ai[k] === control[k]);
}

function compare(calls, pairs, result) {
  const legs = new Map(), claims = new Map(), goals = new Map();
  const count = (map, id) => map.set(id, (map.get(id) || 0) + 1);
  for (const {goalIds} of calls.values()) for (const id of goalIds) count(goals, id);
  // Count claims before filtering: even a later invalid pair can make the
  // earlier ownership ambiguous. Omitted rejections invalidate their own goal.
  for (const pair of pairs) {
    for (const leg of [pair?.ai, pair?.control]) {
      count(legs, leg?.id);
      if (Array.isArray(leg?.requestIds)) for (const id of leg.requestIds) count(claims, id);
    }
  }
  result.pairResults = pairs.map(pair => {
    const ai = pair?.ai, control = pair?.control, ids = ai?.requestIds;
    if (!comparable(ai, control) || legs.get(ai.id) !== 1 || legs.get(control.id) !== 1 ||
        goals.has(control.id) || !Array.isArray(ids) || !ids.length || ids.length !== goals.get(ai.id)) return null;
    const costs = [];
    let applied = false;
    for (const id of ids) {
      const call = calls.get(id);
      if (!call || claims.get(id) !== 1 || call.request.goalId !== ai.id ||
          call.status === 'unknown' || call.cost === null) return null;
      if (call.status === 'applied') applied = true;
      costs.push(call.cost);
    }
    if (!applied) return null;
    const modelCostHKD = sum(costs), controlNetHKD = control.tradingNetHKD;
    if (!Number.isFinite(modelCostHKD)) return null;
    const aiNetHKD = difference(ai.tradingNetHKD, modelCostHKD);
    if (!Number.isFinite(aiNetHKD)) return null;
    const incrementHKD = difference(aiNetHKD, controlNetHKD, Math.max(Math.abs(ai.tradingNetHKD), modelCostHKD));
    if (!Number.isFinite(incrementHKD)) return null;
    return {aiNetHKD, modelCostHKD, controlNetHKD, incrementHKD};
  });
  const valid = result.pairResults.filter(Boolean);
  result.validPairs = valid.length;
  if (!valid.length || valid.length !== pairs.length || claims.size !== calls.size ||
      result.modelCostHKD === null) return;
  const increment = sum(valid.map(pair => pair.incrementHKD));
  if (!Number.isFinite(increment)) return;
  result.incrementHKD = increment;
  result.winPct = pct(valid.filter(pair => pair.aiNetHKD > 0).length, valid.length);
  result.beatControlPct = pct(valid.filter(pair => pair.incrementHKD > 0).length, valid.length);
}

function auditAI({attempts = [], pairs = []} = {}) {
  if (!Array.isArray(attempts) || !Array.isArray(pairs)) throw Error('INVALID_AI_EVIDENCE');
  const calls = reservations(attempts);
  const result = {...unknownBook, attempted: calls.size, applied: 0, hold: 0, rejected: 0,
    unknown: 0, timeouts: 0, conflicts: 0, modelCostHKD: null, pairs: pairs.length,
    validPairs: 0, pairResults: [], incrementHKD: null, winPct: null, beatControlPct: null};
  result.receipts = result.matchedModelReceipts = result.usageReceipts = result.knownCosts = 0;
  const costs = [];
  for (const {request, conflict, status, received, usage, matched, cost} of calls.values()) {
    result[status]++;
    if (conflict) result.conflicts++;
    else if (request.reason === 'AI_TIMEOUT') result.timeouts++;
    if (received) result.receipts++;
    if (usage) result.usageReceipts++;
    if (matched) result.matchedModelReceipts++;
    if (cost !== null) { result.knownCosts++; costs.push(cost); }
  }
  const total = sum(costs);
  result.missingCosts = calls.size - result.knownCosts;
  if (calls.size && !result.missingCosts && Number.isFinite(total)) result.modelCostHKD = total;
  result.effective = result.applied + result.hold;
  result.successPct = pct(result.effective, result.attempted);
  if (pairs.length) compare(calls, pairs, result);
  return result;
}

// Mirror autopilot-quota.safeModel for V1 only. Importing that module would
// load the provider; the redacted API intentionally accepts opaque aliases.
const v1Model = value => typeof value === 'string' && value.length <= 128 &&
  /^[a-z0-9][a-z0-9_.:-]*(?:\/[a-z0-9][a-z0-9_.:-]*)?$/i.test(value) &&
  !value.includes('..') && !/(?:^(?:[a-z]:|bearer)|(?:sk-|oc_sk_)[a-z0-9_-]{12,})/i.test(value)
  ? value : null;

// SQLite trim() needs the explicit ECMAScript WhiteSpace + LineTerminator set.
const trimSpaces = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005' +
  '\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

// V1 reserves one slot per account/day before dispatch. Its rowid is only
// a snapshot-local join key, not a provider invoice number. V1 never stores
// a frozen no-AI control, so no ap_goals data can create a pair here.
function readLedger(db) {
  // Validate inside SQL: only scalar receipt fields and the decision verdict
  // cross the boundary. Count distinct valid entries against the array length
  // to reject duplicates, non-objects and missing JSON keys (SQL NULL).
  const rows = db.prepare(`SELECT s.day,r.status,r.reason,CAST(s.rowid AS TEXT) AS id,
      json_type(r.body,'$.receipt.id') IS NULL AS localReceipt,
      CASE WHEN json_type(r.body,'$.receipt.id')='text' THEN json_extract(r.body,'$.receipt.id') END AS receiptId,
      CASE WHEN json_type(r.body,'$.receipt.model')='text' THEN json_extract(r.body,'$.receipt.model') END AS model,
      CASE WHEN json_type(r.body,'$.receipt.reportedModel')='text'
        THEN json_extract(r.body,'$.receipt.reportedModel') END AS reportedModel,
      EXISTS (SELECT 1 FROM json_each(r.body,'$.receipt.usage') u
        WHERE u.key IN ('inputTokens','outputTokens','totalTokens')
          AND u.type='integer' AND u.value BETWEEN 0 AND 9007199254740991) AS hasUsage,
      CASE WHEN json_type(r.body,'$.receipt.cost.amount') IN ('integer','real')
        THEN json_extract(r.body,'$.receipt.cost.amount') END AS amount,
      CASE WHEN json_type(r.body,'$.receipt.cost.currency')='text'
        THEN json_extract(r.body,'$.receipt.cost.currency') END AS currency,
      json_type(r.body,'$.decisionAt')='integer' AND json_extract(r.body,'$.decisionAt') BETWEEN r.at AND 9007199254740991
        AND json_extract(r.body,'$.proposal.generationStatus')='provider-response'
        AND (SELECT count(DISTINCT p.key) FROM json_each(r.body,'$.proposal') p
          WHERE p.key IN ('summary','counterargument') AND p.type='text'
          AND length(p.value)<=1200 AND length(trim(p.value,@spaces))>0)=2
        AND json_type(r.body,'$.proposal.targets')='array'
        AND json_array_length(r.body,'$.proposal.targets')<=8
        AND (
          SELECT count(DISTINCT CASE WHEN t.type='object' THEN CASE WHEN
            json_type(t.value,'$.symbol')='text' AND length(json_extract(t.value,'$.symbol'))=5
            AND json_extract(t.value,'$.symbol') NOT GLOB '*[^0-9]*'
            AND json_extract(t.value,'$.symbol')<>'00000' AND instr(json_extract(t.value,'$.symbol'),char(0))=0
            AND json_type(t.value,'$.weightPct') IN ('integer','real')
            AND json_extract(t.value,'$.weightPct') BETWEEN 0 AND 100
            AND json_type(t.value,'$.reason')='text' AND length(json_extract(t.value,'$.reason'))<=1200
            AND length(trim(json_extract(t.value,'$.reason'),@spaces))>0
            AND json_type(t.value,'$.citations')='array' AND json_array_length(t.value,'$.citations')=1
            AND json_type(t.value,'$.citations[0]')='text'
            AND length(json_extract(t.value,'$.citations[0]'))=64
            AND json_extract(t.value,'$.citations[0]') NOT GLOB '*[^a-f0-9]*'
            AND instr(json_extract(t.value,'$.citations[0]'),char(0))=0
            THEN json_extract(t.value,'$.symbol') END END)=count(*)
          AND count(DISTINCT CASE WHEN t.type='object' THEN json_extract(t.value,'$.citations[0]') END)=count(*)
          FROM json_each(r.body,'$.proposal.targets') t)
        AND json_type(r.body,'$.retainedOrders')='array'
        AND json_array_length(r.body,'$.retainedOrders')=(
          SELECT count(DISTINCT o.value) FROM json_each(r.body,'$.retainedOrders') o
          WHERE o.type='text' AND o.value GLOB 'O[1-9]*' AND substr(o.value,2) NOT GLOB '*[^0-9]*'
            AND instr(o.value,char(0))=0)
        AND ((r.status='APPLIED' AND r.reason IS NULL AND json_array_length(r.body,'$.proposal.targets')
                >json_array_length(r.body,'$.retainedOrders'))
          OR (r.status='HOLD' AND r.reason='CHOSE_NO_CHANGE'
                AND json_array_length(r.body,'$.proposal.targets')=0
                AND json_array_length(r.body,'$.retainedOrders')=0)
          OR (r.status='HOLD' AND r.reason='PENDING_ORDER_RETAINED'
                AND json_array_length(r.body,'$.retainedOrders')>0 AND json_array_length(r.body,'$.retainedOrders')
                =json_array_length(r.body,'$.proposal.targets'))) AS verified
    FROM ap_slots s LEFT JOIN (
      SELECT account,goal,day,at,status,reason,CASE WHEN json_valid(body) THEN body END AS body
      FROM ap_rounds) r
      ON r.account=s.account AND r.goal=s.goal AND r.day=s.day
    WHERE s.paid=1 ORDER BY s.day,s.rowid`).all({spaces: trimSpaces});
  const attempts = rows.map(r => ({
    id: r.id, source: 'live', paid: 1, status: r.status, reason: r.reason,
    decisionVerified: r.verified === 1,
    receipt: {id: r.localReceipt ? 'slot:' + r.id : key(r.receiptId) ? 'provider:' + r.receiptId : null,
      [usagePresent]: r.hasUsage === 1,
      model: v1Model(r.model), reportedModel: v1Model(r.reportedModel), cost: {amount: r.amount, currency: r.currency}}
  }));
  const result = auditAI({attempts});
  result.marketClosedChecks = db.prepare(`SELECT count(*) FROM ap_rounds r
    WHERE r.status='SKIPPED' AND r.reason='MARKET_CLOSED' AND NOT EXISTS (
      SELECT 1 FROM ap_slots s WHERE s.account=r.account AND s.day=r.day AND s.goal=r.goal AND s.paid=1
    )`).pluck().get();
  Object.assign(result, db.prepare(`SELECT count(*) AS goals,
    count(CASE WHEN state='SETTLED' AND json_extract(body,'$.book.state')='SETTLED'
      AND json_type(body,'$.book.settlement.cash') IN ('integer','real')
      AND json_type(body,'$.book.benchmark.settlement.cash') IN ('integer','real')
      THEN 1 END) AS settledGoals FROM ap_goals`).get());
  for (const [name, path, kind] of [['strategy', '$.book', 'STRATEGY'],
    ['benchmark', '$.book.benchmark', 'BENCHMARK']]) {
    for (const field of ['Orders', 'Fills']) {
      const counts = db.prepare(`SELECT
          count(CASE WHEN json_extract(item.value,'$.kind')=? THEN 1 END) AS ordinary,
          count(CASE WHEN json_extract(item.value,'$.kind')='EXIT' THEN 1 END) AS exits
        FROM ap_goals g, json_each(g.body,?) item
        WHERE item.type='object' AND (?=0 OR (
          json_type(item.value,'$.qty') IN ('integer','real') AND json_extract(item.value,'$.qty')>0))`)
        .get(kind, path + '.' + field.toLowerCase(), Number(field === 'Fills'));
      result[name + field] = counts.ordinary;
      result[name + 'Exit' + field] = counts.exits;
    }
  }
  return result;
}

function readAISnapshot(path) {
  let db;
  try {
    if (!key(path) || /^(?:[\\/]{2}|file:|:memory:)/i.test(path)) throw Error();
    const Database = require('better-sqlite3');
    db = new Database(path, {readonly: true, fileMustExist: true});
    db.pragma('query_only = ON');
    return db.transaction(() => {
      const meta = db.prepare('SELECT mode,version FROM ap_meta LIMIT 2').all();
      if (meta.length !== 1 || meta[0].mode !== 'live' || meta[0].version !== 1) throw Error();
      return readLedger(db);
    }).deferred();
  } catch {
    // Do not forward database errors: filenames and stored data are private.
    throw Error('INVALID_AI_SNAPSHOT');
  } finally {
    db?.close();
  }
}

module.exports = {auditAI, readAISnapshot};
