'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {newBook, markDay, decide} = require('../lib/profit-book');
const {report} = require('../lib/profit-report');
const {sessions} = require('../lib/profit-data');

const policy = {capital:10000, lossPct:10, targetPct:10, singlePct:50, grossPct:80,
  turnoverPct:100, feeBps:0, slippageBps:0};
const day = n => new Date(Date.UTC(2026, 0, n)).toISOString().slice(0,10);
function bar(open,close=open,volume=100000) {
  return {open,close,low:Math.min(open,close),high:Math.max(open,close),volume};
}
function mark(b,n,quotes={X:bar(10)}) {
  markDay(b,{date:day(n),quotes});
}
function plan(b,n,targets={X:50},extra={}) {
  decide(b,{day:day(n),targets,regime:'up',eligible:['X','Y'],...extra});
}
function start(group='A',overrides={}) {
  const b = newBook({...policy,...overrides},group);
  mark(b,1);
  plan(b,2);
  return b;
}

test('only a later open executes, even with repeated decisions and restarts',()=>{
  assert.equal(newBook({capital:10000}).cash,10000);
  const b = start();
  assert.equal(b.frozen,5000);
  mark(b,2);
  plan(b,3);
  assert.equal(b.fills.length,0);
  const saved = JSON.parse(JSON.stringify(b));
  mark(saved,3,{X:bar(20)});
  assert.equal(saved.fills[0].day,day(2));
  assert.equal(saved.positions.X.qty,250);
  assert.equal(saved.frozen,0);
  const before = structuredClone(saved);
  mark(saved,3,{X:bar(200)});
  assert.deepEqual(saved,before);
  assert.throws(()=>plan(saved,3));
});

test('per-stock contributions reconcile to simulated profit before model charges',()=>{
  const b=start('A',{feeBps:10,slippageBps:5});
  mark(b,3,{X:bar(10,11)});
  plan(b,4,null,{exitReason:'MANUAL',costHKD:2});
  for(const closed of [false,true]){
    if(closed)mark(b,5,{X:bar(12)});
    const g=report({books:{A:b},kind:'forward'}).groups.A;
    const [x]=g.attribution;
    assert.equal(x.symbol,'X');
    assert.ok(Math.abs(x.pricePnl-(closed?2:1)*b.fills[0].qty)<1e-7);
    assert.ok(Math.abs(x.pricePnl-x.fees-x.slippage-x.tradePnl)<1e-7);
    assert.ok(Math.abs(x.tradePnl-2-g.pnl)<1e-7);
  }
  const unpriced=start('B');mark(unpriced,3);mark(unpriced,4,{});
  assert.equal(report({books:{B:unpriced},kind:'history'}).groups.B.attribution[0].tradePnl,null);
});

test('missing marks are gaps; exit lock survives suspension, partial fills and a gap down',()=>{
  const b = start();
  mark(b,3,{X:bar(10,13)});
  plan(b,4);
  assert.equal(b.trigger.reason,'TARGET');
  assert.equal(b.trigger.netNav,11500);
  mark(b,4);
  mark(b,5,{X:bar(12,12,0)});
  assert.equal(b.nav,null);
  assert.equal(b.fills.length,1);
  mark(b,6,{X:bar(9,9,300)});
  assert.equal(b.positions.X.qty,200);
  assert.equal(b.state,'EXITING');
  mark(b,7,{});
  assert.equal(b.marketValue,null);
  mark(b,8,{X:bar(8)});
  assert.equal(b.cash,9300);
  assert.equal(b.state,'SETTLED');
  const r=report({books:{A:b},kind:'forward',valid:1,scheduled:1});
  assert.equal(r.groups.A.targetMet,null);
  assert.equal(r.groups.A.pnl,-700);
  assert.equal(r.targetMet,null);
});

test('unknown model costs suppress buys and net result but never suppress stop loss',()=>{
  const b = start();
  mark(b,3,{X:bar(10,7),Y:bar(10)});
  plan(b,4,{Y:50},{costHKD:null});
  assert.equal(b.trigger.reason,'LOSS');
  mark(b,5,{X:bar(7)});
  const r = report({books:{A:b},kind:'forward',valid:1,scheduled:1});
  assert.equal(r.groups.A.tradePnl,-1500);
  assert.equal(r.groups.A.pnl,null);
  assert.equal(r.targetMet,null);
  assert.equal(r.verdict,'insufficient');
  const other = start();
  mark(other,2);
  plan(other,3,null,{costHKD:null});
  mark(other,3,{});
  plan(other,4);
  assert.equal(other.orders.length,0);
  assert.equal(other.frozen,0);
});

test('a receipt is charged once, including when no new order is submitted',()=>{
  const b = start();
  mark(b,3,{X:bar(10,10.1)});
  plan(b,4,null,{costHKD:100,receiptId:'r'});
  plan(b,4,null,{costHKD:100,receiptId:'r'});
  mark(b,4);
  plan(b,5,null,{costHKD:100,receiptId:'r',exitReason:'MANUAL'});
  mark(b,6,{X:bar(10.1)});
  assert.equal(b.modelFees,100);
  const r = report({books:{A:b},kind:'forward',valid:1,scheduled:1});
  assert.equal(r.groups.A.tradePnl,50);
  assert.equal(r.groups.A.pnl,-50);
  assert.equal(r.groups.A.returnPct,-.5);
});

test('fees and slippage already debit cash; double friction uses independent quantities',()=>{
  const b = newBook({...policy,feeBps:100,slippageBps:100,singlePct:100,grossPct:100});
  mark(b,2);
  plan(b,3,{X:100});
  mark(b,4);
  assert.ok(b.stress.positions.X.qty < b.positions.X.qty);
  plan(b,5,null,{exitReason:'EXPIRY'});
  mark(b,6,{X:bar(11)});
  const prior = structuredClone(b);
  const r = report({books:{A:b},kind:'forward',valid:1,scheduled:1});
  const a = r.groups.A;
  assert.ok(Math.abs(a.pnl - (b.fills[0].qty - a.fees - a.slippage)) < 1e-6);
  assert.equal(a.pnl,b.cash-10000);
  assert.ok(a.stressReturnPct < a.returnPct);
  assert.deepEqual(prior,b);
});

test('a new target cannot change an opening auction already in the past',()=>{
  for (const targets of [null,{X:10},{}]) {
    const b = start();
    mark(b,2);
    plan(b,3,targets,{eligible:[]});
    mark(b,3);
    assert.equal(b.positions.X.qty,500);
    assert.equal(b.fills[0].day,day(2));
    if (targets && !targets.X) {
      assert.equal(b.orders[0].day,day(3));
      mark(b,4);
      assert.equal(b.cash,10000);
      assert.equal(b.fills[1].side,'sell');
    }
  }
});

test('an exit cannot settle cash while an earlier purchase is awaiting confirmation',()=>{
  const b = start();
  mark(b,2);
  plan(b,3,null,{exitReason:'MANUAL'});
  assert.equal(b.state,'EXITING');
  assert.equal(b.pendingThrough,day(3));
  const saved = JSON.parse(JSON.stringify(b));
  mark(saved,3,{X:bar(10,10,150)});
  assert.equal(saved.positions.X.qty,150);
  assert.equal(saved.orders[0].day,day(3));
  assert.equal(saved.orders[0].kind,'EXIT');
  mark(saved,4,{X:bar(9)});
  assert.equal(saved.state,'SETTLED');
  assert.equal(saved.cash,9850);
  assert.equal(saved.stress.cash,9850);
  const other = start();
  mark(other,2);
  plan(other,3,null,{exitReason:'MANUAL'});
  mark(other,4);
  assert.equal(other.state,'SETTLED');
  assert.equal(other.fills.length,0);
});

test('a delayed stop cannot supersede an older risk reduction at a past open',()=>{
  for (const exitReason of ['MANUAL','EXPIRY']) {
    const b = start();
    mark(b,2);
    plan(b,3,{},{regime:'highRisk'});
    const timely = structuredClone(b);
    mark(timely,3);
    plan(timely,4,null,{exitReason});
    mark(timely,4,{X:bar(12)});
    mark(timely,5,{X:bar(8)});
    plan(b,4,null,{exitReason});
    const delayed = JSON.parse(JSON.stringify(b));
    mark(delayed,3);
    mark(delayed,4,{X:bar(12)});
    mark(delayed,5,{X:bar(8)});
    for (const book of [delayed,delayed.stress]) {
      assert.equal(book.cash,11000);
      assert.deepEqual(book.fills,timely.fills);
      assert.equal(book.fills[1].day,day(3));
      assert.equal(book.settledOn,day(4));
      assert.equal(book.trigger.day,day(4));
    }
  }
});

test('the later exit sells only the residual left by the earlier pending plan',()=>{
  const b = start();
  mark(b,2);
  plan(b,3,{},{regime:'highRisk'});
  plan(b,4,null,{exitReason:'MANUAL'});
  assert.equal(b.pendingThrough,day(3));
  assert.deepEqual(b.pendingPlan.flatten,['X']);
  mark(b,3);
  assert.equal(b.pendingThrough,day(4));
  mark(b,4,{X:bar(12,12,200)});
  assert.equal(b.state,'EXITING');
  assert.equal(b.orders[0].qty,300);
  assert.equal(b.orders[0].day,day(4));
  mark(b,5,{X:bar(8)});
  assert.equal(b.cash,9800);
  assert.equal(b.state,'SETTLED');
});

test('eligible universe, gross, turnover, downtrend and drawdown limits are independent of the goal',()=>{
  const b = newBook({...policy,turnoverPct:25});
  mark(b,1,{X:bar(10),Y:bar(10)});
  plan(b,2,{X:100,Y:100},{eligible:['X']});
  assert.deepEqual(b.orders.map(o=>o.symbol),['X']);
  mark(b,3,{X:bar(10),Y:bar(10)});
  assert.equal(b.marketValue,2500);
  assert.equal(b.cash,7500);
  plan(b,4,{X:100,Y:100},{regime:'down'});
  mark(b,5,{X:bar(10),Y:bar(10)});
  assert.equal(b.marketValue,4000);
  plan(b,6,null,{regime:'highRisk'});
  assert.ok(b.orders.every(o=>o.side==='sell'));
  mark(b,7,{X:bar(10),Y:bar(10)});
  assert.equal(b.marketValue,1500);
  mark(b,8,{X:bar(10),Y:bar(10)});
  assert.equal(b.marketValue,0);
  assert.equal(b.state,'RUNNING');
  for (const targetPct of [5,99]) {
    const c = start('B',{targetPct});
    mark(c,3,{X:bar(10,8.8)});
    plan(c,4,null);
    assert.equal(c.orders[0].side,'sell');
    assert.equal(c.orders[0].weightPct,40);
    mark(c,5,{X:bar(8.8)});
    assert.ok(c.marketValue<=.4*c.nav+1e-6);
  }
});

test('passive references invest fixed opening budgets and ignore active trading limits and triggers',()=>{
  for (const group of ['C','D']) {
    const b = newBook({...policy,singlePct:5,grossPct:10,turnoverPct:1},group);
    mark(b,1);
    plan(b,2,{X:100});
    mark(b,3,{X:bar(20,30)});
    assert.equal(b.positions.X.qty,500);
    plan(b,4,{Y:100},{regime:'highRisk'});
    assert.equal(b.state,'RUNNING');
    assert.equal(b.orders.length,0);
    mark(b,5,{X:bar(10)});
    plan(b,6,null,{exitReason:'EXPIRY'});
    mark(b,7);
    assert.equal(b.state,'SETTLED');
    assert.equal(b.cash,5000);
  }
});

test('missing valuation cannot be turned into cash, and explicit reductions still execute',()=>{
  const b = start();
  mark(b,3);
  mark(b,4,{Y:bar(10)});
  plan(b,5,{Y:50});
  assert.equal(b.orders.length,1);
  assert.equal(b.orders[0].side,'sell');
  mark(b,6);
  assert.equal(b.cash,10000);
  assert.equal(b.marketValue,0);
  const r = report({books:{A:b},kind:'forward',valid:1,scheduled:1});
  assert.equal(r.groups.A.sharpe,null);
  assert.equal(r.groups.A.drawdownPct,null);
  assert.equal(r.verdict,'insufficient');
});

function experiment(exitReason='EXPIRY',earlyTarget=false) {
  const dates = sessions('2026-01-05','2026-05-01');
  const startDay = dates[0], endDate = dates[60];
  const books = {};
  for (const group of ['A','B','C','D']) {
    const b = newBook(group==='A' && earlyTarget ? {...policy,targetPct:4} : policy,group);
    const symbol = group==='A' ? 'X' : 'Y';
    markDay(b,{date:'2026-01-02',quotes:{X:bar(10),Y:bar(10)}});
    decide(b,{day:startDay,regime:'up',eligible:[symbol],targets:{[symbol]:50}});
    for (const date of dates.slice(0,62)) {
      if (group==='A' && earlyTarget && date===dates[19]) decide(b,{day:date});
      if (date===endDate) decide(b,{day:date,exitReason});
      markDay(b,{date,quotes:{X:date===startDay ? bar(10) : bar(date===dates[1] ? 10 : 11,11),Y:bar(10)}});
    }
    books[group] = b;
  }
  const decisions = dates.slice(0,54).map((day,i) => ({
    day,aiStatus:i?'HOLD':'APPLIED',proposal:{summary:'维持目标。',counterargument:'存在回撤风险。',
      targets:i?[]:[{symbol:'X',weightPct:50}]},
    sentAt:Date.parse(day+'T10:30:00Z'),receivedAt:Date.parse(day+'T10:30:01Z'),costHKD:0,
  }));
  return {books,kind:'forward',startDay,endDate,decisions,valid:54,scheduled:60};
}

test('a passing window is not the same as achieving the user goal',()=>{
  const input = experiment();
  const r = report(input);
  assert.equal(r.verdict,'passed');
  assert.equal(r.targetMet,false);
  assert.equal(r.days,61);
  assert.equal(r.coveragePct,90);
  assert.equal(r.groups.A.pnl,500);
  assert.deepEqual(r.excess.C,{pnl:500,pct:5});
  assert.ok(Number.isFinite(r.groups.A.sharpe));
  assert.equal(r.groups.B.sharpe,null);
  assert.equal(report({...input,kind:'demo'}).verdict,'unverified');
  assert.equal(report({...input,valid:53}).verdict,'insufficient');
  assert.equal(report({...input,issues:['行情修订未核清']}).verdict,'insufficient');
  input.books.B = structuredClone(input.books.A);
  assert.equal(report(input).verdict,'failed');
});

test('comparison gaps, missing AI, missing costs and missing D cannot award success',()=>{
  const input = experiment();
  const {books} = input;
  let r = report({...input,kind:'history',books:{...books,A:null}});
  assert.equal(r.groups.A,null);
  assert.equal(r.excess.B,null);
  for (const data of [{valid:0},{valid:0,scheduled:0}]) {
    r = report({...input,...data});
    assert.equal(r.verdict,'insufficient');
    assert.equal(r.excess.B,null);
  }
  r = report({...input,books:{...books,D:null}});
  assert.equal(r.verdict,'insufficient');
  assert.equal(r.excess.D,null);
  assert.equal(r.excess.B.pnl,500);
  books.B.curve.splice(10,1);
  r = report(input);
  assert.equal(r.verdict,'insufficient');
  assert.equal(r.excess.B,null);
  books.A.modelFees = null;
  books.A.netNav = null;
  r = report(input);
  assert.equal(r.excess.C,null);
  assert.equal(r.targetMet,null);
  assert.equal(r.groups.A.tradePnl,500);
});

test('seed marks and liquidation days outside the window do not qualify a short experiment',()=>{
  const input = experiment();
  const brief = report({...input,startDay:input.books.A.curve[3].date});
  assert.equal(brief.days,59);
  assert.equal(brief.verdict,'insufficient');
  assert.equal(report(input).verdict,'passed');
});

test('manual stop, unregistered or incomplete calendars cannot pass even with 60+ comparable closes',()=>{
  const input=experiment();
  for (const data of [experiment('MANUAL'),{...input,stopRequested:true},
    {...input,startDay:undefined},{...input,endDate:'2026-05-05'},{...input,endDate:'2028-01-02'}]) {
    const r=report(data);
    assert.ok(r.days>=60);
    assert.equal(r.verdict,'insufficient');
    assert.match(r.reasons.join(),/手动|登记|日历/);
    assert.equal(r.targetMet,null);
  }
  for(const b of Object.values(input.books)) b.curve.splice(12,1);
  const r=report(input);
  assert.equal(r.days,60);
  assert.equal(r.verdict,'insufficient');
  assert.match(r.reasons.join(),/登记|日历/);
});

test('a risk lock ends the A decision schedule, not the common observation window',()=>{
  const input=experiment('EXPIRY',true);
  assert.equal(input.books.A.trigger.reason,'TARGET');
  const r=report({...input,scheduled:20,valid:18,decisions:input.decisions.slice(0,18)});
  assert.equal(r.coveragePct,90);
  assert.equal(r.days,61);
  assert.equal(r.verdict,'passed');
  assert.equal(r.targetMet,true);
});

test('a positive book difference without sufficient recorded model choices is descriptive only',()=>{
  const input=experiment();
  input.books.A.policy.targetPct=4;
  assert.equal(report(input).targetMet,true);
  for(const data of [{valid:1,decisions:input.decisions.slice(0,1)},{valid:0,decisions:[]},
    {decisions:[]},{valid:1,scheduled:1,decisions:input.decisions.slice(0,1)},
    {decisions:input.decisions.map(d=>({...d,proposal:{targets:[]},aiStatus:'HOLD'}))},
    {decisions:input.decisions.map(d=>({...d,aiStatus:'REJECTED'}))}]) {
    const r=report({...input,...data});
    assert.equal(r.verdict,'insufficient');
    assert.equal(r.targetMet,null);
    assert.equal(r.groups.A.targetMet,null);
    assert.equal(r.excess.B,null);
    assert.deepEqual(r.balanceDiff.B,{pnl:500,pct:5});
  }
  const b=input.books.A;
  b.fills=[];
  assert.equal(report(input).excess.B,null);
  assert.equal(report(input).targetMet,null);
});

test('a missing passive opening quote cannot stand in for a cash reference',()=>{
  const input = experiment();
  for (const group of ['C','D']) {
    const b = newBook(policy,group);
    for (const {date} of input.books.A.curve) {
      if (date===input.startDay) decide(b,{day:date,targets:{X:50}});
      if (date===input.endDate) decide(b,{day:date,exitReason:'EXPIRY'});
      markDay(b,{date,quotes:date<=input.startDay?{X:bar(10)}:{}});
    }
    const r = report({...input,books:{...input.books,[group]:b}});
    assert.equal(r.verdict,'insufficient');
    assert.equal(r.excess[group],null);
    assert.equal(r.excess.B.pnl,500);
    const held = start(group);
    mark(held,3);
    mark(held,4,{});
    assert.equal(held.positions.X.qty,500);
    assert.equal(held.nav,null);
    assert.equal(held.curve.at(-1).netNav,null);
  }
});
