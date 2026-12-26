'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {execution}=require('../lib/net-edge-cost');
const {newBook,confirm,decide}=require('../lib/net-edge-book');

const symbols=['00001','00002','00003','00004'];
const day=i=>'2020-01-'+String(i+1).padStart(2,'0');
function session(b,i,{targets={},regime='up',prices={},due=false,expiry=false,multiplier=1}={}){
  const quotes=Object.fromEntries(symbols.map(s=>[s,{open:10,close:10,volume:1,...prices[s]}]));
  const clock={day:day(i),date:day(i-1),quotes};
  confirm(b,{...clock,multiplier});
  decide(b,{...clock,signal:{regime,targets},due,first:i===1,expiry,symbols,multiplier});
}
const weights=values=>Object.fromEntries(values.map((v,i)=>[symbols[i],v]));
const total=arr=>arr.reduce((a,b)=>a+b,0);

test('a decision reserves known budgets; a gap up shrinks fills, including all seven fees',()=>{
  const b=newBook('B');
  session(b,1,{due:true,targets:weights([80,25,25,25])});
  assert.deepEqual(b.orders.map(o=>o.budget),[12500,12500,12500,12500]);
  session(b,2);
  assert.equal(b.fills.length,0);
  assert.equal(b.cash,100000);
  session(b,3,{prices:{'00001':{open:30,close:30}},multiplier:2});
  const f=b.fills[0];
  assert.equal(f.date,day(2));
  assert.equal(f.confirmedOn,day(3));
  assert.equal(f.decision,day(1));
  assert.ok(f.qty<12500/30);
  assert.equal(f.cashFlow,execution(f.symbol,'buy',f.qty,30,2).cashFlow);
  assert.ok(-f.cashFlow<=12500&&-f.cashFlow>12499);
  assert.equal(Object.keys(f.fees).length,7);
  assert.ok(b.cash>=50000-1e-7);
});

test('an unaffordable order does not create shares or spend borrowed money',()=>{
  const b=newBook('N',20);
  session(b,1,{due:true,targets:weights([25])});
  session(b,2);
  session(b,3);
  assert.deepEqual(b.fills,[]);
  assert.deepEqual(b.positions,{});
  assert.equal(b.cash,20);
  assert.ok(b.gaps.some(g=>g.reason==='INSUFFICIENT_CASH'));
});

test('same-evening exit cancels only a still cancellable instruction',()=>{
  const b=newBook('B');
  session(b,1,{due:true,targets:weights([20])});
  decide(b,{day:day(1),date:day(0),expiry:true});
  session(b,2);
  session(b,3);
  assert.deepEqual(b.pending,[]);
  assert.deepEqual(b.fills,[]);
  assert.equal(b.final,b.initial);
  assert.equal(b.settledOn,day(1));
});

test('an in-flight buy is confirmed even if the next decision forces an exit',()=>{
  const b=newBook('N');
  session(b,1,{due:true,targets:weights([20])});
  session(b,2,{expiry:true});
  assert.equal(b.final,null);
  session(b,3);
  assert.equal(b.fills[0].side,'buy');
  assert.equal(b.final,null);
  session(b,4);
  assert.deepEqual(b.fills.map(f=>[f.side,f.date,f.decision]),[
    ['buy',day(2),day(1)],['sell',day(3),day(2)],
  ]);
  assert.equal(b.settledOn,day(4));
  assert.deepEqual(b.positions,{});
  assert.ok(b.final<100000);
});

test('a missed ordinary order expires after one open, while high risk liquidates even without a mark',()=>{
  const b=newBook('N');
  session(b,1,{due:true,targets:weights([20,20])});
  session(b,2);
  session(b,3,{prices:{'00001':{volume:0}}});
  session(b,4,{regime:'highRisk',prices:{'00002':{close:null}}});
  session(b,5,{regime:'highRisk'});
  session(b,6,{prices:{'00002':{open:null}}});
  session(b,7);
  assert.deepEqual(b.fills.map(f=>[f.symbol,f.side,f.date]),[
    ['00002','buy',day(2)],['00002','sell',day(6)],
  ]);
  assert.ok(b.gaps.some(g=>g.reason==='NO_OPEN'&&g.symbol==='00001'));
  assert.equal(b.maxDrawdownPct,null);
  assert.equal(b.trigger,null);
  assert.equal(b.complete,false);
  session(b,8,{due:true,targets:weights([20])});
  session(b,9);
  session(b,10);
  assert.equal(b.fills.at(-1).side,'buy');
});

test('single-name truncation precedes scaling, ordinary sales are pro rata and proceeds do not precede fills',()=>{
  const b=newBook('B');
  const targets=weights([100,25,25,15]);
  session(b,1,{due:true,targets});
  const buys=b.orders;
  assert.ok(Math.abs(buys[0].budget/buys[3].budget-25/15)<1e-10);
  session(b,2);
  session(b,3);
  session(b,4,{due:true,targets});
  session(b,5);
  session(b,6);
  const held={...b.positions};
  session(b,7,{due:true});
  const sales=b.pending.filter(o=>o.decision===day(7)&&o.side==='sell');
  assert.equal(sales.length,4);
  assert.ok(Math.abs(total(sales.map(o=>o.qty*10))-b.nav*0.5)<1e-6);
  const portions=sales.map(o=>o.qty/held[o.symbol]);
  assert.ok(Math.max(...portions)-Math.min(...portions)<1e-9);
  session(b,8);
  session(b,9,{prices:{'00001':{open:12}}});
  assert.ok(total(b.fills.filter(f=>f.date===day(8)).map(f=>f.qty*f.open))>b.initial*0.5);
});

test('down regime or round drawdown mandates proportional risk reduction between rebalance dates',()=>{
  for(const regime of ['down','up']){
    const b=newBook('N');
    session(b,1,{due:true,targets:weights([20,20,20,20])});
    session(b,2);
    session(b,3);
    const prices=Object.fromEntries(symbols.map(s=>[s,{close:regime==='down'?10:9.4}]));
    session(b,4,{regime,prices});
    const forced=b.pending.filter(o=>o.kind==='RISK');
    assert.equal(forced.length,4);
    session(b,5,{regime,prices});
    session(b,6,{regime,prices});
    assert.equal(b.fills.filter(f=>f.side==='sell').length,4);
    assert.ok(b.curve.at(-1).exposurePct<45.1);
    assert.equal(b.trigger,null);
  }
});

test('evidence shortage stops additions without turning a held name into an automatic exit',()=>{
  const b=newBook('N');
  session(b,1,{due:true,targets:weights([20])});
  session(b,2);
  session(b,3);
  session(b,4,{due:true,regime:'insufficient',targets:weights([0,20])});
  session(b,5);
  session(b,6);
  assert.deepEqual(b.fills.map(f=>f.symbol),['00001']);
  assert.ok(b.positions['00001']>0);
});

test('an exact +10% mark locks the round despite binary rounding of 1.1 times capital',()=>{
  const b=newBook('N');
  session(b,1,{due:true,targets:weights([20])});
  session(b,2);
  session(b,3);
  const close=(110000-b.cash)/b.positions['00001'];
  session(b,4,{prices:{'00001':{close}}});
  assert.equal(b.nav,110000);
  assert.equal(b.trigger?.reason,'TARGET');
});

test('an overdue risk trim followed by liquidation sells once at the first valid open',()=>{
  const b=newBook('N');
  session(b,1,{due:true,targets:weights([20,20,20,20])});
  session(b,2);
  session(b,3,{regime:'down'});
  session(b,4,{expiry:true});
  const prices=Object.fromEntries(symbols.map(s=>[s,{open:null}]));
  session(b,5,{prices});
  assert.equal(b.complete,false);
  session(b,6);
  assert.equal(b.complete,true);
  const sales=b.fills.filter(f=>f.side==='sell');
  assert.equal(sales.length,4);
  assert.ok(sales.every(f=>f.date===day(5)&&f.kind==='EXIT'&&f.decision===day(4)));
  for(const f of sales){
    assert.deepEqual(f.sources.map(s=>[s.kind,s.decision]),[['RISK',day(3)],['EXIT',day(4)]]);
    assert.ok(Math.abs(total(f.sources.map(s=>s.qty))-f.qty)<1e-10);
  }
});

test('a risk trim and an ordinary drop on the same evening incur one sale fee per symbol',()=>{
  const b=newBook('N');
  session(b,1,{due:true,targets:weights([20,20,20,20])});
  session(b,2);
  session(b,3,{regime:'down',due:true});
  const held={...b.positions};
  session(b,4);
  session(b,5);
  assert.deepEqual(b.positions,{});
  assert.equal(b.fills.filter(f=>f.side==='sell').length,4);
  for(const f of b.fills.filter(f=>f.side==='sell')){
    const trim=b.orders.find(o=>o.kind==='RISK'&&o.symbol===f.symbol);
    assert.equal(f.kind,'MIXED');
    assert.deepEqual(f.sources.map(s=>s.kind),['RISK','STRATEGY']);
    assert.equal(f.sources[0].qty,held[f.symbol]-trim.keepQty);
    assert.equal(f.sources[1].qty,f.qty-f.sources[0].qty);
    assert.equal(f.fee,execution(f.symbol,'sell',f.qty,f.open).fee);
  }
});

test('an intended full sale does not leave floating-point dust for a second minimum charge',()=>{
  const b=newBook('N');
  session(b,1,{due:true,targets:weights([20])});
  session(b,2);
  session(b,3);
  const prices={'00001':{close:9.5,open:9.5}};
  session(b,4,{due:true,prices});
  session(b,5,{prices});
  session(b,6,{prices,expiry:true});
  assert.deepEqual(b.positions,{});
  assert.equal(b.complete,true);
  assert.equal(b.fills[0].qty,b.fills[1].qty);
});

test('risk limits reserve the same-multiplier selling costs without repeated minimum-fee trims on flat prices',()=>{
  for(const multiplier of [1,2]){
    const b=newBook('N');
    session(b,1,{due:true,targets:weights([20,20,20,20]),multiplier});
    session(b,2,{multiplier});
    for(let i=3;i<=12;i++)session(b,i,{regime:'down',multiplier});
    const sales=b.fills.filter(f=>f.side==='sell');
    assert.equal(sales.length,4);
    assert.ok(sales.every(f=>f.fee===execution(f.symbol,'sell',f.qty,10,multiplier).fee));
    assert.ok(b.curve.at(-1).exposurePct<=45+1e-9);
    assert.ok(b.curve.at(-1).exposurePct>44.99999);
  }
});

test('a drifting name is trimmed once to its fee-adjusted single cap; an uncapped sibling stays intact',()=>{
  const b=newBook('N');
  session(b,1,{due:true,targets:weights([24,15])});
  session(b,2);
  session(b,3);
  const prices={'00001':{open:11,close:11}};
  for(let i=4;i<=12;i++)session(b,i,{prices});
  assert.deepEqual(b.fills.filter(f=>f.side==='sell').map(f=>f.symbol),['00001']);
  assert.equal(b.positions['00002'],b.fills[1].qty);
  assert.ok(b.positions['00001']*11/b.nav<=.25+1e-10);
  assert.ok(b.positions['00001']*11/b.nav>.2499999);
});

test('fees alone cannot create a buy; even one additional cent can buy a real fractional share',()=>{
  for(const [multiplier,minimum] of [[1,9],[2,17]]){
    for(const extra of [0,.01]){
      const b=newBook('B',4*(minimum+extra));
      session(b,1,{due:true,targets:weights([25]),multiplier});
      session(b,2,{multiplier});
      session(b,3,{multiplier});
      if(!extra){
        assert.deepEqual(b.fills,[]);
        assert.deepEqual(b.positions,{});
        assert.equal(b.cash,b.initial);
        assert.equal(b.gaps[0].reason,'INSUFFICIENT_CASH');
      }else{
        assert.equal(b.fills.length,1);
        const f=b.fills[0];
        assert.ok(f.value>0&&f.value<=b.orders[0].budget-f.fee);
        assert.equal(b.positions['00001'],f.qty);
      }
    }
  }
});

test('a fee-only top-up does not deduct a minimum charge without increasing existing shares',()=>{
  const b=newBook('B');
  session(b,1,{due:true,targets:weights([20])});
  session(b,2);
  session(b,3);
  const balance=b.cash,held=b.positions['00001'];
  session(b,4,{due:true,targets:weights([100*(b.marketValue+9)/b.nav])});
  assert.equal(b.pending[0].budget,9);
  session(b,5);
  session(b,6);
  assert.equal(b.positions['00001'],held);
  assert.equal(b.cash,balance);
  assert.equal(b.fills.length,1);
  assert.equal(b.gaps[0].reason,'INSUFFICIENT_CASH');
});

test('a fill too small to increase the recorded holding cannot spend any cash',()=>{
  const b=newBook('B');
  session(b,1,{due:true,targets:weights([20])});
  session(b,2);
  session(b,3);
  const balance=b.cash,held=b.positions['00001'];
  session(b,4,{due:true,targets:weights([21])});
  session(b,5);
  session(b,6,{prices:{'00001':{open:1e18}}});
  assert.equal(b.positions['00001'],held);
  assert.equal(b.cash,balance);
  assert.equal(b.fills.length,1);
  assert.equal(b.gaps[0].reason,'QUANTITY_PRECISION');
});
