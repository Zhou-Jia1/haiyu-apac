'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {execution}=require('../lib/net-edge-cost');
const {createAuditor,attribution,ledger}=require('../lib/net-edge-audit');

function fixture(){
  const days=['2020-12-30','2020-12-31','2021-01-04','2021-01-05','2021-01-06','2021-01-07','2021-01-08'];
  const symbols=['00001','00002'],proxy='02800';
  const bars=Object.fromEntries([...symbols,proxy].map((s,j)=>[s,
    days.map((date,i)=>({date,volume:1,open:i<5?10:[12,8,11][j]}))]));
  return {days,symbols,bars,proxy};
}
function fill(side='buy',date='2020-12-30',open=10){
  return {date,side,symbol:'00001',qty:100,...execution('00001',side,100,open),open};
}
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,a+' != '+b);

test('the fifth trading session, not calendar date, compares same-quantity signed net flows',()=>{
  const data=fixture(),audit=createAuditor(data),buy=fill(),sell=fill('sell');
  const b=audit(buy),s=audit(sell);
  assert.equal(b.delayedDate,data.days[5]);
  assert.equal(b.delayedOpen,12);
  assert.equal(b.timingHKD,buy.cashFlow-execution('00001','buy',100,12).cashFlow);
  assert.equal(s.timingHKD,sell.cashFlow-execution('00001','sell',100,12).cashFlow);
  assert.ok(b.timingHKD>0&&s.timingHKD<0);
  assert.equal(s.selection,null);
  near(b.selection.stockPct,20);
  near(b.selection.poolPct,0);
  near(b.selection.proxyPct,10);
  near(b.selection.vsPoolPp,20);
  near(b.selection.vsProxyPp,10);
  assert.deepEqual(buy,fill());
});

test('neither a missing fifth open, zero volume nor end-of-calendar can be rolled forward',()=>{
  const data=fixture();
  data.bars['00001'].splice(5,1);
  data.bars['00001'].at(-1).volume=0;
  const audit=createAuditor(data);
  for(const i of [0,1,2]){
    const a=audit(fill('buy',data.days[i]));
    assert.equal(a.delayedDate,data.days[i+5]??null);
    assert.equal(a.timingHKD,null);
    assert.equal(a.delayedCashFlow,null);
    assert.equal(a.selection.vsPoolPp,null);
    assert.equal(a.selection.vsProxyPp,null);
    assert.equal(a.reason,i===2?'OUT_OF_RANGE':'NO_OPEN');
  }
});

test('equal-weight needs the entire original pool; ETF and timing retain independent denominators',()=>{
  const data=fixture();
  data.bars['00002'][0].volume=0;
  data.bars['02800'][6].open=null;
  data.bars['00001'][6].open=10;
  const audit=createAuditor(data);
  const fills=[fill(),fill('buy',data.days[1]),fill('sell'),fill('sell',data.days[2])];
  const rows=fills.map(f=>({...f,audit:audit(f)}));
  assert.deepEqual(rows[0].audit.selection.missingSymbols,['00002']);
  assert.equal(rows[0].audit.selection.poolPct,null);
  const {selection,timing}=attribution(rows);
  assert.deepEqual([selection.stock.valid,selection.stock.positive,selection.stock.flat],[2,1,1]);
  near(selection.stock.mean,10);
  assert.deepEqual([selection.pool.valid,selection.proxy.valid],[1,1]);
  near(selection.pool.mean,10);
  near(selection.proxy.mean,10);
  assert.deepEqual([timing.all.total,timing.all.valid,timing.all.missing],[4,3,1]);
  assert.deepEqual([timing.all.positive,timing.all.negative,timing.all.flat],[1,1,1]);
  assert.equal(timing.buy.total,2);
  assert.equal(timing.sell.missing,1);
  near(timing.all.mean,(rows[0].audit.timingHKD+rows[2].audit.timingHKD)/3);
  assert.equal(attribution([]).selection.proxy.mean,null);
});

test('a twelve-name pool moving identically does not award a false relative win from summation error',()=>{
  const data=fixture();
  data.symbols=Array.from({length:12},(_,i)=>String(i+1).padStart(5,'0'));
  data.bars['00001'][5].open=10.1;
  for(const symbol of data.symbols)data.bars[symbol]=data.bars['00001'];
  const f=fill(),audit=createAuditor(data)(f);
  assert.equal(audit.selection.vsPoolPp,0);
  assert.equal(attribution([{...f,audit}]).selection.pool.flat,1);
});

test('offsetting gains and losses give a flat relative pick, without masking real directional differences',()=>{
  const data=fixture(),{bars}=data;
  data.symbols.push('00003');
  bars['00003']=structuredClone(bars['00001']);
  bars['00002'][0].open=12;
  bars['00002'][5].open=13.2;
  bars['00003'][0].open=15;
  bars['00003'][5].open=13.5;
  bars['02800'][5].open=10;
  for(const sign of [0,1,-1]){
    bars['00001'][5].open=10+sign*1e-11;
    const {selection}=createAuditor(data)(fill());
    assert.equal(Math.sign(selection.vsPoolPp),sign);
    assert.equal(Math.sign(selection.vsProxyPp),sign);
  }
});

test('a sub-cent timing improvement remains signed even at machine precision',()=>{
  const data=fixture(),f={...fill(),qty:1,open:1,...execution('00001','buy',1,1)};
  data.bars['00001'][0].open=1;
  data.bars['00001'][5].open=1+8*Number.EPSILON;
  const a=createAuditor(data)(f);
  assert.ok(a.timingHKD>0&&a.timingHKD<1e-13);
  assert.ok(a.selection.stockPct>0);
});

test('gross at raw opens less slippage and fees equals settled net; corrupted components cannot pass',()=>{
  const fills=[fill(),fill('sell','2021-01-07',12)];
  const initial=100000,final=initial+fills[0].cashFlow+fills[1].cashFlow;
  const a=ledger({initial,final,fills});
  near(a.net,final-initial);
  near(a.gross,200);
  near(a.gross-a.cost,a.net);
  near(a.fee+a.slippage,a.cost);
  near(a.contributions['00001'],a.net);
  assert.equal(a.fees.stamp,4);
  assert.equal(a.reconciled,true);
  assert.ok(a.reconciliationError<.01);
  assert.equal(ledger({initial,final:final+.02,fills}).reconciled,false);
  const open=ledger({initial,final:null,fills:fills.slice(0,1)});
  assert.equal(open.net,null);
  assert.equal(open.returnPct,null);
  assert.equal(open.contributions,null);
  assert.equal(open.reconciled,false);
  delete fills[0].fees.commission;
  assert.equal(ledger({initial,final,fills}).reconciled,false);
});
