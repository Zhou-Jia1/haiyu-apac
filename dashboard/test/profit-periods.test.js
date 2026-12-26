'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {archiveDays,holdoutDays,readArchive,readPeriods}=require('../lib/profit-archive');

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

test('periods: frozen holdout excludes three weather closures but retains partial sessions',()=>{
  const days=holdoutDays();
  assert.equal(days.length,489);
  assert.deepEqual(['2022','2023'].map(year=>days.filter(d=>d.startsWith(year)).length),[246,243]);
  assert.equal(days[0],'2022-01-03');
  assert.equal(days.at(-1),'2023-12-29');
  assert.deepEqual(days,[...new Set(days)].sort());
  for(const d of ['2022-01-31','2022-08-25','2022-11-02','2023-07-18','2023-10-09'])
    assert.ok(days.includes(d),d);
  for(const d of ['2022-02-01','2022-12-27','2023-07-17','2023-09-01','2023-09-08','2023-10-23'])
    assert.ok(!days.includes(d),d);
});

test('periods: one daily 5y batch, independent digests and unchanged V6.1 diagnostic output',async()=>{
  const calls=[],early=['2022-01-03','2023-12-29'],late=['2024-01-02','2026-12-11'];
  const {diagnostic,holdout}=await readPeriods({fetcher:fakeFetch(s=>chart(s,[...early,...late]),calls)});
  assert.equal(calls.length,25);
  assert.equal(new Set(calls).size,25);
  assert.ok(calls.every(url=>url.endsWith('?interval=1d&range=5y')));
  assert.deepEqual(diagnostic.days,archiveDays());
  assert.deepEqual(holdout.days,holdoutDays());
  assert.deepEqual(holdout.symbols,diagnostic.symbols);
  assert.notEqual(holdout.symbols,diagnostic.symbols);
  assert.equal(holdout.proxy,'02800');
  assert.equal(holdout.source.coverage,2/489);
  assert.deepEqual(holdout.bars['02800'].map(b=>b.date),early);
  assert.deepEqual(holdout.source.missing['00001'],holdout.days.slice(1,-1));
  for(const id of ['2307172news','2309012news','2309083news'])
    assert.ok(holdout.source.calendarSources.some(url=>url.includes(id)),id);
  const legacy=await readArchive({fetcher:fakeFetch(s=>chart(s,late))});
  // Captured on V6.1 with these two synthetic rows per symbol.
  assert.equal(legacy.digest,'2bc4af4e93bb46a8338f557677b688a2c869f7ffdfeb35afc148ddcb247fba50');
  assert.deepEqual(diagnostic,legacy);
  const changed=await readPeriods({fetcher:fakeFetch(s=>{
    const c=chart(s,[...early,...late]);
    c.indicators.quote[0].close[2]=null;
    return c;
  })});
  assert.equal(changed.holdout.digest,holdout.digest);
  assert.notEqual(changed.diagnostic.digest,diagnostic.digest);
});

test('periods: first and last missing sessions, unusable rows and closures stay local',async()=>{
  const early=holdoutDays(),late=archiveDays();
  const {diagnostic,holdout}=await readPeriods({fetcher:fakeFetch(s=>{
    if(s==='2800.HK')return chart(s,late);
    if(s==='0002.HK')return chart(s,['2021-12-31','2023-09-08','2024-09-06','2026-12-14']);
    if(s!=='0001.HK')return 404;
    const c=chart(s,[...early.slice(1,-1),...late.slice(1,-1)]);
    c.indicators.quote[0].volume[0]=0;
    c.indicators.quote[0].high[early.length-2]=8;
    return c;
  })});
  for(const {days,bars,source} of [holdout,diagnostic]){
    assert.deepEqual(source.missing['00001'],[days[0],days.at(-1)]);
    assert.deepEqual(source.quarantine['00001'],[days[1]]);
    assert.deepEqual(bars['00001'].map(b=>b.date),days.slice(2,-1));
    assert.equal(source.errors['00002'],'NO_HISTORY');
    assert.deepEqual(source.missing['00002'],days);
    assert.equal(source.coverage,(days.length-3)/(24*days.length));
  }
  assert.deepEqual(holdout.source.offCalendar,{'00002':['2023-09-08']});
  assert.deepEqual(diagnostic.source.offCalendar,{'00002':['2024-09-06']});
  assert.equal(holdout.proxy,null);
  assert.equal(diagnostic.proxy,'02800');
});

test('periods: dated ordering conflicts reject one period; ambiguous identity or columns reject both',async()=>{
  const {diagnostic,holdout}=await readPeriods({fetcher:fakeFetch(s=>{
    const early=['2022-01-03','2022-01-04'],late=['2024-01-02','2024-01-03'];
    if(s==='0001.HK')early[1]=early[0];
    if(s==='0002.HK')late.reverse();
    const c=chart(s,['2021-12-31','2021-12-31',...early,...late]);
    if(s==='0003.HK')c.meta.currency='USD';
    if(s==='0005.HK')c.indicators.quote[0].open.pop();
    if(s==='0388.HK')c.timestamp[3]=null;
    return c;
  })});
  assert.equal(holdout.source.errors['00001'],'HISTORY_INVALID');
  assert.equal(diagnostic.bars['00001'].length,2);
  assert.equal(diagnostic.source.errors['00002'],'HISTORY_INVALID');
  assert.equal(holdout.bars['00002'].length,2);
  for(const {source} of [holdout,diagnostic]){
    assert.equal(source.errors['00003'],'CURRENCY_MISMATCH');
    assert.equal(source.errors['00005'],'HISTORY_INVALID');
    assert.equal(source.errors['00388'],'HISTORY_INVALID');
  }
});

test('periods: no usable stock history identifies the failed period; rate limiting stops the batch',async()=>{
  for(const [period,day] of [['diagnostic','2022-01-03'],['holdout','2024-01-02']]){
    const fetcher=fakeFetch(s=>chart(s,s==='2800.HK'?['2022-01-03','2024-01-02']:[day]));
    await assert.rejects(readPeriods({fetcher}),{code:'NO_HISTORY',period});
  }
  const calls=[];
  const fetcher=fakeFetch(s=>calls.length===3?429:chart(s,['2022-01-03','2024-01-02']),calls);
  await assert.rejects(readPeriods({fetcher}),{code:'RATE_LIMITED'});
  assert.equal(calls.length,3);
});
