'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {charges,execution}=require('../lib/net-edge-cost');

test('net-edge: each levy rounds half-up independently; the ETF only waives stamp duty',()=>{
  const stock=charges('00700',10000);
  assert.deepEqual(stock,{stamp:10,trading:0.57,sfc:0.27,afrc:0.02,settlement:0.42,commission:3,platform:5});
  assert.deepEqual(charges('02800',10000),{...stock,stamp:0});
  assert.equal(charges('00700',10000.01).stamp,11);
  assert.equal(charges('00700',5000).sfc,0.14);
  assert.equal(charges('00700',30000).trading,1.70);
  assert.equal(charges('00700',2500).settlement,0.11);
  assert.equal(charges('00700',10050).commission,3.02);
});

test('net-edge: stress doubles commission before rounding, its minimum and the platform fee',()=>{
  assert.deepEqual(charges('00700',10000,2),{...charges('00700',10000),commission:6,platform:10});
  assert.equal(charges('00700',1,2).commission,6);
  assert.equal(charges('00700',10050,2).commission,6.03);
});

test('net-edge: finite positive amounts cannot silently produce infinite fees or lose minimum stamp',()=>{
  assert.equal(charges('00700',Number.MIN_VALUE).stamp,1);
  assert.ok(Object.values(charges('00700',Number.MAX_VALUE,2)).every(Number.isFinite));
});

test('net-edge: fractional fills charge the slipped amount and never deduct slippage twice',()=>{
  const buy=execution('00700','buy',2.5,4000);
  assert.equal(buy.price,4002);
  assert.equal(buy.value,10005);
  assert.equal(buy.slippage,5);
  assert.deepEqual(buy.fees,charges('00700',10005));
  assert.equal(buy.fees.stamp,11);
  assert.equal(buy.fee,20.28);
  assert.equal(buy.cashFlow,-10025.28);
  const sell=execution('02800','sell',2.5,4000,2);
  assert.equal(sell.price,3996);
  assert.equal(sell.value,9990);
  assert.equal(sell.slippage,10);
  assert.deepEqual(sell.fees,charges('02800',9990,2));
  assert.equal(sell.cashFlow,9990-sell.fee);
});

for(const [side,quantity,open,multiplier,value,field,expected] of [
  ['sell',2500,40,1,99950,'commission',29.99],
  ['buy',50000,40,1,2001000,'stamp',2001],
  ['buy',1562.5,16,2,25025,'commission',15.02],
  ['sell',2.5e-202,4e206,1,99950,'commission',29.99],
  ['buy',5.0000000001e-8,4e13,1,2001000.00004002,'stamp',2002],
  ['sell',2499.999999,40,1,99949.99996002,'commission',29.98],
]){
  test('net-edge: decimal fill '+quantity+' @ '+open+' preserves the '+field+' boundary',()=>{
    const fill=execution('00001',side,quantity,open,multiplier);
    assert.equal(fill.fees[field],expected);
    assert.equal(fill.value,value);
  });
}

test('net-edge: reject ambiguous symbols, directions, amounts and friction settings',()=>{
  for(const x of [0,-1,NaN,Infinity,'1',null]){
    assert.throws(()=>charges('00700',x));
    assert.throws(()=>execution('00700','buy',x,10));
    assert.throws(()=>execution('00700','sell',1,x));
  }
  for(const x of [0,-1,1.5,3,'2',null])assert.throws(()=>charges('00700',10,x));
  for(const s of [2800,'2800','00000','ETF'])assert.throws(()=>charges(s,10));
  assert.throws(()=>execution('00700','hold',1,10));
  assert.throws(()=>execution('00700','sell',Number.MAX_VALUE,2));
});
