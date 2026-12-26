'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {earlierDays,holdoutDays,archiveDays,extendedSymbols}=require('../lib/profit-archive');
const {hash}=require('../lib/profit-data');
const {readData,validateData}=require('../lib/net-edge-data');
const days=[...earlierDays(),...holdoutDays(),...archiveDays()];
const now=()=>Date.parse('2026-12-15T00:00Z');

function chart(symbol,dates=days){
  const meta={symbol,instrumentType:symbol==='2800.HK'?'ETF':'EQUITY',
    currency:'HKD',exchangeName:'HKG',dataGranularity:'1d'};
  const timestamp=dates.map(d=>Date.parse(d+'T09:30:00+08:00')/1000);
  const quote={open:dates.map(()=>10),high:dates.map(()=>12),low:dates.map(()=>9),
    close:dates.map(()=>11),volume:dates.map(()=>500)};
  return {meta,timestamp,indicators:{quote:[quote]}};
}
function read(make,calls=[]){
  return readData({now,fetcher:async url=>{
    calls.push(url);
    const result=make(new URL(url).pathname.split('/').at(-1));
    if(typeof result==='number')return new Response(null,{status:result});
    return Response.json({chart:{result:[result],error:null}});
  }});
}

test('net-edge: one ten-year response per fixed symbol, one calendar, no fabricated sessions',async()=>{
  const calls=[];
  const data=await read(s=>{
    if(s==='0002.HK')return chart(s,['2024-09-05','2024-09-06','2024-09-09']);
    if(s!=='0001.HK')return chart(s,['2016-12-30',...days,'2026-12-14']);
    const c=chart(s,days.slice(1)),q=c.indicators.quote[0];
    q.volume[0]=0;
    q.volume[1]=null;
    q.high[2]=9;
    q.close.fill(null,500,1000);
    return c;
  },calls);
  assert.deepEqual(data.symbols,extendedSymbols.slice(0,12));
  assert.deepEqual(data.days,days);
  assert.equal(data.days.length,2448);
  assert.equal(data.proxy,'02800');
  assert.equal(calls.length,13);
  assert.equal(new Set(calls).size,13);
  assert.ok(calls.every(url=>url.endsWith('?interval=1d&range=10y')));
  assert.deepEqual(data.source.missing['00001'],[days[0]]);
  assert.deepEqual(data.source.quarantine['00001'],[...days.slice(1,4),...days.slice(501,1001)]);
  assert.deepEqual(data.source.offCalendar['00002'],['2024-09-06']);
  assert.deepEqual(data.bars['00002'].map(b=>b.date),['2024-09-05','2024-09-09']);
  assert.deepEqual(data.bars['02800'].map(b=>b.date),days);
  assert.equal(data.source.coverage,(11*days.length-504+2)/(12*days.length));
  assert.equal(data.source.proxyCoverage,1);
  assert.match(data.digest,/^[a-f0-9]{64}$/);
  assert.ok(Object.isFrozen(data.bars['02800'][0]));
  assert.deepEqual(validateData(JSON.parse(JSON.stringify(data))),data);
});

test('net-edge: stop fetching immediately on rate limits; never fall back to synthetic prices',async()=>{
  const calls=[];
  await assert.rejects(read(s=>s==='0002.HK'?429:chart(s),calls),{code:'RATE_LIMITED'});
  assert.equal(calls.length,2);
  await assert.rejects(read(()=>504),{code:'PROVIDER_TIMEOUT'});
});

test('net-edge: verify identity and structure before clipping dates or chunking by 500',async()=>{
  for(const [code,change] of [
    ['HISTORY_INVALID',c=>{c.timestamp[500]=c.timestamp[499]+60;}],
    ['HISTORY_INVALID',c=>{c.timestamp[0]=c.timestamp.at(-1)+86400;}],
    ['HISTORY_INVALID',c=>{c.indicators.quote[0].open.pop();}],
    ['CURRENCY_MISMATCH',c=>{c.meta.currency='USD';}],
    ['IDENTITY_MISMATCH',c=>{c.meta.symbol='0002.HK';}],
    ['IDENTITY_MISMATCH',c=>{delete c.meta.exchangeName;}],
  ])await assert.rejects(read(s=>{const c=chart(s);change(c);return c;}),{code});
  await assert.rejects(read(s=>{
    const c=chart(s,days.slice(0,3));
    if(s==='2800.HK')c.meta.instrumentType='EQUITY';
    return c;
  }),{code:'PROXY_IDENTITY'});
});

test('net-edge: a valid offline snapshot is recursively frozen and a changed price breaks its digest',async()=>{
  const raw=await read(s=>chart(s,days.slice(0,3)));
  const copy=structuredClone(raw);
  assert.equal(validateData(copy),copy);
  assert.ok(Object.isFrozen(copy.source.missing['00001']));
  assert.ok(Object.isFrozen(copy.bars['00001'][1]));
  const changed=structuredClone(raw);
  changed.bars['00001'][1].open=10.5;
  assert.throws(()=>validateData(changed),{code:'DIGEST_MISMATCH'});
});

test('net-edge: even a recomputed digest cannot admit arbitrary provenance, dates, coverage or OHLCV',async()=>{
  const raw=await read(s=>chart(s,days.slice(0,3)));
  for(const edit of [
    d=>{d.source.name='untrusted';},
    d=>{d.source.notes.push('untrusted');},
    d=>{d.source.address='untrusted';},
    d=>{d.source.receivedAt=0;},
    d=>{d.source.coverage=1;},
    d=>{d.source.missing['00001'].pop();},
    d=>{d.source.quarantine['00001']=[days[0]];},
    d=>{d.source.offCalendar['00001']=['2017-02-30'];},
    d=>{d.source.offCalendar['00001']=[days[0]];},
    d=>{d.days.pop();},
    d=>{d.proxy='00700';},
    d=>{d.symbols.reverse();},
    d=>{d.bars.untrusted=[];},
    d=>{d.bars['02800'][1].date=days[0];},
    d=>{d.bars['00700'][0].volume=0;},
    d=>{d.bars['00001'][0].low=11;},
    d=>{d.bars['00001'][0].open='10';},
    d=>{d.bars['00001'][0].note='untrusted';},
    d=>{d.account='untrusted';},
  ]){
    const d=structuredClone(raw);
    edit(d);
    d.digest=hash([d.source,d.days,d.symbols,d.bars,d.proxy]);
    assert.throws(()=>validateData(d),{code:'SNAPSHOT_INVALID'},String(edit));
  }
});
