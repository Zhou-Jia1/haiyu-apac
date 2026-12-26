'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {runPath}=require('../lib/net-edge-path');

function fixture(n=200,symbols=['00001']){
  const days=Array.from({length:n},(_,i)=>new Date(Date.UTC(2020,0,1+i)).toISOString().slice(0,10));
  const bars=Object.fromEntries([...symbols,'02800'].map(s=>[
    s,days.map(date=>({date,open:10,close:10,volume:1})),
  ]));
  const signals=days.map(date=>({date,regime:'up',targets:{'00001':20}}));
  return {data:{days,bars,symbols,proxy:'02800'},signals};
}
const first=({data,signals})=>runPath(data,signals).rounds[0];

test('previous-close decisions, next-open fills, shared roll, full-path peaks and net contribution reconcile',()=>{
  const {data,signals}=fixture(),{days}=data;
  const path=runPath(data,signals),[a,b]=path.rounds;
  assert.equal(path.rounds.length,2);
  assert.equal(a.start,days[120]);
  assert.equal(a.end,days[150]);
  assert.equal(a.settledOn,days[152]);
  assert.equal(b.start,a.settledOn);
  assert.equal(path.tailDays,15);
  assert.equal(path.unfinished,false);
  assert.equal(path.comparable,true);
  for(const name of ['N','B','C','D']){
    const g=a.groups[name],next=b.groups[name];
    assert.equal(g.initial,100000);
    assert.equal(g.fills[0].date,days[121]);
    assert.equal(g.fills[0].confirmedOn,days[122]);
    assert.equal(g.curve[0].date,a.start);
    assert.equal(g.curve.at(-1).confirmedOn,a.settledOn);
    assert.equal(next.initial,g.final);
    assert.ok(next.initial<100000);
    assert.ok(next.maxDrawdownPct>g.maxDrawdownPct);
    assert.ok(Math.abs(next.maxDrawdownPct-100*(1-next.final/100000))<1e-8);
    for(const round of [g,next]){
      const contribution=round.fills.reduce((s,f)=>s+f.cashFlow,0);
      assert.ok(Math.abs(round.final-round.initial-contribution)<0.01);
      assert.ok(round.curve.every(p=>p.cash>=0&&p.nav!==null));
      assert.equal(round.complete,true);
    }
  }
  assert.ok(a.groups.C.curve[1].exposurePct>99.99);
  assert.ok(a.groups.D.curve[1].exposurePct>99.99);
});

test('B rebalances price drift while N keeps a selected position and sells when it drops out',()=>{
  const x=fixture();
  for(const b of x.data.bars['00001'].slice(124))b.open=b.close=9;
  for(const frame of x.signals.slice(129))frame.targets={};
  const {N,B}=first(x).groups;
  assert.deepEqual(N.fills.map(f=>f.side),['buy','sell']);
  assert.equal(N.fills[1].date,x.data.days[131]);
  assert.deepEqual(B.fills.map(f=>f.side),['buy','buy','sell']);
  assert.equal(B.fills[1].date,x.data.days[126]);
  assert.equal(B.fills[1].decision,x.data.days[125]);
});

test('profit lock uses the confirmed close, sells on a later gap and stays in cash until common settlement',()=>{
  const x=fixture(),{days,bars}=x.data;
  bars['00001'][122].close=16;
  bars['00001'][124].open=7;
  const a=first(x),{N,C}=a.groups;
  assert.equal(N.trigger.reason,'TARGET');
  assert.equal(N.trigger.date,days[122]);
  assert.equal(N.trigger.day,days[123]);
  assert.ok(N.trigger.nav>110000);
  assert.equal(N.fills.at(-1).date,days[124]);
  assert.equal(N.fills.at(-1).open,7);
  assert.ok(N.final<95000);
  assert.equal(N.targetMet,false);
  assert.equal(N.settledOn,days[125]);
  assert.equal(C.settledOn,days[152]);
  assert.equal(N.curve.length,C.curve.length);
  assert.equal(N.curve.at(-1).exposurePct,0);
  assert.equal(N.curve.at(-1).nav,N.final);
});

test('a loss is a trigger, not a settlement floor, and a pending rotation must not sell twice',()=>{
  const x=fixture(200,['00001','00002']),{days,bars}=x.data;
  x.signals[124].targets={'00002':20};
  bars['00001'][125].close=7;
  bars['00001'][126].open=6;
  const {N}=first(x).groups;
  assert.equal(N.trigger.reason,'LOSS');
  assert.equal(N.trigger.day,days[126]);
  assert.deepEqual(N.fills.map(f=>[f.symbol,f.side,f.date]),[
    ['00001','buy',days[121]],['00001','sell',days[126]],
    ['00002','buy',days[126]],['00002','sell',days[127]],
  ]);
  assert.equal(N.settledOn,days[128]);
  assert.ok(N.final<95000);
  assert.deepEqual(N.positions,{});
});

test('a missing mark cannot fabricate a stop, a full drawdown or a repaired path',()=>{
  const x=fixture(),{days,bars}=x.data;
  bars['00001'].splice(125,1);
  const path=runPath(x.data,x.signals),[a,b]=path.rounds;
  const g=a.groups.N;
  assert.equal(g.trigger.reason,'EXPIRY');
  assert.equal(g.curve.find(p=>p.date===days[125]).nav,null);
  assert.equal(g.maxDrawdownPct,null);
  assert.equal(g.complete,true);
  assert.equal(g.comparable,false);
  assert.equal(b.groups.N.initial,g.final);
  assert.equal(b.groups.N.maxDrawdownPct,null);
  assert.equal(path.comparable,false);
});

test('C and D retain unfilled weights and distinguish a missing reference close from a failed next open',()=>{
  const x=fixture(200,['00001','00002']);
  x.data.bars['00002'][119].close=null;
  x.data.bars['02800'][121].volume=0;
  const a=first(x),{C,D}=a.groups;
  assert.equal(a.comparable,false);
  assert.ok(C.gaps.some(g=>g.reason==='NO_REFERENCE'&&g.symbol==='00002'));
  assert.ok(D.gaps.some(g=>g.reason==='NO_OPEN'&&g.symbol==='02800'));
  assert.ok(C.curve[1].cash>=50000&&C.curve[1].cash<50001);
  assert.equal(C.comparable,false);
  assert.equal(D.comparable,false);
  assert.equal(D.final,100000);
  assert.deepEqual(D.fills,[]);
});

test('an extended suspension defers the common decision; exhausted data leaves exposure and no final value',()=>{
  const x=fixture(),{days,bars}=x.data;
  bars['02800'][151].volume=0;
  bars['02800'][152].volume=0;
  const [a,b]=runPath(x.data,x.signals).rounds;
  assert.equal(a.groups.N.settledOn,days[152]);
  assert.equal(a.groups.D.fills.at(-1).date,days[153]);
  assert.equal(a.settledOn,days[154]);
  assert.equal(b.start,days[154]);
  bars['02800'].splice(151);
  const path=runPath(x.data,x.signals),last=path.rounds.at(-1);
  assert.equal(path.rounds.length,1);
  assert.equal(path.unfinished,true);
  assert.equal(path.comparable,false);
  assert.equal(last.complete,false);
  assert.equal(last.settledOn,null);
  assert.equal(last.groups.D.final,null);
  assert.ok(last.groups.D.positions['02800']>0);
  assert.equal(last.groups.D.pending.length,1);
  assert.equal(last.groups.D.comparable,false);
});

test('start offsets and the thirty-calendar-day maturity reserve two confirmation sessions',()=>{
  const x=fixture(152);
  assert.equal(runPath(x.data,x.signals).rounds.length,0);
  assert.equal(runPath(x.data,x.signals).tailDays,32);
  const y=fixture(153);
  assert.equal(runPath(y.data,y.signals).rounds.length,1);
  assert.equal(runPath(y.data,y.signals,{offset:1}).rounds.length,0);
  const z=fixture(200);
  const shifted=runPath(z.data,z.signals,{offset:4,multiplier:2});
  assert.equal(shifted.rounds[0].start,z.data.days[124]);
  assert.ok(shifted.rounds[0].groups.N.final<first(z).groups.N.final);
  const {days}=z.data;
  days.splice(150,3);
  z.signals.splice(150,3);
  assert.equal(first(z).end,days[150]);
});

test('no later price or signal can change instructions submitted by the previous evening',()=>{
  const x=fixture(),{days,bars}=x.data;
  const before=first(x);
  for(const b of bars['00001'].slice(125))b.close=b.open=50;
  for(const f of x.signals.slice(125))f.regime='highRisk';
  const after=first(x);
  for(const name of ['N','B','C','D']){
    const prefix=g=>g.orders.filter(o=>o.decision<=days[125]);
    assert.deepEqual(prefix(after.groups[name]),prefix(before.groups[name]));
  }
  assert.notEqual(after.groups.N.trigger.reason,before.groups.N.trigger.reason);
});

function rotation(missing=[],targets={'00002':10,'00003':10,'00004':10,'00005':15},open=10,close=10){
  const names=['00001','00002','00003','00004','00005','00006'];
  const x=fixture(155,names),{days,bars}=x.data;
  const original=Object.fromEntries(names.slice(0,4).map(s=>[s,20]));
  for(const [i,f] of x.signals.entries()){
    f.regime=i<124?'up':'down';
    f.targets=i<124?original:targets;
  }
  for(const s of names.slice(4))Object.assign(bars[s][126],{open,close});
  for(const s of missing)bars[s].splice(126,1);
  const groups=first(x).groups;
  return ['N','B'].map(name=>{
    const b=groups[name];
    const buys=b.fills.filter(f=>f.date===days[126]&&f.side==='buy');
    const next=b.fills.filter(f=>f.date===days[127]);
    const point=i=>b.curve.find(p=>p.date===days[i]);
    return {buys,next,after:point(127),before:point(124),atOpen:point(126),orders:b.orders};
  });
}

test('a suspended drop cannot fund the same-open addition, and its ordinary sale does not retry',()=>{
  const [n,b]=rotation(['00001']);
  assert.equal(n.buys.length,0);
  assert.equal(b.buys.length,1);
  assert.ok(b.buys[0].value>2000&&b.buys[0].value<2600);
  for(const x of [n,b]){
    assert.deepEqual(x.next.map(f=>[f.symbol,f.kind]),[['00001','RISK']]);
    assert.ok(x.after.positions['00001']>0);
    assert.ok(x.after.exposurePct<=45+1e-7);
  }
});

test('zero, partial and full releases limit all sibling buys pro rata, without reading the current close',()=>{
  const targets={'00003':10,'00004':10,'00005':12.5,'00006':12.5};
  const none=rotation(['00001','00002','00003','00004'],targets);
  const partial=rotation(['00001'],targets),all=rotation([],targets);
  const cheaper=rotation(['00001'],targets,4),differentClose=rotation(['00001'],targets,10,40);
  for(const i of [0,1]){
    assert.equal(none[i].buys.length,0);
    assert.equal(none[i].next.length,4);
    assert.ok(none[i].next.every(f=>f.kind==='RISK'));
    assert.equal(all[i].buys.length,2);
    assert.equal(partial[i].buys.length,2);
    assert.equal(partial[i].buys[0].qty,partial[i].buys[1].qty);
    assert.ok(partial[i].buys[0].qty<all[i].buys[0].qty*.6);
    assert.deepEqual(partial[i].buys,differentClose[i].buys);
    assert.deepEqual(partial[i].orders.filter(o=>o.decision===partial[i].buys[0].decision),
      all[i].orders.filter(o=>o.decision===all[i].buys[0].decision));
    for(const x of [partial[i],cheaper[i],all[i]]){
      const referenceValue=Object.values(x.atOpen.positions).reduce((v,q)=>v+q*10,0);
      assert.ok(referenceValue<=x.before.nav*.45+1e-7);
      assert.ok(referenceValue>x.before.nav*.445);
    }
  }
});

test('an exact 2.5% decline activates daily risk; a slightly smaller decline must not be rounded up',()=>{
  for(const lift of [0,1e-9]){
    const names=['00001','00002','00003'],x=fixture(155,names),{days,bars}=x.data;
    for(const f of x.signals)f.targets=Object.fromEntries(names.map(s=>[s,50/3]));
    for(const s of names){
      bars[s][122].close=10.12;
      bars[s][123].close=9.616437517906265+lift;
    }
    const {N,B}=first(x).groups;
    for(const g of [N,B]){
      const peak=g.curve.find(p=>p.date===days[122]).nav;
      const nav=g.curve.find(p=>p.date===days[123]).nav;
      if(lift===0)assert.equal(nav,peak*975/1000);
      else assert.ok(nav>peak*975/1000+1e-8);
      const trims=g.orders.filter(o=>o.kind==='RISK'&&o.decision===days[124]);
      assert.equal(trims.length,lift===0?3:0);
    }
  }
});

test('same-open sale proceeds pay a small net-debit liquidation regardless of the C roster order',()=>{
  const names=Array.from({length:12},(_,i)=>String(i+1).padStart(5,'0'));
  for(const penny of [names[0],names.at(-1)]){
    const results=[names,[...names].reverse()].map(order=>{
      const x=fixture(153,order);
      Object.assign(x.data.bars[penny][151],{open:.01,close:.01});
      return first(x);
    });
    for(const a of results){
      const c=a.groups.C;
      assert.equal(a.complete,true);
      assert.equal(c.fills.length,24);
      assert.equal(c.fills.at(-1).symbol,penny);
      assert.ok(c.fills.at(-1).cashFlow<0);
      assert.deepEqual(c.gaps,[]);
      assert.deepEqual(c.positions,{});
      assert.equal(c.final.toFixed(2),'91177.45');
      let balance=c.initial;
      for(const f of c.fills){
        balance+=f.cashFlow;
        assert.ok(balance>=0);
      }
      assert.equal(balance,c.final);
    }
    assert.deepEqual(results[0].groups.C.fills,results[1].groups.C.fills);
  }
});

test('unfilled credits cannot cover a net-debit sale, which retries only on a funded open',()=>{
  const names=Array.from({length:12},(_,i)=>String(i+1).padStart(5,'0'));
  const x=fixture(154,names),{days,bars}=x.data;
  Object.assign(bars['00001'][151],{open:.01,close:.01});
  Object.assign(bars['00001'][152],{open:.01,close:.01});
  for(const s of names.slice(1))bars[s][151].volume=0;
  const c=first(x).groups.C;
  assert.ok(c.gaps.some(g=>g.symbol==='00001'&&g.date===days[151]&&g.reason==='INSUFFICIENT_CASH'));
  assert.equal(c.fills.filter(f=>f.date===days[151]).length,0);
  assert.equal(c.fills.filter(f=>f.date===days[152]).length,12);
  assert.equal(c.settledOn,days[153]);
  assert.equal(c.final.toFixed(2),'91177.45');
});

test('insufficient aggregate sale credits settle only affordable debits in deterministic security order',()=>{
  const names=Array.from({length:12},(_,i)=>String(i+1).padStart(5,'0'));
  const books=[names,[...names].reverse()].map(order=>{
    const x=fixture(153,order);
    for(const s of names){
      const price=s==='00012'?0.012:0.01;
      Object.assign(x.data.bars[s][151],{open:price,close:price});
    }
    return first(x).groups.C;
  });
  const [a,b]=books;
  assert.deepEqual(a.fills,b.fills);
  assert.deepEqual(a.pending,b.pending);
  assert.deepEqual(a.fills.slice(12).map(f=>f.symbol),['00012','00001']);
  assert.ok(a.cash>=0&&a.cash<1);
  assert.equal(a.pending.length,10);
  assert.equal(a.gaps.filter(g=>g.reason==='INSUFFICIENT_CASH').length,10);
  assert.equal(a.complete,false);
  assert.equal(a.final,null);
});
