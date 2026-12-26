'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {auditAI, readAISnapshot} = require('../lib/net-edge-ai');

function request(id, status = 'APPLIED', goalId = 'ai-1') {
  return {id, goalId, status, source: 'live', decisionVerified: true,
    receipt: {id: 'receipt-' + id, model: 'private-model', reportedModel: 'private-model',
      cost: {currency: 'HKD', amount: 2}}};
}

test('deduplicated timeout is one attempt; nothing inferred without a denominator or a pair', () => {
  const one = {id: 'a', status: 'UNKNOWN', reason: 'AI_TIMEOUT'};
  const result = auditAI({attempts: [one, one]});
  assert.equal(result.attempted, 1);
  assert.equal(result.effective, 0);
  assert.equal(result.timeouts, 1);
  assert.equal(result.successPct, 0);
  assert.equal(result.incrementHKD, null);
  assert.equal(result.winPct, null);
  assert.equal(result.beatControlPct, null);
  assert.equal(auditAI({attempts: []}).successPct, null);
});

test('pre-dispatch FAILED does not imply a call; a paid slot overrides a broken round status', () => {
  const failure = {id: 'x', status: 'FAILED', reason: 'INTERNAL_ERROR'};
  const before = auditAI({attempts: [failure]});
  assert.equal(before.attempted, 0);
  assert.equal(before.successPct, null);
  const after = auditAI({attempts: [{...failure, paid: 1}, {id: 'y', paid: 1, status: null},
    {id: 'z', status: 'UNKNOWN', reason: 'INTERNAL_ERROR'}]});
  assert.equal(after.attempted, 3);
  assert.equal(after.unknown, 3);
  assert.equal(after.successPct, 0);
});

test('only actual slots enter the denominator; conflicting requests never count as decisions', () => {
  const a = request('a'), b = request('b', 'HOLD'), c = request('c');
  const result = auditAI({attempts: [a, structuredClone(a), b, c, {...c, status: 'HOLD'}, c,
    request('d', 'REJECTED'), request('e', 'SENT'), {...a, id: 'f', paid: 0},
    {...a, id: 'g', source: 'demo'}, {id: 'h', status: 'SKIPPED', reason: 'MARKET_CLOSED'}]});
  assert.equal(result.attempted, 5);
  assert.equal(result.applied, 1);
  assert.equal(result.hold, 1);
  assert.equal(result.rejected, 1);
  assert.equal(result.conflicts, 1);
  assert.equal(result.unknown, 2);
  assert.equal(result.effective, 2);
  assert.equal(result.successPct, 40);
  assert.equal(result.modelCostHKD, null);
  assert.doesNotMatch(JSON.stringify(result), /private|receipt-|ai-1|MARKET_CLOSED/);
});

test('receipts distinguish verified decisions from reported costs, including rejected calls', () => {
  const a = request('a'), b = request('b', 'REJECTED');
  b.receipt.cost = {currency: 'USD', amount: 0.5, fxToHKD: 7.8};
  b.receipt.reportedModel = 'other-model';
  const r = auditAI({attempts: [a, b, structuredClone(b)]});
  assert.equal(r.receipts, 2);
  assert.equal(r.matchedModelReceipts, 1);
  assert.equal(r.knownCosts, 2);
  assert.equal(r.missingCosts, 0);
  assert.equal(r.modelCostHKD, 5.9);
  const placeholder = {model: 'private-model', reportedModel: null, cost: null};
  const unknown = auditAI({attempts: [{...a, receipt: placeholder}, {...b, receipt: null}]});
  assert.equal(unknown.effective, 0);
  assert.equal(unknown.receipts, 0);
  assert.equal(unknown.missingCosts, 2);
  assert.equal(unknown.modelCostHKD, null);
});

test('an unknown charge is not zero; conflicting costs and shared receipt IDs are unusable', () => {
  const a = request('a'), b = request('b', 'HOLD');
  for (const cost of [null, {}, {amount: 0}, {amount: 0, currency: 'USD'},
    {amount: -1, currency: 'HKD'}, {amount: 2, currency: 'HKD', fxToHKD: 7},
    {amount: 2, currency: 'USD', fxToHKD: 0}, {amount: '2', currency: 'HKD'}]) {
    const other = {...b, receipt: {...b.receipt, cost}};
    const r = auditAI({attempts: [a, other]});
    assert.equal(r.effective, 2);
    assert.equal(r.knownCosts, 1);
    assert.equal(r.missingCosts, 1);
    assert.equal(r.modelCostHKD, null);
    assert.equal(auditAI({attempts: [b, other]}).conflicts, 1);
  }
  b.receipt.id = a.receipt.id;
  assert.equal(auditAI({attempts: [a, b]}).receipts, 0);
  assert.equal(auditAI({attempts: [a, b]}).effective, 0);
  for (const unverified of [{...a, source: undefined}, {...a, receipt: {...a.receipt, id: undefined}}]) {
    const r = auditAI({attempts: [unverified]});
    assert.equal(r.attempted, 1);
    assert.equal(r.receipts, 0);
    assert.equal(r.effective, 0);
  }
  assert.equal(auditAI({attempts: [a, b]}).knownCosts, 0);
  assert.equal(auditAI({attempts: [a, b]}).modelCostHKD, null);
  a.receipt.cost.amount = 0;
  assert.equal(auditAI({attempts: [a]}).modelCostHKD, 0);
  assert.throws(() => auditAI({attempts: [{status: 'APPLIED'}]}), /INVALID_AI_REQUEST/);
});

function match(n = 1) {
  const common = {frozen: true, settled: true, costsComplete: true, strategyFills: 2, startAt: n,
    capitalHKD: 10000, inputDigest: 'private-input', policyDigest: 'limit', matchingDigest: 'market'};
  const ai = {...common, id: 'ai-' + n, source: 'live-ai', usesAI: true, modelCostsIncluded: false,
    requestIds: ['call-' + n], tradingNetHKD: 15};
  const control = {...common, id: 'control-' + n, source: 'live-control', usesAI: false, tradingNetHKD: 18};
  return {ai, control};
}

test('a live reservation contradicted by a non-attempt is unknown in either order', () => {
  const a = request('call-1'), pair = match();
  pair.control.tradingNetHKD = 2;
  for (const patch of [{paid: 0}, {paid: false}, {status: 'FAILED'}, {status: 'SKIPPED', reason: 'MARKET_CLOSED'}]) {
    const other = {...a, ...patch};
    for (const attempts of [[a, other], [other, a]]) {
      const r = auditAI({attempts, pairs: [pair]});
      assert.equal(r.attempted, 1);
      assert.equal(r.conflicts, 1);
      assert.equal(r.unknown, 1);
      assert.equal(r.effective, 0);
      assert.equal(r.knownCosts, 0);
      assert.deepEqual(r.pairResults, [null]);
      unavailable(r);
    }
    assert.equal(auditAI({attempts: [other]}).attempted, 0);
  }
  const isolated = auditAI({attempts: [a, {...a, source: 'demo', paid: 0}], pairs: [pair]});
  assert.equal(isolated.incrementHKD, 11);
});

test('contradictory reasons cannot certify a decision or its paired gain', () => {
  const a = request('call-1'), pair = match();
  pair.control.tradingNetHKD = 2;
  for (const status of ['APPLIED', 'HOLD']) {
    for (const reason of ['MARKET_CLOSED', 'AI_MODEL_MISMATCH', 'AI_RATE_LIMITED', 'STALE_AUTHORIZATION_OR_DATE']) {
      const r = auditAI({attempts: [{...a, status, reason}], pairs: [pair]});
      assert.equal(r.attempted, 1);
      assert.equal(r.unknown, 1);
      assert.equal(r.effective, 0);
      assert.equal(r.knownCosts, 1);
      assert.deepEqual(r.pairResults, [null]);
      unavailable(r);
    }
  }
  for (const reason of ['CHOSE_NO_CHANGE', 'PENDING_ORDER_RETAINED']) {
    assert.equal(auditAI({attempts: [{...a, reason}]}).unknown, 1);
    assert.equal(auditAI({attempts: [{...a, status: 'HOLD', reason}]}).hold, 1);
  }
});

test('each matched leg is net of all execution costs; charge known rejection and model costs once', () => {
  const a = request('call-1'), b = request('reject', 'REJECTED');
  b.receipt.cost = {amount: 0.5, currency: 'USD', fxToHKD: 7.8};
  const pair = match();
  pair.ai.requestIds.push(b.id);
  const r = auditAI({attempts: [a, a, b], pairs: [pair]});
  assert.equal(r.validPairs, 1);
  assert.equal(r.winPct, 100);
  assert.equal(r.beatControlPct, 0);
  assert.deepEqual(r.pairResults, [
    {aiNetHKD: 9.1, modelCostHKD: 5.9, controlNetHKD: 18, incrementHKD: -8.9}
  ]);
  assert.equal(r.incrementHKD, -8.9);
  assert.doesNotMatch(JSON.stringify(r), /private|receipt-|ai-1|call-|control-|live-ai/);
});

test('ties are not wins, even for floating point sums, and tiny model fees are not free', () => {
  const a = request('call-1'), pair = match();
  pair.control.tradingNetHKD = 0;
  a.receipt.cost.amount = 0.3;
  pair.ai.tradingNetHKD = 0.1 + 0.2;
  const result = () => auditAI({attempts: [a], pairs: [pair]});
  assert.equal(result().incrementHKD, 0);
  assert.equal(result().winPct, 0);
  assert.equal(result().beatControlPct, 0);
  a.receipt.cost.amount = 0.000009;
  pair.ai.tradingNetHKD = 0;
  assert.equal(result().incrementHKD, -0.000009);
  a.receipt.cost.amount = 99999.9;
  pair.ai.tradingNetHKD = 100000;
  pair.control.tradingNetHKD = 0.1;
  assert.equal(result().incrementHKD, 0);
  assert.equal(result().beatControlPct, 0);
});

test('invalid evidence containers and noncurrency or underflowed costs fail closed', () => {
  assert.throws(() => auditAI({pairs: {length: 'private'}}), /INVALID_AI_EVIDENCE/);
  assert.throws(() => auditAI({attempts: ''}), /INVALID_AI_EVIDENCE/);
  const a = request('call-1');
  for (const cost of [{currency: 'ZZZ', amount: 1, fxToHKD: 1},
    {currency: 'USD', amount: Number.MIN_VALUE, fxToHKD: 0.1}]) {
    a.receipt.cost = cost;
    const r = auditAI({attempts: [a], pairs: [match()]});
    unavailable(r);
    assert.equal(r.knownCosts, 0);
  }
});

function unavailable(result) {
  assert.equal(result.incrementHKD, null);
  assert.equal(result.winPct, null);
  assert.equal(result.beatControlPct, null);
}

test('non-live, non-frozen, unmatched, unsettled or unfilled evidence is never a control', () => {
  for (const patch of [{source: 'historical'}, {usesAI: true}, {requestIds: ['call-1']},
    {inputDigest: 'other'}, {policyDigest: 'other'}, {matchingDigest: 'other'}, {startAt: 2},
    {capitalHKD: 200}, {settled: false}, {strategyFills: 0}, {costsComplete: false},
    {tradingNetHKD: null}, {frozen: false}, {id: 'ai-1'}]) {
    const pair = match();
    Object.assign(pair.control, patch);
    const r = auditAI({attempts: [request('call-1')], pairs: [pair]});
    unavailable(r);
    assert.deepEqual(r.pairResults, [null]);
  }
  for (const patch of [{source: 'demo'}, {usesAI: false}, {strategyFills: 0}, {settled: false},
    {modelCostsIncluded: true}, {requestIds: []}, {requestIds: ['call-1', 'call-1']}]) {
    const pair = match();
    Object.assign(pair.ai, patch);
    unavailable(auditAI({attempts: [request('call-1')], pairs: [pair]}));
  }
});

test('missing cost or decision proof, unknown call, or omitted same-goal rejection blocks its pair', () => {
  const a = request('call-1');
  for (const attempts of [[a, request('omitted', 'REJECTED')], [a, {...a, status: 'HOLD'}],
    [{...a, status: 'SENT'}], [{...a, status: 'REJECTED'}], [{...a, source: 'demo'}],
    [{...a, decisionVerified: false}], [{...a, receipt: null}], [{...a, goalId: 'other'}],
    [{...a, receipt: {...a.receipt, id: undefined}}],
    [{...a, receipt: {...a.receipt, cost: {amount: 1, currency: 'USD'}}}]]) {
    const r = auditAI({attempts, pairs: [match()]});
    unavailable(r);
    assert.equal(r.validPairs, 0);
  }
});

test('requests, control legs and receipts cannot be reused, not even by a later invalid pair', () => {
  for (const collision of ['request', 'control', 'receipt']) {
    const a = request('call-1'), b = request('call-2', 'APPLIED', 'ai-2');
    const pairs = [match(1), match(2)];
    if (collision === 'request') pairs[1].ai.requestIds.push(a.id);
    if (collision === 'control') pairs[1].control.id = pairs[0].control.id;
    if (collision === 'receipt') b.receipt.id = a.receipt.id;
    const r = auditAI({attempts: [a, b], pairs});
    unavailable(r);
    assert.deepEqual(r.pairResults, [null, null]);
  }
});

test('incomplete coverage never extrapolates a positive pair to all goals', () => {
  const attempts = [request('call-1'), request('call-2', 'APPLIED', 'ai-2')];
  const pairs = [match(1), match(2)];
  pairs[0].control.tradingNetHKD = 2;
  pairs[1].ai.tradingNetHKD = -1;
  const r = auditAI({attempts, pairs});
  assert.equal(r.winPct, 50);
  assert.equal(r.beatControlPct, 50);
  assert.equal(r.incrementHKD, -10);
  unavailable(auditAI({attempts, pairs: [pairs[0]]}));
  pairs[1].ai.settled = false;
  const partial = auditAI({attempts, pairs});
  assert.equal(partial.validPairs, 1);
  assert.equal(partial.pairResults[0].incrementHKD, 11);
  assert.equal(partial.pairResults[1], null);
  unavailable(partial);
});

test('conflicting goal ownership invalidates every implicated goal regardless of input order', () => {
  const first = request('conflict', 'REJECTED', 'other'), second = {...first, goalId: 'ai-1'};
  for (const conflicts of [[first, second], [second, first]]) {
    const attempts = [request('call-1'), request('call-2', 'APPLIED', 'ai-2'), ...conflicts];
    const r = auditAI({attempts, pairs: [match(1), match(2)]});
    unavailable(r);
    assert.equal(r.validPairs, 1);
    assert.equal(r.pairResults[0], null);
    assert.equal(r.pairResults[1].incrementHKD, -5);
  }
});

test('nonfinite totals or differences cannot be evaluated as ties', () => {
  const a = request('call-1'), b = request('overflow', 'REJECTED'), pair = match();
  pair.ai.requestIds.push(b.id);
  a.receipt.cost.amount = b.receipt.cost.amount = Number.MAX_VALUE;
  const check = () => assert.deepEqual(auditAI({attempts: [a, b], pairs: [pair]}).pairResults, [null]);
  check();
  b.receipt.cost.amount = 0;
  pair.ai.tradingNetHKD = -Number.MAX_VALUE;
  check();
  a.receipt.cost.amount = 0;
  pair.control.tradingNetHKD = Number.MAX_VALUE;
  check();
});

function snapshot(t, fixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-edge-ai-'));
  const file = path.join(dir, 'private-test.sqlite');
  t.after(() => {
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  });
  const db = new Database(file);
  try {
    db.exec(`CREATE TABLE ap_meta(mode TEXT, version INTEGER);
      INSERT INTO ap_meta VALUES('live',1);
      CREATE TABLE ap_slots(account TEXT,day TEXT,asof TEXT,goal TEXT,paid INTEGER,PRIMARY KEY(account,day));
      CREATE TABLE ap_rounds(goal TEXT,account TEXT,day TEXT,at INTEGER,status TEXT,reason TEXT,body TEXT,
        evidence TEXT,PRIMARY KEY(goal,day));
      CREATE TABLE ap_goals(id TEXT PRIMARY KEY,account TEXT,created INTEGER,state TEXT,body TEXT);`);
    fixture(db);
  } finally { db.close(); }
  return file;
}

test('snapshot rejects demo, wrong version, ambiguous metadata and missing files without creating one', t => {
  for (const sql of ["UPDATE ap_meta SET mode='demo'", 'UPDATE ap_meta SET version=2',
    "INSERT INTO ap_meta VALUES('live',1)", 'DELETE FROM ap_meta']) {
    const file = snapshot(t, db => db.exec(sql));
    assert.throws(() => readAISnapshot(file), /^Error: INVALID_AI_SNAPSHOT$/);
    assert.throws(() => readAISnapshot(file + '.missing'), /^Error: INVALID_AI_SNAPSHOT$/);
    assert.equal(fs.existsSync(file + '.missing'), false);
  }
});

function addRounds(db) {
  const slot = db.prepare("INSERT INTO ap_slots VALUES('private-account',?,?,'private-goal',?)");
  const round = db.prepare("INSERT INTO ap_rounds VALUES('private-goal',?,?,1,?,?,?,'private-evidence')");
  return (day, status, reason, body, paid = 1, account = 'private-account') => {
    if (paid !== null) slot.run(day, day, paid);
    round.run(account, day, status, reason, JSON.stringify(body));
  };
}

function proposal() {
  const receipt = {model: 'private-model', reportedModel: 'private-model', cost: {amount: 1, currency: 'HKD'}};
  const target = {symbol: '09001', weightPct: 5, reason: 'private-reason', citations: ['a'.repeat(64)]};
  return {receipt, decisionAt: 2, retainedOrders: [], proposal: {generationStatus: 'provider-response',
    targets: [target], summary: 'private-text', counterargument: 'private-risk'}};
}

function ledger(db) {
  const add = addRounds(db), decision = proposal(), {receipt} = decision;
  add('day1', 'APPLIED', null, decision);
  add('day2', 'HOLD', 'CHOSE_NO_CHANGE', {...decision, proposal: {...decision.proposal, targets: []}});
  add('day3', 'REJECTED', 'AI_MODEL_MISMATCH', {receipt: {...receipt, reportedModel: 'wrong',
    cost: {amount: 1, currency: 'USD'}}});
  add('day4', 'SENT', null, {});
  add('day5', 'APPLIED', null, decision, 1, 'other-account');
  add('day6', 'UNKNOWN', 'AI_TIMEOUT', {receipt: {model: 'private-model', reportedModel: null, cost: null}});
  add('day7', 'APPLIED', null, {receipt});
  add('day8', 'HOLD', 'PENDING_ORDER_RETAINED', {...decision, retainedOrders: ['O1'],
    receipt: {...receipt, reportedModel: 'wrong'}});
  add('day9', 'SKIPPED', 'MARKET_CLOSED', {}, null);
  add('day10', 'APPLIED', null, decision, 0);
  const goal = db.prepare("INSERT INTO ap_goals VALUES(?,'private-account',1,?,?)");
  const sleeve = kind => ({orders: [{kind}, {kind: 'EXIT'}], fills: [{kind, qty: 1}, {kind: 'EXIT', qty: 1}],
    settlement: {cash: 101, at: 3, netReturnPct: 1}});
  const book = {...sleeve('STRATEGY'), state: 'SETTLED', benchmark: sleeve('BENCHMARK')};
  book.benchmark.orders.push({kind: 'BENCHMARK'});
  book.benchmark.fills.push({kind: 'BENCHMARK', qty: 1});
  goal.run('private-goal', 'SETTLED', JSON.stringify({book, authorization: 'private-token'}));
  const empty = {orders: [], fills: [], settlement: null};
  goal.run('other-goal', 'RUNNING', JSON.stringify({book: {...empty, state: 'RUNNING', benchmark: empty}}));
}

test('usage-only receipts count only as receipts, with zero accepted and no token totals exposed', t => {
  const samples = [{inputTokens: 0}, {outputTokens: 123456}, {totalTokens: 789012},
    {inputTokens: null, outputTokens: 0, totalTokens: null}, {inputTokens: -1}, {inputTokens: false},
    {totalTokens: 2.5}, {inputTokens: '1'}, {outputTokens: 2 ** 53}, {}, null];
  const attempts = samples.map((usage, i) => ({...request(String(i)), receipt: {
    id: 'id-' + i, model: 'private-model', reportedModel: null, cost: null, usage}}));
  const file = snapshot(t, db => {
    const add = addRounds(db);
    db.transaction(() => {
      for (const {id, receipt} of attempts) add(id, 'APPLIED', null, {...proposal(), receipt});
    })();
  });
  for (const r of [auditAI({attempts}), readAISnapshot(file)]) {
    assert.equal(r.receipts, 4);
    assert.equal(r.usageReceipts, 4);
    assert.equal(r.matchedModelReceipts, 0);
    assert.equal(r.knownCosts, 0);
    assert.equal(r.effective, 0);
    assert.doesNotMatch(JSON.stringify(r), /123456|789012|Tokens|private/);
  }
});

test('malformed model, identifiers, targets and retained orders cannot certify decisions', t => {
  const base = proposal(), {receipt} = base, [target] = base.proposal.targets;
  const targets = (...items) => ({...base, proposal: {...base.proposal, targets: items}});
  const bad = [{...base, receipt: {...receipt, model: {}, reportedModel: {}}},
    {...base, receipt: {...receipt, model: [], reportedModel: []}},
    ...[null, false, {}, [], '', ' '].map(id => ({...base, receipt: {...receipt, id}})),
    targets(null), targets({}), targets('bad'), targets(target, {...target, citations: ['b'.repeat(64)]}), targets(),
    ...[{symbol: ''}, {symbol: {}}, {symbol: 'bad symbol'}, {weightPct: -1}, {weightPct: 101},
      {weightPct: '5'}, {weightPct: false}, {reason: null}, {reason: ' '}, {reason: 'a'.repeat(1201)},
      {citations: null}, {citations: ['a', 'b']}, {citations: [{}]}, {citations: ['']}]
      .map(patch => targets({...target, ...patch})),
    ...[null, {}, 'bad', undefined].map(retainedOrders => ({...base, retainedOrders})),
    {...base, proposal: {...base.proposal, counterargument: ''}},
    {...base, proposal: {...base.proposal, summary: {}}}];
  const invalidHolds = [[null], [''], [' '], [1], ['O1', 'O1']];
  const file = snapshot(t, db => {
    const add = addRounds(db);
    db.transaction(() => {
      bad.forEach((body, i) => add('bad-' + i, 'APPLIED', null, body));
      invalidHolds.forEach((ids, i) => add('invalid-hold-' + i, 'HOLD', 'PENDING_ORDER_RETAINED',
        {...targets(...ids.map((_, n) => ({...target, symbol: '0900' + n, citations: [String(n).repeat(64)]}))),
          retainedOrders: ids}));
      add('good', 'APPLIED', null, base);
      add('retained', 'HOLD', 'PENDING_ORDER_RETAINED', {...base, retainedOrders: ['O1']});
    })();
  });
  const r = readAISnapshot(file);
  assert.equal(r.attempted, bad.length + invalidHolds.length + 2);
  assert.equal(r.applied, 1);
  assert.equal(r.hold, 1);
  assert.equal(r.unknown, r.attempted - 2);
  assert.doesNotMatch(JSON.stringify(r), /private|09001|bad-|O1|aaaaaaaa/);
});

test('V1 model names obey the desk format; redacted aliases are independent of that syntax', t => {
  const invalid = ['bad model', 'two/extra/parts', 'name..part', 'a'.repeat(129), 'bearer-invalid'];
  const file = snapshot(t, db => {
    const add = addRounds(db);
    [...invalid, 'vendor/model-v1.0:large'].forEach((model, i) => {
      const body = proposal();
      body.receipt.model = body.receipt.reportedModel = model;
      add(String(i), 'APPLIED', null, body);
    });
  });
  const r = readAISnapshot(file);
  assert.equal(r.matchedModelReceipts, 1);
  assert.equal(r.effective, 1);
  assert.equal(r.unknown, invalid.length);
  assert.equal(r.knownCosts, invalid.length + 1);
  const a = request('alias');
  a.receipt.model = a.receipt.reportedModel = 'alias A';
  assert.equal(auditAI({attempts: [a]}).effective, 1);
});

test('V1 requires canonical HK symbols and a distinct lowercase 64-hex citation per target', t => {
  const [target] = proposal().proposal.targets;
  const second = {...target, symbol: '09002', citations: ['b'.repeat(64)]};
  const invalid = [[target, {...second, citations: target.citations}],
    ...['x', 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(65)].map(id => [{...target, citations: [id]}]),
    ...['00000', '9001', '09001.HK', 'ABCDE', '123456'].map(symbol => [{...target, symbol}])];
  const file = snapshot(t, db => {
    const add = addRounds(db);
    [...invalid, [target, second]].forEach((targets, i) => {
      const body = proposal();
      body.proposal.targets = targets;
      add(String(i), 'APPLIED', null, body);
    });
  });
  const r = readAISnapshot(file);
  assert.equal(r.effective, 1);
  assert.equal(r.unknown, invalid.length);
  assert.equal(r.knownCosts, invalid.length + 1);
});

test('V1 allows eight independent targets but cannot certify nine', t => {
  const file = snapshot(t, db => {
    const add = addRounds(db);
    for (const length of [8, 9]) {
      const body = proposal(), [target] = body.proposal.targets;
      body.proposal.targets = Array.from({length}, (_, n) => ({...target,
        symbol: '0900' + (n + 1), citations: [String(n).repeat(64)]}));
      add(String(length), 'APPLIED', null, body);
    }
  });
  const r = readAISnapshot(file);
  assert.equal(r.applied, 1);
  assert.equal(r.unknown, 1);
  assert.equal(r.knownCosts, 2);
});

test('V1 rejects text consisting entirely of ECMAScript whitespace in any required field', t => {
  const file = snapshot(t, db => {
    const add = addRounds(db);
    db.transaction(() => {
      for (const space of ['\u2003', '\u1680\u200a\u2028\u2029', '\u202f\u205f\ufeff']) {
        for (const field of ['summary', 'counterargument', 'reason']) {
          const body = proposal();
          const obj = field === 'reason' ? body.proposal.targets[0] : body.proposal;
          obj[field] = space;
          add(String(space.charCodeAt(0)) + field, 'APPLIED', null, body);
        }
      }
      const valid = proposal();
      valid.proposal.summary = '\u2003valid\ufeff';
      add('valid', 'APPLIED', null, valid);
    })();
  });
  const r = readAISnapshot(file);
  assert.equal(r.applied, 1);
  assert.equal(r.unknown, 9);
  assert.equal(r.knownCosts, 10);
});

test('V1 retained order ids exclude benchmark and noncanonical ids', t => {
  const invalid = ['B1', 'X1', 'O', 'O0', 'O01', 'O-1', 'O1a', 'O1.2'];
  const file = snapshot(t, db => {
    const add = addRounds(db);
    [...invalid, 'O12'].forEach((id, i) => add(String(i), 'HOLD', 'PENDING_ORDER_RETAINED',
      {...proposal(), retainedOrders: [id]}));
  });
  const r = readAISnapshot(file);
  assert.equal(r.hold, 1);
  assert.equal(r.unknown, invalid.length);
  assert.equal(r.knownCosts, invalid.length + 1);
});

test('only absent V1 receipt ids may use a local slot; explicit ids are in a separate namespace', t => {
  const file = snapshot(t, db => {
    const add = addRounds(db);
    add('1', 'APPLIED', null, proposal());
    for (const [day, id] of [['2', 'slot:1'], ['3', 'shared'], ['4', 'shared'], ['5', null]]) {
      const body = proposal();
      body.receipt.id = id;
      add(day, 'APPLIED', null, body);
    }
  });
  const r = readAISnapshot(file);
  assert.equal(r.attempted, 5);
  assert.equal(r.receipts, 2);
  assert.equal(r.effective, 2);
  assert.equal(r.unknown, 3);
});

test('a malformed round JSON body cannot erase a paid slot or invalidate separate evidence', t => {
  const file = snapshot(t, db => {
    const add = addRounds(db);
    add('before', 'APPLIED', null, proposal());
    add('after', 'APPLIED', null, proposal());
    db.exec("UPDATE ap_rounds SET body='not-valid-json' WHERE day='before'");
  });
  const r = readAISnapshot(file);
  assert.equal(r.attempted, 2);
  assert.equal(r.effective, 1);
  assert.equal(r.unknown, 1);
  assert.equal(r.missingCosts, 1);
});

test('read-only snapshot leaves SENT untouched and separates strategies, benchmark, exits and checks', t => {
  const file = snapshot(t, ledger);
  const before = fs.readFileSync(file);
  const r = readAISnapshot(file);
  assert.deepEqual(readAISnapshot(file), r);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  const expected = {attempted: 8, effective: 2, successPct: 25, applied: 1, hold: 1, rejected: 1,
    unknown: 5, timeouts: 1, receipts: 5, matchedModelReceipts: 3, knownCosts: 4, missingCosts: 4,
    modelCostHKD: null, marketClosedChecks: 1, strategyOrders: 1, strategyFills: 1, benchmarkOrders: 2,
    benchmarkFills: 2, strategyExitOrders: 1, strategyExitFills: 1, benchmarkExitOrders: 1,
    benchmarkExitFills: 1, goals: 2, settledGoals: 1, validPairs: 0, pairs: 0};
  for (const [k, v] of Object.entries(expected)) assert.equal(r[k], v, k);
  unavailable(r);
  assert.deepEqual(r.pairResults, []);
  assert.doesNotMatch(JSON.stringify(r), /private|secret|other-|day\d|AI_TIMEOUT|provider-response/);
});

test('snapshot rejects non-file inputs and does not credit contradictory proposal or receipt data', t => {
  const file = snapshot(t, db => {
    ledger(db);
    db.exec(`UPDATE ap_rounds SET body=json_set(body,'$.receipt.id','duplicate') WHERE day IN ('day1','day3');
      UPDATE ap_rounds SET reason='PENDING_ORDER_RETAINED' WHERE day='day2';
      UPDATE ap_rounds SET body=json_set(body,'$.receipt.reportedModel','private-model',
        '$.proposal.generationStatus','demo-local-rule') WHERE day='day8';
      UPDATE ap_goals SET body=json_remove(body,'$.book.benchmark.settlement') WHERE state='SETTLED';`);
  });
  const r = readAISnapshot(file);
  assert.equal(r.effective, 0);
  assert.equal(r.receipts, 3);
  assert.equal(r.settledGoals, 0);
  assert.throws(() => readAISnapshot(fs.readFileSync(file)), /INVALID_AI_SNAPSHOT/);
});
