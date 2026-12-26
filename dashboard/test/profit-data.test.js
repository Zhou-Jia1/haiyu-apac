'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {sessions,proxyBars,readUniverse,cleanEvents,screenChart}=require('../lib/profit-data');
const chart={meta:{symbol:'2800.HK',instrumentType:'ETF',currency:'HKD',exchangeName:'HKG',dataGranularity:'1d'},
  timestamp:[Date.parse('2026-12-10T01:30Z')/1000],
  indicators:{quote:[{open:[10],close:[11],high:[11],low:[10],volume:[100]}]}};
test('profit: proxy is a separate instrument, not an equity or a substitute currency',()=>{
  assert.equal(proxyBars(chart)[0].date,'2026-12-10');
  for(const change of [{symbol:'700.HK'},{currency:'USD'},{instrumentType:'EQUITY'},{exchangeName:'NMS'}])
    assert.throws(()=>proxyBars({...chart,meta:{...chart.meta,...change}}));
  assert.deepEqual(sessions('2026-12-24','2026-12-28'),['2026-12-24','2026-12-28']);
  assert.throws(()=>sessions('2027-12-24','2028-01-01'));
});
test('profit: a corrupt daily bar is quarantined without relaxing the identity or OHLC contract',()=>{
  const c=structuredClone(chart);
  c.timestamp.push(c.timestamp[0]+86400);
  for(const [k,v] of Object.entries(c.indicators.quote[0]))v.push(k==='close'?null:v[0]);
  const result=screenChart('02800',c);
  assert.equal(result.bars.length,1);
  assert.deepEqual(result.gaps,['2026-12-11']);
  assert.throws(()=>screenChart('00762',c));
  c.timestamp[1]=c.timestamp[0];
  assert.throws(()=>screenChart('02800',c));
});
test('profit: demo is isolated, excludes reception day and freezes the input',async()=>{
  const at=Date.parse('2026-12-11T11:00Z');
  const x=await readUniverse({dataMode:'demo',now:()=>at});
  assert.equal(x.symbols.length,12);
  assert.ok(x.days.length>120);
  assert.equal(x.days.at(-1),'2026-12-10');
  assert.equal(x.proxy,null);
  assert.equal(x.snapshots[x.symbols[0]].asOf,x.days.at(-1));
  assert.equal(x.digest,(await readUniverse({dataMode:'demo',now:()=>at})).digest);
});
test('profit: stop on a rate limit even when it occurs on the last, optional ETF',async()=>{
  const timestamp=sessions('2026-01-01','2026-12-11').map(d=>Date.parse(d+'T01:30Z')/1000);
  const quote=Object.fromEntries(Object.entries(chart.indicators.quote[0]).map(([k,[v]])=>[k,timestamp.map(()=>v)]));
  const market={profitChart:async symbol=>{
    if(symbol==='2800.HK')throw Object.assign(new Error('limited'),{code:'RATE_LIMITED'});
    return {meta:{...chart.meta,symbol,instrumentType:'EQUITY'},timestamp,indicators:{quote:[quote]}};
  }};
  await assert.rejects(readUniverse({dataMode:'live',market,now:()=>Date.parse('2026-12-12T11:00Z')}),{code:'RATE_LIMITED'});
});
test('profit: imported events cannot be backdated or attach external instructions',()=>{
  const at=Date.now(),e={symbol:'00700',kind:'flow',value:0.8,source:'provider1',publishedAt:at-100};
  assert.equal(cleanEvents([e],['00700'],at)[0].receivedAt,at);
  for(const change of [{symbol:'00001'},{value:2},{kind:'trade'},{receivedAt:1},{publishedAt:at+10}])
    assert.throws(()=>cleanEvents([{...e,...change}],['00700'],at));
});

test('profit: a moving provider window cannot re-index 5-session weights or rewrite frozen bars',()=>{
  const {appendHistory}=require('../lib/profit-data');
  const old={days:['2026-12-08','2026-12-09'],bars:{'00700':[{date:'2026-12-08',close:2},{date:'2026-12-09',close:3}]}};
  const fresh={days:['2026-12-09','2026-12-10'],bars:{'00700':[{date:'2026-12-09',close:8},{date:'2026-12-10',close:4}]}};
  const next=appendHistory(old,fresh);
  assert.equal(next.revised,true);
  assert.deepEqual(next.days,['2026-12-08','2026-12-09','2026-12-10']);
  assert.deepEqual(next.bars['00700'].map(b=>b.close),[2,3,4]);
  assert.equal(old.days.length,2);
});
