'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const {createBook,advanceBook,applyProposal,pauseBook,stopBook} = require('../lib/mandate-book');

// All dates, prices and fill observations in this suite are local fixtures.
const cfg = {mode:'hk',currency:'HKD',symbols:['A','B'],capital:1000,targetPct:80,lossPct:20,
  endDate:'2026-12-01',singlePct:80,grossPct:100,turnoverPct:100,feeBps:0,slippageBps:0};
const d = n => '2026-11-' + n;
const time = n => ({day:d(n),at:Date.parse(d(n)+'T10:30:00Z')});
const bar = (n,open,close=open,volume=100) => ({date:d(n),open,close,high:Math.max(open,close),low:Math.min(open,close),volume});
const step = (b,c,n,bars) => advanceBook(b,c,{...time(n),bars});
const start = c => step(createBook(c,time(16).at),c,16,{A:[bar(13,10)],B:[bar(13,10)]});
const propose = (b,c,n,weights) => applyProposal(b,c,{...time(n),targets:Object.entries(weights).map(([symbol,weightPct])=>({symbol,weightPct}))});
const near = (a,b,eps=1e-6) => assert.ok(Math.abs(a-b)<eps,'expected '+a+' near '+b);

test('one shared pot, identical outcome across symbol/proposal order, including fees and benchmark sleeves',()=>{
  const run = reverse => {
    const c = {...cfg,symbols:reverse?['B','A']:['A','B'],singlePct:50,feeBps:100,slippageBps:50};
    let b = start(c);
    assert.equal(b.cashPct,100); assert.equal(b.netReturnPct,0);
    b = propose(b,c,16,reverse?{B:50,A:50}:{A:50,B:50});
    assert.equal(b.reservedCash,1000); assert.equal(b.availableCash,0);
    const before = JSON.stringify(b);
    let s = step(b,c,17,{B:[bar(16,10)],A:[bar(16,10)]});
    assert.equal(s.fills.length,0,'a recently received but same-decision-day open is not eligible');
    s = step(s,c,18,{A:[bar(17,10)],B:[bar(17,10)]});
    assert.equal(JSON.stringify(b),before,'input is never mutated');
    assert.equal(s.fills.length,2); assert.equal(s.benchmark.fills.length,2);
    near(s.positions.A.qty,s.positions.B.qty);
    assert.ok(s.positions.A.weightPct <= 50+1e-7);
    assert.ok(s.cash >= 0 && s.cash < 1e-5);
    near(s.nav,s.cash+s.positions.A.marketValue+s.positions.B.marketValue);
    near(s.nav,s.benchmark.nav); near(s.nav,1000-s.fees-s.slippage);
    assert.deepEqual(s,step(JSON.parse(JSON.stringify(s)),c,18,{A:[bar(17,999)],B:[bar(17,999)]}));
    return s;
  };
  assert.deepEqual(run(false),run(true));
});

test('turnover and weights reject the entire proposal, including implicit unchanged exposure',()=>{
  const c = {...cfg,singlePct:70,grossPct:75,turnoverPct:60};
  const orig = start(c), saved = JSON.stringify(orig);
  for (const [target, code] of [[{A:30,C:5},'UNKNOWN_SYMBOL'],[{A:-1},'INVALID_WEIGHT'],
    [{A:71},'SINGLE_LIMIT'],[{A:45,B:35},'GROSS_LIMIT'],[{A:40,B:25},'TURNOVER_LIMIT']]) {
    assert.throws(()=>propose(orig,c,16,target),{code});
  }
  assert.equal(JSON.stringify(orig),saved);
  let b = propose(orig,c,16,{A:50});
  b = step(b,c,18,{A:[bar(17,10)],B:[bar(17,10)]});
  assert.throws(()=>propose(b,c,18,{B:30}),{code:'GROSS_LIMIT'});
  const wait = propose(b,c,18,{}); assert.deepEqual(wait.orders,b.orders);
  b = propose(b,c,18,{B:20});
  b = step(b,c,20,{A:[bar(19,10)],B:[bar(19,10)]});
  near(b.positions.A.weightPct,50); near(b.positions.B.weightPct,20);
});

test('overnight gap does not permit overdraft / cap breach; close is never an opening sizing input',()=>{
  const c = {...cfg,singlePct:50,grossPct:80,feeBps:100,slippageBps:50};
  const b = propose(start(c),c,16,{A:50,B:30});
  const facts = step(b,c,18,{A:[bar(17,25)],B:[bar(17,10)]});
  const moved = step(b,c,18,{A:[bar(17,25,35)],B:[bar(17,10,1)]});
  assert.deepEqual(facts.fills,moved.fills);
  assert.ok(facts.fills[0].requestedQty>facts.fills[0].qty);
  assert.ok(facts.fills[0].reason);
  assert.ok(facts.positions.A.weightPct<=50+1e-7);
  assert.ok(facts.positions.A.weightPct+facts.positions.B.weightPct<=80+1e-7);
  assert.ok(facts.cash>=0);
});

test('a target lock cancels unfilled strategy buys; partial liquidation waits for later real opens with honest final proceeds',()=>{
  const c = {...cfg,symbols:['A','B','C'],targetPct:5,feeBps:20,slippageBps:10};
  let b = propose(start(c),c,16,{A:30,B:30});
  b = step(b,c,18,{A:[bar(17,10)],B:[bar(17,10)],C:[bar(17,10)]});
  b = propose(b,c,18,{C:15});
  b = step(b,c,20,{A:[bar(19,10,14)],B:[bar(19,10)],C:[]});
  assert.equal(b.state,'EXIT_PENDING'); assert.deepEqual(b.trigger.reasons,['TARGET']);
  assert.equal(b.trigger.valuationDay,d(19));
  assert.equal(b.orders.find(o=>o.symbol==='C').status,'CANCELLED');
  assert.equal(b.orders.filter(o=>o.kind==='EXIT').length,2);
  assert.throws(()=>propose(b,c,20,{A:70}),{code:'RISK_LOCKED'});
  const trigger = copyJSON(b.trigger);
  b = step(b,c,23,{A:[bar(20,7)],B:[],C:[]});
  assert.equal(b.fills.length,2,'cannot backfill exit at trigger-day open even if it is only now certified');
  b = step(b,c,24,{A:[bar(23,7)],B:[],C:[]});
  assert.equal(b.state,'EXIT_PENDING'); assert.deepEqual(Object.keys(b.positions),['B']);
  assert.equal(b.complete,false); assert.equal(b.nav,null); assert.equal(b.netReturnPct,null);
  assert.equal(b.settlement,null); assert.deepEqual(b.trigger,trigger);
  b = step(b,c,25,{B:[bar(24,8)],A:[],C:[bar(24,10)]});
  assert.equal(b.state,'SETTLED'); assert.deepEqual(b.positions,{});
  near(b.settlement.nav,b.cash); near(b.settlement.netReturnPct,pctOf(b.cash,1000));
  assert.ok(b.settlement.netReturnPct<trigger.netReturnPct);
  near(b.settlement.differencePct,b.settlement.netReturnPct-trigger.netReturnPct);
  near(b.settlement.differenceAmount,b.settlement.openGapPnl-b.settlement.exitFees-b.settlement.exitSlippage);
  assert.equal(b.settlement.reason,'OPEN_GAP_AND_EXECUTION_COSTS');
  assert.equal(b.fills.length,4); assert.deepEqual(b,step(b,c,26,{A:[bar(25,20)]}));
});
const copyJSON = v => JSON.parse(JSON.stringify(v));
const pctOf = (n,base) => (n/base-1)*100;

test('a paused book cancels buys but maintains loss/expiry protections, including both simultaneous reasons',()=>{
  const c = {...cfg,lossPct:5,endDate:d(20)};
  let b = propose(start(c),c,16,{A:50});
  b = step(b,c,18,{A:[bar(17,10)],B:[bar(17,10)]});
  b = propose(b,c,18,{B:20}); b = pauseBook(b,c,time(18));
  assert.equal(b.state,'PAUSED'); assert.equal(b.orders.at(-1).reason,'PAUSED');
  assert.throws(()=>propose(b,c,18,{A:55}),{code:'RISK_LOCKED'});
  b = step(b,c,20,{A:[bar(19,10,8)],B:[bar(19,10)]});
  assert.deepEqual(b.trigger.reasons,['LOSS','EXPIRY']); near(b.trigger.nav,900);
  assert.ok(!b.fills.some(f=>f.symbol==='B'));
  const replay = pauseBook(b,c,time(20)); assert.deepEqual(replay,b);
});

test('missing marks block new buys/targets; expiry without price is unconditional even when paused',()=>{
  const c = {...cfg,endDate:d(23),targetPct:5};
  let b = propose(start(c),c,16,{A:30,B:30});
  b = step(b,c,18,{A:[bar(17,10)],B:[bar(17,10)]});
  b = propose(b,c,18,{A:40});
  b = step(b,c,20,{A:[bar(19,10,40)],B:[]});
  assert.equal(b.state,'RUNNING'); assert.equal(b.complete,false); assert.equal(b.nav,null);
  assert.equal(b.orders.at(-1).status,'REJECTED');
  assert.equal(b.orders.at(-1).reason,'INCOMPLETE_OPEN_VALUATION');
  assert.throws(()=>propose(b,c,20,{A:20}),{code:'INCOMPLETE_VALUATION'});
  b = pauseBook(b,c,time(20));
  b = step(b,c,23,{A:[],B:[]});
  assert.equal(b.state,'EXIT_PENDING'); assert.equal(b.trigger.nav,null);
  assert.equal(b.trigger.netReturnPct,null); assert.deepEqual(b.trigger.reasons,['EXPIRY']);
  assert.equal(b.orders.filter(o=>o.kind==='EXIT').length,2);
});

test('sell-first switch may use only sale proceeds actually credited; opening turnover uses a single frozen NAV',()=>{
  const c = {...cfg,singlePct:100,grossPct:100,turnoverPct:100};
  let b = propose(start(c),c,16,{A:100});
  b = step(b,c,18,{A:[bar(17,10)],B:[bar(17,10)]});
  near(b.cash,0);
  b = propose(b,c,18,{A:50,B:50});
  const missing = step(b,c,20,{B:[bar(19,10)]});
  assert.equal(missing.fills.length,1,'missing sale must not fund a buy');
  b = step(b,c,20,{A:[bar(19,10)],B:[bar(19,10)]});
  assert.deepEqual(b.fills.slice(-2).map(x=>x.side),['SELL','BUY']);
  near(b.positions.A.weightPct,50); near(b.positions.B.weightPct,50); near(b.cash,0);
  near(b.turnovers[d(19)].used,b.turnovers[d(19)].baseNav);
  const stop = stopBook(b,c,{...time(20),reason:'MANUAL'});
  assert.deepEqual(stop.trigger.reasons,['MANUAL']); assert.equal(stop.reservedCash,0);
});

test('restart beyond expiry cannot backdate a purchase or exit decision; no synthetic weekend or zero-volume fill',()=>{
  const c = {...cfg,endDate:d(20)};
  const b = propose(start(c),c,16,{A:40});
  const halted = step(b,c,19,{A:[bar(17,10,10,0)]});
  assert.equal(halted.orders[0].status,'PENDING');
  const late = step(halted,c,24,{A:[bar(23,10)]});
  assert.equal(late.state,'SETTLED'); assert.equal(late.fills.length,0);
  assert.equal(late.orders[0].status,'CANCELLED'); near(late.settlement.nav,1000);
});

test('drawdown measures peak versus today, not loss versus capital',()=>{
  const c = {...cfg,symbols:['A'],singlePct:100};
  let b = propose(start(c),c,16,{A:100});
  b = step(b,c,18,{A:[bar(17,10,15)]});
  b = step(b,c,20,{A:[bar(19,15,12)]});
  near(b.netReturnPct,20); near(b.lossFromCapitalPct,0); near(b.drawdownPct,20); near(b.peakNav,1500);
});

test('first later confirmed independent liquidation can arrive out of order, without retroactively changing valuations',()=>{
  const c = {...cfg,singlePct:50};
  let b = propose(start(c),c,16,{A:40,B:40});
  b = step(b,c,18,{A:[bar(17,10)],B:[bar(17,10)]});
  b = stopBook(b,c,{...time(18),reason:'MANUAL'});
  b = step(b,c,23,{A:[bar(20,11)],B:[]});
  assert.equal(b.state,'EXIT_PENDING'); assert.equal(b.nav,null);
  const evidence = copyJSON(b.valuations);
  b = step(b,c,24,{B:[bar(19,9)],A:[]});
  assert.equal(b.state,'SETTLED'); near(b.cash,1000);
  assert.equal(b.fills.at(-1).date,d(19)); assert.equal(b.fills.at(-1).recordedAt,time(24).at);
  assert.equal(b.cursor,d(20)); assert.deepEqual(b.valuations.slice(0,evidence.length),evidence);
});

test('a reported zero-volume suspension cannot price holdings, admit new risk or confirm an apparent gain',()=>{
  const c = {...cfg,targetPct:5};
  let b = propose(start(c),c,16,{A:40});
  b = step(b,c,18,{A:[bar(17,10)],B:[bar(17,10)]});
  b = propose(b,c,18,{B:20});
  b = step(b,c,20,{A:[bar(19,90,90,0)],B:[bar(19,10)]});
  assert.equal(b.complete,false); assert.equal(b.state,'RUNNING'); assert.equal(b.nav,null);
  assert.equal(b.orders.at(-1).reason,'INCOMPLETE_OPEN_VALUATION'); assert.equal(b.fills.length,1);
});

test('strategy cash settles at lock, while a suspended benchmark remains open until its own executable exit',()=>{
  const c = {...cfg,symbols:['A'],feeBps:100,slippageBps:50};
  let b = step(start(c),c,18,{A:[bar(17,10)]}); // deliberately no strategy proposal
  assert.deepEqual(b.positions,{}); assert.ok(b.benchmark.positions.A.qty>0);
  b = stopBook(b,c,{...time(18),reason:'MANUAL'});
  const strategySettlement = copyJSON(b.settlement);
  assert.equal(strategySettlement.at,time(18).at); assert.equal(strategySettlement.netReturnPct,0);
  assert.equal(b.state,'EXIT_PENDING'); assert.equal(b.benchmark.settlement,null);
  for (const n of [19,20,23]) {
    b = step(copyJSON(b),c,n,{A:[]});
    assert.equal(b.state,'EXIT_PENDING'); assert.equal(b.benchmark.nav,null);
    assert.equal(b.benchmark.settlement,null); assert.deepEqual(b.settlement,strategySettlement);
    assert.equal(b.benchmark.orders.at(-1).status,'PENDING');
  }
  b = step(copyJSON(b),c,24,{A:[bar(23,9)]});
  assert.equal(b.state,'SETTLED'); assert.equal(b.benchmark.settlement.at,time(24).at);
  assert.equal(b.benchmark.fills.at(-1).date,d(23)); assert.deepEqual(b.benchmark.positions,{});
  near(b.benchmark.settlement.netReturnPct,pctOf(b.benchmark.cash,c.capital));
  near(b.benchmark.settlement.fees,b.benchmark.fills.reduce((s,f)=>s+f.fee,0));
  assert.ok(b.benchmark.settlement.netReturnPct < -10);
  assert.deepEqual(b.settlement,strategySettlement); assert.deepEqual(step(b,c,25,{A:[bar(24,30)]}),b);
});

test('expiry still locks with a replayed old close but does not report it as the current trigger NAV',()=>{
  const c = {...cfg,symbols:['A']}, held = step(propose(start(c),c,16,{A:50}),c,18,{A:[bar(17,10)]});
  const when = {at:Date.parse('2026-12-01T10:30:00Z'),day:'2026-12-01'};
  const expired = advanceBook(held,c,{...when,bars:{A:[bar(17,10)]}});
  assert.equal(expired.state,'EXIT_PENDING'); assert.equal(expired.complete,false); assert.equal(expired.nav,null);
  assert.deepEqual(expired.trigger.reasons,['EXPIRY']); assert.equal(expired.trigger.nav,null);
  assert.equal(expired.trigger.valuationDay,null); assert.equal(expired.trigger.netReturnPct,null);
  assert.equal(expired.trigger.lastKnownValuationDay,d(17));
  assert.equal(expired.trigger.marks.A.close,null); assert.equal(expired.orders.at(-1).kind,'EXIT');
});

test('manual exit after a same-day replay accepts a four-day-old common mark but not a five-day-old mark',()=>{
  const c = {...cfg,symbols:['A']}, bars = {A:[bar(19,10)]};
  const held = step(propose(start(c),c,16,{A:50}),c,20,bars);
  const valid = stopBook(step(held,c,23,bars),c,{...time(23),reason:'MANUAL'});
  assert.equal(valid.trigger.nav,1000); assert.equal(valid.trigger.valuationDay,d(19));
  const stale = stopBook(step(held,c,24,bars),c,{...time(24),reason:'MANUAL'});
  assert.equal(stale.state,'EXIT_PENDING'); assert.deepEqual(stale.trigger.reasons,['MANUAL']);
  assert.equal(stale.trigger.netReturnPct,null); assert.equal(stale.trigger.nav,null);
  assert.equal(stale.trigger.lastKnownValuationDay,d(19));
  const withoutScan = stopBook(held,c,{...time(24),reason:'MANUAL'});
  assert.equal(withoutScan.nav,null); assert.equal(withoutScan.trigger.nav,null);
});

test('first sight of an already stale historic spike or drop cannot declare a current target/loss hit',()=>{
  const c = {...cfg,symbols:['A'],targetPct:5,lossPct:5};
  const held = step(propose(start(c),c,16,{A:50}),c,18,{A:[bar(17,10)]});
  for (const close of [20,3]) {
    const old = step(held,c,25,{A:[bar(19,10,close)]});
    assert.equal(old.state,'RUNNING'); assert.equal(old.trigger,null); assert.equal(old.complete,false);
    assert.equal(old.nav,null); assert.equal(old.lastKnownValuationDay,d(19));
    assert.throws(()=>propose(old,c,25,{A:60}),{code:'INCOMPLETE_VALUATION'});
  }
});
