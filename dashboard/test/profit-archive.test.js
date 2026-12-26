'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {getCatalog}=require('../lib/autopilot-catalog');
const {tradingSession}=require('../lib/autopilot-calendar');
const {screenChart}=require('../lib/profit-data');
const {archiveDays,extendedSymbols,readArchive}=require('../lib/profit-archive');

test('archive: fixed research calendar retains half days and excludes HKEX closures',()=>{
  const days=archiveDays();
  assert.equal(days[0],'2024-01-02');
  assert.equal(days.at(-1),'2026-12-11');
  assert.deepEqual(['2024','2025','2026'].map(y=>days.filter(d=>d.startsWith(y)).length),[246,246,234]);
  assert.deepEqual(days,[...new Set(days)].sort());
  for(const d of ['2024-02-09','2024-09-05','2024-09-09','2025-01-28','2025-12-31','2026-02-16'])
    assert.ok(days.includes(d),d);
  for(const d of ['2024-09-06','2024-09-07','2025-10-07','2026-04-07','2026-10-19'])
    assert.ok(!days.includes(d),d);
  assert.equal(tradingSession('hk','2024-09-05'),null);
  assert.deepEqual(extendedSymbols,[
    ...getCatalog('hk','live').symbols,
    '00006','00011','00012','00016','00017','00019','00027','00066','00101','00175','00267','00288',
  ]);
  assert.equal(new Set(extendedSymbols).size,24);
  assert.ok(Object.isFrozen(extendedSymbols));
  assert.ok(!extendedSymbols.includes('02800'));
});

function chart(symbol,dates){
  const meta={symbol,instrumentType:symbol==='2800.HK'?'ETF':'EQUITY',
    currency:'HKD',exchangeName:'HKG',dataGranularity:'1d'};
  const timestamp=dates.map(d=>Date.parse(d+'T09:30:00+08:00')/1000);
  const quote={open:dates.map(()=>10),high:dates.map(()=>12),low:dates.map(()=>9),
    close:dates.map(()=>11),volume:dates.map(()=>500)};
  return {meta,timestamp,indicators:{quote:[quote]}};
}
function fakeFetch(make,calls=[]){
  return async url=>{
    calls.push(url);
    const result=make(new URL(url).pathname.split('/').at(-1));
    if(typeof result==='number')return {ok:false,status:result};
    return {ok:true,json:async()=>({chart:{result:[result]}})};
  };
}

test('archive: long daily history is clipped, deterministic and leaves the 500-row guard intact',async()=>{
  const days=archiveDays(), calls=[];
  const dates=['2023-12-29',...days,'2026-12-14'];
  assert.throws(()=>screenChart('00001',chart('0001.HK',dates)),{code:'HISTORY_INVALID'});
  const a=await readArchive({fetcher:fakeFetch(s=>chart(s,dates),calls)});
  assert.equal(calls.length,25);
  assert.equal(new Set(calls).size,25);
  assert.ok(calls.every(url=>url.endsWith('?interval=1d&range=5y')));
  assert.deepEqual(a.days,days);
  assert.deepEqual(a.symbols,extendedSymbols);
  assert.equal(a.proxy,'02800');
  assert.equal(a.source.coverage,1);
  assert.deepEqual(a.source.errors,{});
  assert.deepEqual(a.source.missing,{});
  assert.deepEqual(a.source.quarantine,{});
  assert.ok(a.source.calendarSources.some(url=>url.includes('2409062news')));
  assert.ok(a.source.notes.some(note=>note.includes('拆并股')&&note.includes('修订')));
  for(const s of [...a.symbols,a.proxy])assert.deepEqual(a.bars[s].map(b=>b.date),days);
  assert.match(a.digest,/^[0-9a-f]{64}$/);
  const same=await readArchive({fetcher:fakeFetch(s=>{
    const c=chart(s,days);
    c.timestamp[0]=Date.parse('2024-01-01T16:30Z')/1000; // HK 2 Jan
    return c;
  })});
  assert.equal(a.digest,same.digest);
});

test('archive: missing quotes, bad rows and off-calendar dates never move a session',async()=>{
  const days=archiveDays();
  const a=await readArchive({fetcher:fakeFetch(s=>{
    if(s==='2800.HK')return 404;
    if(s==='0002.HK')return chart(s,['2024-09-05','2024-09-06','2024-09-09']);
    if(s!=='0001.HK')return chart(s,days);
    const c=chart(s,days.slice(1)),q=c.indicators.quote[0];
    q.high[0]=9;
    q.volume[1]=-1;
    q.close[2]=null;
    q.volume[3]=null;
    q.volume[4]=0;
    return c;
  })});
  assert.deepEqual(a.days,days);
  assert.deepEqual(a.source.missing['00001'],[days[0]]);
  assert.deepEqual(a.source.quarantine['00001'],days.slice(1,6));
  assert.deepEqual(a.bars['00001'].map(b=>b.date),days.slice(6));
  assert.deepEqual(a.bars['00002'].map(b=>b.date),['2024-09-05','2024-09-09']);
  assert.deepEqual(a.source.offCalendar['00002'],['2024-09-06']);
  assert.equal(a.source.coverage,(23*days.length-6+2)/(24*days.length));
  assert.equal(a.proxy,null);
  assert.equal(a.source.errors['02800'],'INVALID_INSTRUMENT');
});

test('archive: reject an entire symbol on wrong identity, malformed columns or cross-chunk conflicts',async()=>{
  const days=archiveDays();
  const a=await readArchive({fetcher:fakeFetch(s=>{
    if(s==='0011.HK')return 504;
    const c=chart(s,days);
    if(s==='0001.HK')c.meta.symbol='0002.HK';
    if(s==='0002.HK')c.meta.instrumentType='ETF';
    if(s==='0003.HK')c.meta.exchangeName='NMS';
    if(s==='0005.HK')delete c.meta.exchangeName;
    if(s==='0388.HK')c.meta.currency='USD';
    if(s==='0669.HK')c.indicators.quote[0].open.pop();
    if(s==='0700.HK')c.timestamp[500]=c.timestamp[499]+60;
    if(s==='0762.HK')c.timestamp[500]=c.timestamp[498];
    if(s==='0883.HK')c.meta.dataGranularity='1wk';
    if(s==='0941.HK')c.timestamp[0]=null;
    if(s==='0992.HK')c.indicators.quote[0].open.fill(null,0,500);
    if(s==='2800.HK')c.meta.instrumentType='EQUITY';
    return c;
  })});
  const {errors}=a.source;
  for(const s of ['00001','00002','00003','00005'])assert.equal(errors[s],'IDENTITY_MISMATCH');
  assert.equal(errors['00388'],'CURRENCY_MISMATCH');
  for(const s of ['00669','00700','00762','00883','00941'])assert.equal(errors[s],'HISTORY_INVALID');
  assert.equal(errors['00011'],'PROVIDER_TIMEOUT');
  assert.equal(errors['02800'],'PROXY_IDENTITY');
  for(const s of Object.keys(errors))assert.deepEqual(a.bars[s],[]);
  assert.equal(a.proxy,null);
  assert.equal(a.symbols.length,24);
  assert.deepEqual(a.source.quarantine['00992'],days.slice(0,500));
  assert.equal(a.bars['00992'][0].date,days[500]);
});

test('archive: no usable stock data fails closed and a rate limit stops all subsequent reads',async()=>{
  await assert.rejects(readArchive({fetcher:fakeFetch(()=>404)}),{code:'NO_HISTORY'});
  for(const failAt of [2,25]){
    const calls=[];
    const fetcher=fakeFetch(s=>calls.length===failAt?429:chart(s,['2024-01-02']),calls);
    await assert.rejects(readArchive({fetcher}),{code:'RATE_LIMITED'});
    assert.equal(calls.length,failAt);
  }
});
